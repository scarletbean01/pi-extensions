import { existsSync, realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { listProposalRows, type StoredConstraintProposal } from "../bootstrap/constraint-proposals.ts";
import { resolveCheckoutIdentity } from "../bootstrap/factory-evidence.ts";
import {
	buildFactoryDeletionRow,
	buildStateRow,
	managerRecordDigest,
	type StoredFactory,
	type StoredInput,
	type StoredManager,
	type StoredState,
} from "../bootstrap/factory-records.ts";
import { inTransaction, type DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { errorMessage } from "../bootstrap/session-store.ts";
import { firstWaitingInput, verifyQueueCompleteness, waitingInputs } from "./admission.ts";
import {
	authorityMatches,
	priorManagerCanStillRun,
	requireAuthority,
	type ManagerAuthority,
} from "./authority.ts";
import { attemptCheckoutKeysFor, collectCheckoutEvidence, inspectLaunchEvidenceDetail } from "./inspection.ts";
import { reconcilePendingConstraintWrites } from "./proposals.ts";
import { reconciledRequests } from "./requests.ts";
import { reconcileProvenNonRelease, selectAttemptsWithTokens, type RestartSkippedDiagnostic } from "./settlement.ts";
import {
	alreadyDeletedResult,
	assertFactoryMutable,
	classifyRestartRows,
	databaseExists,
	decodeStoredInputRow,
	deleteDaemonMember,
	deleteTargetChangedError,
	ensureCurrentSchema,
	FACTORY_STORAGE_VERSION,
	hasAcceptedInputs,
	insertDaemonMember,
	insertManagerRelease,
	inspectCoordContinuityReadOnly,
	isFactoryStopped,
	loadFactoryVersionCatalog,
	loadReadCatalog,
	missingManagerCorruptionError,
	nextManagerResumedAt,
	openDaemonMemberReadTransaction,
	openPassiveReadTransaction,
	openWritableDb,
	openWritableWithOptionalCoord,
	requireVerifiedManager,
	resolveBoundVersion,
	schemaVersion,
	selectDaemonMember,
	selectDaemonMembers,
	selectDeletion,
	selectFactoryHold,
	selectManager,
	selectManagerRelease,
	selectRestartRows,
	selectState,
	setFactoryStopped,
	summary,
	toDeletionInfo,
	unmanagedFactoryError,
	validateToken,
	verifyEstablishedState,
	verifyStoredFactory,
	type AddFactoryResult,
	type AttemptSummary,
	type CommitBoundary,
	type DeleteFactoryResult,
	type DeleteFactoryTarget,
	type FactoryBootstrapService,
	type ReleaseFactoryResult,
	type ResumeResult,
	type SchemaVer,
} from "./storage.ts";

export type AddFactory = {
	action: "add";
	factory_id: string;
	authority: ManagerAuthority;
	confirmed_manager_incarnation_id?: string;
};
export type ReleaseFactory = {
	action: "release";
	factory_id: string;
	authority: ManagerAuthority;
	remove_daemon_member?: boolean;
};
/** `keep_stop_fence` claims management without resuming: a **Stopped factory** stays stopped. */
export type Resume = { action: "resume"; factory_id: string; authority: ManagerAuthority; keep_stop_fence?: boolean };
export type StopFactory = { action: "stop"; factory_id: string; authority: ManagerAuthority };
export type Takeover = { action: "takeover"; factory_id: string; authority: ManagerAuthority; confirmed_manager_incarnation_id: string };
export type DeleteFactory = {
	action: "delete";
	factory_id: string;
	authority: ManagerAuthority;
	assertAuthority?: () => void;
	confirm: (target: Readonly<DeleteFactoryTarget>) => Promise<boolean>;
};

export interface ManagementContext {
	path: string;
	coordPath: string;
	bootstrap: FactoryBootstrapService;
	atCommit?: CommitBoundary;
}

function collectDeleteBlockers(
	ctx: Pick<ManagementContext, "path" | "coordPath" | "bootstrap">,
	db: DatabaseSync,
	hasCoord: boolean,
	version: SchemaVer,
	factoryRow: StoredFactory,
	state: StoredState,
): { blockers: string[]; currentVersion: string } {
	const { path, coordPath, bootstrap } = ctx;
	const factoryId = factoryRow.factory_id;
	const catalog = loadReadCatalog(db, version, factoryRow);
	const inputs = db.prepare(
		"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
	).all(factoryId).map(decodeStoredInputRow);
	const verifiedInputs = verifyQueueCompleteness(factoryRow, inputs, state.last_input_position, catalog.currentVersion);
	const { attempts, tokenDigests, nonceDigests, checkoutKeys } = version >= 4
		? selectAttemptsWithTokens(db, factoryId, catalog.currentVersion)
		: { attempts: [] as AttemptSummary[], tokenDigests: new Map<string, string | null>(), nonceDigests: new Map<string, string | null>(), checkoutKeys: new Map<string, string>() };
	const factoryHold = version >= 4 ? selectFactoryHold(db, factoryId) : undefined;
	let controlError: string | undefined;
	try { isFactoryStopped(db, factoryId, version); }
	catch (error) { controlError = errorMessage(error); }

	let requests: DirectionRequestView[] | undefined;
	let requestEvidenceError: string | undefined;
	try { requests = reconciledRequests(db, path, bootstrap, factoryId); }
	catch (error) { requestEvidenceError = errorMessage(error); }

	let proposals: StoredConstraintProposal[] | undefined;
	let proposalEvidenceError: string | undefined;
	try { proposals = listProposalRows(db, factoryId); }
	catch (error) { proposalEvidenceError = errorMessage(error); }

	const {
		pendingRestartInputIds,
		pendingNonReleaseRestartByInput,
		discardedNonReleaseAttemptIds,
		restartedLinks,
	} = classifyRestartRows(selectRestartRows(db, factoryId, version));
	const head = firstWaitingInput(verifiedInputs, attempts, pendingRestartInputIds);
	const headBound = head ? resolveBoundVersion(catalog, factoryRow, head.bound_version) : undefined;
	const newestEntry = [...catalog.definitionsByVersion.entries()].sort((a, b) => Number(b[0].slice(1)) - Number(a[0].slice(1)))[0];
	const launchTarget = headBound?.definition ?? catalog.currentDefinition ?? newestEntry?.[1] ?? verifyStoredFactory(factoryRow);
	const coordCheck = inspectCoordContinuityReadOnly(coordPath, hasCoord ? db : undefined);
	const canonicalFactoryDb = realpathSync(path);
	const canonicalCoordDb = existsSync(coordPath) ? realpathSync(coordPath) : coordPath;
	let liveCheckout = launchTarget.project_cwd;
	let liveCheckoutKey: string | undefined;
	try {
		const liveIdentity = resolveCheckoutIdentity(launchTarget.project_cwd);
		liveCheckout = liveIdentity.canonical_checkout;
		liveCheckoutKey = liveIdentity.checkout_key;
	} catch { /* handled in inspectLaunchEvidenceDetail */ }
	const coordEv = collectCheckoutEvidence(db, {
		coordVersion: coordCheck.coordVersion,
		retainedCheckout: launchTarget.project_cwd,
		liveCheckout,
		liveCheckoutKey,
		attemptCheckoutKeys: attemptCheckoutKeysFor(attempts, checkoutKeys, launchTarget.project_cwd),
		factoryId,
		factoryDbPath: canonicalFactoryDb,
	});
	const ev = inspectLaunchEvidenceDetail({
		factory: factoryRow,
		factoryDbPath: canonicalFactoryDb,
		coordDbPath: canonicalCoordDb,
		currentVersion: catalog.currentVersion,
		definitionsByVersion: catalog.definitionsByVersion,
		versionErrors: catalog.versionErrors,
		definition: launchTarget,
		headVersionError: headBound?.error,
		currentVersionError: catalog.currentError,
		managed: true,
		inputs: verifiedInputs,
		attempts,
		attemptTokenDigests: tokenDigests,
		attemptNonceDigests: nonceDigests,
		attemptCheckoutKeys: checkoutKeys,
		pendingRestartInputIds,
		pendingNonReleaseRestartByInput,
		discardedNonReleaseAttemptIds,
		restartedLinks,
		factoryHold,
		checkoutHold: coordEv.checkoutHold,
		checkoutHoldConflictError: coordEv.checkoutHoldConflictError,
		checkoutManagedRuns: coordEv.checkoutManagedRuns,
		factoryCheckoutHolds: coordEv.factoryCheckoutHolds,
		managedRuns: coordEv.managedRuns,
		coordContinuityError: coordCheck.error,
		pendingRequests: requests?.filter(item => item.can_respond || item.can_redeliver || item.reconciliation === "uncertain"),
		bootstrap,
	});

	const blockers: string[] = [];
	if (factoryHold) {
		blockers.push(`capacity hold active for ${factoryHold.state === "released" ? "run" : "launch attempt"} ${factoryHold.task_id} (input ${factoryHold.input_id}, state ${factoryHold.state})`);
	} else if (coordEv.factoryCheckoutHolds.length > 0) {
		blockers.push(`capacity hold active on checkout for ${coordEv.factoryCheckoutHolds.map(h => `${h.task_id} (input ${h.input_id}, state ${h.state})`).join(", ")}`);
	}

	const unsettledRuns = ev.attempts.filter(a => ev.unsettledAttemptIds.has(a.attempt_id) && a.state !== "proven_not_released");
	if (unsettledRuns.length > 0) {
		blockers.push(
			...unsettledRuns.map(a =>
				a.state === "released"
					? `unsettled run ${a.task_id} (input ${a.input_id}, execution ${a.settlement?.execution_settlement.state ?? "unsettled"})`
					: `unsettled launch attempt ${a.task_id} (input ${a.input_id}, state ${a.state})`,
			),
		);
	}

	const uncertainReasons: string[] = [
		...(catalog.currentError ? [catalog.currentError] : []),
		...[...catalog.versionErrors.values()],
		...(controlError ? [controlError] : []),
		...(requestEvidenceError ? [requestEvidenceError] : []),
		...(proposalEvidenceError ? [proposalEvidenceError] : []),
		...ev.uncertainty.filter(item => !ev.foreignProblems.has(item)),
	];
	for (const att of ev.attempts) {
		if (att.state !== "settled" && att.state !== "cleared" && (att.settlement?.evidence_unreadable || att.settlement?.execution_settlement.state === "unknown")) {
			uncertainReasons.push(att.settlement.execution_settlement.reason || `Run ${att.task_id} settlement evidence is unknown`);
		}
	}
	for (const inp of verifiedInputs) {
		if (inp.disposition === "running" && !attempts.some(a => a.input_id === inp.input_id && a.state === "released")) {
			uncertainReasons.push(`Input ${inp.input_id} (${inp.reference}) has disposition "running" without an active released attempt`);
		} else if (
			inp.disposition === "launching"
			&& !attempts.some(a => a.input_id === inp.input_id && (a.state === "reserved" || a.state === "failed_before_release" || a.state === "proven_not_released"))
		) {
			uncertainReasons.push(`Input ${inp.input_id} (${inp.reference}) has disposition "launching" without a matching unreleased attempt`);
		}
	}
	for (const req of requests ?? []) {
		const admissionsUnknown = req.admissions === "unknown"
			|| (Array.isArray(req.admissions) && req.admissions.some(a => a.state === "unknown"));
		const terminal = req.reconciliation === "cancelled" || req.reconciliation === "failed" || req.reconciliation === "resolved";
		if (req.reconciliation === "uncertain" || req.routing_error || (!terminal && (req.verdict?.state === "unknown" || admissionsUnknown))) {
			uncertainReasons.push(req.recovery_reason ?? req.routing_error ?? `Direction request ${req.request_id} evidence is uncertain`);
		}
	}
	for (const prop of proposals ?? []) {
		if (prop.outcome === "confirmed" && (prop.file_sync_state === "pending_write" || prop.file_sync_state === "conflict")) {
			uncertainReasons.push(prop.sync_error ?? `Confirmed constraint ${prop.proposal_id} has pending durable write (${prop.file_sync_state})`);
		}
	}
	if (uncertainReasons.length > 0) {
		blockers.push(`uncertain evidence: ${[...new Set(uncertainReasons)].join("; ")}`);
	}

	const pendingRequests = (requests ?? []).filter(
		item => item.can_respond || item.can_redeliver || item.state === "pending" || item.reconciliation === "pending",
	);
	if (pendingRequests.length > 0) {
		blockers.push(
			...pendingRequests.map(item =>
				`pending ${item.exhaustion ? "revision escalation" : "direction request"} ${item.request_id} (${item.can_redeliver ? "response awaiting delivery" : "awaiting human response"})`,
			),
		);
	}

	const pendingProposals = (proposals ?? []).filter(p => p.outcome === "pending");
	if (pendingProposals.length > 0) {
		blockers.push(
			...pendingProposals.map(p =>
				`pending constraint proposal ${p.proposal_id} (${p.proposal_action}: ${p.reference})`,
			),
		);
	}

	const queuedInputs = waitingInputs(verifiedInputs, attempts, pendingRestartInputIds);
	if (queuedInputs.length > 0) {
		blockers.push(`queued input(s) eligible to launch: ${queuedInputs.map(i => pendingRestartInputIds.has(i.input_id) ? `${i.reference} (${i.input_id}, pending restart)` : `${i.reference} (${i.input_id}, ${i.disposition})`).join(", ")}`);
	}
	return { blockers, currentVersion: catalog.currentVersion ?? "v1" };
}

export function takeoverFactory(ctx: ManagementContext, request: Takeover): ResumeResult {
	const { path, coordPath, bootstrap } = ctx;
	const factoryId = validateToken(request.factory_id, "factory_id");
	const authRecord = requireAuthority(request.authority);
	if (request.confirmed_manager_incarnation_id !== request.confirmed_manager_incarnation_id.trim() || request.confirmed_manager_incarnation_id.length === 0) throw new Error("Takeover confirmation must name the exact current manager incarnation");
	let opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
	let db: DatabaseSync | undefined = opened.db;
	let hasCoord = opened.hasCoord;
	let inTx = false;
	try {
		if (!hasCoord && databaseExists(coordPath)) {
			db.close();
			db = undefined;
			opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
			db = opened.db;
			hasCoord = opened.hasCoord;
		}
		db.exec("BEGIN IMMEDIATE"); inTx = true;
		const { factoryRow, version: schema } = assertFactoryMutable(db, factoryId);
		if (schema < 2) throw new Error(`Factory "${factoryRow.name}" is unmanaged; resume management first`);
		const { manager } = verifyEstablishedState(
			factoryRow,
			selectState(db, factoryId),
			selectManager(db, factoryId),
			hasAcceptedInputs(db, factoryId),
		);
		if (!manager) throw missingManagerCorruptionError(factoryRow);
		if (selectManagerRelease(db, factoryId, manager, schema)) {
			throw new Error(`Factory "${factoryRow.name}" (${factoryRow.factory_id}) management was released; use /factory resume ${factoryRow.factory_id} instead of takeover`);
		}
		if (manager.incarnation_id !== request.confirmed_manager_incarnation_id) throw new Error("Takeover confirmation does not match the exact current manager incarnation; inspect again");
		if (priorManagerCanStillRun(manager)) throw new Error(`Cannot take over factory "${factoryRow.name}": recorded manager process ${manager.pid} with the confirmed boot/process incarnation is still alive`);
		// Validate strict retained history before replacing authority; a failure must leave the old manager intact.
		const takeoverCurrentVersion = schema >= 5 ? loadFactoryVersionCatalog(db, schema, factoryRow, { strictHistory: true }).currentVersion : "v1";
		const restartSkipped: RestartSkippedDiagnostic[] = [];
		const keptDiagnostics = schema >= 4
			? reconcileProvenNonRelease(db, factoryId, realpathSync(path), coordPath, factoryRow.name, bootstrap, hasCoord, entry => restartSkipped.push(entry))
			: [];
		ensureCurrentSchema(db);
		const replacement: Omit<StoredManager, "record_digest"> = { factory_id: factoryId, incarnation_id: authRecord.incarnation_id, authority_digest: authRecord.secret_digest, pi_session_id: authRecord.pi_session_id, pi_session_file: authRecord.pi_session_file, pid: authRecord.pid, resumed_at: new Date().toISOString() };
		const updateResult = db.prepare("UPDATE factory_managers SET incarnation_id=?, authority_digest=?, pi_session_id=?, pi_session_file=?, pid=?, resumed_at=?, record_digest=? WHERE factory_id=? AND incarnation_id=?").run(replacement.incarnation_id, replacement.authority_digest, replacement.pi_session_id, replacement.pi_session_file, replacement.pid, replacement.resumed_at, managerRecordDigest(replacement), factoryId, manager.incarnation_id);
		if (Number(updateResult.changes) !== 1) throw new Error("Takeover lost an exclusive manager race; inspect and retry explicitly");
		db.exec("COMMIT"); inTx = false;
		if (hasCoord) {
			try { db.exec("DETACH DATABASE coord"); } catch { /* best-effort detach after commit */ }
		}
		const constraintSyncErrors = reconcilePendingConstraintWrites(path, db, factoryId);
		return {
			factory: summary(factoryRow, "managed", takeoverCurrentVersion),
			resumed: true,
			already_managed: false,
			...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
			...(restartSkipped.length > 0 ? { restart_skipped: restartSkipped } : {}),
			...(constraintSyncErrors.length > 0 ? { constraint_sync_errors: constraintSyncErrors } : {}),
		};
	} finally { if (inTx && db) try { db.exec("ROLLBACK"); } catch {} db?.close(); }
}

export interface AddManagerConflict {
	kind: "live" | "dead" | "unknown";
	pid: number;
	incarnation_id: string;
	message: string;
}

function classifyAddManagerConflict(
	factoryRow: Pick<StoredFactory, "name" | "factory_id">,
	existingManager: StoredManager | undefined,
	authRecord: ReturnType<typeof requireAuthority>,
): AddManagerConflict | undefined {
	if (!existingManager || authorityMatches(existingManager, authRecord)) return undefined;
	let alive = true;
	let livenessError: string | undefined;
	try {
		alive = priorManagerCanStillRun(existingManager);
	} catch (error) {
		livenessError = errorMessage(error);
	}
	if (livenessError) {
		return {
			kind: "unknown",
			pid: existingManager.pid,
			incarnation_id: existingManager.incarnation_id,
			message: `Cannot add factory "${factoryRow.name}" (${factoryRow.factory_id}): cannot verify whether prior manager PID ${existingManager.pid} is still alive (${livenessError})`,
		};
	}
	if (alive) {
		return {
			kind: "live",
			pid: existingManager.pid,
			incarnation_id: existingManager.incarnation_id,
			message: `Cannot add factory "${factoryRow.name}" (${factoryRow.factory_id}): currently managed by live Pi session (PID ${existingManager.pid}, incarnation ${existingManager.incarnation_id}). Hand it back or close that session first.`,
		};
	}
	return {
		kind: "dead",
		pid: existingManager.pid,
		incarnation_id: existingManager.incarnation_id,
		message: `Cannot add factory "${factoryRow.name}" (${factoryRow.factory_id}): has a prior manager record (PID ${existingManager.pid}, incarnation ${existingManager.incarnation_id}) that is no longer running; take over management before adding.`,
	};
}

/** Read-only precheck sharing the exact live-vs-dead manager classification used by `addFactory`. */
export function inspectAddManagerConflict(
	path: string,
	factoryIdToken: string,
	authority: ManagerAuthority,
): AddManagerConflict | undefined {
	const factoryId = validateToken(factoryIdToken, "factory_id");
	const authRecord = requireAuthority(authority);
	if (!databaseExists(path)) throw new Error(`Factory not found: ${factoryId}`);
	const db = openPassiveReadTransaction(path);
	try {
		const { factoryRow } = assertFactoryMutable(db, factoryId);
		const version = schemaVersion(db);
		if (version < 2) return undefined;
		const { manager } = verifyEstablishedState(
			factoryRow,
			selectState(db, factoryId),
			selectManager(db, factoryId),
			hasAcceptedInputs(db, factoryId),
		);
		if (manager && selectManagerRelease(db, factoryId, manager, version)) {
			return undefined;
		}
		return classifyAddManagerConflict(factoryRow, manager, authRecord);
	} finally {
		try { db.exec("ROLLBACK"); } catch { /* ignore */ }
		db.close();
	}
}

export interface ListedDaemonMember {
	factory_id: string;
	factory_name?: string;
	added_at: string;
}

export interface DaemonMemberListResult {
	members: ListedDaemonMember[];
	corrupt: Array<{ factory_id?: string; factory_name?: string; error: string }>;
}

/**
 * List daemon-managed factories for startup takeover without creating missing stores
 * or migrating pre-v18 databases. Falls back to a query-only writable handle only when
 * a rollback hot journal exists after an abrupt crash.
 */
export function listDaemonMembersForTakeover(path: string): DaemonMemberListResult {
	const db = openDaemonMemberReadTransaction(path);
	if (!db) return { members: [], corrupt: [] };
	try {
		const version = schemaVersion(db);
		if (version < 18) return { members: [], corrupt: [] };
		const { members: rawMembers, corrupt: rawCorrupt } = selectDaemonMembers(db, version);
		const lookupName = (factoryId: string): string | undefined => {
			try {
				const row = db.prepare("SELECT name FROM factories WHERE factory_id = ?").get(factoryId) as { name?: unknown } | undefined;
				return typeof row?.name === "string" && row.name.length > 0 ? row.name : undefined;
			} catch {
				return undefined;
			}
		};
		const corrupt: DaemonMemberListResult["corrupt"] = rawCorrupt.map(entry => {
			const factory_name = entry.factory_id ? lookupName(entry.factory_id) : undefined;
			return {
				...entry,
				...(factory_name ? { factory_name } : {}),
			};
		});
		const members: ListedDaemonMember[] = [];
		for (const member of rawMembers) {
			const factory_name = lookupName(member.factory_id);
			try {
				const deletion = selectDeletion(db, member.factory_id, version);
				if (deletion) continue;
				if (version >= 19) {
					const manager = selectManager(db, member.factory_id);
					if (manager && selectManagerRelease(db, member.factory_id, manager, version)) {
						// Management was durably released; never take it back even if a stale member row remained.
						continue;
					}
				}
				members.push({
					factory_id: member.factory_id,
					...(factory_name ? { factory_name } : {}),
					added_at: member.added_at,
				});
			} catch (error) {
				corrupt.push({
					factory_id: member.factory_id,
					...(factory_name ? { factory_name } : {}),
					error: errorMessage(error),
				});
			}
		}
		return { members, corrupt };
	} finally {
		try { db.exec("ROLLBACK"); } catch { /* ignore */ }
		db.close();
	}
}

export function addFactory(ctx: ManagementContext, request: AddFactory): AddFactoryResult {
	const { path, coordPath, bootstrap, atCommit } = ctx;
	const factoryId = validateToken(request.factory_id, "factory_id");
	const authRecord = requireAuthority(request.authority);
	if (!databaseExists(path)) throw new Error(`Factory not found: ${factoryId}`);
	let opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
	let db: DatabaseSync | undefined = opened.db;
	let hasCoord = opened.hasCoord;
	let inTx = false;
	try {
		if (!hasCoord && databaseExists(coordPath)) {
			db.close();
			db = undefined;
			opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
			db = opened.db;
			hasCoord = opened.hasCoord;
		}
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		const { factoryRow, version: schema } = assertFactoryMutable(db, factoryId);
		const existingManager = schema >= 2
			? verifyEstablishedState(
				factoryRow,
				selectState(db, factoryId),
				selectManager(db, factoryId),
				hasAcceptedInputs(db, factoryId),
			).manager
			: undefined;
		const existingRelease = existingManager ? selectManagerRelease(db, factoryId, existingManager, schema) : undefined;
		const conflict = existingRelease ? undefined : classifyAddManagerConflict(factoryRow, existingManager, authRecord);
		if (conflict && conflict.kind !== "dead") {
			throw new Error(conflict.message);
		}
		let currentVersion: string;
		const restartSkipped: RestartSkippedDiagnostic[] = [];
		let keptDiagnostics: Array<{ attempt_id: string; task_id: string; reason: string }> = [];
		let replacedManagerIncarnationId: string | undefined;
		if ((conflict?.kind === "dead" || existingRelease) && existingManager) {
			if (
				!existingRelease
				&& (
					typeof request.confirmed_manager_incarnation_id !== "string"
					|| request.confirmed_manager_incarnation_id !== request.confirmed_manager_incarnation_id.trim()
					|| request.confirmed_manager_incarnation_id !== existingManager.incarnation_id
				)
			) {
				throw new Error(
					`Cannot add factory "${factoryRow.name}" (${factoryRow.factory_id}): dead prior manager incarnation (${existingManager.incarnation_id}) was not confirmed; inspect again.`,
				);
			}
			// Validate strict retained history and reconcile proven non-release attempts before replacing authority or upgrading schema.
			currentVersion = schema >= 5
				? loadFactoryVersionCatalog(db, schema, factoryRow, { strictHistory: true }).currentVersion
				: "v1";
			keptDiagnostics = schema >= 4
				? reconcileProvenNonRelease(db, factoryId, realpathSync(path), coordPath, factoryRow.name, bootstrap, hasCoord, entry => restartSkipped.push(entry))
				: [];
			ensureCurrentSchema(db);
			const replacement: Omit<StoredManager, "record_digest"> = {
				factory_id: factoryId,
				incarnation_id: authRecord.incarnation_id,
				authority_digest: authRecord.secret_digest,
				pi_session_id: authRecord.pi_session_id,
				pi_session_file: authRecord.pi_session_file,
				pid: authRecord.pid,
				resumed_at: nextManagerResumedAt(existingManager.resumed_at),
			};
			const updateResult = db.prepare(
				"UPDATE factory_managers SET incarnation_id=?, authority_digest=?, pi_session_id=?, pi_session_file=?, pid=?, resumed_at=?, record_digest=? WHERE factory_id=? AND incarnation_id=? AND record_digest=?",
			).run(
				replacement.incarnation_id,
				replacement.authority_digest,
				replacement.pi_session_id,
				replacement.pi_session_file,
				replacement.pid,
				replacement.resumed_at,
				managerRecordDigest(replacement),
				factoryId,
				existingManager.incarnation_id,
				existingManager.record_digest,
			);
			if (Number(updateResult.changes) !== 1) {
				throw new Error("Add lost an exclusive manager takeover race; inspect and retry explicitly");
			}
			if (!existingRelease) {
				replacedManagerIncarnationId = existingManager.incarnation_id;
			}
		} else {
			ensureCurrentSchema(db);
			currentVersion = loadFactoryVersionCatalog(db, FACTORY_STORAGE_VERSION, factoryRow, { strictHistory: true }).currentVersion;
			if (!existingManager) {
				const manager: Omit<StoredManager, "record_digest"> = {
					factory_id: factoryId,
					incarnation_id: authRecord.incarnation_id,
					authority_digest: authRecord.secret_digest,
					pi_session_id: authRecord.pi_session_id,
					pi_session_file: authRecord.pi_session_file,
					pid: authRecord.pid,
					resumed_at: new Date().toISOString(),
				};
				db.prepare(
					"INSERT INTO factory_managers (factory_id, incarnation_id, authority_digest, pi_session_id, pi_session_file, pid, resumed_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				).run(factoryId, manager.incarnation_id, manager.authority_digest, manager.pi_session_id, manager.pi_session_file, manager.pid, manager.resumed_at, managerRecordDigest(manager));
				const state = buildStateRow(factoryId, 1, 0);
				db.prepare("UPDATE factory_state SET established = ?, last_input_position = ?, record_digest = ? WHERE factory_id = ?").run(state.established, state.last_input_position, state.record_digest, factoryId);
			}
		}
		const existingMember = selectDaemonMember(db, factoryId, FACTORY_STORAGE_VERSION);
		if (!existingMember) {
			insertDaemonMember(db, factoryId);
		}
		// Intentionally preserve factory_controls.stopped; adding never clears a stop fence.
		const stopped = isFactoryStopped(db, factoryId, FACTORY_STORAGE_VERSION);
		atCommit?.("before_commit");
		try {
			db.exec("COMMIT");
			inTx = false;
			atCommit?.("after_commit");
		} catch (error) {
			throw new Error(`Add outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}); inspect with pi-factory status ${factoryRow.factory_id}: ${error}`);
		}
		if (hasCoord) {
			try { db.exec("DETACH DATABASE coord"); } catch { /* best-effort detach after commit */ }
		}
		const constraintSyncErrors = reconcilePendingConstraintWrites(path, db, factoryId);
		return {
			factory: summary(factoryRow, "managed", currentVersion),
			added: true,
			already_managed: !!existingManager && !existingRelease && !replacedManagerIncarnationId,
			already_member: !!existingMember,
			stopped,
			...(replacedManagerIncarnationId ? { replaced_manager_incarnation_id: replacedManagerIncarnationId } : {}),
			...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
			...(restartSkipped.length > 0 ? { restart_skipped: restartSkipped } : {}),
			...(constraintSyncErrors.length > 0 ? { constraint_sync_errors: constraintSyncErrors } : {}),
		};
	} finally {
		if (inTx && db) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db?.close();
	}
}

export function releaseFactory(ctx: Pick<ManagementContext, "path" | "atCommit">, request: ReleaseFactory): ReleaseFactoryResult {
	const { path, atCommit } = ctx;
	const factoryId = validateToken(request.factory_id, "factory_id");
	const auth = requireAuthority(request.authority);
	const db = openWritableDb(path, false);
	if (!db) throw new Error(`Factory not found: ${factoryId}`);
	let inTx = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		const { factoryRow, version, manager } = requireVerifiedManager(db, factoryId, auth, {
			errorMessage: `Management release requires the current live managing session authority for factory ${factoryId}`,
		});
		const currentVersion = version >= 5
			? loadReadCatalog(db, version, factoryRow).currentVersion ?? "v1"
			: "v1";
		const stopped = isFactoryStopped(db, factoryId, version);
		const activeHold = version >= 4 ? Boolean(selectFactoryHold(db, factoryId)) : false;
		const queuedInputs = (db.prepare(
			"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
		).all(factoryId) as unknown[]).map(decodeStoredInputRow).filter(row => row.disposition !== "settled" && row.disposition !== "cleared" && row.disposition !== "discarded").length;
		// Upgrade only after live manager verification passes, so refused removes never migrate older stores.
		ensureCurrentSchema(db);
		const released = insertManagerRelease(db, manager);
		const removedFromDaemon = request.remove_daemon_member ? deleteDaemonMember(db, factoryId) : false;
		atCommit?.("before_commit");
		try {
			db.exec("COMMIT");
			inTx = false;
			atCommit?.("after_commit");
		} catch (error) {
			throw new Error(`Remove outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}); inspect with pi-factory status ${factoryRow.factory_id}: ${error}`);
		}
		return {
			factory: summary(factoryRow, "unmanaged", currentVersion),
			released: true,
			released_at: released.released_at,
			released_incarnation_id: manager.incarnation_id,
			removed_from_daemon: removedFromDaemon,
			stopped,
			queued_inputs: queuedInputs,
			active_hold: activeHold,
		};
	} finally {
		if (inTx && db) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db.close();
	}
}

export function resumeFactory(ctx: ManagementContext, request: Resume): ResumeResult {
	const { path, coordPath, bootstrap, atCommit } = ctx;
	const factoryId = validateToken(request.factory_id, "factory_id");
	const authRecord = requireAuthority(request.authority);
	if (!databaseExists(path)) throw new Error(`Factory not found: ${factoryId}`);
	let opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
	let db: DatabaseSync | undefined = opened.db;
	let hasCoord = opened.hasCoord;
	let inTx = false;
	try {
		if (!hasCoord && databaseExists(coordPath)) {
			db.close();
			db = undefined;
			opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
			db = opened.db;
			hasCoord = opened.hasCoord;
		}
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		const { factoryRow, version: schema } = assertFactoryMutable(db, factoryId);
		const existingManager = schema >= 2
			? verifyEstablishedState(
				factoryRow,
				selectState(db, factoryId),
				selectManager(db, factoryId),
				hasAcceptedInputs(db, factoryId),
			).manager
			: undefined;
		const existingRelease = existingManager ? selectManagerRelease(db, factoryId, existingManager, schema) : undefined;
		if (existingManager && !existingRelease) {
			if (!authorityMatches(existingManager, authRecord)) throw new Error(
				`Factory "${factoryRow.name}" (${factoryRow.factory_id}) is already managed by another session; orphaned or active managers are not replaced in this slice`,
			);
		}
		let currentVersion: string;
		const restartSkipped: RestartSkippedDiagnostic[] = [];
		let keptDiagnostics: Array<{ attempt_id: string; task_id: string; reason: string }> = [];
		if (existingManager && existingRelease) {
			// Validate strict retained history and reconcile proven non-release attempts before replacing released authority.
			currentVersion = schema >= 5
				? loadFactoryVersionCatalog(db, schema, factoryRow, { strictHistory: true }).currentVersion
				: "v1";
			keptDiagnostics = schema >= 4
				? reconcileProvenNonRelease(db, factoryId, realpathSync(path), coordPath, factoryRow.name, bootstrap, hasCoord, entry => restartSkipped.push(entry))
				: [];
			ensureCurrentSchema(db);
			const replacement: Omit<StoredManager, "record_digest"> = {
				factory_id: factoryId,
				incarnation_id: authRecord.incarnation_id,
				authority_digest: authRecord.secret_digest,
				pi_session_id: authRecord.pi_session_id,
				pi_session_file: authRecord.pi_session_file,
				pid: authRecord.pid,
				resumed_at: nextManagerResumedAt(existingManager.resumed_at),
			};
			const updateResult = db.prepare(
				"UPDATE factory_managers SET incarnation_id=?, authority_digest=?, pi_session_id=?, pi_session_file=?, pid=?, resumed_at=?, record_digest=? WHERE factory_id=? AND incarnation_id=? AND record_digest=?",
			).run(
				replacement.incarnation_id,
				replacement.authority_digest,
				replacement.pi_session_id,
				replacement.pi_session_file,
				replacement.pid,
				replacement.resumed_at,
				managerRecordDigest(replacement),
				factoryId,
				existingManager.incarnation_id,
				existingManager.record_digest,
			);
			if (Number(updateResult.changes) !== 1) {
				throw new Error("Resume lost an exclusive manager race; inspect and retry explicitly");
			}
		} else {
			ensureCurrentSchema(db);
			currentVersion = loadFactoryVersionCatalog(db, FACTORY_STORAGE_VERSION, factoryRow, { strictHistory: true }).currentVersion;
			if (!existingManager) {
				const manager: Omit<StoredManager, "record_digest"> = {
					factory_id: factoryId,
					incarnation_id: authRecord.incarnation_id,
					authority_digest: authRecord.secret_digest,
					pi_session_id: authRecord.pi_session_id,
					pi_session_file: authRecord.pi_session_file,
					pid: authRecord.pid,
					resumed_at: new Date().toISOString(),
				};
				db.prepare(
					"INSERT INTO factory_managers (factory_id, incarnation_id, authority_digest, pi_session_id, pi_session_file, pid, resumed_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				).run(factoryId, manager.incarnation_id, manager.authority_digest, manager.pi_session_id, manager.pi_session_file, manager.pid, manager.resumed_at, managerRecordDigest(manager));
				const state = buildStateRow(factoryId, 1, 0);
				db.prepare("UPDATE factory_state SET established = ?, last_input_position = ?, record_digest = ? WHERE factory_id = ?").run(state.established, state.last_input_position, state.record_digest, factoryId);
			}
		}
		if (!request.keep_stop_fence) setFactoryStopped(db, factoryId, false);
		atCommit?.("before_commit");
		try {
			db.exec("COMMIT");
			inTx = false;
			atCommit?.("after_commit");
		} catch (error) {
			throw new Error(`Resume outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}); inspect with /factory inspect ${factoryRow.factory_id} or retry /factory resume ${factoryRow.factory_id}: ${error}`);
		}
		if (hasCoord) {
			try { db.exec("DETACH DATABASE coord"); } catch { /* best-effort detach after commit */ }
		}
		const constraintSyncErrors = reconcilePendingConstraintWrites(path, db, factoryId);
		return {
			factory: summary(factoryRow, "managed", currentVersion),
			resumed: true,
			already_managed: !!existingManager && !existingRelease,
			...(keptDiagnostics.length > 0 ? { retirement_diagnostics: keptDiagnostics } : {}),
			...(restartSkipped.length > 0 ? { restart_skipped: restartSkipped } : {}),
			...(constraintSyncErrors.length > 0 ? { constraint_sync_errors: constraintSyncErrors } : {}),
		};
	} finally {
		if (inTx && db) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db?.close();
	}
}

export function stopFactory(ctx: Pick<ManagementContext, "path">, request: StopFactory): { stopped: boolean } {
	const { path } = ctx;
	const factoryId = validateToken(request.factory_id, "factory_id");
	const auth = requireAuthority(request.authority);
	const db = openWritableDb(path, false);
	if (!db) throw new Error(`Factory not found: ${factoryId}`);
	try {
		return inTransaction(db, () => {
			requireVerifiedManager(db, factoryId, auth, {
				errorMessage: "Factory control requires the current managing session authority",
			});
			ensureCurrentSchema(db);
			setFactoryStopped(db, factoryId, true);
			return { stopped: true };
		});
	} finally { db.close(); }
}

export async function deleteFactory(ctx: ManagementContext, request: DeleteFactory): Promise<DeleteFactoryResult> {
	const { path, coordPath, atCommit } = ctx;
	if ("force" in request && (request as { force?: unknown }).force !== undefined) {
		throw new Error("Delete does not support a force option; settle, clear, discard or review remaining work first");
	}
	if (typeof request.confirm !== "function") throw new Error("Delete requires direct human confirmation, not a confirmed flag");
	const factoryId = validateToken(request.factory_id, "factory_id");
	request.assertAuthority?.();
	const auth = requireAuthority(request.authority);
	let target: DeleteFactoryTarget;
	{
		const { db, hasCoord } = openWritableWithOptionalCoord(path, coordPath, factoryId);
		let inReadTx = false;
		try {
			db.exec("BEGIN");
			inReadTx = true;
			const version = schemaVersion(db);
			if (version === 0) throw new Error(`Factory not found: ${factoryId}`);
			const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
			if (!factoryRow) throw new Error(`Factory not found: ${factoryId}`);
			verifyStoredFactory(factoryRow);
			const existingDeletion = selectDeletion(db, factoryId, version);
			if (existingDeletion) {
				return alreadyDeletedResult(factoryRow, existingDeletion);
			}
			if (version < 2) {
				throw unmanagedFactoryError(factoryRow, true);
			}
			const { state, manager } = verifyEstablishedState(factoryRow, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
			if (!manager || selectManagerRelease(db, factoryId, manager, version)) {
				throw unmanagedFactoryError(factoryRow, true);
			}
			if (!authorityMatches(manager, auth)) {
				throw new Error(`Factory deletion requires the current managing session authority for "${factoryRow.name}" (${factoryRow.factory_id}); run from the active managing session or /factory takeover ${factoryRow.factory_id} if that session died`);
			}
			const { blockers, currentVersion } = collectDeleteBlockers(ctx, db, hasCoord, version, factoryRow, state);
			if (blockers.length > 0) {
				throw new Error(`Cannot delete factory "${factoryRow.name}" (${factoryRow.factory_id}): ${blockers.join("; ")}`);
			}
			target = Object.freeze({
				factory_id: factoryRow.factory_id,
				name: factoryRow.name,
				current_version: currentVersion,
				consequences: `Deleting "${factoryRow.name}" (${factoryRow.factory_id}) is permanent and cannot be undone. Definition versions, receipts, inputs, attempts and run evidence are kept, and the name stays reserved.`,
			});
		} finally {
			if (inReadTx) try { db.exec("ROLLBACK"); } catch { /* ignore */ }
			db.close();
		}
	}

	if (!(await request.confirm(target))) {
		return {
			deleted: false,
			already_deleted: false,
			factory_id: target.factory_id,
			name: target.name,
			message: `Deletion of "${target.name}" (${target.factory_id}) cancelled; nothing changed`,
		};
	}
	request.assertAuthority?.();
	let opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
	let db: DatabaseSync | undefined = opened.db;
	let hasCoord = opened.hasCoord;
	let inTx = false;
	try {
		if (!hasCoord && databaseExists(coordPath)) {
			db.close();
			db = undefined;
			opened = openWritableWithOptionalCoord(path, coordPath, factoryId);
			db = opened.db;
			hasCoord = opened.hasCoord;
		}
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		const commitVersion = schemaVersion(db);
		const currentRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
		if (!currentRow || currentRow.factory_id !== target.factory_id || currentRow.name !== target.name) {
			throw deleteTargetChangedError();
		}
		verifyStoredFactory(currentRow);
		const commitDeletion = selectDeletion(db, factoryId, commitVersion);
		if (commitDeletion) {
			db.exec("ROLLBACK");
			inTx = false;
			return alreadyDeletedResult(currentRow, commitDeletion);
		}
		if (commitVersion < 2) {
			throw deleteTargetChangedError();
		}
		const { state: commitState, manager: commitManager } = verifyEstablishedState(currentRow, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
		const liveAuth = requireAuthority(request.authority);
		if (!commitManager || selectManagerRelease(db, factoryId, commitManager, commitVersion) || !authorityMatches(commitManager, liveAuth)) {
			throw deleteTargetChangedError(`managing session authority changed for "${currentRow.name}" (${currentRow.factory_id})`);
		}
		request.assertAuthority?.();
		const { blockers: commitBlockers, currentVersion: commitCurrentVersion } = collectDeleteBlockers(ctx, db, hasCoord, commitVersion, currentRow, commitState);
		if (commitCurrentVersion !== target.current_version) {
			throw deleteTargetChangedError(`current version changed from ${target.current_version} to ${commitCurrentVersion}`);
		}
		if (commitBlockers.length > 0) {
			throw deleteTargetChangedError(commitBlockers.join("; "));
		}
		ensureCurrentSchema(db);
		const deletionRow = buildFactoryDeletionRow({
			factory_id: currentRow.factory_id,
			deleted_at: new Date().toISOString(),
			incarnation_id: liveAuth.incarnation_id,
			pi_session_id: liveAuth.pi_session_id,
			pi_session_file: liveAuth.pi_session_file,
			pid: liveAuth.pid,
		});
		db.prepare(
			"INSERT INTO factory_deletions (factory_id, deleted_at, incarnation_id, pi_session_id, pi_session_file, pid, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?)",
		).run(
			deletionRow.factory_id,
			deletionRow.deleted_at,
			deletionRow.incarnation_id,
			deletionRow.pi_session_id,
			deletionRow.pi_session_file,
			deletionRow.pid,
			deletionRow.record_digest,
		);
		atCommit?.("before_commit");
		db.exec("COMMIT");
		inTx = false;
		atCommit?.("after_commit");
		const deletion = toDeletionInfo(deletionRow);
		return {
			deleted: true,
			already_deleted: false,
			factory_id: currentRow.factory_id,
			name: currentRow.name,
			deletion,
			message: `Deleted factory "${currentRow.name}" (${currentRow.factory_id})`,
		};
	} finally {
		if (inTx && db) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db?.close();
	}
}
