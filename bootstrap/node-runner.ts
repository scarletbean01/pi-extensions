/** Generic Node runner CLI host for non-Pi node kinds. Loads a pure adapter by node kind. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { attachExecutionScope, delegateExecutionMarker, executionState, stopExecution } from "./node-runner-scope.ts";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	appendCancellationDiagnostic, claimOutcome, DEFAULT_CANCEL_GRACE_MS, DEFAULT_DEPENDENCY_WAIT_MS, HEARTBEAT_STALE_MS,
	readCancelRecordSafe, readOutcomeClaimSafe, readRunCancelRecordSafe,
	type CancelIdentity, type ProgressSnapshot,
} from "./cancellation.ts";
import {
	readUpstreamIndex, resultHash, taskInputPath, upstreamIndexPath, upsertUpstreamIndex, validateUpstreamAdmission,
	type UpstreamIndex,
} from "./contracts.ts";
import { verifyManagedBoundReviewPlan } from "./factory-requests.ts";
import { acquireCheckoutObservation, checkoutObservationModeFor, holdCheckoutObservationForSurvivingProcessGroup, holdCheckoutObservationForUnusableProcessGroup, nodeCooperationGroup, riskLaneCheckoutPrerequisites, type CheckoutObservationLease } from "./checkout-observation.ts";
import { requireReviewedBuilderAttempt, reviewMemberAttempt } from "./review-pairing.ts";
import { assessAttemptRiskLane, evaluateDecisionApprovalRiskLane, captureLaneSnapshot, laneBeforePath, prepareLaneSnapshot, recordLaneObservationError, writePreparedLaneSnapshot } from "./lanes.ts";
import { blockingWriteScopeFailure, captureWriteScopeBefore, persistPreparedWriteScope, prepareWriteScopeCompletion, recordWriteScopeOnAttemptEnd, settleWriteScopeOnAbnormalEnd, writeScopeModeOf, type PreparedWriteScopeCompletion } from "./write-scope.ts";
import {
	claimHandoff, claimJoinHandoff, evaluateHandoff, evaluateJoinHandoff, findPendingReleaseOffer, handoffClaimPath, handoffNotification,
	handoffOfferPath, handoffSourceScope, hasAnyHandoffClaim, latestReviewAttempt, offerHandoff, parseHandoffOffer,
	parseJoinHandoffClaim, recordHandoffRejection, reviewDeliveryClaimed, tryRecordHandoffTransportOutcome,
	sendViaUnixComs, type HandoffOffer,
} from "./handoff.ts";
import { resolveComsDeliveryWithFallback } from "./pane-wake.ts";
import {
	activeKey, admission, admissionForEdge, deliverySettled, evaluateDependentWait, evaluateJoinAdmission, evaluateSinglePredecessorStatus, executionOf,
	findStalledOwnershipHolders, graphAncestors, graphPredecessors, handoffOwnershipWait,
	isCorruptDbError, isManagedWorker, isOfferResultFailure, isTransientDbError, ladderAncestorInstances,
	latestUpstreamProgress, ownExpectation, ownershipExpectation, ownLoop, predecessorExpectation, predecessorKey,
	predecessorNode, processState, progressTimestamp, readUpstreamProgress, requireManagedTaskInput,
	resolveReadyHostMetadata, resolveSourceInfo, sourceExpectation, sourceNode, sourceKey, sourceRecord, verifyFactoryReleaseAuthority,
	verifyStandaloneTaskInput, humanWait,
} from "./node-admission.ts";
import { materializeDelegateInputs, type DelegateSource } from "./delegate-inputs.ts";
import { getDelegateHarnessEntry } from "./delegate-adapters.ts";
import { createStubDelegateAdapter, STUB_DELEGATE_FLAG, STUB_DELEGATE_RESUME_FLAG, STUB_DELEGATE_STEERING_FLAG } from "./delegate-stub.ts";
import { openDelegateTranscript } from "./delegate-transcript.ts";
import { assertDelegateCredentialPolicy } from "./delegate-config.ts";
import type { DelegateEvidence } from "./delegate-evidence.ts";
import { commandNodeAdapter } from "./node-runner-command.ts";
import type {
	DelegateResumeContext, NodeRunnerAdapter, NodeRunnerAdapterRegistry, NodeRunnerDriverOptions, NodeRunnerProcessOutcome,
} from "./node-runner-contract.ts";
import { claimPendingSteeringNotes, type SteeringNoteRecord } from "./steering.ts";
import { executionFromResult, type CauseRef, type DispositionState } from "./outcomes.ts";
import {
	evaluateOwnershipDependencies, ownershipPath, ownershipRecord, parseOwnershipRecord, publishFailFast, readFailFast,
	type OwnershipState,
} from "./ownership.ts";
import {
	attemptAuthorized, attemptKey, attemptNumber, deadLoopMembers, finalizeMemberAfterDecision, finalizeReview,
	readFinalization, reserveRevision, reviewLoopFor, reviewRoutes, reviewVerdict, revisionExhaustionReason, revisionSourceForAttempt, settleReviewFailure,
} from "./review-loop.ts";
import { evaluateBuilderRejectionStep, writeBuilderLadderFinalFromReview } from "./ladder-state.ts";
import {
	atomicJson, commandProcessGroupPath, completionRecord, delay, dispositionPath, dispositionRecord, errorMessage,
	failurePolicyOf, inboundEdgesOf, isBootstrapLockTimeout, killProcessGroup, parseCommandProcessGroupRecord, parseCompletion, parseDisposition, parseWorkerConfig,
	parseWorkerReady, pathEntryExists, processGroupAlive, processStartTime, publishExclusive, readJson, readRegularJsonNoSymlink,
	readyPath, resultPath,
	type BootstrapResult, type CommandEvidence, type CommandProcessGroupRecord,
	type EdgeDeliveryState, type WorkerConfig, type WorkerReady,
} from "./session-store.ts";

interface InboundComsMessage {
	sender_session?: string;
	content: string;
	ignoreSender?: boolean;
}

export const DEFAULT_NODE_RUNNER_ADAPTERS: NodeRunnerAdapterRegistry = Object.freeze({
	command: commandNodeAdapter,
});

export function getNodeRunnerAdapter(
	kind: string,
	adapters: NodeRunnerAdapterRegistry = DEFAULT_NODE_RUNNER_ADAPTERS,
): NodeRunnerAdapter {
	const adapter = Object.hasOwn(adapters, kind) ? adapters[kind] : undefined;
	if (!adapter) {
		throw new Error(`node-runner has no adapter registered for node kind: ${kind}`);
	}
	return adapter;
}

export function createNodeRunnerDriver(
	configPath: string,
	options: NodeRunnerDriverOptions = {},
	adapters: NodeRunnerAdapterRegistry = DEFAULT_NODE_RUNNER_ADAPTERS,
) {
	let config = parseWorkerConfig(readJson<unknown>(configPath));
	const env = options.env ?? process.env;
	const runtimeAdapters = adapters !== DEFAULT_NODE_RUNNER_ADAPTERS
		? adapters
		: env[STUB_DELEGATE_FLAG] === "1"
			? { ...adapters, delegate: createStubDelegateAdapter({
				resumable: env[STUB_DELEGATE_RESUME_FLAG] === "1",
				steeringNotes: env[STUB_DELEGATE_STEERING_FLAG] === "1",
			}) }
			: config.kind === "delegate" && getDelegateHarnessEntry(config.delegate?.harness)
				? { ...adapters, delegate: getDelegateHarnessEntry(config.delegate?.harness)!.adapter }
				: adapters;
	if (config.kind === "delegate" && config.delegate) {
		assertDelegateCredentialPolicy(config.delegate, config.node_id);
	}
	const adapter = getNodeRunnerAdapter(config.kind ?? "agent", runtimeAdapters);
	adapter.validateConfig(config);
	const caps = adapter.capabilities;
	const hasLocalCheckout = caps.local_checkout_access !== "none";
	// A headless runner can wait on Coms without keeping the harness or conversation alive.
	const parksBetweenRevisions = caps.loop_revision_mode === "parked_process"
		|| (caps.launch_mode === "headless_process" && (caps.loop_revision_mode === "clean_slate" || caps.loop_revision_mode === "resumable_session"));
	const supportsDecisionVerdicts = caps.decision_verdicts;
	const label = adapter.label;
	const labelLower = label.toLowerCase();

	const sessionId = options.sessionId ?? (options.skipComsServer ? `session-${config.instance_id}` : `session-${config.instance_id}-${randomUUID().slice(0, 8)}`);
	let socketPath = "/tmp/fake-coms";
	let server: Server | undefined;
	let registryPath: string | undefined;

	let authoritativeBrief: { taskId: string; text: string; digest: string } | undefined;
	let released = false;
	let started = false;
	let completed = false;
	let delivered = false;
	let holdForAttention = false;
	let ownershipAdmitted = false;
	let checkoutAdmissionPending = false;
	let startedAt: number | undefined;
	let activityAt: number | undefined;
	let activeChild: ChildProcess | undefined;
	let activeChildPgid: number | undefined;
	let activeExecution: CommandProcessGroupRecord | undefined;
	let activeChildPgStartTime: string | undefined;
	let childCancelPromise: Promise<void> | undefined;
	let activeShutdownPromise: Promise<void> | undefined;
	let checkoutObservationLease: CheckoutObservationLease | undefined;
	let checkoutAdmitted = false;
	let checkoutWaitStartedAt: number | undefined;
	let checkoutWaitDiagnostic: string | undefined;
	const checkoutObservationError = () => checkoutObservationLease
		? checkoutObservationLease.observationError()
		: "Checkout observation lease was lost during the Attempt";
	let checkoutWaitAbort: AbortController | undefined;
	let stopped = false;

	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	let cancelTimer: ReturnType<typeof setInterval> | undefined;
	let ownershipTimer: ReturnType<typeof setInterval> | undefined;
	let predecessorTimer: ReturnType<typeof setInterval> | undefined;
	let handoffRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let handoffRetryAttempts = 0;
	let transientWaitSince: number | undefined;

	const joinWakeSources = new Set<string>();
	const sent: Array<{ name: string; params: { target: string; prompt: string } }> = [];

	let settledResolve!: () => void;
	const settledPromise = new Promise<void>(resolveSettled => { settledResolve = resolveSettled; });
	const settleNow = () => {
		checkoutWaitAbort?.abort();
		stopTimers();
		closeComsServer();
		options.onShutdown?.();
		settledResolve();
	};

	const stopTimers = () => {
		for (const timer of [heartbeatTimer, cancelTimer, ownershipTimer, predecessorTimer]) {
			if (timer) clearInterval(timer);
		}
		if (handoffRetryTimer) {
			clearTimeout(handoffRetryTimer);
			handoffRetryTimer = undefined;
		}
		heartbeatTimer = cancelTimer = ownershipTimer = predecessorTimer = undefined;
		handoffRetryAttempts = 0;
		transientWaitSince = undefined;
	};
	const checkoutLoopFinalized = (cfg: WorkerConfig): boolean => {
		const loop = ownLoop(cfg);
		return !loop || Boolean(readFinalization(cfg.session_dir, cfg.task_id, loop, cfg.instance_id, cfg.topology))
			|| Boolean(readFinalization(cfg.session_dir, cfg.task_id, loop, loop.reviewer, cfg.topology));
	};
	const releaseCheckoutObservation = () => {
		checkoutObservationLease?.release();
		checkoutObservationLease = undefined;
		checkoutAdmitted = false;
	};
	const settleCheckoutObservation = (cfg: WorkerConfig) => {
		if (!hasLocalCheckout) return;
		if (checkoutObservationModeFor(cfg) !== "exclusive") {
			releaseCheckoutObservation();
			return;
		}
		const group = nodeCooperationGroup(cfg);
		if (!group) {
			releaseCheckoutObservation();
			return;
		}
		checkoutObservationLease?.park();
		if (checkoutLoopFinalized(cfg)) {
			checkoutObservationLease?.releaseGroup();
			releaseCheckoutObservation();
			return;
		}
	};

	const closeComsServer = () => {
		if (server) {
			try { server.close(); } catch { /* ignore */ }
			server = undefined;
		}
		if (socketPath.startsWith(tmpdir()) && socketPath.endsWith(".sock")) {
			try { rmSync(socketPath, { force: true }); } catch { /* ignore */ }
		}
		if (registryPath) {
			try { rmSync(registryPath, { force: true }); } catch { /* ignore */ }
			registryPath = undefined;
		}
	};

	const pollIntervalMs = options.pollMs ?? 50;
	const scheduleIdlePoll: NonNullable<NodeRunnerDriverOptions["scheduleIdlePoll"]> =
		options.scheduleIdlePoll ?? ((_kind, tick, intervalMs) => setInterval(tick, intervalMs));
	const killPg = options.killProcessGroup ?? killProcessGroup;
	const pgAlive = options.processGroupAlive ?? processGroupAlive;
	const writePg = options.writeProcessGroup ?? publishExclusive;
	const inboundSources = inboundEdgesOf(config);

	const progressFile = () => join(config.session_dir, `${config.instance_id}.progress.json`);
	const errorFile = (cfg = config) => join(cfg.session_dir, `${activeKey(cfg)}.error.json`);
	const cancelIdentity = (cfg = config): CancelIdentity => ({
		run_id: cfg.task_id,
		node_id: cfg.node_id,
		persona_name: cfg.persona_name,
		...(cfg.attempt_id !== undefined ? { attempt_id: cfg.attempt_id } : {}),
		instance_id: cfg.instance_id,
	});

	const readCancellation = (cfg = config): { cancelled: boolean; reason?: string; error?: string } => {
		const expected = cancelIdentity(cfg);
		const claim = readOutcomeClaimSafe(cfg.session_dir, expected, activeKey(cfg));
		if (claim.error) return { cancelled: false, error: claim.error };
		if (claim.claim?.outcome === "completed") return { cancelled: false };
		const ff = readFailFast(cfg.session_dir, cfg.task_id, cfg.token);
		if (ff.error) return { cancelled: false, error: ff.error };
		const node = readCancelRecordSafe(cfg.session_dir, cfg.review_plan ? { ...expected, attempt_id: undefined } : expected);
		if (node.error) return { cancelled: false, error: node.error };
		const rec = node.record;
		if (rec && (!cfg.review_plan || !rec.identity.attempt_id || rec.identity.attempt_id === expected.attempt_id)) {
			return { cancelled: true, reason: rec.reason };
		}
		const run = readRunCancelRecordSafe(cfg.session_dir, cfg.task_id);
		if (run.error) return { cancelled: false, error: run.error };
		if (run.record) return { cancelled: true, reason: run.record.reason };
		if (claim.claim?.outcome === "cancelled") return { cancelled: true, reason: "Cancelled concurrently with completion" };
		if (ff.record && ff.record.cause.instance_id !== cfg.instance_id) {
			return { cancelled: true, reason: `Cancelled by fail-fast policy after ${ff.record.cause.node_id} failed: ${ff.record.cause.reason}` };
		}
		return { cancelled: false };
	};

	const readOutcomeClaim = (cfg = config) =>
		readOutcomeClaimSafe(cfg.session_dir, { ...cancelIdentity(cfg), attempt_id: cfg.attempt_id }, activeKey(cfg));

	const heartbeat = (cfg = config) => {
		if (stopped) return;
		const now = Date.now();
		const payload: ProgressSnapshot = {
			token: cfg.token,
			instance_id: cfg.instance_id,
			attempt_id: cfg.attempt_id,
			state: completed ? "completed" : started || checkoutAdmitted ? "working" : "waiting",
			...(startedAt !== undefined ? { started_at: startedAt } : {}),
			...(activityAt !== undefined ? { activity_at: activityAt } : {}),
			...(checkoutWaitStartedAt !== undefined ? { checkout_wait_since: checkoutWaitStartedAt } : {}),
			...(checkoutWaitDiagnostic !== undefined ? { checkout_wait_reason: checkoutWaitDiagnostic } : {}),
			updated_at: now,
		};
		try { atomicJson(progressFile(), payload); } catch { /* ignore cleanup race */ }
	};

	const persistOwnership = (state: OwnershipState, cfg = config) => {
		if (!cfg.write_paths?.length && !cfg.read_paths?.length && !cfg.ownership_wait_for?.length && !existsSync(ownershipPath(cfg.session_dir, cfg.instance_id))) return;
		const path = ownershipPath(cfg.session_dir, cfg.instance_id);
		let prevAdmittedAt: string | undefined;
		let prevStartupSeen = false;
		if (existsSync(path)) {
			const existing = parseOwnershipRecord(readJson<unknown>(path), ownershipExpectation(cfg));
			prevAdmittedAt = existing.admitted_at;
			prevStartupSeen = existing.startup_seen === true;
		}
		const nowIso = new Date().toISOString();
		const record = ownershipRecord({
			identity: {
				run_id: cfg.task_id,
				node_id: cfg.node_id,
				persona_name: cfg.persona_name,
				attempt_id: cfg.review_plan ? attemptKey(cfg.review_plan, cfg.instance_id, 1) : (cfg.attempt_id ?? cfg.instance_id),
				instance_id: cfg.instance_id,
			},
			state,
			write_paths: cfg.write_paths ?? [],
			read_paths: cfg.read_paths ?? [],
			waiting_for: cfg.ownership_wait_for ?? [],
			startup_seen: state === "waiting" ? (started || prevStartupSeen) : false,
			admitted_at: state === "admitted" ? (prevAdmittedAt ?? nowIso) : prevAdmittedAt,
			released_at: state === "released" ? nowIso : undefined,
			updated_at: nowIso,
		});
		try { atomicJson(path, record); } catch { /* ignore */ }
	};

	const checkOwnership = () => evaluateOwnershipDependencies({
		sessionDir: config.session_dir,
		taskId: config.task_id,
		token: config.token,
		waitingFor: config.ownership_wait_for ?? [],
		version: config.version,
		topology: config.topology,
		reviewPlan: config.review_plan,
		lanes: config.lanes,
		instanceId: config.instance_id,
		roster: config.roster ?? [],
	});

	const tryAdmitOwnership = (): boolean => {
		if (!config.write_paths?.length && !config.read_paths?.length && !config.ownership_wait_for?.length) return true;
		const evalResult = checkOwnership();
		if (evalResult.admitted) {
			ownershipAdmitted = true;
			persistOwnership("admitted");
			return true;
		}
		ownershipAdmitted = false;
		persistOwnership("waiting");
		return false;
	};

	const settleWriteScopeAbnormal = (cfg: WorkerConfig, reason: string, writerMaySurvive = false) => {
		if (!hasLocalCheckout) return;
		settleWriteScopeOnAbnormalEnd({
			sessionDir: cfg.session_dir,
			key: activeKey(cfg),
			instanceId: cfg.instance_id,
			attemptId: cfg.attempt_id ?? cfg.instance_id,
			mode: writeScopeModeOf(cfg),
			allowedPaths: cfg.write_scope_paths ?? cfg.write_paths ?? [],
			reason,
			...(writerMaySurvive ? { writerMaySurvive: true } : {}),
		});
	};

	const recordFailure = (message: string, cfg = config, writerMaySurvive = false) => {
		holdForAttention = true;
		settleWriteScopeAbnormal(cfg, message, writerMaySurvive);
		try { atomicJson(errorFile(cfg), { error: message }); } catch { /* ignore */ }
		if (failurePolicyOf(cfg) === "fail_fast") {
			try {
				publishFailFast({
					sessionDir: cfg.session_dir,
					taskId: cfg.task_id,
					token: cfg.token,
					cause: { node_id: cfg.node_id, instance_id: cfg.instance_id, state: "needs_attention", reason: message },
				});
			} catch { /* best effort */ }
		}
	};

	const settleReviewDisposition = (cfg: WorkerConfig, dispFile: string, settleOptions?: { suppressCapacityEscalation?: boolean }) => {
		if (!ownLoop(cfg) || !existsSync(dispFile)) return;
		try {
			const disposition = parseDisposition(readJson<unknown>(dispFile), ownExpectation(cfg));
			if (disposition.state === "blocked" || disposition.state === "cancelled") {
				settleReviewFailure(cfg, disposition, undefined, settleOptions);
			}
		} catch (error) {
			recordFailure(`Review settlement failed: ${errorMessage(error)}`, cfg);
		}
	};

	const canReleaseUnstartedNeedsAttention = (cfg: WorkerConfig, settleOptions?: { suppressCapacityEscalation?: boolean; writerMaySurvive?: boolean }): boolean =>
		cfg === config
		&& cfg.version !== 1
		&& !started
		&& inboundEdgesOf(cfg).length > 0
		&& !hasAnyHandoffClaim(cfg.session_dir, cfg, activeKey(cfg))
		&& !existsSync(resultPath(cfg.session_dir, activeKey(cfg)))
		&& !settleOptions?.writerMaySurvive
		&& !settleOptions?.suppressCapacityEscalation;

	const releaseOwnershipForDisposition = (dispFile: string, cfg = config) => {
		if (!ownershipAdmitted && (!cfg.predecessor || !existsSync(ownershipPath(cfg.session_dir, cfg.instance_id)))) return;
		try {
			const existing = parseDisposition(readJson<unknown>(dispFile), ownExpectation(cfg));
			if (existing.state !== "needs_attention" || canReleaseUnstartedNeedsAttention(cfg)) persistOwnership("released", cfg);
		} catch { /* retain ownership if the existing disposition is unusable */ }
	};

	const endWithoutExecuting = (
		state: DispositionState,
		reason: string,
		causes: CauseRef[],
		errMsg?: string,
		commandEvidence?: CommandEvidence,
		cfg = config,
		settleOptions?: { suppressCapacityEscalation?: boolean; writerMaySurvive?: boolean; delegateEvidence?: DelegateEvidence },
	) => {
		const dispFile = dispositionPath(cfg.session_dir, activeKey(cfg));
		if ((state !== "needs_attention" || canReleaseUnstartedNeedsAttention(cfg, settleOptions)) && (ownershipAdmitted || existsSync(ownershipPath(cfg.session_dir, cfg.instance_id)))) {
			try {
				persistOwnership("released", cfg);
			} catch (error) {
				const ownMsg = `Cannot release ownership record: ${errorMessage(error)}`;
				recordFailure(ownMsg, cfg);
				if (!existsSync(resultPath(cfg.session_dir, activeKey(cfg))) && !existsSync(dispFile)) {
					try {
						const record = dispositionRecord(cfg, "needs_attention", ownMsg, [{ node_id: cfg.node_id, state: "needs_attention", reason: ownMsg }], new Date().toISOString(), commandEvidence);
						if (cfg.review_plan) publishExclusive(dispFile, JSON.stringify(record, null, 2) + "\n", Boolean(cfg.factory_managed));
						else atomicJson(dispFile, record);
					} catch { /* ignore */ }
				}
				if (cfg !== config) config = cfg;
				completed = true;
				heartbeat(cfg);
				settleNow();
				return;
			}
		}
		if (!existsSync(resultPath(cfg.session_dir, activeKey(cfg))) && !existsSync(dispFile)) {
			try {
				const record = dispositionRecord(cfg, state, reason, causes, new Date().toISOString(), commandEvidence, settleOptions?.delegateEvidence);
				if (cfg.review_plan) publishExclusive(dispFile, JSON.stringify(record, null, 2) + "\n", Boolean(cfg.factory_managed));
				else atomicJson(dispFile, record);
			} catch { /* ignore */ }
		}
		settleReviewDisposition(cfg, dispFile, settleOptions);
		settleWriteScopeAbnormal(cfg, reason, settleOptions?.writerMaySurvive);
		if (cfg !== config) config = cfg;
		completed = true;
		if (state === "needs_attention") {
			holdForAttention = true;
			try { atomicJson(errorFile(cfg), { error: errMsg ?? reason }); } catch { /* ignore */ }
		}
		if (settleOptions?.writerMaySurvive) {
			try { checkoutObservationLease?.keepForSurvivingWriter(); }
			catch { /* an unreadable registry already fails closed */ }
		} else {
			settleCheckoutObservation(cfg);
		}
		heartbeat(cfg);
		settleNow();
	};

	const failClosedAttention = (message: string, commandEvidence?: CommandEvidence, cfg = config) => {
		if (cfg === config && completed) return;
		endWithoutExecuting(
			"needs_attention",
			message,
			[{ node_id: cfg.node_id, state: "needs_attention", reason: message }],
			message,
			commandEvidence,
			cfg,
			{ writerMaySurvive: true },
		);
	};

	const failClosedCancelError = (message: string, commandEvidence?: CommandEvidence, cfg = config) => {
		if (cfg === config && completed) return;
		recordFailure(message, cfg, true);
		endWithoutExecuting(
			"needs_attention",
			message,
			[{ node_id: cfg.node_id, state: "needs_attention", reason: message }],
			message,
			commandEvidence,
			cfg,
			{ writerMaySurvive: true },
		);
	};

	const attachCheckoutWaitDiagnostic = (cfg = config): string | undefined => {
		if (cfg !== config || !checkoutWaitAbort || !checkoutWaitDiagnostic) return;
		const diagnostic = checkoutWaitDiagnostic;
		try { appendCancellationDiagnostic(cfg.session_dir, cancelIdentity(cfg), diagnostic); } catch { /* disposition may still carry the diagnostic */ }
		const dispFile = dispositionPath(cfg.session_dir, activeKey(cfg));
		if (existsSync(dispFile)) {
			try {
				const existing = parseDisposition(readJson<unknown>(dispFile), ownExpectation(cfg));
				if (existing.state === "cancelled" && !existing.reason.includes(diagnostic)) {
					atomicJson(dispFile, { ...existing, reason: `${existing.reason} (${diagnostic})` }, Boolean(cfg.factory_managed));
				}
			} catch { /* leave unusable or foreign dispositions untouched */ }
		}
		return diagnostic;
	};

	const recordCancelled = (reason: string, commandEvidence?: CommandEvidence, settled = false, cfg = config) => {
		if (!cfg || (cfg === config && completed)) return;
		if (cfg === config && started && !settled && reason.startsWith("Cancelled by fail-fast policy") && !commandEvidence) return;
		if (existsSync(resultPath(cfg.session_dir, activeKey(cfg)))) {
			if (cfg === config) {
				completed = true;
				settleNow();
			}
			return;
		}
		try {
			const claim = claimOutcome(cfg.session_dir, cancelIdentity(cfg), "cancelled", new Date().toISOString(), activeKey(cfg));
			if (!claim.won && claim.claim.outcome !== "cancelled") return;
		} catch (error) {
			recordFailure(`unusable outcome claim: ${errorMessage(error)}`, cfg);
			if (cfg !== config) config = cfg;
			completed = true;
			settleNow();
			return;
		}
		const ff = reason.startsWith("Cancelled by fail-fast policy")
			? readFailFast(cfg.session_dir, cfg.task_id, cfg.token).record : undefined;
		const causes: CauseRef[] = ff ? [{ node_id: ff.cause.node_id, state: ff.cause.state, reason: ff.cause.reason }] : [];
		const checkoutDiagnostic = attachCheckoutWaitDiagnostic(cfg);
		const visibleReason = checkoutDiagnostic ? `${reason} (${checkoutDiagnostic})` : reason;
		endWithoutExecuting("cancelled", visibleReason, causes, undefined, commandEvidence, cfg);
	};

	const sendNotification = async (dest: string, content: string): Promise<{ delivered: boolean; error?: string; msgId?: string }> => {
		const targetReady = readyPath(config.session_dir, dest);
		let targetSession = `session-${dest}`;
		if (existsSync(targetReady)) {
			try {
				const r = parseWorkerReady(readJson<unknown>(targetReady));
				targetSession = r.session_id;
			} catch { /* fallback */ }
		}
		sent.push({ name: "coms_send", params: { target: targetSession, prompt: content } });
		if (options.sendComs) return options.sendComs(targetSession, content);
		if (options.skipComsServer) return { delivered: true, msgId: `cmd-${randomUUID().slice(0, 8)}` };
		return sendViaUnixComs({
			comsDir: config.coms_dir,
			comsProject: config.coms_project,
			senderSessionId: sessionId,
			senderEndpoint: socketPath,
			senderName: config.instance_id,
			senderCwd: config.project_cwd,
			targetSessionOrInstance: dest,
			prompt: content,
			msgIdPrefix: "cmd",
			env: options.env ?? process.env,
		});
	};

	const runSpawnedInvocation = async (): Promise<{ result?: BootstrapResult; cancelledReason?: string; cancelErrorReason?: string; terminationAttentionReason?: string; evidence?: CommandEvidence; delegateEvidence?: DelegateEvidence } | undefined> => {
		const key = activeKey(config);
		const pgFile = commandProcessGroupPath(config.session_dir, key);
		if (pathEntryExists(pgFile)) {
			throw new Error(`${label} process group record already exists for ${key}`);
		}
		const loop = ownLoop(config);
		const inbound = inboundEdgesOf(config);
		const revising = Boolean(loop && attemptNumber(config.attempt_id) > 1);
		const predSources = revising && config.predecessor && !inbound.includes(config.predecessor)
			? [...inbound, config.predecessor]
			: inbound;
		const predecessorsMap: Record<string, string> = {};
		const delegateSources: DelegateSource[] = [];
		for (const src of predSources) {
			const srcNode = sourceNode(config, src);
			const srcLoop = reviewLoopFor(config.review_plan, src);
			const fin = srcLoop && srcLoop !== loop
				? readFinalization(config.session_dir, config.task_id, srcLoop, src)
				: undefined;
			const attempt = fin ? attemptNumber(fin.attempt_id) : src === config.predecessor ? config.predecessor_attempt : undefined;
			// Finding C: resolve winning ladder instance & attempt path for command/delegate inputs.
			const info = resolveSourceInfo(config, src, attempt);
			const keyForSrc = info?.resultKey ?? sourceKey(config, src, attempt);
			const path = resultPath(config.session_dir, keyForSrc);
			predecessorsMap[srcNode] = path;
			if (config.kind === "delegate") {
				delegateSources.push({
					instanceId: src,
					nodeId: srcNode,
					attempt,
					path,
					...(info && info.readyInstanceId !== src ? { speakerInstanceId: info.readyInstanceId, speakerAttemptId: info.attemptId } : {}),
				});
			}
		}
		const inputKey = attemptKey(config.review_plan, config.instance_id);
		const delegate = config.kind === "delegate" ? config.delegate : undefined;
		if (delegate) assertDelegateCredentialPolicy(delegate, config.node_id);
		const delegateResume: DelegateResumeContext | undefined = (() => {
			if (!delegate || delegate.revision !== "resume" || caps.loop_revision_mode !== "resumable_session" || !revising) return undefined;
			const prevAttempt = loop?.target === config.instance_id && config.predecessor === loop.reviewer && config.predecessor_attempt !== undefined
				? requireReviewedBuilderAttempt(config.session_dir, config.task_id, loop, config.predecessor_attempt).attempt
				: attemptNumber(config.attempt_id) - 1;
			if (prevAttempt < 1) return undefined;
			const prevKey = attemptKey(config.review_plan, config.instance_id, prevAttempt);
			const prevResultFile = resultPath(config.session_dir, prevKey);
			if (!pathEntryExists(prevResultFile)) return undefined;
			const prevCompletion = parseCompletion(
				readRegularJsonNoSymlink<unknown>(prevResultFile, "previous delegate result"),
				{ ...sourceExpectation(config, config.instance_id, prevAttempt) },
			);
			const priorSessionId = prevCompletion.delegate_evidence?.session_id;
			if (!priorSessionId) return undefined;
			const prevSessionFile = join(config.session_dir, `${prevKey}.delegate-session.json`);
			let priorSystemPrompt: string | undefined;
			if (pathEntryExists(prevSessionFile)) {
				const rec = readRegularJsonNoSymlink<{ system_prompt?: unknown }>(prevSessionFile, "previous delegate session");
				if (typeof rec.system_prompt === "string") priorSystemPrompt = rec.system_prompt;
			}
			return { session_id: priorSessionId, ...(priorSystemPrompt !== undefined ? { system_prompt: priorSystemPrompt } : {}) };
		})();
		let cachedDelegateInputs: ReturnType<typeof materializeDelegateInputs> | undefined;
		const getDelegateInputs = () => {
			if (config.kind !== "delegate") return undefined;
			if (!cachedDelegateInputs) cachedDelegateInputs = materializeDelegateInputs(config, key, delegateSources, authoritativeBrief);
			return cachedDelegateInputs;
		};
		const buildInvocation = (steeringNotes?: readonly SteeringNoteRecord[]) => adapter.buildInvocation(config, {
			key,
			inputKey,
			taskInputPath: taskInputPath(config.session_dir, inputKey),
			upstreamIndexPath: upstreamIndexPath(config.session_dir),
			predecessorsMap,
			baseEnv: caps.launch_mode === "headless_process" ? env : process.env,
			...(delegate && { delegatePolicy: {
				permission_posture: delegate.permission_posture,
				write_scope: { mode: writeScopeModeOf(config), paths: [...(config.write_scope_paths ?? config.write_paths ?? [])] },
			} }),
			...(delegateResume ? { delegateResume } : {}),
			...(steeringNotes?.length ? { steeringNotes } : {}),
			...(config.kind === "delegate" ? { delegateInputs: getDelegateInputs() } : {}),
		});
		const initialInvocation = config.kind === "delegate" ? undefined : buildInvocation();

		if (hasLocalCheckout) {
			const requestedObservationMode = checkoutObservationModeFor(config);
			const requestedObservationGroup = nodeCooperationGroup(config);
			try {
				if (checkoutObservationLease) releaseCheckoutObservation();
				if (!checkoutObservationLease) {
					const waitController = new AbortController();
					checkoutWaitAbort = waitController;
					try {
						checkoutObservationLease = await acquireCheckoutObservation({
							projectCwd: config.project_cwd,
							sessionDir: config.session_dir,
							runId: config.task_id,
							nodeId: config.node_id,
							instanceId: config.instance_id,
							attemptId: config.attempt_id ?? config.instance_id,
							mode: requestedObservationMode,
							...(requestedObservationGroup ? { cooperationGroup: requestedObservationGroup } : {}),
							hasLaneBaseline: Boolean(loop && pathEntryExists(laneBeforePath(config.session_dir, loop.reviewer, 1))),
							ready: riskLaneCheckoutPrerequisites(config),
							onWait: diagnostic => {
								if (checkoutWaitDiagnostic === diagnostic) return;
								checkoutWaitDiagnostic = diagnostic;
								checkoutWaitStartedAt = diagnostic === undefined ? undefined : Date.now();
								heartbeat();
							},
							onAdmitted: () => {
								checkoutAdmitted = true;
								checkoutWaitDiagnostic = undefined;
								checkoutWaitStartedAt = undefined;
								activityAt = Date.now();
								heartbeat();
							},
							signal: waitController.signal,
						});
					} finally {
						if (checkoutWaitAbort === waitController) checkoutWaitAbort = undefined;
						checkoutWaitStartedAt = undefined;
						checkoutWaitDiagnostic = undefined;
						heartbeat();
					}
				}
			} catch (error) {
				if (completed || stopped) return;
				recordWriteScopeOnAttemptEnd({
					sessionDir: config.session_dir,
					projectCwd: config.project_cwd,
					key: activeKey(config),
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					mode: writeScopeModeOf(config),
					allowedPaths: config.write_scope_paths ?? config.write_paths ?? [],
				});
				throw new Error(`Checkout observation unavailable: ${errorMessage(error)}`);
			}
		}

		const maySpawn = () => {
			if (completed || stopped) {
				releaseCheckoutObservation();
				return false;
			}
			const terminalClaim = readOutcomeClaim();
			const cancel = readCancellation();
			const error = terminalClaim.error ?? cancel.error;
			if (error) {
				releaseCheckoutObservation();
				failClosedCancelError(error);
				return false;
			}
			if (cancel.cancelled || pathEntryExists(join(config.session_dir, "abort.json"))) {
				releaseCheckoutObservation();
				recordCancelled(cancel.reason ?? "Run or node cancelled");
				return false;
			}
			if (terminalClaim.claim || pathEntryExists(resultPath(config.session_dir, key)) || pathEntryExists(dispositionPath(config.session_dir, key)) || (loop && checkoutLoopFinalized(config))) {
				releaseCheckoutObservation();
				completed = true;
				settleNow();
				return false;
			}
			return true;
		};
		if (!maySpawn()) return;
		if (!checkOwnership().admitted) {
			releaseCheckoutObservation();
			throw new Error(`${label} ownership admission was lost while waiting for checkout observation`);
		}
		if (hasLocalCheckout && config.lanes && loop?.target === config.instance_id && !pathEntryExists(laneBeforePath(config.session_dir, loop.reviewer, attemptNumber(config.attempt_id)))) {
			try {
				captureLaneSnapshot({
					sessionDir: config.session_dir,
					kind: "before",
					runId: config.task_id,
					reviewer: loop.reviewer,
					nodeId: config.node_id,
					attempt: attemptNumber(config.attempt_id),
					projectCwd: config.project_cwd,
					durable: Boolean(config.factory_managed),
				});
			} catch {
				// Fail closed on missing baseline snapshot when the decision node evaluates risk lanes.
			}
		}

		if (hasLocalCheckout) {
			try {
				captureWriteScopeBefore({
					sessionDir: config.session_dir,
					projectCwd: config.project_cwd,
					key: activeKey(config),
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					snapshotOptions: options.snapshotOptions,
				});
			} catch { /* warning-only observation best-effort */ }
		}
		if (!maySpawn()) return;
		if (pathEntryExists(pgFile)) {
			releaseCheckoutObservation();
			throw new Error(`${label} process group record already exists for ${key}`);
		}

		// Build and validate the invocation before claiming any steering notes so throwing input/adapter
		// preparation can never consume a pending note without delivering it.
		let invocation: ReturnType<typeof buildInvocation>;
		try {
			invocation = initialInvocation ?? buildInvocation();
		} catch (error) {
			releaseCheckoutObservation();
			throw error;
		}
		const startedIso = new Date().toISOString();
		const startMs = Date.now();
		started = true;
		checkoutAdmitted = false;
		handoffRetryAttempts = 0;
		transientWaitSince = undefined;
		startedAt = startMs;
		activityAt = startMs;
		// Publish running/working progress before claiming steering so submissions after this point
		// observe the running headless attempt and reject immediately instead of leaving notes pending.
		heartbeat();
		let claimedSteering: SteeringNoteRecord[] = [];
		if (caps.steering_notes && caps.completion_channel !== "host_ipc") {
			try {
				claimedSteering = claimPendingSteeringNotes({
					sessionDir: config.session_dir,
					taskId: config.task_id,
					runToken: config.token,
					nodeId: config.node_id,
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					recordKey: key,
					deliveryMode: revising ? "revision" : "startup",
					durable: Boolean(config.factory_managed),
					isCancelled: () => {
						const latestCancel = readCancellation();
						return Boolean(latestCancel.cancelled || latestCancel.error);
					},
				});
			} catch (error) {
				if (!isBootstrapLockTimeout(error)) {
					started = false;
					startedAt = undefined;
					activityAt = undefined;
					heartbeat();
					releaseCheckoutObservation();
					throw error;
				}
			}
			if (claimedSteering.length > 0) {
				invocation = buildInvocation(claimedSteering);
			}
		}
		if (config.kind === "delegate" && invocation.systemPrompt !== undefined) {
			atomicJson(join(config.session_dir, `${key}.delegate-session.json`), {
				system_prompt: invocation.systemPrompt,
				...(delegateResume ? { resumed_from_session_id: delegateResume.session_id } : {}),
			});
		}

		let stdoutBytes = 0;
		let stderrBytes = 0;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let capturedStdoutLen = 0;
		let capturedStderrLen = 0;
		let spawnError: string | undefined;
		let cancelledReason: string | undefined;
		let cancelErrorReason: string | undefined;
		let timeout: NodeRunnerProcessOutcome["timeout"];
		let pgKilled = false;

		const events = caps.completion_channel === "stdout_stream" ? adapter.openEventStream?.(config, invocation) : undefined;
		const transcript = events && openDelegateTranscript(config.session_dir, key, events);
		let lastEventAt = startMs;
		let transcriptError: string | undefined;
		const gated = caps.launch_mode === "headless_process";
		const descendantMarker = gated ? randomUUID() : undefined;
		let executableMissing = false;
		let execution: CommandProcessGroupRecord | undefined;
		let spawnedPid: number | undefined;
		let pgStartTime: string | undefined;
		const childResult = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(resolveExec => {
			let settled = false;
			let child: ChildProcess;
			try {
				// The gate owns the eventual harness PID/group. EOF without a release byte never execs.
				child = spawn(gated ? "/bin/sh" : invocation.command, gated
					? ["-c", [
						'IFS= read -r gate && [ "$gate" = ready ] || exit 1',
						'command -v "$1" >/dev/null || { printf missing >&3; exit 127; }',
						'exec "$@" </dev/null 3>&-',
					].join("\n"), "bootstrap-exec-gate", invocation.command, ...invocation.args]
					: invocation.args, {
					cwd: invocation.cwd,
					shell: false,
					detached: true,
					stdio: gated ? ["pipe", "pipe", "pipe", "pipe"] : [invocation.stdin, "pipe", "pipe"],
					env: descendantMarker ? { ...invocation.env, [delegateExecutionMarker]: descendantMarker } : invocation.env,
				});
			} catch (error) {
				spawnError = errorMessage(error);
				resolveExec({ exitCode: null, signal: null });
				return;
			}
			activeChild = child;
			activeChildPgid = child.pid;
			spawnedPid = child.pid;
			if (child.pid) {
				pgStartTime = processStartTime(child.pid);
				activeChildPgStartTime = pgStartTime;
			}

			let execWatcher: ReturnType<typeof setInterval> | undefined;
			const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
				if (settled) return;
				settled = true;
				if (execWatcher) clearInterval(execWatcher);
				activeChild = undefined;
				activeChildPgid = undefined;
				activeExecution = undefined;
				activeChildPgStartTime = undefined;
				resolveExec({ exitCode, signal });
			};

			let closeResolve!: () => void;
			const closePromise = new Promise<void>(resolveClose => { closeResolve = resolveClose; });
			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutBytes += chunk.length;
				if (transcript && !transcriptError) {
					try { if (transcript.append(chunk)) lastEventAt = Date.now(); }
					catch (error) {
						transcriptError = errorMessage(error);
						void triggerKill({ cancelError: `Cannot persist delegate transcript: ${transcriptError}`, immediate: true });
					}
				}
				activityAt = Date.now();
				if (capturedStdoutLen < invocation.captureLimitBytes) {
					const slice = chunk.subarray(0, invocation.captureLimitBytes - capturedStdoutLen);
					stdoutChunks.push(slice);
					capturedStdoutLen += slice.length;
				}
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderrBytes += chunk.length;
				activityAt = Date.now();
				if (capturedStderrLen < invocation.captureLimitBytes) {
					const slice = chunk.subarray(0, invocation.captureLimitBytes - capturedStderrLen);
					stderrChunks.push(slice);
					capturedStderrLen += slice.length;
				}
			});
			child.on("error", err => {
				spawnError = errorMessage(err);
				closeResolve();
				finish(null, null);
			});
			if (gated) child.once("exit", (code, sig) => {
				// A descendant may keep inherited output pipes open after the harness exits.
				const drain = setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
					finish(code, sig);
				}, 250);
				drain.unref();
			});
			child.on("close", (code, sig) => {
				closeResolve();
				finish(code, sig);
			});

			const triggerKill = async (why: { cancel?: string; cancelError?: string; timeout?: NodeRunnerProcessOutcome["timeout"]; immediate?: boolean }) => {
				if (childCancelPromise) return;
				if (why.cancelError) cancelErrorReason = why.cancelError;
				if (why.cancel) cancelledReason = why.cancel;
				if (why.timeout) timeout = why.timeout;
				childCancelPromise = (async () => {
					if (child.pid) {
						const grace = why.immediate ? 0 : (config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS);
						pgKilled = execution && gated ? await stopExecution(execution, grace, killPg) : await killPg(child.pid, grace, pgStartTime);
						if (child.exitCode === null && child.signalCode === null) {
							await Promise.race([closePromise, delay(1500)]);
						}
					}
					finish(child.exitCode, child.signalCode);
				})();
			};

			const publishAndRelease = async () => {
			if (child.pid) {
				const scope = gated ? await attachExecutionScope(child.pid) : undefined;
				if (settled) return;
				const pgRecord: CommandProcessGroupRecord = {
					version: 1,
					identity: {
						run_id: config.task_id,
						node_id: config.node_id,
						persona_name: config.persona_name,
						attempt_id: config.attempt_id ?? key,
						instance_id: config.instance_id,
					},
					pgid: child.pid,
					launch_mode: caps.launch_mode,
					...(scope ? { scope } : {}),
					...(descendantMarker ? { descendant_marker: descendantMarker } : {}),
					...(pgStartTime !== undefined ? { start_time: pgStartTime } : {}),
					started_at: startedIso,
				};
				execution = activeExecution = pgRecord;
				try {
					checkoutObservationLease?.trackProcessGroup(child.pid, pgStartTime);
					const published = writePg(pgFile, JSON.stringify(pgRecord, null, 2) + "\n", gated || Boolean(config.factory_managed));
					if (!published) {
						void triggerKill({ cancelError: `${label} process group record already exists for ${key}`, immediate: true });
						return;
					}
				} catch (error) {
					void triggerKill({ cancelError: `Failed to persist ${labelLower} process group record: ${errorMessage(error)}`, immediate: true });
					return;
				}
			}

			if (gated) {
				// Only the gate can write on fd 3; the harness never inherits it. Do not infer launch failure from its exit code.
				child.stdio[3]?.on("data", () => {
					executableMissing = true;
					spawnError = `Harness executable not found: ${invocation.command}`;
				});
				child.stdin?.on("error", error => { spawnError = errorMessage(error); });
				const cancel = readCancellation();
				if (cancel.error) {
					void triggerKill({ cancelError: `Cancellation check failed closed: ${cancel.error}`, immediate: true });
					return;
				}
				if (cancel.cancelled) {
					void triggerKill({ cancel: cancel.reason ?? "Run or node cancelled", immediate: true });
					return;
				}
				if (child.pid) child.stdin?.end("ready\n");
				else child.stdin?.destroy();
			}

			execWatcher = setInterval(() => {
				const cancel = readCancellation();
				if (cancel.error) {
					void triggerKill({ cancelError: `Cancellation check failed closed: ${cancel.error}` });
					return;
				}
				if (cancel.cancelled) {
					void triggerKill({ cancel: cancel.reason ?? "Run or node cancelled" });
					return;
				}
				if (config.task_timeout_ms !== undefined && Date.now() - startMs >= config.task_timeout_ms) {
					void triggerKill({ timeout: { cause: "deadline", reason: `${label} duration deadline exceeded (${config.task_timeout_ms}ms)` } });
				} else if (events && Date.now() - lastEventAt >= events.inactivityMs) {
					void triggerKill({ timeout: { cause: "inactivity", reason: `${label} event stream stalled (${events.inactivityMs}ms)` } });
				}
			}, Math.min(pollIntervalMs, 50));
			execWatcher.unref?.();
			};
			void publishAndRelease();
		});

		if (childCancelPromise) {
			await childCancelPromise;
			childCancelPromise = undefined;
		}
		let survivingGroup = false;
		// The private gate channel proves the harness never executed (and could not fork).
		if (gated && execution && !executableMissing) {
			if (executionState(execution) !== "empty" && !cancelledReason && !cancelErrorReason && !timeout) {
				pgKilled = await stopExecution(execution, config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS, killPg);
			}
			survivingGroup = executionState(execution) !== "empty";
		} else if (spawnedPid && pgAlive(spawnedPid, pgStartTime)) {
			pgKilled = await killPg(spawnedPid, config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS, pgStartTime);
			survivingGroup = !pgKilled || pgAlive(spawnedPid, pgStartTime);
		} else if (spawnedPid && (cancelledReason || cancelErrorReason || timeout)) {
			survivingGroup = pgAlive(spawnedPid, pgStartTime);
		}

		if (gated && !cancelledReason && !cancelErrorReason) {
			const cancel = readCancellation();
			if (cancel.error) cancelErrorReason = `Cancellation check failed closed: ${cancel.error}`;
			else if (cancel.cancelled) cancelledReason = cancel.reason ?? "Run or node cancelled";
		}
		const finishedIso = new Date().toISOString();
		const durationMs = Math.max(0, Date.now() - startMs);
		const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
		const stderrText = Buffer.concat(stderrChunks).toString("utf8");
		// A missing exit observation alone with a verified-dead process group (!survivingGroup) cannot leave
		// a live writer in the group, so it keeps the failure/release path without holding ownership.
		const missingExitObservation = !spawnError && childResult.exitCode === null && childResult.signal === null;
		const terminationError = survivingGroup
			? `${labelLower} process group termination could not be confirmed`
			: missingExitObservation
			? `${labelLower} exited without exit code or signal observation`
			: undefined;
		const processOutcome: NodeRunnerProcessOutcome = {
			exitCode: childResult.exitCode,
			signal: childResult.signal,
			startedAt: startedIso,
			finishedAt: finishedIso,
			durationMs,
			...(spawnError ? { spawnError } : {}),
			...(terminationError ? { terminationError } : {}),
			...(spawnedPid ? { spawnedPid } : {}),
			pgKilled,
			stdoutBytes,
			stderrBytes,
			stdoutText,
			stderrText,
			...(timeout ? { timeout } : {}),
			...(cancelledReason ? { cancelledReason } : {}),
			...(cancelErrorReason ? { cancelErrorReason } : {}),
			survivingGroup,
		};
		const evidence = adapter.buildEvidence?.(config, invocation, processOutcome);

		if (survivingGroup) {
			try { checkoutObservationLease?.keepForSurvivingWriter(); }
			catch { /* an unreadable registry already fails closed */ }
		} else if (cancelErrorReason) {
			settleCheckoutObservation(config);
		}
		const transcriptRef = (() => {
			try { return transcript?.finish(); }
			catch (error) {
				// Preserve the surviving-writer outcome even when the transcript cannot be verified.
				if (!survivingGroup) throw error;
				return undefined;
			}
		})();
		if (cancelErrorReason) {
			return { cancelErrorReason, evidence };
		}
		if (cancelledReason) {
			if (survivingGroup || (spawnedPid && pgAlive(spawnedPid, pgStartTime))) {
				return {
					cancelErrorReason: `Cancellation did not confirm process group ${spawnedPid} termination`,
					evidence,
				};
			}
			return { cancelledReason, evidence };
		}
		if (survivingGroup) {
			const phase = timeout
				? `after timeout (${timeout.reason})`
				: childResult.signal !== null
				? `after signal ${childResult.signal}`
				: `after exit code ${childResult.exitCode ?? "unknown"}`;
			const resolution = gated
				? "stop any surviving descendants and verify local execution has stopped"
				: isManagedWorker(config)
				? `kill process group ${spawnedPid} by hand, verify it has exited, then clear the hold with /factory clear`
				: `inspect process group ${spawnedPid} and run bootstrap_cleanup to stop and verify it before releasing ownership`;
			return {
				terminationAttentionReason: `${label} process group ${spawnedPid} termination could not be confirmed ${phase}; ${resolution}`,
				evidence,
			};
		}

		const decisionLoop = supportsDecisionVerdicts && loop && loop.reviewer === config.instance_id ? loop : undefined;
		const classified = events && transcriptRef
			? events.finish(processOutcome, transcriptRef)
			: adapter.classifyOutcome(config, invocation, processOutcome, decisionLoop, evidence);
		const delegateEvidence = classified.delegateEvidence && delegate ? {
			...classified.delegateEvidence,
			permission_posture: delegate.permission_posture,
			...(delegate.permission_posture === "bypass" && { unbounded_external_effects: true as const }),
		} : classified.delegateEvidence;
		return { result: classified.result, evidence: classified.commandEvidence ?? evidence, delegateEvidence };
	};

	const stripDecisionVerdict = (candidate: BootstrapResult, field: string) => {
		if (!candidate.outputs) return;
		delete candidate.outputs[field];
		if (Object.keys(candidate.outputs).length === 0) delete candidate.outputs;
	};

	const executeAdmittedInvocation = async () => {
		if (completed || started || checkoutAdmissionPending) return;
		checkoutAdmissionPending = true;
		let execution: Awaited<ReturnType<typeof runSpawnedInvocation>>;
		try { execution = await runSpawnedInvocation(); }
		catch (error) { checkoutAdmissionPending = false; throw error; }
		checkoutAdmissionPending = false;
		if (!execution) return;
		const { result, cancelledReason, cancelErrorReason, terminationAttentionReason, evidence, delegateEvidence } = execution;
		if (cancelErrorReason) {
			failClosedCancelError(cancelErrorReason, evidence);
			return;
		}
		if (terminationAttentionReason) {
			// Do not write a success or failure result (even on exit 0 with a valid contract) because a
			// surviving process in the group may still mutate outputs or write_paths; hold ownership until verified dead.
			failClosedAttention(terminationAttentionReason, evidence);
			return;
		}
		if (cancelledReason) {
			recordCancelled(cancelledReason, evidence, true);
			return;
		}
		if (!result) return;

		const loop = ownLoop(config);
		const reviewer = supportsDecisionVerdicts && loop?.reviewer === config.instance_id;
		const attempt = attemptNumber(config.attempt_id);
		const durableReview = Boolean(config.factory_managed);
		let preparedWriteScope: PreparedWriteScopeCompletion | undefined;
		if (hasLocalCheckout) {
			try {
				preparedWriteScope = prepareWriteScopeCompletion({
					sessionDir: config.session_dir,
					projectCwd: config.project_cwd,
					key: activeKey(config),
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					mode: writeScopeModeOf(config),
					allowedPaths: config.write_scope_paths ?? config.write_paths ?? [],
					snapshotOptions: options.snapshotOptions,
					checkObservation: checkoutObservationError,
				});
			} catch { /* blocking mode treats missing evidence as unverified */ }
		}
		let writeScopeFailureReason = hasLocalCheckout && writeScopeModeOf(config) === "blocking"
			? blockingWriteScopeFailure(preparedWriteScope?.record.assessment)
			: undefined;
		const applyWriteScopeFailure = () => {
			if (!writeScopeFailureReason) return;
			result.status = "failure";
			if (result.summary !== writeScopeFailureReason) {
				result.summary = writeScopeFailureReason;
				result.detail = `${writeScopeFailureReason}\n${result.detail}`;
			}
			if (loop && result.outputs) delete result.outputs[loop.field];
		};
		applyWriteScopeFailure();

		if (hasLocalCheckout && config.kind === "delegate" && !caps.direction_requests && config.lanes?.closed.length) {
			const lane = assessAttemptRiskLane(config.lanes, config.project_cwd, preparedWriteScope);
			if (lane.lane === "closed") {
				const paths = lane.deciding_paths.join(", ") || lane.reason || "unknown scope";
				let reason = `${config.node_id} hit a closed risk lane (${paths}); delegate cannot request direction`;
				if (writeScopeFailureReason) reason += `; ${writeScopeFailureReason}`;
				try {
					if (preparedWriteScope) persistPreparedWriteScope(preparedWriteScope, config.node_id, durableReview);
				} catch (error) { reason += `; could not persist Write scope evidence (${errorMessage(error)})`; }
				endWithoutExecuting("blocked", reason, [{ node_id: config.node_id, state: "blocked", reason }], undefined, evidence, config,
					{ suppressCapacityEscalation: true, delegateEvidence });
				return;
			}
		}

		let ranApprovalLaneGate = false;
		if (hasLocalCheckout && config.lanes && loop && reviewer && result.status === "success" && reviewVerdict(loop, result) === "approve") {
			ranApprovalLaneGate = true;
			const gate = evaluateDecisionApprovalRiskLane({
				sessionDir: config.session_dir,
				runId: config.task_id,
				projectCwd: config.project_cwd,
				lanes: config.lanes,
				reviewPlan: config.review_plan,
				loopMembers: loop.members,
				reviewerInstance: loop.reviewer,
				nodeId: config.node_id,
				instanceId: config.instance_id,
				attempt,
				factoryManaged: config.factory_managed,
				intervention: undefined,
				decisionApprovedByHuman: false,
				requiredChecks: config.required_checks,
				outputContract: config.output_contract,
				upstreamContracts: config.upstream_contracts,
				durable: durableReview,
				checkObservation: checkoutObservationError,
			});
			if (gate.outcome === "blocked") {
				try {
					if (preparedWriteScope) persistPreparedWriteScope(preparedWriteScope, config.node_id, durableReview);
				} catch { /* warning-only observation best-effort */ }
				endWithoutExecuting("blocked", gate.blocked.reason, gate.blocked.causes, gate.blocked.reason, evidence, config, {
					suppressCapacityEscalation: true,
					...(delegateEvidence ? { delegateEvidence } : {}),
				});
				return;
			}
			if (gate.outcome === "check_blockers" || gate.outcome === "needs_human") {
				result.status = "failure";
				result.summary = gate.message;
				result.detail = `${gate.message}\n${result.detail}`;
				stripDecisionVerdict(result, loop.field);
			}
		}

		let preparedAfter: ReturnType<typeof prepareLaneSnapshot> | undefined;
		const laneObservationError = hasLocalCheckout && !ranApprovalLaneGate && config.lanes && loop && reviewer
			? checkoutObservationError()
			: undefined;
		if (hasLocalCheckout && !writeScopeFailureReason && config.lanes && loop && reviewer) {
			try {
				preparedAfter = prepareLaneSnapshot({
					sessionDir: config.session_dir,
					kind: "after",
					runId: config.task_id,
					reviewer: loop.reviewer,
					nodeId: config.node_id,
					attempt,
					projectCwd: config.project_cwd,
					durable: durableReview,
				});
			} catch (error) {
				result.status = "failure";
				const msg = `Failed to capture post-attempt risk-lane snapshot: ${errorMessage(error)}`;
				result.summary = msg;
				result.detail = `${msg}\n${result.detail}`;
				stripDecisionVerdict(result, loop.field);
			}
		}

		const key = activeKey(config);
		const path = resultPath(config.session_dir, key);
		try {
			options.beforeOutcomeClaim?.();
			const claim = claimOutcome(config.session_dir, cancelIdentity(), "completed", new Date().toISOString(), key, durableReview);
			if (!claim.won) {
				const cancel = readCancellation();
				if (cancel.error) {
					failClosedCancelError(`Outcome claim lost amid damaged cancellation record: ${cancel.error}`, evidence);
				} else {
					recordCancelled(cancel.reason ?? `Cancelled concurrently with ${labelLower} completion`, evidence, true);
				}
				return;
			}
		} catch (error) {
			failClosedCancelError(`unusable outcome claim: ${errorMessage(error)}`, evidence);
			return;
		}

		if (laneObservationError) {
			try {
				recordLaneObservationError(config.session_dir, loop!.reviewer, attempt, config.task_id, laneObservationError, durableReview);
			} catch { /* best effort on non-approving attempt */ }
		}
		if (preparedAfter) {
			try {
				writePreparedLaneSnapshot(preparedAfter);
			} catch (error) {
				result.status = "failure";
				const msg = `Failed to persist post-attempt risk-lane snapshot: ${errorMessage(error)}`;
				result.summary = msg;
				result.detail = `${msg}\n${result.detail}`;
				if (loop) stripDecisionVerdict(result, loop.field);
			}
		}
		if (preparedWriteScope) {
			try {
				persistPreparedWriteScope(preparedWriteScope, config.node_id, durableReview);
			} catch (error) {
				if (writeScopeModeOf(config) === "blocking") {
					writeScopeFailureReason = `Write scope unverified: evidence could not be persisted (${errorMessage(error)})`;
					applyWriteScopeFailure();
				}
			}
		}

		const completion = completionRecord(config, result, "pending", new Date().toISOString(), undefined, delegateEvidence);
		if (writeScopeFailureReason) completion.handoff_suppression = "write_scope";
		atomicJson(path, completion);
		try {
			if (existsSync(join(config.session_dir, "upstream-index.json"))) {
				await upsertUpstreamIndex(config.session_dir, config.task_id, {
					kind: adapter.kind,
					node_id: config.node_id,
					persona_name: config.persona_name,
					attempt_id: config.attempt_id ?? config.instance_id,
					instance_id: config.instance_id,
					...(config.step !== undefined ? { step: config.step } : {}),
					status: completion.result.status,
					summary: completion.result.summary,
					completed_at: completion.completed_at,
					result_path: path,
					result_hash: resultHash(completion.result),
					...(completion.result.outputs ? { outputs: completion.result.outputs } : {}),
					...(completion.result.artifacts ? { artifacts: completion.result.artifacts } : {}),
					...(completion.result.verification ? { verification: completion.result.verification } : {}),
				});
			}

			completed = true;
			if (predecessorTimer) { clearInterval(predecessorTimer); predecessorTimer = undefined; }
			if (!loop || !config.write_paths?.length) persistOwnership("released");
			const publishFailure = (reason: string) => {
				if (failurePolicyOf(config) !== "fail_fast") return;
				try {
					publishFailFast({
						sessionDir: config.session_dir,
						taskId: config.task_id,
						token: config.token,
						cause: { node_id: config.node_id, instance_id: config.instance_id, state: "failed", reason },
					});
				} catch { /* best effort */ }
			};
			if (result.status === "failure") publishFailure(result.summary);

			// Deliberately omit contracts.ts's roster fallback: team runs share a roster with no deliverable outbound edges.
			const outbound = config.outbound_edges ?? (config.successor ? [config.successor] : []);
			let suppressHandoff = Boolean(writeScopeFailureReason);
			if (loop) {
				const verdict = reviewer ? reviewVerdict(loop, result) : undefined;
				const decision = readFinalization(config.session_dir, config.task_id, loop, loop.reviewer);
				const execution = { ...executionFromResult(result.status), reason: result.summary };
				if (decision) {
					finalizeReview(config.session_dir, config.task_id, loop, attempt, undefined, decision.finalized_by, { force: true });
					const paired = reviewMemberAttempt(config.session_dir, config.task_id, loop, attemptNumber(decision.attempt_id), config.instance_id);
					if (!reviewer && (paired === undefined || attempt > paired)) {
						finalizeMemberAfterDecision(config.session_dir, config.task_id, loop, config.instance_id, attempt, decision.finalized_by);
					}
					suppressHandoff = verdict !== "approve";
					if (reviewer && decision.exhausted?.state === "failed") publishFailure(decision.exhausted.reason);
				} else if (result.status === "failure") {
					settleReviewFailure(config, execution);
				} else if (reviewer) {
					let exhausted: string | undefined;
					let exhaustedCappedBy: string | undefined;
					if (verdict === "reject") {
						const builderLadder = evaluateBuilderRejectionStep({
							sessionDir: config.session_dir,
							runId: config.task_id,
							reviewPlan: config.review_plan!,
							loop,
							reviewAttempt: attempt,
							rejectionSummary: result.summary,
							version: config.version,
						});
						if (builderLadder.isLadderBuilder && builderLadder.step) {
							const bStep = builderLadder.step;
							if (bStep.action === "continue_in_session") {
								exhausted = await reserveRevision(config.session_dir, config.task_id, config.review_plan!, loop, attempt + 1, durableReview, { builderTriesRemaining: builderLadder.remainingTries });
								if (exhausted === revisionExhaustionReason(loop, "run_budget")) exhaustedCappedBy = "max_total_attempts";
							} else if (bStep.action === "next_rung" || bStep.action === "fresh_same_rung") {
								exhausted = await reserveRevision(config.session_dir, config.task_id, config.review_plan!, loop, attempt + 1, durableReview, { builderTriesRemaining: builderLadder.remainingTries });
								if (!exhausted) {
									// Fresh builder agent will be launched by the dispatcher; do NOT send feedback to the parked agent.
									suppressHandoff = true;
								} else if (exhausted === revisionExhaustionReason(loop, "run_budget")) {
									exhaustedCappedBy = "max_total_attempts";
								}
							} else if (bStep.action === "finished") {
								exhausted = bStep.reason;
								exhaustedCappedBy = bStep.capped_by;
							} else if (bStep.action === "needs_attention") {
								suppressHandoff = true;
							}
						} else {
							exhausted = await reserveRevision(config.session_dir, config.task_id, config.review_plan!, loop, attempt + 1, durableReview);
						}
					}
					const lateDecision = readFinalization(config.session_dir, config.task_id, loop, loop.reviewer);
					if (lateDecision) {
						finalizeReview(config.session_dir, config.task_id, loop, attempt, undefined, lateDecision.finalized_by, { force: true });
						suppressHandoff = verdict !== "approve";
						if (lateDecision.exhausted?.state === "failed") publishFailure(lateDecision.exhausted.reason);
					} else {
						if (verdict !== "reject" || exhausted) {
							finalizeReview(
								config.session_dir,
								config.task_id,
								loop,
								attempt,
								exhausted,
								loop.reviewer,
								config.factory_managed ? { managed: { plan: config.review_plan!, nonSuccess: !verdict } } : undefined,
							);
						}
						if (verdict === "approve") {
							writeBuilderLadderFinalFromReview({
								sessionDir: config.session_dir,
								runId: config.task_id,
								reviewPlan: config.review_plan!,
								loop,
								finalOutcome: "success",
								reason: result.summary,
								version: config.version,
							});
						}
						if (exhausted) {
							writeBuilderLadderFinalFromReview({
								sessionDir: config.session_dir,
								runId: config.task_id,
								reviewPlan: config.review_plan!,
								loop,
								finalOutcome: loop.on_exhausted === "failed" ? "failure" : "exhausted",
								reason: exhausted,
								version: config.version,
								cappedBy: exhaustedCappedBy,
							});
							suppressHandoff = true;
							if (loop.on_exhausted === "failed") publishFailure(exhausted);
						}
					}
				} else if (attempt > 1) {
					for (const dest of outbound) {
						if (!loop.members.includes(dest)) continue;
						const successor = parseWorkerConfig(readJson<unknown>(join(config.session_dir, `${dest}.config.json`)));
						const adm = admissionForEdge({ ...successor, predecessor_attempt: attempt }, config.instance_id, { completion });
						if (!adm.admit && adm.outcome === "blocked") {
							settleReviewFailure(config, execution, adm);
							suppressHandoff = true;
							break;
						}
					}
				}
				if (ownershipAdmitted && (readFinalization(config.session_dir, config.task_id, loop, config.instance_id) || readFinalization(config.session_dir, config.task_id, loop, loop.reviewer))) {
					persistOwnership("released");
				}
			}

			const deadMembers = !suppressHandoff && loop && (!reviewer || (result.status === "success" && reviewVerdict(loop, result) === "reject"))
				? deadLoopMembers(config.session_dir, loop, config.roster ?? [], config.instance_id)
				: [];
			const routes = suppressHandoff || deadMembers.length
				? []
				: config.review_plan && completion.identity
				? reviewRoutes(config.session_dir, completion.identity, config.review_plan, result, outbound)
				: outbound.map(instance => ({ instance, attempt: 1 }));

			if (routes.length === 0) {
				completion.delivery = "not_required";
				atomicJson(path, completion);
			} else {
				const edgeDeliveries: Record<string, EdgeDeliveryState> = {};
				const failedEdges: Array<[string, string]> = [];
				const sourceScope = handoffSourceScope(config, config.instance_id);
				for (const { instance: dest, attempt: destinationAttempt } of routes) {
					let offer: HandoffOffer | undefined;
					try {
						const ready = parseWorkerReady(readJson<unknown>(readyPath(config.session_dir, dest)));
						if (ready.task_id !== config.task_id || ready.token !== config.token || ready.instance_id !== dest) {
							throw new Error(`Successor ${dest} readiness identity mismatch`);
						}
						offer = config.handoff_protocol
							? offerHandoff(config, completion, path, undefined, undefined, dest, sourceScope, destinationAttempt)
							: undefined;
						const msg = handoffNotification(config, offer, path, result.status === "failure");
						const res = await sendNotification(dest, msg);
						const edgeResult = await resolveComsDeliveryWithFallback({
							config,
							offer,
							dest,
							ready,
							sourceScope,
							comsError: res.delivered ? undefined : (res.error ?? `Failed to deliver handoff notification to ${dest}`),
							tryPaneWake: options.tryPaneWake,
							createHost: options.createHost,
							hostExec: options.hostExec,
							env: options.env ?? process.env,
						});
						if (edgeResult.sent) {
							edgeDeliveries[dest] = {
								state: "sent",
								...(edgeResult.offer ? { handoff_id: edgeResult.offer.handoff_id } : {}),
								...(edgeResult.transport ? { transport: edgeResult.transport } : {}),
								updated_at: new Date().toISOString(),
							};
						} else {
							const handoffId = edgeResult.offer?.handoff_id;
							edgeDeliveries[dest] = {
								state: "failed",
								error: edgeResult.error,
								...(handoffId ? { handoff_id: handoffId } : {}),
								...(edgeResult.transport ? { transport: edgeResult.transport } : {}),
								updated_at: new Date().toISOString(),
							};
							failedEdges.push([dest, edgeResult.error]);
						}
					} catch (edgeError) {
						const reason = errorMessage(edgeError);
						offer = tryRecordHandoffTransportOutcome(config, offer, { transport: "failed", reason }, sourceScope);
						const handoffId = offer?.handoff_id;
						edgeDeliveries[dest] = {
							state: "failed",
							...(handoffId ? { handoff_id: handoffId } : {}),
							...(offer ? { transport: "failed" as const } : {}),
							error: reason,
							updated_at: new Date().toISOString(),
						};
						failedEdges.push([dest, reason]);
					}
				}
				if (config.review_plan || config.topology === "graph" || config.outbound_edges !== undefined) {
					completion.edge_deliveries = edgeDeliveries;
				}
				completion.delivery = failedEdges.length === 0 ? "sent" : "failed";
				if (failedEdges.length) {
					completion.delivery_error = failedEdges.map(([dest, reason]) => `${dest}: ${reason}`).join("; ");
				}
				atomicJson(path, completion);
			}

			delivered = completion.delivery === "sent" || completion.delivery === "not_required"
				|| (Boolean(config.review_plan && completion.identity) && routes.length > 0 && reviewDeliveryClaimed(config.session_dir, completion, routes));
			const finalized = !loop || !parksBetweenRevisions || Boolean(readFinalization(config.session_dir, config.task_id, loop, config.instance_id))
				|| Boolean(readFinalization(config.session_dir, config.task_id, loop, loop.reviewer));
			settleCheckoutObservation(config);
			if (finalized || holdForAttention || !delivered) {
				if (ownershipAdmitted) persistOwnership("released");
				heartbeat();
				settleNow();
				return;
			}
			// Parked inside an open review loop: keep Coms listener and cancellation timer active for revisions or loop termination.
			started = false;
			heartbeat();
		} catch (postCommitError) {
			const msg = `Post-completion settlement failed: ${errorMessage(postCommitError)}`;
			if (completion.delivery === "pending") {
				completion.delivery = "failed";
				completion.delivery_error = msg;
				try { atomicJson(path, completion); } catch { /* ignore */ }
			}
			if (ownershipAdmitted) persistOwnership("released");
			recordFailure(msg);
			completed = true;
			heartbeat();
			settleNow();
		}
	};

	const canAdmitIdleOrParked = () => !holdForAttention && !started && (!completed || Boolean(parksBetweenRevisions && ownLoop(config) && delivered));

	let admissionInProgress = false;
	const tryAdmitInboundMessage = async (inbound: InboundComsMessage): Promise<void> => {
		const loop = ownLoop(config);
		const revising = Boolean(completed && parksBetweenRevisions && loop && delivered && !holdForAttention);
		if ((completed && !revising) || started || holdForAttention || admissionInProgress) return;
		admissionInProgress = true;
		let incoming = config;
		try {
			const currentAttempt = attemptNumber(config.attempt_id);
			if (revising) {
				if (!loop) return;
				if (readFinalization(config.session_dir, config.task_id, loop, config.instance_id)
					|| readFinalization(config.session_dir, config.task_id, loop, loop.reviewer)) return;
				if (!attemptAuthorized(config.session_dir, config.task_id, loop, config.instance_id, currentAttempt + 1)) return;
				if (deadLoopMembers(config.session_dir, loop, config.roster ?? [], config.instance_id).length) return;
				const nextAttempt = currentAttempt + 1;
				const src = revisionSourceForAttempt(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt, config.predecessor);
				let revPred = src.predecessor;
				let revPredAttempt = src.predecessor_attempt;
				if (loop.builder_ladder_tries !== undefined && (revPred === loop.target || (!revPred && config.predecessor === loop.target))) {
					const offerFile = handoffOfferPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, nextAttempt), loop.target);
					if (existsSync(offerFile)) {
						try {
							const offer = parseHandoffOffer(readJson<unknown>(offerFile));
							revPred = loop.target;
							revPredAttempt = attemptNumber(offer.source.attempt_id);
						} catch { /* validated below */ }
					}
				}
				incoming = {
					...config,
					attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt),
					predecessor: revPred,
					predecessor_attempt: revPredAttempt,
				};
				if (!incoming.predecessor) return;
				const nextDisp = dispositionPath(incoming.session_dir, activeKey(incoming));
				if (existsSync(nextDisp)) {
					settleReviewDisposition(incoming, nextDisp);
					config = incoming;
					completed = true;
					heartbeat(incoming);
					settleNow();
					return;
				}
			}

			const cancel = readCancellation(incoming);
			if (cancel.error) {
				failClosedCancelError(cancel.error, undefined, incoming);
				return;
			}
			if (cancel.cancelled) {
				recordCancelled(cancel.reason ?? "Run or node cancelled", undefined, false, incoming);
				return;
			}
			if (inbound.content.startsWith(`bootstrap-cancel:${incoming.token}:${incoming.instance_id}`)) {
				recordCancelled(inbound.content.split("\n").slice(1).join("\n").trim() || "Run or node cancelled", undefined, false, incoming);
				return;
			}
			if (!inbound.content.includes(`bootstrap-handoff:${incoming.token}:`)) return;

			if (isManagedWorker(incoming)) {
				authoritativeBrief ??= verifyFactoryReleaseAuthority(incoming);
				requireManagedTaskInput(incoming, authoritativeBrief);
				verifyManagedBoundReviewPlan(incoming.factory_managed!, incoming.task_id, incoming.review_plan, incoming.roster ?? []);
			} else {
				verifyStandaloneTaskInput(incoming);
			}

			const upstreamIndexFile = join(incoming.session_dir, "upstream-index.json");
			const upstreamIndex: UpstreamIndex | undefined = existsSync(upstreamIndexFile)
				? readUpstreamIndex(incoming.session_dir, incoming.task_id)
				: undefined;

			const isJoin = !revising && inboundSources.length > 1;
			if (isJoin) {
				const prefix = `bootstrap-handoff:${incoming.token}:`;
				const idx = inbound.content.indexOf(prefix);
				const sourceInstanceId = idx >= 0 ? inbound.content.slice(idx + prefix.length).split(/\s/)[0] : "";
				if (!inboundSources.includes(sourceInstanceId)) {
					try {
						recordHandoffRejection(incoming, {
							at: new Date().toISOString(),
							kind: "run",
							severity: "notification",
							reason: idx < 0 ? "the notification is not for this run's handoff (token mismatch)" : `${JSON.stringify(sourceInstanceId)} is not an inbound edge of ${incoming.instance_id}`,
						});
					} catch { /* ignore */ }
					return;
				}
				const sessionOf = (srcId: string): string | undefined => {
					try {
						const info = resolveSourceInfo(incoming, srcId);
						if (!info) return undefined;
						return readJson<WorkerReady>(readyPath(incoming.session_dir, info.readyInstanceId)).session_id;
					} catch { return undefined; }
				};
				const srcInfo = resolveSourceInfo(incoming, sourceInstanceId);
				if (!inbound.ignoreSender && !srcInfo) return;
				const expectedSession = inbound.ignoreSender
					? (sessionOf(sourceInstanceId) ?? "")
					: parseWorkerReady(readJson<unknown>(readyPath(incoming.session_dir, srcInfo!.readyInstanceId))).session_id;
				const decision = evaluateJoinHandoff({
					config: incoming,
					inboundInstances: inboundSources,
					sourceInstanceId,
					expectedSession,
					senderSession: inbound.sender_session,
					ignoreSender: inbound.ignoreSender,
					content: inbound.content,
					loadPredecessor: srcId => {
						const srcLoop = reviewLoopFor(incoming.review_plan, srcId);
						let srcAttempt: number | undefined;
						if (srcLoop) {
							const fin = readFinalization(incoming.session_dir, incoming.task_id, srcLoop, srcId);
							if (!fin) return undefined;
							srcAttempt = attemptNumber(fin.attempt_id);
						}
						const info = resolveSourceInfo(incoming, srcId, srcAttempt);
						if (!info) return undefined;
						const p = resultPath(incoming.session_dir, info.resultKey);
						return existsSync(p) ? parseCompletion(readJson<unknown>(p), info.expected) : undefined;
					},
					sessionOf,
				});
				if (decision.outcome === "duplicate") return;
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(incoming, decision.rejection, decision.sourceInstanceId); } catch { /* ignore */ }
					if (decision.rejection.severity === "integrity") {
						const node = sourceNode(incoming, decision.sourceInstanceId);
						const reason = `Handoff rejected from ${node}: ${decision.rejection.reason}`;
						endWithoutExecuting("needs_attention", reason, [{ node_id: node, state: "needs_attention", reason }], "Handoff validation failed", undefined, incoming);
					}
					return;
				}
				joinWakeSources.add(sourceInstanceId);
				if (decision.outcome === "wait") {
					const joinState = evaluateJoinAdmission(incoming, inboundSources);
					if (joinState.outcome === "blocked") {
						endWithoutExecuting("blocked", joinState.reason, joinState.causes, "Join aborted by upstream failure", undefined, incoming);
					}
					return;
				}
				for (const edge of decision.edges) {
					const blockers = validateUpstreamAdmission({ config: incoming, predecessor: edge.predecessor, sourceInstanceId: edge.sourceInstanceId, upstreamIndex, includeChecks: false });
					if (blockers.length) throw new Error(blockers.join("; "));
				}
				const recheck = evaluateJoinAdmission(incoming, inboundSources);
				if (recheck.outcome === "blocked") {
					endWithoutExecuting("blocked", recheck.reason, recheck.causes, "Join aborted by upstream failure", undefined, incoming);
					return;
				}
				if (recheck.outcome === "wait") {
					scheduleHandoffRetry(inbound);
					return;
				}
				if (!tryAdmitOwnership()) {
					startOwnershipPoll(() => void tryAdmitInboundMessage(inbound));
					return;
				}
				const claimed = claimJoinHandoff(incoming, decision.edges);
				if (claimed.outcome === "duplicate") return;
				config = incoming;
				completed = false;
				delivered = false;
				started = false;
				startedAt = undefined;
				activityAt = Date.now();
				await executeAdmittedInvocation();
				return;
			}

			if (incoming.predecessor) {
				const sourceLoop = reviewLoopFor(incoming.review_plan, incoming.predecessor);
				if (sourceLoop && sourceLoop === loop && sourceLoop.builder_ladder_tries !== undefined && sourceLoop.target === incoming.predecessor) {
					const offerFile = handoffOfferPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, attemptNumber(incoming.attempt_id)), incoming.predecessor);
					if (existsSync(offerFile)) {
						try {
							const offer = parseHandoffOffer(readJson<unknown>(offerFile));
							incoming = { ...incoming, predecessor_attempt: attemptNumber(offer.source.attempt_id) };
						} catch { /* validated in evaluateHandoff */ }
					}
				}
				const singleInfo = resolveSourceInfo(incoming, incoming.predecessor!, incoming.predecessor_attempt);
				if (!singleInfo) return;
				const ready = parseWorkerReady(readJson<unknown>(readyPath(incoming.session_dir, singleInfo.readyInstanceId)));
				if (!revising && sourceLoop && sourceLoop !== loop) {
					const fin = readFinalization(incoming.session_dir, incoming.task_id, sourceLoop, incoming.predecessor!);
					if (!fin) return;
					incoming = { ...incoming, predecessor_attempt: attemptNumber(fin.attempt_id) };
				}
				const sameLoopLadderBuilder = Boolean(sourceLoop && sourceLoop === loop && sourceLoop.builder_ladder_tries !== undefined && sourceLoop.target === incoming.predecessor);
				const isLadderWinner = singleInfo.readyInstanceId !== incoming.predecessor || sameLoopLadderBuilder;
				const predPath = resultPath(incoming.session_dir, isLadderWinner ? singleInfo.resultKey : predecessorKey(incoming));
				const predExp = isLadderWinner ? singleInfo.expected : predecessorExpectation(incoming);
				const decision = evaluateHandoff({
					config: incoming,
					expectedSession: ready.session_id,
					senderSession: inbound.sender_session,
					ignoreSender: inbound.ignoreSender,
					content: inbound.content,
					loadPredecessor: () => parseCompletion(readJson<unknown>(predPath), predExp),
				});
				if (decision.outcome === "duplicate") return;
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(incoming, decision.rejection); } catch { /* ignore */ }
					if (decision.rejection.severity === "integrity") {
						recordFailure(`Handoff rejected: ${decision.rejection.reason}`, incoming);
						if (revising) config = incoming;
						completed = true;
						settleNow();
					}
					return;
				}
				const predecessor = decision.predecessor;
				const feedback = revising && Boolean(loop) && incoming.instance_id === loop!.target;
				if (feedback && reviewVerdict(loop!, predecessor.result) !== "reject") {
					throw new Error("Feedback requires a rejecting review");
				}
				if (!revising && sourceLoop && sourceLoop !== loop &&
					(sourceLoop.reviewer !== incoming.predecessor || reviewVerdict(sourceLoop, predecessor.result) !== "approve")) {
					throw new Error("Forward handoff requires approval from the review loop");
				}
				const blockers = validateUpstreamAdmission({ config: incoming, predecessor, upstreamIndex, includeChecks: false });
				if (blockers.length) throw new Error(blockers.join("; "));
				const verdict = admission(incoming, { completion: predecessor });
				if (!verdict.admit) {
					if (verdict.outcome === "blocked") {
						endWithoutExecuting("blocked", verdict.reason, verdict.causes, "Chain dependency failed", undefined, incoming);
					} else {
						const _exhaustive: "wait" = verdict.outcome;
						void _exhaustive;
						scheduleHandoffRetry(inbound);
					}
					return;
				}
				if (!tryAdmitOwnership()) {
					startOwnershipPoll(() => void tryAdmitInboundMessage(inbound));
					return;
				}
				const claimed = claimHandoff(incoming, decision, ready.session_id);
				if (claimed.outcome === "rejected") {
					try { recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "conflict", severity: "notification", reason: claimed.reason }); } catch { /* ignore */ }
					return;
				}
				config = incoming;
				completed = false;
				delivered = false;
				started = false;
				startedAt = undefined;
				activityAt = Date.now();
				handoffRetryAttempts = 0;
				transientWaitSince = undefined;
				await executeAdmittedInvocation();
			}
		} catch (error) {
			if (isTransientDbError(error)) {
				scheduleHandoffRetry(inbound);
				return;
			}
			if (isCorruptDbError(error)) {
				const reason = `${label} node admission requires attention: ${errorMessage(error)}`;
				endWithoutExecuting("needs_attention", reason, [{ node_id: incoming.node_id, state: "needs_attention", reason }], reason, undefined, incoming);
				return;
			}
			if (revising) config = incoming;
			recordFailure(`${label} node admission failed: ${errorMessage(error)}`, incoming);
			completed = true;
			heartbeat(incoming);
			settleNow();
		} finally {
			admissionInProgress = false;
		}
	};

	const scheduleHandoffRetry = (inbound: { sender_session?: string; content: string }) => {
		if (!canAdmitIdleOrParked() || handoffRetryTimer) return;
		transientWaitSince ??= Date.now();
		const waitLimit = config.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
		if (Date.now() - transientWaitSince > waitLimit) {
			const reason = `${label} node handoff admission waited past ${waitLimit}ms`;
			endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason);
			return;
		}
		const baseMs = Math.max(pollIntervalMs, 50);
		const delayMs = Math.min(2000, baseMs * (2 ** Math.min(handoffRetryAttempts, 6)));
		handoffRetryAttempts++;
		handoffRetryTimer = setTimeout(() => {
			handoffRetryTimer = undefined;
			if (canAdmitIdleOrParked()) {
				void tryAdmitInboundMessage(inbound);
			}
		}, delayMs);
		handoffRetryTimer.unref?.();
	};

	const startOwnershipPoll = (retry: () => void) => {
		if (ownershipTimer || !canAdmitIdleOrParked()) return;
		const ownershipWaitMs = config.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
		const waitingSince = Date.now();
		const predecessors = config.topology === "graph" ? graphPredecessors(config) : undefined;
		ownershipTimer = setInterval(() => {
			if (!canAdmitIdleOrParked()) {
				if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
				return;
			}
			try {
				const evalResult = checkOwnership();
				if (evalResult.admitted) {
					if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
					retry();
					return;
				}
				const ownershipWait = handoffOwnershipWait(config);
				const stalled = findStalledOwnershipHolders(
					config,
					evalResult.waiting_on,
					ownershipWait?.updated_at,
					waitingSince,
					ownershipWaitMs,
					predecessors,
				);
				if (stalled) {
					if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
					endWithoutExecuting("needs_attention", stalled.message, stalled.causes, "Ownership wait failed");
				}
			} catch (error) {
				if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
				recordFailure(`Ownership wait error: ${errorMessage(error)}`);
				completed = true;
				settleNow();
			}
		}, pollIntervalMs);
		ownershipTimer.unref?.();
	};

	const startPredecessorWatcher = () => {
		if (inboundSources.length === 0 || completed) return;
		const waitingSince = Date.now();
		const sourceWaitingSince = new Map<string, number>();
		const dependencyWaitMs = config.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
		const sourceLoop = reviewLoopFor(config.review_plan, config.predecessor ?? "");
		const awaitedLoop = sourceLoop !== ownLoop(config) ? sourceLoop : undefined;
		const predecessors = config.topology === "graph" ? graphPredecessors(config) : undefined;
		const upstreamInstances = predecessors ? graphAncestors(predecessors, inboundSources) : (awaitedLoop?.members ?? inboundSources);
		predecessorTimer = scheduleIdlePoll("predecessor", () => {
			if (completed || started || holdForAttention) return;
			const ownDisposition = dispositionPath(config.session_dir, activeKey(config));
			if (existsSync(ownDisposition)) {
				settleReviewDisposition(config, ownDisposition);
				releaseOwnershipForDisposition(ownDisposition);
				completed = true;
				holdForAttention = true;
				heartbeat();
				settleNow();
				return;
			}
			try {
				if (inboundSources.length > 1) {
					const joinDecision = evaluateJoinAdmission(config, inboundSources);
					if (joinDecision.outcome === "blocked") {
						endWithoutExecuting("blocked", joinDecision.reason, joinDecision.causes, "Join dependency failed");
						return;
					}
					const withoutOffers = config.handoff_protocol ? inboundSources.filter(src => !existsSync(handoffOfferPath(config.session_dir, activeKey(config), src))) : [];
					const ownershipWait = handoffOwnershipWait(config);
					if (joinDecision.outcome === "admit" && (ownershipTimer || ownershipWait)) {
						if (!ownershipTimer && ownershipWait && withoutOffers.length === 0) {
							const ownership = checkOwnership();
							if (!ownership.admitted) {
								const stalled = findStalledOwnershipHolders(config, ownership.waiting_on, ownershipWait.updated_at, waitingSince, dependencyWaitMs, predecessors);
								if (stalled) endWithoutExecuting("needs_attention", stalled.message, stalled.causes, "Ownership wait failed");
								return;
							}
						}
						return;
					}
					const decision = evaluateDependentWait({
						config,
						inboundSources,
						predecessors,
						awaitedLoop,
						waitingSince,
						sourceWaitingSince,
						dependencyWaitMs,
						joinWakeSources,
						pendingSources: joinDecision.outcome === "wait" ? joinDecision.pendingSources : [],
						withoutOffers,
						ownershipWait,
					});
					if (decision.action === "wait") {
						if (decision.resetSources?.length) {
							const resetAt = Date.now();
							for (const src of decision.resetSources) sourceWaitingSince.set(src, resetAt);
						}
						return;
					}
					endWithoutExecuting("needs_attention", decision.reason, decision.causes, decision.label);
					return;
				}
				if (config.predecessor) {
					const status = evaluateSinglePredecessorStatus(config, awaitedLoop);
					if (status.blocked) {
						endWithoutExecuting("blocked", status.blocked.reason, status.blocked.causes, "Chain dependency failed");
						return;
					}
					const ownershipWait = status.record.completion && handoffOwnershipWait(status.incoming);
					if (ownershipTimer || ownershipWait) {
						if (!ownershipTimer && ownershipWait) {
							const ownership = checkOwnership();
							if (!ownership.admitted) {
								const stalled = findStalledOwnershipHolders(status.incoming, ownership.waiting_on, ownershipWait.updated_at, waitingSince, dependencyWaitMs, predecessors);
								if (stalled) endWithoutExecuting("needs_attention", stalled.message, stalled.causes, "Ownership wait failed");
								return;
							}
						}
						return;
					}
					const decision = evaluateDependentWait({
						config,
						inboundSources,
						predecessors,
						awaitedLoop,
						waitingSince,
						sourceWaitingSince,
						dependencyWaitMs,
						ownershipWait,
						singleExecution: status.execution,
					});
					if (decision.action === "wait") {
						if (decision.resetSources?.length) {
							const resetAt = Date.now();
							for (const src of decision.resetSources) sourceWaitingSince.set(src, resetAt);
						}
						return;
					}
					endWithoutExecuting("needs_attention", decision.reason, decision.causes, decision.label);
				}
			} catch (error) {
				if (isTransientDbError(error)) {
					let lastProgress = waitingSince;
					try { lastProgress = latestUpstreamProgress(readUpstreamProgress(config, upstreamInstances, predecessors), upstreamInstances, waitingSince); } catch { /* ignore */ }
					if (Date.now() - lastProgress <= dependencyWaitMs) return;
					const reason = `Dependency admission requires attention: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason);
					return;
				}
				if (isCorruptDbError(error)) {
					const reason = `Dependency admission requires attention: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason);
					return;
				}
				recordFailure(errorMessage(error));
				completed = true;
				settleNow();
			}
		}, Math.max(pollIntervalMs, 100));
		predecessorTimer.unref?.();
	};

	const startComsEndpoint = async (): Promise<void> => {
		if (options.skipComsServer) return;
		socketPath = join(tmpdir(), `bs-cmd-${randomUUID().slice(0, 12)}.sock`);
		server = createServer((conn: Socket) => {
			let buf = "";
			const safeWrite = (payload: string) => {
				if (conn.destroyed || !conn.writable) return;
				try { conn.write(payload, () => { /* ignore EPIPE if client closed */ }); } catch { /* ignore */ }
			};
			conn.on("error", () => { /* peer closed connection */ });
			conn.on("data", chunk => {
				buf += chunk.toString("utf8");
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.trim()) continue;
					try {
						const msg = JSON.parse(line) as { type?: string; msg_id?: string; sender_session?: string; prompt?: string };
						if (msg.type === "ping") {
							safeWrite(JSON.stringify({ type: "pong" }) + "\n");
						} else if (msg.type === "prompt" && typeof msg.prompt === "string") {
							safeWrite(JSON.stringify({ type: "ack", msg_id: msg.msg_id ?? "" }) + "\n");
							if (msg.prompt.startsWith(`bootstrap-cancel:${config.token}:${config.instance_id}`)) {
								const reason = msg.prompt.split("\n").slice(1).join("\n").trim() || "Cancelled";
								if (!started && !completed) {
									recordCancelled(reason);
								} else if (completed && parksBetweenRevisions && ownLoop(config) && delivered && !holdForAttention) {
									const loop = ownLoop(config)!;
									const nextAttempt = attemptNumber(config.attempt_id) + 1;
									if (attemptAuthorized(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt)) {
										const next = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt) };
										recordCancelled(reason, undefined, false, next);
									}
								}
							} else if (released && (inboundSources.length > 0 || (parksBetweenRevisions && ownLoop(config) !== undefined))) {
								void tryAdmitInboundMessage({ sender_session: msg.sender_session, content: msg.prompt });
							}
						}
					} catch { /* ignore malformed frame */ }
				}
			});
		});
		await new Promise<void>((resolveBind, rejectBind) => {
			server!.once("error", rejectBind);
			server!.listen(socketPath, () => {
				server!.off("error", rejectBind);
				resolveBind();
			});
		});
		const agentsDir = join(config.coms_dir, "projects", config.coms_project, "agents");
		mkdirSync(agentsDir, { recursive: true });
		registryPath = join(agentsDir, `${config.instance_id}.json`);
		atomicJson(registryPath, {
			pid: process.pid,
			name: config.instance_id,
			session_id: sessionId,
			endpoint: socketPath,
			cwd: config.project_cwd,
			model: "(none)",
		});
	};

	const start = async () => {
		try {
			await startComsEndpoint();
			const ready: WorkerReady = {
				version: 1,
				task_id: config.task_id,
				token: config.token,
				instance_id: config.instance_id,
				pid: process.pid,
				session_id: sessionId,
				name: config.instance_id,
				endpoint: socketPath,
				model: "(none)",
				...(processStartTime(process.pid) ? { start_time: processStartTime(process.pid) } : {}),
				...(caps.launch_mode === "host_terminal" ? resolveReadyHostMetadata(config, env) : {}),
			};
			atomicJson(readyPath(config.session_dir, config.instance_id), ready);
			heartbeat();

			const deadline = Date.now() + config.ready_timeout_ms;
			while (!released) {
				if (options.holdRelease) await options.holdRelease;
				if (existsSync(join(config.session_dir, "abort.json"))) {
					throw new Error("Dispatcher aborted the bootstrap run");
				}
				const releasePath = join(config.session_dir, "release.json");
				const managed = isManagedWorker(config);
				// Check release.json before preCancel so a restarted post-release runner reaches .pgid.json
				// orphan handling; when release.json is present, release validation errors win over pending cancel.
				if (managed ? pathEntryExists(releasePath) : existsSync(releasePath)) {
					if (managed) {
						authoritativeBrief = verifyFactoryReleaseAuthority(config);
						requireManagedTaskInput(config, authoritativeBrief);
					} else {
						const rel = readJson<{ task_id: string; token: string; factory_managed?: unknown }>(releasePath);
						if (rel.task_id !== config.task_id || rel.token !== config.token) throw new Error("Invalid bootstrap release token");
						if (rel.factory_managed !== undefined) throw new Error("Contradictory release marker: factory_managed metadata on standalone run");
						verifyStandaloneTaskInput(config);
					}
					released = true;
					break;
				}
				const preCancel = readCancellation();
				if (preCancel.error) {
					failClosedCancelError(preCancel.error);
					return;
				}
				if (preCancel.cancelled) {
					recordCancelled(preCancel.reason ?? "Cancelled before release");
					return;
				}
				if (Date.now() >= deadline) throw new Error("Dispatcher did not release the bootstrap readiness barrier");
				await delay(pollIntervalMs);
			}

			// Restart / already settled checks: restore latest review-loop attempt before inspecting durable state.
			if (config.review_plan) {
				const latest = latestReviewAttempt({
					dir: config.session_dir,
					runId: config.task_id,
					plan: config.review_plan,
					instance: config.instance_id,
					node: config.node_id,
					predecessor: config.predecessor,
				});
				if (latest.number > 1 || (latest.sourceAttempt !== undefined && latest.sourceAttempt !== 1)) {
					config = {
						...config,
						attempt_id: attemptKey(config.review_plan, config.instance_id, latest.number),
						predecessor: latest.source,
						predecessor_attempt: latest.sourceAttempt,
					};
				}
			}
			const priorPath = resultPath(config.session_dir, activeKey(config));
			if (existsSync(priorPath)) {
				const prior = parseCompletion(readJson<unknown>(priorPath), ownExpectation(config));
				completed = true;
				const loop = ownLoop(config);
				if (!loop || !parksBetweenRevisions) {
					settleNow();
					return;
				}
				delivered = deliverySettled(config, prior);
				const finalized = Boolean(readFinalization(config.session_dir, config.task_id, loop, config.instance_id))
					|| Boolean(readFinalization(config.session_dir, config.task_id, loop, loop.reviewer));
				if (config.write_paths?.length && existsSync(ownershipPath(config.session_dir, config.instance_id))) {
					try {
						const existingOwn = parseOwnershipRecord(readJson<unknown>(ownershipPath(config.session_dir, config.instance_id)), ownershipExpectation(config));
						if (existingOwn.state === "admitted") ownershipAdmitted = true;
					} catch { /* retain unusable ownership record */ }
				}
				// Without settled delivery a restarted runner cannot re-park for revisions.
				// Exit so a rejected review surfaces the dead feedback edge instead of waiting indefinitely.
				if (finalized || !delivered) {
					if (finalized && ownershipAdmitted) persistOwnership("released");
					heartbeat();
					settleNow();
					return;
				}
				heartbeat();
			}
			if (!completed) {
				const existingPgFile = commandProcessGroupPath(config.session_dir, activeKey(config));
				let hadLiveOrphanOnRestart = false;
				let priorPgRecord: CommandProcessGroupRecord | undefined;
				if (pathEntryExists(existingPgFile)) {
					try {
						priorPgRecord = parseCommandProcessGroupRecord(
							readRegularJsonNoSymlink<unknown>(existingPgFile, `${labelLower} process group record`),
							ownExpectation(config),
						);
					} catch (error) {
						const reason = `unusable process group record on restart: ${errorMessage(error)}`;
						if (hasLocalCheckout) {
							try {
								holdCheckoutObservationForUnusableProcessGroup({
									projectCwd: config.project_cwd,
									sessionDir: config.session_dir,
									runId: config.task_id,
									nodeId: config.node_id,
									instanceId: config.instance_id,
									attemptId: config.attempt_id ?? config.instance_id,
									cooperationGroup: nodeCooperationGroup(config),
								});
							} catch { /* unreadable registry fails closed */ }
						}
						endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason, undefined, config, { writerMaySurvive: true });
						return;
					}
					if (caps.launch_mode === "headless_process") {
						const prior = { ...priorPgRecord, launch_mode: caps.launch_mode };
						hadLiveOrphanOnRestart = executionState(prior) === "live";
						if (!await stopExecution(prior, config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS, killPg)) {
							const reason = `${labelLower} descendants could not be verified stopped after restart`;
							if (hasLocalCheckout) {
								try {
									holdCheckoutObservationForSurvivingProcessGroup({
										projectCwd: config.project_cwd,
										sessionDir: config.session_dir,
										runId: config.task_id,
										nodeId: config.node_id,
										instanceId: config.instance_id,
										attemptId: config.attempt_id ?? config.instance_id,
										processGroupId: priorPgRecord.pgid,
										processGroupStartTime: priorPgRecord.start_time,
										cooperationGroup: nodeCooperationGroup(config),
									});
								} catch { /* unreadable registry fails closed */ }
							}
							endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason, undefined, config, { writerMaySurvive: true });
							return;
						}
					} else if (pgAlive(priorPgRecord.pgid, priorPgRecord.start_time)) {
						hadLiveOrphanOnRestart = true;
						const killed = await killPg(priorPgRecord.pgid, config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS, priorPgRecord.start_time);
						if (!killed || pgAlive(priorPgRecord.pgid, priorPgRecord.start_time)) {
							const reason = `restarted ${labelLower} node found live orphaned process group ${priorPgRecord.pgid} and could not confirm termination`;
							if (hasLocalCheckout) {
								try {
									holdCheckoutObservationForSurvivingProcessGroup({
										projectCwd: config.project_cwd,
										sessionDir: config.session_dir,
										runId: config.task_id,
										nodeId: config.node_id,
										instanceId: config.instance_id,
										attemptId: config.attempt_id ?? config.instance_id,
										processGroupId: priorPgRecord.pgid,
										processGroupStartTime: priorPgRecord.start_time,
										cooperationGroup: nodeCooperationGroup(config),
									});
								} catch { /* unreadable registry fails closed */ }
							}
							endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason, undefined, config, { writerMaySurvive: true });
							return;
						}
					}
				}
				const existingDisp = dispositionPath(config.session_dir, activeKey(config));
				if (existsSync(existingDisp) || (config.review_plan && existsSync(errorFile()))) {
					settleReviewDisposition(config, existingDisp);
					// Like the agent worker, leave the saved disposition and ownership untouched on restart.
					completed = true;
					holdForAttention = true;
					settleNow();
					return;
				}
				const postCancel = readCancellation();
				if (postCancel.error) {
					failClosedCancelError(postCancel.error);
					return;
				}
				if (postCancel.cancelled) {
					const baseReason = postCancel.reason ?? "Run or node cancelled";
					const cancelReason = hadLiveOrphanOnRestart
						? `${baseReason} (stopped orphaned ${labelLower} process group; prior side effects could not be undone)`
						: baseReason;
					recordCancelled(cancelReason);
					return;
				}
				if (priorPgRecord) {
					const reason = `${labelLower} process group ${priorPgRecord.pgid} was already started before this ${labelLower} node restarted; the ${labelLower} is not re-run automatically`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], `${label} node restarted after spawning its ${labelLower}`);
					return;
				}

				const attemptNum = attemptNumber(config.attempt_id);
				const isJoinRestart = inboundSources.length > 1 && attemptNum === 1;
				const hasSingleClaim = !isJoinRestart && (inboundSources.length >= 1 || (attemptNum > 1 && Boolean(config.predecessor)));
				if (isJoinRestart && existsSync(handoffClaimPath(config.session_dir, activeKey(config)))) {
					const claim = parseJoinHandoffClaim(readJson<unknown>(handoffClaimPath(config.session_dir, activeKey(config))));
					const reason = `join handoffs (${claim.handoff_ids.join(", ")}) were accepted but no result was recorded before this ${labelLower} node restarted; the ${labelLower} is not re-run automatically`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], `${label} node restarted after accepting its task`);
					return;
				}
				if (hasSingleClaim && existsSync(handoffClaimPath(config.session_dir, activeKey(config), handoffSourceScope(config)))) {
					const reason = `handoff from ${predecessorNode(config)} was accepted but no result was recorded before this ${labelLower} node restarted; the ${labelLower} is not re-run automatically`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], `${label} node restarted after accepting its task`);
					return;
				}
			}

			heartbeatTimer = setInterval(() => heartbeat(), 1000);
			heartbeatTimer.unref?.();
			cancelTimer = scheduleIdlePoll("cancel", () => {
				if (completed) {
					const loop = ownLoop(config);
					if (!loop || !parksBetweenRevisions || !delivered || holdForAttention) return;
					try {
						let finalization = readFinalization(config.session_dir, config.task_id, loop, config.instance_id);
						if (!finalization) {
							const nextAttempt = attemptNumber(config.attempt_id) + 1;
							if (attemptAuthorized(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt)) {
								const next = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt) };
								const cancel = readCancellation(next);
								if (cancel.error) { failClosedCancelError(cancel.error, undefined, next); return; }
								if (cancel.cancelled) {
									recordCancelled(cancel.reason ?? "Run or node cancelled", undefined, false, next);
									return;
								}
								if (loop.reviewer === config.instance_id) {
									settleReviewDisposition(next, dispositionPath(config.session_dir, activeKey(next)));
									finalization = readFinalization(config.session_dir, config.task_id, loop, config.instance_id);
								}
							}
						}
						if (finalization) {
							if (config.attempt_id !== finalization.attempt_id) {
								config = { ...config, attempt_id: finalization.attempt_id };
								startedAt = activityAt = undefined;
							}
							if (ownershipAdmitted) persistOwnership("released");
							heartbeat();
							settleNow();
						}
					} catch (error) {
						recordFailure(errorMessage(error));
						settleNow();
					}
					return;
				}
				if (started || holdForAttention) return;
				const ownDisposition = dispositionPath(config.session_dir, activeKey(config));
				if (existsSync(ownDisposition)) {
					attachCheckoutWaitDiagnostic();
					settleReviewDisposition(config, ownDisposition);
					releaseOwnershipForDisposition(ownDisposition);
					completed = true;
					holdForAttention = true;
					heartbeat();
					settleNow();
					return;
				}
				const cancel = readCancellation();
				if (cancel.error) {
					failClosedCancelError(cancel.error);
					return;
				}
				if (cancel.cancelled) {
					recordCancelled(cancel.reason ?? "Run or node cancelled");
				}
			}, pollIntervalMs);
			cancelTimer.unref?.();

			const scanPendingOffers = async () => {
				if (!released || stopped || holdForAttention || !config.handoff_protocol) return;
				const loop = ownLoop(config);
				const parkedReload = completed && Boolean(parksBetweenRevisions && loop) && delivered;
				if (!parkedReload && (completed || started)) return;
				let incoming = config;
				let revising = false;
				let sources = inboundSources;
				if (parkedReload && loop) {
					const nextAttempt = attemptNumber(config.attempt_id) + 1;
					if (readFinalization(config.session_dir, config.task_id, loop, config.instance_id)
						|| readFinalization(config.session_dir, config.task_id, loop, loop.reviewer)) return;
					if (!attemptAuthorized(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt)) return;
					revising = true;
					incoming = {
						...config,
						attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt),
						...revisionSourceForAttempt(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt, config.predecessor),
					};
					if (!incoming.predecessor) return;
					sources = [incoming.predecessor];
				} else if (sources.length === 0) {
					return;
				}
				const scan = findPendingReleaseOffer(incoming, sources, { revising });
				if (scan.status === "wake" || scan.status === "mismatch") {
					const failed = isOfferResultFailure(incoming, scan.offer);
					await tryAdmitInboundMessage({
						content: handoffNotification({ ...incoming, instance_id: scan.sourceInstanceId }, scan.offer, scan.offer.result_path, failed),
						ignoreSender: true,
					});
				} else if (scan.status === "corrupt") {
					const reason = scan.isJoin
						? `Handoff rejected from ${sourceNode(incoming, scan.sourceInstanceId)}: ${scan.reason}`
						: scan.reason;
					try {
						recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "offer", severity: "integrity", reason }, scan.sourceInstanceId);
					} catch { /* ignore */ }
					if (scan.isJoin) {
						endWithoutExecuting("needs_attention", reason, [{ node_id: sourceNode(incoming, scan.sourceInstanceId), state: "needs_attention", reason }], "Handoff validation failed", undefined, incoming);
					} else {
						if (revising) config = incoming;
						recordFailure(`Handoff rejected: ${reason}`, incoming);
						completed = true;
						heartbeat(incoming);
						settleNow();
					}
				}
			};

			if (inboundSources.length === 0) {
				const startRoot = () => {
					if (completed || started || holdForAttention) return;
					try {
						if (!tryAdmitOwnership()) {
							startOwnershipPoll(startRoot);
							return;
						}
						void executeAdmittedInvocation().catch(error => {
							failClosedCancelError(`${label} node execution failed: ${errorMessage(error)}`);
						});
					} catch (error) {
						failClosedCancelError(`${label} node root start failed: ${errorMessage(error)}`);
					}
				};
				if (options.skipComsServer) {
					// Wait for explicit beforeStart() in runFixture, mirroring workerFromConfig.
					await scanPendingOffers();
					return;
				}
				startRoot();
				await scanPendingOffers();
			} else {
				startPredecessorWatcher();
				await scanPendingOffers();
			}
		} catch (error) {
			recordFailure(errorMessage(error));
			completed = true;
			settleNow();
		}
	};

	const beforeStart = async (event: { systemPrompt?: string; messageType?: string; message?: { customType?: string; details?: { sender_session?: string }; content?: string } } = {}) => {
		const parkedRevision = completed && Boolean(parksBetweenRevisions && ownLoop(config)) && delivered && !holdForAttention;
		if ((completed && !parkedRevision) || !released) return;
		if (!parkedRevision && inboundSources.length === 0) {
			if (!started && !holdForAttention) {
				try {
					if (!tryAdmitOwnership()) {
						startOwnershipPoll(() => void beforeStart());
						return;
					}
					await executeAdmittedInvocation();
				} catch (error) {
					failClosedCancelError(`${label} node execution failed: ${errorMessage(error)}`);
				}
			}
			return;
		}
		if (event.messageType === "custom" && event.message?.customType === "coms-inbound" && typeof event.message.content === "string") {
			await tryAdmitInboundMessage({ sender_session: event.message.details?.sender_session, content: event.message.content });
		}
	};

	const shutdown = async (reason: "quit" | "reload" = "reload") => {
		if (activeShutdownPromise) return activeShutdownPromise;
		activeShutdownPromise = (async () => {
			if (stopped) return;
			stopped = true;
			checkoutWaitAbort?.abort();
			stopTimers();
			if (activeChildPgid) {
				const graceMs = config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS;
				const killed = activeExecution?.launch_mode === "headless_process"
					? await stopExecution(activeExecution, graceMs, killPg)
					: await killPg(activeChildPgid, graceMs, activeChildPgStartTime);
				if (!killed && !completed) {
					failClosedCancelError(`Shutdown could not confirm termination of process group ${activeChildPgid}`);
				}
			}
			if (reason === "quit") {
				try {
					const ready = readJson<WorkerReady>(readyPath(config.session_dir, config.instance_id));
					atomicJson(readyPath(config.session_dir, config.instance_id), { ...ready, pid: 2147483646 });
				} catch { /* ignore */ }
			}
			closeComsServer();
		})();
		return activeShutdownPromise;
	};

	return {
		config,
		adapter,
		capabilities: caps,
		sent,
		start,
		beforeStart,
		shutdown,
		vanish: () => {
			if (stopped) return;
			stopped = true;
			checkoutWaitAbort?.abort();
			stopTimers();
			closeComsServer();
			try {
				const ready = readJson<WorkerReady>(readyPath(config.session_dir, config.instance_id));
				atomicJson(readyPath(config.session_dir, config.instance_id), { ...ready, pid: 2147483646 });
			} catch { /* ignore */ }
		},
		waitUntilSettled: () => settledPromise,
		getActivePgid: () => activeChildPgid,
	};
}

export async function runNodeRunnerCli(
	configPath: string,
	options: NodeRunnerDriverOptions = {},
	adapters: NodeRunnerAdapterRegistry = DEFAULT_NODE_RUNNER_ADAPTERS,
): Promise<void> {
	const driver = createNodeRunnerDriver(configPath, options, adapters);
	const handleSignal = () => {
		void driver.shutdown("quit").finally(() => process.exit(1));
	};
	process.on("SIGTERM", handleSignal);
	process.on("SIGINT", handleSignal);
	process.on("SIGHUP", handleSignal);
	await driver.start();
	await driver.waitUntilSettled();
}

const isDirectEntry = (() => {
	const script = process.argv[1];
	if (!script) return false;
	try { return import.meta.url === pathToFileURL(resolve(script)).href; }
	catch { return false; }
})();

if (isDirectEntry) {
	const flagIdx = process.argv.indexOf("--bootstrap-worker-config");
	const configPath = flagIdx >= 0 ? process.argv[flagIdx + 1] : undefined;
	if (!configPath) {
		console.error("Usage: node-runner.ts --bootstrap-worker-config <config.json>");
		process.exit(2);
	}
	await runNodeRunnerCli(configPath);
}
