import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stripVTControlCharacters } from "node:util";
import { cancelPath, readRunCancelRecordSafe } from "../bootstrap/cancellation.ts";
import { FACTORY_TERMINALS_CLOSED_FILE } from "../bootstrap/checkout-observation.ts";
import { listProposalRows, proposalView } from "../bootstrap/constraint-proposals.ts";
import {
	evaluateDiscardedNonReleaseStructure,
	evaluateTerminallySupersededStructure,
	isDiscardedNonReleaseTail,
	PROVEN_NON_RELEASE_ERROR,
	readAndValidateManagedManifest,
	resolveCheckoutIdentity,
	validateManagedManifestIdentity,
	verifyFactoryNonReleaseEvidence,
	type TerminallySupersededSiblingView,
} from "../bootstrap/factory-evidence.ts";
import {
	FACTORY_STORAGE_VERSION,
	MISSING_DELETION_TABLE_ERROR,
	MISSING_OUTCOME_TABLE_ERROR,
	parseVersionToken,
	RESTART_MAX_LIMIT,
	RESTART_MIN_LIMIT,
	VALID_HOLD_STATES,
	validateInputOutcomeRow,
	type StoredAttempt,
	type StoredCheckoutHold,
	type StoredFactory,
	type StoredFactoryDeletion,
	type StoredFactoryHold,
	type StoredInput,
	type StoredInputOutcome,
	type StoredManagedRun,
	type StoredManager,
	type StoredRestart,
	type StoredState,
} from "../bootstrap/factory-records.ts";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import type { SettlementObservations } from "../bootstrap/factory-settlement.ts";
import { currentAttempt } from "../bootstrap/handoff.ts";
import type { SteeringProjection } from "../bootstrap/lifecycle.ts";
import { attemptKey, finalizePath, readEscalation, reviewLoopFor } from "../bootstrap/review-loop.ts";
import { readNodeSuccessions } from "../bootstrap/succession-store.ts";
import {
	coordAnchorPath,
	coordMetaRecordDigest,
	dispositionPath,
	errorMessage,
	parseCoordAnchor,
	parseManifest,
	pathEntryExists,
	readRegularJsonNoSymlink,
	resultPath,
	type BootstrapManifest,
	type FactoryManagedInfo,
} from "../bootstrap/session-store.ts";
import {
	projectSteeringNotes,
	readSteeringRecords,
	scrubSteeringNoteText,
	STEERING_DISPLAY_MAX_CHARS,
	summarizeSteeringProjection,
	type SteeringNodeState,
	type SteeringRunContext,
} from "../bootstrap/steering.ts";
import {
	firstWaitingInput,
	MAX_QUEUED_INPUTS,
	queueOccupancy,
	validateSubmissionReference,
	verifyQueueCompleteness,
	verifyQueueSummary,
} from "./admission.ts";
import { authorityMatches, requireAuthority } from "./authority.ts";
import { verifyConstraintProposalEligibility } from "./proposals.ts";
import { resolveInputTarget, type InputMatchCandidate } from "./queue.ts";
import { isManagedByRun } from "./run-manager.ts";
import { reconciledRequests } from "./requests.ts";
import { resolveRestartReportLookup } from "./restart-report.ts";
import { readBoundedRegularJsonIfExists, resolveRunObservations } from "./viewer/attempt-resolution.ts";
import { sanitizeOperatorText } from "./viewer/sanitize.ts";
import { nodeFailureSummary } from "./failure-summary.ts";
import {
	checkSelfSessionPreReleaseNonRelease,
	CLEARANCE_ACTION,
	CLEARANCE_CONSEQUENCES,
	decodeClearance,
	decodeSettlement,
	isPreReleaseAttemptCancelled,
	requiresNonReleaseEvidence,
	selectAttemptsWithTokens,
	validateNonReleaseEvidence,
	verifyAttemptRow,
	verifyHistoricalNonReleaseRun,
	verifyTerminallySupersededRunRowInDb,
} from "./settlement.ts";
import {
	assertNoSymlinkComponents,
	classifyRestartRows,
	databaseExists,
	decodeStoredAttemptRow,
	decodeStoredInputRow,
	digest,
	FACTORY_RUNTIME_ASSUMPTIONS,
	hasAcceptedInputs,
	hasTable,
	inspectCoordContinuityReadOnly,
	inspectPassiveRelease,
	isFactoryStopped,
	loadFactoryVersionCatalog,
	loadReadCatalog,
	openPassiveReadTransaction,
	readFailure,
	resolveBoundVersion,
	schemaVersion,
	selectCheckoutHoldsForFactory,
	selectCheckoutHoldsForIdentity,
	selectDaemonMember,
	selectDeletion,
	selectFactoryHold,
	selectManagedRunsForCheckout,
	selectManagedRunsForCheckoutKey,
	selectManagedRunsForFactory,
	lookupRestartReportForAttemptLaunch,
	restartReportFromStored,
	selectRestartReportRow,
	isReplacedDiscardedRestart,
	remainingRestartsFor,
	restartTriggerLabel,
	selectManager,
	selectManagerRelease,
	selectPendingRestartForInput,
	selectPointer,
	selectRestartRows,
	selectRestartRowsForInput,
	selectState,
	summarizeNodePolicies,
	summary,
	toDeletionInfo,
	toPendingRestartView,
	toRestartRecordView,
	unmanagedFactoryError,
	validateToken,
	verifyEstablishedState,
	verifyInputRow,
	verifyPointerRow,
	verifyStoredFactory,
	withDeletionMetadata,
	type AttemptSummary,
	type AttentionItem,
	type Binding,
	type BindingView,
	type CapacityView,
	type ClearanceEligibility,
	type Definition,
	type Factory,
	type FactoryBootstrapService,
	type FactoryNodePolicySummary,
	type FactoryOperationsOptions,
	type FactoryRead,
	type HeadStatus,
	type Identity,
	type InputOutcomeView,
	type InputReceipt,
	type Inspection,
	type ListProposals,
	type ManagementState,
	type NonReleaseEvidenceReader,
	type ProposalsListResult,
	type ReadCatalog,
	type ReceiptRunView,
	type VerifyManager,
} from "./storage.ts";
import { deriveAttemptNodeCounts } from "./telemetry.ts";

function readSteeringProjectionForAttempt(attempt: AttemptSummary, expectedTokenDigest: string | null | undefined): SteeringProjection | undefined {
	const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
	if (attempt.run?.session_dir_removed || !existsSync(sessionDir)) {
		return { available: false, unavailable_reason: "session_dir_removed" };
	}
	let records: ReturnType<typeof readSteeringRecords>;
	try {
		records = readSteeringRecords(sessionDir, { task_id: attempt.task_id });
		if (records.notes.length && (!expectedTokenDigest || records.notes.some(note => digest(note.run_token) !== expectedTokenDigest))) {
			throw new Error("Steering run_token mismatch with the authorized factory attempt");
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(sessionDir)) {
			return { available: false, unavailable_reason: "session_dir_removed" };
		}
		return {
			available: false,
			unavailable_reason: "run_evidence_unavailable",
			error: scrubSteeringNoteText(errorMessage(error), {
				maxChars: STEERING_DISPLAY_MAX_CHARS,
				blockedPaths: [attempt.canonical_checkout, sessionDir],
				redactGenericPaths: true,
			}),
		};
	}
	if (records.notes.length === 0) return undefined;
	let manifest: BootstrapManifest | undefined;
	try {
		const manifestFile = join(sessionDir, "manifest.json");
		if (pathEntryExists(manifestFile)) {
			manifest = parseManifest(readRegularJsonNoSymlink<unknown>(manifestFile, "run manifest"), attempt.task_id);
		}
	} catch {
		manifest = undefined;
	}
	const runCancel = readRunCancelRecordSafe(sessionDir, attempt.task_id);
	const outcome = attempt.run?.outcome as { terminal?: unknown; state?: unknown } | undefined;
	const settled = attempt.historical === true
		|| (attempt.settlement as { settled?: boolean } | undefined)?.settled === true
		|| attempt.state === "settled"
		|| attempt.state === "cleared"
		|| attempt.run?.status === "cleaned"
		|| attempt.run?.status === "error"
		|| outcome?.terminal === true;
	const runContext: SteeringRunContext = {
		status: attempt.run?.status ?? manifest?.status ?? "applied",
		phase: attempt.run?.phase ?? manifest?.phase ?? "released",
		session_dir_removed: false,
		run_cancelled: Boolean(runCancel.record) || (attempt.run?.status === "error" && attempt.run?.phase === "cancelled"),
		outcome_terminal: settled,
		...(typeof outcome?.state === "string" ? { outcome_state: outcome.state } : {}),
	};
	const nodesByInstance = new Map<string, SteeringNodeState>();
	const pendingNodes = Array.isArray(attempt.run?.pending) ? new Set(attempt.run.pending) : undefined;
	const inspectNodeState = (instanceId: string, nodeId: string, kind?: BootstrapManifest["pane_manifest"][number]["kind"]): SteeringNodeState => {
		const base = { node_id: nodeId, instance_id: instanceId, ...(kind ? { kind } : {}) };
		if (settled || runContext.run_cancelled) {
			return { ...base, execution: "succeeded" };
		}
		if (pendingNodes && !pendingNodes.has(nodeId)) {
			return { ...base, execution: "succeeded" };
		}
		const manifestEntry = manifest?.pane_manifest.find(e => e.instance_id === instanceId);
		const loop = reviewLoopFor(manifest?.review_plan, instanceId);
		const latestAttempt = loop && manifest?.review_plan && manifestEntry
			? currentAttempt(manifest, manifestEntry)?.number ?? 1
			: 1;
		const key = loop && manifest?.review_plan ? attemptKey(manifest.review_plan, instanceId, latestAttempt) : instanceId;
		const finalized = Boolean(
			loop && (pathEntryExists(finalizePath(sessionDir, instanceId)) || pathEntryExists(finalizePath(sessionDir, loop.reviewer))),
		);
		if (finalized) return { ...base, execution: "succeeded", finalized: true };
		if (pathEntryExists(cancelPath(sessionDir, instanceId))) return { ...base, execution: "cancelled" };
		if (
			pathEntryExists(join(sessionDir, `${key}.error.json`))
			|| (latestAttempt === 1 && pathEntryExists(join(sessionDir, `${instanceId}.error.json`)))
		) {
			return { ...base, execution: "needs_attention", error: "worker error" };
		}
		if (pathEntryExists(dispositionPath(sessionDir, key))) return { ...base, execution: "cancelled" };
		if (pathEntryExists(resultPath(sessionDir, key))) {
			return loop ? { ...base, execution: "succeeded", parked: true } : { ...base, execution: "succeeded" };
		}
		return { ...base, execution: "running" };
	};
	for (const entry of manifest?.pane_manifest ?? []) {
		nodesByInstance.set(entry.instance_id, inspectNodeState(entry.instance_id, entry.node_id, entry.kind));
	}
	for (const note of records.notes) {
		if (!nodesByInstance.has(note.instance_id)) {
			nodesByInstance.set(note.instance_id, inspectNodeState(note.instance_id, note.node_id));
		}
	}
	const projected = projectSteeringNotes(records, runContext, nodesByInstance);
	return summarizeSteeringProjection({
		projected,
		blockedPaths: [attempt.canonical_checkout, sessionDir],
		...(manifest ? { nodeIds: manifest.pane_manifest.map(entry => entry.node_id) } : {}),
	});
}

function bindingView(
	request: { bound_version: string },
	row: StoredFactory,
	catalog: ReadCatalog | undefined,
	catalogError: string | undefined,
): BindingView {
	const boundVersion = parseVersionToken(request.bound_version, "bound_version").version;
	const base = { factory_id: row.factory_id, factory_name: row.name, bound_version: boundVersion, runtime_assumptions: FACTORY_RUNTIME_ASSUMPTIONS };
	if (!catalog) return { ...base, bound_retained: false, error: catalogError ?? "Factory version evidence is unavailable" };
	const bound = resolveBoundVersion(catalog, row, boundVersion);
	return {
		...base,
		// Absent when the pointer is damaged; present with `current_error` when only the current version's definition is.
		...(catalog.currentVersion !== undefined ? { current_version: catalog.currentVersion, bound_matches_current: catalog.currentVersion === boundVersion } : {}),
		...(catalog.currentError ? { current_error: catalog.currentError } : {}),
		bound_retained: Boolean(bound.definition),
		...(bound.error ? { error: bound.error } : {}),
		...(bound.definition ? { node_policies: summarizeNodePolicies(bound.definition) } : {}),
	};
}

/**
 * Recorded physical checkout keys of the attempts that ran on `checkout`. A hold is matched by physical key so a renamed checkout still finds its own
 * hold; keys of attempts on other checkouts are never mixed in, because a head retargeted to another checkout must not mistake an active run's hold
 * on its own checkout for a hold on the head's checkout.
 */
export function attemptCheckoutKeysFor(attempts: readonly AttemptSummary[], keys: ReadonlyMap<string, string>, checkout: string): string[] {
	return attempts
		.filter(attempt => attempt.canonical_checkout === checkout)
		.map(attempt => keys.get(attempt.attempt_id))
		.filter((key): key is string => key !== undefined);
}

export function collectCheckoutEvidence(
	db: DatabaseSync,
	params: {
		coordVersion: 0 | 2;
		retainedCheckout: string;
		liveCheckout: string;
		liveCheckoutKey?: string;
		extraCheckouts?: string[];
		extraCheckoutKeys?: string[];
		attemptCheckoutKeys?: string[];
		factoryId: string;
		factoryDbPath: string;
	},
): {
	checkoutHold: StoredCheckoutHold | undefined;
	checkoutHoldConflictError?: string;
	checkoutManagedRuns: StoredManagedRun[];
	factoryCheckoutHolds: StoredCheckoutHold[];
	managedRuns: StoredManagedRun[];
} {
	if (params.coordVersion !== 2) {
		return { checkoutHold: undefined, checkoutManagedRuns: [], factoryCheckoutHolds: [], managedRuns: [] };
	}
	const paths = [params.retainedCheckout];
	if (params.liveCheckout !== params.retainedCheckout) paths.push(params.liveCheckout);
	for (const extra of params.extraCheckouts ?? []) {
		if (extra && !paths.includes(extra)) paths.push(extra);
	}
	const keys = [...new Set([
		...(params.liveCheckoutKey ? [params.liveCheckoutKey] : []),
		...(params.extraCheckoutKeys ?? []),
		...(params.attemptCheckoutKeys ?? []),
	])];

	const matchingHolds = selectCheckoutHoldsForIdentity(db, paths, keys);
	const checkoutHold = matchingHolds[0];
	const checkoutHoldConflictError = matchingHolds.length > 1
		? `Conflicting checkout holds match ${params.retainedCheckout}: ${matchingHolds.map(h => `${h.canonical_checkout} (${h.checkout_key}, task ${h.task_id})`).join(", ")}`
		: undefined;

	const byTask = new Map<string, StoredManagedRun>();
	for (const p of paths) {
		for (const row of selectManagedRunsForCheckout(db, p)) byTask.set(row.task_id, row);
	}
	for (const k of keys) {
		for (const row of selectManagedRunsForCheckoutKey(db, k)) byTask.set(row.task_id, row);
	}
	return {
		checkoutHold,
		checkoutHoldConflictError,
		checkoutManagedRuns: [...byTask.values()],
		factoryCheckoutHolds: selectCheckoutHoldsForFactory(db, params.factoryId, params.factoryDbPath),
		managedRuns: selectManagedRunsForFactory(db, params.factoryId, params.factoryDbPath),
	};
}

function classifyHeadBlockKind(errorMessageText: string): "preflight" | "compatibility" | "ceiling" {
	if (/ceiling/i.test(errorMessageText)) return "ceiling";
	if (/unsupported|canonical checkout mismatch|incompatible/i.test(errorMessageText)) return "compatibility";
	return "preflight";
}

function readHolderBoundVersion(checkoutHold: StoredCheckoutHold, coordDbPath: string, bootstrap: NonReleaseEvidenceReader): string {
	assertNoSymlinkComponents(checkoutHold.factory_db_path);
	if (!databaseExists(checkoutHold.factory_db_path)) {
		throw new Error(`Holder factory database is missing: ${checkoutHold.factory_db_path}`);
	}
	const db = openPassiveReadTransaction(checkoutHold.factory_db_path);
	try {
		const ver = schemaVersion(db);
		if (ver < 4) throw new Error(`Unsupported holder factory storage version ${ver}`);
		const row = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(checkoutHold.attempt_id) as StoredAttempt | undefined;
		if (!row) throw new Error(`Missing holder attempt ${checkoutHold.attempt_id}`);
		verifyAttemptRow(row);
		// Use the owner's applicability guard and original routed evaluator, not the
		// observer's Bootstrap root or status-normalized manifest.
		if (requiresNonReleaseEvidence(row)) {
			if (row.state === "proven_not_released") {
				verifyHistoricalNonReleaseRun(row, checkoutHold.factory_id, checkoutHold.factory_name, checkoutHold.factory_db_path, coordDbPath, bootstrap);
			} else {
				validateNonReleaseEvidence(row, checkoutHold.factory_id, checkoutHold.factory_name, checkoutHold.factory_db_path, coordDbPath, bootstrap);
			}
		}
		return parseVersionToken(row.bound_version, "holder bound_version").version;
	} finally {
		db.close();
	}
}

function verifyCrossRootHistoricalRun(runRow: StoredManagedRun, checkoutHold: StoredCheckoutHold, coordDbPath: string, bootstrap: NonReleaseEvidenceReader): boolean {
	try {
		assertNoSymlinkComponents(checkoutHold.factory_db_path);
		if (!databaseExists(checkoutHold.factory_db_path)) return false;
		const holderDb = openPassiveReadTransaction(checkoutHold.factory_db_path);
		try {
			const raw = holderDb.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(runRow.attempt_id) as StoredAttempt | undefined;
			if (!raw) return false;
			const attempt = verifyAttemptRow(raw);
			if (attempt.state !== "proven_not_released" || attempt.release_authorized || attempt.factory_id !== checkoutHold.factory_id || attempt.input_id !== checkoutHold.input_id || attempt.task_id !== runRow.task_id || runRow.request_id_digest !== digest(attempt.request_id)) return false;
			verifyHistoricalNonReleaseRun(raw, checkoutHold.factory_id, checkoutHold.factory_name, checkoutHold.factory_db_path, coordDbPath, bootstrap);
			return true;
		} finally { holderDb.close(); }
	} catch { return false; }
}

export function verifyCrossRootTerminallySupersededRun(runRow: StoredManagedRun, coordDbPath: string, bootstrap: NonReleaseEvidenceReader): boolean {
	try {
		assertNoSymlinkComponents(runRow.factory_db_path);
		assertNoSymlinkComponents(coordDbPath);
		if (!databaseExists(runRow.factory_db_path) || !databaseExists(coordDbPath)) return false;
		const anchorPath = coordAnchorPath(coordDbPath);
		if (!pathEntryExists(anchorPath) || !lstatSync(anchorPath).isFile()) return false;
		const anchor = parseCoordAnchor(readRegularJsonNoSymlink<unknown>(anchorPath, "coordination continuity anchor"));
		if (anchor.state !== "committed") return false;
		const holderDb = openPassiveReadTransaction(runRow.factory_db_path, { coordPath: coordDbPath });
		try {
			const ver = schemaVersion(holderDb);
			const coordVer = Number(holderDb.prepare("PRAGMA coord.user_version").get()?.user_version);
			if (ver < 4 || coordVer !== 2) return false;
			const coordMeta = holderDb.prepare("SELECT id, anchor_id, created_at, record_digest FROM coord.coord_meta WHERE id = 1").get() as
				| { id: number; anchor_id: string; created_at: string; record_digest: string }
				| undefined;
			if (!coordMeta || coordMetaRecordDigest(coordMeta.id, coordMeta.anchor_id, coordMeta.created_at) !== coordMeta.record_digest || coordMeta.anchor_id !== anchor.anchor_id) {
				return false;
			}
			const factoryRow = holderDb.prepare("SELECT factory_id, name, definition, digest FROM main.factories WHERE factory_id = ?").get(runRow.factory_id) as StoredFactory | undefined;
			if (!factoryRow) return false;
			verifyStoredFactory(factoryRow);
			return verifyTerminallySupersededRunRowInDb(holderDb, runRow, factoryRow.name, realpathSync(runRow.factory_db_path), realpathSync(coordDbPath), bootstrap);
		} finally {
			holderDb.close();
		}
	} catch {
		return false;
	}
}

function inspectCrossRootHoldProof(
	checkoutHold: StoredCheckoutHold,
	coordDbPath: string,
	bootstrap: NonReleaseEvidenceReader,
): string | undefined {
	const formatHoldReason = (reason: string | undefined, fallback: string): string => {
		if (!reason) return fallback;
		return /checkout/i.test(reason) ? reason : `Checkout hold for ${checkoutHold.task_id}: ${reason}`;
	};
	const holderSessionDir = join(checkoutHold.canonical_checkout, ".pi", "agent-sessions", checkoutHold.task_id);
	const holderManifestPath = join(holderSessionDir, "manifest.json");
	const holderReleasePath = join(holderSessionDir, "release.json");
	try {
		assertNoSymlinkComponents(holderSessionDir);
		const sessionExists = pathEntryExists(holderSessionDir);
		const releaseExists = pathEntryExists(holderReleasePath);
		const boundVersion = readHolderBoundVersion(checkoutHold, coordDbPath, bootstrap);
		if (!sessionExists && !releaseExists) {
			const expectedMeta: FactoryManagedInfo = {
				version: 1,
				factory_id: checkoutHold.factory_id,
				factory_name: checkoutHold.factory_name,
				input_id: checkoutHold.input_id,
				attempt_id: checkoutHold.attempt_id,
				request_id: checkoutHold.request_id,
				bound_version: boundVersion,
				canonical_checkout: checkoutHold.canonical_checkout,
				checkout_key: checkoutHold.checkout_key,
				state_db_path: checkoutHold.factory_db_path,
				coord_db_path: coordDbPath,
			};
			const check = inspectPassiveRelease({
				taskId: checkoutHold.task_id,
				token: "",
				sessionDir: holderSessionDir,
				sessionDirRemoved: true,
				primaryMeta: expectedMeta,
			}, checkoutHold.factory_db_path, coordDbPath);
			if (checkoutHold.state === "released") {
				return formatHoldReason(check.reason, `Checkout hold for ${checkoutHold.task_id} is released without release.json marker`);
			}
			if (check.kind !== "held") {
				return formatHoldReason(check.reason, `Checkout hold for ${checkoutHold.task_id} has inconsistent durable proof (${check.kind})`);
			}
			return undefined;
		}
		const rawHolderManifest = readRegularJsonNoSymlink<unknown>(holderManifestPath, `Checkout hold ${checkoutHold.task_id} run manifest.json`);
		const holderBoundVersion =
			rawHolderManifest && typeof rawHolderManifest === "object" && !Array.isArray(rawHolderManifest)
			&& (rawHolderManifest as Record<string, unknown>).factory_managed
			&& typeof (rawHolderManifest as Record<string, unknown>).factory_managed === "object"
				? parseVersionToken(
					((rawHolderManifest as Record<string, unknown>).factory_managed as Record<string, unknown>).bound_version,
					"holder bound_version",
				).version
				: boundVersion;
		const expectedMeta: FactoryManagedInfo = {
			version: 1,
			factory_id: checkoutHold.factory_id,
			factory_name: checkoutHold.factory_name,
			input_id: checkoutHold.input_id,
			attempt_id: checkoutHold.attempt_id,
			request_id: checkoutHold.request_id,
			bound_version: holderBoundVersion,
			canonical_checkout: checkoutHold.canonical_checkout,
			checkout_key: checkoutHold.checkout_key,
			state_db_path: checkoutHold.factory_db_path,
			coord_db_path: coordDbPath,
		};
		const holderManifest = readAndValidateManagedManifest({
			manifestPath: holderManifestPath,
			taskId: checkoutHold.task_id,
			expectedSessionDir: holderSessionDir,
			expectedMeta,
			sourceLabel: `Checkout hold ${checkoutHold.task_id} run manifest.json`,
		});
		const check = inspectPassiveRelease({
			taskId: checkoutHold.task_id,
			token: holderManifest.token,
			sessionDir: holderSessionDir,
			sessionDirRemoved: holderManifest.session_dir_removed,
			primaryMeta: holderManifest.factory_managed,
		}, checkoutHold.factory_db_path, coordDbPath);
		if (check.kind === "uncertain") {
			return formatHoldReason(check.reason, `Checkout hold for ${checkoutHold.task_id} has uncertain release proof`);
		}
		if (checkoutHold.state === "released" && check.kind !== "released") {
			return formatHoldReason(check.reason, `Checkout hold for ${checkoutHold.task_id} is released without valid release proof`);
		}
		if (checkoutHold.state !== "released" && check.kind !== "held") {
			return formatHoldReason(check.reason, `Checkout hold for ${checkoutHold.task_id} has state "${checkoutHold.state}" contradicting release proof`);
		}
		return undefined;
	} catch (error) {
		return `Checkout hold for ${checkoutHold.task_id} failed release proof check: ${errorMessage(error)}`;
	}
}

export type InspectLaunchEvidenceParams = {
	factory: Identity;
	factoryDbPath: string;
	coordDbPath: string;
	definition: Definition;
	currentVersion?: string;
	definitionsByVersion?: Map<string, Definition>;
	versionErrors?: Map<string, string>;
	/** Set when the FIFO head's bound version cannot be loaded; `definition` is then only a stand-in for checkout evidence and the head is blocked. */
	headVersionError?: string;
	/** Why the current pointer's version cannot be verified. Launch refuses on exactly this, so the head is reported blocked with the same cause. */
	currentVersionError?: string;
	managed: boolean;
	inputs: InputReceipt[];
	attempts: AttemptSummary[];
	attemptTokenDigests?: Map<string, string | null>;
	attemptNonceDigests?: Map<string, string | null>;
	attemptCheckoutKeys?: Map<string, string>;
	pendingRestartInputIds?: ReadonlySet<string>;
	pendingNonReleaseRestartByInput?: ReadonlyMap<string, StoredRestart>;
	discardedNonReleaseAttemptIds?: ReadonlySet<string>;
	restartedLinks?: ReadonlyMap<string, string>;
	steeringByTask?: Map<string, SteeringProjection | undefined>;
	factoryHold: StoredFactoryHold | undefined;
	checkoutHold: StoredCheckoutHold | undefined;
	checkoutHoldConflictError?: string;
	checkoutManagedRuns: StoredManagedRun[];
	factoryCheckoutHolds: StoredCheckoutHold[];
	managedRuns: StoredManagedRun[];
	coordContinuityError?: string;
	skipCrossRootProofCheck?: boolean;
	observeReleased?: FactoryOperationsOptions["observeReleased"];
	pendingRequests?: DirectionRequestView[];
	bootstrap: FactoryBootstrapService;
};

export function inspectLaunchEvidenceDetail(params: InspectLaunchEvidenceParams): {
	capacity: CapacityView;
	attempts: AttemptSummary[];
	head_status: HeadStatus;
	uncertainty: string[];
	interventions?: AttentionItem[];
	foreignProblems: ReadonlySet<string>;
	unsettledAttemptIds: ReadonlySet<string>;
} {
	const {
		factory,
		factoryDbPath,
		coordDbPath,
		definition,
		currentVersion,
		definitionsByVersion,
		versionErrors,
		headVersionError,
		currentVersionError,
		managed,
		inputs,
		attempts,
		attemptTokenDigests,
		attemptNonceDigests,
		attemptCheckoutKeys,
		pendingRestartInputIds,
		pendingNonReleaseRestartByInput,
		discardedNonReleaseAttemptIds,
		restartedLinks,
		factoryHold,
		checkoutHold,
		checkoutHoldConflictError,
		checkoutManagedRuns,
		factoryCheckoutHolds,
		managedRuns,
		coordContinuityError,
		skipCrossRootProofCheck,
		bootstrap,
	} = params;
	const uncertainty: string[] = [];
	const foreignProblems = new Set<string>();
	const checkoutUncertainty: string[] = [];
	const recordCheckoutUncertainty = (msg: string) => {
		uncertainty.push(msg);
		checkoutUncertainty.push(msg);
	};
	if (coordContinuityError) {
		recordCheckoutUncertainty(coordContinuityError);
	}
	if (checkoutHoldConflictError) {
		recordCheckoutUncertainty(checkoutHoldConflictError);
	}
	const attemptById = new Map(attempts.map(a => [a.attempt_id, a]));
	const inputById = new Map(inputs.map(i => [i.input_id, i]));
	const managedRunByAttempt = new Map(managedRuns.map(r => [r.attempt_id, r]));
	const checkoutManagedRunByTask = new Map(checkoutManagedRuns.map(r => [r.task_id, r]));
	const canonicalCheckout = definition.project_cwd;

	let liveResolvedCheckout = canonicalCheckout;
	let liveCheckoutKey: string | undefined;
	try {
		const liveIdentity = resolveCheckoutIdentity(canonicalCheckout);
		liveResolvedCheckout = liveIdentity.canonical_checkout;
		liveCheckoutKey = liveIdentity.checkout_key;
		if (liveResolvedCheckout !== canonicalCheckout) {
			recordCheckoutUncertainty(`Canonical checkout ${canonicalCheckout} now resolves to ${liveResolvedCheckout}`);
		}
	} catch {
		// Missing checkout is surfaced at preflight / head_status.
	}

	const requestingAttempts = new Set(params.pendingRequests?.map(item => item.attempt_id));
	const isBaseTerminallySuperseded = (attempt: AttemptSummary): boolean => {
		const expectedKey = attemptCheckoutKeys?.get(attempt.attempt_id);
		const inputRow = inputById.get(attempt.input_id);
		if (!expectedKey || !inputRow) return false;
		if (!attemptTokenDigests?.has(attempt.attempt_id) || !attemptNonceDigests?.has(attempt.attempt_id)) return false;
		const attemptTokenDigest = attemptTokenDigests.get(attempt.attempt_id);
		const attemptNonceDigest = attemptNonceDigests.get(attempt.attempt_id);
		if (attemptTokenDigest === undefined || attemptNonceDigest === undefined) return false;
		const siblings: TerminallySupersededSiblingView[] = attempts
			.filter(item => item.factory_id === factory.factory_id && item.input_id === attempt.input_id)
			.map(item => ({
				attempt_id: item.attempt_id,
				factory_id: item.factory_id,
				input_id: item.input_id,
				bound_version: item.bound_version,
				state: item.state,
				release_authorized: item.release_authorized,
				release_authorized_at: item.release_authorized_at,
				release_token_digest: attemptTokenDigests?.get(item.attempt_id) ?? null,
				release_nonce_digest: attemptNonceDigests?.get(item.attempt_id) ?? null,
				has_terminal_record: item.state === "settled"
					? Boolean(item.settlement ?? decodeSettlement(item.error ?? null))
					: item.state === "cleared"
						? Boolean(item.clearance ?? decodeClearance(item.error ?? null))
						: false,
			}));
		const inputAttempts = attempts.filter(item => item.factory_id === factory.factory_id && item.input_id === attempt.input_id);
		const tailAttempt = inputAttempts[inputAttempts.length - 1];
		const hasDiscardedTail = isDiscardedNonReleaseTail(tailAttempt, inputRow.disposition, discardedNonReleaseAttemptIds);
		const inputHasRestartLink = Boolean(
			restartedLinks
			&& inputAttempts.some(item => item.state === "settled" && restartedLinks.has(item.attempt_id)),
		);
		const hasActiveHold = Boolean(
			factoryHold?.attempt_id === attempt.attempt_id
			|| checkoutHold?.attempt_id === attempt.attempt_id
			|| factoryCheckoutHolds.some(hold => hold.attempt_id === attempt.attempt_id)
			|| ((!inputHasRestartLink || hasDiscardedTail) && (
				factoryHold?.input_id === attempt.input_id
				|| checkoutHold?.input_id === attempt.input_id
				|| factoryCheckoutHolds.some(hold => hold.input_id === attempt.input_id)
			)),
		);
		const matchingRuns = new Map<string, StoredManagedRun>();
		for (const r of [...managedRuns, ...checkoutManagedRuns]) {
			if (r.attempt_id === attempt.attempt_id || r.task_id === attempt.task_id) matchingRuns.set(r.task_id, r);
		}
		const res = evaluateTerminallySupersededStructure({
			attempt: {
				attempt_id: attempt.attempt_id,
				factory_id: attempt.factory_id,
				input_id: attempt.input_id,
				bound_version: attempt.bound_version,
				request_id: attempt.request_id,
				task_id: attempt.task_id,
				canonical_checkout: attempt.canonical_checkout,
				checkout_key: expectedKey,
				state: attempt.state,
				release_authorized: attempt.release_authorized,
				release_authorized_at: attempt.release_authorized_at,
				release_token_digest: attemptTokenDigest,
				release_nonce_digest: attemptNonceDigest,
				error: attempt.error ?? null,
			},
			inputRow,
			siblings,
			hasActiveHold,
			matchingManagedRuns: [...matchingRuns.values()],
			expectedFactoryId: factory.factory_id,
			expectedFactoryName: factory.name,
			expectedStateDbPath: factoryDbPath,
			restartedLinks,
			discardedNonReleaseAttemptIds,
		});
		return res.matched && res.ok;
	};
	const isBaseDiscardedNonRelease = (attempt: AttemptSummary): boolean => {
		const inputRow = inputById.get(attempt.input_id);
		if (!inputRow) return false;
		if ((!discardedNonReleaseAttemptIds || discardedNonReleaseAttemptIds.size === 0) && inputRow.disposition !== "discarded") return false;
		const expectedKey = attemptCheckoutKeys?.get(attempt.attempt_id);
		if (!expectedKey) return false;
		if (!attemptTokenDigests?.has(attempt.attempt_id) || !attemptNonceDigests?.has(attempt.attempt_id)) return false;
		const attemptTokenDigest = attemptTokenDigests.get(attempt.attempt_id);
		const attemptNonceDigest = attemptNonceDigests.get(attempt.attempt_id);
		if (attemptTokenDigest === undefined || attemptNonceDigest === undefined) return false;
		const siblings: TerminallySupersededSiblingView[] = attempts
			.filter(item => item.factory_id === factory.factory_id && item.input_id === attempt.input_id)
			.map(item => ({
				attempt_id: item.attempt_id,
				factory_id: item.factory_id,
				input_id: item.input_id,
				bound_version: item.bound_version,
				state: item.state,
				release_authorized: item.release_authorized,
				release_authorized_at: item.release_authorized_at,
				release_token_digest: attemptTokenDigests?.get(item.attempt_id) ?? null,
				release_nonce_digest: attemptNonceDigests?.get(item.attempt_id) ?? null,
				has_terminal_record: item.state === "settled"
					? Boolean(item.settlement ?? decodeSettlement(item.error ?? null))
					: item.state === "cleared"
						? Boolean(item.clearance ?? decodeClearance(item.error ?? null))
						: false,
			}));
		const hasActiveHold = Boolean(
			factoryHold?.attempt_id === attempt.attempt_id
			|| factoryHold?.input_id === attempt.input_id
			|| checkoutHold?.attempt_id === attempt.attempt_id
			|| checkoutHold?.input_id === attempt.input_id
			|| factoryCheckoutHolds.some(hold => hold.attempt_id === attempt.attempt_id || hold.input_id === attempt.input_id),
		);
		const matchingRuns = new Map<string, StoredManagedRun>();
		for (const r of [...managedRuns, ...checkoutManagedRuns]) {
			if (r.attempt_id === attempt.attempt_id || r.task_id === attempt.task_id) matchingRuns.set(r.task_id, r);
		}
		const res = evaluateDiscardedNonReleaseStructure({
			attempt: {
				attempt_id: attempt.attempt_id,
				factory_id: attempt.factory_id,
				input_id: attempt.input_id,
				bound_version: attempt.bound_version,
				request_id: attempt.request_id,
				task_id: attempt.task_id,
				canonical_checkout: attempt.canonical_checkout,
				checkout_key: expectedKey,
				state: attempt.state,
				release_authorized: attempt.release_authorized,
				release_authorized_at: attempt.release_authorized_at,
				release_token_digest: attemptTokenDigest,
				release_nonce_digest: attemptNonceDigest,
				error: attempt.error ?? null,
			},
			inputRow,
			siblings,
			hasActiveHold,
			matchingManagedRuns: [...matchingRuns.values()],
			expectedFactoryId: factory.factory_id,
			expectedFactoryName: factory.name,
			expectedStateDbPath: factoryDbPath,
			restartedLinks,
			discardedNonReleaseAttemptIds,
		});
		return res.matched && res.ok;
	};
	const terminallySupersededIds = new Set<string>();
	const observeSettledResourceClosure = (
		sessionDir: string,
		taskId: string,
		fallback: SettlementObservations["resource_closure"],
	): SettlementObservations["resource_closure"] => {
		const manifestPath = join(sessionDir, "manifest.json");
		let manifest: BootstrapManifest;
		try {
			if (!pathEntryExists(manifestPath)) return fallback;
			manifest = parseManifest(readRegularJsonNoSymlink<unknown>(manifestPath, "settled run manifest"), taskId);
		} catch {
			return fallback;
		}
		if (manifest.task_id !== taskId || manifest.session_dir_removed) return fallback;
		const recorded_closed: string[] = [];
		const not_recorded_closed: string[] = [];
		for (const entry of manifest.pane_manifest) {
			if (entry.status === "closed" || entry.status === "planned") {
				recorded_closed.push(entry.node_id);
			} else {
				not_recorded_closed.push(entry.node_id);
			}
		}
		const extraHandles: Array<{ label: string; instance_id: string }> = [];
		if (manifest.review_plan) {
			for (const loop of manifest.review_plan.loops) {
				if (!loop.fallback?.instance_id) continue;
				try {
					const esc = readEscalation(sessionDir, taskId, loop);
					if (esc && (esc.host_ref || esc.tab_id || esc.pane_id || esc.terminal_id)) {
						extraHandles.push({ label: `${loop.on_reject} (${esc.fallback_persona})`, instance_id: esc.fallback_instance_id });
					}
				} catch {
					return fallback;
				}
			}
		}
		try {
			const succs = readNodeSuccessions(sessionDir, taskId);
			for (const succ of succs) {
				if (succ.host_ref || succ.tab_id || succ.pane_id || succ.terminal_id) {
					extraHandles.push({ label: `${succ.node_id} (${succ.successor_instance_id})`, instance_id: succ.successor_instance_id });
				}
			}
		} catch {
			return fallback;
		}
		if (extraHandles.length > 0) {
			let closedSet: Set<string> | undefined;
			try {
				const markerPath = join(sessionDir, FACTORY_TERMINALS_CLOSED_FILE);
				if (pathEntryExists(markerPath)) {
					const marker = readRegularJsonNoSymlink<unknown>(markerPath, "factory terminals closed marker");
					if (
						marker && typeof marker === "object" && !Array.isArray(marker)
						&& (marker as Record<string, unknown>).version === 1
						&& (marker as Record<string, unknown>).run_id === taskId
						&& (marker as Record<string, unknown>).token === manifest.token
						&& typeof (marker as Record<string, unknown>).verified_at === "string"
						&& Array.isArray((marker as Record<string, unknown>).instance_ids)
						&& ((marker as Record<string, unknown>).instance_ids as unknown[]).every(id => typeof id === "string")
					) {
						closedSet = new Set((marker as Record<string, unknown>).instance_ids as string[]);
					}
				}
			} catch {
				closedSet = undefined;
			}
			for (const extra of extraHandles) {
				if (closedSet?.has(extra.instance_id)) recorded_closed.push(extra.label);
				else not_recorded_closed.push(extra.label);
			}
		}
		const allClosed = manifest.pane_manifest.length > 0 && not_recorded_closed.length === 0;
		return {
			state: allClosed ? "closed" : "unknown",
			recorded_closed,
			not_recorded_closed,
		};
	};
	const enrichedAttempts = attempts.map(attempt => {
		if (attempt.state === "settled") {
			const { error: _persisted, ...rest } = attempt;
			const rawSettlement = attempt.settlement ?? decodeSettlement(attempt.error ?? null);
			const bad = !rawSettlement || !attempt.release_authorized ? [`Settled attempt ${attempt.attempt_id} has no readable settlement record`] : [];
			const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
			const settlement = rawSettlement
				? { ...rawSettlement, resource_closure: observeSettledResourceClosure(sessionDir, attempt.task_id, rawSettlement.resource_closure) }
				: undefined;
			const counts = deriveAttemptNodeCounts({ taskId: attempt.task_id, sessionDir, requirePresent: true });
			for (const item of bad) uncertainty.push(item);
			return { ...rest, historical: true, ...(settlement ? { settlement } : {}), ...(counts.node_counts ? { node_counts: counts.node_counts } : {}), ...(counts.node_counts_error ? { node_counts_error: counts.node_counts_error } : {}), ...(bad.length ? { uncertainty: bad } : {}) };
		}
		if (attempt.state === "cleared") {
			const { error: _persisted, ...rest } = attempt;
			const clearance = attempt.clearance ?? decodeClearance(attempt.error ?? null);
			const bad = !clearance || !attempt.release_authorized ? [`Cleared attempt ${attempt.attempt_id} has no readable clearance record`] : [];
			const counts = deriveAttemptNodeCounts({ taskId: attempt.task_id, sessionDir: join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id), requirePresent: false });
			for (const item of bad) uncertainty.push(item);
			// Clearance is shown beside, never inside, the execution settlement: the observations keep whatever the evidence said.
			return { ...rest, historical: true, ...(clearance ? { clearance, settlement: { ...clearance.observations, capacity_release: "released" as const, released_holds: clearance.released_holds } } : {}), ...(counts.node_counts ? { node_counts: counts.node_counts } : {}), ...(counts.node_counts_error ? { node_counts_error: counts.node_counts_error } : {}), ...(bad.length ? { uncertainty: bad } : {}) };
		}
		const attemptUncertainty: string[] = [];
		// Only the attempt's own retained version is evidence; never another version's definition.
		const boundDef = definitionsByVersion?.get(attempt.bound_version);
		const boundVerErr = versionErrors?.get(attempt.bound_version);
		if (!boundDef) {
			attemptUncertainty.push(boundVerErr ?? `Attempt ${attempt.attempt_id} references missing or invalid bound version ${attempt.bound_version}`);
		} else if (boundDef.project_cwd !== attempt.canonical_checkout) {
			attemptUncertainty.push(`Attempt ${attempt.attempt_id} bound version ${attempt.bound_version} checkout (${boundDef.project_cwd}) contradicts attempt checkout (${attempt.canonical_checkout})`);
		}
		const attemptCheckout = attempt.canonical_checkout;
		let attemptLiveCheckoutKey = liveCheckoutKey;
		if (attemptCheckout !== canonicalCheckout) {
			try {
				const attIdentity = resolveCheckoutIdentity(attemptCheckout);
				attemptLiveCheckoutKey = attIdentity.checkout_key;
				if (attIdentity.canonical_checkout !== attemptCheckout) {
					attemptUncertainty.push(`Attempt ${attempt.attempt_id} checkout ${attemptCheckout} now resolves to ${attIdentity.canonical_checkout}`);
				}
			} catch {
				attemptLiveCheckoutKey = undefined;
			}
		}
		const expectedCheckoutKey = attemptCheckoutKeys?.get(attempt.attempt_id);
		const managedRun = managedRunByAttempt.get(attempt.attempt_id) ?? checkoutManagedRunByTask.get(attempt.task_id);
		const baseDiscarded = isBaseDiscardedNonRelease(attempt);
		const baseSuperseded = isBaseTerminallySuperseded(attempt) || baseDiscarded;
		if (
			(!managedRun && !baseSuperseded)
			|| (managedRun && (
				managedRun.task_id !== attempt.task_id
				|| managedRun.attempt_id !== attempt.attempt_id
				|| managedRun.input_id !== attempt.input_id
				|| managedRun.factory_id !== factory.factory_id
				|| managedRun.factory_name !== factory.name
				|| managedRun.factory_db_path !== factoryDbPath
				|| managedRun.canonical_checkout !== attemptCheckout
				|| (expectedCheckoutKey !== undefined && managedRun.checkout_key !== expectedCheckoutKey)
				|| managedRun.request_id_digest !== digest(attempt.request_id)
			))
		) {
			attemptUncertainty.push(`Missing or mismatched coordination managed_run record for attempt ${attempt.attempt_id}`);
		}
		if (attemptLiveCheckoutKey && expectedCheckoutKey && expectedCheckoutKey !== attemptLiveCheckoutKey) {
			attemptUncertainty.push(`Canonical checkout ${attemptCheckout} physical identity (${attemptLiveCheckoutKey}) changed from attempt (${expectedCheckoutKey})`);
		}
		const sessionDir = join(attemptCheckout, ".pi", "agent-sessions", attempt.task_id);
		const releasePath = join(sessionDir, "release.json");
		let releaseMarkerPresent = false;
		try { releaseMarkerPresent = pathEntryExists(releasePath); }
		catch { releaseMarkerPresent = true; }
		const abortPath = join(sessionDir, "abort.json");
		let abortMarkerPresent = false;
		try { abortMarkerPresent = pathEntryExists(abortPath); }
		catch (error) {
			abortMarkerPresent = true;
			attemptUncertainty.push(`Unable to inspect abort marker for run ${attempt.task_id}: ${errorMessage(error)}`);
		}
		const expectedTokenDigest = attemptTokenDigests?.get(attempt.attempt_id) ?? null;

		const manifestPath = join(sessionDir, "manifest.json");
		let run: AttemptSummary["run"];
		let statusObservedRelease = false;
		let manifestForFallback: BootstrapManifest | undefined;
		let observedRunManifest: BootstrapManifest | undefined;
		const hasStatusReader = Boolean(bootstrap.readPassiveStatus || bootstrap.status);
		if (hasStatusReader) {
			// Guard against SessionStore.load falling back to blocking readJson when index is absent and local manifest is a FIFO/symlink.
			let unsafeLocalManifestError: string | undefined;
			try {
				assertNoSymlinkComponents(manifestPath);
				if (pathEntryExists(manifestPath) && !lstatSync(manifestPath).isFile()) {
					unsafeLocalManifestError = `Refusing non-regular file for run manifest.json: ${manifestPath}`;
				}
			} catch (error) {
				unsafeLocalManifestError = errorMessage(error);
			}
			if (unsafeLocalManifestError) {
				attemptUncertainty.push(`Unable to read run ${attempt.task_id}: ${unsafeLocalManifestError}`);
				statusObservedRelease = true;
			}
		}
		if (hasStatusReader && !statusObservedRelease) {
			try {
				const st = bootstrap.readPassiveStatus
					? bootstrap.readPassiveStatus(attempt.task_id, attemptCheckout)
					: bootstrap.status!(attempt.task_id, attemptCheckout);
				observedRunManifest = st.manifest;
				params.steeringByTask?.set(attempt.task_id, st.steering);
				run = {
					status: st.manifest.status,
					phase: st.manifest.phase,
					...(st.manifest.error !== undefined ? { error: st.manifest.error } : {}),
					session_dir_removed: Boolean(st.manifest.session_dir_removed),
					release_marker_present: releaseMarkerPresent,
					abort_marker_present: abortMarkerPresent,
					outcome: st.outcome,
					pending: st.pending,
					worker_errors: st.worker_errors,
					delivery_errors: st.delivery_errors,
					...(st.manifest.learned_constraints ? {
						learned_constraints: {
							digest: st.manifest.learned_constraints.digest,
							used_ids: [...st.manifest.learned_constraints.used_ids],
						},
					} : {}),
					...(st.manifest.factory_knowledge ? {
						factory_knowledge: {
							digest: st.manifest.factory_knowledge.digest,
							topic_ids: [...st.manifest.factory_knowledge.topic_ids],
						},
					} : {}),
				};
				if (st.manifest.factory_managed) {
					const fm = st.manifest.factory_managed;
					if (
						fm.factory_id !== factory.factory_id
						|| fm.factory_name !== factory.name
						|| fm.attempt_id !== attempt.attempt_id
						|| fm.input_id !== attempt.input_id
						|| fm.request_id !== attempt.request_id
						|| fm.bound_version !== attempt.bound_version
						|| fm.canonical_checkout !== attemptCheckout
						|| (expectedCheckoutKey !== undefined && fm.checkout_key !== expectedCheckoutKey)
						|| fm.state_db_path !== factoryDbPath
						|| fm.coord_db_path !== coordDbPath
					) {
						attemptUncertainty.push(`Manifest factory_managed metadata contradicts attempt ${attempt.attempt_id}`);
					}
				} else {
					attemptUncertainty.push(`Manifest for run ${attempt.task_id} is missing factory_managed metadata`);
				}
				if (attempt.release_authorized && (!expectedTokenDigest || digest(st.manifest.token) !== expectedTokenDigest)) {
					attemptUncertainty.push(`Manifest token digest contradicts SQLite release authorization for attempt ${attempt.attempt_id}`);
				}
				if (st.manifest.status === "error" && st.manifest.phase === "uncertain") {
					attemptUncertainty.push(st.manifest.error ?? `Factory release state is uncertain for attempt ${attempt.attempt_id}`);
					statusObservedRelease = true;
				} else if (st.manifest.status !== "cleaned" && !st.manifest.session_dir_removed && !(st.manifest.status === "launching" && releaseMarkerPresent)) {
					statusObservedRelease = true;
				} else {
					manifestForFallback = st.manifest;
				}
			} catch (error) {
				const msg = errorMessage(error);
				if (!/No bootstrap session found/i.test(msg)) {
					attemptUncertainty.push(`Unable to read run ${attempt.task_id}: ${msg}`);
					statusObservedRelease = true;
				} else if (attempt.release_authorized) {
					attemptUncertainty.push(`Release was authorized for attempt ${attempt.attempt_id} (${attempt.task_id}), but run manifest is missing`);
					statusObservedRelease = true;
				}
			}
		}

		let verifiedRelease = false;
		if (!statusObservedRelease) {
			let fallbackManifest = manifestForFallback;
			if (!fallbackManifest) {
				try {
					if (pathEntryExists(manifestPath)) {
						if (expectedCheckoutKey) {
							fallbackManifest = readAndValidateManagedManifest({
								manifestPath,
								taskId: attempt.task_id,
								expectedSessionDir: sessionDir,
								expectedMeta: {
									version: 1,
									factory_id: factory.factory_id,
									factory_name: factory.name,
									input_id: attempt.input_id,
									attempt_id: attempt.attempt_id,
									request_id: attempt.request_id,
									bound_version: attempt.bound_version,
									canonical_checkout: attemptCheckout,
									checkout_key: expectedCheckoutKey,
									state_db_path: factoryDbPath,
									coord_db_path: coordDbPath,
								},
								sourceLabel: "run manifest.json",
							});
						} else {
							let rawDiskManifest: unknown;
							try {
								rawDiskManifest = readRegularJsonNoSymlink<unknown>(manifestPath, "run manifest.json");
							} catch (error) {
								if (error instanceof SyntaxError) throw new Error("Malformed JSON in run manifest.json");
								throw error;
							}
							fallbackManifest = parseManifest(rawDiskManifest, attempt.task_id);
						}
					}
				} catch (error) {
					attemptUncertainty.push(`Unable to read run ${attempt.task_id}: ${errorMessage(error)}`);
					statusObservedRelease = true;
				}
			}
			if (!statusObservedRelease) {
				if (fallbackManifest) {
					observedRunManifest ??= fallbackManifest;
					if (!manifestForFallback && attempt.release_authorized && (!expectedTokenDigest || digest(fallbackManifest.token) !== expectedTokenDigest)) {
						attemptUncertainty.push(`Manifest token digest contradicts SQLite release authorization for attempt ${attempt.attempt_id}`);
					}
					const check = inspectPassiveRelease({
						taskId: attempt.task_id,
						token: fallbackManifest.token,
						sessionDir,
						sessionDirRemoved: fallbackManifest.session_dir_removed,
						primaryMeta: fallbackManifest.factory_managed,
					}, factoryDbPath, coordDbPath);
					verifiedRelease = check.kind === "released" && check.release_marker_present && fallbackManifest.status === "applied";
					if (check.kind === "uncertain") {
						attemptUncertainty.push(check.reason ?? `Factory release state is uncertain for attempt ${attempt.attempt_id}`);
					} else if (fallbackManifest.status === "applied" && check.kind !== "released") {
						attemptUncertainty.push(check.reason ?? "Durable factory release proof is inconsistent");
					} else if (fallbackManifest.status === "error" && check.kind !== "held" && check.kind !== "historical_non_release") {
						attemptUncertainty.push(check.reason ?? "Persisted error manifest contradicts durable factory release evidence");
					} else if (fallbackManifest.status === "cleaned") {
						attemptUncertainty.push(`Factory-managed run ${attempt.task_id} has invalid cleaned manifest status`);
					}
				} else if (attempt.release_authorized) {
					attemptUncertainty.push(`Release was authorized for attempt ${attempt.attempt_id} (${attempt.task_id}), but run manifest is missing`);
				} else {
					let sessionDirVisible = false;
					let sessionCheckError: string | undefined;
					try {
						sessionDirVisible = pathEntryExists(sessionDir);
					} catch (error) {
						sessionCheckError = errorMessage(error);
					}
					if (sessionCheckError) {
						attemptUncertainty.push(`Unable to inspect session directory for attempt ${attempt.attempt_id}: ${sessionCheckError}`);
					} else if (attempt.state === "proven_not_released") {
						attemptUncertainty.push(`Proven non-release attempt ${attempt.attempt_id} is missing its run manifest and retained evidence`);
					} else if (sessionDirVisible || releaseMarkerPresent) {
						const check = inspectPassiveRelease({
							taskId: attempt.task_id,
							token: "",
							sessionDir,
							primaryMeta: {
								version: 1,
								factory_id: factory.factory_id,
								factory_name: factory.name,
								input_id: attempt.input_id,
								attempt_id: attempt.attempt_id,
								request_id: attempt.request_id,
								bound_version: attempt.bound_version,
								canonical_checkout: attemptCheckout,
								checkout_key: expectedCheckoutKey ?? attemptLiveCheckoutKey ?? "dev:0:ino:0",
								state_db_path: factoryDbPath,
								coord_db_path: coordDbPath,
							},
						}, factoryDbPath, coordDbPath);
						if (check.kind === "uncertain") {
							attemptUncertainty.push(check.reason ?? `Factory release state is uncertain for attempt ${attempt.attempt_id}`);
						}
					}
				}
			}
		}
		// Eligibility and takeover/retry must read the same raw evidence, even when status has
		// normalized a contradictory saved manifest into an error observation.
		try {
			if (requiresNonReleaseEvidence(attempt)) {
				if (!expectedCheckoutKey) throw new Error("Missing attempt checkout identity for non-release evidence");
				validateNonReleaseEvidence({ ...attempt, checkout_key: expectedCheckoutKey }, factory.factory_id, factory.name, factoryDbPath, coordDbPath, bootstrap);
			}
		} catch (error) {
			attemptUncertainty.push(`Invalid non-release evidence for ${attempt.task_id}: ${errorMessage(error)}`);
		}
		let settlement: SettlementObservations | undefined;
		if (attempt.release_authorized && bootstrap.settlementObservations) {
			// Uncertain evidence still reports its observations, each as unknown, so cancellation intent never disappears with it.
			try { settlement = bootstrap.settlementObservations(attempt.task_id, attemptCheckout); } catch (error) {
				const reason = `settlement evidence is unreadable: ${errorMessage(error)}`;
				settlement = { evidence_unreadable: true, cancellation: { intent: "unknown", error: reason }, resource_closure: { state: "unknown", recorded_closed: [], not_recorded_closed: [] }, execution_settlement: { state: "unknown", reason }, outcome: "incomplete", resume_risk: [], attention: [] };
			}
		}
		if (baseSuperseded && attemptUncertainty.length === 0 && expectedCheckoutKey && bootstrap.validateFactoryNonReleaseEvidence) {
			try {
				verifyFactoryNonReleaseEvidence(attempt.task_id, {
					version: 1,
					factory_id: factory.factory_id,
					factory_name: factory.name,
					input_id: attempt.input_id,
					attempt_id: attempt.attempt_id,
					request_id: attempt.request_id,
					bound_version: attempt.bound_version,
					canonical_checkout: attemptCheckout,
					checkout_key: expectedCheckoutKey,
					state_db_path: factoryDbPath,
					coord_db_path: coordDbPath,
				}, { requireAbortWhenError: true, rejectUncertainManifest: true });
			} catch (error) {
				attemptUncertainty.push(`Invalid non-release evidence for ${attempt.task_id}: ${errorMessage(error)}`);
			}
		}
		const terminallySuperseded = baseSuperseded && attemptUncertainty.length === 0;
		const inputRow = inputById.get(attempt.input_id);
		if (!inputRow) {
			attemptUncertainty.push(`Attempt ${attempt.attempt_id} references missing input ${attempt.input_id}`);
		} else {
			if (inputRow.bound_version !== attempt.bound_version) {
				attemptUncertainty.push(`Attempt ${attempt.attempt_id} bound version (${attempt.bound_version}) contradicts input ${inputRow.input_id} (${inputRow.bound_version})`);
			}
			if (attempt.release_authorized && inputRow.disposition !== "running") {
				attemptUncertainty.push(`Attempt ${attempt.attempt_id} is release_authorized but input ${inputRow.input_id} disposition is "${inputRow.disposition}"`);
			} else if (
				!attempt.release_authorized
				&& inputRow.disposition !== "launching"
				&& !(attempt.state === "proven_not_released" && factoryHold?.input_id === inputRow.input_id && factoryHold.attempt_id !== attempt.attempt_id && inputRow.disposition === "running")
				&& !terminallySuperseded
			) {
				attemptUncertainty.push(`Attempt ${attempt.attempt_id} is unreleased but input ${inputRow.input_id} disposition is "${inputRow.disposition}"`);
			}
		}
		if (terminallySuperseded && attemptUncertainty.length === 0) {
			terminallySupersededIds.add(attempt.attempt_id);
		}

		const counts = deriveAttemptNodeCounts({
			taskId: attempt.task_id,
			sessionDir: observedRunManifest?.session_dir ?? sessionDir,
			manifest: observedRunManifest,
			requirePresent: Boolean(attempt.release_authorized && observedRunManifest && !observedRunManifest.session_dir_removed),
		});

		if (settlement && attemptUncertainty.length > 0 && settlement.execution_settlement.state === "settled") {
			settlement = { ...settlement, execution_settlement: { state: "unknown", reason: `run evidence is uncertain: ${attemptUncertainty.join("; ")}` } };
		}
		for (const item of attemptUncertainty) uncertainty.push(item);
		const isCurrentHeldAttempt = factoryHold?.attempt_id === attempt.attempt_id;
		if (verifiedRelease && attempt.release_authorized && attempt.state === "released" && isCurrentHeldAttempt && attemptUncertainty.length === 0 && boundDef && observedRunManifest) {
			params.observeReleased?.({ manifest: observedRunManifest, definition: boundDef, attempt_id: attempt.attempt_id, bound_version: attempt.bound_version });
		}
		let nonReleaseReasonOverride: string | undefined;
		if (!attempt.release_authorized && attempt.state === "failed_before_release" && isCurrentHeldAttempt && attemptUncertainty.length === 0 && expectedCheckoutKey) {
			const proof = checkSelfSessionPreReleaseNonRelease({
				...attempt,
				checkout_key: expectedCheckoutKey,
				release_authorized: attempt.release_authorized ? 1 : 0,
				release_authorized_at: attempt.release_authorized_at,
				release_token_digest: attemptTokenDigests?.get(attempt.attempt_id) ?? null,
				release_nonce_digest: attemptNonceDigests?.get(attempt.attempt_id) ?? null,
			}, factory.factory_id, factory.name, factoryDbPath, coordDbPath, bootstrap);
			nonReleaseReasonOverride = proof.ok
				? `Every node that acknowledged readiness has exited and non-release evidence is intact (release is impossible because the durable fence is closed); run /factory settle ${factory.factory_id} to prove non-release for /factory retry ${factory.factory_id} ${attempt.input_id} ${attempt.attempt_id}`
				: `Cannot prove non-release yet (${proof.reason}); wait for nodes to exit and run /factory settle ${factory.factory_id}, or exit Pi and run /factory takeover ${factory.factory_id} if the launch was interrupted`;
		}
		return {
			...attempt,
			historical: !isCurrentHeldAttempt,
			...(nonReleaseReasonOverride ? {
				non_release_proof: { status: "not_proven" as const, reason: nonReleaseReasonOverride },
				retry_eligibility: { eligible: false, reason: nonReleaseReasonOverride },
			} : {}),
			...(attempt.state === "proven_not_released" && !isCurrentHeldAttempt ? { retry_eligibility: { eligible: false, reason: "historical attempt superseded by a later retry; it is not the current held attempt" } } : {}),
			...(attempt.state === "proven_not_released" && isCurrentHeldAttempt && attemptUncertainty.length > 0 ? { retry_eligibility: { eligible: false, reason: attemptUncertainty.join("; ") } } : {}),
			...(boundDef ? { node_policies: summarizeNodePolicies(boundDef) } : {}),
			...(counts.node_counts ? { node_counts: counts.node_counts } : {}),
			...(counts.node_counts_error ? { node_counts_error: counts.node_counts_error } : {}),
			...(attemptUncertainty.length ? { uncertainty: attemptUncertainty } : {}),
			...(run ? { run } : {}),
			...(settlement ? { settlement: { ...settlement, capacity_release: isCurrentHeldAttempt ? "held" as const : "released" as const } } : {}),
		};
	});

	const isVerifiedTerminallySupersededManagedRun = (runRow: StoredManagedRun): boolean => {
		if (runRow.factory_id === factory.factory_id && runRow.factory_db_path === factoryDbPath) {
			if (!terminallySupersededIds.has(runRow.attempt_id)) return false;
			const att = attemptById.get(runRow.attempt_id);
			const expectedKey = att ? attemptCheckoutKeys?.get(att.attempt_id) : undefined;
			return Boolean(
				att
				&& expectedKey
				&& runRow.task_id === att.task_id
				&& runRow.input_id === att.input_id
				&& runRow.factory_name === factory.name
				&& runRow.canonical_checkout === att.canonical_checkout
				&& runRow.checkout_key === expectedKey
				&& runRow.request_id_digest === digest(att.request_id),
			);
		}
		return verifyCrossRootTerminallySupersededRun(runRow, coordDbPath, bootstrap);
	};
	const unexpectedOrphanRuns = checkoutHold ? [] : checkoutManagedRuns.filter(runRow => !isVerifiedTerminallySupersededManagedRun(runRow));

	if (checkoutHold) {
		// Problems with another factory's hold are not this attempt's own evidence problems; everything else is, so no own problem can be dropped.
		const holdIsOwn = checkoutHold.factory_id === factory.factory_id && checkoutHold.factory_db_path === factoryDbPath;
		const recordHold = (msg: string) => { recordCheckoutUncertainty(msg); if (!holdIsOwn) foreignProblems.add(msg); };
		if (!VALID_HOLD_STATES.has(checkoutHold.state)) {
			recordHold(`Checkout hold on ${checkoutHold.canonical_checkout} has invalid state "${checkoutHold.state}"`);
		}
		const matchingRun = checkoutManagedRunByTask.get(checkoutHold.task_id);
		if (
			!matchingRun
			|| matchingRun.attempt_id !== checkoutHold.attempt_id
			|| matchingRun.factory_id !== checkoutHold.factory_id
			|| matchingRun.factory_name !== checkoutHold.factory_name
			|| matchingRun.factory_db_path !== checkoutHold.factory_db_path
			|| matchingRun.input_id !== checkoutHold.input_id
			|| matchingRun.canonical_checkout !== checkoutHold.canonical_checkout
			|| matchingRun.checkout_key !== checkoutHold.checkout_key
			|| matchingRun.request_id_digest !== digest(checkoutHold.request_id)
		) {
			recordHold(`Checkout hold on ${checkoutHold.canonical_checkout} (task ${checkoutHold.task_id}) lacks matching coordination managed_run record`);
		}
		for (const runRow of checkoutManagedRuns) {
			if (runRow.task_id === checkoutHold.task_id) continue;
			const historical = attemptById.get(runRow.attempt_id);
			if (
				(historical?.state === "proven_not_released" && !historical.release_authorized && historical.factory_id === checkoutHold.factory_id && historical.input_id === checkoutHold.input_id && historical.task_id === runRow.task_id && historical.request_id && runRow.request_id_digest === digest(historical.request_id))
				|| verifyCrossRootHistoricalRun(runRow, checkoutHold, coordDbPath, bootstrap)
				|| isVerifiedTerminallySupersededManagedRun(runRow)
			) continue;
			recordHold(`Extra coordination managed_run record (${runRow.task_id}) on checkout ${canonicalCheckout} contradicts active hold (${checkoutHold.task_id})`);
		}
		const ownHold = checkoutHold.factory_id === factory.factory_id && checkoutHold.factory_db_path === factoryDbPath;
		const pathMatchesHold = checkoutHold.canonical_checkout === canonicalCheckout;
		const physicalMatchesHold = !liveCheckoutKey || checkoutHold.checkout_key === liveCheckoutKey;
		if (!pathMatchesHold) {
			if (liveCheckoutKey && checkoutHold.checkout_key === liveCheckoutKey) {
				recordHold(
					`Physical checkout (${liveCheckoutKey}) at ${canonicalCheckout} is already held under prior path ${checkoutHold.canonical_checkout} by factory "${checkoutHold.factory_name}" (${checkoutHold.factory_id}, attempt ${checkoutHold.attempt_id}, run ${checkoutHold.task_id})`,
				);
			} else {
				recordHold(
					`Checkout hold on ${checkoutHold.canonical_checkout} (${checkoutHold.checkout_key}) contradicts ${canonicalCheckout}`,
				);
			}
		} else if (!physicalMatchesHold) {
			recordHold(
				`Canonical checkout ${canonicalCheckout} physical identity (${liveCheckoutKey}) does not match active hold (${checkoutHold.checkout_key})`,
			);
		}
		if (!ownHold && pathMatchesHold && physicalMatchesHold && !skipCrossRootProofCheck) {
			const crossRootReason = inspectCrossRootHoldProof(checkoutHold, coordDbPath, bootstrap);
			if (crossRootReason) {
				recordHold(crossRootReason);
			}
		}
	} else if (unexpectedOrphanRuns.length > 0) {
		const ownOrphans = unexpectedOrphanRuns.filter(run => run.factory_id === factory.factory_id && run.factory_db_path === factoryDbPath);
		const foreignOrphans = unexpectedOrphanRuns.filter(run => run.factory_id !== factory.factory_id || run.factory_db_path !== factoryDbPath);
		if (ownOrphans.length > 0) {
			recordCheckoutUncertainty(`Orphaned coordination managed_run record(s) for checkout ${canonicalCheckout} without an active checkout hold (task_id: ${ownOrphans.map(r => r.task_id).join(", ")})`);
		}
		if (foreignOrphans.length > 0) {
			const foreignOrphanMsg = `Orphaned coordination managed_run record(s) for checkout ${canonicalCheckout} without an active checkout hold (task_id: ${foreignOrphans.map(r => r.task_id).join(", ")})`;
			recordCheckoutUncertainty(foreignOrphanMsg);
			foreignProblems.add(foreignOrphanMsg);
		}
	}

	if (factoryHold) {
		const att = attemptById.get(factoryHold.attempt_id);
		if (
			!att
			|| att.task_id !== factoryHold.task_id
			|| att.input_id !== factoryHold.input_id
			|| att.request_id !== factoryHold.request_id
			|| (att.state !== factoryHold.state && !(att.state === "proven_not_released" && factoryHold.state === "failed_before_release"))
		) {
			uncertainty.push(`Factory hold references missing or mismatched attempt ${factoryHold.attempt_id}`);
		}
		// The hold belongs to its own attempt's checkout, which may differ from the head's target when versions retarget the checkout.
		const holdCheckout = att?.canonical_checkout ?? canonicalCheckout;
		const ownRecord = checkoutHold?.attempt_id === factoryHold.attempt_id
			? checkoutHold
			: factoryCheckoutHolds.find(ch => ch.attempt_id === factoryHold.attempt_id);
		if (
			!ownRecord
			|| ownRecord.factory_id !== factory.factory_id
			|| ownRecord.factory_db_path !== factoryDbPath
			|| ownRecord.attempt_id !== factoryHold.attempt_id
			|| ownRecord.input_id !== factoryHold.input_id
			|| ownRecord.request_id !== factoryHold.request_id
			|| ownRecord.task_id !== factoryHold.task_id
			|| ownRecord.state !== factoryHold.state
		) {
			recordCheckoutUncertainty(`Factory hold ${factoryHold.attempt_id} lacks matching checkout hold for ${holdCheckout}`);
		}
	}
	for (const ch of factoryCheckoutHolds) {
		const holdAttempt = attemptById.get(ch.attempt_id);
		const expectedCheckout = holdAttempt?.canonical_checkout ?? canonicalCheckout;
		if (!factoryHold || factoryHold.attempt_id !== ch.attempt_id || ch.canonical_checkout !== expectedCheckout) {
			recordCheckoutUncertainty(`Checkout hold on ${ch.canonical_checkout} for factory ${factory.factory_id} lacks matching factory hold`);
		}
	}
	const unsettledAttempts = attempts.filter(item => item.state !== "settled" && item.state !== "cleared" && !terminallySupersededIds.has(item.attempt_id));
	if (unsettledAttempts.length > 0 && !factoryHold) {
		uncertainty.push(`Attempt ${unsettledAttempts.at(-1)!.attempt_id} exists without an active factory hold`);
	}
	if (attempts.length > 1) {
		const currentAttemptId = factoryHold?.attempt_id;
		const invalidHistory = attempts.filter(item => item.attempt_id !== currentAttemptId && item.state !== "settled" && item.state !== "cleared" && !terminallySupersededIds.has(item.attempt_id) && (item.state !== "proven_not_released" || item.release_authorized || item.input_id !== factoryHold?.input_id));
		if (invalidHistory.length > 0) uncertainty.push(`Factory has attempts without a valid proven non-release history: ${invalidHistory.map(item => item.attempt_id).join(", ")}`);
	}

	const clearanceFor = (attempt: AttemptSummary): ClearanceEligibility | undefined => {
		if (attempt.historical || attempt.state === "proven_not_released") return undefined;
		const ownFactoryHold = factoryHold?.attempt_id === attempt.attempt_id ? factoryHold : undefined;
		const ownCheckout = [checkoutHold, ...factoryCheckoutHolds].find(hold => hold?.attempt_id === attempt.attempt_id);
		const holds = { ...(ownFactoryHold ? { factory_held_at: ownFactoryHold.held_at } : {}), ...(ownCheckout ? { checkout_held_at: ownCheckout.held_at } : {}) };
		const settlement = attempt.settlement;
		// Only this attempt's own record and hold problems count, never another factory's unrelated coordination conflict.
		let evidenceProblems = [...new Set([...(attempt.uncertainty ?? []), ...uncertainty.filter(item => !foreignProblems.has(item))])];
		// Settlement refuses on any factory-wide uncertainty, so when nothing else is wrong with this run, those problems must stay listed or the hold could be stuck between settle and clear.
		if (evidenceProblems.length === 0 && settlement?.execution_settlement.state === "settled") evidenceProblems = [...new Set(uncertainty)];
		const missing = [...evidenceProblems, ...(settlement && settlement.execution_settlement.state !== "settled" ? [settlement.execution_settlement.reason] : [])].filter((item, index, all) => all.indexOf(item) === index);
		const resumeRisk = settlement?.resume_risk ?? [];
		const base = { holds, missing_or_contradictory: missing, evidence_problems: evidenceProblems, evidence_unreadable: settlement?.evidence_unreadable === true, resume_risk: resumeRisk, action: CLEARANCE_ACTION, consequences: CLEARANCE_CONSEQUENCES };
		if (!attempt.release_authorized || attempt.state !== "released") {
			const reason = attempt.state === "failed_before_release"
				? `Release permission for this attempt is not durably fenced for clearance (state failed_before_release); run /factory settle ${factory.factory_id} once nodes exit to prove non-release for /factory retry, or exit Pi and run /factory takeover ${factory.factory_id} if the launch was interrupted`
				: `Release permission for this attempt is not durably fenced (state ${attempt.state}); the original launch may still release, so it cannot be cleared`;
			return { eligible: false, reason, ...base };
		}
		if (!ownFactoryHold || !ownCheckout) return { eligible: false, reason: "The attempt does not hold both its factory and checkout capacity holds; clearance releases exactly those two holds", ...base };
		if (!settlement) return { eligible: false, reason: "Run settlement evidence is unavailable, so whether conflicting work may resume cannot be judged", ...base };
		if (resumeRisk.length > 0) return { eligible: false, reason: `Conflicting work may still resume; stop or isolate it first: ${resumeRisk.join("; ")}`, ...base };
		if (missing.length === 0) return { eligible: false, reason: "Execution is reliably settled and the evidence is consistent; the hold is not uncertain, so settle it instead", ...base };
		return { eligible: true, reason: "Evidence is missing, contradictory or incomplete and no positive evidence shows work able to resume; an operator may clear the hold with supporting evidence", ...base };
	};
	const keptHoldsByCheckout = new Map<string, ReadonlySet<string> | undefined>();
	const hasKeptCheckoutHold = (attempt: AttemptSummary): boolean => {
		if (!bootstrap.checkoutObservationNoPidHoldRunIds) return false;
		if (!attempt.release_authorized || (attempt.state !== "cleared" && attempt.state !== "settled")) return false;
		if (!keptHoldsByCheckout.has(attempt.canonical_checkout)) {
			keptHoldsByCheckout.set(attempt.canonical_checkout, bootstrap.checkoutObservationNoPidHoldRunIds(attempt.canonical_checkout));
		}
		const held = keptHoldsByCheckout.get(attempt.canonical_checkout);
		return held === undefined || held.has(attempt.task_id);
	};
	const clearableAttempts = enrichedAttempts.map(attempt => {
		const clearance_eligibility = clearanceFor(attempt);
		const kept_checkout_hold = hasKeptCheckoutHold(attempt);
		if (!clearance_eligibility && !kept_checkout_hold) return attempt;
		return {
			...attempt,
			...(clearance_eligibility ? { clearance_eligibility } : {}),
			...(kept_checkout_hold ? { kept_checkout_hold: true } : {}),
		};
	});

	const queue_used = queueOccupancy(inputs, attempts, pendingRestartInputIds);
	const ownCheckoutHold = checkoutHold && checkoutHold.factory_id === factory.factory_id && checkoutHold.factory_db_path === factoryDbPath;
	const factory_slot: CapacityView["factory_slot"] = uncertainty.length > 0 && (factoryHold || factoryCheckoutHolds.length > 0 || attempts.length > 0)
		? "uncertain"
		: factoryHold ? "held" : "free";
	const checkout_slot: CapacityView["checkout_slot"] =
		checkoutUncertainty.length > 0
		|| (uncertainty.length > 0 && Boolean(checkoutHold || factoryCheckoutHolds.length > 0 || factoryHold || checkoutManagedRuns.length > 0))
			? "uncertain"
			: checkoutHold ? "held" : "free";

	let blocking_hold: CapacityView["blocking_hold"];
	if (factoryHold && checkoutHold && ownCheckoutHold) {
		const att = attemptById.get(factoryHold.attempt_id);
		blocking_hold = {
			scope: "both",
			factory_id: factory.factory_id,
			factory_name: factory.name,
			input_id: factoryHold.input_id,
			attempt_id: factoryHold.attempt_id,
			request_id: factoryHold.request_id,
			task_id: factoryHold.task_id,
			state: factoryHold.state,
			release_authorized: att?.release_authorized,
			held_at: factoryHold.held_at,
		};
	} else if (checkoutHold && !ownCheckoutHold) {
		blocking_hold = {
			scope: "checkout",
			factory_id: checkoutHold.factory_id,
			factory_name: checkoutHold.factory_name,
			input_id: checkoutHold.input_id,
			attempt_id: checkoutHold.attempt_id,
			task_id: checkoutHold.task_id,
			state: checkoutHold.state,
			held_at: checkoutHold.held_at,
			reason: `Checkout ${canonicalCheckout} is held by factory "${checkoutHold.factory_name}" (${checkoutHold.factory_id}, attempt ${checkoutHold.attempt_id}, run ${checkoutHold.task_id})`,
		};
	} else if (factoryHold) {
		const att = attemptById.get(factoryHold.attempt_id);
		blocking_hold = {
			scope: "factory",
			factory_id: factory.factory_id,
			factory_name: factory.name,
			input_id: factoryHold.input_id,
			attempt_id: factoryHold.attempt_id,
			request_id: factoryHold.request_id,
			task_id: factoryHold.task_id,
			state: factoryHold.state,
			release_authorized: att?.release_authorized,
			held_at: factoryHold.held_at,
		};
	} else if (unexpectedOrphanRuns.length > 0) {
		const orphan = unexpectedOrphanRuns[0]!;
		blocking_hold = {
			scope: "checkout",
			factory_id: orphan.factory_id,
			factory_name: orphan.factory_name,
			input_id: orphan.input_id,
			attempt_id: orphan.attempt_id,
			task_id: orphan.task_id,
			state: "uncertain",
			held_at: orphan.created_at,
			reason: `Orphaned coordination managed_run for checkout ${canonicalCheckout} (factory "${orphan.factory_name}", ${orphan.factory_id}, run ${orphan.task_id})`,
		};
	}

	const capacity: CapacityView = {
		queue_used,
		queue_limit: MAX_QUEUED_INPUTS,
		factory_slot,
		checkout_slot,
		canonical_checkout: canonicalCheckout,
		...(blocking_hold ? { blocking_hold } : {}),
	};

	let head_status: HeadStatus;
	const head = firstWaitingInput(inputs, attempts, pendingRestartInputIds);
	const headFields = head
		? {
			input_id: head.input_id,
			reference: head.reference,
			bound_version: head.bound_version,
			...(currentVersion !== undefined ? { current_version: currentVersion } : {}),
		}
		: {};
	const pendingNonRelease = head && head.disposition === "launching"
		? pendingNonReleaseRestartByInput?.get(head.input_id)
		: undefined;
	const pendingNonReleaseMatches = Boolean(
		head
		&& pendingNonRelease
		&& pendingNonRelease.state === "pending"
		&& pendingNonRelease.trigger === "launch_not_released"
		&& factoryHold
		&& factoryHold.attempt_id === pendingNonRelease.from_attempt_id
		&& factoryHold.input_id === head.input_id
		&& factoryHold.state === "failed_before_release"
		&& checkoutHold
		&& ownCheckoutHold
		&& checkoutHold.attempt_id === factoryHold.attempt_id
		&& checkoutHold.state === "failed_before_release"
		&& attemptById.get(factoryHold.attempt_id)?.state === "proven_not_released"
		&& !attemptById.get(factoryHold.attempt_id)?.release_authorized,
	);
	if (!managed) {
		head_status = { eligible: false, blocking_kind: "unmanaged", reason: `Factory "${factory.name}" (${factory.factory_id}) is unmanaged` };
	} else if (currentVersionError) {
		// Launch validates the current version's metadata before anything else and refuses; an intact bound version does not make the head eligible.
		head_status = { eligible: false, ...headFields, blocking_kind: "uncertain", reason: currentVersionError };
	} else if (uncertainty.length > 0) {
		head_status = { eligible: false, ...headFields, blocking_kind: "uncertain", reason: uncertainty.join("; ") };
	} else if (factoryHold && !pendingNonReleaseMatches) {
		head_status = {
			eligible: false,
			...headFields,
			blocking_kind: "factory_held",
			reason: `Factory slot is held by attempt ${factoryHold.attempt_id} (input ${factoryHold.input_id}, run ${factoryHold.task_id}, state ${factoryHold.state})`,
		};
	} else if (checkoutHold && !pendingNonReleaseMatches) {
		head_status = {
			eligible: false,
			...headFields,
			blocking_kind: "checkout_held",
			reason: `Checkout ${canonicalCheckout} is held by factory "${checkoutHold.factory_name}" (${checkoutHold.factory_id}, attempt ${checkoutHold.attempt_id}, run ${checkoutHold.task_id})`,
		};
	} else if (!head) {
		head_status = { eligible: false, blocking_kind: "empty", reason: "No queued input waiting to launch" };
	} else if (head.disposition !== "queued" && !(head.disposition === "settled" && pendingRestartInputIds?.has(head.input_id)) && !pendingNonReleaseMatches) {
		head_status = {
			eligible: false,
			...headFields,
			blocking_kind: "factory_held",
			reason: `Head input ${head.input_id} (${head.reference}) has disposition "${head.disposition}"`,
		};
	} else if (headVersionError) {
		// The bound version is the only definition this input may use; never fall back to the current or another version.
		head_status = { eligible: false, ...headFields, blocking_kind: "uncertain", reason: headVersionError };
	} else if (bootstrap.prepareFromDefinition) {
		try {
			bootstrap.prepareFromDefinition(definition, { checkHerdrEnv: false });
			head_status = { eligible: true, ...headFields };
		} catch (error) {
			const reason = errorMessage(error);
			head_status = { eligible: false, ...headFields, blocking_kind: classifyHeadBlockKind(reason), reason };
		}
	} else {
		head_status = { eligible: true, ...headFields };
	}

	const interventions = params.pendingRequests?.map((item): AttentionItem => {
		const state = item.can_respond
			? item.exhaustion
				? item.question.includes("model ladder")
					? `${item.node_id} exhausted its model ladder`
					: `${item.node_id} exhausted its revision capacity`
				: `${item.node_id} is waiting for a person`
			: item.can_redeliver ? `${item.node_id} has a recorded response awaiting consumption`
			: `${item.node_id}'s request is uncertain: ${item.recovery_reason}`;
		const request_state = item.can_respond ? "awaiting_answer" as const : item.can_redeliver ? "awaiting_consumption" as const : "uncertain" as const;
		return { kind: "intervention", attempt_id: item.attempt_id, input_id: item.input_id, task_id: item.task_id, request_id: item.request_id, request_state, reason: `${state}: ${item.question}` };
	});
	return {
		capacity,
		attempts: clearableAttempts,
		head_status,
		uncertainty,
		...(interventions ? { interventions } : {}),
		foreignProblems,
		unsettledAttemptIds: new Set(unsettledAttempts.map(item => item.attempt_id)),
	};
}

function readAbortError(abortPath: string): string | undefined {
	try {
		const saved = readBoundedRegularJsonIfExists<{ error?: unknown } | null>(dirname(abortPath), abortPath, "abort.json");
		const error = saved.exists ? saved.value?.error : undefined;
		return typeof error === "string" ? error.trim() || undefined : undefined;
	} catch {
		return undefined;
	}
}

/** The cause a launch that failed before release left behind. */
export function readLaunchFailureCause(att: {
	state: string;
	task_id: string;
	canonical_checkout: string;
	error?: string | null;
	run?: { error?: string };
}): string | undefined {
	if (att.state === "failed_before_release" && att.error && att.error !== PROVEN_NON_RELEASE_ERROR && att.error.trim()) {
		return att.error.trim();
	}
	if (att.run?.error && att.run.error.trim()) {
		return att.run.error.trim();
	}
	const abortError = readAbortError(join(att.canonical_checkout, ".pi", "agent-sessions", att.task_id, "abort.json"));
	if (abortError) return abortError;
	if (att.error && att.error !== PROVEN_NON_RELEASE_ERROR && att.error.trim()) {
		return att.error.trim();
	}
	return undefined;
}

export function inspectLaunchEvidence(
	params: InspectLaunchEvidenceParams,
): { capacity: CapacityView; attempts: AttemptSummary[]; head_status: HeadStatus; uncertainty: string[]; interventions?: AttentionItem[] } {
	const { foreignProblems: _foreign, unsettledAttemptIds: _unsettled, ...publicView } = inspectLaunchEvidenceDetail(params);
	return publicView;
}

export type PassiveReadRequest = FactoryRead | VerifyManager | ListProposals;
export type PassiveReadResult =
	| Factory[]
	| Identity[]
	| Inspection
	| InputReceipt
	| Factory
	| (Omit<Factory, "current_version"> & { current_version?: string })
	| BindingView
	| ProposalsListResult;

export interface PassiveInspectionContext {
	path: string;
	coordPath: string;
	bootstrap: FactoryBootstrapService;
	observeReleased?: FactoryOperationsOptions["observeReleased"];
}

function receiptDiagnostic(value: string | undefined): string | undefined {
	if (!value) return undefined;
	return sanitizeOperatorText(stripVTControlCharacters(value), 500) || undefined;
}

function receiptRunDetails(
	ctx: Pick<PassiveInspectionContext, "path" | "coordPath">,
	factory: Identity,
	attempt: AttemptSummary,
	releaseTokenDigest: StoredAttempt["release_token_digest"],
	checkoutKey: StoredAttempt["checkout_key"],
	definition: Definition | undefined,
): Pick<ReceiptRunView, "nodes" | "error" | "evidence" | "evidence_error"> {
	const launchFailed = attempt.state === "failed_before_release" || attempt.state === "proven_not_released";
	const error = receiptDiagnostic(launchFailed ? readLaunchFailureCause(attempt) : attempt.error ?? undefined);
	if (!attempt.release_authorized) return { error };
	try {
		if (!definition) throw new Error(`Bound version ${attempt.bound_version} is unavailable`);
		const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
		const saved = readBoundedRegularJsonIfExists(sessionDir, join(sessionDir, "manifest.json"), "run manifest.json");
		if (!saved.exists) throw new Error("Missing run manifest.json");
		const manifest = validateManagedManifestIdentity({
			rawManifest: saved.value, taskId: attempt.task_id, expectedSessionDir: sessionDir,
			expectedMeta: {
				version: 1, factory_id: factory.factory_id, factory_name: factory.name,
				input_id: attempt.input_id, attempt_id: attempt.attempt_id, request_id: attempt.request_id,
				bound_version: attempt.bound_version, canonical_checkout: attempt.canonical_checkout,
				checkout_key: checkoutKey, state_db_path: ctx.path, coord_db_path: ctx.coordPath,
			},
		});
		if (digest(manifest.token) !== releaseTokenDigest) throw new Error("Run manifest token contradicts release authorization");
		if (manifest.status === "cleaned") throw new Error("Run session evidence was removed");
		const { observations, runBlockedPaths } = resolveRunObservations(factory.factory_id, {
			manifest, definition, attempt_id: attempt.attempt_id, bound_version: attempt.bound_version,
		}, []);
		return { error, nodes: [...observations].map(([node_id, obs]) => {
			const message = receiptDiagnostic(obs.error_message);
			const evidence_error = receiptDiagnostic(obs.damage_detail);
			const summary = receiptDiagnostic(obs.summary);
			const reason = receiptDiagnostic(obs.reason);
			const failure = nodeFailureSummary(obs, runBlockedPaths);
			return {
				node_id, state: obs.status,
				...(failure ? { failure } : {}),
				...(obs.command ? { command: obs.command } : {}),
				...(summary ? { summary } : {}),
				...(message && obs.error_source ? { recorded_error: { message, source: obs.error_source, verification: "unconfirmed" as const } } : {}),
				...(evidence_error ? { evidence_error } : {}),
				...(!message && !evidence_error && reason && reason !== summary ? { reason } : {}),
			};
		}) };
	} catch (failure) {
		return { error, evidence: "unavailable", evidence_error: receiptDiagnostic(errorMessage(failure)) };
	}
}

function receiptOutcome(db: DatabaseSync, factoryId: string, inputId: string): Pick<InputReceipt, "outcome" | "outcome_evidence_error"> {
	try {
		if (!hasTable(db, "factory_input_outcomes")) throw new Error(MISSING_OUTCOME_TABLE_ERROR);
		const row = db.prepare(
			"SELECT outcome_id, factory_id, input_id, outcome, note, recorded_at, recorded_by, seq, record_digest FROM factory_input_outcomes WHERE factory_id = ? AND input_id = ? ORDER BY seq DESC LIMIT 1",
		).get(factoryId, inputId) as unknown as StoredInputOutcome | undefined;
		return row ? { outcome: validateInputOutcomeRow(row).outcome } : {};
	} catch (error) {
		return { outcome_evidence_error: receiptDiagnostic(errorMessage(error)) };
	}
}

export function runPassiveReadOperation(ctx: PassiveInspectionContext, request: PassiveReadRequest): PassiveReadResult {
	const { path, coordPath, bootstrap, observeReleased } = ctx;
	if (request.action !== "list" && request.action !== "identities" && request.action !== "inspect" && request.action !== "publication_target" && request.action !== "receipt" && request.action !== "verify_manager" && request.action !== "binding" && request.action !== "proposals") {
		throw new Error("Unknown factory operation");
	}
	if (request.action === "list") {
		if (request.all !== undefined && typeof request.all !== "boolean") {
			throw new Error('Factory list "all" must be a boolean');
		}
		if (request.include_damaged !== undefined && typeof request.include_damaged !== "boolean") {
			throw new Error('Factory list "include_damaged" must be a boolean');
		}
		if (request.busy_timeout_ms !== undefined && (!Number.isInteger(request.busy_timeout_ms) || request.busy_timeout_ms < 0 || request.busy_timeout_ms > 5000)) {
			throw new Error('Factory list "busy_timeout_ms" must be an integer between 0 and 5000');
		}
	}
	if (request.action === "verify_manager") requireAuthority(request.authority);
	assertNoSymlinkComponents(path);
	const missing = (id = "") => new Error(`Factory not found: ${id}`);
	if (!databaseExists(path)) {
		if (request.action === "list" || request.action === "identities") return [];
		throw missing(request.factory_id);
	}
	// Inspection may report a hot journal; only a write operation may recover it.
	// Receipt lookup and other passive reads do not require or attach the coordination database.
	const hasCoord = request.action === "inspect" && databaseExists(coordPath);
	const busyTimeoutMs = request.action === "list" && request.busy_timeout_ms !== undefined ? request.busy_timeout_ms : 5000;
	let db: DatabaseSync | undefined;
	try {
		const connection = openPassiveReadTransaction(path, {
			...(hasCoord ? { coordPath } : {}),
			busyTimeoutMs,
		});
		db = connection;
		const version = schemaVersion(connection);
		if (version === 0) {
			if (request.action === "list" || request.action === "identities") return [];
			throw missing(request.factory_id);
		}
		if (request.action === "identities") {
			return db.prepare("SELECT factory_id, name FROM factories ORDER BY name").all() as Identity[];
		}
		if (request.action === "publication_target") {
			const factoryId = validateToken(request.factory_id, "factory_id");
			const row = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
			if (!row) throw missing(factoryId);
			const deletionRow = selectDeletion(db, factoryId, version);
			let management: ManagementState = "unmanaged";
			let currentVersion = "v1";
			if (version >= 2) {
				const established = verifyEstablishedState(row, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
				const released = established.manager ? selectManagerRelease(db, factoryId, established.manager, version) : undefined;
				management = established.manager && !released ? "managed" : "unmanaged";
			}
			if (version >= 5) currentVersion = verifyPointerRow(selectPointer(db, factoryId), row).current_version;
			else verifyStoredFactory(row);
			const manager = version >= 2 ? selectManager(db, factoryId) : undefined;
			const managerReleased = manager ? selectManagerRelease(db, factoryId, manager, version) : undefined;
			return {
				...summary(row, management, currentVersion),
				...(manager && !managerReleased ? { manager_incarnation_id: manager.incarnation_id } : {}),
				...(deletionRow ? { deleted: true, deletion: toDeletionInfo(deletionRow) } : {}),
			};
		}
		if (request.action === "list") {
			const includeDeleted = request.all === true;
			const includeDamaged = request.include_damaged === true;
			if (version === 1) {
				return (db.prepare("SELECT factory_id, name FROM factories ORDER BY name").all() as Identity[]).map(row => summary(row, "unmanaged"));
			}
			let orphanRows: Array<{ factory_id: string }> = [];
			if (version >= 13) {
				if (!hasTable(db, "factory_deletions")) {
					throw new Error(MISSING_DELETION_TABLE_ERROR);
				}
				if (includeDamaged) {
					orphanRows = db.prepare(
						"SELECT factory_id FROM factory_deletions WHERE NOT EXISTS (SELECT 1 FROM factories WHERE factories.factory_id = factory_deletions.factory_id) ORDER BY factory_id",
					).all() as Array<{ factory_id: string }>;
				} else {
					const orphan = db.prepare(
						"SELECT factory_id FROM factory_deletions WHERE NOT EXISTS (SELECT 1 FROM factories WHERE factories.factory_id = factory_deletions.factory_id) LIMIT 1",
					).get() as { factory_id: string } | undefined;
					if (orphan) {
						throw new Error(`Factory storage corruption detected for ${orphan.factory_id}: deletion record references unknown factory`);
					}
				}
			}
			const rows = db.prepare(
				`SELECT f.factory_id, f.name,
					s.factory_id AS s_factory_id, s.established, s.last_input_position, s.record_digest AS s_record_digest,
					m.factory_id AS m_factory_id, m.incarnation_id, m.authority_digest, m.pi_session_id, m.pi_session_file, m.pid, m.resumed_at, m.record_digest AS m_record_digest,
					COALESCE(i.input_count, 0) AS input_count,
					COALESCE(i.min_pos, 0) AS min_pos,
					COALESCE(i.max_pos, 0) AS max_pos
				FROM factories f
				LEFT JOIN factory_state s ON s.factory_id = f.factory_id
				LEFT JOIN factory_managers m ON m.factory_id = f.factory_id
				LEFT JOIN (
					SELECT factory_id, COUNT(*) AS input_count, MIN(queue_position) AS min_pos, MAX(queue_position) AS max_pos
					FROM factory_inputs
					GROUP BY factory_id
				) i ON i.factory_id = f.factory_id
				ORDER BY f.name`,
			).all() as Array<Identity & {
				s_factory_id: string | null;
				established: number | null;
				last_input_position: number | null;
				s_record_digest: string | null;
				m_factory_id: string | null;
				m_record_digest: string | null;
				input_count: number;
				min_pos: number;
				max_pos: number;
			} & Partial<Omit<StoredManager, "record_digest">>>;
			const listed = rows.flatMap((row): Factory[] => {
				const identity = { factory_id: row.factory_id, name: row.name };
				const state: StoredState | undefined = row.s_factory_id !== null ? {
					factory_id: row.s_factory_id,
					established: row.established!,
					last_input_position: row.last_input_position!,
					record_digest: row.s_record_digest!,
				} : undefined;
				const manager: StoredManager | undefined = row.m_factory_id !== null ? {
					factory_id: row.m_factory_id,
					incarnation_id: row.incarnation_id!,
					authority_digest: row.authority_digest!,
					pi_session_id: row.pi_session_id ?? null,
					pi_session_file: row.pi_session_file ?? null,
					pid: row.pid!,
					resumed_at: row.resumed_at!,
					record_digest: row.m_record_digest!,
				} : undefined;
				const { state: verifiedState, manager: verifiedManager } = verifyEstablishedState(identity, state, manager, row.input_count > 0);
				if (verifiedManager) {
					verifyQueueSummary(identity, verifiedState.last_input_position, row.input_count, row.min_pos, row.max_pos);
				}
				const managerReleased = verifiedManager ? selectManagerRelease(connection, identity.factory_id, verifiedManager, version) : undefined;
				const effectiveManagement: ManagementState = verifiedManager && !managerReleased ? "managed" : "unmanaged";
				let currentVersion = "v1";
				if (version >= 5) {
					const ptr = verifyPointerRow(selectPointer(connection, identity.factory_id), identity);
					currentVersion = ptr.current_version;
				}
				let deletionRow: StoredFactoryDeletion | undefined;
				try {
					deletionRow = selectDeletion(connection, identity.factory_id, version);
				} catch (error) {
					if (!includeDamaged) throw error;
					return [{
						...summary(identity, effectiveManagement, currentVersion),
						deletion_error: errorMessage(error),
					}];
				}
				if (deletionRow) {
					if (!includeDeleted) return [];
					return [{
						...summary(identity, effectiveManagement, currentVersion),
						deleted: true,
						deletion: toDeletionInfo(deletionRow),
					}];
				}
				return [summary(identity, effectiveManagement, currentVersion)];
			});
			for (const orphan of orphanRows) {
				listed.push({
					factory_id: orphan.factory_id,
					name: orphan.factory_id,
					current_version: "unknown",
					management: "unmanaged",
					deletion_error: `Factory storage corruption detected for ${orphan.factory_id}: deletion record references unknown factory`,
				});
			}
			return listed;
		}

		const factoryId = validateToken(request.factory_id, "factory_id");
		const row = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
		if (!row) throw missing(factoryId);
		// A binding view reports damaged version evidence rather than throwing, so status surfaces never hide or infer it.
		let catalogError: string | undefined;
		let bindingCatalog: ReadCatalog | undefined;
		if (request.action === "binding") {
			try {
				selectDeletion(db, row.factory_id, version);
				bindingCatalog = loadReadCatalog(db, version, row);
			}
			catch (error) { catalogError = errorMessage(error); }
			return bindingView(request, row, bindingCatalog, catalogError);
		}
		// Reads never fail on damaged *history*: it is surfaced (corrupt_reason) instead. Receipt recovery needs only its own intact rows, so a
		// lost pointer there yields no current_version rather than an error, and the current version is never inferred from surviving rows.
		let maybeCatalog: ReadCatalog | undefined;
		if (request.action === "receipt" || request.action === "verify_manager") {
			// Receipt recovery and the manager check that precedes an exact submit retry need no current version at all.
			try { maybeCatalog = loadFactoryVersionCatalog(db, version, row, { strictHistory: false }); }
			catch { maybeCatalog = undefined; }
		} else if (request.action === "inspect") {
			// Inspect shows damaged current evidence as unknown/error rather than hiding the queue and head behind it.
			maybeCatalog = loadReadCatalog(db, version, row);
		} else {
			maybeCatalog = loadFactoryVersionCatalog(db, version, row, { strictHistory: false });
		}

		if (request.action === "proposals") {
			const deletionRow = selectDeletion(db, factoryId, version);
			return withDeletionMetadata(listProposalRows(db, factoryId, request.run_id).map(proposalView), deletionRow) as ProposalsListResult;
		}
		if (request.action === "inspect") {
			const catalog = maybeCatalog!;
			// A lost or damaged pointer is not read around: it defines which history and current version exist at all.
			if (catalog.currentVersion === undefined) throw new Error(catalog.currentError ?? "Factory current version pointer cannot be verified");
			const currentVersion = catalog.currentVersion;
			const requestedVersion = request.version !== undefined
				? parseVersionToken(request.version, "version").version
				: currentVersion;
			// The inspected definition is exactly the requested version's own verified record: when it (by default the current version) is
			// damaged or the pointer is unreadable it is omitted with `inspected_error`, never replaced by another version's data.
			let definition: Definition | undefined;
			let inspectedError: string | undefined;
			if (requestedVersion === currentVersion) {
				definition = catalog.currentDefinition;
				inspectedError = definition ? undefined : catalog.currentError;
			} else {
				const requestedError = catalog.versionErrors.get(requestedVersion);
				if (requestedError) throw new Error(requestedError);
				definition = catalog.definitionsByVersion.get(requestedVersion);
				if (!definition) {
					throw new Error(`Version "${requestedVersion}" not found for factory "${row.name}" (${factoryId})`);
				}
			}
			const node_policies = definition ? summarizeNodePolicies(definition) : undefined;
			const currentFields = {
				...(catalog.currentError ? { current_error: catalog.currentError } : {}),
				...(inspectedError ? { inspected_error: inspectedError } : {}),
			};
			// Stand-in for checkout/capacity evidence only when the head's own definition cannot be loaded; reported as such.
			const standIn = (preferred?: Definition): { definition: Definition; version: string; headBound: boolean } => {
				if (preferred) return { definition: preferred, version: "", headBound: true };
				if (catalog.currentDefinition) return { definition: catalog.currentDefinition, version: currentVersion, headBound: false };
				const newest = [...catalog.definitionsByVersion.entries()].sort((a, b) => Number(b[0].slice(1)) - Number(a[0].slice(1)))[0];
				if (newest) return { definition: newest[1], version: newest[0], headBound: false };
				return { definition: verifyStoredFactory(row), version: "v1", headBound: false };
			};
			const coordCheck = inspectCoordContinuityReadOnly(coordPath, hasCoord ? db : undefined);
			const canonicalFactoryDb = realpathSync(path);
			const canonicalCoordDb = existsSync(coordPath) ? realpathSync(coordPath) : coordPath;
			const versionEvidence = {
				currentVersion: catalog.currentVersion,
				definitionsByVersion: catalog.definitionsByVersion,
				versionErrors: catalog.versionErrors,
			};
			const checkoutEvidenceFor = (target: Definition, attemptCheckoutKeys?: string[]) => {
				let liveCheckout = target.project_cwd;
				let liveCheckoutKey: string | undefined;
				try {
					const liveIdentity = resolveCheckoutIdentity(target.project_cwd);
					liveCheckout = liveIdentity.canonical_checkout;
					liveCheckoutKey = liveIdentity.checkout_key;
				} catch { /* handled in inspectLaunchEvidence */ }
				return collectCheckoutEvidence(connection, {
					coordVersion: coordCheck.coordVersion,
					retainedCheckout: target.project_cwd,
					liveCheckout,
					liveCheckoutKey,
					...(attemptCheckoutKeys ? { attemptCheckoutKeys } : {}),
					factoryId,
					factoryDbPath: canonicalFactoryDb,
				});
			};
			const deletionRow = selectDeletion(db, factoryId, version);
			const deletionFields = deletionRow
				? { deleted: true, deletion: toDeletionInfo(deletionRow) }
				: { deleted: false };
			let checkoutBasis: { version?: string; head_bound: boolean } = { head_bound: true };
			const unmanagedResult = (ev: ReturnType<typeof inspectLaunchEvidence>): Inspection => {
				let stopped: boolean | undefined;
				let controlError: string | undefined;
				if (db) {
					try { stopped = isFactoryStopped(db, factoryId, version); } catch (error) { controlError = errorMessage(error); }
				}
				return {
					factory: summary(row, "unmanaged", currentVersion),
					inspected_version: requestedVersion,
					...(definition ? { definition } : {}),
					...currentFields,
					versions: catalog.versions,
					...(node_policies ? { node_policies } : {}),
					runtime_assumptions: FACTORY_RUNTIME_ASSUMPTIONS,
					...deletionFields,
					...(stopped === true ? { stopped: true } : {}),
					...(controlError ? { control_error: controlError } : {}),
					queue: [],
					...ev,
				};
			};
			const evidenceParams = (coordEv: ReturnType<typeof checkoutEvidenceFor>) => ({
				factory: row,
				factoryDbPath: canonicalFactoryDb,
				coordDbPath: canonicalCoordDb,
				...versionEvidence,
				checkoutHold: coordEv.checkoutHold,
				checkoutHoldConflictError: coordEv.checkoutHoldConflictError,
				checkoutManagedRuns: coordEv.checkoutManagedRuns,
				factoryCheckoutHolds: coordEv.factoryCheckoutHolds,
				managedRuns: coordEv.managedRuns,
				coordContinuityError: coordCheck.error,
				observeReleased,
				bootstrap,
			});

			if (version === 1) {
				const target = definition ?? standIn().definition;
				const ev = inspectLaunchEvidence({
					...evidenceParams(checkoutEvidenceFor(target)),
					definition: target,
					managed: false,
					inputs: [],
					attempts: [],
					factoryHold: undefined,
				});
				return unmanagedResult(ev);
			}
			const inputs = db.prepare(
				"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
			).all(factoryId).map(decodeStoredInputRow);
			const { state, manager } = verifyEstablishedState(row, selectState(db, factoryId), selectManager(db, factoryId), inputs.length > 0);
			const managerReleased = manager ? selectManagerRelease(db, factoryId, manager, version) : undefined;
			const isActivelyManaged = Boolean(manager && !managerReleased);
			const { attempts, tokenDigests, nonceDigests, checkoutKeys } = version >= 4
				? selectAttemptsWithTokens(db, factoryId, catalog.currentVersion)
				: { attempts: [], tokenDigests: new Map<string, string | null>(), nonceDigests: new Map<string, string | null>(), checkoutKeys: new Map<string, string>() };
			const factoryHold = version >= 4 ? selectFactoryHold(db, factoryId) : undefined;
			if (!manager) {
				const target = definition ?? standIn().definition;
				const ev = inspectLaunchEvidence({
					...evidenceParams(checkoutEvidenceFor(target, attemptCheckoutKeysFor(attempts, checkoutKeys, target.project_cwd))),
					definition: target,
					managed: false,
					inputs: [],
					attempts,
					attemptTokenDigests: tokenDigests,
					attemptNonceDigests: nonceDigests,
					attemptCheckoutKeys: checkoutKeys,
					factoryHold,
				});
				return unmanagedResult(ev);
			}
			const verifiedQueue = verifyQueueCompleteness(row, inputs, state.last_input_position, catalog.currentVersion);
			let stopped: boolean | undefined;
			let controlError: string | undefined;
			try { stopped = isFactoryStopped(db, factoryId, version); } catch (error) { controlError = errorMessage(error); }
			const restartRows = selectRestartRows(db, factoryId, version);
			const {
				pendingRestartInputIds,
				pendingRestartByInput,
				pendingNonReleaseRestartByInput,
				pendingRestartFromAttemptIds,
				discardedRestartFromAttemptsByInput,
				discardedNonReleaseAttemptIds,
				restartedLinks,
			} = classifyRestartRows(restartRows);
			// Launch eligibility is evaluated against the head's bound version, never the current pointer.
			const head = firstWaitingInput(verifiedQueue, attempts, pendingRestartInputIds);
			const headBound = head ? resolveBoundVersion(catalog, row, head.bound_version) : undefined;
			const stand = standIn(headBound?.definition);
			const launchTarget = stand.definition;
			checkoutBasis = { ...(stand.headBound ? {} : { version: stand.version }), head_bound: stand.headBound || !head };
			let requests: DirectionRequestView[] | undefined;
			let requestEvidenceError: string | undefined;
			try { requests = reconciledRequests(db, path, bootstrap, factoryId, { assessCheckout: request.assessCheckout }); }
			catch (error) { requestEvidenceError = errorMessage(error); }
			let proposals: ReturnType<typeof proposalView>[] | undefined;
			let proposalEvidenceError: string | undefined;
			try { proposals = listProposalRows(db, factoryId).map(proposalView); }
			catch (error) { proposalEvidenceError = errorMessage(error); }
			let outcomes: InputOutcomeView[] | undefined;
			let outcomeEvidenceError: string | undefined;
			if (version >= 14) {
				if (!hasTable(db, "factory_input_outcomes")) {
					outcomeEvidenceError = MISSING_OUTCOME_TABLE_ERROR;
				} else {
					try {
						const rawOutcomes = db.prepare(
							"SELECT outcome_id, factory_id, input_id, outcome, note, recorded_at, recorded_by, seq, record_digest FROM factory_input_outcomes WHERE factory_id = ? ORDER BY input_id ASC, seq ASC",
						).all(factoryId) as unknown as StoredInputOutcome[];
						const byInput = new Map<string, StoredInputOutcome[]>();
						for (const item of rawOutcomes) {
							const validated = validateInputOutcomeRow(item);
							const list = byInput.get(validated.input_id);
							if (list) list.push(validated);
							else byInput.set(validated.input_id, [validated]);
						}
						outcomes = [];
						for (const [inputId, history] of byInput) {
							outcomes.push({
								input_id: inputId,
								current: history[history.length - 1]!,
								history_count: history.length,
								history,
							});
						}
					} catch (error) {
						outcomeEvidenceError = errorMessage(error);
					}
				}
			} else {
				outcomes = [];
			}
			const proposalSyncBlockers = proposals?.filter(p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict")) ?? [];
			const steeringByTask = new Map<string, SteeringProjection | undefined>();
			const { interventions, ...ev } = inspectLaunchEvidence({
				...evidenceParams(checkoutEvidenceFor(launchTarget, attemptCheckoutKeysFor(attempts, checkoutKeys, launchTarget.project_cwd))),
				pendingRequests: requests?.filter(item => item.can_respond || item.can_redeliver || item.reconciliation === "uncertain"),
				definition: launchTarget,
				headVersionError: headBound?.error,
				currentVersionError: catalog.currentError,
				managed: isActivelyManaged,
				inputs: verifiedQueue,
				attempts,
				attemptTokenDigests: tokenDigests,
				attemptNonceDigests: nonceDigests,
				attemptCheckoutKeys: checkoutKeys,
				pendingRestartInputIds,
				pendingNonReleaseRestartByInput,
				discardedNonReleaseAttemptIds,
				restartedLinks,
				steeringByTask,
				factoryHold,
			});
			const proposalHeadError = proposalEvidenceError
				?? (proposalSyncBlockers.length > 0
					? (proposalSyncBlockers[0]!.sync_error ?? `Confirmed constraint ${proposalSyncBlockers[0]!.proposal_id} has pending durable write (${proposalSyncBlockers[0]!.file_sync_state}); reconcile via /factory resume ${factoryId} before launching`)
					: undefined);
			let restartReportError: string | undefined;
			let retryMissingReport: { attempt_id: string; input_id: string; task_id: string; reason: string; auto_skipped: boolean } | undefined;
			let retryAutoRestartSkipped: { attempt_id: string; input_id: string; task_id: string; reason?: string } | undefined;
			let nonReleaseExhausted: { attempt_id: string; input_id: string; task_id: string; used_restarts: number; max_restarts: number } | undefined;
			if (head && (head.disposition === "settled" || head.disposition === "launching") && pendingRestartInputIds.has(head.input_id)) {
				const pendingRestart = selectPendingRestartForInput(db, factoryId, head.input_id, version);
				if (pendingRestart) {
					const lookup = lookupRestartReportForAttemptLaunch(db, factoryId, head.input_id, version, {
						pendingRestart,
						attempts: attempts.filter(a => a.input_id === head.input_id),
					});
					const resolved = resolveRestartReportLookup({
						lookup,
						definition: headBound?.definition,
						boundVersion: head.bound_version,
						canonicalCheckout: headBound?.definition?.project_cwd ?? launchTarget.project_cwd,
						factoryDbPath: canonicalFactoryDb,
						coordDbPath: canonicalCoordDb,
					});
					if (resolved.kind === "unavailable") {
						restartReportError = resolved.reason;
					}
				}
			} else {
				const retryableAttempt = ev.attempts.find(a => !a.historical && a.state === "proven_not_released" && !a.release_authorized);
				if (retryableAttempt) {
					const retryBound = resolveBoundVersion(catalog, row, retryableAttempt.bound_version);
					const retryDef = retryBound.definition;
					const maxRestartsRaw = retryDef?.restart?.max_restarts;
					const maxRestarts = typeof maxRestartsRaw === "number" && Number.isInteger(maxRestartsRaw) && maxRestartsRaw >= RESTART_MIN_LIMIT && maxRestartsRaw <= RESTART_MAX_LIMIT
						? maxRestartsRaw
						: 0;
					const usedRestarts = maxRestarts > 0 ? restartRows.filter(r => r.input_id === retryableAttempt.input_id).length : 0;
					const hasRestartRowForAttempt = restartRows.some(r => r.from_attempt_id === retryableAttempt.attempt_id);
					const expectedCheckoutKey = checkoutKeys.get(retryableAttempt.attempt_id);
					const retryAttemptRef = expectedCheckoutKey
						? {
							attempt_id: retryableAttempt.attempt_id,
							input_id: retryableAttempt.input_id,
							bound_version: retryableAttempt.bound_version,
							request_id: retryableAttempt.request_id,
							task_id: retryableAttempt.task_id,
							canonical_checkout: retryableAttempt.canonical_checkout,
							checkout_key: expectedCheckoutKey,
						}
						: undefined;
					const cancelledBeforeRelease = retryAttemptRef
						? isPreReleaseAttemptCancelled(db, retryAttemptRef, row, canonicalFactoryDb, canonicalCoordDb)
						: false;
					if (maxRestarts > 0 && cancelledBeforeRelease && !hasRestartRowForAttempt) {
						const exhaustedSuffix = usedRestarts >= maxRestarts
							? `; restart limit also used up (${usedRestarts}/${maxRestarts})`
							: "";
						retryAutoRestartSkipped = {
							attempt_id: retryableAttempt.attempt_id,
							input_id: retryableAttempt.input_id,
							task_id: retryableAttempt.task_id,
							reason: `launch was cancelled before release (or cancel evidence was unreadable)${exhaustedSuffix}`,
						};
					} else if (maxRestarts > 0 && usedRestarts >= maxRestarts) {
						nonReleaseExhausted = {
							attempt_id: retryableAttempt.attempt_id,
							input_id: retryableAttempt.input_id,
							task_id: retryableAttempt.task_id,
							used_restarts: usedRestarts,
							max_restarts: maxRestarts,
						};
					}
					const lookup = lookupRestartReportForAttemptLaunch(db, factoryId, retryableAttempt.input_id, version, {
						retryPriorAttemptId: retryableAttempt.attempt_id,
						attempts: attempts.filter(a => a.input_id === retryableAttempt.input_id),
					});
					const resolved = resolveRestartReportLookup({
						lookup,
						definition: retryDef,
						boundVersion: retryableAttempt.bound_version,
						canonicalCheckout: retryDef?.project_cwd ?? launchTarget.project_cwd,
						factoryDbPath: canonicalFactoryDb,
						coordDbPath: canonicalCoordDb,
					});
					if (resolved.kind === "unavailable") {
						retryMissingReport = {
							attempt_id: retryableAttempt.attempt_id,
							input_id: retryableAttempt.input_id,
							task_id: retryableAttempt.task_id,
							reason: resolved.reason,
							auto_skipped: maxRestarts > 0 && usedRestarts < maxRestarts && !hasRestartRowForAttempt && !cancelledBeforeRelease,
						};
					} else if (!retryAutoRestartSkipped && maxRestarts > 0 && usedRestarts < maxRestarts && !hasRestartRowForAttempt) {
						if (retryAttemptRef) {
							const strictProof = checkSelfSessionPreReleaseNonRelease({
								...retryAttemptRef,
								release_authorized: 0,
								release_authorized_at: null,
								release_token_digest: tokenDigests.get(retryableAttempt.attempt_id) ?? null,
								release_nonce_digest: nonceDigests.get(retryableAttempt.attempt_id) ?? null,
							}, factoryId, row.name, canonicalFactoryDb, canonicalCoordDb, bootstrap);
							const skipReason = !strictProof.ok ? strictProof.reason : undefined;
							retryAutoRestartSkipped = {
								attempt_id: retryableAttempt.attempt_id,
								input_id: retryableAttempt.input_id,
								task_id: retryableAttempt.task_id,
								...(skipReason ? { reason: skipReason } : {}),
							};
						} else {
							retryAutoRestartSkipped = {
								attempt_id: retryableAttempt.attempt_id,
								input_id: retryableAttempt.input_id,
								task_id: retryableAttempt.task_id,
							};
						}
					}
				}
			}
			const combinedHeadError = [proposalHeadError, restartReportError].filter(Boolean).join("; ") || undefined;
			const effectiveHeadStatus: HeadStatus = combinedHeadError
				? {
					...ev.head_status,
					eligible: false,
					blocking_kind: "uncertain",
					reason: ev.head_status.blocking_kind === "uncertain" && ev.head_status.reason
						? `${ev.head_status.reason}; ${combinedHeadError}`
						: combinedHeadError,
				}
				: ev.head_status;
			const proposalAttention: AttentionItem[] = [
				...(proposalEvidenceError ? [{ kind: "uncertain" as const, reason: proposalEvidenceError }] : []),
				...proposalSyncBlockers.map((p): AttentionItem => ({
					kind: "uncertain",
					proposal_id: p.proposal_id,
					reason: p.sync_error ?? `Confirmed constraint ${p.proposal_id} has pending durable write (${p.file_sync_state})`,
				})),
				...(proposals ?? []).filter(p => p.outcome === "pending").map((p): AttentionItem => ({
					kind: "constraint_proposal",
					proposal_id: p.proposal_id,
					task_id: p.provenance.run_id,
					reason: `Constraint proposal ${p.proposal_id} (${p.proposal_action}) is pending confirmation: ${p.text}`,
				})),
			];
			const annotatedAttempts = ev.attempts.map(att => {
				const pendingForAtt = pendingNonReleaseRestartByInput.get(att.input_id);
				if (!att.historical && att.state === "proven_not_released" && pendingForAtt && pendingForAtt.from_attempt_id === att.attempt_id) {
					if (restartReportError) {
						return {
							...att,
							retry_eligibility: {
								eligible: true,
								replaces_pending_restart: true,
								reason: `automatic restart ${pendingForAtt.restart_id} (${pendingForAtt.restart_seq}/${pendingForAtt.max_restarts}) cannot launch because previous run report is unavailable (${restartReportError}); confirmed manual /factory retry will replace it with an unavailable-report notice`,
							},
						};
					}
					return {
						...att,
						retry_eligibility: {
							eligible: false,
							reason: `automatic restart ${pendingForAtt.restart_id} (${pendingForAtt.restart_seq}/${pendingForAtt.max_restarts}) is already pending for this attempt; let it launch or call it off with /factory discard ${factoryId} ${att.input_id}`,
						},
					};
				}
				if (retryAutoRestartSkipped && att.attempt_id === retryAutoRestartSkipped.attempt_id && att.retry_eligibility?.eligible) {
					return {
						...att,
						retry_eligibility: {
							eligible: true,
							reason: retryAutoRestartSkipped.reason
								? `${att.retry_eligibility.reason}; automatic restart not queued (${retryAutoRestartSkipped.reason}); use /factory retry`
								: `${att.retry_eligibility.reason}; automatic restart not queued; use /factory retry`,
						},
					};
				}
				if (retryMissingReport && att.attempt_id === retryMissingReport.attempt_id && att.retry_eligibility?.eligible) {
					return {
						...att,
						retry_eligibility: {
							eligible: true,
							reason: retryMissingReport.auto_skipped
								? `${att.retry_eligibility.reason}; previous run report is unavailable (${retryMissingReport.reason}); automatic restart not queued; use /factory retry (will launch with an unavailable-report notice)`
								: `${att.retry_eligibility.reason}; previous run report is unavailable (${retryMissingReport.reason}); manual /factory retry will launch with an unavailable-report notice`,
						},
					};
				}
				return att;
			});
			const attemptByInput = new Map(annotatedAttempts.map(a => [a.input_id, a]));
			const annotatedAttemptById = new Map(annotatedAttempts.map(a => [a.attempt_id, a]));
			const taskIdByAttempt = new Map(annotatedAttempts.map(a => [a.attempt_id, a.task_id]));
			const launchCauseByAttempt = new Map<string, string>();
			for (const att of annotatedAttempts) {
				if (!att.historical && !att.release_authorized && (att.state === "failed_before_release" || att.state === "proven_not_released")) {
					const cause = readLaunchFailureCause(att);
					if (cause) launchCauseByAttempt.set(att.attempt_id, cause);
				}
			}
			let daemonManaged = false;
			if (isActivelyManaged && !controlError && version >= 18) {
				try {
					daemonManaged = Boolean(selectDaemonMember(db, factoryId, version));
				} catch {
					daemonManaged = false;
				}
			}
			const canRunManualRetry = isActivelyManaged && !stopped && !controlError && daemonManaged;
			const isManualRetryEligible = (attemptId: string, inputId: string): boolean => {
				if (!canRunManualRetry) return false;
				const eligibility = annotatedAttemptById.get(attemptId)?.retry_eligibility;
				if (pendingNonReleaseRestartByInput.has(inputId)) {
					return Boolean(eligibility?.eligible && eligibility.replaces_pending_restart);
				}
				return Boolean(eligibility?.eligible);
			};
			const retryBlocker = (attemptId: string, inputId: string): string | undefined => {
				const eligibility = annotatedAttemptById.get(attemptId)?.retry_eligibility;
				if (!eligibility?.eligible) return undefined;
				if (pendingNonReleaseRestartByInput.has(inputId) && !eligibility.replaces_pending_restart) return undefined;
				if (!isActivelyManaged) return `factory is unmanaged; run pi-factory add ${factoryId} before retrying`;
				if (controlError) return "control state is uncertain; inspect before retrying";
				if (!daemonManaged) {
					// A run's private manager is not a Pi session, and no daemon is needed while it works.
					if (isManagedByRun(canonicalFactoryDb, factoryId, manager?.pid)) return "pi-factory run manages this factory; wait for it to finish before retrying";
					return stopped
						? `managed by a Pi session and stopped; use /factory resume ${factoryId}, then /factory retry ${factoryId} ${inputId} ${attemptId} in Pi`
						: `managed by a Pi session; use /factory retry ${factoryId} ${inputId} ${attemptId} in Pi (or close that session and run pi-factory add ${factoryId})`;
				}
				if (stopped) return `factory is stopped; run pi-factory resume ${factoryId} before retrying`;
				return undefined;
			};
			const handledNonReleaseAttemptIds = new Set<string>();
			if (nonReleaseExhausted) handledNonReleaseAttemptIds.add(nonReleaseExhausted.attempt_id);
			if (retryAutoRestartSkipped) handledNonReleaseAttemptIds.add(retryAutoRestartSkipped.attempt_id);
			if (retryMissingReport?.auto_skipped) handledNonReleaseAttemptIds.add(retryMissingReport.attempt_id);
			const queueWithAttempts = verifiedQueue.map(item => {
				const att = attemptByInput.get(item.input_id);
				const pending = pendingRestartByInput.get(item.input_id);
				const latestAttemptId = att?.attempt_id;
				const discardedSources = discardedRestartFromAttemptsByInput.get(item.input_id);
				const restartCalledOff = !pending && latestAttemptId !== undefined && Boolean(discardedSources?.has(latestAttemptId));
				return {
					...item,
					...(pending ? { has_pending_restart: true, pending_restart: toPendingRestartView(pending, taskIdByAttempt) } : {}),
					...(restartCalledOff ? { restart_called_off: true } : {}),
					...(att ? { attempt: att } : {}),
				};
			});
			const scrubBlockedPaths = [canonicalFactoryDb, canonicalCoordDb, launchTarget.project_cwd, homedir(), tmpdir()];
			const scrubReasonSegment = (value: string, maxChars: number): string =>
				sanitizeOperatorText(value, maxChars, scrubBlockedPaths);
			const pendingRestartAttention: AttentionItem[] = [...pendingRestartByInput.values()].map(pending => {
				const fromTaskId = taskIdByAttempt.get(pending.from_attempt_id);
				const remaining = remainingRestartsFor(pending);
				const triggerPhrase = pending.trigger === "launch_not_released"
					? "launch not released"
					: `${restartTriggerLabel(pending.trigger)} run`;
				const replacesPending = Boolean(
					pending.trigger === "launch_not_released"
					&& annotatedAttemptById.get(pending.from_attempt_id)?.retry_eligibility?.replaces_pending_restart,
				);
				if (replacesPending) {
					const blocker = retryBlocker(pending.from_attempt_id, pending.input_id);
					const cause = launchCauseByAttempt.get(pending.from_attempt_id) ?? pending.reason;
					const shortCause = cause ? scrubReasonSegment(cause, 140) : undefined;
					const causePart = shortCause ? ` (${shortCause})` : "";
					const shortReportReason = restartReportError ? scrubReasonSegment(restartReportError, 100) : undefined;
					const reportPart = shortReportReason ? ` (${shortReportReason})` : "";
					const nextStep = blocker ?? "manual retry will replace it with an unavailable-report notice";
					return {
						kind: "pending_restart",
						input_id: pending.input_id,
						attempt_id: pending.from_attempt_id,
						...(fromTaskId ? { task_id: fromTaskId } : {}),
						restart_id: pending.restart_id,
						restart_seq: pending.restart_seq,
						max_restarts: pending.max_restarts,
						remaining_restarts: remaining,
						trigger: pending.trigger,
						...(stopped ? { stopped: true } : {}),
						...(isManualRetryEligible(pending.from_attempt_id, pending.input_id) ? { retry_eligible: true } : {}),
						reason: `Restart ${pending.restart_seq}/${pending.max_restarts} cannot launch${causePart} — report unavailable${reportPart}; ${nextStep}`,
					};
				}
				return {
					kind: "pending_restart",
					input_id: pending.input_id,
					attempt_id: pending.from_attempt_id,
					...(fromTaskId ? { task_id: fromTaskId } : {}),
					restart_id: pending.restart_id,
					restart_seq: pending.restart_seq,
					max_restarts: pending.max_restarts,
					remaining_restarts: remaining,
					trigger: pending.trigger,
					...(stopped ? { stopped: true } : {}),
					reason: stopped
						? `Restart ${pending.restart_seq}/${pending.max_restarts} pending (${remaining} remaining) after ${triggerPhrase} (${pending.reason}); factory is stopped and will launch after /factory resume ${factoryId}; call off with /factory discard ${factoryId} ${pending.input_id}`
						: `Restart ${pending.restart_seq}/${pending.max_restarts} pending (${remaining} remaining) after ${triggerPhrase} (${pending.reason}); call off with /factory discard ${factoryId} ${pending.input_id}`,
				};
			});
			const steeringRuns = ev.attempts.filter(attempt => attempt.release_authorized).map(attempt => {
				const steering = steeringByTask.has(attempt.task_id)
					? steeringByTask.get(attempt.task_id)
					: readSteeringProjectionForAttempt(attempt, tokenDigests.get(attempt.attempt_id));
				return steering ? {
					task_id: attempt.task_id,
					attempt_id: attempt.attempt_id,
					run_status: attempt.run?.status ?? attempt.state,
					steering,
				} : undefined;
			}).filter((item): item is NonNullable<typeof item> => item !== undefined);
			let endedRestartReport: Inspection["ended_restart_report"];
			const endedRun = annotatedAttempts.findLast(
				a => a.release_authorized && (a.state === "settled" || a.state === "cleared") && a.settlement && !a.uncertainty?.length,
			);
			const endedRestart = endedRun && restartRows.find(r => r.from_attempt_id === endedRun.attempt_id);
			if (endedRestart) {
				try {
					const row = selectRestartReportRow(db, endedRestart.restart_id);
					if (row) endedRestartReport = {
						attempt_id: endedRestart.from_attempt_id,
						restart_seq: endedRestart.restart_seq,
						max_restarts: endedRestart.max_restarts,
						report_text: restartReportFromStored(endedRestart, row).report_text,
					};
				} catch { /* A damaged saved report is reported where a Restart would use it. */ }
			}
			const bound_policies: Record<string, Record<string, FactoryNodePolicySummary>> = {};
			for (const boundVersion of new Set([...verifiedQueue.map(item => item.bound_version), ...attempts.map(item => item.bound_version)])) {
				const retained = catalog.definitionsByVersion.get(boundVersion);
				if (retained) bound_policies[boundVersion] = summarizeNodePolicies(retained);
			}
			return {
				factory: summary(row, isActivelyManaged ? "managed" : "unmanaged", currentVersion),
				inspected_version: requestedVersion,
				...(definition ? { definition } : {}),
				...currentFields,
				versions: catalog.versions,
				...(node_policies ? { node_policies } : {}),
				bound_policies,
				...(steeringRuns?.length ? { steering_runs: steeringRuns } : {}),
				...(!checkoutBasis.head_bound ? { checkout_evidence_stand_in: checkoutBasis.version } : {}),
				runtime_assumptions: FACTORY_RUNTIME_ASSUMPTIONS,
				queue: queueWithAttempts,
				...(endedRestartReport ? { ended_restart_report: endedRestartReport } : {}),
				...ev,
				attempts: annotatedAttempts,
				head_status: effectiveHeadStatus,
				...(controlError ? { control_error: controlError } : { stopped }),
				...(isActivelyManaged && manager?.pid != null ? { manager_pid: manager.pid } : {}),
				...deletionFields,
				...(stopped || controlError ? { head_status: {
					...effectiveHeadStatus, eligible: false, blocking_kind: stopped ? "stopped" : "uncertain",
					reason: controlError ?? "Factory is stopped; explicitly resume to permit new launch starts",
					without_control_fence: effectiveHeadStatus,
				} } : {}),
				...(requestEvidenceError ? { request_evidence_error: requestEvidenceError } : { requests }),
				...(proposalEvidenceError ? { proposal_evidence_error: proposalEvidenceError } : { proposals }),
				...(outcomeEvidenceError ? { outcome_evidence_error: outcomeEvidenceError } : { outcomes }),
				attention: [
					...(requestEvidenceError ? [{ kind: "uncertain" as const, reason: requestEvidenceError }] : []),
					...(controlError ? [{ kind: "uncertain" as const, reason: controlError }] : []),
					...(interventions ?? []),
					...pendingRestartAttention,
					...proposalAttention,
					...(restartReportError ? [{ kind: "uncertain" as const, reason: restartReportError }] : []),
					...(retryAutoRestartSkipped ? [{
						kind: "restart_skipped" as const,
						skip_action: "retry" as const,
						attempt_id: retryAutoRestartSkipped.attempt_id,
						input_id: retryAutoRestartSkipped.input_id,
						task_id: retryAutoRestartSkipped.task_id,
						...(isManualRetryEligible(retryAutoRestartSkipped.attempt_id, retryAutoRestartSkipped.input_id) ? { retry_eligible: true } : {}),
						reason: (() => {
							const cause = launchCauseByAttempt.get(retryAutoRestartSkipped.attempt_id);
							const blocker = retryBlocker(retryAutoRestartSkipped.attempt_id, retryAutoRestartSkipped.input_id);
							const nextStep = blocker
								? (!isActivelyManaged || controlError || stopped ? `; ${blocker}` : `; use /factory retry (${blocker})`)
								: "; use /factory retry";
							const causeSuffix = cause ? ` — ${cause}` : "";
							return retryAutoRestartSkipped.reason
								? `Restart skipped: automatic restart not queued (${retryAutoRestartSkipped.reason})${nextStep}${causeSuffix}`
								: `Restart skipped: automatic restart not queued${nextStep}${causeSuffix}`;
						})(),
					}] : []),
					...(retryMissingReport ? [{
						kind: (retryMissingReport.auto_skipped ? "restart_skipped" : "report_notice") as "restart_skipped" | "report_notice",
						...(retryMissingReport.auto_skipped
							? { skip_action: "retry" as const }
							: { notice_kind: "previous_report_unavailable" as const }),
						attempt_id: retryMissingReport.attempt_id,
						input_id: retryMissingReport.input_id,
						task_id: retryMissingReport.task_id,
						...(retryMissingReport.auto_skipped && isManualRetryEligible(retryMissingReport.attempt_id, retryMissingReport.input_id) ? { retry_eligible: true } : {}),
						reason: retryMissingReport.auto_skipped
							? (() => {
								const cause = launchCauseByAttempt.get(retryMissingReport.attempt_id);
								const shortCause = cause ? scrubReasonSegment(cause, 140) : undefined;
								const causePart = shortCause ? ` (${shortCause})` : "";
								const shortReportReason = scrubReasonSegment(retryMissingReport.reason, 100);
								const blocker = retryBlocker(retryMissingReport.attempt_id, retryMissingReport.input_id);
								const nextStep = blocker ?? "use /factory retry (will launch with an unavailable-report notice)";
								return `Restart skipped: previous run report unavailable${causePart} (${shortReportReason}); ${nextStep}`;
							})()
							: `Previous run report unavailable; manual /factory retry will launch with an unavailable-report notice: ${retryMissingReport.reason}`,
					}] : []),
					...(nonReleaseExhausted ? [{
						kind: "restart_exhausted" as const,
						attempt_id: nonReleaseExhausted.attempt_id,
						input_id: nonReleaseExhausted.input_id,
						task_id: nonReleaseExhausted.task_id,
						used_restarts: nonReleaseExhausted.used_restarts,
						max_restarts: nonReleaseExhausted.max_restarts,
						remaining_restarts: 0,
						trigger: "launch_not_released" as const,
						...(isManualRetryEligible(nonReleaseExhausted.attempt_id, nonReleaseExhausted.input_id) ? { retry_eligible: true } : {}),
						reason: (() => {
							const cause = launchCauseByAttempt.get(nonReleaseExhausted.attempt_id);
							const blocker = retryBlocker(nonReleaseExhausted.attempt_id, nonReleaseExhausted.input_id);
							const blockerPart = blocker ? `; ${blocker}` : `; waiting for operator (/factory retry ${factoryId} ${nonReleaseExhausted.input_id} ${nonReleaseExhausted.attempt_id})`;
							const causeSuffix = cause ? ` (${cause})` : "";
							return `Restart limit used up (${nonReleaseExhausted.used_restarts}/${nonReleaseExhausted.max_restarts}) after launch not released${blockerPart}${causeSuffix}`;
						})(),
					}] : []),
					...ev.attempts.flatMap((att): AttentionItem[] => att.node_counts_error ? [{ kind: "report_notice", attempt_id: att.attempt_id, input_id: att.input_id, task_id: att.task_id, reason: att.node_counts_error }] : []),
					...ev.attempts.flatMap((att): AttentionItem[] => att.settlement?.restart_unavailable_reason ? [{ kind: "restart_skipped", skip_action: "receipt", attempt_id: att.attempt_id, input_id: att.input_id, task_id: att.task_id, reason: `Restart skipped: ${att.settlement.restart_unavailable_reason}` }] : []),
					...ev.attempts.flatMap((att): AttentionItem[] => att.settlement?.restart_exhausted ? [{
						kind: "restart_exhausted",
						attempt_id: att.attempt_id,
						input_id: att.input_id,
						task_id: att.task_id,
						used_restarts: att.settlement.restart_exhausted.used_restarts,
						max_restarts: att.settlement.restart_exhausted.max_restarts,
						remaining_restarts: 0,
						trigger: att.settlement.restart_exhausted.trigger,
						reason: `Restart limit used up (${att.settlement.restart_exhausted.used_restarts}/${att.settlement.restart_exhausted.max_restarts}) after ${att.settlement.restart_exhausted.trigger === "launch_not_released" ? "launch not released" : `${restartTriggerLabel(att.settlement.restart_exhausted.trigger)} run`} (${att.settlement.restart_exhausted.reason}); input settled without restarting`,
					}] : []),
					...ev.attempts
						.filter(att => !att.historical && !att.release_authorized && (att.state === "failed_before_release" || att.state === "proven_not_released") && !pendingNonReleaseRestartByInput.has(att.input_id) && !handledNonReleaseAttemptIds.has(att.attempt_id))
						.map((att): AttentionItem => {
							const blocker = retryBlocker(att.attempt_id, att.input_id);
							const cause = launchCauseByAttempt.get(att.attempt_id) ?? "Launch failed before release; inspect the retained attempt";
							return {
								kind: "failed_run",
								attempt_id: att.attempt_id,
								input_id: att.input_id,
								task_id: att.task_id,
								...(isManualRetryEligible(att.attempt_id, att.input_id) ? { retry_eligible: true } : {}),
								reason: blocker ? `${blocker} — ${cause}` : cause,
							};
						}),
					...ev.attempts.filter(att => !pendingRestartFromAttemptIds.has(att.attempt_id) && !restartedLinks.has(att.attempt_id)).flatMap(att => (att.settlement?.attention ?? []).map((reason): AttentionItem => ({ kind: "failed_run", attempt_id: att.attempt_id, input_id: att.input_id, task_id: att.task_id, reason }))),
					...ev.attempts.filter(att => att.settlement?.capacity_release === "held" && att.settlement.execution_settlement.state === "unknown" && !att.uncertainty?.length).map((att): AttentionItem => ({ kind: "uncertain", attempt_id: att.attempt_id, input_id: att.input_id, task_id: att.task_id, reason: `capacity hold cannot be released: ${att.settlement!.execution_settlement.reason}${att.clearance_eligibility?.eligible ? "; operator clearance is available (/factory clear)" : ""}` })),
					...ev.uncertainty.map((reason): AttentionItem => ({ kind: "uncertain", reason })),
				],
			};
		}

		if (request.action === "verify_manager") {
			const authRecord = requireAuthority(request.authority);
			if (version === 1) {
				throw unmanagedFactoryError(row);
			}
			const { manager } = verifyEstablishedState(row, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
			if (!manager || selectManagerRelease(db, factoryId, manager, version)) {
				throw unmanagedFactoryError(row);
			}
			if (!authorityMatches(manager, authRecord)) {
				throw new Error(`Management authority mismatch for factory "${row.name}" (${row.factory_id}); only the active managing session can ${request.subject ?? "submit"}`);
			}
			selectDeletion(db, factoryId, version);
			// The current version is reported only when it verifies; a damaged pointer or definition never blocks the owner check.
			return maybeCatalog ? summary(row, "managed", maybeCatalog.currentVersion) : { factory_id: row.factory_id, name: row.name, management: "managed" };
		}

		const hasRef = request.reference !== undefined;
		const hasId = request.input_id !== undefined;
		if (hasRef && hasId) throw new Error('Receipt lookup accepts either "reference" or "input_id", not both');
		const selector = request.input;
		if (selector !== undefined && (hasRef || hasId)) throw new Error('Receipt lookup accepts only one input selector');
		if (!hasRef && !hasId && selector === undefined) throw new Error('Receipt lookup requires "reference" or "input_id"');
		const lookupRef = hasRef ? validateSubmissionReference(request.reference) : undefined;
		const lookupId = hasId ? validateToken(request.input_id, "input_id") : undefined;
		const notFound = () => new Error(`Receipt not found for factory ${factoryId} (${hasRef ? `reference "${lookupRef}"` : hasId ? `input_id "${lookupId}"` : `input "${selector}"`})`);
		if (version === 1) throw notFound();
		const deletionRow = selectDeletion(db, factoryId, version);
		const deletionFields = deletionRow ? { deleted: true as const, deletion: toDeletionInfo(deletionRow) } : {};
		let selectedId = lookupId;
		if (selector !== undefined) {
			// Match against all input identities, not the open queue. Verify the full selected row below.
			const candidates = db.prepare("SELECT input_id, reference, queue_position, disposition FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position").all(factoryId);
			const result = resolveInputTarget(candidates as unknown as InputMatchCandidate[], selector, { verb: "receipt" });
			if (!result.ok) throw new Error(result.error);
			selectedId = result.match.input_id;
		}
		const stored = (hasRef
			? db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? AND reference = ?").get(factoryId, lookupRef!)
			: db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? AND input_id = ?").get(factoryId, selectedId!)
		) as StoredInput | undefined;
		if (!stored) throw notFound();
		const receipt = {
			...verifyInputRow(stored, maybeCatalog?.currentVersion),
			...(selector !== undefined && version >= 14 ? receiptOutcome(db, factoryId, stored.input_id) : {}),
		};
		const inputRestarts = selectRestartRowsForInput(db, factoryId, receipt.input_id, version);
		const pendingRestartRow = inputRestarts.find(r => r.state === "pending");
		if (version >= 4) {
			const attemptRows = db.prepare(
				`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
					release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
				FROM factory_attempts WHERE input_id = ? ORDER BY created_at ASC, rowid ASC`,
			).all(receipt.input_id).map(decodeStoredAttemptRow);
			const taskIdByAttempt = new Map(attemptRows.map(a => [a.attempt_id, a.task_id]));
			const restartByLaunchedAttempt = new Map<string, StoredRestart>();
			for (const r of inputRestarts) {
				if (r.launched_attempt_id) restartByLaunchedAttempt.set(r.launched_attempt_id, r);
			}
			const latestAttemptId = attemptRows.length > 0 ? attemptRows[attemptRows.length - 1]!.attempt_id : undefined;
			const restartCalledOff = !pendingRestartRow
				&& latestAttemptId !== undefined
				&& inputRestarts.some(r => r.state === "discarded" && r.from_attempt_id === latestAttemptId);
			const restartFields = {
				...(pendingRestartRow ? { has_pending_restart: true, pending_restart: toPendingRestartView(pendingRestartRow, taskIdByAttempt) } : {}),
				...(restartCalledOff ? { restart_called_off: true } : {}),
				...(inputRestarts.length > 0 ? {
					restarts: inputRestarts.map(r => toRestartRecordView(
						r,
						taskIdByAttempt,
						isReplacedDiscardedRestart(r, inputRestarts, latestAttemptId) ? { replaced: true } : undefined,
					)),
				} : {}),
			};
			if (attemptRows.length > 0) {
				const lastIdx = attemptRows.length - 1;
				let verifiedAttempt: ReturnType<typeof verifyAttemptRow> | undefined;
				if (selector === undefined) verifiedAttempt = verifyAttemptRow(attemptRows[lastIdx]!, maybeCatalog?.currentVersion);
				const toRunView = (att: ReturnType<typeof verifyAttemptRow>, idx: number): ReceiptRunView => {
					const launchedBy = restartByLaunchedAttempt.get(att.attempt_id);
					const fromTaskId = launchedBy ? taskIdByAttempt.get(launchedBy.from_attempt_id) : undefined;
					const outcome = att.settlement?.outcome ?? att.clearance?.observations.outcome ?? null;
					return {
						run_number: idx + 1,
						attempt_id: att.attempt_id,
						task_id: att.task_id,
						request_id: att.request_id,
						bound_version: att.bound_version,
						state: att.state,
						release_authorized: att.release_authorized,
						release_authorized_at: att.release_authorized_at,
						...(outcome ? { outcome } : {}),
						created_at: att.created_at,
						updated_at: att.updated_at,
						...(selector !== undefined || ("includeRunDetails" in request && request.includeRunDetails) ? receiptRunDetails(ctx, row, att,
							attemptRows[idx]!.release_token_digest, attemptRows[idx]!.checkout_key,
							maybeCatalog?.definitionsByVersion.get(att.bound_version)) : {}),
						...(launchedBy ? {
							restart: {
								restart_id: launchedBy.restart_id,
								restart_seq: launchedBy.restart_seq,
								max_restarts: launchedBy.max_restarts,
								trigger: launchedBy.trigger,
								reason: launchedBy.reason,
								from_attempt_id: launchedBy.from_attempt_id,
								...(fromTaskId ? { from_task_id: fromTaskId } : {}),
							},
						} : {}),
					};
				};
				const runs = attemptRows.map((attemptRow, idx) => {
					try {
						const verified = (idx === lastIdx ? verifiedAttempt : undefined) ?? verifyAttemptRow(attemptRow, maybeCatalog?.currentVersion);
						if (idx === lastIdx) verifiedAttempt = verified;
						return toRunView(verified, idx);
					} catch (error) {
						return {
							run_number: idx + 1,
							attempt_id: attemptRow.attempt_id,
							task_id: attemptRow.task_id,
							request_id: attemptRow.request_id,
							bound_version: attemptRow.bound_version,
							state: "evidence unavailable",
							release_authorized: false,
							release_authorized_at: null,
							created_at: attemptRow.created_at,
							updated_at: attemptRow.updated_at,
							evidence: "unavailable" as const,
							evidence_error: error instanceof Error ? error.message : String(error),
						};
					}
				});
				const counts = verifiedAttempt?.release_authorized
					? deriveAttemptNodeCounts({
						taskId: verifiedAttempt.task_id,
						sessionDir: join(verifiedAttempt.canonical_checkout, ".pi", "agent-sessions", verifiedAttempt.task_id),
						requirePresent: verifiedAttempt.state !== "cleared",
					})
					: {};
				return {
					...receipt,
					...restartFields,
					...deletionFields,
					runs,
					...(selector !== undefined && !receipt.outcome && runs[lastIdx]?.outcome ? { outcome: runs[lastIdx].outcome } : {}),
					...(verifiedAttempt ? {
						attempt: {
							...verifiedAttempt,
							...(counts.node_counts ? { node_counts: counts.node_counts } : {}),
							...(counts.node_counts_error ? { node_counts_error: counts.node_counts_error } : {}),
						},
					} : {}),
				};
			}
			return { ...receipt, ...restartFields, ...deletionFields };
		}
		const restartCalledOff = false;
		const restartFields = {
			...(pendingRestartRow ? { has_pending_restart: true, pending_restart: toPendingRestartView(pendingRestartRow) } : {}),
			...(restartCalledOff ? { restart_called_off: true } : {}),
			...(inputRestarts.length > 0 ? { restarts: inputRestarts.map(r => toRestartRecordView(r)) } : {}),
		};
		return { ...receipt, ...restartFields, ...deletionFields };
	} catch (error) { throw readFailure(error); }
	finally { db?.close(); }
}

/** Read-only discovery for dispatcher tool activation; proposal admission still revalidates all evidence. */
export function canProposeConstraintPassive(
	ctx: Pick<PassiveInspectionContext, "path" | "bootstrap">,
	factoryId: string,
	runId: string,
): boolean {
	let db: DatabaseSync | undefined;
	try {
		if (!databaseExists(ctx.path)) return false;
		db = openPassiveReadTransaction(ctx.path, { busyTimeoutMs: 0 });
		if (selectDeletion(db, factoryId, schemaVersion(db))) return false;
		const rows = db.prepare("SELECT * FROM factory_attempts WHERE factory_id = ? AND task_id = ? AND release_authorized = 1").all(factoryId, runId).map(decodeStoredAttemptRow);
		if (rows.length !== 1) return false;
		const attempt = verifyAttemptRow(rows[0]!);
		verifyConstraintProposalEligibility(ctx.bootstrap, db, factoryId, runId, attempt.attempt_id, `attempt:${attempt.attempt_id}`);
		return true;
	} catch { return false; }
	finally { db?.close(); }
}
