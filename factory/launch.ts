import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { listProposalRows } from "../bootstrap/constraint-proposals.ts";
import {
	generateFactoryRequestId,
	ManagedManifestContradictionError,
	metadataMismatch,
	parseNormalizedFactoryManagedInfo,
	readAndValidateManagedManifest,
	resolveCheckoutIdentity,
} from "../bootstrap/factory-evidence.ts";
import { reserveFactoryRunIndex } from "../bootstrap/factory-index.ts";
import { previousRunReportsEqual, type PreviousRunReport } from "../bootstrap/restart-report.ts";
import {
	buildAttemptRow,
	buildCheckoutHoldRow,
	buildFactoryHoldRow,
	buildInputRow,
	buildManagedRunRow,
	buildRestartRow,
	FACTORY_STORAGE_VERSION,
	isInputQueued,
	validateAttemptRow,
	type StoredAttempt,
	type StoredFactory,
	type StoredInput,
	type StoredManagedRun,
	type StoredRestart,
} from "../bootstrap/factory-records.ts";
import {
	factoryRunPath,
	pathEntryExists,
	readRegularJsonNoSymlink,
	type FactoryManagedInfo,
} from "../bootstrap/session-store.ts";
import { firstWaitingInput, verifyQueueCompleteness } from "./admission.ts";
import { authorityMatches, requireAuthority, type ManagerAuthority } from "./authority.ts";
import { resolveRestartReportLookup } from "./restart-report.ts";
import {
	attemptCheckoutKeysFor,
	collectCheckoutEvidence,
	inspectLaunchEvidence,
	verifyCrossRootTerminallySupersededRun,
} from "./inspection.ts";
import {
	checkSelfSessionPreReleaseNonRelease,
	decodeSettlement,
	hasConsistentUnreleasedHoldBinding,
	insertPendingNonReleaseRestart,
	planNonReleaseRestart,
	selectAttemptsWithTokens,
	verifyAttemptRow,
	verifyHistoricalNonReleaseRun,
	verifyTerminallySupersededRunRowInDb,
} from "./settlement.ts";
import {
	assertFactoryMutable,
	assertFactoryNotDeleted,
	assertLaunchStorageSchema,
	assertNoSymlinkComponents,
	databaseExists,
	decodeStoredAttemptRow,
	decodeStoredInputRow,
	digest,
	ensureCoordSchema,
	ensureCurrentSchema,
	hasAcceptedInputs,
	inspectCoordContinuityReadOnly,
	isFactoryStopped,
	loadFactoryVersionCatalog,
	openPreflightConnection,
	openWritableWithCoord,
	resolveBoundVersion,
	selectCheckoutHold,
	selectFactoryHold,
	selectManagedRunByTaskId,
	selectManagedRunsForCheckout,
	selectManager,
	lookupRestartReportForAttemptLaunch,
	selectPendingRestartForInput,
	selectPendingRestartInputIds,
	selectRestartedLinks,
	selectRestartRows,
	selectState,
	unmanagedFactoryError,
	validateToken,
	verifyBoundVersionAtGate,
	verifyCoordSchemaForRelease,
	verifyEstablishedState,
	verifyInputRow,
	verifyStoredFactory,
	writeAnchorFile,
	type Definition,
	type FactoryBootstrapService,
	type InputReceipt,
	type LaunchCommitBoundary,
	type LaunchResult,
} from "./storage.ts";

export type Launch = {
	action: "launch";
	factory_id: string;
	/** If supplied by the scheduler, never substitute another head. */
	input_id?: string;
	authority: ManagerAuthority;
	signal?: AbortSignal;
	assertAuthorityAndTrust?: (projectCwd?: string) => void;
};

export type RetryLaunch = {
	action: "retry_launch";
	factory_id: string;
	authority: ManagerAuthority;
	input_id: string;
	previous_attempt_id: string;
	confirmed: true;
	signal?: AbortSignal;
	assertAuthorityAndTrust?: (projectCwd?: string) => void;
};

export interface LaunchContext {
	path: string;
	coordPath: string;
	bootstrap: FactoryBootstrapService;
	atLaunchCommit?: LaunchCommitBoundary;
}

export async function launchOrRetryFactory(ctx: LaunchContext, request: Launch | RetryLaunch): Promise<LaunchResult> {
	const { path, coordPath, bootstrap, atLaunchCommit } = ctx;
	const retry = request.action === "retry_launch";
	if (!bootstrap.launchFromDefinition || !bootstrap.prepareFromDefinition) {
		throw new Error("Bootstrap launch service is unavailable");
	}
	const factoryId = validateToken(request.factory_id, "factory_id");
	const retryRequest = retry ? request as RetryLaunch : undefined;
	const expectedHeadId = request.action === "launch" && request.input_id !== undefined ? validateToken(request.input_id, "input_id") : undefined;
	if (retry && (!retryRequest!.confirmed || !retryRequest!.input_id || !retryRequest!.previous_attempt_id)) throw new Error("Retry requires exact input, prior attempt, and human confirmation");
	const authRecord = requireAuthority(request.authority);
	request.assertAuthorityAndTrust?.();
	assertNoSymlinkComponents(path);
	assertNoSymlinkComponents(coordPath);
	if (!databaseExists(path)) throw new Error(`Factory not found: ${factoryId}`);

	// Pre-flight read-only check before contacting Herdr or taking any holds.
	let preflightDefinition: Definition;
	let preflightDefinitionDigest: string;
	let headInput: InputReceipt;
	let preflightPreviousRunReport: PreviousRunReport | undefined;
	{
		const { db: ro, hasCoord } = openPreflightConnection(path, coordPath);
		try {
			const { factoryRow, version } = assertFactoryMutable(ro, factoryId);
			if (version === 1) {
				throw unmanagedFactoryError(factoryRow);
			}
			// Damage in an unrelated retained version must not block a head bound to an intact one.
			const catalog = loadFactoryVersionCatalog(ro, version, factoryRow, { strictHistory: false });
			const inputs = ro.prepare(
				"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
			).all(factoryId).map(decodeStoredInputRow);
			const { state, manager } = verifyEstablishedState(factoryRow, selectState(ro, factoryId), selectManager(ro, factoryId), inputs.length > 0);
			if (!manager) {
				throw unmanagedFactoryError(factoryRow);
			}
			if (!authorityMatches(manager, authRecord)) {
				throw new Error(`Management authority mismatch for factory "${factoryRow.name}" (${factoryRow.factory_id}); only the active managing session can launch`);
			}
			if (isFactoryStopped(ro, factoryId, version)) throw new Error(`Factory "${factoryRow.name}" (${factoryId}) is stopped; explicitly resume it before launching`);
			const verifiedInputs = verifyQueueCompleteness(factoryRow, inputs, state.last_input_position, catalog.currentVersion);
			const coordCheck = inspectCoordContinuityReadOnly(coordPath, hasCoord ? ro : undefined);
			const { attempts, tokenDigests, nonceDigests, checkoutKeys } = version >= 4
				? selectAttemptsWithTokens(ro, factoryId, catalog.currentVersion)
				: { attempts: [], tokenDigests: new Map<string, string | null>(), nonceDigests: new Map<string, string | null>(), checkoutKeys: new Map<string, string>() };
			const factoryHold = version >= 4 ? selectFactoryHold(ro, factoryId) : undefined;
			const restartRows = selectRestartRows(ro, factoryId, version);
			const pendingRestartInputIds = new Set<string>();
			const pendingNonReleaseRestartByInput = new Map<string, StoredRestart>();
			const discardedNonReleaseAttemptIds = new Set<string>();
			const restartedLinks = new Map<string, string>();
			for (const r of restartRows) {
				if (r.state === "pending") {
					pendingRestartInputIds.add(r.input_id);
					if (r.trigger === "launch_not_released") pendingNonReleaseRestartByInput.set(r.input_id, r);
				} else if (r.state === "launched" && r.launched_attempt_id) {
					restartedLinks.set(r.from_attempt_id, r.launched_attempt_id);
				} else if (r.state === "discarded" && r.trigger === "launch_not_released") {
					discardedNonReleaseAttemptIds.add(r.from_attempt_id);
				}
			}
			// Retry is permitted only for the exact attempt whose durable takeover reconciliation fenced release.
			let retryProofValid = false;
			if (retryRequest) {
				const pendingForRetry = selectPendingRestartForInput(ro, factoryId, retryRequest.input_id, version);
				if (pendingForRetry) {
					const retryInputForPending = verifiedInputs.find(item => item.input_id === retryRequest.input_id);
					const pendingBound = retryInputForPending ? resolveBoundVersion(catalog, factoryRow, retryInputForPending.bound_version) : undefined;
					const pendingLookup = pendingForRetry.trigger === "launch_not_released" && pendingForRetry.from_attempt_id === retryRequest.previous_attempt_id
						? lookupRestartReportForAttemptLaunch(ro, factoryId, retryRequest.input_id, version, {
							pendingRestart: pendingForRetry,
							attempts: attempts.filter(a => a.input_id === retryRequest.input_id),
						})
						: undefined;
					const pendingResolved = pendingLookup && pendingBound?.definition && retryInputForPending
						? resolveRestartReportLookup({
							lookup: pendingLookup,
							definition: pendingBound.definition,
							boundVersion: retryInputForPending.bound_version,
							canonicalCheckout: pendingBound.definition.project_cwd,
							factoryDbPath: realpathSync(path),
							coordDbPath: existsSync(coordPath) ? realpathSync(coordPath) : coordPath,
						})
						: undefined;
					if (pendingResolved?.kind !== "unavailable") {
						throw new Error(`Retry refused: automatic restart ${pendingForRetry.restart_id} (${pendingForRetry.restart_seq}/${pendingForRetry.max_restarts}) is already pending for input ${retryRequest.input_id}; let it launch or call it off with /factory discard ${factoryId} ${retryRequest.input_id}`);
					}
				}
				const priorRaw = ro.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts WHERE attempt_id = ?`).get(retryRequest.previous_attempt_id) as StoredAttempt | undefined;
				if (!priorRaw) throw new Error(`Retry prior attempt ${retryRequest.previous_attempt_id} is missing`);
				const prior = verifyAttemptRow(priorRaw);
				const retryInput = verifiedInputs.find(item => item.input_id === retryRequest.input_id);
				if (prior.state !== "proven_not_released" || prior.release_authorized || prior.input_id !== retryRequest.input_id || prior.factory_id !== factoryId || !retryInput || retryInput.bound_version !== prior.bound_version || retryInput.disposition !== "launching" || verifiedInputs.some(item => isInputQueued({ disposition: item.disposition, has_pending_restart: pendingRestartInputIds.has(item.input_id) }) && item.queue_position < retryInput.queue_position)) throw new Error("Retry requires exact, durably proven non-release attempt and its unchanged FIFO input");
				const oldFactoryHold = selectFactoryHold(ro, factoryId);
				const oldCheckoutHold = selectCheckoutHold(ro, prior.canonical_checkout);
				if (!oldFactoryHold || oldFactoryHold.attempt_id !== prior.attempt_id || oldFactoryHold.input_id !== prior.input_id || oldFactoryHold.request_id !== prior.request_id || oldFactoryHold.task_id !== prior.task_id || oldFactoryHold.state !== "failed_before_release" || !oldCheckoutHold || oldCheckoutHold.attempt_id !== prior.attempt_id || oldCheckoutHold.input_id !== prior.input_id || oldCheckoutHold.request_id !== prior.request_id || oldCheckoutHold.task_id !== prior.task_id || oldCheckoutHold.factory_id !== factoryId || oldCheckoutHold.factory_db_path !== realpathSync(path) || oldCheckoutHold.canonical_checkout !== prior.canonical_checkout || oldCheckoutHold.checkout_key !== priorRaw.checkout_key || oldCheckoutHold.state !== "failed_before_release") throw new Error("Retry refused: exact durable holds for the proven prior attempt are missing or contradictory");
				verifyHistoricalNonReleaseRun(priorRaw, factoryId, factoryRow.name, realpathSync(path), realpathSync(coordPath), bootstrap);
				retryProofValid = true;
			}
			// Launch consumes FIFO head; retry consumes the exact original input/version without changing FIFO position.
			const head = retryRequest ? verifiedInputs.find(item => item.input_id === retryRequest.input_id) : firstWaitingInput(verifiedInputs, attempts, pendingRestartInputIds);
			if (expectedHeadId !== undefined && head?.input_id !== expectedHeadId) throw new Error(`FIFO head changed before launch (expected ${expectedHeadId}, found ${head?.input_id ?? "none"})`);
			const headBound = head ? resolveBoundVersion(catalog, factoryRow, head.bound_version) : undefined;
			if (headBound?.error) throw new Error(headBound.error);
			const targetDefinition = headBound?.definition ?? catalog.currentDefinition;
			const checkoutIdentity = resolveCheckoutIdentity(targetDefinition.project_cwd);
			if (checkoutIdentity.canonical_checkout !== targetDefinition.project_cwd) {
				throw new Error(`Canonical checkout mismatch: retained ${targetDefinition.project_cwd} now resolves to ${checkoutIdentity.canonical_checkout}`);
			}
			const canonicalCheckout = checkoutIdentity.canonical_checkout;
			const canonicalFactoryDb = realpathSync(path);
			const coordEv = collectCheckoutEvidence(ro, {
				coordVersion: coordCheck.coordVersion,
				retainedCheckout: canonicalCheckout,
				liveCheckout: canonicalCheckout,
				liveCheckoutKey: checkoutIdentity.checkout_key,
				attemptCheckoutKeys: attemptCheckoutKeysFor(attempts, checkoutKeys, canonicalCheckout),
				factoryId,
				factoryDbPath: canonicalFactoryDb,
			});
			const inspected = inspectLaunchEvidence({
				factory: factoryRow,
				factoryDbPath: canonicalFactoryDb,
				coordDbPath: existsSync(coordPath) ? realpathSync(coordPath) : coordPath,
				definition: targetDefinition,
				currentVersion: catalog.currentVersion,
				definitionsByVersion: catalog.definitionsByVersion,
				versionErrors: catalog.versionErrors,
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
				bootstrap,
			});
			if (version >= 12) {
				const pendingConstraintWrite = listProposalRows(ro, factoryId).find(
					p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict"),
				);
				if (pendingConstraintWrite) {
					throw new Error(
						pendingConstraintWrite.sync_error
							?? `Confirmed constraint ${pendingConstraintWrite.proposal_id} has pending durable write (${pendingConstraintWrite.file_sync_state}); reconcile via /factory resume ${factoryId} before launching`,
					);
				}
			}
			if (retryProofValid && inspected.uncertainty.length > 0) {
				throw new Error(`Retry refused because prior evidence is missing or contradictory: ${inspected.uncertainty.join("; ")}`);
			}
			if (!inspected.head_status.eligible && !retryProofValid) {
				throw new Error(inspected.head_status.reason ?? "FIFO head is not eligible to launch");
			}
			request.assertAuthorityAndTrust?.(canonicalCheckout);
			const canonicalCoordDb = existsSync(coordPath) ? realpathSync(coordPath) : coordPath;
			const inputAttempts = attempts.filter(a => a.input_id === head!.input_id);
			const preflightPendingRestart = !retryRequest && (head!.disposition === "settled" || (head!.disposition === "launching" && pendingRestartInputIds.has(head!.input_id)))
				? selectPendingRestartForInput(ro, factoryId, head!.input_id, version)
				: undefined;
			const preflightLookup = lookupRestartReportForAttemptLaunch(ro, factoryId, head!.input_id, version, {
				...(preflightPendingRestart ? { pendingRestart: preflightPendingRestart } : {}),
				...(retryRequest ? { retryPriorAttemptId: retryRequest.previous_attempt_id } : {}),
				attempts: inputAttempts,
			});
			const resolvedRestart = resolveRestartReportLookup({
				lookup: preflightLookup,
				definition: headBound!.definition,
				boundVersion: head!.bound_version,
				canonicalCheckout,
				factoryDbPath: canonicalFactoryDb,
				coordDbPath: canonicalCoordDb,
			});
			if (resolvedRestart.kind === "ok") {
				preflightPreviousRunReport = resolvedRestart.report;
			} else if (resolvedRestart.kind === "unavailable") {
				if (!retryRequest) {
					throw new Error(`Restart refused: ${resolvedRestart.reason}`);
				}
				// Human-confirmed manual /factory retry stays available even when the prior report
				// cannot be read, carrying an explicit unavailable-report notice in the shared brief.
				preflightPreviousRunReport = resolvedRestart.unavailableReport;
			}
			headInput = head!;
			preflightDefinition = headBound!.definition!;
			preflightDefinitionDigest = headBound!.raw!.digest;
		} finally {
			ro.close();
		}
	}

	let committedAttemptId: string | undefined;
	let committedRequestId: string | undefined;
	let committedTaskId: string | undefined;
	let committedFactoryDbPath: string | undefined;
	let committedCoordDbPath: string | undefined;
	let committedCheckout: string | undefined;
	let committedCheckoutKey: string | undefined;
	let committedBoundVersion: string | undefined;
	let committedRestart: LaunchResult["restart"];
	let committedRestartFromAttemptId: string | undefined;

	const manifest = await bootstrap.launchFromDefinition({
		definition: preflightDefinition,
		submittedBrief: headInput.brief,
		...(preflightPreviousRunReport !== undefined ? { previousRunReport: preflightPreviousRunReport } : {}),
		signal: request.signal,
		reserveAttempt: (_workspaceId, candidateTaskId) => {
			const liveAuth = requireAuthority(request.authority);
			request.assertAuthorityAndTrust?.(realpathSync(preflightDefinition.project_cwd));
			const db = openWritableWithCoord(path, coordPath, true);
			let inTx = false;
			try {
				db.exec("BEGIN IMMEDIATE");
				inTx = true;
				const { factoryRow, version: priorVersion } = assertFactoryMutable(db, factoryId);
				if (priorVersion === 1) {
					throw unmanagedFactoryError(factoryRow);
				}
				ensureCurrentSchema(db);
				const inputs = db.prepare(
					"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position ASC",
				).all(factoryId).map(decodeStoredInputRow);
				const { state, manager } = verifyEstablishedState(factoryRow, selectState(db, factoryId), selectManager(db, factoryId), inputs.length > 0);
				if (!manager) {
					throw unmanagedFactoryError(factoryRow);
				}
				if (!authorityMatches(manager, liveAuth)) {
					throw new Error(`Management authority mismatch for factory "${factoryRow.name}" (${factoryRow.factory_id}); only the active managing session can launch`);
				}
				if (isFactoryStopped(db, factoryId)) throw new Error(`Factory "${factoryRow.name}" (${factoryId}) is stopped; launch start was fenced`);
				const catalog = loadFactoryVersionCatalog(db, 7, factoryRow, { strictHistory: false });
				const verifiedInputs = verifyQueueCompleteness(factoryRow, inputs, state.last_input_position, catalog.currentVersion);
				const { attempts: existingAttempts, tokenDigests: existingTokenDigests, nonceDigests: existingNonceDigests, checkoutKeys: existingCheckoutKeys } = selectAttemptsWithTokens(db, factoryId, catalog.currentVersion);
				const reserveRestartRows = selectRestartRows(db, factoryId, FACTORY_STORAGE_VERSION);
				const reservePendingRestarts = new Set<string>();
				const reservePendingNonReleaseByInput = new Map<string, StoredRestart>();
				const reserveDiscardedNonReleaseIds = new Set<string>();
				const reserveRestartedLinks = new Map<string, string>();
				for (const r of reserveRestartRows) {
					if (r.state === "pending") {
						reservePendingRestarts.add(r.input_id);
						if (r.trigger === "launch_not_released") reservePendingNonReleaseByInput.set(r.input_id, r);
					} else if (r.state === "launched" && r.launched_attempt_id) {
						reserveRestartedLinks.set(r.from_attempt_id, r.launched_attempt_id);
					} else if (r.state === "discarded" && r.trigger === "launch_not_released") {
						reserveDiscardedNonReleaseIds.add(r.from_attempt_id);
					}
				}
				// Re-resolve the normal FIFO head or exact retry input inside the reservation transaction.
				const reserveHead = retryRequest ? verifiedInputs.find(item => item.input_id === retryRequest.input_id) : firstWaitingInput(verifiedInputs, existingAttempts, reservePendingRestarts);
				if (!reserveHead || reserveHead.input_id !== headInput.input_id) {
					throw new Error(`FIFO head changed before reservation (${reserveHead?.input_id} !== ${headInput.input_id})`);
				}
				const reserveBound = resolveBoundVersion(catalog, factoryRow, reserveHead.bound_version);
				if (!reserveBound.definition || !reserveBound.raw) throw new Error(reserveBound.error);
				if (reserveBound.raw.digest !== preflightDefinitionDigest) {
					throw new Error(`Bound version ${reserveHead.bound_version} changed between launch preflight and reservation`);
				}
				const def = reserveBound.definition;
				const checkoutIdentity = resolveCheckoutIdentity(def.project_cwd);
				const canonicalCheckout = checkoutIdentity.canonical_checkout;
				const checkoutKey = checkoutIdentity.checkout_key;
				if (canonicalCheckout !== def.project_cwd) {
					throw new Error(`Canonical checkout mismatch: retained ${def.project_cwd} now resolves to ${canonicalCheckout}`);
				}
				const canonicalFactoryDb = realpathSync(path);
				const coordInit = ensureCoordSchema(db, coordPath);
				const canonicalCoordDb = realpathSync(coordPath);
				const existingFactoryHold = selectFactoryHold(db, factoryId);
				const coordEv = collectCheckoutEvidence(db, {
					coordVersion: 2,
					retainedCheckout: canonicalCheckout,
					liveCheckout: canonicalCheckout,
					liveCheckoutKey: checkoutKey,
					attemptCheckoutKeys: attemptCheckoutKeysFor(existingAttempts, existingCheckoutKeys, canonicalCheckout),
					factoryId,
					factoryDbPath: canonicalFactoryDb,
				});
				const inspected = inspectLaunchEvidence({
					factory: factoryRow,
					factoryDbPath: canonicalFactoryDb,
					coordDbPath: canonicalCoordDb,
					definition: def,
					currentVersion: catalog.currentVersion,
					definitionsByVersion: catalog.definitionsByVersion,
					versionErrors: catalog.versionErrors,
					managed: true,
					inputs: verifiedInputs,
					attempts: existingAttempts,
					attemptTokenDigests: existingTokenDigests,
					attemptNonceDigests: existingNonceDigests,
					attemptCheckoutKeys: existingCheckoutKeys,
					pendingRestartInputIds: reservePendingRestarts,
					pendingNonReleaseRestartByInput: reservePendingNonReleaseByInput,
					discardedNonReleaseAttemptIds: reserveDiscardedNonReleaseIds,
					restartedLinks: reserveRestartedLinks,
					factoryHold: existingFactoryHold,
					checkoutHold: coordEv.checkoutHold,
					checkoutHoldConflictError: coordEv.checkoutHoldConflictError,
					checkoutManagedRuns: coordEv.checkoutManagedRuns,
					factoryCheckoutHolds: coordEv.factoryCheckoutHolds,
					managedRuns: coordEv.managedRuns,
					skipCrossRootProofCheck: true,
					bootstrap,
				});
				const pendingConstraintWrite = listProposalRows(db, factoryId).find(
					p => p.outcome === "confirmed" && (p.file_sync_state === "pending_write" || p.file_sync_state === "conflict"),
				);
				if (pendingConstraintWrite) {
					throw new Error(
						pendingConstraintWrite.sync_error
							?? `Confirmed constraint ${pendingConstraintWrite.proposal_id} has pending durable write (${pendingConstraintWrite.file_sync_state}); reconcile before launching`,
					);
				}
				let retryReservationValid = false;
				let replaceablePendingRestart: StoredRestart | undefined;
				if (retryRequest) {
					const pendingForRetry = selectPendingRestartForInput(db, factoryId, retryRequest.input_id, FACTORY_STORAGE_VERSION);
					if (pendingForRetry) {
						const pendingLookup = pendingForRetry.trigger === "launch_not_released" && pendingForRetry.from_attempt_id === retryRequest.previous_attempt_id
							? lookupRestartReportForAttemptLaunch(db, factoryId, retryRequest.input_id, FACTORY_STORAGE_VERSION, {
								pendingRestart: pendingForRetry,
								attempts: existingAttempts.filter(a => a.input_id === retryRequest.input_id),
							})
							: undefined;
						const pendingResolved = pendingLookup
							? resolveRestartReportLookup({
								lookup: pendingLookup,
								definition: def,
								boundVersion: reserveHead.bound_version,
								canonicalCheckout,
								factoryDbPath: canonicalFactoryDb,
								coordDbPath: canonicalCoordDb,
							})
							: undefined;
						if (pendingResolved?.kind !== "unavailable") {
							throw new Error(`Retry refused: automatic restart ${pendingForRetry.restart_id} (${pendingForRetry.restart_seq}/${pendingForRetry.max_restarts}) is already pending for input ${retryRequest.input_id}; let it launch or call it off with /factory discard ${factoryId} ${retryRequest.input_id}`);
						}
						replaceablePendingRestart = pendingForRetry;
					}
					const priorRaw = db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts WHERE attempt_id = ?`).get(retryRequest.previous_attempt_id) as StoredAttempt | undefined;
					if (!priorRaw) throw new Error("Retry prior attempt disappeared before reservation");
					const prior = verifyAttemptRow(priorRaw);
					const oldF = selectFactoryHold(db, factoryId);
					const oldC = selectCheckoutHold(db, prior.canonical_checkout);
					if (prior.state !== "proven_not_released" || prior.release_authorized || prior.input_id !== retryRequest.input_id || prior.factory_id !== factoryId || prior.bound_version !== reserveHead.bound_version || prior.request_id !== oldF?.request_id || prior.request_id !== oldC?.request_id || prior.task_id !== oldF?.task_id || prior.task_id !== oldC?.task_id || prior.attempt_id !== oldF?.attempt_id || prior.attempt_id !== oldC?.attempt_id || oldF.input_id !== prior.input_id || oldF.state !== "failed_before_release" || oldC.input_id !== prior.input_id || oldC.state !== "failed_before_release" || oldC.factory_id !== factoryId || oldC.factory_db_path !== realpathSync(path) || oldC.canonical_checkout !== prior.canonical_checkout || oldC.checkout_key !== priorRaw.checkout_key || reserveHead.disposition !== "launching" || verifiedInputs.some(item => isInputQueued({ disposition: item.disposition, has_pending_restart: reservePendingRestarts.has(item.input_id) }) && item.queue_position < reserveHead.queue_position)) throw new Error("Retry proof, FIFO position, or held identities changed before reservation");
					verifyHistoricalNonReleaseRun(priorRaw, factoryId, factoryRow.name, realpathSync(path), realpathSync(coordPath), bootstrap);
					retryReservationValid = true;
				}
				if (retryReservationValid && inspected.uncertainty.length > 0) {
					throw new Error(`Retry refused because prior evidence changed or is contradictory: ${inspected.uncertainty.join("; ")}`);
				}
				if (!inspected.head_status.eligible && !retryReservationValid) {
					throw new Error(inspected.head_status.reason ?? "FIFO head is not eligible to launch");
				}
				const headRow = inputs.find(row => row.input_id === reserveHead!.input_id)!;
				if (headRow.input_id !== headInput.input_id) {
					throw new Error(`FIFO head changed before reservation (${headRow.input_id} !== ${headInput.input_id})`);
				}
				const pendingRestartRow: StoredRestart | undefined = !retryRequest && (headRow.disposition === "settled" || (headRow.disposition === "launching" && reservePendingRestarts.has(headRow.input_id)))
					? selectPendingRestartForInput(db, factoryId, headRow.input_id, FACTORY_STORAGE_VERSION)
					: undefined;
				if (!retryRequest && headRow.disposition === "settled" && !pendingRestartRow) {
					throw new Error(`Pending restart for input ${headRow.input_id} is no longer available before reservation`);
				}
				let pendingNonReleaseFromAttemptId: string | undefined;
				if (!retryRequest && headRow.disposition === "launching") {
					if (!pendingRestartRow || pendingRestartRow.trigger !== "launch_not_released") {
						throw new Error(`Pending non-release restart for input ${headRow.input_id} is no longer available before reservation`);
					}
					const priorRaw = db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts WHERE attempt_id = ?`).get(pendingRestartRow.from_attempt_id) as StoredAttempt | undefined;
					if (!priorRaw) throw new Error("Non-release restart prior attempt disappeared before reservation");
					const prior = verifyAttemptRow(priorRaw);
					const oldF = selectFactoryHold(db, factoryId);
					const oldC = selectCheckoutHold(db, prior.canonical_checkout);
					if (
						prior.state !== "proven_not_released"
						|| prior.release_authorized
						|| prior.input_id !== headRow.input_id
						|| prior.factory_id !== factoryId
						|| prior.bound_version !== reserveHead.bound_version
						|| !oldF || !oldC
						|| prior.request_id !== oldF.request_id
						|| prior.request_id !== oldC.request_id
						|| prior.task_id !== oldF.task_id
						|| prior.task_id !== oldC.task_id
						|| prior.attempt_id !== oldF.attempt_id
						|| prior.attempt_id !== oldC.attempt_id
						|| oldF.input_id !== prior.input_id
						|| oldF.state !== "failed_before_release"
						|| oldC.input_id !== prior.input_id
						|| oldC.state !== "failed_before_release"
						|| oldC.factory_id !== factoryId
						|| oldC.factory_db_path !== canonicalFactoryDb
						|| oldC.canonical_checkout !== prior.canonical_checkout
						|| oldC.checkout_key !== priorRaw.checkout_key
						|| verifiedInputs.some(item => isInputQueued({ disposition: item.disposition, has_pending_restart: reservePendingRestarts.has(item.input_id) }) && item.queue_position < reserveHead.queue_position)
					) {
						throw new Error("Non-release restart proof, FIFO position, or held identities changed before reservation");
					}
					verifyHistoricalNonReleaseRun(priorRaw, factoryId, factoryRow.name, canonicalFactoryDb, canonicalCoordDb, bootstrap);
					pendingNonReleaseFromAttemptId = pendingRestartRow.from_attempt_id;
				}
				const reserveInputAttempts = existingAttempts.filter(a => a.input_id === headRow.input_id);
				const reserveLookup = lookupRestartReportForAttemptLaunch(db, factoryId, headRow.input_id, FACTORY_STORAGE_VERSION, {
					...(pendingRestartRow ? { pendingRestart: pendingRestartRow } : {}),
					...(retryRequest ? { retryPriorAttemptId: retryRequest.previous_attempt_id } : {}),
					attempts: reserveInputAttempts,
				});
				if (preflightPreviousRunReport !== undefined) {
					if (reserveLookup.kind === "none") {
						throw new Error(`Previous run report changed before reservation (expected restart ${preflightPreviousRunReport.restart_id})`);
					}
					if (reserveLookup.kind === "ok") {
						if (!previousRunReportsEqual(reserveLookup.report, preflightPreviousRunReport)) {
							throw new Error(`Previous run report changed between preflight and reservation for restart ${preflightPreviousRunReport.restart_id}`);
						}
					} else if (reserveLookup.restart.restart_id !== preflightPreviousRunReport.restart_id) {
						throw new Error(`Restart record changed between preflight and reservation (${reserveLookup.restart.restart_id} !== ${preflightPreviousRunReport.restart_id})`);
					} else if (!retryRequest && reserveLookup.kind === "corrupt_saved") {
						throw new Error(`Restart refused: ${reserveLookup.reason}`);
					} else if (retryRequest) {
						const recheck = resolveRestartReportLookup({
							lookup: reserveLookup,
							definition: def,
							boundVersion: headRow.bound_version,
							canonicalCheckout,
							factoryDbPath: canonicalFactoryDb,
							coordDbPath: canonicalCoordDb,
						});
						const recheckReport = recheck.kind === "ok"
							? recheck.report
							: recheck.kind === "unavailable"
								? recheck.unavailableReport
								: undefined;
						if (!recheckReport || !previousRunReportsEqual(recheckReport, preflightPreviousRunReport)) {
							throw new Error(`Previous run report changed between preflight and reservation for restart ${preflightPreviousRunReport.restart_id}`);
						}
					}
				} else if (reserveLookup.kind !== "none") {
					throw new Error(`Unexpected restart record ${reserveLookup.restart.restart_id} appeared before reservation`);
				}
				const attemptId = `att-${randomUUID()}`;
				const requestId = generateFactoryRequestId(factoryId, attemptId);
				const taskId = candidateTaskId;
				const nowIso = new Date().toISOString();

				const updatedInput = buildInputRow({
					input_id: headRow.input_id,
					factory_id: headRow.factory_id,
					reference: headRow.reference,
					queue_position: headRow.queue_position,
					bound_version: headRow.bound_version,
					disposition: "launching",
					brief: headRow.brief,
					brief_bytes: headRow.brief_bytes,
					brief_digest: headRow.brief_digest,
					accepted_at: headRow.accepted_at,
				});
				db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(
					updatedInput.disposition,
					updatedInput.record_digest,
					updatedInput.input_id,
				);

				const attemptRow = buildAttemptRow({
					attempt_id: attemptId,
					factory_id: factoryId,
					input_id: headRow.input_id,
					bound_version: headRow.bound_version,
					request_id: requestId,
					task_id: taskId,
					canonical_checkout: canonicalCheckout,
					checkout_key: checkoutKey,
					state: "reserved",
					release_authorized: 0,
					release_authorized_at: null,
					release_token_digest: null,
					release_nonce_digest: null,
					error: null,
					created_at: nowIso,
					updated_at: nowIso,
				});
				db.prepare(
					`INSERT INTO factory_attempts (attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(
					attemptRow.attempt_id, attemptRow.factory_id, attemptRow.input_id, attemptRow.bound_version,
					attemptRow.request_id, attemptRow.task_id, attemptRow.canonical_checkout, attemptRow.checkout_key, attemptRow.state,
					attemptRow.release_authorized, attemptRow.release_authorized_at, attemptRow.release_token_digest, attemptRow.release_nonce_digest,
					attemptRow.error, attemptRow.created_at, attemptRow.updated_at, attemptRow.record_digest,
				);

				const fHoldRow = buildFactoryHoldRow({
					factory_id: factoryId,
					attempt_id: attemptId,
					input_id: headRow.input_id,
					request_id: requestId,
					task_id: taskId,
					state: "reserved",
					held_at: nowIso,
					updated_at: nowIso,
				});
				db.prepare(
					`INSERT INTO factory_holds (factory_id, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(factory_id) DO UPDATE SET attempt_id=excluded.attempt_id, input_id=excluded.input_id, request_id=excluded.request_id, task_id=excluded.task_id, state=excluded.state, held_at=excluded.held_at, updated_at=excluded.updated_at, record_digest=excluded.record_digest`,
				).run(
					fHoldRow.factory_id, fHoldRow.attempt_id, fHoldRow.input_id, fHoldRow.request_id,
					fHoldRow.task_id, fHoldRow.state, fHoldRow.held_at, fHoldRow.updated_at, fHoldRow.record_digest,
				);

				const cHoldRow = buildCheckoutHoldRow({
					canonical_checkout: canonicalCheckout,
					checkout_key: checkoutKey,
					factory_id: factoryId,
					factory_name: factoryRow.name,
					factory_db_path: canonicalFactoryDb,
					attempt_id: attemptId,
					input_id: headRow.input_id,
					request_id: requestId,
					task_id: taskId,
					state: "reserved",
					held_at: nowIso,
					updated_at: nowIso,
				});
				db.prepare(
					`INSERT INTO coord.checkout_holds (canonical_checkout, checkout_key, factory_id, factory_name, factory_db_path, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(canonical_checkout) DO UPDATE SET checkout_key=excluded.checkout_key, factory_id=excluded.factory_id, factory_name=excluded.factory_name, factory_db_path=excluded.factory_db_path, attempt_id=excluded.attempt_id, input_id=excluded.input_id, request_id=excluded.request_id, task_id=excluded.task_id, state=excluded.state, held_at=excluded.held_at, updated_at=excluded.updated_at, record_digest=excluded.record_digest`,
				).run(
					cHoldRow.canonical_checkout, cHoldRow.checkout_key, cHoldRow.factory_id, cHoldRow.factory_name, cHoldRow.factory_db_path,
					cHoldRow.attempt_id, cHoldRow.input_id, cHoldRow.request_id, cHoldRow.task_id,
					cHoldRow.state, cHoldRow.held_at, cHoldRow.updated_at, cHoldRow.record_digest,
				);

				const mRunRow = buildManagedRunRow({
					task_id: taskId,
					request_id_digest: digest(requestId),
					factory_id: factoryId,
					factory_name: factoryRow.name,
					factory_db_path: canonicalFactoryDb,
					input_id: headRow.input_id,
					attempt_id: attemptId,
					canonical_checkout: canonicalCheckout,
					checkout_key: checkoutKey,
					created_at: nowIso,
				});
				db.prepare(
					`INSERT INTO coord.managed_runs (task_id, request_id_digest, factory_id, factory_name, factory_db_path, input_id, attempt_id, canonical_checkout, checkout_key, created_at, record_digest)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(
					mRunRow.task_id, mRunRow.request_id_digest, mRunRow.factory_id, mRunRow.factory_name,
					mRunRow.factory_db_path, mRunRow.input_id, mRunRow.attempt_id, mRunRow.canonical_checkout, mRunRow.checkout_key,
					mRunRow.created_at, mRunRow.record_digest,
				);

				if (replaceablePendingRestart) {
					const discarded = buildRestartRow({
						...replaceablePendingRestart,
						state: "discarded",
						launched_attempt_id: null,
						updated_at: nowIso,
					});
					const replaced = db.prepare(
						`UPDATE factory_restarts SET state = ?, updated_at = ?, record_digest = ?
						WHERE restart_id = ? AND state = 'pending' AND launched_attempt_id IS NULL`,
					).run(discarded.state, discarded.updated_at, discarded.record_digest, replaceablePendingRestart.restart_id);
					if (Number(replaced.changes) !== 1) {
						throw new Error(`Pending restart ${replaceablePendingRestart.restart_id} was already claimed before manual retry commit`);
					}
				}
				if (pendingRestartRow) {
					const launchedRestart = buildRestartRow({
						...pendingRestartRow,
						state: "launched",
						launched_attempt_id: attemptId,
						updated_at: nowIso,
					});
					const restartUpdate = db.prepare(
						`UPDATE factory_restarts SET state = ?, launched_attempt_id = ?, updated_at = ?, record_digest = ?
						WHERE restart_id = ? AND state = 'pending' AND launched_attempt_id IS NULL`,
					).run(
						launchedRestart.state,
						launchedRestart.launched_attempt_id,
						launchedRestart.updated_at,
						launchedRestart.record_digest,
						pendingRestartRow.restart_id,
					);
					if (Number(restartUpdate.changes) !== 1) {
						throw new Error(`Pending restart ${pendingRestartRow.restart_id} was already claimed before reservation commit`);
					}
					const fromTaskId = reserveInputAttempts.find(a => a.attempt_id === pendingRestartRow.from_attempt_id)?.task_id
						?? (reserveLookup.kind !== "none" ? reserveLookup.fromTaskId : undefined);
					committedRestart = {
						restart_id: pendingRestartRow.restart_id,
						restart_seq: pendingRestartRow.restart_seq,
						max_restarts: pendingRestartRow.max_restarts,
						remaining_restarts: Math.max(0, pendingRestartRow.max_restarts - pendingRestartRow.restart_seq),
						trigger: pendingRestartRow.trigger,
						reason: pendingRestartRow.reason,
						from_attempt_id: pendingRestartRow.from_attempt_id,
						...(fromTaskId ? { from_task_id: fromTaskId } : {}),
					};
				}

				const commitAuth = requireAuthority(request.authority);
				if (!authorityMatches(manager, commitAuth)) {
					throw new Error(`Management authority mismatch at reservation commit for factory "${factoryRow.name}" (${factoryRow.factory_id})`);
				}
				request.assertAuthorityAndTrust?.(canonicalCheckout);
				const commitCheckoutIdentity = resolveCheckoutIdentity(def.project_cwd);
				if (commitCheckoutIdentity.canonical_checkout !== canonicalCheckout || commitCheckoutIdentity.checkout_key !== checkoutKey) {
					throw new Error(`Checkout physical identity changed before reservation commit for "${factoryRow.name}" (${factoryRow.factory_id})`);
				}
				const factory_managed: FactoryManagedInfo = {
					version: 1,
					factory_id: factoryId,
					factory_name: factoryRow.name,
					input_id: headRow.input_id,
					attempt_id: attemptId,
					request_id: requestId,
					bound_version: headRow.bound_version,
					canonical_checkout: canonicalCheckout,
					checkout_key: checkoutKey,
					state_db_path: canonicalFactoryDb,
					coord_db_path: canonicalCoordDb,
				};
				if (!bootstrap.store) throw new Error("Authoritative Bootstrap index is unavailable at reservation");
				reserveFactoryRunIndex(db, taskId, factory_managed, bootstrap.store.indexRoot);
				atLaunchCommit?.("reserve_before_commit");
				try {
					db.exec("COMMIT");
					inTx = false;
					if (coordInit.newlyInitialized) {
						writeAnchorFile(coordPath, { ...coordInit.anchor, state: "committed" });
					}
					atLaunchCommit?.("reserve_after_commit");
				} catch (error) {
					throw new Error(`Launch reservation outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}); inspect with /factory inspect ${factoryRow.factory_id}: ${error}`);
				}

				committedAttemptId = attemptId;
				committedRequestId = requestId;
				committedTaskId = taskId;
				committedFactoryDbPath = canonicalFactoryDb;
				committedCoordDbPath = canonicalCoordDb;
				committedCheckout = canonicalCheckout;
				committedCheckoutKey = checkoutKey;
				committedBoundVersion = headRow.bound_version;
				committedRestartFromAttemptId = pendingNonReleaseFromAttemptId;
				return { request_id: requestId, task_id: taskId, factory_managed };
			} finally {
				if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
				db.close();
			}
		},
		beforeRelease: (manifest, markReleaseCommitted) => {
			// Synchronous authority + trust + hold + run identity fence with zero async gap before committing release_authorized = 1.
			const liveAuth = requireAuthority(request.authority);
			request.assertAuthorityAndTrust?.(committedCheckout);
			if (!committedAttemptId || !committedRequestId || !committedTaskId || !committedCheckout || !committedCheckoutKey || !committedFactoryDbPath || !committedCoordDbPath || !committedBoundVersion) {
				throw new Error("Missing committed launch reservation at release gate");
			}
			if (manifest.task_id !== committedTaskId) {
				throw new Error(`Task ID mismatch at release gate (${manifest.task_id} !== ${committedTaskId})`);
			}
			const liveCheckoutIdentity = resolveCheckoutIdentity(committedCheckout);
			if (manifest.project_cwd !== committedCheckout || liveCheckoutIdentity.canonical_checkout !== committedCheckout) {
				throw new Error("Canonical checkout mismatch at release gate");
			}
			if (liveCheckoutIdentity.checkout_key !== committedCheckoutKey) {
				throw new Error(`Checkout physical identity mismatch at release gate (${liveCheckoutIdentity.checkout_key} !== ${committedCheckoutKey})`);
			}
			if (realpathSync(path) !== committedFactoryDbPath || realpathSync(coordPath) !== committedCoordDbPath) {
				throw new Error("Factory database path mismatch at release gate");
			}
			if (typeof manifest.token !== "string" || !manifest.token.trim() || manifest.token.includes("\0")) {
				throw new Error("Missing or invalid launch token at release gate");
			}
			if (!manifest.factory_managed) {
				throw new Error("Manifest is missing factory_managed metadata at release gate");
			}
			const manifestMeta = parseNormalizedFactoryManagedInfo(manifest.factory_managed, "manifest.factory_managed");
			const expectedManaged: FactoryManagedInfo = {
				version: 1,
				factory_id: factoryId,
				factory_name: manifestMeta.factory_name,
				input_id: headInput.input_id,
				attempt_id: committedAttemptId,
				request_id: committedRequestId,
				bound_version: committedBoundVersion,
				canonical_checkout: committedCheckout,
				checkout_key: committedCheckoutKey,
				state_db_path: committedFactoryDbPath,
				coord_db_path: committedCoordDbPath,
			};
			const manifestMismatch = metadataMismatch(expectedManaged, manifestMeta, "manifest");
			if (manifestMismatch) {
				throw new Error(manifestMismatch);
			}
			const verifyLocalRunEvidenceFence = (expectedFactoryName?: string): FactoryManagedInfo => {
				assertNoSymlinkComponents(manifest.session_dir);
				if (manifest.session_dir !== join(committedCheckout!, ".pi", "agent-sessions", committedTaskId!)) {
					throw new Error("Session directory mismatch at release gate");
				}
				const sidecarPath = factoryRunPath(manifest.session_dir);
				const diskManifestPath = join(manifest.session_dir, "manifest.json");
				const releasePath = join(manifest.session_dir, "release.json");
				if (pathEntryExists(releasePath)) {
					throw new Error(`Unexpected release.json entry already exists before release authorization for run ${committedTaskId}`);
				}
				const diskManifest = readAndValidateManagedManifest({
					manifestPath: diskManifestPath,
					taskId: committedTaskId!,
					expectedToken: manifest.token,
					expectedSessionDir: manifest.session_dir,
					expectedMeta: expectedManaged,
					sourceLabel: "run manifest.json",
				});
				const diskMeta = parseNormalizedFactoryManagedInfo(diskManifest.factory_managed, "run manifest.json");
				if (!pathEntryExists(sidecarPath)) {
					throw new ManagedManifestContradictionError("Missing required factory run metadata files at release gate");
				}
				const sidecarRaw = readRegularJsonNoSymlink<Record<string, unknown>>(sidecarPath, "factory-run.json");
				const sidecarMeta = parseNormalizedFactoryManagedInfo(sidecarRaw, "factory-run.json");
				if (sidecarRaw.task_id !== undefined && sidecarRaw.task_id !== committedTaskId) {
					throw new Error("factory-run.json task_id mismatch at release gate");
				}
				const sidecarMismatch = metadataMismatch(expectedManaged, sidecarMeta, "factory-run.json");
				if (sidecarMismatch) {
					throw new Error(sidecarMismatch);
				}
				if (expectedFactoryName !== undefined && (sidecarMeta.factory_name !== expectedFactoryName || diskMeta.factory_name !== expectedFactoryName)) {
					throw new Error("Factory name mismatch in run metadata at release gate");
				}
				return sidecarMeta;
			};
			const initialSidecarMeta = verifyLocalRunEvidenceFence();
			const db = openWritableWithCoord(path, coordPath);
			let inTx = false;
			try {
				db.exec("BEGIN IMMEDIATE");
				inTx = true;
				const releaseSchema = assertLaunchStorageSchema(db, "release gate");
				verifyCoordSchemaForRelease(db, coordPath);
				const factoryRow = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
				if (!factoryRow) throw new Error(`Factory not found at release gate: ${factoryId}`);
				verifyStoredFactory(factoryRow);
				assertFactoryNotDeleted(db, factoryRow, releaseSchema);
				verifyBoundVersionAtGate(db, releaseSchema, factoryRow, committedBoundVersion, committedCheckout, "release gate");
				if (manifestMeta.factory_name !== factoryRow.name || initialSidecarMeta.factory_name !== factoryRow.name) {
					throw new Error("Factory name mismatch in run metadata at release gate");
				}
				const { manager } = verifyEstablishedState(factoryRow, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
				if (!manager || !authorityMatches(manager, liveAuth)) {
					throw new Error(`Management authority mismatch at release gate for factory "${factoryRow.name}" (${factoryRow.factory_id})`);
				}
				const attemptRow = db.prepare(
					`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
						release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
					FROM factory_attempts WHERE attempt_id = ?`,
				).get(committedAttemptId) as StoredAttempt | undefined;
				if (!attemptRow) throw new Error(`Attempt ${committedAttemptId} missing at release gate`);
				verifyAttemptRow(attemptRow);
				if (
					attemptRow.factory_id !== factoryId
					|| attemptRow.input_id !== headInput.input_id
					|| attemptRow.bound_version !== committedBoundVersion
					|| attemptRow.request_id !== committedRequestId
					|| attemptRow.task_id !== committedTaskId
					|| attemptRow.canonical_checkout !== committedCheckout
					|| attemptRow.checkout_key !== committedCheckoutKey
					|| attemptRow.state !== "reserved"
					|| attemptRow.release_authorized !== 0
					|| attemptRow.release_token_digest !== null
					|| attemptRow.release_nonce_digest !== null
				) {
					throw new Error(`Attempt ${committedAttemptId} state or identity is not eligible for release (${attemptRow.state})`);
				}
				const fHold = selectFactoryHold(db, factoryId);
				const cHold = selectCheckoutHold(db, committedCheckout);
				const mRun = selectManagedRunByTaskId(db, committedTaskId);
				const checkoutRuns = selectManagedRunsForCheckout(db, committedCheckout);
				if (
					!fHold
					|| fHold.attempt_id !== committedAttemptId
					|| fHold.input_id !== headInput.input_id
					|| fHold.request_id !== committedRequestId
					|| fHold.task_id !== committedTaskId
					|| fHold.state !== "reserved"
					|| !cHold
					|| cHold.canonical_checkout !== committedCheckout
					|| cHold.checkout_key !== committedCheckoutKey
					|| cHold.factory_id !== factoryId
					|| cHold.factory_name !== factoryRow.name
					|| cHold.factory_db_path !== committedFactoryDbPath
					|| cHold.attempt_id !== committedAttemptId
					|| cHold.input_id !== headInput.input_id
					|| cHold.request_id !== committedRequestId
					|| cHold.task_id !== committedTaskId
					|| cHold.state !== "reserved"
				) {
					throw new Error(`Hold mismatch at release gate for attempt ${committedAttemptId}`);
				}
				const checkNonReleaseHistory = retryRequest ? retryRequest.previous_attempt_id : committedRestartFromAttemptId;
				const historicalRows = checkNonReleaseHistory !== undefined ? db.prepare(`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts WHERE input_id = ? AND attempt_id <> ? ORDER BY created_at, rowid`).all(headInput.input_id, committedAttemptId).map(decodeStoredAttemptRow) : [];
				const isReleaseGateSupersededRun = (run: StoredManagedRun): boolean =>
					run.factory_id === factoryId && run.factory_db_path === committedFactoryDbPath
						? verifyTerminallySupersededRunRowInDb(db, run, factoryRow.name, committedFactoryDbPath!, committedCoordDbPath!, bootstrap)
						: verifyCrossRootTerminallySupersededRun(run, committedCoordDbPath!, bootstrap);
				let historicalRunsValid = checkNonReleaseHistory === undefined
					? checkoutRuns.some(run => run.task_id === committedTaskId)
						&& checkoutRuns.every(run => run.task_id === committedTaskId || isReleaseGateSupersededRun(run))
					: false;
				if (checkNonReleaseHistory !== undefined && historicalRows.length >= 1 && checkoutRuns.length >= 1) {
					try {
						const retryRestartLinks = new Map<string, string>();
						if (releaseSchema >= 15) {
							for (const row of selectRestartRows(db, factoryId, releaseSchema)) {
								if (row.input_id === headInput.input_id && row.state === "launched" && row.launched_attempt_id) {
									retryRestartLinks.set(row.from_attempt_id, row.launched_attempt_id);
								}
							}
						}
						let lastSettledIdx = -1;
						for (let idx = 0; idx < historicalRows.length; idx++) {
							if (historicalRows[idx]!.state === "settled") lastSettledIdx = idx;
						}
						const nonReleaseHistoricalRows: StoredAttempt[] = [];
						for (let idx = 0; idx < historicalRows.length; idx++) {
							const valid = validateAttemptRow(historicalRows[idx]!);
							if (valid.factory_id !== factoryId || valid.bound_version !== committedBoundVersion || valid.canonical_checkout !== committedCheckout || valid.checkout_key !== committedCheckoutKey) {
								throw new Error("Historical attempt identity does not match retry target");
							}
							const nextAttemptId = idx + 1 < historicalRows.length ? historicalRows[idx + 1]!.attempt_id : committedAttemptId;
							const isSettledRestartSource = valid.state === "settled" && retryRestartLinks.get(valid.attempt_id) === nextAttemptId;
							if (isSettledRestartSource) {
								if (
									valid.release_authorized !== 1
									|| valid.release_authorized_at === null
									|| !valid.release_token_digest
									|| !/^[a-f0-9]{64}$/.test(valid.release_token_digest)
									|| !valid.release_nonce_digest
									|| !/^[a-f0-9]{64}$/.test(valid.release_nonce_digest)
									|| !decodeSettlement(valid.error)
								) {
									throw new Error("Historical settled restart source has invalid settlement or release metadata");
								}
								if (checkoutRuns.some(run => run.attempt_id === valid.attempt_id || run.task_id === valid.task_id)) {
									throw new Error("Historical settled restart source still has a managed-run association");
								}
								continue;
							}
							verifyHistoricalNonReleaseRun(valid, factoryId, factoryRow.name, committedFactoryDbPath!, committedCoordDbPath!, bootstrap);
							const matchingRuns = checkoutRuns.filter(run => run.attempt_id === valid.attempt_id || run.task_id === valid.task_id);
							if (matchingRuns.length > 1) {
								throw new Error("Historical attempt has multiple managed-run associations");
							}
							const historicalRun = matchingRuns[0];
							const isSupersededBeforeSettled = idx < lastSettledIdx;
							if (historicalRun) {
								if (
									historicalRun.task_id !== valid.task_id
									|| historicalRun.attempt_id !== valid.attempt_id
									|| historicalRun.input_id !== valid.input_id
									|| historicalRun.request_id_digest !== digest(valid.request_id)
									|| historicalRun.factory_id !== factoryId
									|| historicalRun.factory_name !== factoryRow.name
									|| historicalRun.factory_db_path !== committedFactoryDbPath
									|| historicalRun.canonical_checkout !== committedCheckout
									|| historicalRun.checkout_key !== committedCheckoutKey
								) {
									throw new Error("Historical attempt has a mismatched managed-run association");
								}
							} else if (!isSupersededBeforeSettled) {
								throw new Error("Historical attempt has no exact managed-run association");
							}
							nonReleaseHistoricalRows.push(valid);
						}
						const previousIdx = historicalRows.findIndex(row => row.attempt_id === checkNonReleaseHistory);
						historicalRunsValid = previousIdx > lastSettledIdx
							&& checkoutRuns.every(run =>
								run.task_id === committedTaskId
								|| nonReleaseHistoricalRows.some(row => row.task_id === run.task_id)
								|| isReleaseGateSupersededRun(run),
							);
					} catch { historicalRunsValid = false; }
				}
				if (
					!mRun
					|| !historicalRunsValid
					|| mRun.task_id !== committedTaskId
					|| mRun.request_id_digest !== digest(committedRequestId)
					|| mRun.factory_id !== factoryId
					|| mRun.factory_name !== factoryRow.name
					|| mRun.factory_db_path !== committedFactoryDbPath
					|| mRun.input_id !== headInput.input_id
					|| mRun.attempt_id !== committedAttemptId
					|| mRun.canonical_checkout !== committedCheckout
					|| mRun.checkout_key !== committedCheckoutKey
				) {
					throw new Error(`Managed run association missing or mismatched at release gate for run ${committedTaskId}`);
				}
				const inputRow = db.prepare(
					"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?",
				).get(headInput.input_id) as StoredInput | undefined;
				if (!inputRow) throw new Error(`Input ${headInput.input_id} missing at release gate`);
				verifyInputRow(inputRow);
				if (inputRow.factory_id !== factoryId || inputRow.bound_version !== committedBoundVersion || inputRow.disposition !== "launching") {
					throw new Error(`Input ${headInput.input_id} state is not eligible for release (${inputRow.disposition})`);
				}

				const nowIso = new Date().toISOString();
				const tokenDigest = digest(manifest.token);
				const releaseNonce = randomUUID();
				const releaseNonceDigest = digest(releaseNonce);
				const nextAttempt = buildAttemptRow({
					attempt_id: attemptRow.attempt_id,
					factory_id: attemptRow.factory_id,
					input_id: attemptRow.input_id,
					bound_version: attemptRow.bound_version,
					request_id: attemptRow.request_id,
					task_id: attemptRow.task_id,
					canonical_checkout: attemptRow.canonical_checkout,
					checkout_key: attemptRow.checkout_key,
					state: "released",
					release_authorized: 1,
					release_authorized_at: nowIso,
					release_token_digest: tokenDigest,
					release_nonce_digest: releaseNonceDigest,
					error: null,
					created_at: attemptRow.created_at,
					updated_at: nowIso,
				});
				db.prepare(
					"UPDATE factory_attempts SET state = ?, release_authorized = ?, release_authorized_at = ?, release_token_digest = ?, release_nonce_digest = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ?",
				).run(
					nextAttempt.state,
					nextAttempt.release_authorized,
					nextAttempt.release_authorized_at,
					nextAttempt.release_token_digest,
					nextAttempt.release_nonce_digest,
					nextAttempt.updated_at,
					nextAttempt.record_digest,
					nextAttempt.attempt_id,
				);

				const nextInput = buildInputRow({
					input_id: inputRow.input_id,
					factory_id: inputRow.factory_id,
					reference: inputRow.reference,
					queue_position: inputRow.queue_position,
					bound_version: inputRow.bound_version,
					disposition: "running",
					brief: inputRow.brief,
					brief_bytes: inputRow.brief_bytes,
					brief_digest: inputRow.brief_digest,
					accepted_at: inputRow.accepted_at,
				});
				db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(
					nextInput.disposition,
					nextInput.record_digest,
					nextInput.input_id,
				);

				const nextFHold = buildFactoryHoldRow({
					factory_id: fHold.factory_id,
					attempt_id: fHold.attempt_id,
					input_id: fHold.input_id,
					request_id: fHold.request_id,
					task_id: fHold.task_id,
					state: "released",
					held_at: fHold.held_at,
					updated_at: nowIso,
				});
				db.prepare("UPDATE factory_holds SET state = ?, updated_at = ?, record_digest = ? WHERE factory_id = ?").run(
					nextFHold.state, nextFHold.updated_at, nextFHold.record_digest, nextFHold.factory_id,
				);

				const nextCHold = buildCheckoutHoldRow({
					canonical_checkout: cHold.canonical_checkout,
					checkout_key: cHold.checkout_key,
					factory_id: cHold.factory_id,
					factory_name: cHold.factory_name,
					factory_db_path: cHold.factory_db_path,
					attempt_id: cHold.attempt_id,
					input_id: cHold.input_id,
					request_id: cHold.request_id,
					task_id: cHold.task_id,
					state: "released",
					held_at: cHold.held_at,
					updated_at: nowIso,
				});
				db.prepare("UPDATE coord.checkout_holds SET state = ?, updated_at = ?, record_digest = ? WHERE canonical_checkout = ?").run(
					nextCHold.state, nextCHold.updated_at, nextCHold.record_digest, nextCHold.canonical_checkout,
				);

				const commitAuth = requireAuthority(request.authority);
				if (!authorityMatches(manager, commitAuth)) {
					throw new Error(`Management authority mismatch at release commit for factory "${factoryRow.name}" (${factoryRow.factory_id})`);
				}
				request.assertAuthorityAndTrust?.(committedCheckout);
				const commitCheckoutIdentity = resolveCheckoutIdentity(committedCheckout);
				if (commitCheckoutIdentity.canonical_checkout !== committedCheckout || commitCheckoutIdentity.checkout_key !== committedCheckoutKey) {
					throw new Error(`Checkout physical identity changed before release commit (${commitCheckoutIdentity.checkout_key} !== ${committedCheckoutKey})`);
				}
				atLaunchCommit?.("release_before_commit");
				verifyLocalRunEvidenceFence(factoryRow.name);
				try {
					db.exec("COMMIT");
					inTx = false;
					markReleaseCommitted?.();
					atLaunchCommit?.("release_after_commit");
				} catch (error) {
					markReleaseCommitted?.();
					throw new Error(`Release authorization outcome uncertain for attempt ${committedAttemptId}: ${error}`);
				}

				const postCommitCheckoutIdentity = resolveCheckoutIdentity(committedCheckout);
				if (postCommitCheckoutIdentity.canonical_checkout !== committedCheckout || postCommitCheckoutIdentity.checkout_key !== committedCheckoutKey) {
					throw new Error(`Checkout physical identity changed after release commit (${postCommitCheckoutIdentity.checkout_key} !== ${committedCheckoutKey}); release marker was not published`);
				}
				verifyLocalRunEvidenceFence(factoryRow.name);

				return {
					factory_id: factoryId,
					input_id: headInput.input_id,
					attempt_id: committedAttemptId,
					request_id: committedRequestId,
					bound_version: committedBoundVersion,
					release_authorized_at: nowIso,
					release_nonce: releaseNonce,
				};
			} finally {
				if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
				db.close();
			}
		},
		onBeforeReleaseError: (taskId, errorText) => {
			if (!committedAttemptId) return;
			try {
				const db = openWritableWithCoord(path, coordPath, false);
				let inTx = false;
				try {
					db.exec("BEGIN IMMEDIATE");
					inTx = true;
					assertLaunchStorageSchema(db, "launch failure recording");
					verifyCoordSchemaForRelease(db, coordPath);
					const liveAuthority = requireAuthority(request.authority);
					const failureFactory = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE factory_id = ?").get(factoryId) as StoredFactory | undefined;
					if (!failureFactory) throw new Error("Factory disappeared while recording launch failure");
					const { manager: failureManager } = verifyEstablishedState(failureFactory, selectState(db, factoryId), selectManager(db, factoryId), hasAcceptedInputs(db, factoryId));
					if (!failureManager || !authorityMatches(failureManager, liveAuthority)) throw new Error("Stale manager cannot record launch failure after takeover");
					const attemptRow = db.prepare(
						`SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state,
							release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest
						FROM factory_attempts WHERE attempt_id = ?`,
					).get(committedAttemptId) as StoredAttempt | undefined;
					if (attemptRow) {
						verifyAttemptRow(attemptRow);
						if (attemptRow.release_authorized === 0 && attemptRow.task_id === taskId && (attemptRow.state === "reserved" || attemptRow.state === "failed_before_release")) {
							const nowIso = new Date().toISOString();
							const fHold = selectFactoryHold(db, factoryId);
							const cHold = committedCheckout ? selectCheckoutHold(db, committedCheckout) : undefined;
							const mRun = selectManagedRunByTaskId(db, taskId);
							const inputRaw = db.prepare("SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?").get(attemptRow.input_id) as StoredInput | undefined;
							const canonicalDb = realpathSync(path);
							const canonicalCoord = realpathSync(coordPath);
							let nextAttemptState: "failed_before_release" | "proven_not_released" = "failed_before_release";
							let nextAttemptError = errorText;
							if (inputRaw && fHold && cHold && mRun) {
								try {
									const verifiedInput = verifyInputRow(inputRaw);
									if (hasConsistentUnreleasedHoldBinding({
										attempt: attemptRow,
										input: verifiedInput,
										fHold,
										cHold,
										mRun,
										factoryId,
										factoryName: failureFactory.name,
										canonicalDb,
										expectedHoldState: attemptRow.state as "reserved" | "failed_before_release",
									})) {
										const proof = checkSelfSessionPreReleaseNonRelease(attemptRow, factoryId, failureFactory.name, canonicalDb, canonicalCoord, bootstrap);
										if (proof.ok) {
											nextAttemptState = "proven_not_released";
											nextAttemptError = "release permission was never committed";
										}
									}
								} catch { /* fall back to failed_before_release */ }
							}
							const failedAttempt = buildAttemptRow({
								...attemptRow,
								state: nextAttemptState,
								error: nextAttemptError,
								updated_at: nowIso,
							});
							db.prepare("UPDATE factory_attempts SET state = ?, error = ?, updated_at = ?, record_digest = ? WHERE attempt_id = ?").run(
								failedAttempt.state, failedAttempt.error, failedAttempt.updated_at, failedAttempt.record_digest, failedAttempt.attempt_id,
							);
							if (fHold && fHold.attempt_id === committedAttemptId) {
								const nextFHold = buildFactoryHoldRow({ ...fHold, state: "failed_before_release", updated_at: nowIso });
								db.prepare("UPDATE factory_holds SET state = ?, updated_at = ?, record_digest = ? WHERE factory_id = ?").run(
									nextFHold.state, nextFHold.updated_at, nextFHold.record_digest, nextFHold.factory_id,
								);
							}
							if (cHold && cHold.attempt_id === committedAttemptId) {
								const nextCHold = buildCheckoutHoldRow({ ...cHold, state: "failed_before_release", updated_at: nowIso });
								db.prepare("UPDATE coord.checkout_holds SET state = ?, updated_at = ?, record_digest = ? WHERE canonical_checkout = ?").run(
									nextCHold.state, nextCHold.updated_at, nextCHold.record_digest, nextCHold.canonical_checkout,
								);
							}
							if (nextAttemptState === "proven_not_released") {
								db.exec("SAVEPOINT plan_non_release_restart");
								try {
									const planned = planNonReleaseRestart(db, {
										factoryRow: failureFactory,
										attempt: failedAttempt,
										canonicalDb,
										canonicalCoord,
										rawReason: errorText || "launch failed before release",
										nowIso,
									});
									if (planned.kind === "pending") {
										insertPendingNonReleaseRestart(db, planned);
									}
									db.exec("RELEASE SAVEPOINT plan_non_release_restart");
								} catch {
									try { db.exec("ROLLBACK TO SAVEPOINT plan_non_release_restart"); } catch { /* ignore */ }
									try { db.exec("RELEASE SAVEPOINT plan_non_release_restart"); } catch { /* ignore */ }
								}
							}
						}
					}
					db.exec("COMMIT");
					inTx = false;
				} finally {
					if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
					db.close();
				}
			} catch {
				// Conservative holds remain even if recording failure text could not commit.
			}
		},
	});
	if (manifest.status === "error") {
		throw new Error(manifest.error ?? "Factory launch failed before release");
	}
	return {
		factory_id: factoryId,
		input_id: headInput.input_id,
		reference: headInput.reference,
		bound_version: committedBoundVersion!,
		attempt_id: committedAttemptId!,
		request_id: committedRequestId!,
		task_id: committedTaskId!,
		release_authorized: true,
		manifest,
		...(committedRestart ? { restart: committedRestart } : {}),
	};
}
