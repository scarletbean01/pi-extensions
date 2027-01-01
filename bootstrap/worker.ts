/** Child-only extension: bind the exact persona, acknowledge readiness, and persist/route results. */
import { attemptAuthorized, attemptKey, attemptNumber, claimLoopMemberSuccession, commitEscalation, deadLoopMembers, finalizeMemberAfterDecision, finalizeReview, isFallbackInstance, readEscalation, readFinalization, reserveRevision, revisionCapacity, revisionExhaustionReason, revisionSourceForAttempt, reviewLoopFor, reviewRoutes, reviewVerdict, settleReviewFailure, updateEscalation } from "./review-loop.ts";
import { evaluateEscalationFailureOffer } from "./handoff.ts";
import { sanitizeOperatorText } from "../factory/viewer/sanitize.ts";
import { readNodeSuccessions, successionGroupSettled, updateNodeSuccession } from "./succession-store.ts";
import { collectLadderAttempts, evaluateBuilderRejectionStep, ladderFinalPath, loadLoopReviewHistory, loopAllowsStandingPartial, readNodeCancelCause, readRootWorkerConfigSafe, resolveLadderNodeSpeaker, workerLadderNextStep, writeBuilderLadderFinalFromReview, writeLadderFinal } from "./ladder-state.ts";
import { resolveBuilderAttemptRecord, resolveLadderRootInstance } from "./ladder-speaker.ts";
import { formatLadderAttemptHistory, SHARED_CHECKOUT_REWRITE_NOTE } from "./model-ladder.ts";
import { parseStructuredFindings, validateStructuredReviewResult } from "./structured-review.ts";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ExtensionToolContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { modelMatches } from "./model-utils.ts";
import { classifyModelFailure, modelFailureLabel, type ModelFailureCause } from "./model-failure.ts";
import { piHarnessDocs, piHarnessModel } from "./pi-harness-docs.mjs";
import { resultFields } from "./schemas.ts";
import {
	activeKey, admission, admissionForEdge, deliverySettled, evaluateDependentWait, evaluateJoinAdmission, evaluateSinglePredecessorStatus, executionOf,
	findStalledOwnershipHolders, graphAncestors, graphPredecessors, handoffOwnershipWait,
	humanWait, ladderAncestorInstances, isCorruptDbError, isManagedWorker, isOfferResultFailure, isTransientDbError, latestUpstreamProgress, ownExpectation,
	ownershipExpectation, ownLoop, predecessorExpectation, predecessorKey, predecessorNode, predecessorRecord, processState,
	progressTimestamp, readInstanceProgress, readUpstreamProgress, requireManagedTaskInput as sharedRequireManagedTaskInput, resolveReadyHostMetadata, resolveSourceInfo, sourceExpectation,
	sourceKey, sourceNode, sourceRecord, verifyFactoryReleaseAuthority, verifyTaskInputConstraints,
} from "./node-admission.ts";
import { decideAdmission, effectiveDependencyPolicy, executionFromResult, type AdmissionDecision, type CauseRef, type DispositionState, type ExecutionState, type NodeExecution } from "./outcomes.ts";
import { awaitDirection, createRequest, directionProcess, findOpenRequest, inTransaction, openRequestDatabase, readDecisionDirection, recordDirectionDelivery, setReceiverWaiting, terminateNodeRequests, verifyManagedBoundReviewPlan, type DirectionReceiver } from "./factory-requests.ts";
import { recordReviewedBuilderAttempt, requireReviewedBuilderAttempt, resolveIncomingBuilderAttempt, reviewMemberAttempt, reviewMemberInputAttempt } from "./review-pairing.ts";
import { captureLaneSnapshot, evaluateDecisionApprovalRiskLane, laneBeforePath, prepareLaneSnapshot, recordLaneObservationError, writePreparedLaneSnapshot } from "./lanes.ts";
import type { SnapshotFileCacheEntry, SnapshotOptions } from "./snapshot.ts";
import { blockingWriteScopeFailure, captureWriteScopeBefore, persistPreparedWriteScope, prepareWriteScopeCompletion, recordWriteScopeOnAttemptEnd, settleWriteScopeOnAbnormalEnd, writeScopeModeOf, type PreparedWriteScopeCompletion } from "./write-scope.ts";
import { requiredChecksOf, upstreamRequiredChecks, verifyEvidence } from "./evidence.ts";
import { acquireCheckoutObservation, checkoutObservationModeFor, nodeCooperationGroup, releaseCheckoutObservationAttempt, releaseCheckoutObservationGroup, riskLaneCheckoutPrerequisites, type CheckoutObservationLease } from "./checkout-observation.ts";
import { inspectFactoryReleaseState, isFactoryTaskId, resolveCheckoutIdentity } from "./factory-evidence.ts";
import {
	assertNoSymlinkPath, atomicJson, BOOTSTRAP_LAUNCH_COMMAND, collaborationModeOf, completionRecord, delay, dependencyPolicyOf, dispositionPath, dispositionRecord, errorMessage, expectedResultVersion, factoryRunPath, failurePolicyOf, inboundEdgesOf, isBootstrapLockTimeout, isRecord, nodeIdentity, parseCompletion, parseDisposition, parseWorkerConfig, parseWorkerReady, pathEntryExists, processStartTime, publishExclusive, readJson, readRegularJsonNoSymlink, readyPath, resultPath, unknownAllowedSkills,
	type BootstrapResult, type Disposition, type EdgeDeliveryState, type WorkerCompletion, type WorkerConfig, type WorkerReady,
} from "./session-store.ts";
import { createHost, defaultHostExec, type HostExecutor } from "./host.ts";
import {
	appendCancellationDiagnostic, claimOutcome, DEFAULT_CANCEL_GRACE_MS, DEFAULT_DEPENDENCY_WAIT_MS, HEARTBEAT_STALE_MS, readCancelRecordSafe, readOutcomeClaimSafe, readRunCancelRecordSafe, writeCancelRecord, type CancelIdentity, type ProgressSnapshot,
} from "./cancellation.ts";
import {
	enrichArtifactsWithProvenance, formatAuthoritativeBriefWithMeta, formatPeerDataSection, parseTaskInput, readBoundedInput, readUpstreamIndex, resolvedOutboundEdges, resultHash, sha256Text, taskInputPath, truncateUtf8, upsertUpstreamIndex,
	validateArtifactHashes, validateOutputContract, validateUpstreamAdmission,
	type TaskInputRecord, type UpstreamIndex,
} from "./contracts.ts";
import { claimHandoff, claimJoinHandoff, claimNodeSuccessionOffer, evaluateHandoff, evaluateJoinHandoff, evaluateNodeSuccessionOffer, findPendingReleaseOffer, handoffClaimPath, handoffId, handoffNotification, handoffOfferPath, handoffSourceScope, hasAnyHandoffClaim, inputDigest, isJoinClaim, isLegacyClaim, latestReviewAttempt, nodeSuccessionNotification, offerMismatch, parseHandoffClaim, parseHandoffOffer, parseJoinHandoffClaim, parseNotification, parsePaneWakeLine, offerHandoff, recordHandoffRejection, recordHandoffTransportOutcome, sendViaUnixComs, validateOfferIdentity, type HandoffOffer, type RejectionKind } from "./handoff.ts";
import { resolveComsDeliveryWithFallback, tryPaneWake } from "./pane-wake.ts";
import {
	beginVerificationCheck, evaluateNodeVerification, finishVerificationCheck, runVerificationCommand,
	type StartedVerificationCheck,
} from "./verification.ts";
import {
	claimPendingSteeringNotes, formatSteeringNotesBlock, hasPendingSteeringNotesForAttempt, type SteeringDeliveryMode, type SteeringNoteRecord,
} from "./steering.ts";
import {
	evaluateOwnershipDependencies, ownershipPath, ownershipRecord, parseOwnershipRecord, publishFailFast, readFailFast,
	type OwnershipState,
} from "./ownership.ts";
import { createAttemptUsageAccumulator } from "./usage.ts";

function looksLikeResult(input: unknown): boolean {
	const value = input as { status?: unknown; summary?: unknown; detail?: unknown } | undefined;
	return !!value && ["success", "partial", "failure"].includes(value.status as string)
		&& typeof value.summary === "string" && value.summary.length > 0
		&& (value.detail === undefined || typeof value.detail === "string");
}

/** The identities the model is told it runs under. Version 1 configurations predate nodes and attempts. */
const identityLine = (config: WorkerConfig) => `Run: ${config.task_id}. ${config.version === 1 ? "" : `Node: ${config.node_id}. `}Persona: ${config.persona_name}. ${config.attempt_id ? `Attempt: ${config.attempt_id}. ` : ""}Instance: ${config.instance_id}.`;
const taskPrompt = (config: WorkerConfig) =>
	`${identityLine(config)}\nBegin your assigned task now. When finished, call bootstrap_complete with your structured result.`;

function executionModeLine(config: WorkerConfig): string {
	const mode = collaborationModeOf(config);
	const workspaceNote = "Workspace: shared_cwd (path declarations and active tool lists are an advisory scheduling contract, not a filesystem sandbox).";
	if (mode === "independent") {
		return `Execution mode: independent (unsolicited peer task activation via Coms is disabled; complete your own assignment via bootstrap_complete). ${workspaceNote}`;
	}
	if (mode === "collaborative") {
		return `Execution mode: collaborative (explicitly opted in). ${workspaceNote}`;
	}
	return `Execution mode: legacy (retains existing peer messaging behavior; migrate to persona/node_id plans for independent mode). ${workspaceNote}`;
}

function staticExecutionContract(config: WorkerConfig): string {
	const mode = collaborationModeOf(config);
	const lines = [
		"## Bootstrap execution contract",
		executionModeLine(config),
		"Attempt status: success: all required assignment criteria are met; partial: usable work was delivered, non-mandatory criteria are unmet, and a dependent requiring success will not start; failure: no usable result was produced or a mandatory criterion failed.",
		"Call bootstrap_complete exactly once per assigned attempt with status, summary, and optional detail/outputs/artifacts/metrics/warnings/next_steps.",
		"Call bootstrap_complete on its own as a separate step, not alongside other tool calls.",
		"That tool persists your result and routes downstream handoffs automatically.",
	];
	if (mode !== "independent") {
		lines.push(
			"Do not manually forward results or wait via coms_await.",
			"The Coms API is request/response: coms_send({target,prompt}); coms_await({msg_id}).",
			"Do not call coms_send({recipient,message}) or coms_await({sender}).",
		);
	}
	lines.push(
		"If a tool error or blocker prevents completion and you can still act, call bootstrap_complete with partial or failure as defined above. Unexpected Agent termination is recorded externally.",
		"After calling bootstrap_complete for an attempt, do not start more work until a new attempt is assigned or the session ends.",
	);
	return lines.join("\n");
}

type WorkerContext = Pick<ExtensionContext, "abort" | "shutdown" | "ui">;
type WorkerMessageBlock = { type: "text"; text: string; textSignature?: string } | { type: "image"; data: string; mimeType: string };
type WorkerMessageContent = string | WorkerMessageBlock[];
type WorkerInboundMessage = { customType: string; content: WorkerMessageContent; display?: boolean; details?: Record<string, unknown> };

export interface WorkerExtensionOptions {
	tryPaneWake?: typeof tryPaneWake;
	createHost?: typeof createHost;
	hostExec?: HostExecutor;
	env?: NodeJS.ProcessEnv;
	/** Test-only barrier awaited inside the pre-release loop before checking `release.json`. */
	holdRelease?: Promise<void>;
	/** Test-only steering lock wait override in ms. */
	steeringLockWaitMs?: number;
	/** Test-only snapshot options for write-scope observation. */
	snapshotOptions?: SnapshotOptions;
}

export default function (pi: ExtensionAPI, options: WorkerExtensionOptions = {}) {
	const injectedPaneWake = typeof options?.tryPaneWake === "function" ? options.tryPaneWake : undefined;
	const hostFactory = options?.createHost ?? createHost;
	const hostExec = options?.hostExec ?? defaultHostExec;
	const hostEnv = options?.env;
	pi.registerFlag("bootstrap-worker-config", { description: "Bootstrap child launch configuration", type: "string" });
	pi.registerFlag("allowed-skills", { description: "Comma-separated skill names to advertise, or none", type: "string" });
	let config: WorkerConfig | undefined;
	const setWorkerConfig = (next: WorkerConfig): WorkerConfig => { config = next; return next; };
	const clearWorkerConfig = () => { config = undefined; };
	const currentWorkerConfig = () => config;
	let staticTopology: { inbound: string[]; outbound: string[] } | undefined;
	let ownComsIdentity: { session_id: string; endpoint: string } | undefined;
	let registeredDirectionConflict = false;
	let authoritativeBrief: { taskId: string; text: string; digest: string } | undefined;
	let released = false;
	let initialized = false;
	let allowedSkillNames: Set<string> | undefined;
	let completing = false;
	let completionSettled: Promise<void> | undefined;
	let completionRequested = false;
	let completed = false;
	/** An accepted task has no result and will not be replayed: nothing may start for this attempt. */
	let holdForAttention = false;
	let delivered = false;
	let started = false;
	let admitted = false;
	/** Start of the currently open human wait, if any. */
	let waitingForHumanSince: number | undefined;
	let directionReady: WorkerReady | undefined;
	let pendingDirectionId: string | undefined;
	let directionResult: { requestId: string; toolCallId: string; attemptKey: string; receiver: DirectionReceiver } | undefined;
	/** Close this node's open direction request when it ends without a successful result; a dead attempt must not look like it will continue. */
	const closeOpenRequests = (cfg: WorkerConfig | undefined, reason: "cancelled" | "failed") => {
		if (!cfg?.intervention || !cfg.factory_managed) return;
		try {
			const db = openRequestDatabase(cfg.factory_managed.state_db_path);
			try { inTransaction(db, () => terminateNodeRequests(db, cfg.factory_managed!.attempt_id, cfg.node_id, reason)); } finally { db.close(); }
		} catch { /* factory storage unavailable: settlement closes it later */ }
	};
	let ownershipAdmitted = false;
	let startupSeen = false;
	/** A specific failure was already recorded; shutdown must not replace it with a generic one. */
	let failureRecorded = false;
	/** This instance belongs to a replacement session (/new, /resume, /fork): not a bootstrap worker any more. */
	let detached = false;
	let cancelAborted = false;
	let predecessorTimer: ReturnType<typeof setInterval> | undefined;
	let ownershipTimer: ReturnType<typeof setInterval> | undefined;
	const joinWakeSources = new Set<string>();
	let queuedHandoffWake: "queued" | "grace_elapsed" | undefined;
	let failFastTimer: ReturnType<typeof setInterval> | undefined;
	let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
	let cancelTimer: ReturnType<typeof setInterval> | undefined;
	let steeringTimer: ReturnType<typeof setInterval> | undefined;
	let inBeforeAgentStart = false;
	let handoffRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let handoffRetryAttempts = 0;
	let transientWaitSince: number | undefined;
	let activeCtx: WorkerContext | undefined;
	/** Toolset before bootstrap restricted it, restored if this runtime is ever reused for a replacement session. */
	let originalTools: string[] | undefined;
	let parkedTools: string[] | undefined;
	let startingHandoffId: string | undefined;
	let preReleaseAbortInFlight = false;
	const deferredHandoffs = new Map<string, Parameters<ExtensionAPI["sendMessage"]>[0]>();
	const claimedHandoffIds = new Set<string>();
	const claimedHandoffMsgIds = new Set<string>();
	/** Attempt key for which we already issued our single bounded completion reminder before settling. */
	let completionReminderAttempt: string | undefined;
	/** Last observed model/tool activity: a heartbeat proves only a live event loop, this proves progress. */
	let activityAt: number | undefined;
	/** Start of the attempt's execution clock, shifted forward by completed human waits. */
	let startedAt: number | undefined;
	/** Immutable timestamp of the worker's first admission across waits, revisions, and reloads. */
	let firstAdmittedAt: number | undefined;
	let currentModel: string | undefined;
	const attemptUsage = createAttemptUsageAccumulator();
	let failureTrace: ({ key: string; last_response?: string; provider_error?: string }) | undefined;
	let settledModelEvidence: { key: string; cause: ModelFailureCause } | undefined;
	const pendingChecks = new Map<string, StartedVerificationCheck>();
	let writeScopeBeforeKey: string | undefined;
	let checkoutObservationLease: CheckoutObservationLease | undefined;
	let checkoutAdmitted = false;
	let checkoutObservationKey: string | undefined;
	let checkoutWaitAbort: AbortController | undefined;
	let checkoutWaitStartedAt: number | undefined;
	let checkoutWaitDiagnostic: string | undefined;
	const checkoutObservationError = () => checkoutObservationLease
		? checkoutObservationLease.observationError()
		: "Checkout observation lease was lost during the Attempt";
	const writeScopeHashCache = new Map<string, SnapshotFileCacheEntry>();
	const markActivity = () => {
		const now = Date.now();
		if (!config || !released || waitingForHumanSince !== undefined || activityAt === now) return;
		activityAt = now;
		// A writer's or graph-loop member's useful activity must be visible even between heartbeat ticks.
		if (started && !completed && (config.write_paths?.length || (config.topology === "graph" && ownLoop(config)))) writeProgress();
	};
	for (const event of ["turn_start", "tool_execution_start"] as const) pi.on(event as any, async () => { markActivity(); });
	const isHandoffInbound = (message: { customType?: unknown } | undefined): boolean =>
		message?.customType === "coms-inbound" || message?.customType === "bootstrap-pane-wake";
	const normalizeInboundMessage = (message: unknown): WorkerInboundMessage | undefined => {
		if (!isRecord(message) || typeof message.customType !== "string" || (typeof message.content !== "string" && !Array.isArray(message.content))) return undefined;
		return {
			customType: message.customType,
			content: message.content as WorkerMessageContent,
			...(typeof message.display === "boolean" ? { display: message.display } : {}),
			...(isRecord(message.details) ? { details: message.details } : {}),
		};
	};
	const unseenPollSteering = new Map<string, SteeringNoteRecord>();
	const unseenSteerPath = (cfg: WorkerConfig) => join(cfg.session_dir, `${activeKey(cfg)}.unseen-steer.json`);
	const persistUnseenPollSteering = (cfg: WorkerConfig) => {
		try {
			const path = unseenSteerPath(cfg);
			if (unseenPollSteering.size === 0) {
				rmSync(path, { force: true });
				return;
			}
			const notes = [...unseenPollSteering.values()].sort((a, b) => (a.seq - b.seq) || a.note_id.localeCompare(b.note_id));
			atomicJson(path, {
				version: 1,
				task_id: cfg.task_id,
				attempt_id: cfg.attempt_id ?? cfg.instance_id,
				notes,
			});
		} catch { /* best effort when session storage is unavailable */ }
	};
	const addUnseenPollSteering = (cfg: WorkerConfig, notes: readonly SteeringNoteRecord[]) => {
		if (notes.length === 0) return;
		for (const note of notes) unseenPollSteering.set(note.note_id, note);
		persistUnseenPollSteering(cfg);
	};
	const extractSteeringNoteIds = (message: { role?: unknown; customType?: unknown; details?: unknown } | undefined): string[] => {
		if (!message || (message.role !== undefined && message.role !== "custom") || message.customType !== "bootstrap-steering-note") return [];
		const details = message.details as { note_ids?: unknown } | undefined;
		return Array.isArray(details?.note_ids)
			? details.note_ids.filter((id): id is string => typeof id === "string")
			: [];
	};
	const markSteeringNotesSeen = (noteIds: readonly string[], cfg = config) => {
		if (!cfg || noteIds.length === 0 || unseenPollSteering.size === 0) return;
		let changed = false;
		for (const id of noteIds) {
			if (unseenPollSteering.delete(id)) changed = true;
		}
		if (changed) persistUnseenPollSteering(cfg);
	};
	const clearUnseenPollSteering = (cfg = config) => {
		unseenPollSteering.clear();
		if (cfg) {
			try { rmSync(unseenSteerPath(cfg), { force: true }); } catch { /* ignore */ }
		}
	};
	const restoreUnseenPollSteering = (cfg: WorkerConfig) => {
		unseenPollSteering.clear();
		const path = unseenSteerPath(cfg);
		if (!existsSync(path)) return;
		try {
			const data = readRegularJsonNoSymlink<{
				version?: unknown;
				task_id?: unknown;
				attempt_id?: unknown;
				notes?: unknown;
			}>(path, "unseen steering state");
			if (
				data?.version === 1
				&& data.task_id === cfg.task_id
				&& data.attempt_id === (cfg.attempt_id ?? cfg.instance_id)
				&& Array.isArray(data.notes)
			) {
				for (const note of data.notes) {
					if (note && typeof note === "object" && typeof (note as SteeringNoteRecord).note_id === "string") {
						unseenPollSteering.set((note as SteeringNoteRecord).note_id, note as SteeringNoteRecord);
					}
				}
			}
		} catch { /* ignore unreadable unseen-steer sidecar on reload */ }
	};

	pi.on("message_start", async ({ message }) => {
		markActivity();
		markSteeringNotesSeen(extractSteeringNoteIds(message as { role?: unknown; customType?: unknown; details?: unknown }));
		if (!config || !released || !completed || holdForAttention || !ownLoop(config) || message.role !== "custom" || !isHandoffInbound(message)) return;
		const id = isRecord(message.details) ? message.details.msg_id : undefined;
		if (typeof id !== "string" || id === startingHandoffId || typeof message.content !== "string" || !message.content.includes(`bootstrap-handoff:${config.token}:`)) return;
		// A busy Coms follow-up is injected into the old run without before_agent_start.
		// Remember the original envelope, including sender identity; no claim or tool restoration here.
		const { customType, content, display, details } = message;
		deferredHandoffs.set(id, { customType, content, display, details });
	});
	const messageText = (content: unknown): string => {
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		return content.map(part => {
			if (typeof part === "string") return part;
			return isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : "";
		}).join("");
	};
	const isClaimedHandoffEnvelope = (msg: unknown, cfg: WorkerConfig): boolean => {
		if (!isRecord(msg) || (msg.role !== undefined && msg.role !== "custom") || msg.customType !== "coms-inbound") return false;
		const details = isRecord(msg.details) ? msg.details : undefined;
		const msgId = typeof details?.msg_id === "string" ? details.msg_id : undefined;
		if (msgId && deferredHandoffs.has(msgId)) return false;
		const text = messageText(msg.content);
		if (!text.includes(`bootstrap-handoff:${cfg.token}:`)) return false;
		const notifiedId = parseNotification(text).handoff_id;
		if (notifiedId && claimedHandoffIds.has(notifiedId)) return true;
		return Boolean(msgId && claimedHandoffMsgIds.has(msgId));
	};
	// Filter empty, zero-usage aborted assistant placeholders from pre-admission dependency waiting;
	// preserve any post-admission aborted messages (timestamp > firstAdmittedAt) across waits, revisions, and reloads.
	const isEmptyAbortedAssistant = (msg: unknown): boolean => {
		if (!isRecord(msg) || msg.role !== "assistant" || msg.stopReason !== "aborted") return false;
		if (firstAdmittedAt !== undefined && typeof msg.timestamp === "number" && msg.timestamp > firstAdmittedAt) return false;
		const content = msg.content;
		const hasContent = typeof content === "string"
			? content.length > 0
			: Array.isArray(content) && content.some(part => {
				if (typeof part === "string") return part.length > 0;
				if (!isRecord(part)) return true;
				if (part.type === "text" && typeof part.text === "string") return part.text.length > 0;
				if (part.type === "thinking" && typeof part.thinking === "string") return part.thinking.length > 0;
				return true;
			});
		if (hasContent) return false;
		const usage = msg.usage;
		if (isRecord(usage)) {
			const total = typeof usage.totalTokens === "number" ? usage.totalTokens : 0;
			const input = typeof usage.input === "number" ? usage.input : 0;
			const output = typeof usage.output === "number" ? usage.output : 0;
			const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
			const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
			if (total > 0 || input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) return false;
		}
		return true;
	};
	/**
	 * Claim ids live in memory, so a /reload would bring this instance's claimed envelopes back
	 * into context (a one-off prefix change). Re-seed them from the durable claim records.
	 * Legacy receipts carry no handoff id and stay unfiltered.
	 */
	const rehydrateClaims = (cfg: WorkerConfig) => {
		let names: string[];
		try { names = readdirSync(cfg.session_dir); } catch { return; }
		const expected = { run_id: cfg.task_id, destination: { instance_id: cfg.instance_id } };
		for (const name of names) {
			if (!name.endsWith(".handoff.json") || !(name === `${cfg.instance_id}.handoff.json` || name.startsWith(`${cfg.instance_id}.`))) continue;
			try {
				const raw = readJson<unknown>(join(cfg.session_dir, name));
				if (isJoinClaim(raw)) for (const id of parseJoinHandoffClaim(raw, expected).handoff_ids) claimedHandoffIds.add(id);
				else {
					const claim = parseHandoffClaim(raw, expected);
					if (!isLegacyClaim(claim)) claimedHandoffIds.add(claim.handoff_id);
				}
			} catch { /* foreign or malformed record: leave its envelopes in context */ }
		}
	};
	const rememberClaim = (ids: readonly string[], inbound: WorkerInboundMessage) => {
		for (const id of ids) claimedHandoffIds.add(id);
		if (isRecord(inbound.details) && typeof inbound.details.msg_id === "string") {
			claimedHandoffMsgIds.add(inbound.details.msg_id);
		}
	};
	pi.on("context", async (event) => {
		if (!config || unseenPollSteering.size === 0 || !Array.isArray(event?.messages)) return;
		const seenIds: string[] = [];
		for (const msg of event.messages as Array<{ role?: unknown; customType?: unknown; details?: unknown }>) {
			seenIds.push(...extractSteeringNoteIds(msg));
		}
		if (seenIds.length > 0) markSteeringNotesSeen(seenIds);
	});
	// Filter in context_with_system rather than context so Pi 1.10+ does not collapse
	// mid-conversation system/tool messages into index 0 via restoreSystemMessages().
	// On Pi older than 1.10 this event is never emitted, so filtering is safely skipped.
	// Register via a local overload signature so strict tsc accepts both Pi 1.10+ and 1.5.x–1.8.0 declarations.
	type ContextWithSystemHandler = (event: { type?: string; messages?: unknown[] }) => Promise<{ messages: unknown[] } | undefined>;
	(pi.on as unknown as (event: "context_with_system", handler: ContextWithSystemHandler) => unknown)("context_with_system", async (event) => {
		if (!config || !released || !admitted || detached || !Array.isArray(event?.messages)) return;
		const filtered = event.messages.filter(msg => !isClaimedHandoffEnvelope(msg, config!) && !isEmptyAbortedAssistant(msg));
		if (filtered.length !== event.messages.length) return { messages: filtered };
	});
	pi.on("message_end", async (event) => {
		if (!config || !released || !admitted || completed || holdForAttention || detached) return;
		attemptUsage.recordEvent(event);
		captureAssistant(event.message);
	});
	const clearSteeringTimer = () => {
		if (steeringTimer) { clearInterval(steeringTimer); steeringTimer = undefined; }
	};
	const stopTimers = () => {
		checkoutWaitAbort?.abort();
		queuedHandoffWake = undefined;
		joinWakeSources.clear();
		if (predecessorTimer) { clearInterval(predecessorTimer); predecessorTimer = undefined; }
		if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
		if (failFastTimer) { clearInterval(failFastTimer); failFastTimer = undefined; }
		if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = undefined; }
		if (cancelTimer) { clearInterval(cancelTimer); cancelTimer = undefined; }
		clearSteeringTimer();
		if (handoffRetryTimer) { clearTimeout(handoffRetryTimer); handoffRetryTimer = undefined; }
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
		checkoutObservationKey = undefined;
		checkoutAdmitted = false;
	};
	const settleCheckoutObservation = (cfg: WorkerConfig) => {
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
		if (group.startsWith("succession:")) {
			const rootInstanceId = cfg.succession?.root_instance_id ?? cfg.instance_id;
			const settled = existsSync(ladderFinalPath(cfg.session_dir, rootInstanceId))
				? successionGroupSettled(cfg.session_dir, cfg.task_id, rootInstanceId, Boolean(cfg.review_plan))
				: cfg.succession
				? successionGroupSettled(cfg.session_dir, cfg.task_id, cfg.succession.root_instance_id, Boolean(cfg.review_plan))
				: (() => {
					const resFile = resultPath(cfg.session_dir, activeKey(cfg));
					if (!existsSync(resFile)) return false;
					try {
						const comp = parseCompletion(readJson<unknown>(resFile), ownExpectation(cfg));
						if (comp.result.status === "failure") return false;
						if (cfg.model_ladder?.length && comp.result.status === "partial") return false;
						return true;
					} catch {
						return false;
					}
				})();
			if (settled) {
				checkoutObservationLease?.releaseGroup();
				releaseCheckoutObservation();
			}
			return;
		}
		if (checkoutLoopFinalized(cfg)) {
			checkoutObservationLease?.releaseGroup();
			releaseCheckoutObservation();
			return;
		}
	};
	const scheduleHandoffRetry = (message: WorkerInboundMessage | undefined) => {
		if (!message || completed || started || holdForAttention || handoffRetryTimer || typeof pi.sendMessage !== "function") return;
		const delayMs = Math.min(2000, 50 * (2 ** Math.min(handoffRetryAttempts, 6)));
		handoffRetryAttempts++;
		handoffRetryTimer = setTimeout(() => {
			handoffRetryTimer = undefined;
			if (!completed && !started && !holdForAttention) {
				pi.sendMessage({ ...message, display: false }, { deliverAs: "followUp", triggerTurn: true });
			}
		}, delayMs);
		handoffRetryTimer.unref?.();
	};
	const deferTransientDb = (
		cfg: WorkerConfig,
		inboundMessage: WorkerInboundMessage | undefined,
		ctx: ExtensionContext,
		reason: string,
		causeNodeId: string,
	): boolean => {
		transientWaitSince ??= Date.now();
		const waitLimit = cfg.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
		if (Date.now() - transientWaitSince > waitLimit) {
			endWithoutExecuting("needs_attention", reason, [{ node_id: causeNodeId, state: "needs_attention", reason }], reason, cfg);
			stopTimers();
			ctx.shutdown();
			return false;
		}
		const wakeMsg = isHandoffInbound(inboundMessage)
			? inboundMessage!
			: {
				customType: inboundMessage?.customType ?? "bootstrap-ownership-admit",
				content: inboundMessage?.content ?? taskPrompt(cfg),
				display: false,
				details: inboundMessage?.details ?? { token: cfg.token, instance_id: cfg.instance_id },
			};
		scheduleHandoffRetry(wakeMsg);
		return true;
	};

	const cancelIdentity = (cfg: WorkerConfig): CancelIdentity => ({
		run_id: cfg.task_id,
		node_id: cfg.node_id,
		persona_name: cfg.persona_name,
		...(cfg.attempt_id !== undefined ? { attempt_id: cfg.attempt_id } : {}),
		instance_id: cfg.instance_id,
	});

	const readCancellation = (cfg = config): { cancelled: boolean; reason?: string; error?: string; isTimeout?: boolean } => {
		if (!cfg) return { cancelled: false };
		const expected = cancelIdentity(cfg);
		const claim = readOutcomeClaimSafe(cfg.session_dir, expected, activeKey(cfg));
		if (claim.error) return { cancelled: false, error: claim.error };
		if (claim.claim?.outcome === "completed") return { cancelled: false };
		const nodeCancel = readCancelRecordSafe(cfg.session_dir, cfg.review_plan ? { ...expected, attempt_id: undefined } : expected);
		if (nodeCancel.error) return { cancelled: false, error: nodeCancel.error };
		const rec = nodeCancel.record;
		if (rec && (!cfg.review_plan || !rec.identity.attempt_id || rec.identity.attempt_id === expected.attempt_id)) {
			return { cancelled: true, reason: rec.reason, ...(rec.cause === "task_timeout" ? { isTimeout: true } : {}) };
		}
		const loop = ownLoop(cfg);
		if (isFallbackInstance(loop, cfg.instance_id)) {
			const targetRoster = cfg.roster?.find(item => item.instance_id === loop.target);
			if (!targetRoster) return { cancelled: false, error: `Missing fallback target ${loop.target} from the persisted roster` };
			const targetExpected: CancelIdentity = {
				run_id: cfg.task_id,
				node_id: targetRoster.node_id,
				persona_name: targetRoster.persona_name,
				instance_id: loop.target,
			};
			const targetCancel = readCancelRecordSafe(cfg.session_dir, targetExpected);
			if (targetCancel.error) return { cancelled: false, error: targetCancel.error };
			if (targetCancel.record) return { cancelled: true, reason: targetCancel.record.reason };
		}
		if (cfg.succession) {
			const succCancelIds = [...new Set([cfg.succession.root_instance_id, cfg.succession.predecessor_instance_id])];
			for (const id of succCancelIds) {
				const targetCancel = readCancelRecordSafe(cfg.session_dir, {
					run_id: cfg.task_id,
					node_id: cfg.node_id,
					persona_name: cfg.persona_name,
					instance_id: id,
				});
				if (targetCancel.error) return { cancelled: false, error: targetCancel.error };
				// A task_timeout on an earlier ladder attempt uses up a try; it does NOT cancel the successor!
				if (targetCancel.record?.cause === "task_timeout") continue;
				if (targetCancel.record) return { cancelled: true, reason: targetCancel.record.reason };
				const rawCancel = join(cfg.session_dir, `${id}.cancel.json`);
				if (existsSync(rawCancel)) return { cancelled: true, reason: `Cancelled node instance ${id}` };
			}
		}
		const runCancel = readRunCancelRecordSafe(cfg.session_dir, cfg.task_id);
		if (runCancel.error) return { cancelled: false, error: runCancel.error };
		if (runCancel.record) return { cancelled: true, reason: runCancel.record.reason };
		if (claim.claim?.outcome === "cancelled") return { cancelled: true, reason: "Cancelled concurrently with completion" };
		return { cancelled: false };
	};

	const settleWriteScopeAbnormal = (cfg: WorkerConfig | undefined, reason: string, writerMaySurvive = false) => {
		if (!cfg) return;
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

	const failClosedCancelError = (message: string, ctx: { abort?: () => void; shutdown: () => void }, cfg = config) => {
		holdForAttention = true;
		stopTimers();
		ctx.abort?.();
		recordFailure(message, cfg, cfg === config && started);
		ctx.shutdown();
	};

	const settleReviewDisposition = (cfg: WorkerConfig, path: string, options?: { suppressCapacityEscalation?: boolean }) => {
		if (!ownLoop(cfg) || !existsSync(path)) return;
		try {
			const disposition = parseDisposition(readJson<unknown>(path), ownExpectation(cfg));
			if (disposition.state === "blocked" || disposition.state === "cancelled") settleReviewFailure(cfg, disposition, undefined, options);
		} catch (error) {
			recordFailure(`Review settlement failed: ${errorMessage(error)}`, cfg);
		}
	};

	const persistAttemptError = (cfg: WorkerConfig, message: string, cause?: ModelFailureCause, traceOnly = false) => {
		const key = activeKey(cfg);
		const trace = cfg === config && failureTrace?.key === key ? failureTrace : undefined;
		const fields = {
			...(trace?.last_response ? { last_response: trace.last_response } : {}),
			...(trace?.provider_error ? { provider_error: trace.provider_error } : {}),
		};
		if (traceOnly && !Object.keys(fields).length) return;
		try {
			if (!existsSync(errorFile(cfg)) && !existsSync(resultPath(cfg.session_dir, key))) {
				atomicJson(errorFile(cfg), { error: message, ...(cause ? { model_failure_cause: cause } : {}), ...(traceOnly ? { supplemental_cancellation: true } : {}), ...fields });
			}
		} catch { /* cleanup may have removed session files */ }
	};

	const recordCancelled = (reason: string, ctx: { shutdown: () => void }, settled = false, cfg = config, writerMaySurvive = false) => {
		if (!cfg || (cfg === config && completed)) return;
		if (cfg === config && started && !checkoutWaitAbort && !settled && reason.startsWith("Cancelled by fail-fast policy")) return;
		if (existsSync(resultPath(cfg.session_dir, activeKey(cfg)))) return;
		const checkoutDiagnostic = cfg === config && checkoutWaitAbort ? checkoutWaitDiagnostic : undefined;
		const visibleReason = checkoutDiagnostic ? `${reason} (${checkoutDiagnostic})` : reason;
		if (checkoutDiagnostic) {
			try { appendCancellationDiagnostic(cfg.session_dir, cancelIdentity(cfg), checkoutDiagnostic); } catch { /* the disposition still carries the diagnostic */ }
		}
		if (cfg.review_plan) {
			try {
				const outcome = claimOutcome(cfg.session_dir, cancelIdentity(cfg), "cancelled", new Date().toISOString(), activeKey(cfg));
				if (!outcome.won) return;
			} catch (error) { failClosedCancelError(errorMessage(error), ctx, cfg); return; }
		}
		const dispFile = dispositionPath(cfg.session_dir, activeKey(cfg));
		if (!existsSync(dispFile)) {
			try {
				const ff = reason.startsWith("Cancelled by fail-fast policy")
					? readFailFast(cfg.session_dir, cfg.task_id, cfg.token).record : undefined;
				const causes: CauseRef[] = ff ? [{ node_id: ff.cause.node_id, state: ff.cause.state, reason: ff.cause.reason }] : [];
				atomicJson(dispFile, dispositionRecord(cfg, "cancelled", visibleReason, causes, new Date().toISOString()), Boolean(cfg.factory_managed));
			} catch { /* project storage unavailable */ }
		} else if (checkoutDiagnostic) {
			try {
				const existing = parseDisposition(readJson<unknown>(dispFile), ownExpectation(cfg));
				if (existing.state === "cancelled" && !existing.reason.includes(checkoutDiagnostic)) {
					atomicJson(dispFile, { ...existing, reason: `${existing.reason} (${checkoutDiagnostic})` }, Boolean(cfg.factory_managed));
				}
			} catch { /* leave unusable or foreign dispositions untouched */ }
		}
		persistAttemptError(cfg, visibleReason, undefined, true);
		settleWriteScopeAbnormal(cfg, visibleReason, writerMaySurvive);
		const cancelCause = cfg.model_ladder?.length
			? readNodeCancelCause(cfg.session_dir, cfg.task_id, cfg.node_id, cfg.persona_name, cfg.instance_id)
			: { operatorCancel: false, isTimeout: false };
		const timeoutOnLadder = Boolean(cfg.model_ladder?.length && cancelCause.isTimeout);
		if (!timeoutOnLadder && !(cfg.model_ladder?.length && writerMaySurvive)) settleReviewDisposition(cfg, dispFile);
		if (timeoutOnLadder && cfg.succession) {
			try {
				updateNodeSuccession(cfg.session_dir, cfg.task_id, cfg.succession.root_instance_id, cfg.succession.sequence, () => ({
					phase: "failed",
					error: visibleReason,
				}));
			} catch { /* ignore */ }
		}
		if (writerMaySurvive) checkoutObservationLease?.keepForSurvivingWriter();
		else if (timeoutOnLadder && checkoutObservationModeFor(cfg) === "exclusive") checkoutObservationLease?.park();
		else settleCheckoutObservation(cfg);
		if (ownershipAdmitted && !timeoutOnLadder && !(cfg.model_ladder?.length && writerMaySurvive)) persistOwnership("released");
		closeOpenRequests(cfg, "cancelled");
		completed = true;
		clearSteeringTimer();
		clearUnseenPollSteering(cfg);
		if (cfg !== config) finishBlockedRevision(cfg);
		else stopTimers();
		ctx.shutdown();
	};

	const park = () => {
		admitted = false;
		clearSteeringTimer();
		clearUnseenPollSteering();
		parkedTools ??= pi.getActiveTools();
		pi.setActiveTools([]);
	};

	const refreshParkedDelivery = () => {
		if (!config?.review_plan || !ownLoop(config) || !completed || completing || delivered || holdForAttention) return;
		const path = resultPath(config.session_dir, activeKey(config));
		if (!existsSync(path)) return;
		delivered = deliverySettled(config, parseCompletion(readJson<unknown>(path), ownExpectation(config)));
		if (delivered) park();
	};

	const errorFile = (cfg = config!) => join(cfg.session_dir, `${activeKey(cfg)}.error.json`);
	/** Written when the user replaces this worker's session, so a later /reload of the replacement never revives the worker role. */
	const detachedFile = (cfg: WorkerConfig) => join(cfg.session_dir, `${cfg.instance_id}.detached.json`);
	const recordFailure = (message: string, cfg = config, writerMaySurvive = false, modelFailureCause?: ModelFailureCause) => {
		if (!cfg) return;
		if (cfg !== config) holdForAttention = true;
		failureRecorded = true;
		if (cfg === config) {
			clearSteeringTimer();
			clearUnseenPollSteering(cfg);
		} else {
			try { rmSync(unseenSteerPath(cfg), { force: true }); } catch { /* ignore */ }
		}
		closeOpenRequests(cfg, "failed");
		settleWriteScopeAbnormal(cfg, message, writerMaySurvive);
		if (writerMaySurvive) checkoutObservationLease?.keepForSurvivingWriter();
		else settleCheckoutObservation(cfg);
		try {
			const fbLoop = ownLoop(cfg);
			if (isFallbackInstance(fbLoop, cfg.instance_id) && readEscalation(cfg.session_dir, cfg.task_id, fbLoop) && (writerMaySurvive || !cfg.model_ladder?.length)) {
				updateEscalation(cfg.session_dir, cfg.task_id, fbLoop, () => ({
					phase: writerMaySurvive ? "uncertain" : "failed",
					error: message,
				}));
			}
			if (cfg.succession) {
				updateNodeSuccession(cfg.session_dir, cfg.task_id, cfg.succession.root_instance_id, cfg.succession.sequence, () => ({
					phase: writerMaySurvive ? "uncertain" : "failed",
					error: message,
				}));
			}
		} catch { /* ignore escalation update failure on crash */ }
		persistAttemptError(cfg, message, modelFailureCause);
		if (initialized && failurePolicyOf(cfg) === "fail_fast" && !cfg.model_ladder?.length) {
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

	const persistOwnership = (state: OwnershipState) => {
		if (!config || config.version === 1) return;
		if (!config.write_paths?.length && !config.read_paths?.length && !config.ownership_wait_for?.length && !existsSync(ownershipPath(config.session_dir, config.instance_id))) return;
		const path = ownershipPath(config.session_dir, config.instance_id);
		let prevAdmittedAt: string | undefined;
		let prevStartupSeen = false;
		if (existsSync(path)) {
			// Fail closed on unsupported/foreign ownership records so they are never overwritten.
			const existing = parseOwnershipRecord(readJson<unknown>(path), ownershipExpectation(config));
			prevAdmittedAt = existing.admitted_at;
			prevStartupSeen = existing.startup_seen === true;
		}
		const now = new Date().toISOString();
		const record = ownershipRecord({
			identity: { run_id: config.task_id, node_id: config.node_id, persona_name: config.persona_name, attempt_id: config.review_plan ? attemptKey(config.review_plan, config.instance_id, 1) : (config.attempt_id ?? config.instance_id), instance_id: config.instance_id },
			state,
			write_paths: config.write_paths ?? [],
			read_paths: config.read_paths ?? [],
			waiting_for: config.ownership_wait_for ?? [],
			startup_seen: state === "waiting" ? (startupSeen || prevStartupSeen) : false,
			admitted_at: state === "admitted" ? (prevAdmittedAt ?? now) : prevAdmittedAt,
			released_at: state === "released" ? now : undefined,
			updated_at: now,
		});
		try { atomicJson(path, record); } catch { /* project storage unavailable */ }
	};

	const sendOwnershipAdmission = () => {
		if (!config || !startupSeen || config.predecessor || typeof (pi as any).sendMessage !== "function") return;
		(pi as any).sendMessage({
			customType: "bootstrap-ownership-admit",
			content: taskPrompt(config),
			display: true,
			details: { token: config.token, instance_id: config.instance_id },
		}, { deliverAs: "followUp", triggerTurn: true });
	};

	const ownershipDependencies = (cfg: WorkerConfig) => evaluateOwnershipDependencies({
		sessionDir: cfg.session_dir,
		taskId: cfg.task_id,
		token: cfg.token,
		waitingFor: cfg.ownership_wait_for ?? [],
		version: cfg.version,
		topology: cfg.topology,
		reviewPlan: cfg.review_plan,
		lanes: cfg.lanes,
		instanceId: cfg.instance_id,
		roster: cfg.roster,
	});

	const tryAdmitOwnership = (notifyIfWaiting = false, beforeHandoff = false): boolean => {
		if (!config) return false;
		if (ownershipAdmitted) return true;
		const ownFile = ownershipPath(config.session_dir, config.instance_id);
		let wasWaiting = false;
		if (config.version !== 1 && existsSync(ownFile)) {
			// Validate at read boundary; unsupported/foreign records throw and leave the file untouched.
			const existing = parseOwnershipRecord(readJson<unknown>(ownFile), ownershipExpectation(config));
			if (existing.startup_seen) startupSeen = true;
			if (existing.state === "admitted" || existing.state === "released") {
				ownershipAdmitted = true;
				return true;
			}
			wasWaiting = existing.state === "waiting";
		}
		// A follower's waiting record belongs to the handoff poller. The startup poll
		// may reserve free paths, but must never consume or manufacture its wake.
		if (beforeHandoff && wasWaiting) return false;
		if (!ownershipDependencies(config).admitted) {
			if (!beforeHandoff && (!config.predecessor || !wasWaiting)) persistOwnership("waiting");
			return false;
		}
		ownershipAdmitted = true;
		persistOwnership("admitted");
		if (notifyIfWaiting && wasWaiting) sendOwnershipAdmission();
		return true;
	};

	const canReleaseUnstartedNeedsAttention = (cfg: WorkerConfig, options?: { suppressCapacityEscalation?: boolean }): boolean =>
		cfg === config
		&& cfg.version !== 1
		&& !started
		&& inboundEdgesOf(cfg).length > 0
		&& !hasAnyHandoffClaim(cfg.session_dir, cfg, activeKey(cfg))
		&& !existsSync(resultPath(cfg.session_dir, activeKey(cfg)))
		&& !existsSync(detachedFile(cfg))
		&& !options?.suppressCapacityEscalation;

	const releaseOwnershipForDisposition = (path: string, cfg = config, options?: { suppressCapacityEscalation?: boolean }) => {
		if (!cfg || (!ownershipAdmitted && (!cfg.predecessor || !existsSync(ownershipPath(cfg.session_dir, cfg.instance_id))))) return;
		try {
			const existing = parseDisposition(readJson<unknown>(path), ownExpectation(cfg));
			if (existing.state !== "needs_attention" || canReleaseUnstartedNeedsAttention(cfg, options)) persistOwnership("released");
		} catch { /* retain ownership if the existing disposition is unusable */ }
	};

	/**
	 * End this node without executing it (blocked) or without a resolvable outcome (needs_attention): the system's record, never a worker
	 * result. A version 1 worker has no such record, so it keeps its original behavior of recording its own failure.
	 */
	const endWithoutExecuting = (state: DispositionState, reason: string, causes: CauseRef[], legacySummary: string, cfg = config, options?: { suppressCapacityEscalation?: boolean }) => {
		if (!cfg) return;
		const destPath = cfg.version === 1 ? resultPath(cfg.session_dir, activeKey(cfg)) : dispositionPath(cfg.session_dir, activeKey(cfg));
		if (cfg.version !== 1 && existsSync(destPath)) {
			settleReviewDisposition(cfg, destPath, options);
			releaseOwnershipForDisposition(destPath, cfg, options);
			completed = true;
			holdForAttention = true;
			return;
		}
		const now = new Date().toISOString();
		const record = cfg.version === 1
			? completionRecord(cfg, { status: "failure", summary: legacySummary, detail: reason } as BootstrapResult, "not_required", now)
			: dispositionRecord(cfg, state, reason, causes, now);
		try {
			if (cfg.review_plan) publishExclusive(destPath, JSON.stringify(record, null, 2) + "\n", Boolean(cfg.factory_managed));
			else atomicJson(destPath, record);
		} catch { /* project storage unavailable */ }
		settleReviewDisposition(cfg, destPath, options);
		settleWriteScopeAbnormal(cfg, reason);
		if (state === "needs_attention" && started) checkoutObservationLease?.keepForSurvivingWriter();
		else settleCheckoutObservation(cfg);
		try {
			const fbLoop = ownLoop(cfg);
			if (isFallbackInstance(fbLoop, cfg.instance_id) && readEscalation(cfg.session_dir, cfg.task_id, fbLoop)) {
				updateEscalation(cfg.session_dir, cfg.task_id, fbLoop, () => ({
					phase: state === "needs_attention" ? "uncertain" : "failed",
					error: reason,
				}));
			}
			if (cfg.succession) {
				updateNodeSuccession(cfg.session_dir, cfg.task_id, cfg.succession.root_instance_id, cfg.succession.sequence, () => ({
					phase: state === "needs_attention" ? "uncertain" : "failed",
					error: reason,
				}));
			}
		} catch { /* ignore escalation update failure on disposition */ }
		if ((state !== "needs_attention" || canReleaseUnstartedNeedsAttention(cfg, options)) && (ownershipAdmitted || (cfg.predecessor && existsSync(ownershipPath(cfg.session_dir, cfg.instance_id))))) {
			try { persistOwnership("released"); } catch { /* retain unusable ownership record */ }
		}
		completed = true;
		holdForAttention = true;
		clearSteeringTimer();
		clearUnseenPollSteering(cfg);
	};

	const checkAndApplyFailFast = (ctx?: { abort?: () => void; shutdown: () => void }, cfg = config): boolean => {
		if (!cfg || (cfg === config && completed) || failureRecorded || failurePolicyOf(cfg) !== "fail_fast") return false;
		if (existsSync(errorFile(cfg)) || existsSync(resultPath(cfg.session_dir, activeKey(cfg))) || existsSync(dispositionPath(cfg.session_dir, activeKey(cfg)))) return false;
		const targetCtx = ctx ?? activeCtx;
		const isRunning = cfg === config && started && !checkoutWaitAbort;
		const info = readFailFast(cfg.session_dir, cfg.task_id, cfg.token);
		if (info.error) {
			endWithoutExecuting("needs_attention", info.error, [], "Unusable fail-fast evidence", cfg);
			if (targetCtx) failClosedCancelError(info.error, targetCtx, cfg);
			return true;
		}
		const ff = info.record;
		if (!ff || ff.cause.instance_id === cfg.instance_id) return false;
		const predecessorLoop = cfg.predecessor && reviewLoopFor(cfg.review_plan, cfg.predecessor);
		if (!isRunning && predecessorLoop && predecessorLoop !== ownLoop(cfg)) {
			try {
				const final = readFinalization(cfg.session_dir, cfg.task_id, predecessorLoop, cfg.predecessor!);
				// Let the loop publish its dependency outcome before deciding whether to cancel this waiting successor.
				if (!final) return false;
				const predCfg = { ...cfg, predecessor_attempt: attemptNumber(final.attempt_id) };
				const decision = admission(predCfg, predecessorRecord(predCfg), final);
				if (!decision.admit && decision.outcome === "blocked") {
					endWithoutExecuting("blocked", decision.reason, decision.causes, "Chain dependency failed", cfg);
					stopTimers();
					targetCtx?.shutdown();
					return true;
				}
			} catch (error) {
				if (targetCtx) failClosedCancelError(errorMessage(error), targetCtx, cfg);
				return true;
			}
		}
		const reason = `Cancelled by fail-fast policy after ${ff.cause.node_id} (${ff.cause.state}): ${ff.cause.reason}`;
		const nowIso = new Date().toISOString();
		try {
			const claim = claimOutcome(cfg.session_dir, cancelIdentity(cfg), "cancelled", nowIso, activeKey(cfg));
			if (!claim.won) return false;
			writeCancelRecord(cfg.session_dir, {
				identity: { ...cancelIdentity(cfg), ...(cfg.review_plan ? { attempt_id: undefined } : {}) },
				scope: "node",
				reason,
				requestedAt: nowIso,
				graceMs: cfg.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS,
			});
		} catch (error) {
			if (targetCtx) failClosedCancelError(`unusable cancel/claim record during fail-fast: ${errorMessage(error)}`, targetCtx, cfg);
			return false;
		}
		if (!isRunning) endWithoutExecuting(
			"cancelled",
			reason,
			[{ node_id: ff.cause.node_id, state: ff.cause.state, reason: ff.cause.reason }],
			"Run cancelled by fail-fast policy",
			cfg,
		);
		if (!cancelAborted && targetCtx?.abort) { cancelAborted = true; targetCtx.abort(); }
		if (!isRunning) {
			if (cfg !== config) finishBlockedRevision(cfg);
			else stopTimers();
			targetCtx?.shutdown();
		}
		return true;
	};

	const publishFailure = (cfg: WorkerConfig, reason: string) => {
		if (failurePolicyOf(cfg) !== "fail_fast") return;
		try {
			publishFailFast({
				sessionDir: cfg.session_dir,
				taskId: cfg.task_id,
				token: cfg.token,
				cause: { node_id: cfg.node_id, instance_id: cfg.instance_id, state: "failed", reason },
			});
		} catch { /* best effort */ }
	};

	const startFailFastTimer = (ctx: { abort: () => void; shutdown: () => void }) => {
		if (!config || completed || failFastTimer || failurePolicyOf(config) !== "fail_fast") return;
		failFastTimer = setInterval(() => {
			if (!config || completed) {
				clearInterval(failFastTimer);
				failFastTimer = undefined;
				return;
			}
			checkAndApplyFailFast(ctx);
		}, 500);
		failFastTimer.unref?.();
	};

	const isInHumanWait = (cfg: WorkerConfig): { waiting: boolean; error?: string } => {
		if (waitingForHumanSince !== undefined || pendingDirectionId !== undefined || directionResult !== undefined) {
			return { waiting: true };
		}
		if (cfg.intervention && cfg.factory_managed) {
			try {
				const open = findOpenRequest(cfg.factory_managed.state_db_path, cfg.factory_managed.attempt_id, cfg.node_id, activeKey(cfg));
				if (open) return { waiting: true };
			} catch (error) {
				return { waiting: true, error: errorMessage(error) };
			}
		}
		return { waiting: false };
	};

	const sendSteeringTurnMessage = (
		cfg: WorkerConfig,
		attemptId: string,
		notes: readonly SteeringNoteRecord[],
	): string => {
		const block = formatSteeringNotesBlock(notes);
		if (block && typeof pi.sendMessage === "function") {
			pi.sendMessage({
				customType: "bootstrap-steering-note",
				content: block,
				display: true,
				details: {
					task_id: cfg.task_id,
					node_id: cfg.node_id,
					attempt_id: attemptId,
					note_ids: notes.map(note => note.note_id),
					delivery_mode: "steer" satisfies SteeringDeliveryMode,
				},
			}, { deliverAs: "steer", triggerTurn: true });
		}
		return block;
	};

	const stopSteeringPollForInvalidRecords = (
		cfg: WorkerConfig,
		error: unknown,
		ctxRef: WorkerContext | undefined,
	): void => {
		clearSteeringTimer();
		try {
			ctxRef?.ui?.notify?.(
				`Mid-flight steering polling stopped for node "${cfg.node_id}" in run "${cfg.task_id}" because steering records could not be validated: ${errorMessage(error)}. The attempt remains active; inspect the run's steering folder.`,
				"warning",
			);
		} catch { /* best-effort operator warning */ }
	};

	const pollMidFlightSteering = (ctxRef: WorkerContext | undefined = activeCtx): void => {
		if (
			!config || detached || !released || !admitted || !started
			|| completed || completing || completionRequested || holdForAttention
			|| failureRecorded || cancelAborted || inBeforeAgentStart
		) {
			return;
		}
		if (typeof pi.sendMessage !== "function") return;
		if (waitingForHumanSince !== undefined || pendingDirectionId !== undefined || directionResult !== undefined) return;
		const cfg = config;
		const activeAttemptId = cfg.attempt_id ?? cfg.instance_id;
		const activeAttemptKey = activeKey(cfg);
		let hasPending = false;
		try {
			hasPending = hasPendingSteeringNotesForAttempt({
				sessionDir: cfg.session_dir,
				taskId: cfg.task_id,
				runToken: cfg.token,
				nodeId: cfg.node_id,
				instanceId: cfg.instance_id,
				attemptId: activeAttemptId,
				recordKey: activeAttemptKey,
			});
		} catch (error) {
			if (isBootstrapLockTimeout(error)) return;
			stopSteeringPollForInvalidRecords(cfg, error, ctxRef);
			return;
		}
		if (!hasPending) return;

		const cancel = readCancellation(cfg);
		if (cancel.error) {
			if (ctxRef) failClosedCancelError(cancel.error, ctxRef, cfg);
			return;
		}
		if (cancel.cancelled) {
			if (!cancelAborted && ctxRef?.abort) { cancelAborted = true; ctxRef.abort(); }
			return;
		}
		if (checkAndApplyFailFast(ctxRef, cfg)) return;
		if (isInHumanWait(cfg).waiting) return;

		let claimed: SteeringNoteRecord[] = [];
		try {
			claimed = claimPendingSteeringNotes({
				sessionDir: cfg.session_dir,
				taskId: cfg.task_id,
				runToken: cfg.token,
				nodeId: cfg.node_id,
				instanceId: cfg.instance_id,
				attemptId: activeAttemptId,
				recordKey: activeAttemptKey,
				deliveryMode: "steer",
				durable: Boolean(cfg.factory_managed),
				lockWaitMs: options?.steeringLockWaitMs ?? 200,
				isCancelled: () => {
					if (
						!config || config !== cfg || detached || completed || completing
						|| completionRequested || holdForAttention || failureRecorded || cancelAborted
					) {
						return true;
					}
					const latest = readCancellation(cfg);
					return Boolean(latest.cancelled || latest.error);
				},
			});
		} catch (error) {
			if (isBootstrapLockTimeout(error)) return;
			stopSteeringPollForInvalidRecords(cfg, error, ctxRef);
			return;
		}
		if (claimed.length === 0) return;
		addUnseenPollSteering(cfg, claimed);
		try {
			sendSteeringTurnMessage(cfg, activeAttemptId, claimed);
		} catch (error) {
			try {
				ctxRef?.ui?.notify?.(`Mid-flight steering delivery failed: ${errorMessage(error)}`, "error");
			} catch { /* best effort */ }
		}
	};

	const startSteeringTimer = (ctx: WorkerContext) => {
		if (!config || completed || holdForAttention || detached || steeringTimer) return;
		steeringTimer = setInterval(() => {
			if (!config || completed || holdForAttention || detached) {
				clearSteeringTimer();
				return;
			}
			pollMidFlightSteering(ctx);
		}, 500);
		steeringTimer.unref?.();
	};

	const writeProgress = () => {
		if (!config) return;
		try {
			atomicJson(join(config.session_dir, `${config.instance_id}.progress.json`), {
				token: config.token,
				...(config.review_plan ? { attempt_id: config.attempt_id } : {}),
				updated_at: Date.now(),
				state: completed ? "completed" : started || checkoutAdmitted ? "working" : "waiting",
				...(activityAt !== undefined ? { activity_at: activityAt } : {}),
				...(startedAt !== undefined ? { started_at: startedAt } : {}),
				...(firstAdmittedAt !== undefined ? { first_admitted_at: firstAdmittedAt } : {}),
				...(!completed && waitingForHumanSince !== undefined ? { waiting_for_human_since: waitingForHumanSince } : {}),
				...(!completed && checkoutWaitStartedAt !== undefined ? { checkout_wait_since: checkoutWaitStartedAt } : {}),
				...(!completed && checkoutWaitDiagnostic !== undefined ? { checkout_wait_reason: checkoutWaitDiagnostic } : {}),
			});
		}
		catch { /* cleanup may have removed session files */ }
	};

	const heartbeat = () => {
		try { refreshParkedDelivery(); } catch { /* cleanup may have removed session files */ }
		writeProgress();
	};

	const finishBlockedRevision = (next: WorkerConfig) => {
		config = next;
		startedAt = activityAt = undefined;
		heartbeat();
		stopTimers();
	};

	const startWorkerTimers = (ctx: { abort: () => void; shutdown: () => void }) => {
		if (!config) return;
		const inboundSources = inboundEdgesOf(config);
		const follower = inboundSources.length === 1;
		if (!completed && inboundSources.length < 2 && !tryAdmitOwnership(true, follower)) {
			ownershipTimer = setInterval(() => {
				if (!config || completed || started) {
					if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
					return;
				}
				const cancel = readCancellation();
				if (cancel.error) { failClosedCancelError(cancel.error, ctx); return; }
				if (cancel.cancelled) {
					if (!cancelAborted) { cancelAborted = true; ctx.abort(); }
					recordCancelled(cancel.reason ?? "Run or node cancelled", ctx);
					return;
				}
				if (checkAndApplyFailFast(ctx)) return;
				try {
					if (tryAdmitOwnership(false, follower)) {
						if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
						sendOwnershipAdmission();
					}
				} catch (error) {
					if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
					recordFailure(errorMessage(error));
					ctx.shutdown();
				}
			}, 500);
			ownershipTimer.unref?.();
		}
		startFailFastTimer(ctx);
		heartbeat();
		heartbeatTimer = setInterval(heartbeat, 5000); heartbeatTimer.unref?.();
		const checkTaskDeadline = (ctxRef: { abort: () => void; shutdown: () => void }) => {
			if (!config || completed || waitingForHumanSince !== undefined || config.task_timeout_ms === undefined || startedAt === undefined) return;
			if (Date.now() - startedAt < config.task_timeout_ms) return;
			if (existsSync(resultPath(config.session_dir, activeKey(config)))) return;
			const reason = `Task duration deadline exceeded (${config.task_timeout_ms}ms)`;
			const nowIso = new Date().toISOString();
			let won = false;
			try {
				won = claimOutcome(config.session_dir, cancelIdentity(config), "cancelled", nowIso, activeKey(config)).won;
			} catch (error) {
				failClosedCancelError(`unusable outcome claim: ${errorMessage(error)}`, ctxRef);
				return;
			}
			if (!won) return;
			writeCancelRecord(config.session_dir, {
				identity: { ...cancelIdentity(config), ...(config.review_plan ? { attempt_id: undefined } : {}) },
				scope: "node",
				reason,
				requestedAt: nowIso,
				graceMs: config.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS,
				cause: "task_timeout",
			});
			if (!cancelAborted) { cancelAborted = true; ctxRef.abort(); }
		};
		cancelTimer = setInterval(() => {
			if (!config) return;
			if (completed) {
				const loop = ownLoop(config);
				if (!loop || !delivered || completing || holdForAttention) return;
				try {
					const root = config.succession?.root_instance_id ?? config.instance_id;
					let finalization = readFinalization(config.session_dir, config.task_id, loop, root);
					if (!finalization) {
						const attempt = attemptNumber(config.attempt_id) + 1;
						if (attemptAuthorized(config.session_dir, config.task_id, loop, config.instance_id, attempt)) {
							const next = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, attempt) };
							const cancel = readCancellation(next);
							if (cancel.error) { failClosedCancelError(cancel.error, ctx, next); return; }
							if (cancel.cancelled) {
								recordCancelled(cancel.reason ?? "Run or node cancelled", ctx, false, next);
								return;
							}
							if (checkAndApplyFailFast(ctx, next)) return;
							if (loop.reviewer === root) {
								// A writer may have exited after recording the blocked attempt and before finalizing it.
								settleReviewDisposition(next, dispositionPath(config.session_dir, activeKey(next)));
								finalization = readFinalization(config.session_dir, config.task_id, loop, root);
							}
						}
					}
					if (finalization) {
						const finalAttemptId = attemptKey(config.review_plan, config.instance_id, attemptNumber(finalization.attempt_id));
						if (config.attempt_id !== finalAttemptId) {
							config = { ...config, attempt_id: finalAttemptId };
							startedAt = activityAt = undefined;
							heartbeat();
						}
						if (ownershipAdmitted) persistOwnership("released");
						stopTimers();
					}
				} catch (error) {
					recordFailure(errorMessage(error));
					stopTimers();
				}
				return;
			}
			if (!checkoutWaitAbort) checkTaskDeadline(ctx);
			const cancel = readCancellation();
			if (cancel.error) { failClosedCancelError(cancel.error, ctx); return; }
			if (cancel.cancelled) {
				if (!cancelAborted) { cancelAborted = true; ctx.abort(); }
				if (checkoutWaitAbort) checkoutWaitAbort.abort();
				if (!started || checkoutWaitAbort) recordCancelled(cancel.reason ?? "Run or node cancelled", ctx);
			}
		}, 1000);
		cancelTimer.unref?.();
		if (inboundSources.length > 0 && !completed) {
			// Count inactivity, not total fleet runtime: later steps may wait for long chains.
			const waitingSince = Date.now();
			const sourceWaitingSince = new Map<string, number>();
			const dependencyWaitMs = config.dependency_wait_timeout_ms ?? DEFAULT_DEPENDENCY_WAIT_MS;
			const sourceLoop = reviewLoopFor(config.review_plan, config.predecessor ?? "");
			const awaitedLoop = sourceLoop !== ownLoop(config) ? sourceLoop : undefined;
			const predecessors = config.topology === "graph" ? graphPredecessors(config) : undefined;
			const upstreamInstances = predecessors ? graphAncestors(predecessors, inboundSources) : (awaitedLoop?.members ?? inboundSources);
			const offerPath = (cfg: WorkerConfig, src: string) =>
				handoffOfferPath(cfg.session_dir, activeKey(cfg), handoffSourceScope(cfg, src));
			const pollHandoffOwnership = (cfg: WorkerConfig, missing: string[], ownershipWaitSince: string): boolean => {
				const problems: CauseRef[] = [];
				let wake: { customType: string; display: boolean; details: { sender_session: string }; content: string } | undefined;
				for (const src of inboundSources) {
					if (missing.includes(src)) continue;
					const node = sourceNode(cfg, src);
					try {
						const info = resolveSourceInfo(cfg, src);
						if (!info) continue;
						const path = resultPath(cfg.session_dir, info.resultKey);
						parseCompletion(readJson<unknown>(path), info.expected);
						const offer = cfg.handoff_protocol ? parseHandoffOffer(readJson<unknown>(offerPath(cfg, src))) : undefined;
						const ready = parseWorkerReady(readJson<unknown>(readyPath(cfg.session_dir, info.readyInstanceId)));
						if (ready.task_id !== cfg.task_id || ready.token !== cfg.token || ready.instance_id !== info.readyInstanceId) {
							throw new Error("readiness identity mismatch");
						}
						wake ??= {
							customType: "coms-inbound", display: true, details: { sender_session: ready.session_id },
							content: handoffNotification({ ...cfg, instance_id: src }, offer, path, false),
						};
					} catch (error) {
						problems.push({ node_id: node, state: "needs_attention", reason: `Handoff rejected from ${node}: ${errorMessage(error)}` });
					}
				}
				if (problems.length) {
					endWithoutExecuting("needs_attention", problems.map(cause => cause.reason).join("; "), problems, "Handoff validation failed");
					ctx.shutdown();
					return true;
				}
				if (missing.length) return false;
				const ownership = ownershipDependencies(cfg);
				if (!ownership.admitted) {
					const stalled = findStalledOwnershipHolders(cfg, ownership.waiting_on, ownershipWaitSince, waitingSince, dependencyWaitMs, predecessors);
					if (stalled) {
						endWithoutExecuting("needs_attention", stalled.message, stalled.causes, "Ownership wait failed");
						ctx.shutdown();
					}
					return true;
				}
				// A follow-up can still be queued when the next dependency poll runs.
				if (queuedHandoffWake === "queued") {
					queuedHandoffWake = "grace_elapsed";
					return true;
				}
				if (queuedHandoffWake || !wake || typeof pi.sendMessage !== "function") return false;
				queuedHandoffWake = "queued";
				pi.sendMessage(wake, { deliverAs: "followUp", triggerTurn: true });
				return true;
			};
			predecessorTimer = setInterval(() => {
				if (!config || completed || started) return;
				const ownDisposition = dispositionPath(config.session_dir, activeKey(config));
				if (config.version !== 1 && existsSync(ownDisposition)) {
					settleReviewDisposition(config, ownDisposition);
					releaseOwnershipForDisposition(ownDisposition);
					completed = true;
					holdForAttention = true;
					stopTimers();
					ctx.shutdown();
					return;
				}
				const cancel = readCancellation();
				if (cancel.error) { failClosedCancelError(cancel.error, ctx); return; }
				if (cancel.cancelled) {
					if (!cancelAborted) { cancelAborted = true; ctx.abort(); }
					recordCancelled(cancel.reason ?? "Run or node cancelled", ctx);
					return;
				}
				if (inboundSources.length > 1) {
					let timeout: { reason: string; causes: CauseRef[] };
					try {
						const joinDecision = evaluateJoinAdmission(config, inboundSources);
						if (joinDecision.outcome === "blocked") {
							endWithoutExecuting("blocked", joinDecision.reason, joinDecision.causes, "Join dependency failed");
							ctx.shutdown();
							return;
						}
						const cfg = config;
						const withoutOffers = cfg.handoff_protocol ? inboundSources.filter(src => !existsSync(offerPath(cfg, src))) : [];
						// This record is written only after validating the handoff and finding a path conflict.
						const ownershipWait = handoffOwnershipWait(cfg);
						if (ownershipWait && joinDecision.outcome === "admit" && pollHandoffOwnership(cfg, withoutOffers, ownershipWait.updated_at)) return;
						const decision = evaluateDependentWait({
							config: cfg,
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
						timeout = { reason: decision.reason, causes: decision.causes };
					} catch (error) {
						if (isTransientDbError(error)) {
							let lastProgress = waitingSince;
							try { lastProgress = latestUpstreamProgress(readUpstreamProgress(config, upstreamInstances, predecessors), upstreamInstances, waitingSince); } catch { /* ignore */ }
							if (Date.now() - lastProgress <= dependencyWaitMs) return;
						}
						timeout = { reason: errorMessage(error), causes: [] };
					}
					endWithoutExecuting("needs_attention", timeout.reason, timeout.causes, "Join dependency failed");
					ctx.shutdown();
					return;
				}
				let record: ReturnType<typeof predecessorRecord> = {};
				try {
					const status = evaluateSinglePredecessorStatus(config, awaitedLoop);
					const { incoming, execution } = status;
					record = status.record;
					// A predecessor that never executed sends no handoff; one whose handoff was not delivered cannot send it. Either settles this node now.
					if (config.version === 1) {
						if (record.completion?.result.status === "failure" && record.completion.delivery !== "sent") throw new Error(`Upstream failure: ${record.completion.result.summary}`);
					} else if (status.blocked) {
						endWithoutExecuting("blocked", status.blocked.reason, status.blocked.causes, "Chain dependency failed");
						ctx.shutdown();
						return;
					}
					const ownershipWait = record.completion && handoffOwnershipWait(incoming);
					const missingOffer = ownershipWait && incoming.handoff_protocol &&
						!existsSync(offerPath(incoming, incoming.predecessor!));
					if (ownershipWait && pollHandoffOwnership(incoming, missingOffer ? [incoming.predecessor!] : [], ownershipWait.updated_at)) return;
					const decision = evaluateDependentWait({
						config,
						inboundSources,
						predecessors,
						awaitedLoop,
						waitingSince,
						sourceWaitingSince,
						dependencyWaitMs,
						ownershipWait,
						missingOffer: Boolean(missingOffer),
						singleExecution: execution,
					});
					if (decision.action === "wait") {
						if (decision.resetSources?.length) {
							const resetAt = Date.now();
							for (const src of decision.resetSources) sourceWaitingSince.set(src, resetAt);
						}
						return;
					}
					throw new Error(decision.reason);
				} catch (error) {
					if (isTransientDbError(error) && Date.now() - waitingSince <= dependencyWaitMs) return;
					// Without a handoff the predecessor's outcome is unresolved. That is this node's attention condition, not a failure it executed.
					const state = executionOf(record)?.state;
					endWithoutExecuting("needs_attention", errorMessage(error), [{ node_id: predecessorNode(config), state: state && state !== "pending" ? state : "needs_attention", reason: errorMessage(error) }], "Chain dependency failed");
					ctx.shutdown();
				}
			}, 1000);
			predecessorTimer.unref?.();
		}
	};

	const requireManagedTaskInput = (cfg: WorkerConfig): TaskInputRecord => sharedRequireManagedTaskInput(cfg, authoritativeBrief);

	const failStartup = (error: unknown, ctx: ExtensionContext) => {
		released = false;
		preReleaseAbortInFlight = false;
		authoritativeBrief = undefined;
		const message = errorMessage(error);
		recordFailure(message);
		ctx.ui.notify(`Bootstrap initialization failed: ${message}`, "error");
		ctx.shutdown();
	};

	const finishStartup = async (ready: WorkerReady, ctx: ExtensionContext, config: WorkerConfig) => {
		directionReady = config.intervention && config.factory_managed ? { ...ready, version: 2, direction_incarnation: randomUUID() } : ready;
		atomicJson(readyPath(config.session_dir, config.instance_id), directionReady);
		if (ready.unmatched_skills?.length) throw new Error(unknownAllowedSkills(config.persona_name, ready.unmatched_skills));
		initialized = true;
		activeCtx = ctx;
		const deadline = Date.now() + config.ready_timeout_ms;
		while (!released) {
			if (options?.holdRelease) await options.holdRelease;
			const preCancel = readCancellation();
			if (preCancel.error) {
				failClosedCancelError(preCancel.error, ctx);
				return;
			}
			if (preCancel.cancelled) {
				recordCancelled(preCancel.reason ?? "Cancelled before release", ctx);
				return;
			}
			const waitingConfig = currentWorkerConfig()!;
			if (existsSync(join(waitingConfig.session_dir, "abort.json"))) throw new Error("Dispatcher aborted the bootstrap run");
			const releasePath = join(waitingConfig.session_dir, "release.json");
			const managed = isManagedWorker(waitingConfig);
			if (managed ? pathEntryExists(releasePath) : existsSync(releasePath)) {
				if (managed) {
					authoritativeBrief = verifyFactoryReleaseAuthority(waitingConfig);
					requireManagedTaskInput(waitingConfig);
				} else {
					const release = readJson<{ task_id: string; token: string; factory_managed?: unknown }>(releasePath);
					if (release.task_id !== waitingConfig.task_id || release.token !== waitingConfig.token) throw new Error("Invalid bootstrap release token");
					if (release.factory_managed !== undefined) {
						throw new Error("Contradictory release marker: factory_managed metadata on standalone run");
					}
					authoritativeBrief = undefined;
				}
				released = true;
				break;
			}
			if (Date.now() >= deadline) throw new Error("Dispatcher did not release the bootstrap readiness barrier");
			await delay(25);
		}
		// After a reload, durable state decides what this instance may still do; never redo finished work.
		if (config.review_plan) {
			const latest = latestReviewAttempt({
				dir: config.session_dir, runId: config.task_id, plan: config.review_plan,
				instance: config.instance_id, node: config.node_id, predecessor: config.predecessor,
			});
			if (latest.number >= attemptNumber(config.attempt_id) && (latest.number > 1 || (latest.sourceAttempt !== undefined && latest.sourceAttempt !== 1))) config = setWorkerConfig({
				...config, attempt_id: attemptKey(config.review_plan, config.instance_id, latest.number),
				predecessor: latest.source, predecessor_attempt: latest.sourceAttempt,
			});
		}
		// Rehydrate durable claim ids and first_admitted_at before branching so parked loop members keep prior envelopes and post-admission aborts accurate.
		rehydrateClaims(config);
		try {
			const priorProgress = readJson<{ first_admitted_at?: unknown }>(join(config.session_dir, `${config.instance_id}.progress.json`));
			if (typeof priorProgress?.first_admitted_at === "number" && Number.isFinite(priorProgress.first_admitted_at)) {
				firstAdmittedAt = firstAdmittedAt === undefined ? priorProgress.first_admitted_at : Math.min(firstAdmittedAt, priorProgress.first_admitted_at);
			}
		} catch { /* missing or unreadable progress file: firstAdmittedAt will be set on admission */ }
		const priorPath = resultPath(config.session_dir, activeKey(config));
		if (existsSync(priorPath)) {
			const prior = parseCompletion(readJson<unknown>(priorPath), ownExpectation(config));
			completed = true; started = true;
			delivered = deliverySettled(config, prior);
			if (ownLoop(config)) {
				if (config.write_paths?.length && existsSync(ownershipPath(config.session_dir, config.instance_id))) {
					tryAdmitOwnership(false);
				}
				if (delivered) park();
				else admitted = true;
			}
		} else if (existsSync(dispositionPath(config.session_dir, activeKey(config))) || (config.review_plan && existsSync(errorFile()))) {
			settleReviewDisposition(config, dispositionPath(config.session_dir, activeKey(config)));
			// A node that already ended without executing must never start timers, admit work, or overwrite its disposition on restart.
			completed = true; holdForAttention = true;
		} else {
			const postReleaseCancel = readCancellation();
			if (postReleaseCancel.error) { failClosedCancelError(postReleaseCancel.error, ctx); return; }
			if (postReleaseCancel.cancelled) { recordCancelled(postReleaseCancel.reason ?? "Run or node cancelled", ctx); return; }
		}
		const inboundRestart = inboundEdgesOf(config);
		const isJoinRestart = inboundRestart.length > 1 && attemptNumber(config.attempt_id) === 1;
		if (!completed && isJoinRestart && existsSync(handoffClaimPath(config.session_dir, activeKey(config)))) {
			const claim = parseJoinHandoffClaim(readJson<unknown>(handoffClaimPath(config.session_dir, activeKey(config))));
			const reason = `join handoffs (${claim.handoff_ids.join(", ")}) were accepted but no result was recorded before this worker restarted; the task is not replayed automatically and its effects are unknown`;
			endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], "Worker restarted after accepting its task");
		} else if (!completed && !isJoinRestart && inboundRestart.length >= 1 && existsSync(handoffClaimPath(config.session_dir, activeKey(config), handoffSourceScope(config)))) {
			// The handoff was accepted by an earlier incarnation of this worker, which never saved a result. Whatever it did cannot be known, so the
			// task is not replayed and the claim is not reset: the node needs attention until an operator decides.
			const claim = parseHandoffClaim(readJson<unknown>(handoffClaimPath(config.session_dir, activeKey(config), handoffSourceScope(config))));
			const reason = `handoff ${isLegacyClaim(claim) ? "from " + claim.predecessor : claim.handoff_id} was accepted but no result was recorded before this worker restarted; the task is not replayed automatically and its effects are unknown`;
			endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], "Worker restarted after accepting its task");
		}
		if (!completed && checkAndApplyFailFast(ctx)) return;
		if (!completed && !holdForAttention) restoreUnseenPollSteering(config);
		else clearUnseenPollSteering(config);
		startWorkerTimers(ctx);
		admitPendingOffersOnRelease(ctx);
	};

	pi.on("session_start", async (event, ctx) => {
		const configPath = pi.getFlag("bootstrap-worker-config");
		if (typeof configPath !== "string" || !configPath) return;
		const reason = (event as { reason?: string } | undefined)?.reason;
		// The user replaced this pane's session; the old one already recorded why the bootstrap work stopped.
		if (reason === "new" || reason === "resume" || reason === "fork") {
			// Pi normally builds a fresh runtime for these, so this state is already empty. If a runtime is
			// ever reused, drop every trace of the old run so no hook injects its persona or task again.
			detached = true; stopTimers(); unseenPollSteering.clear(); pendingChecks.clear(); parkedTools = undefined; completionReminderAttempt = undefined;
			writeScopeBeforeKey = undefined; writeScopeHashCache.clear();
			if (registeredDirectionConflict) {
				pi.registerTool(completeToolDefinition(false));
				registeredDirectionConflict = false;
			}
			if (originalTools) { try { pi.setActiveTools(originalTools); } catch { /* best effort */ } }
			config = undefined; staticTopology = undefined; ownComsIdentity = undefined; authoritativeBrief = undefined; originalTools = undefined; allowedSkillNames = undefined; activityAt = undefined; startedAt = undefined; firstAdmittedAt = undefined; currentModel = undefined; attemptUsage.reset(); cancelAborted = false;
			waitingForHumanSince = undefined; directionReady = undefined; pendingDirectionId = undefined; directionResult = undefined; inBeforeAgentStart = false;
			released = initialized = completing = completionRequested = completed = holdForAttention = delivered = started = admitted = ownershipAdmitted = startupSeen = failureRecorded = preReleaseAbortInFlight = checkoutAdmitted = false;
			return;
		}
		try {
			const rawConfig = readJson<{ instance_id?: unknown; session_dir?: unknown }>(configPath);
			let parsedConfig: WorkerConfig;
			try { parsedConfig = parseWorkerConfig(rawConfig); }
			catch (error) {
			// Nothing identifies this worker for certain, but when the file names its own instance the dispatcher should still hear why it never became ready.
			if (typeof rawConfig?.instance_id === "string" && typeof rawConfig.session_dir === "string" && /^a\d+-[a-z0-9-]+$/.test(rawConfig.instance_id)) {
			try { atomicJson(join(rawConfig.session_dir, `${rawConfig.instance_id}.error.json`), { error: errorMessage(error) }); failureRecorded = true; } catch { /* session files unavailable */ }
			}
			throw error;
			}
			config = parsedConfig;
			const startupConfig = parsedConfig;
			if (!startupConfig.task_id || !startupConfig.token || !/^a\d+-[a-z0-9-]+$/.test(startupConfig.instance_id)) throw new Error("Invalid bootstrap child configuration");
			staticTopology = {
				inbound: inboundEdgesOf(startupConfig),
				outbound: resolvedOutboundEdges(startupConfig),
			};
			// The flag outlives /new, /resume and /fork: a reload of the replacement session is still not this run's worker.
			try {
				if (readJson<{ token?: string }>(detachedFile(startupConfig)).token === startupConfig.token) { detached = true; clearWorkerConfig(); return; }
			} catch { /* never replaced */ }
			const active = pi.getActiveTools();
			const registered = new Set(pi.getAllTools().map(tool => tool.name));
			for (const tool of ["coms_send", ...startupConfig.tools]) {
				if (!registered.has(tool)) throw new Error(`Required tool is unavailable: ${tool}`);
			}
			// Startup hooks run in extension order; Coms is loaded before this extension. Find the
			// registration this process actually wrote so a collision cannot be mistaken for the
			// pre-existing registry entry at the requested name.
			type ComsRegistration = { pid?: number; name?: string; session_id?: string; endpoint?: string; model?: string; started_at?: string };
			const registryDir = join(startupConfig.coms_dir, "projects", startupConfig.coms_project, "agents");
			let ownRegistrations: ComsRegistration[] = [];
			try {
				ownRegistrations = readdirSync(registryDir).filter(file => file.endsWith(".json")).flatMap(file => {
					try {
						const entry = readRegularJsonNoSymlink<ComsRegistration>(join(registryDir, file), "Coms registry entry");
						return entry.pid === process.pid ? [entry] : [];
					} catch { return []; }
				});
			} catch { /* Coms may not have created its registry directory */ }
			ownRegistrations.sort((a, b) => (Date.parse(b.started_at ?? "") || 0) - (Date.parse(a.started_at ?? "") || 0));
			const ownRegistration = ownRegistrations.find(entry => entry.name === startupConfig.instance_id) ?? ownRegistrations[0];
			const expectedRegistryPath = join(registryDir, `${startupConfig.instance_id}.json`);
			if (!ownRegistration && !existsSync(expectedRegistryPath)) throw new Error("Coms did not register the expected child identity");
			const registry = ownRegistration ?? readRegularJsonNoSymlink<ComsRegistration>(expectedRegistryPath, "Coms registry entry");
			if (ownRegistration && typeof registry.name === "string" && registry.name !== startupConfig.instance_id) {
				throw new Error(`coms name collision: wanted ${startupConfig.instance_id}, got ${registry.name}`);
			}
			if (registry.pid !== process.pid || registry.name !== startupConfig.instance_id || !registry.session_id || !registry.endpoint) throw new Error("Coms registry identity mismatch");
			ownComsIdentity = { session_id: registry.session_id, endpoint: registry.endpoint };
			if (!ctx.model) throw new Error("No model was resolved for the child");
			if (startupConfig.expected_model && !modelMatches(startupConfig.expected_model, `${ctx.model.provider}/${ctx.model.id}`)) throw new Error("Child model does not match the launch plan");
			currentModel = `${ctx.model.provider}/${ctx.model.id}`;
			attemptUsage.reset();
			originalTools = [...active];
			const includeDirectionConflict = Boolean(startupConfig.intervention && startupConfig.factory_managed);
			if (includeDirectionConflict !== registeredDirectionConflict) {
				pi.registerTool(completeToolDefinition(includeDirectionConflict));
				registeredDirectionConflict = includeDirectionConflict;
			}
			let initialTaskInput: TaskInputRecord | undefined;
			const inputFile = taskInputPath(startupConfig.session_dir, attemptKey(startupConfig.review_plan, startupConfig.instance_id));
			if (existsSync(inputFile)) {
				try {
					initialTaskInput = parseTaskInput(readJson<unknown>(inputFile), {
						...ownExpectation(startupConfig),
						attempt_id: startupConfig.review_plan ? attemptKey(startupConfig.review_plan, startupConfig.instance_id) : startupConfig.attempt_id,
					});
				} catch { /* corrupt/unreadable task input is surfaced on admission */ }
			}
			const briefMeta = formatAuthoritativeBriefWithMeta(startupConfig, initialTaskInput, staticTopology);
			const mode = collaborationModeOf(startupConfig);
			const tools = startupConfig.tools.length ? startupConfig.tools : active;
			const baseTools = tools.filter(tool =>
				!tool.startsWith("bootstrap_") &&
				!tool.startsWith("factory_") &&
				(mode !== "independent" || !tool.startsWith("coms_")),
			);
			pi.setActiveTools([...new Set([
				...baseTools,
				"bootstrap_complete",
				...(briefMeta.readInputActive ? ["bootstrap_read_input"] : []),
				...(requiredChecksOf(startupConfig).length > 0 ? ["bootstrap_verify"] : []),
				...(includeDirectionConflict ? ["bootstrap_request_direction"] : []),
				...(mode !== "independent" ? active.filter(tool => tool.startsWith("coms_")) : []),
			])]);
			const readyMeta = resolveReadyHostMetadata(startupConfig, hostEnv ?? process.env);
			const ready: WorkerReady = {
				version: 1, task_id: startupConfig.task_id, token: startupConfig.token, instance_id: startupConfig.instance_id,
				pid: process.pid, name: registry.name, session_id: registry.session_id, endpoint: registry.endpoint,
				model: `${ctx.model.provider}/${ctx.model.id}`, start_time: processStartTime(process.pid),
				steering: 1,
				...readyMeta,
			};
			const flag = pi.getFlag("allowed-skills");
			const allowed = typeof flag === "string" ? new Set(flag.split(",").filter(name => name !== "none")) : undefined;
			allowedSkillNames = allowed;
			if (allowed && reason !== "reload") {
				// Pi completes resource discovery after session_start. Its startup command sees the structured skills.
				pi.registerCommand(BOOTSTRAP_LAUNCH_COMMAND, {
					description: "Acknowledge bootstrap startup after discovering resources",
					handler: async (message, launchCtx) => {
						const currentConfig = currentWorkerConfig();
						if (!currentConfig || message !== currentConfig.startup_message || detached || initialized || failureRecorded) return;
						try {
							const skills = launchCtx.getSystemPromptOptions().skills ?? [];
							ready.kept_skills = skills.filter(skill => allowed.has(skill.name)).map(skill => skill.name);
							const kept = new Set(ready.kept_skills);
							ready.unmatched_skills = [...allowed].filter(name => !kept.has(name));
							await finishStartup(ready, launchCtx, currentConfig);
						} catch (error) { failStartup(error, launchCtx); }
					},
				});
				return;
			}
			// Reload preserves the report from the original launch without replaying its startup command.
			if (allowed && existsSync(readyPath(startupConfig.session_dir, startupConfig.instance_id))) {
				const prior = parseWorkerReady(readJson<unknown>(readyPath(startupConfig.session_dir, startupConfig.instance_id)));
				if (prior.task_id !== startupConfig.task_id || prior.token !== startupConfig.token || prior.instance_id !== startupConfig.instance_id) {
					throw new Error("Previous readiness identity mismatch");
				}
				ready.kept_skills = prior.kept_skills;
				ready.unmatched_skills = prior.unmatched_skills;
			}
			await finishStartup(ready, ctx, startupConfig);
		} catch (error) { failStartup(error, ctx); }
	});

	const resolveWakeInbound = (cfg: WorkerConfig, revising: boolean): { isJoin: boolean; sources: string[] } => {
		if (revising) {
			return { isJoin: false, sources: cfg.predecessor ? [cfg.predecessor] : [] };
		}
		if (cfg.succession) {
			return { isJoin: false, sources: [cfg.succession.predecessor_instance_id] };
		}
		const edges = inboundEdgesOf(cfg);
		return { isJoin: edges.length > 1, sources: edges };
	};

	const findClaimedHandoff = (cfg: WorkerConfig, targetHandoffId: string): { accepted_at: string } | undefined => {
		if (cfg.succession) {
			const key = attemptKey(cfg.review_plan, cfg.instance_id, attemptNumber(cfg.attempt_id));
			const claimFile = handoffClaimPath(cfg.session_dir, key, cfg.succession.predecessor_instance_id);
			if (!existsSync(claimFile)) return undefined;
			try {
				const claim = parseHandoffClaim(readJson<unknown>(claimFile), {
					run_id: cfg.task_id,
					source_instance_id: cfg.succession.predecessor_instance_id,
					destination: { instance_id: cfg.instance_id, node_id: cfg.node_id, attempt_id: cfg.attempt_id },
				});
				if (!isLegacyClaim(claim) && claim.handoff_id === targetHandoffId) return { accepted_at: claim.accepted_at };
			} catch { /* ignore */ }
			return undefined;
		}
		const loop = ownLoop(cfg);
		const inbound = inboundEdgesOf(cfg);
		const maxAttempt = cfg.review_plan ? attemptNumber(cfg.attempt_id) : 1;
		for (let n = maxAttempt; n >= 1; n--) {
			const key = attemptKey(cfg.review_plan, cfg.instance_id, n);
			const attemptId = cfg.review_plan ? key : cfg.attempt_id;
			if (n === 1 && inbound.length > 1) {
				const joinClaimFile = handoffClaimPath(cfg.session_dir, key);
				if (!existsSync(joinClaimFile)) continue;
				try {
					const claim = parseJoinHandoffClaim(readJson<unknown>(joinClaimFile), {
						run_id: cfg.task_id,
						destination: { instance_id: cfg.instance_id, node_id: cfg.node_id, attempt_id: attemptId },
					});
					if (claim.handoff_ids.includes(targetHandoffId)) return { accepted_at: claim.accepted_at };
				} catch { /* ignore unreadable claim here; admission path reports it */ }
				continue;
			}
			const originalSource = inbound[0] ?? cfg.predecessor;
			const src = n > 1 && loop
				? revisionSourceForAttempt(cfg.session_dir, cfg.task_id, loop, cfg.instance_id, n, originalSource ?? cfg.predecessor).predecessor
				: originalSource;
			if (!src) continue;
			const claimFile = handoffClaimPath(cfg.session_dir, key, handoffSourceScope(cfg, src));
			if (!existsSync(claimFile)) continue;
			try {
				const claim = parseHandoffClaim(readJson<unknown>(claimFile), {
					run_id: cfg.task_id,
					source_instance_id: src,
					destination: { instance_id: cfg.instance_id, node_id: cfg.node_id, attempt_id: attemptId },
				});
				if (!isLegacyClaim(claim) && claim.handoff_id === targetHandoffId) return { accepted_at: claim.accepted_at };
			} catch { /* ignore */ }
		}
		return undefined;
	};

	const handlePaneWake = async (wakeHandoffId: string, ctx: ExtensionContext, wakeSource: "pane" | "release" = "pane"): Promise<{ action: "handled" }> => {
		if (!config) return { action: "handled" };
		const refusePrefix = wakeSource === "release" ? "Pending handoff refused" : "Pane wake-up refused";
		const duplicatePrefix = wakeSource === "release" ? "Duplicate handoff ignored" : "Duplicate pane wake-up ignored";
		const recordWakeRejection = (targetCfg: WorkerConfig, kind: RejectionKind, reason: string, sourceInstance?: string) => {
			try {
				recordHandoffRejection(targetCfg, { at: new Date().toISOString(), kind, severity: "notification", reason, handoff_id: wakeHandoffId }, sourceInstance);
			} catch { /* project storage unavailable */ }
			ctx.ui.notify(`${refusePrefix}: ${reason}`, "warning");
		};
		let priorClaim: ReturnType<typeof findClaimedHandoff>;
		try {
			priorClaim = findClaimedHandoff(config, wakeHandoffId);
		} catch (error) {
			failClosedCancelError(errorMessage(error), ctx);
			return { action: "handled" };
		}
		if (priorClaim) {
			ctx.ui.notify(`${duplicatePrefix}: ${wakeHandoffId} was already accepted at ${priorClaim.accepted_at}`, "info");
			return { action: "handled" };
		}
		if (holdForAttention) {
			recordWakeRejection(config, "conflict", `worker ${config.instance_id} is held for attention and cannot accept handoff ${wakeHandoffId}`);
			return { action: "handled" };
		}
		if (checkAndApplyFailFast(ctx)) {
			recordWakeRejection(config, "conflict", `worker ${config.instance_id} is failing fast and cannot accept handoff ${wakeHandoffId}`);
			return { action: "handled" };
		}
		const loop = ownLoop(config);
		const currentAttempt = attemptNumber(config.attempt_id);
		let incoming = config;
		let revising = false;
		if (completed) {
			if (loop) {
				if (!delivered && completionSettled) await completionSettled;
				if (!config) return { action: "handled" };
				if (!delivered) {
					try { refreshParkedDelivery(); } catch { /* handled below */ }
				}
				if (delivered && !holdForAttention) {
					revising = true;
					const nextAttempt = currentAttempt + 1;
					incoming = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt) };
					try {
						const src = revisionSourceForAttempt(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt, config.predecessor);
						let revPred = src.predecessor;
						let revPredAttempt = src.predecessor_attempt;
						if ((loop.builder_ladder_tries !== undefined && (revPred === loop.target || (!revPred && config.predecessor === loop.target))) ||
							(loop.fallback?.model_ladder?.length && revPred === loop.fallback.instance_id)) {
							const srcInst = revPred ?? loop.target;
							const offerFile = handoffOfferPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, nextAttempt), srcInst);
							if (existsSync(offerFile)) {
								try {
									const offer = parseHandoffOffer(readJson<unknown>(offerFile));
									revPred = srcInst;
									revPredAttempt = attemptNumber(offer.source.attempt_id);
								} catch { /* validated below */ }
							}
						}
						if (!revPred) return { action: "handled" };
						incoming = { ...incoming, predecessor: revPred, predecessor_attempt: revPredAttempt };
					} catch (error) {
						recordFailure(errorMessage(error), incoming);
						return { action: "handled" };
					}
				} else {
					recordWakeRejection(config, "conflict", `worker ${config.instance_id} is not parked for a revision`);
					return { action: "handled" };
				}
			} else {
				recordWakeRejection(config, "conflict", `worker ${config.instance_id} has already completed its attempt`);
				return { action: "handled" };
			}
		}

		const isRevisionAttempt = revising || (!!loop && !incoming.succession && attemptNumber(incoming.attempt_id) > 1);
		const { isJoin, sources: inboundEdges } = resolveWakeInbound(incoming, isRevisionAttempt);
		if (!incoming.handoff_protocol || inboundEdges.length === 0) {
			recordWakeRejection(incoming, "offer", !incoming.handoff_protocol
				? "worker does not use durable handoff offers"
				: `${incoming.instance_id} has no inbound handoff`);
			return { action: "handled" };
		}
		const destKey = attemptKey(incoming.review_plan, incoming.instance_id, attemptNumber(incoming.attempt_id));
		const validateOfferForWake = (offer: HandoffOffer, expectedSource: string): { kind: RejectionKind; reason: string } | undefined =>
			validateOfferIdentity(offer, incoming, expectedSource, wakeHandoffId);
		const dispatchPaneWake = (offer: HandoffOffer) => {
			if (typeof pi.sendMessage !== "function") {
				recordWakeRejection(incoming, "conflict", "runtime cannot dispatch pane wake-up message (sendMessage unavailable)", offer.source.instance_id);
				return;
			}
			const isSuccessionWake = Boolean(incoming.succession && !revising);
			const failed = isSuccessionWake ? false : isOfferResultFailure(incoming, offer);
			const notification = isSuccessionWake
				? nodeSuccessionNotification(incoming.token, incoming.task_id, offer)
				: handoffNotification({ ...incoming, instance_id: offer.source.instance_id }, offer, offer.result_path, failed);
			pi.sendMessage({
				customType: "bootstrap-pane-wake",
				content: notification,
				display: true,
				details: {
					wake_source: "pane",
					handoff_id: offer.handoff_id,
					source_instance: offer.source.instance_id,
					msg_id: `pane-wake:${offer.handoff_id}`,
				},
			}, { deliverAs: "followUp", triggerTurn: true });
		};

		if (isJoin) {
			const joinClaimFile = handoffClaimPath(incoming.session_dir, destKey);
			if (existsSync(joinClaimFile)) {
				try {
					const joinClaim = parseJoinHandoffClaim(readJson<unknown>(joinClaimFile), {
						run_id: incoming.task_id,
						destination: { instance_id: incoming.instance_id, node_id: incoming.node_id, attempt_id: incoming.attempt_id },
					});
					if (joinClaim.handoff_ids.includes(wakeHandoffId)) {
						ctx.ui.notify(`${duplicatePrefix}: ${wakeHandoffId} was already accepted at ${joinClaim.accepted_at}`, "info");
						return { action: "handled" };
					}
					recordWakeRejection(incoming, "conflict", `handoff ${wakeHandoffId} cannot be accepted: join handoffs (${joinClaim.handoff_ids.join(", ")}) were already accepted`);
				} catch (error) {
					recordWakeRejection(incoming, "conflict", `the recorded acceptance is unusable: ${errorMessage(error)}; it was not reset`);
				}
				return { action: "handled" };
			}
			for (const src of inboundEdges) {
				const offerFile = handoffOfferPath(incoming.session_dir, destKey, src);
				if (!existsSync(offerFile)) continue;
				let offer: HandoffOffer;
				try { offer = parseHandoffOffer(readJson<unknown>(offerFile)); }
				catch { continue; }
				if (offer.handoff_id !== wakeHandoffId) continue;
				const mismatch = validateOfferForWake(offer, src);
				if (mismatch) {
					recordWakeRejection(incoming, mismatch.kind, mismatch.reason, src);
					return { action: "handled" };
				}
				dispatchPaneWake(offer);
				return { action: "handled" };
			}
			recordWakeRejection(incoming, "offer", `there is no handoff offer for ${incoming.instance_id} (${destKey}) matching ${wakeHandoffId}; the pane wake-up alone cannot authorize work`);
			return { action: "handled" };
		}

		const src = inboundEdges[0]!;
		const scope = handoffSourceScope(incoming, src);
		const claimFile = handoffClaimPath(incoming.session_dir, destKey, scope);
		if (existsSync(claimFile)) {
			try {
				const claim = parseHandoffClaim(readJson<unknown>(claimFile), {
					run_id: incoming.task_id,
					source_instance_id: src,
					destination: { instance_id: incoming.instance_id, node_id: incoming.node_id, attempt_id: incoming.attempt_id },
				});
				if (!isLegacyClaim(claim) && claim.handoff_id === wakeHandoffId) {
					ctx.ui.notify(`${duplicatePrefix}: ${claim.handoff_id} was already accepted at ${claim.accepted_at}`, "info");
					return { action: "handled" };
				}
				const accepted = isLegacyClaim(claim) ? "(legacy)" : claim.handoff_id;
				recordWakeRejection(incoming, "conflict", `handoff ${wakeHandoffId} cannot be accepted: handoff ${accepted} was already accepted for ${incoming.instance_id}`, src);
			} catch (error) {
				recordWakeRejection(incoming, "conflict", `the recorded acceptance is unusable: ${errorMessage(error)}; it was not reset`, src);
			}
			return { action: "handled" };
		}
		const offerFile = handoffOfferPath(incoming.session_dir, destKey, scope);
		if (!existsSync(offerFile)) {
			recordWakeRejection(incoming, "offer", `there is no handoff offer for ${incoming.instance_id} (${destKey}); the pane wake-up alone cannot authorize work`, src);
			return { action: "handled" };
		}
		let offer: HandoffOffer;
		try { offer = parseHandoffOffer(readJson<unknown>(offerFile)); }
		catch (error) {
			recordWakeRejection(incoming, "offer", `the handoff offer is unusable: ${errorMessage(error)}`, src);
			return { action: "handled" };
		}
		const mismatch = validateOfferForWake(offer, src);
		if (mismatch) {
			recordWakeRejection(incoming, mismatch.kind, mismatch.reason, src);
			return { action: "handled" };
		}
		dispatchPaneWake(offer);
		return { action: "handled" };
	};

	const admitPendingOffersOnRelease = (ctx: ExtensionContext) => {
		if (!config || !released || detached || holdForAttention || failureRecorded || preReleaseAbortInFlight) return;
		if (!config.handoff_protocol || typeof pi.sendMessage !== "function") return;
		const loop = ownLoop(config);
		const parkedReload = completed && Boolean(loop) && delivered;
		if (!parkedReload && (completed || started)) return;
		let incoming = config;
		let revising = false;
		if (parkedReload && loop) {
			const nextAttempt = attemptNumber(config.attempt_id) + 1;
			incoming = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt) };
			try {
				if (readFinalization(config.session_dir, config.task_id, loop, config.instance_id)) return;
				if (!attemptAuthorized(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt)) return;
				const src = revisionSourceForAttempt(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt, config.predecessor);
				if (!src.predecessor) return;
				incoming = { ...incoming, ...src };
				revising = true;
			} catch (error) {
				recordFailure(errorMessage(error), incoming);
				return;
			}
		}
		const { sources } = resolveWakeInbound(incoming, revising || (!!loop && !incoming.succession && attemptNumber(incoming.attempt_id) > 1));
		const scan = findPendingReleaseOffer(incoming, sources, { revising });
		if (scan.status === "wake" || scan.status === "mismatch") {
			void handlePaneWake(scan.offer.handoff_id, ctx, "release");
		} else if (scan.status === "corrupt") {
			try {
				recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "offer", severity: "integrity", reason: scan.reason }, scan.sourceInstanceId);
			} catch { /* project storage unavailable */ }
			recordFailure(`Handoff rejected: ${scan.reason}`, incoming);
			ctx.shutdown();
		}
	};

	pi.on("input", async (event, ctx) => {
		if (!config) return;
		if (!initialized || !released) return { action: "handled" as const };
		if (event.text !== config.startup_message) {
			const wakeHandoffId = !event.images?.length ? parsePaneWakeLine(event.text) : undefined;
			if (!wakeHandoffId) return;
			return handlePaneWake(wakeHandoffId, ctx);
		}
		if (completed || holdForAttention || checkAndApplyFailFast(ctx)) return { action: "handled" as const };
		startupSeen = true;
		// The explicit startup message is intercepted for followers and succession replacements; an inbound handoff offer activates them.
		if (config.predecessor || config.succession) return { action: "handled" as const };
		if (isManagedWorker(config)) {
			try {
				if (!started) {
					authoritativeBrief = verifyFactoryReleaseAuthority(config);
				}
				requireManagedTaskInput(config);
			} catch (error) {
				if (isTransientDbError(error)) {
					deferTransientDb(config, undefined, ctx, `Factory database error during root admission: ${errorMessage(error)}`, config.node_id);
					return { action: "handled" as const };
				}
				if (isCorruptDbError(error)) {
					const reason = `Factory database error during root admission: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], reason, config);
				} else {
					recordFailure(`Task input validation failed: ${errorMessage(error)}`);
				}
				ctx.shutdown();
				return { action: "handled" as const };
			}
		}
		if (!tryAdmitOwnership()) {
			persistOwnership("waiting");
			return { action: "handled" as const };
		}
		return { action: "transform" as const, text: taskPrompt(config) };
	});

	// Let Pi rebuild its default prompt with restored tools and filtered skills before the next hook adds the persona.
	pi.on("before_agent_start", async event => {
		if (!config || !released) return;
		const handoffWake = event.messageType === "custom" && isHandoffInbound(event.message);
		if (ownLoop(config) && completed && handoffWake && !delivered) {
			if (completionSettled) await completionSettled;
			if (!config || !released) return;
			try { refreshParkedDelivery(); } catch { /* handled by admission hook */ }
		}
		const options = event.systemPromptOptions;
		if (!options) return;
		if (ownLoop(config) && delivered && !holdForAttention && handoffWake && parkedTools) {
			options.selectedTools = [...parkedTools];
		}
		const allowed = allowedSkillNames;
		if (allowed) {
			options.skills = options.skills?.filter(skill => allowed.has(skill.name));
		}
	});

	const buildAttemptSystemPrompt = (
		basePrompt: string,
		cfg: WorkerConfig,
		taskInput: TaskInputRecord | undefined,
	): string => {
		const interventionPolicy = cfg.factory_managed && cfg.intervention
			? `Human direction: offer plan choice IDs using bootstrap_request_direction: ${JSON.stringify(cfg.intervention.choices)}.` +
				(cfg.intervention.required?.length ? ` Required choices (while applicable): ${cfg.intervention.required.join(", ")}.` : "") +
				(cfg.intervention.require_route ? " A successful decision requires a human selection of a routing choice." : "") +
				" Once selected, a route cannot change within this attempt; you may still ask for clarification.\n"
			: "";
		const briefMeta = formatAuthoritativeBriefWithMeta(cfg, taskInput, staticTopology);
		if (briefMeta.readInputActive && !parkedTools && !pi.getActiveTools().includes("bootstrap_read_input")) {
			pi.setActiveTools([...pi.getActiveTools(), "bootstrap_read_input"]);
		}
		return `${basePrompt}\n\n${staticExecutionContract(cfg)}\n\n${cfg.persona}\n\n` +
			`## Authoritative assignment instructions\n` +
			briefMeta.text +
			interventionPolicy;
	};

	pi.on("before_agent_start", async (event, ctx) => {
		inBeforeAgentStart = true;
		try {
		if (!config || !released) {
			if (pi.getFlag("bootstrap-worker-config") && !detached) {
				preReleaseAbortInFlight = true;
				ctx.abort();
			}
			return;
		}
		// A notification that is refused or replayed must not take away the tools of work that was already accepted.
		const handoffWake = event.messageType === "custom" && isHandoffInbound(event.message);
		const customMessage = event.messageType === "custom" ? event.message : undefined;
		const messageDetails = customMessage?.details;
		startingHandoffId = handoffWake && isRecord(messageDetails) && typeof messageDetails.msg_id === "string" ? messageDetails.msg_id : undefined;
		// A recorded failure is final. Coms can hand over a prompt it held as soon as the failed run settles.
		if (failureRecorded && !completed && handoffWake) { ctx.abort(); return; }
		if (ownLoop(config) && completed && handoffWake && !delivered) {
			// Let an in-flight completion finish writing the previous attempt before advancing.
			if (completionSettled) await completionSettled;
			if (!config || !released) { ctx.abort(); return; }
			try { refreshParkedDelivery(); }
			catch (error) { failClosedCancelError(errorMessage(error), ctx); return; }
		}
		const wasAdmitted = admitted;
		admitted = false;
		const loop = ownLoop(config);
		const currentAttempt = attemptNumber(config.attempt_id);
		const revising = !!loop && delivered && !holdForAttention && handoffWake;
		let incoming = config;
		if (revising) {
			const nextAttempt = currentAttempt + 1;
			incoming = { ...config, attempt_id: attemptKey(config.review_plan, config.instance_id, nextAttempt) };
			try {
				const src = revisionSourceForAttempt(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt, config.predecessor);
				let revPred = src.predecessor;
				let revPredAttempt = src.predecessor_attempt;
				if ((loop.builder_ladder_tries !== undefined && (revPred === loop.target || (!revPred && config.predecessor === loop.target))) ||
					(loop.fallback?.model_ladder?.length && revPred === loop.fallback.instance_id)) {
					const srcInst = revPred ?? loop.target;
					const offerFile = handoffOfferPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, nextAttempt), srcInst);
					if (existsSync(offerFile)) {
						try {
							const offer = parseHandoffOffer(readJson<unknown>(offerFile));
							revPred = srcInst;
							revPredAttempt = attemptNumber(offer.source.attempt_id);
						} catch { /* validated below */ }
					}
				}
				if (!revPred) { admitted = wasAdmitted; ctx.abort(); return; }
				incoming = { ...incoming, predecessor: revPred, predecessor_attempt: revPredAttempt };
				const root = config.succession?.root_instance_id ?? config.instance_id;
				const finalization = readFinalization(config.session_dir, config.task_id, loop, root);
				const blockedAttempt = finalization?.attempt_id === attemptKey(config.review_plan, root, nextAttempt) &&
					existsSync(dispositionPath(incoming.session_dir, activeKey(incoming)));
				if (finalization && !blockedAttempt) {
					const inbound = event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined;
					if (inbound && isHandoffInbound(inbound) && typeof inbound.content === "string" && inbound.content.includes("bootstrap-handoff:")) {
						try { recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "conflict", severity: "notification", reason: "node finalized" }); } catch { /* project storage unavailable */ }
					}
					admitted = wasAdmitted; ctx.abort(); return;
				}
				if (config.factory_managed) {
					const review = config.instance_id === loop.target ? src.predecessor_attempt : currentAttempt;
					revisionCapacity(config.session_dir, config.task_id, config.review_plan!, loop, review, true);
				}
				if (!attemptAuthorized(config.session_dir, config.task_id, loop, config.instance_id, nextAttempt)) { ctx.abort(); return; }
				const dead = blockedAttempt ? [] : deadLoopMembers(config.session_dir, loop, config.roster ?? [], config.instance_id);
				if (dead.length) {
					const inbound = event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined;
					if (inbound && isHandoffInbound(inbound) && typeof inbound.content === "string" && inbound.content.includes("bootstrap-handoff:")) {
						try { recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "conflict", severity: "notification", reason: `Feedback edge is dead: parked agent ${dead.map(d => d.node_id).join(", ")} exited` }); } catch { /* project storage unavailable */ }
					}
					admitted = wasAdmitted; ctx.abort(); return;
				}
			} catch (error) { ctx.abort(); recordFailure(errorMessage(error), incoming); return; }
		} else if (delivered || holdForAttention) { ctx.abort(); return; }
		// Likewise a cancelled attempt: it counts as completed, but must not start another turn.
		if (handoffWake && completed && !delivered && readCancellation(config).cancelled) { ctx.abort(); return; }
		const incomingDisposition = dispositionPath(incoming.session_dir, activeKey(incoming));
		if (incoming.review_plan && existsSync(incomingDisposition)) {
			settleReviewDisposition(incoming, incomingDisposition);
			completed = true;
			holdForAttention = true;
			if (revising) finishBlockedRevision(incoming);
			ctx.abort();
			ctx.shutdown();
			return;
		}
		if (!completed || revising) {
			const cancel = readCancellation(incoming);
			if (cancel.error) {
				failClosedCancelError(cancel.error, ctx, incoming);
				return;
			}
			if (cancel.cancelled) {
				ctx.abort();
				recordCancelled(cancel.reason ?? "Run or node cancelled", ctx, false, incoming);
				return;
			}
		}
		if (checkAndApplyFailFast(ctx, incoming)) return;
		const customInbound = event.messageType === "custom" ? event.message : undefined;
		const inboundMsg = normalizeInboundMessage(customInbound);
		if (customInbound?.customType === "bootstrap-ownership-admit") {
			const details = isRecord(customInbound.details) ? customInbound.details as { token?: string; instance_id?: string } : undefined;
			if (details?.token !== config.token || details.instance_id !== config.instance_id) {
				admitted = wasAdmitted; ctx.abort(); return;
			}
		}
		if (isHandoffInbound(customInbound) && collaborationModeOf(config) === "independent" && !revising && ((!config.predecessor && !config.succession) || completed)) {
			// Independent mode rejects unsolicited peer task activation while keeping user controls and internal handoffs.
			admitted = wasAdmitted; ctx.abort(); return;
		}
		let taskInput: TaskInputRecord | undefined;
		const managed = isManagedWorker(incoming);
		if (managed) {
			try {
				if (!started) {
					authoritativeBrief = verifyFactoryReleaseAuthority(incoming);
				}
				taskInput = requireManagedTaskInput(incoming);
				// Decision nodes verify their bound plan at completion (preserving review.complete diagnostics);
				// non-decision workers verify it before admitting work or handoffs.
				verifyManagedBoundReviewPlan(incoming.factory_managed!, incoming.task_id, incoming.review_plan, incoming.roster ?? [], incoming.node_id);
			} catch (error) {
				if (isTransientDbError(error)) {
					admitted = wasAdmitted;
					deferTransientDb(
						incoming,
						inboundMsg,
						ctx,
						`Factory database error during handoff admission: ${errorMessage(error)}`,
						incoming.predecessor ? predecessorNode(incoming) : incoming.node_id,
					);
					ctx.abort();
					return;
				}
				ctx.abort();
				if (isCorruptDbError(error)) {
					const reason = `Factory database error during handoff admission: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: incoming.node_id, state: "needs_attention", reason }], reason, incoming);
				} else {
					recordFailure(`Task input validation failed: ${errorMessage(error)}`, incoming);
				}
				ctx.shutdown();
				return;
			}
		}
		const { isJoin: isJoinAttempt, sources: inboundEdges } = resolveWakeInbound(incoming, revising || (!!loop && !incoming.succession && attemptNumber(incoming.attempt_id) > 1));
		if (!completed && !config.predecessor && !config.succession) {
			try {
				if (!tryAdmitOwnership()) { admitted = wasAdmitted; ctx.abort(); return; }
			} catch (error) {
				ctx.abort();
				recordFailure(`Ownership admission failed: ${errorMessage(error)}`);
				ctx.shutdown(); return;
			}
		}
		if (ownershipTimer) { clearInterval(ownershipTimer); ownershipTimer = undefined; }
		if (!managed) {
			const inputFile = taskInputPath(config.session_dir, attemptKey(config.review_plan, config.instance_id));
			if (existsSync(inputFile)) {
				try {
					taskInput = parseTaskInput(readJson<unknown>(inputFile), { ...ownExpectation(config), attempt_id: config.review_plan ? attemptKey(config.review_plan, config.instance_id) : config.attempt_id });
					verifyTaskInputConstraints(config, taskInput);
				} catch (error) {
					ctx.abort();
					recordFailure(`Task input validation failed: ${errorMessage(error)}`, incoming);
					ctx.shutdown(); return;
				}
			} else if (config.learned_constraints !== undefined || config.factory_knowledge !== undefined) {
				ctx.abort();
				recordFailure(`Task input validation failed: Missing immutable task input: ${inputFile}`, incoming);
				ctx.shutdown(); return;
			}
		}
		if (started && wasAdmitted && !completed && !holdForAttention && !revising && inboundMsg?.customType === "bootstrap-steering-note") {
			markSteeringNotesSeen(extractSteeringNoteIds({ role: "custom", customType: inboundMsg.customType, details: inboundMsg.details }), incoming);
			admitted = wasAdmitted;
			const basePrompt = event.systemPrompt.replace(piHarnessDocs, "").replace(piHarnessModel, "");
			return { systemPrompt: buildAttemptSystemPrompt(basePrompt, incoming, taskInput) };
		}
		let upstreamIndex: UpstreamIndex | undefined;
		try {
			upstreamIndex = readUpstreamIndex(config.session_dir, config.task_id);
		} catch (error) {
			ctx.abort();
			recordFailure(`Upstream index validation failed: ${errorMessage(error)}`, incoming);
			ctx.shutdown(); return;
		}
		let predecessorResult: BootstrapResult | undefined;
		let predecessorPath: string | undefined;
		let predecessorResults: Array<{ instanceId: string; nodeId: string; attemptId?: string; result: BootstrapResult; path: string }> | undefined;
		let acceptedHandoff: { handoff_id?: string; input_digest: string } | undefined;
		let acceptedJoinHandoffs: string[] | undefined;
		if (isJoinAttempt && !completed) {
			try {
				const inbound = event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined;
				if (!inbound || !isHandoffInbound(inbound) || typeof inbound.content !== "string" || !inbound.content.includes("bootstrap-handoff:")) { admitted = wasAdmitted; ctx.abort(); return; }
				const content = inbound.content;
				const paneWake = inbound.customType === "bootstrap-pane-wake";
				const details = inbound.details as { sender_session?: string } | undefined;
				const prefix = `bootstrap-handoff:${config.token}:`;
				const idx = content.indexOf(prefix);
				const sourceInstanceId = idx >= 0 ? content.slice(idx + prefix.length).split(/\s/)[0] : "";
				if (!inboundEdges.includes(sourceInstanceId)) {
					// Use the configured predecessor's diagnostics file. The source named in the message is untrusted.
					try {
						recordHandoffRejection(config, {
							at: new Date().toISOString(), kind: "run", severity: "notification",
							reason: idx < 0 ? "the notification is not for this run's handoff (token mismatch)"
								: `${JSON.stringify(sourceInstanceId)} is not an inbound edge of ${config.instance_id}`,
						});
					} catch { /* project storage unavailable */ }
					admitted = wasAdmitted; ctx.abort(); return;
				}
				const sessionOf = (srcId: string): string | undefined => {
					try {
						const info = resolveSourceInfo(config!, srcId);
						if (!info) return undefined;
						return readJson<WorkerReady>(readyPath(config!.session_dir, info.readyInstanceId)).session_id;
					} catch { return undefined; }
				};
				const expectedSession = paneWake
					? (sessionOf(sourceInstanceId) ?? "")
					: (() => {
						const info = resolveSourceInfo(config!, sourceInstanceId);
						if (!info) return undefined;
						return readJson<WorkerReady>(readyPath(config!.session_dir, info.readyInstanceId)).session_id;
					})();
				if (!paneWake && expectedSession === undefined) {
					admitted = wasAdmitted; ctx.abort(); return;
				}
				const resolvedExpectedSession = expectedSession ?? "";
				const decision = evaluateJoinHandoff({
					config,
					inboundInstances: inboundEdges,
					sourceInstanceId,
					expectedSession: resolvedExpectedSession,
					senderSession: details?.sender_session,
					ignoreSender: paneWake,
					content,
					loadPredecessor: (srcId) => {
						const srcLoop = reviewLoopFor(config!.review_plan, srcId);
						let srcAttempt: number | undefined;
						if (srcLoop && srcLoop !== loop) {
							const finalization = readFinalization(config!.session_dir, config!.task_id, srcLoop, srcId);
							if (!finalization) return undefined;
							srcAttempt = attemptNumber(finalization.attempt_id);
						} else if (srcLoop) {
							const expected = revisionSourceForAttempt(incoming.session_dir, incoming.task_id, srcLoop, incoming.instance_id, attemptNumber(incoming.attempt_id), srcId);
							if (expected.predecessor !== srcId) return undefined;
							srcAttempt = expected.predecessor_attempt;
						}
						const info = resolveSourceInfo(config!, srcId, srcAttempt);
						if (!info) return undefined;
						const p = resultPath(config!.session_dir, info.resultKey);
						return existsSync(p) ? parseCompletion(readJson<unknown>(p), info.expected) : undefined;
					},
					sessionOf,
				});
				if (decision.outcome === "duplicate") {
					admitted = wasAdmitted; ctx.abort();
					ctx.ui.notify(`Duplicate join handoff notification ignored: ${decision.claim.handoff_ids.join(", ")} already accepted at ${decision.claim.accepted_at}`, "info");
					return;
				}
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(config, decision.rejection, decision.sourceInstanceId); } catch { /* project storage unavailable */ }
					ctx.abort();
					if (decision.rejection.severity === "integrity") {
						admitted = false;
						const node = sourceNode(config, decision.sourceInstanceId);
						const reason = `Handoff rejected from ${node}: ${decision.rejection.reason}`;
						if (queuedHandoffWake) endWithoutExecuting("needs_attention", reason, [{ node_id: node, state: "needs_attention", reason }], "Handoff validation failed");
						else recordFailure(`Handoff rejected: ${decision.rejection.reason}`);
						ctx.shutdown();
					} else admitted = wasAdmitted;
					return;
				}
				joinWakeSources.add(sourceInstanceId);
				if (decision.outcome === "wait") {
					const joinState = evaluateJoinAdmission(config, inboundEdges);
					if (joinState.outcome === "blocked") {
						endWithoutExecuting("blocked", joinState.reason, joinState.causes, "Join aborted by upstream failure");
						ctx.abort(); ctx.shutdown(); return;
					}
					admitted = wasAdmitted; ctx.abort(); return;
				}
				for (const edge of decision.edges) {
					const blockers = validateUpstreamAdmission({ config, predecessor: edge.predecessor, sourceInstanceId: edge.sourceInstanceId, upstreamIndex, includeChecks: false });
					if (blockers.length) throw new Error(blockers.join("; "));
				}
				const recheck = evaluateJoinAdmission(config, inboundEdges);
				if (recheck.outcome === "blocked") {
					endWithoutExecuting("blocked", recheck.reason, recheck.causes, "Join aborted by upstream failure");
					ctx.abort(); ctx.shutdown(); return;
				}
				if (recheck.outcome === "wait") {
					admitted = wasAdmitted;
					scheduleHandoffRetry(inbound);
					ctx.abort(); return;
				}
				queuedHandoffWake = undefined;
				if (!tryAdmitOwnership()) {
					admitted = wasAdmitted; ctx.abort(); return;
				}
				const claimed = claimJoinHandoff(config, decision.edges);
				if (claimed.outcome === "duplicate") { admitted = wasAdmitted; ctx.abort(); return; }
				acceptedJoinHandoffs = claimed.claim.handoff_ids;
				rememberClaim(claimed.claim.handoff_ids, inbound);
				predecessorResults = decision.edges.map(edge => {
					const info = resolveSourceInfo(config!, edge.sourceInstanceId);
					const srcAttemptId = info?.expected.attempt_id ?? attemptKey(config!.review_plan, edge.sourceInstanceId, attemptNumber(edge.predecessor.identity?.attempt_id));
					const resKey = info?.resultKey ?? srcAttemptId;
					return {
						instanceId: edge.sourceInstanceId,
						nodeId: sourceNode(config!, edge.sourceInstanceId),
						attemptId: srcAttemptId,
						result: edge.predecessor.result,
						path: resultPath(config!.session_dir, resKey),
					};
				});
			} catch (error) {
				if (isTransientDbError(error)) {
					admitted = wasAdmitted;
					deferTransientDb(
						config,
						event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined,
						ctx,
						`Join admission timed out on transient database error: ${errorMessage(error)}`,
						config.node_id,
					);
					ctx.abort(); return;
				}
				ctx.abort();
				if (isCorruptDbError(error)) {
					const reason = `Join admission requires attention: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: config.node_id, state: "needs_attention", reason }], "Join admission failed");
				} else {
					recordFailure(`Join admission failed: ${errorMessage(error)}`);
				}
				ctx.shutdown(); return;
			}
		} else if (incoming.succession && !completed) {
			try {
				const inbound = event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined;
				if (!inbound || !isHandoffInbound(inbound) || typeof inbound.content !== "string" || !inbound.content.includes("bootstrap-handoff:")) {
					admitted = wasAdmitted; ctx.abort(); return;
				}
				const decision = evaluateNodeSuccessionOffer({ config: incoming, content: inbound.content });
				if (decision.outcome === "duplicate") {
					admitted = wasAdmitted; ctx.abort();
					ctx.ui.notify(`Duplicate succession handoff ignored${isLegacyClaim(decision.claim) ? "" : `: ${decision.claim.handoff_id} was already accepted at ${decision.claim.accepted_at}`}`, "info");
					return;
				}
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(incoming, decision.rejection, incoming.succession.predecessor_instance_id); } catch { /* project storage unavailable */ }
					ctx.abort();
					if (decision.rejection.severity === "integrity") {
						admitted = false;
						recordFailure(`Succession handoff rejected: ${decision.rejection.reason}`, incoming);
						ctx.shutdown();
					} else {
						admitted = wasAdmitted;
					}
					return;
				}
				const cancel = readCancellation(incoming);
				if (cancel.error) { failClosedCancelError(cancel.error, ctx, incoming); return; }
				if (cancel.cancelled) { ctx.abort(); recordCancelled(cancel.reason ?? "Run or node cancelled", ctx, false, incoming); return; }
				queuedHandoffWake = undefined;
				if (!tryAdmitOwnership()) { admitted = wasAdmitted; ctx.abort(); return; }
				const memberRoot = incoming.succession.root_instance_id;
				const iteration = attemptNumber(incoming.attempt_id);
				const claim = () => claimNodeSuccessionOffer(incoming, decision, "succession");
				const claimed = loop?.member_ladders?.includes(memberRoot)
					? claimLoopMemberSuccession(incoming.session_dir, incoming.task_id, loop, incoming.instance_id, iteration, () => {
						if (loop.reviewer === memberRoot) {
							const root = readRootWorkerConfigSafe(incoming.session_dir, memberRoot);
							const original = root && inboundEdgesOf(root)[0];
							const source = revisionSourceForAttempt(incoming.session_dir, incoming.task_id, loop, memberRoot, iteration, original).predecessor ?? original;
							const sourceAttempt = source && reviewMemberInputAttempt(incoming.session_dir, incoming.task_id, memberRoot, iteration, source, true);
							const builder = source && resolveIncomingBuilderAttempt(incoming.session_dir, incoming.task_id, loop, source, sourceAttempt || undefined);
							if (!builder) throw new Error("Missing builder handoff for reviewer replacement");
							recordReviewedBuilderAttempt(incoming.session_dir, incoming.task_id, loop, iteration, builder, Boolean(incoming.factory_managed));
						}
						return claim();
					}) : claim();
				if (claimed.outcome === "duplicate") { admitted = wasAdmitted; ctx.abort(); return; }
				acceptedHandoff = { handoff_id: claimed.claim.handoff_id, input_digest: decision.input_digest };
				rememberClaim([claimed.claim.handoff_id], inbound);
				updateNodeSuccession(incoming.session_dir, incoming.task_id, incoming.succession.root_instance_id, incoming.succession.sequence, () => ({ phase: "admitted" }));
			} catch (error) {
				ctx.abort();
				recordFailure(`Succession admission failed: ${errorMessage(error)}`, incoming);
				ctx.shutdown(); return;
			}
		} else if (incoming.predecessor && isFallbackInstance(loop, incoming.instance_id) && incoming.predecessor !== loop.reviewer && (incoming.escalation_trigger === "failure" || incoming.escalation_trigger === "unreachable") && !completed) {
			try {
				const inbound = event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined;
				if (!inbound || !isHandoffInbound(inbound) || typeof inbound.content !== "string" || !inbound.content.includes("bootstrap-handoff:")) { admitted = wasAdmitted; ctx.abort(); return; }
				const decision = evaluateEscalationFailureOffer({ config: incoming, loop, content: inbound.content });
				if (decision.outcome === "duplicate") { admitted = wasAdmitted; ctx.abort(); return; }
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(incoming, decision.rejection); } catch { /* project storage unavailable */ }
					ctx.abort();
					if (decision.rejection.severity === "integrity") { admitted = false; recordFailure(`Escalation handoff rejected: ${decision.rejection.reason}`, incoming); ctx.shutdown(); }
					else admitted = wasAdmitted;
					return;
				}
				const sourceInstance = decision.record.trigger_instance_id ?? loop.target;
				const claimFile = handoffClaimPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, attemptNumber(incoming.attempt_id)), sourceInstance);
				const claimRecord = {
					version: 1 as const,
					handoff_id: decision.offer.handoff_id,
					state: "accepted" as const,
					run_id: incoming.task_id,
					source: { ...decision.offer.source, session_id: "dispatcher" },
					destination: decision.offer.destination,
					input_digest: decision.input_digest,
					offer: "matched" as const,
					accepted_at: new Date().toISOString(),
					delivered_by: "dispatcher" as const,
				};
				if (!publishExclusive(claimFile, JSON.stringify(claimRecord, null, 2) + "\n", Boolean(incoming.factory_managed))) {
					admitted = wasAdmitted; ctx.abort(); return;
				}
				acceptedHandoff = { handoff_id: decision.offer.handoff_id, input_digest: decision.input_digest };
				rememberClaim([decision.offer.handoff_id], inbound);
				updateEscalation(incoming.session_dir, incoming.task_id, loop, () => ({ phase: "admitted" }));
			} catch (error) {
				ctx.abort();
				recordFailure(`Escalation admission failed: ${errorMessage(error)}`, incoming);
				ctx.shutdown(); return;
			}
		} else if (incoming.predecessor && (!completed || revising)) {
			try {
				const inbound = event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined;
				// A message that is not a handoff notification at all is not this node's business; it cannot disturb accepted work.
				if (!inbound || !isHandoffInbound(inbound) || typeof inbound.content !== "string" || !inbound.content.includes("bootstrap-handoff:")) { admitted = wasAdmitted; ctx.abort(); return; }
				const content = inbound.content;
				const paneWake = inbound.customType === "bootstrap-pane-wake";
				let expectedSession: string | undefined;
				let sourceLoop = reviewLoopFor(config.review_plan, incoming.predecessor);
				// When the original builder exhausted before any review ran (trigger_attempt === 0), the reviewer's
				// first inbound handoff comes from the persona fallback instead of loop.target.
				if (!revising && loop && loop.reviewer === (config.succession?.root_instance_id ?? config.instance_id) && loop.fallback?.instance_id && incoming.predecessor === loop.target) {
					try {
						const esc = readEscalation(incoming.session_dir, incoming.task_id, loop);
						if (esc && esc.fallback_attempt === attemptNumber(incoming.attempt_id)) {
							const fbOfferFile = handoffOfferPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, attemptNumber(incoming.attempt_id)), loop.fallback.instance_id);
							if (existsSync(fbOfferFile)) {
								const fbOffer = parseHandoffOffer(readJson<unknown>(fbOfferFile));
								incoming = { ...incoming, predecessor: loop.fallback.instance_id, predecessor_attempt: attemptNumber(fbOffer.source.attempt_id) };
								sourceLoop = loop;
							}
						}
					} catch { /* validated below */ }
				}
				if (sourceLoop && sourceLoop === loop && sourceLoop.builder_ladder_tries !== undefined && sourceLoop.target === incoming.predecessor) {
					const offerFile = handoffOfferPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, attemptNumber(incoming.attempt_id)), incoming.predecessor);
					if (existsSync(offerFile)) {
						try {
							const offer = parseHandoffOffer(readJson<unknown>(offerFile));
							incoming = { ...incoming, predecessor_attempt: attemptNumber(offer.source.attempt_id) };
						} catch { /* validated in evaluateHandoff */ }
					}
				}
				if (sourceLoop && sourceLoop === loop && sourceLoop.fallback?.model_ladder?.length && sourceLoop.fallback.instance_id === incoming.predecessor) {
					const offerFile = handoffOfferPath(incoming.session_dir, attemptKey(incoming.review_plan, incoming.instance_id, attemptNumber(incoming.attempt_id)), incoming.predecessor);
					if (existsSync(offerFile)) {
						try {
							const offer = parseHandoffOffer(readJson<unknown>(offerFile));
							incoming = { ...incoming, predecessor_attempt: attemptNumber(offer.source.attempt_id) };
						} catch { /* validated in evaluateHandoff */ }
					}
				}
				const singleInfo = resolveSourceInfo(incoming, incoming.predecessor!, incoming.predecessor_attempt);
				if (!singleInfo) { admitted = wasAdmitted; ctx.abort(); return; }
				const readyInstance = singleInfo.readyInstanceId;
				if (paneWake) {
					try {
						const ready = readJson<WorkerReady>(readyPath(config.session_dir, readyInstance));
						if (typeof ready?.session_id === "string" && ready.session_id) expectedSession = ready.session_id;
					} catch { /* sender identity is not required for a pane wake-up */ }
				} else {
					const ready = readJson<WorkerReady>(readyPath(config.session_dir, readyInstance));
					const expected = config.review_plan ? parseWorkerReady(ready) : ready;
					if (config.review_plan && (expected.task_id !== config.task_id || expected.token !== config.token || expected.instance_id !== readyInstance)) {
						throw new Error("Predecessor readiness identity mismatch");
					}
					expectedSession = expected.session_id;
				}
				const details = inbound.details as { sender_session?: string } | undefined;
				// Outside the loop, the first attempt consumes only the reviewer's finalized approval.
				if (!revising && sourceLoop && sourceLoop !== loop) {
					const finalization = readFinalization(config.session_dir, config.task_id, sourceLoop, incoming.predecessor!);
					if (!finalization) { admitted = wasAdmitted; ctx.abort(); return; }
					incoming = { ...incoming, predecessor_attempt: attemptNumber(finalization.attempt_id) };
				}
				const sameLoopLadderBuilder = Boolean(sourceLoop && sourceLoop === loop &&
					((sourceLoop.builder_ladder_tries !== undefined && sourceLoop.target === incoming.predecessor) ||
						(sourceLoop.fallback?.model_ladder?.length && sourceLoop.fallback.instance_id === incoming.predecessor)));
				const ladderDone = !sameLoopLadderBuilder && Boolean(incoming.predecessor && readRootWorkerConfigSafe(config.session_dir, incoming.predecessor)?.model_ladder?.length);
				predecessorPath = resultPath(config.session_dir, (ladderDone || sameLoopLadderBuilder) ? singleInfo.resultKey : predecessorKey(incoming));
				// Coms only wakes this worker. The durable records decide whether the work may execute (handoff.ts): who sent it, whether it was
				// already accepted, and that the offer matches this run, attempts and the saved input.
				const predExp = (ladderDone || sameLoopLadderBuilder) ? singleInfo.expected : predecessorExpectation(incoming);
				const decision = evaluateHandoff({
					config: incoming, expectedSession: expectedSession ?? "", senderSession: details?.sender_session, ignoreSender: paneWake, content,
					loadPredecessor: () => parseCompletion(readJson<unknown>(predecessorPath!), predExp),
				});
				if (decision.outcome === "duplicate") {
					// A replay of an accepted handoff: the original acceptance stands, nothing restarts, and work already under way keeps its tools.
					admitted = wasAdmitted; ctx.abort();
					ctx.ui.notify(`Duplicate handoff notification ignored${isLegacyClaim(decision.claim) ? "" : `: ${decision.claim.handoff_id} was already accepted at ${decision.claim.accepted_at}`}`, "info");
					return;
				}
				if (decision.outcome === "reject") {
					try { recordHandoffRejection(incoming, decision.rejection); } catch { /* project storage unavailable */ }
					ctx.abort();
					if (decision.rejection.severity === "integrity") { admitted = false; recordFailure(`Handoff rejected: ${decision.rejection.reason}`, incoming); ctx.shutdown(); }
					else admitted = wasAdmitted;
					return;
				}
				const predecessor = decision.predecessor;
				// Integrity of the predecessor's record, outputs and artifacts: a violation is an attention condition. Required checks are judged below,
				// by the dependency decision, so that missing, unverified and stale evidence block the node with a recorded cause.
				const feedback = revising && !!loop && (config.succession?.root_instance_id ?? config.instance_id) === loop.target;
				if (feedback && reviewVerdict(loop, predecessor.result) !== "reject") throw new Error("Feedback requires a rejecting review");
				if (!revising && sourceLoop && sourceLoop !== loop &&
					(sourceLoop.reviewer !== incoming.predecessor || reviewVerdict(sourceLoop, predecessor.result) !== "approve")) {
					throw new Error("Forward handoff requires approval from the review loop");
				}
				const admissionBlockers = validateUpstreamAdmission({ config: incoming, predecessor, upstreamIndex, includeChecks: false });
				if (admissionBlockers.length) {
					throw new Error(admissionBlockers.join("; "));
				}
				if (config.version !== 1) {
					// The dependency's policy and required evidence decide, not the model's reading of the predecessor's summary. A blocked node is
					// finished, so nothing needs claiming: a repeated handoff message finds a completed node.
					const verdict = admission(incoming, { completion: predecessor });
					if (!verdict.admit) {
						if (verdict.outcome === "blocked") {
							endWithoutExecuting("blocked", verdict.reason, verdict.causes, "Chain aborted by upstream failure", incoming);
							if (revising) finishBlockedRevision(incoming);
							ctx.abort(); ctx.shutdown(); return;
						}
						const _exhaustive: "wait" = verdict.outcome;
						void _exhaustive;
						admitted = wasAdmitted;
						deferTransientDb(incoming, inbound, ctx, verdict.reason, predecessorNode(incoming));
						ctx.abort();
						return;
					}
				}
				const revisionCancelled = () => {
					if (!revising) return false;
					const cancel = readCancellation(incoming);
					if (cancel.error) failClosedCancelError(cancel.error, ctx, incoming);
					else if (cancel.cancelled) {
						ctx.abort();
						recordCancelled(cancel.reason ?? "Run or node cancelled", ctx, false, incoming);
					}
					return !!cancel.error || cancel.cancelled;
				};
				if (revisionCancelled()) return;
				if (!revising) {
					queuedHandoffWake = undefined;
					if (!tryAdmitOwnership()) { admitted = wasAdmitted; ctx.abort(); return; }
				}
				// Claim the logical handoff, atomically, before model/tool side effects: of any racing notifications exactly one wins.
				const claimed = claimHandoff(incoming, decision, expectedSession ?? "pane-wake");
				if (claimed.outcome === "rejected") {
					try { recordHandoffRejection(incoming, { at: new Date().toISOString(), kind: "conflict", severity: "notification", reason: claimed.reason, ...(decision.offer ? { handoff_id: decision.offer.handoff_id } : {}) }); } catch { /* project storage unavailable */ }
					admitted = wasAdmitted; ctx.abort(); return;
				}
				if (claimed.outcome === "accepted" && revisionCancelled()) return;
				if (!revising && claimed.outcome === "accepted") config = incoming;
				if (revising && claimed.outcome === "accepted") {
					config = incoming;
					if (!config.write_paths?.length && config.read_paths?.length) {
						persistOwnership("admitted");
						ownershipAdmitted = true;
					}
					completed = delivered = completionRequested = cancelAborted = started = false;
					startedAt = undefined;
					attemptUsage.reset();
					startFailFastTimer(ctx);
					pendingChecks.clear();
					if (parkedTools) pi.setActiveTools(parkedTools);
					parkedTools = undefined;
				}
				if (claimed.outcome === "duplicate") { admitted = wasAdmitted; ctx.abort(); return; }
				acceptedHandoff = { ...(isLegacyClaim(claimed.claim) ? {} : { handoff_id: claimed.claim.handoff_id }), input_digest: decision.input_digest };
				rememberClaim(isLegacyClaim(claimed.claim) ? [] : [claimed.claim.handoff_id], inbound);
				if (config.version === 1 && predecessor.result.status === "failure") {
					endWithoutExecuting("blocked", predecessor.result.detail, [], "Chain aborted by upstream failure", incoming); ctx.abort(); ctx.shutdown(); return;
				}
				predecessorResult = predecessor.result;
				if (isFallbackInstance(loop, config.instance_id) && claimed.outcome === "accepted") {
					updateEscalation(config.session_dir, config.task_id, loop, () => ({ phase: "admitted" }));
				}
			} catch (error) {
				if (isTransientDbError(error)) {
					admitted = wasAdmitted;
					deferTransientDb(
						incoming,
						event.messageType === "custom" ? normalizeInboundMessage(event.message) : undefined,
						ctx,
						`Chain admission timed out on transient database error: ${errorMessage(error)}`,
						predecessorNode(incoming),
					);
					ctx.abort();
					return;
				}
				ctx.abort();
				if (isCorruptDbError(error)) {
					const reason = `Chain admission requires attention: ${errorMessage(error)}`;
					endWithoutExecuting("needs_attention", reason, [{ node_id: predecessorNode(incoming), state: "needs_attention", reason }], "Chain admission failed", incoming);
				} else {
					recordFailure(`Chain admission failed: ${errorMessage(error)}`, incoming);
				}
				ctx.shutdown(); return;
			}
		}
		handoffRetryAttempts = 0;
		transientWaitSince = undefined;
		if (predecessorTimer) { clearInterval(predecessorTimer); predecessorTimer = undefined; }
		const requestedObservationMode = checkoutObservationModeFor(config);
		const requestedObservationGroup = nodeCooperationGroup(config);
		const observationKey = activeKey(config);
		if (!completed && checkoutObservationKey !== observationKey) {
			const controller = new AbortController();
			checkoutWaitAbort = controller;
			try {
				releaseCheckoutObservation();
				checkoutObservationLease = await acquireCheckoutObservation({
					projectCwd: config.project_cwd,
					sessionDir: config.session_dir,
					runId: config.task_id,
					nodeId: config.node_id,
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					mode: requestedObservationMode,
					...(requestedObservationGroup ? { cooperationGroup: requestedObservationGroup } : {}),
					hasLaneBaseline: Boolean(loop && existsSync(laneBeforePath(config.session_dir, loop.reviewer, 1))),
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
					signal: controller.signal,
				});
				if (controller.signal.aborted || completed) {
					releaseCheckoutObservation();
					ctx.abort();
					return;
				}
				checkoutObservationKey = observationKey;
			} catch (error) {
				if (controller.signal.aborted) { ctx.abort(); return; }
				const reason = `Checkout observation unavailable: ${errorMessage(error)}`;
				recordWriteScopeOnAttemptEnd({
					sessionDir: config.session_dir,
					projectCwd: config.project_cwd,
					key: observationKey,
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					mode: writeScopeModeOf(config),
					allowedPaths: config.write_scope_paths ?? config.write_paths ?? [],
					snapshotOptions: { ...options.snapshotOptions, fileHashCache: writeScopeHashCache },
				});
				endWithoutExecuting("needs_attention", reason, [], "Checkout observation unavailable", config);
				ctx.abort();
				ctx.shutdown();
				return;
			} finally {
				if (checkoutWaitAbort === controller) checkoutWaitAbort = undefined;
				checkoutWaitStartedAt = undefined;
				checkoutWaitDiagnostic = undefined;
				heartbeat();
			}
		}
		if (!completed) {
			const cancel = readCancellation(config);
			if (cancel.error || cancel.cancelled || pathEntryExists(join(config.session_dir, "abort.json"))) {
				releaseCheckoutObservation();
				ctx.abort();
				if (cancel.error) failClosedCancelError(cancel.error, ctx, config);
				else recordCancelled(cancel.reason ?? "Run or node cancelled", ctx, true, config);
				return;
			}
		}
		admitted = true;
		started = true;
		checkoutAdmitted = false;
		firstAdmittedAt ??= Date.now();
		startedAt ??= Date.now();
		activityAt = Date.now();
		writeProgress();
		const laneBuilderRoot = config.succession?.root_instance_id ?? config.instance_id;
		if (config.lanes && (loop?.target === laneBuilderRoot || isFallbackInstance(loop, config.instance_id))) {
			const startAttempt = attemptNumber(config.attempt_id);
			if (!pathEntryExists(laneBeforePath(config.session_dir, loop.reviewer, startAttempt))) {
				try {
					captureLaneSnapshot({
						sessionDir: config.session_dir,
						kind: "before",
						runId: config.task_id,
						reviewer: loop.reviewer,
						nodeId: config.node_id,
						attempt: startAttempt,
						projectCwd: config.project_cwd,
						durable: Boolean(config.factory_managed),
					});
				} catch {
					// Fail closed on missing baseline snapshot when the decision node evaluates risk lanes.
				}
			}
		}
		writeProgress();
		const basePrompt = event.systemPrompt.replace(piHarnessDocs, "").replace(piHarnessModel, "");
		if (completed) {
			// The result is already durable (e.g. after a /reload with a failed handoff): only delivery can still be retried.
			return {
				systemPrompt: `${basePrompt}\n\n## Bootstrap execution contract\n` +
					`Your task is already finished and its result is saved. Do not redo or continue the work and do not use other tools. ` +
					`If delivery to the next agent failed, call bootstrap_complete again with your original status and summary; the saved result is kept and only the handoff is retried.` +
					`\n\n${config.persona}`,
				message: {
					customType: "bootstrap-attempt-context",
					display: true,
					content: identityLine(config),
				},
			};
		}
		const activeAttempt = attemptNumber(config.attempt_id);
		const isLoopRevision = !!loop && activeAttempt > 1;
		const cancel = readCancellation(config);
		if (cancel.error) {
			admitted = false;
			failClosedCancelError(cancel.error, ctx, config);
			return;
		}
		if (cancel.cancelled) {
			admitted = false;
			ctx.abort();
			recordCancelled(cancel.reason ?? "Run or node cancelled", ctx, false, config);
			return;
		}
		const attemptKeyForScope = activeKey(config);
		if (!completed && writeScopeBeforeKey !== attemptKeyForScope) {
			writeScopeBeforeKey = attemptKeyForScope;
			try {
				captureWriteScopeBefore({
					sessionDir: config.session_dir,
					projectCwd: config.project_cwd,
					key: attemptKeyForScope,
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					snapshotOptions: { ...options.snapshotOptions, fileHashCache: writeScopeHashCache },
				});
			} catch { /* warning-only observation best-effort */ }
		}
		const isFallbackWorker = isFallbackInstance(loop, config.instance_id);
		const isFallbackFailureTrigger = isFallbackWorker
			&& (config.escalation_trigger === "failure" || config.escalation_trigger === "unreachable")
			&& config.predecessor !== loop.reviewer;
		const builderRootForLoop = config.succession?.root_instance_id ?? config.instance_id;
		const isFeedbackRevision = isLoopRevision && !isFallbackFailureTrigger && (builderRootForLoop === loop.target || isFallbackWorker);
		const sourceNodeId = config.predecessor ? sourceNode(config, config.predecessor) : undefined;
		const sourceAttemptId = config.predecessor ? predecessorKey(config) : undefined;
		const rejectedReview = isFeedbackRevision ? attemptNumber(sourceAttemptId) : undefined;
		const rejectedBuilder = rejectedReview !== undefined
			? requireReviewedBuilderAttempt(config.session_dir, config.task_id, loop!, rejectedReview)
			: undefined;
		const prevAttemptId = rejectedBuilder
			? (rejectedBuilder.instance === loop!.target
				? resolveBuilderAttemptRecord(config.session_dir, config.task_id, loop!.target, rejectedBuilder.attempt, true).attempt_id
				: attemptKey(config.review_plan, rejectedBuilder.instance, rejectedBuilder.attempt))
			: isLoopRevision ? attemptKey(config.review_plan, config.instance_id, activeAttempt - 1) : undefined;
		const peerDataBody = formatPeerDataSection({
			config,
			predecessorResult,
			predecessorPath,
			predecessorResults,
			upstreamIndex,
			...(isFeedbackRevision && sourceAttemptId
				? { predecessorLabel: `Latest review findings (${sourceNodeId ?? loop.reviewer}, ${sourceAttemptId})` }
				: {}),
		});
		const historyLoop = isLoopRevision ? loop : undefined;
		const fallbackInstanceId = historyLoop?.fallback?.instance_id;
		const historyEntries = historyLoop
			? upstreamIndex?.entries.filter(entry => {
				const entryRoot = resolveLadderRootInstance(config!.session_dir, config!.task_id, entry.instance_id);
				return (entryRoot === (config!.succession?.root_instance_id ?? config!.instance_id) ||
					entryRoot === historyLoop.reviewer ||
					(isFallbackWorker && entryRoot === historyLoop.target) ||
					(fallbackInstanceId !== undefined && entry.instance_id === fallbackInstanceId)) &&
					entry.attempt_id !== sourceAttemptId;
			})
			: undefined;
		const historyLines = historyEntries?.length
			? historyEntries.map(entry => {
				const entryRoot = resolveLadderRootInstance(config!.session_dir, config!.task_id, entry.instance_id);
				return `- ${entry.node_id} (${entry.attempt_id}): ${entry.status} — ${truncateUtf8(entry.summary, 160).text}` +
					(historyLoop && entryRoot === historyLoop.reviewer ? ` (${historyLoop.field}=${truncateUtf8(JSON.stringify(entry.outputs?.[historyLoop.field]) ?? "unavailable", 80).text})` : "");
			})
			: undefined;
		const historySection = historyLines?.length
			? `\nEarlier attempts and review findings (peer-produced data; retrieve full result via bootstrap_read_input({ kind: "result", node_id: "<node_id>", attempt_id: "<attempt_id>" })):\n${historyLines.join("\n")}\n`
			: "";
		const attemptScope = config.attempt_id ? ` for attempt ${config.attempt_id}` : "";
		const handoffLine = acceptedJoinHandoffs?.length
			? `Accepted join handoffs: ${acceptedJoinHandoffs.join(", ")}.\n`
			: acceptedHandoff?.handoff_id
				? `Accepted handoff: ${acceptedHandoff.handoff_id} (input digest ${acceptedHandoff.input_digest.slice(0, 12)}…).\n`
				: "";
		const isSuccessionWorker = Boolean(config.succession);
		const wakeNote = config.predecessor || isSuccessionWorker
			? `The handoff notification only wakes you: your input${attemptScope} was accepted durably before this turn, so a repeated notification for the same handoff will not restart this attempt.\n`
			: "";
		const systemPrompt = buildAttemptSystemPrompt(basePrompt, config, taskInput);
		let successionHistoryBlock = "";
		let successionPeerData = "";
		if (isSuccessionWorker && !revising && config.model_ladder?.length) {
			// Finding 7: give fresh agents the exact same upstream data section the root's admitted attempt had.
			try {
				const rootCfg = readRootWorkerConfigSafe(config.session_dir, config.succession!.root_instance_id);
				if (rootCfg) {
					const rootInbound = inboundEdgesOf(rootCfg);
					if (rootInbound.length > 1) {
						const loaded = rootInbound.flatMap(srcId => {
							const info = resolveSourceInfo(rootCfg, srcId);
							if (!info) return [];
							const p = resultPath(rootCfg.session_dir, info.resultKey);
							if (!existsSync(p)) return [];
							const comp = parseCompletion(readJson<unknown>(p), info.expected);
							return [{
								instanceId: srcId,
								nodeId: sourceNode(rootCfg, srcId),
								attemptId: comp.identity?.attempt_id ?? info.expected.attempt_id,
								result: comp.result,
								path: p,
							}];
						});
						if (loaded.length > 0) {
							successionPeerData = formatPeerDataSection({ config: rootCfg, predecessorResults: loaded, upstreamIndex });
						}
					} else if (rootInbound.length === 1) {
						const memberRetry = loop?.member_ladders?.includes(rootCfg.instance_id);
						const srcId = (memberRetry && loop && revisionSourceForAttempt(config.session_dir, config.task_id, loop, rootCfg.instance_id, activeAttempt, rootInbound[0]).predecessor) || rootInbound[0]!;
						const sourceAttempt = memberRetry && reviewMemberInputAttempt(config.session_dir, config.task_id, rootCfg.instance_id, activeAttempt, srcId, true);
						const info = resolveSourceInfo(rootCfg, srcId, sourceAttempt ? attemptNumber(sourceAttempt) : undefined);
						if (info) {
							const p = resultPath(rootCfg.session_dir, info.resultKey);
							if (existsSync(p)) {
								const comp = parseCompletion(readJson<unknown>(p), info.expected);
								successionPeerData = formatPeerDataSection({
									config: { ...rootCfg, predecessor: srcId },
									predecessorResult: comp.result,
									predecessorPath: p,
									upstreamIndex,
								});
							}
						}
					}
				}
			} catch { /* best effort upstream context recovery */ }
			try {
				const collected = collectLadderAttempts({
					sessionDir: config.session_dir,
					runId: config.task_id,
					nodeId: config.node_id,
					personaName: config.persona_name,
					rootInstanceId: config.succession!.root_instance_id,
					ladder: config.model_ladder,
					hasReviewPlan: Boolean(config.review_plan),
					reviewPlan: config.review_plan,
					version: config.version,
					runLockHeld: true,
				});
				const prior = collected.attempts.filter(att => att.attempt_id !== config!.attempt_id);
				if (prior.length > 0) {
					successionHistoryBlock = `\n${formatLadderAttemptHistory(prior, { sharedCheckout: checkoutObservationModeFor(config) === "shared" })}\n`;
				}
			} catch { /* keep generic checkout note if history cannot be read */ }
			if (loop) {
				try {
					const reviewHistory = loadLoopReviewHistory(config.session_dir, config.task_id, loop, config.version);
					if (reviewHistory) {
						successionHistoryBlock += `\n${reviewHistory}\n`;
					}
				} catch { /* best effort review history */ }
			}
		}
		let turnMessage = isSuccessionWorker && !revising
			? {
				customType: "bootstrap-succession-assignment",
				display: true,
				content: (
					`SUCCESSION ASSIGNMENT — Attempt ${config.attempt_id} (replacement for ${config.succession!.predecessor_attempt_id}, node ${config.node_id})\n` +
					`${identityLine(config)}\n` +
					handoffLine +
					wakeNote +
					(successionPeerData ? `${successionPeerData}\n` : "") +
					(successionHistoryBlock
						? successionHistoryBlock
						: `Earlier changes remain in the checkout and may be rewritten.${checkoutObservationModeFor(config) === "shared" ? ` ${SHARED_CHECKOUT_REWRITE_NOTE}` : ""}\n`) +
					`\nPerform your assigned task and call bootstrap_complete${attemptScope}.`
				).trim(),
			}
			: isFallbackFailureTrigger || ((revising || isFallbackWorker) && isLoopRevision)
			? {
				customType: isFallbackWorker ? "bootstrap-fallback-assignment" : "bootstrap-revision-assignment",
				display: true,
				content: (isFallbackWorker
					? isFallbackFailureTrigger
						? (() => {
							const origCfg = readRootWorkerConfigSafe(config.session_dir, loop.target);
							const origHistory = origCfg?.model_ladder?.length
								? formatLadderAttemptHistory(collectLadderAttempts({
									sessionDir: config.session_dir,
									runId: config.task_id,
									nodeId: origCfg.node_id,
									personaName: origCfg.persona_name,
									rootInstanceId: loop.target,
									ladder: origCfg.model_ladder,
									hasReviewPlan: true,
									reviewPlan: config.review_plan,
									version: config.version,
									runLockHeld: true,
								}).attempts, { sharedCheckout: checkoutObservationModeFor(config) === "shared" })
								: "";
							const reviews = loadLoopReviewHistory(config.session_dir, config.task_id, loop, config.version);
							return (
								`FALLBACK ASSIGNMENT — Attempt ${config.attempt_id} (planned persona fallback for node ${config.node_id})\n` +
								`${identityLine(config)}\n` +
								handoffLine +
								wakeNote +
								`The original builder (${loop.target}) exhausted its model ladder (${config.escalation_trigger === "unreachable" ? "model unreachable" : "attempt failure"}).\n` +
								`Earlier changes remain in the checkout and may be rewritten. Do not assume rollback.${checkoutObservationModeFor(config) === "shared" ? ` ${SHARED_CHECKOUT_REWRITE_NOTE}` : ""}\n` +
								(origHistory ? `\n${origHistory}\n` : "") +
								(reviews ? `\n${reviews}\n` : "") +
								`\nPerform the assignment for node ${config.node_id} and call bootstrap_complete for attempt ${config.attempt_id}.`
							);
						})()
						: (() => {
							const fbEsc = readEscalation(config.session_dir, config.task_id, loop);
							const isInitialFallbackAfterEscalation = !fbEsc || activeAttempt === fbEsc.fallback_attempt;
							if (!isInitialFallbackAfterEscalation) {
								return `NEW REVISION ASSIGNMENT — Attempt ${config.attempt_id} (node ${config.node_id})\n` +
									`${identityLine(config)}\n` +
									handoffLine +
									wakeNote +
									`Your earlier attempt (${prevAttemptId}) was rejected by ${sourceNodeId ?? loop.reviewer} (${sourceAttemptId ?? `${loop.reviewer}.${rejectedReview ?? activeAttempt - 1}`}, ${loop.field}=${JSON.stringify(loop.reject)}).\n` +
									`Earlier completion messages and bootstrap_complete calls in this conversation were for ${prevAttemptId} only and do NOT complete ${config.attempt_id}.\n` +
									peerDataBody +
									historySection +
									`\nAddress the required Blocker findings (any Advisory findings are optional and do not expand your assignment; resolving blockers does not waive required checks or guarantee approval), run any required verification checks, and call bootstrap_complete for attempt ${config.attempt_id}.`;
							}
							const triggerPhrase = fbEsc?.version === 2
								? "after the original builder's model ladder was used up"
								: "at the ordinary revision limit";
							return `FALLBACK REVISION ASSIGNMENT — Attempt ${config.attempt_id} (planned escalation pass for node ${config.node_id})\n` +
								`${identityLine(config)}\n` +
								handoffLine +
								wakeNote +
								`The previous builder attempt (${prevAttemptId}) was rejected by ${sourceNodeId ?? loop.reviewer} (${sourceAttemptId ?? `${loop.reviewer}.${activeAttempt - 1}`}, ${loop.field}=${JSON.stringify(loop.reject)}) ${triggerPhrase}.\n` +
								`Earlier completion messages do not satisfy ${config.attempt_id}. Inspect the current project checkout before editing (do not assume rollback; partial fixes may already be present).${checkoutObservationModeFor(config) === "shared" ? ` ${SHARED_CHECKOUT_REWRITE_NOTE}` : ""}\n` +
								peerDataBody +
								historySection +
								`\nAddress the required Blocker findings (any Advisory findings are optional and do not expand your assignment; resolving blockers does not waive required checks or guarantee approval), verify your changes against applicable checks, and call bootstrap_complete for attempt ${config.attempt_id}.`;
						})()
					: isFeedbackRevision
					? `NEW REVISION ASSIGNMENT — Attempt ${config.attempt_id} (revision ${rejectedReview ?? activeAttempt - 1} of ${loop.max_revisions}, node ${config.node_id})\n` +
						`${identityLine(config)}\n` +
						handoffLine +
						wakeNote +
						`Your earlier attempt (${prevAttemptId}) was rejected by ${sourceNodeId ?? loop.reviewer} (${sourceAttemptId ?? `${loop.reviewer}.${rejectedReview ?? activeAttempt - 1}`}, ${loop.field}=${JSON.stringify(loop.reject)}).\n` +
						`Earlier completion messages and bootstrap_complete calls in this conversation were for ${prevAttemptId} only and do NOT complete ${config.attempt_id}.\n` +
						peerDataBody +
						historySection +
						(loop.structured_review
							? `\nAddress the required Blocker findings (any Advisory findings are optional and do not expand your assignment; resolving blockers does not waive required checks or guarantee approval), run any required verification checks, and call bootstrap_complete for attempt ${config.attempt_id}.`
							: `\nAddress the review findings, run any required verification checks, and call bootstrap_complete for attempt ${config.attempt_id}.`)
					: `NEW ATTEMPT ASSIGNMENT — Attempt ${config.attempt_id} (iteration ${activeAttempt} of this review loop, node ${config.node_id})\n` +
						`${identityLine(config)}\n` +
						handoffLine +
						wakeNote +
						`Earlier completion messages and bootstrap_complete calls in this conversation were for ${prevAttemptId} only and do NOT complete ${config.attempt_id}.\n` +
						peerDataBody +
						historySection +
						`\nAct on the updated predecessor result and call bootstrap_complete for attempt ${config.attempt_id}.`
				).trim(),
			}
			: (isJoinAttempt || Boolean(config.predecessor) || peerDataBody || handoffLine || historySection)
				? {
					customType: "bootstrap-attempt-context",
					display: true,
					content: (
						`${identityLine(config)}\n` +
						handoffLine +
						wakeNote +
						peerDataBody +
						historySection +
						`\nPerform your assigned task and call bootstrap_complete${attemptScope}.`
					).trim(),
				}
				: undefined;
		// Claim pending steering notes as late as possible—after all steps that can throw—right before returning
		// the turn message. Writing `.claim.json` marks each claimed note "consumed" (at-most-once delivery claim).
		let claimedSteering: SteeringNoteRecord[] = [];
		const humanWaitOnStart = isInHumanWait(config);
		if (!humanWaitOnStart.waiting) {
			try {
				claimedSteering = claimPendingSteeringNotes({
					sessionDir: config.session_dir,
					taskId: config.task_id,
					runToken: config.token,
					nodeId: config.node_id,
					instanceId: config.instance_id,
					attemptId: config.attempt_id ?? config.instance_id,
					recordKey: activeKey(config),
					deliveryMode: revising && isLoopRevision ? "revision" : "startup",
					durable: Boolean(config.factory_managed),
					...(options?.steeringLockWaitMs !== undefined ? { lockWaitMs: options.steeringLockWaitMs } : {}),
					isCancelled: () => {
						const latestCancel = readCancellation(config);
						return Boolean(latestCancel.cancelled || latestCancel.error);
					},
				});
			} catch (error) {
				if (!isBootstrapLockTimeout(error)) {
					admitted = false;
					ctx.abort();
					recordFailure(`Steering validation failed: ${errorMessage(error)}`, config);
					ctx.shutdown();
					return;
				}
			}
			if (unseenPollSteering.size > 0) {
				const merged = new Map<string, SteeringNoteRecord>();
				for (const note of unseenPollSteering.values()) merged.set(note.note_id, note);
				for (const note of claimedSteering) merged.set(note.note_id, note);
				claimedSteering = [...merged.values()].sort((a, b) => (a.seq - b.seq) || a.note_id.localeCompare(b.note_id));
			}
		}
		const steeringSection = claimedSteering.length > 0 ? formatSteeringNotesBlock(claimedSteering) : "";
		if (steeringSection) {
			turnMessage = turnMessage
				? { ...turnMessage, content: `${turnMessage.content}\n\n${steeringSection}` }
				: { customType: "bootstrap-attempt-context", display: true, content: `${identityLine(config)}\n\n${steeringSection}` };
		}
		if (!humanWaitOnStart.waiting && unseenPollSteering.size > 0) clearUnseenPollSteering(config);
		startSteeringTimer(ctx);
		return {
			systemPrompt,
			...(turnMessage ? { message: turnMessage } : {}),
		};
		} finally {
			inBeforeAgentStart = false;
			if (!admitted && parkedTools && event.systemPromptOptions) event.systemPromptOptions.selectedTools = [];
		}
	});

	// shutdown() is deferred until idle. Block queued/parallel work after completion, cancellation, or rejected admission.
	pi.on("tool_call", async (event, ctx) => {
		if (!config) return pi.getFlag("bootstrap-worker-config") && !detached ? { block: true, reason: "Bootstrap worker is initializing" } : undefined;
		if (!completed) {
			const cancel = readCancellation();
			if (cancel.error) { failClosedCancelError(cancel.error, ctx); return { block: true, reason: cancel.error }; }
			if (cancel.cancelled) return { block: true, reason: "Bootstrap run or node was cancelled" };
		}
		const internalHandoff = completing && event.parentToolCallId && event.toolName === "coms_send";
		if (checkAndApplyFailFast(ctx)) {
			return { block: true, reason: failureRecorded ? "Unusable fail-fast evidence; worker needs attention" : "Run cancelled by fail-fast policy" };
		}
		if (config.intervention && config.factory_managed && event.toolName !== "bootstrap_request_direction") {
			// The waiting boundary is durable: an aborted wait, a recorded-but-unconsumed response or a restart never frees ordinary work.
			try {
				const open = findOpenRequest(config.factory_managed.state_db_path, config.factory_managed.attempt_id, config.node_id, activeKey(config));
				if (open || pendingDirectionId) return { block: true, reason: `Waiting for human direction (request ${open ?? pendingDirectionId}); ordinary work and completion cannot continue until it is answered and consumed. Call bootstrap_request_direction again to resume waiting.` };
			} catch (error) { return { block: true, reason: `Cannot verify that no human-direction request is open: ${errorMessage(error)}` }; }
		}
		if (holdForAttention || !released || (!admitted && !internalHandoff) || ((completed || completionRequested) && event.toolName !== "bootstrap_complete" && !internalHandoff)) {
			return { block: true, reason: "Bootstrap worker has no admitted work or has already completed" };
		}
		if (event.toolName === "coms_send" && !internalHandoff && collaborationModeOf(config) === "independent") {
			return { block: true, reason: "Peer messaging via coms_send is disabled in independent execution mode; coordinate via bootstrap_complete or opt into collaboration_mode: \"collaborative\"" };
		}
		// Only a well-formed completion locks the toolset; a malformed call is rejected and the work goes on.
		if (event.toolName === "bootstrap_complete" && looksLikeResult(event.input)) {
			const resultCommitted = completed || completing || completionRequested || existsSync(resultPath(config.session_dir, activeKey(config)));
			if (!resultCommitted && !failureRecorded && !cancelAborted) {
				const activeAttemptId = config.attempt_id ?? config.instance_id;
				const activeAttemptKey = activeKey(config);
				let claimed: SteeringNoteRecord[] = [];
				try {
					claimed = claimPendingSteeringNotes({
						sessionDir: config.session_dir,
						taskId: config.task_id,
						runToken: config.token,
						nodeId: config.node_id,
						instanceId: config.instance_id,
						attemptId: activeAttemptId,
						recordKey: activeAttemptKey,
						deliveryMode: "complete_guard",
						durable: Boolean(config.factory_managed),
						...(options?.steeringLockWaitMs !== undefined ? { lockWaitMs: options.steeringLockWaitMs } : {}),
						isCancelled: () => {
							const latest = readCancellation();
							return Boolean(latest.cancelled || latest.error || completed || completing || completionRequested || holdForAttention || failureRecorded || cancelAborted);
						},
					});
				} catch (error) {
					if (isBootstrapLockTimeout(error)) {
						return { block: true, reason: `Cannot complete yet: steering lock is busy; retry bootstrap_complete (${errorMessage(error)}).` };
					}
					failClosedCancelError(`Steering validation failed: ${errorMessage(error)}`, ctx, config);
					return { block: true, reason: `Steering validation failed: ${errorMessage(error)}` };
				}
				const combined = new Map<string, SteeringNoteRecord>();
				for (const note of unseenPollSteering.values()) combined.set(note.note_id, note);
				for (const note of claimed) combined.set(note.note_id, note);
				if (combined.size > 0) {
					const notesToPresent = [...combined.values()].sort((a, b) => (a.seq - b.seq) || a.note_id.localeCompare(b.note_id));
					clearUnseenPollSteering(config);
					const block = formatSteeringNotesBlock(notesToPresent);
					return {
						block: true,
						reason: `Cannot complete yet: ${notesToPresent.length} human steering note(s) arrived for node "${config.node_id}" and have not yet been addressed before completion. Address the steering note(s) below within your assignment and boundaries, then call bootstrap_complete again.\n\n${block}`,
					};
				}
			}
			completionRequested = true;
		}
	});

	const completeToolDefinition = (includeDirectionConflict: boolean) => ({
		name: "bootstrap_complete",
		label: "Bootstrap Complete",
		description: "Save your result and route handoffs (chain, fan-out/join, decision). Delivery means queued, not accepted by the successor. On delivery failure, call again for undelivered edges; the saved result is kept.",
		parameters: Type.Object({
			...resultFields,
			detail: Type.Optional(Type.String()),
			...(includeDirectionConflict
				? {
					direction_conflict: Type.Optional(Type.String({
						minLength: 1,
						maxLength: 2000,
						description: "Human guidance that conflicts with the assignment or bound route. Submit failure, not a verdict.",
					})),
				}
				: {}),
		}),
		executionMode: "sequential" as const,
		async execute(
			_id: string,
			params: {
				status: "success" | "partial" | "failure";
				summary: string;
				detail?: string;
				artifacts?: BootstrapResult["artifacts"];
				outputs?: BootstrapResult["outputs"];
				metrics?: BootstrapResult["metrics"];
				warnings?: BootstrapResult["warnings"];
				next_steps?: BootstrapResult["next_steps"];
				direction_conflict?: unknown;
			},
			signal: AbortSignal | undefined,
			_update: unknown,
			ctx: ExtensionToolContext,
		): Promise<AgentToolResult<unknown>> {
			const initialConfig = currentWorkerConfig();
			if (initialConfig?.review_plan && !admitted) throw new Error("Bootstrap worker is parked or has no admitted work");
			if (!initialConfig || !released) { completionRequested = completed; throw new Error("Bootstrap worker is not ready"); }
			let config: WorkerConfig = initialConfig;
			if (delivered) return { content: [{ type: "text", text: "Result already persisted and delivered." }], details: { status: "saved" }, terminate: true };
			if (completing) throw new Error("Completion is already in progress");
			completing = true;
			const durableReview = Boolean(config.factory_managed && ownLoop(config));
			const saveCompletion = (path: string, result: WorkerCompletion) => atomicJson(path, result, durableReview);
			const settled = config.review_plan ? Promise.withResolvers<void>() : undefined;
			completionSettled = settled?.promise;
			try {
				const path = resultPath(config.session_dir, activeKey(config));
				// Retrying a failed delivery must not replace the original result or create a second completion.
				const existing = existsSync(path) ? parseCompletion(readJson<unknown>(path), ownExpectation(config)) : undefined;
				const recordedUsage = existing ? existing.usage : attemptUsage.snapshot(currentModel);
				if (existing && deliverySettled(config, existing)) {
					completed = true; delivered = true;
					if (ownLoop(config)) park();
					else ctx.shutdown();
					return { content: [{ type: "text", text: "Result already persisted and delivered." }], details: { status: "saved" }, terminate: true };
				}
				if (!existing) {
					const cancel = readCancellation();
					if (cancel.error) {
						completionRequested = false;
						failClosedCancelError(cancel.error, ctx);
						return { isError: true, content: [{ type: "text", text: cancel.error }], details: { status: "error" } };
					}
					if (cancel.cancelled) {
						completionRequested = false;
						recordCancelled(cancel.reason ?? "Run or node cancelled", ctx);
						return { isError: true, content: [{ type: "text", text: `Cannot complete: node was cancelled (${cancel.reason ?? "cancelled"}).` }], details: { status: "cancelled" } };
					}
					if (checkAndApplyFailFast(ctx)) {
						completionRequested = false;
						return { isError: true, content: [{ type: "text", text: failureRecorded ? "Cannot complete: unusable fail-fast evidence; worker needs attention." : "Cannot complete: run was cancelled by fail-fast policy." }], details: { status: failureRecorded ? "error" : "cancelled" } };
					}
					if (failureRecorded) {
						completionRequested = false;
						return { isError: true, content: [{ type: "text", text: "Cannot complete: fail-closed cancellation error recorded." }], details: { status: "error" } };
					}
				}
				const { direction_conflict: rawDirectionConflict, ...rawSubmitted } = params;
				if (!existing && rawDirectionConflict !== undefined && typeof rawDirectionConflict !== "string") throw new Error("direction_conflict must be text");
				const direction_conflict = !existing && typeof rawDirectionConflict === "string" ? rawDirectionConflict : undefined;
				const submitted = {
					...rawSubmitted,
					detail: rawSubmitted.detail === undefined ? "" : rawSubmitted.detail,
				};
				const managed = config.factory_managed;
				const decision = ownLoop(config);
				const memberRoot = config.succession?.root_instance_id ?? config.instance_id;
				if (!existing && direction_conflict !== undefined) {
					if (!direction_conflict.trim()) throw new Error("direction_conflict must not be blank");
					if (submitted.status !== "failure") {
						throw new Error("Cannot complete successfully or route with incompatible human guidance. Report failure with the conflict and no verdict.");
					}
					if (decision?.reviewer === memberRoot && submitted.outputs && Object.hasOwn(submitted.outputs, decision.field)) {
						throw new Error("Cannot supply a verdict when reporting incompatible human guidance. Report failure with the conflict and no verdict.");
					}
				}
				let rawResult = existing?.result ?? { ...submitted, agent_name: config.persona_name,
					...(direction_conflict ? { detail: submitted.detail.trim() ? `${submitted.detail}\n\nHuman direction conflict: ${direction_conflict}` : `Human direction conflict: ${direction_conflict}` } : {}),
				} as BootstrapResult;
				const attempt = attemptNumber(config.attempt_id);
				const writeScopeHandoffSuppressed = existing?.handoff_suppression === "write_scope";
				let preparedWriteScope: PreparedWriteScopeCompletion | undefined;
				if (!existing) {
					try {
						preparedWriteScope = prepareWriteScopeCompletion({
							sessionDir: config.session_dir,
							projectCwd: config.project_cwd,
							key: activeKey(config),
							instanceId: config.instance_id,
							attemptId: config.attempt_id ?? config.instance_id,
							mode: writeScopeModeOf(config),
							allowedPaths: config.write_scope_paths ?? config.write_paths ?? [],
							snapshotOptions: { ...options.snapshotOptions, fileHashCache: writeScopeHashCache },
							checkObservation: checkoutObservationError,
						});
					} catch { /* blocking mode treats missing evidence as unverified */ }
				}
				let writeScopeFailureReason = !existing && writeScopeModeOf(config) === "blocking"
					? blockingWriteScopeFailure(preparedWriteScope?.record.assessment)
					: undefined;
				let decisionApprovedByHuman = false;
				let boundRequestId: string | undefined;
				if (managed && !writeScopeFailureReason && !writeScopeHandoffSuppressed) {
					const { binding, guidance, requireRoute } = readDecisionDirection(managed.state_db_path, {
						factory_id: managed.factory_id, input_id: managed.input_id, attempt_id: managed.attempt_id,
						task_id: config.task_id, node_id: config.node_id, node_attempt_id: activeKey(config),
					}, config.review_plan, config.roster ?? []);
					if (!binding && requireRoute && rawResult.status === "success") throw new Error("This decision requires a selected human route; decline or silence does not authorize your own verdict. Ask for a routing choice or report failure.");
					if (binding) {
						boundRequestId = binding.request_id;
						decisionApprovedByHuman = Boolean(decision && binding.verdict === decision.approve);
						const supplied = rawResult.outputs?.[binding.field];
						if (rawResult.outputs && Object.hasOwn(rawResult.outputs, binding.field) && supplied !== binding.verdict) {
							throw new Error(`Verdict conflicts with request ${binding.request_id}, which binds ${binding.field} to ${JSON.stringify(binding.verdict)}. If you cannot complete within the assignment and route, report failure without a verdict.`);
						}
						if (!existing && rawResult.status !== "failure") rawResult = {
							...rawResult, outputs: { ...rawResult.outputs, [binding.field]: binding.verdict },
							// Guidance travels in the same persisted, digested result as the review findings.
							...(rawResult.status === "success" && binding.verdict === decision?.reject && guidance
								? { detail: `Human revision guidance (${binding.request_id}): ${guidance}\n\n${decision?.structured_review ? "Reviewer detail" : "Review findings"}:\n${rawResult.detail}` } : {}),
						};
					}
				}
				const enrichedArtifacts = existing?.result
					? rawResult.artifacts
					: enrichArtifactsWithProvenance(rawResult.artifacts, config.project_cwd, config.session_dir, {
						node_id: config.node_id,
						attempt_id: config.attempt_id ?? config.instance_id,
						instance_id: config.instance_id,
					});
				const result: BootstrapResult = enrichedArtifacts !== undefined
					? { ...rawResult, artifacts: enrichedArtifacts }
					: rawResult;
				const applyWriteScopeFailure = () => {
					if (!writeScopeFailureReason) return;
					result.status = "failure";
					if (result.summary !== writeScopeFailureReason) {
						result.summary = writeScopeFailureReason;
						result.detail = `${writeScopeFailureReason}\n${result.detail}`;
					}
					const loop = ownLoop(config);
					if (loop && result.outputs) delete result.outputs[loop.field];
				};
				applyWriteScopeFailure();
				if (!existing && result.status !== "failure") {
					const blockers: string[] = [];
					if (config.output_contract) {
						blockers.push(...validateOutputContract(config.output_contract, result, config.project_cwd, config.session_dir));
					}
					if (decision?.reviewer === memberRoot && decision.structured_review) {
						try {
							const rawVerdict = result.outputs?.[decision.field];
							const effectiveVerdict = rawVerdict === decision.approve ? "approve" : rawVerdict === decision.reject ? "reject" : undefined;
							if (result.status !== "success" || effectiveVerdict !== undefined || !config.output_contract) {
								validateStructuredReviewResult(decision, result, effectiveVerdict);
							} else {
								// Validate findings shape/bounds without attributing a verdict mismatch when the verdict itself is invalid.
								if (!isRecord(result.outputs) || !Object.hasOwn(result.outputs, "findings") || result.outputs.findings === undefined) {
									throw new Error("Structured review requires outputs.findings (use [] when there are no current findings)");
								}
								parseStructuredFindings(result.outputs.findings);
							}
						} catch (error) {
							const msg = errorMessage(error);
							blockers.push(boundRequestId
								? `${msg} (Human direction request ${boundRequestId} binds this attempt's route; if findings cannot be reconciled with that binding, call bootstrap_complete with status "failure" and direction_conflict without a verdict.)`
								: msg);
						}
					}
					blockers.push(...validateArtifactHashes(result.artifacts, config.project_cwd, config.session_dir, config.node_id));
					const requiredChecks = requiredChecksOf(config);
					if (requiredChecks.length || existsSync(join(config.session_dir, `${activeKey(config)}.verification.json`))) {
						const ver = evaluateNodeVerification(config.session_dir, config.instance_id, config.project_cwd, requiredChecks, config.task_id, activeKey(config));
						blockers.push(...ver.blockers);
						if (ver.summaries.length && !blockers.length) result.verification = ver.summaries;
					}
					if (blockers.length) {
						completionRequested = false;
						return { isError: true, content: [{ type: "text", text: `Output/verification contract validation failed: ${blockers.join("; ")}` }], details: { status: "error", blockers } };
					}
				}
				const initialVerdict = decision?.reviewer === memberRoot ? reviewVerdict(decision, result) : undefined;
				let ranApprovalLaneGate = false;
				if (!existing && config.lanes && decision?.reviewer === memberRoot && result.status !== "failure" && initialVerdict === "approve") {
					ranApprovalLaneGate = true;
					const gate = evaluateDecisionApprovalRiskLane({
						sessionDir: config.session_dir,
						runId: config.task_id,
						projectCwd: config.project_cwd,
						lanes: config.lanes,
						reviewPlan: config.review_plan,
						loopMembers: decision.members,
						reviewerInstance: decision.reviewer,
						nodeId: config.node_id,
						instanceId: config.instance_id,
						attempt,
						factoryManaged: config.factory_managed,
						intervention: config.intervention,
						decisionApprovedByHuman,
						requiredChecks: config.required_checks,
						outputContract: config.output_contract,
						upstreamContracts: config.upstream_contracts,
						durable: durableReview,
						checkObservation: checkoutObservationError,
					});
					if (gate.outcome === "blocked") {
						try {
							if (preparedWriteScope) persistPreparedWriteScope(preparedWriteScope);
						} catch { /* warning-only observation best-effort */ }
						endWithoutExecuting("blocked", gate.blocked.reason, gate.blocked.causes, gate.blocked.reason, config, { suppressCapacityEscalation: true });
						if (predecessorTimer) { clearInterval(predecessorTimer); predecessorTimer = undefined; }
						if (failFastTimer) { clearInterval(failFastTimer); failFastTimer = undefined; }
						ctx.shutdown();
						return { content: [{ type: "text", text: gate.blocked.reason }], details: { status: "blocked", risk_lane: gate.assessment } };
					}
					if (gate.outcome === "needs_human") {
						completionRequested = false;
						return { isError: true, content: [{ type: "text", text: gate.message }], details: { status: "error", risk_lane: gate.assessment } };
					}
					if (gate.outcome === "check_blockers") {
						completionRequested = false;
						return { isError: true, content: [{ type: "text", text: gate.message }], details: { status: "error", blockers: gate.blockers, risk_lane: gate.assessment } };
					}
				}
				let preparedAfter: ReturnType<typeof prepareLaneSnapshot> | undefined;
				const laneObservationError = !existing && !ranApprovalLaneGate && config.lanes && decision?.reviewer === memberRoot
					? checkoutObservationError()
					: undefined;
				if (!existing && !writeScopeFailureReason && config.lanes && decision?.reviewer === memberRoot) {
					try {
						preparedAfter = prepareLaneSnapshot({
							sessionDir: config.session_dir,
							kind: "after",
							runId: config.task_id,
							reviewer: config.instance_id,
							nodeId: config.node_id,
							attempt,
							projectCwd: config.project_cwd,
							durable: durableReview,
						});
					} catch (error) {
						completionRequested = false;
						const msg = `Failed to capture post-attempt risk-lane snapshot: ${errorMessage(error)}`;
						return { isError: true, content: [{ type: "text", text: msg }], details: { status: "error" } };
					}
				}
				if (!existing) {
					let claim: ReturnType<typeof claimOutcome>;
					try {
						claim = claimOutcome(config.session_dir, cancelIdentity(config), "completed", new Date().toISOString(), activeKey(config), durableReview);
					} catch (error) {
						completionRequested = false;
						const message = `unusable outcome claim: ${errorMessage(error)}`;
						failClosedCancelError(message, ctx);
						return { isError: true, content: [{ type: "text", text: message }], details: { status: "error" } };
					}
					if (!claim.won) {
						completionRequested = false;
						const cancel = readCancellation();
						recordCancelled(cancel.reason ?? "Cancelled concurrently with completion", ctx);
						return { isError: true, content: [{ type: "text", text: "Cannot complete: cancellation won the race before the result was committed." }], details: { status: "cancelled" } };
					}
					if (laneObservationError) {
						try {
							recordLaneObservationError(config.session_dir, config.instance_id, attempt, config.task_id, laneObservationError, durableReview);
						} catch { /* best effort on non-approving attempt */ }
					}
					if (preparedAfter) {
						try {
							writePreparedLaneSnapshot(preparedAfter);
						} catch (error) {
							const msg = `Failed to persist post-attempt risk-lane snapshot: ${errorMessage(error)}`;
							const failureResult: BootstrapResult = {
								agent_name: result.agent_name,
								node_id: result.node_id,
								status: "failure",
								summary: msg,
								detail: `${msg}\n\nOriginal result could not be gated cleanly.`,
							};
							try {
								saveCompletion(path, completionRecord(config, failureResult, "not_required", new Date().toISOString(), recordedUsage));
							} catch { /* project storage unavailable */ }
							recordFailure(msg);
							completed = true;
							completionRequested = false;
							stopTimers();
							ctx.shutdown();
							return { isError: true, content: [{ type: "text", text: msg }], details: { status: "error" } };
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
				}
				const completion = completionRecord(config, result, "pending", existing?.completed_at ?? new Date().toISOString(), recordedUsage);
				if (writeScopeFailureReason || writeScopeHandoffSuppressed) completion.handoff_suppression = "write_scope";
				if (existing?.edge_deliveries) completion.edge_deliveries = { ...existing.edge_deliveries };
				saveCompletion(path, completion);
				if (config.version !== 1 && existsSync(join(config.session_dir, "upstream-index.json"))) {
					await upsertUpstreamIndex(config.session_dir, config.task_id, {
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
					config = currentWorkerConfig()!;
				}
				completed = true;
				const loop = ownLoop(config);
				const isLoopBuilder = Boolean(config.model_ladder?.length && loop && loop.target === memberRoot);
				const outbound = config.outbound_edges ?? (config.successor ? [config.successor] : []);
				const loopPassWaiting = Boolean(loop && config.model_ladder?.length) && result.status === "success" && !writeScopeFailureReason && completion.handoff_suppression !== "write_scope";
				const ladderNextStep = config.model_ladder?.length && !loopPassWaiting
					? workerLadderNextStep(config, {
						status: result.status,
						summary: result.summary,
						writeScopeBlocked: Boolean(writeScopeFailureReason) || completion.handoff_suppression === "write_scope",
					})
					: undefined;
				// A standing partial only advances when the next member accepts it. Like a
				// successful pass, it can be revisited until the loop actually finalizes.
				const partialWaitingForReview = Boolean(loop && ladderNextStep?.action === "finished" &&
					ladderNextStep.final_outcome === "partial" && loopAllowsStandingPartial(config, loop));
				const ladderRetainsHold = Boolean(ladderNextStep && (ladderNextStep.action === "fresh_same_rung" || ladderNextStep.action === "next_rung" || ladderNextStep.action === "persona_fallback" || ladderNextStep.action === "needs_attention"));
				const releaseRetainedLadderOwnership = (rootId: string) => {
					const releaseRetained = (instId: string, attId?: string) => {
						if (instId === config.instance_id) return;
						const ownFile = ownershipPath(config.session_dir, instId);
						if (!existsSync(ownFile)) return;
						try {
							const existing = parseOwnershipRecord(readJson<unknown>(ownFile), {
								run_id: config.task_id,
								instance_id: instId,
								node_id: config.node_id,
								persona_name: config.persona_name,
								attempt_id: config.review_plan ? attId : undefined,
							});
							if (existing.state === "released") return;
							atomicJson(ownFile, ownershipRecord({
								identity: existing.identity,
								state: "released",
								write_paths: existing.write_paths,
								read_paths: existing.read_paths,
								waiting_for: existing.waiting_for,
								startup_seen: false,
								admitted_at: existing.admitted_at,
								released_at: new Date().toISOString(),
							}));
						} catch { /* leave unreadable or mismatched ownership untouched so it fails closed */ }
					};
					releaseRetained(rootId, config.review_plan ? `${rootId}.1` : undefined);
					try {
						for (const succ of readNodeSuccessions(config.session_dir, config.task_id, rootId)) {
							releaseRetained(succ.successor_instance_id, config.review_plan ? `${succ.successor_instance_id}.1` : succ.successor_attempt_id);
						}
					} catch { /* ignore unreadable succession chain; settlement fails closed */ }
				};
				const persistLadderFinal = (step: Extract<NonNullable<typeof ladderNextStep>, { action: "finished" }>) => {
					const rootInstanceId = config.succession?.root_instance_id ?? config.instance_id;
					const lastAttemptNum = config.review_plan && config.attempt_id ? attemptNumber(config.attempt_id) : (config.succession?.sequence ?? 0) + 1;
					const lastKey = config.review_plan ? (config.attempt_id ?? `${config.instance_id}.${lastAttemptNum}`) : config.instance_id;
					let lastRungIndex = 0;
					let lastTryInRung = 1;
					try {
						const collected = collectLadderAttempts({
							sessionDir: config.session_dir,
							runId: config.task_id,
							nodeId: config.node_id,
							personaName: config.persona_name,
							rootInstanceId,
							ladder: config.model_ladder!,
							hasReviewPlan: Boolean(config.review_plan),
							reviewPlan: config.review_plan,
							version: config.version,
							runLockHeld: true,
						});
						const selfAtt = collected.attempts.find(att => att.attempt_id === (config.attempt_id ?? `${config.instance_id}.${lastAttemptNum}`));
						if (selfAtt) {
							lastRungIndex = selfAtt.rung_index;
							lastTryInRung = selfAtt.try_in_rung;
						}
					} catch { /* fall back to default slot metadata */ }
					try {
						writeLadderFinal(config.session_dir, {
							version: 1,
							run_id: config.task_id,
							node_id: config.node_id,
							root_instance_id: rootInstanceId,
							final_outcome: step.final_outcome,
							last_attempt: lastAttemptNum,
							last_instance_id: config.instance_id,
							last_attempt_id: config.attempt_id ?? `${config.instance_id}.${lastAttemptNum}`,
							last_key: lastKey,
							last_model: completion.usage?.model ?? config.expected_model ?? config.model_ladder![0]!.model,
							last_rung_index: lastRungIndex,
							last_try_in_rung: lastTryInRung,
							...(step.last_partial_stands ? { last_partial_stands: true } : {}),
							...(step.capped_by ? { capped_by: step.capped_by } : {}),
							...(step.ended_unreachable ? { ended_unreachable: true } : {}),
							...(step.unreachable_models?.length ? { unreachable_models: step.unreachable_models } : {}),
							reason: step.reason,
							finalized_at: new Date().toISOString(),
						});
					} catch { /* dispatcher can finalize if exclusive write raced */ }
					// When a non-loop ladder successor finalizes the ladder, release retained holds on the root
					// and every earlier successor (matching finalizeLadderNode in ladder-runner.ts).
					if (!loop && config.succession) {
						releaseRetainedLadderOwnership(rootInstanceId);
					}
				};
				if ((!loop || isLoopBuilder) && ladderNextStep?.action === "finished" && !partialWaitingForReview) persistLadderFinal(ladderNextStep);
				if (config.succession) {
					try {
						updateNodeSuccession(
							config.session_dir,
							config.task_id,
							config.succession.root_instance_id,
							config.succession.sequence,
							() => {
								if (loopPassWaiting || partialWaitingForReview) return { phase: "admitted" };
								if (ladderNextStep) {
									if (ladderNextStep.action === "needs_attention") return { phase: "uncertain", error: ladderNextStep.reason };
									if (ladderNextStep.action === "fresh_same_rung" || ladderNextStep.action === "next_rung") return { phase: "failed", error: ladderNextStep.reason };
									if (ladderNextStep.action === "finished") {
										return ladderNextStep.final_outcome === "success" || ladderNextStep.final_outcome === "partial"
											? { phase: "completed" }
											: { phase: "failed", error: ladderNextStep.reason };
									}
									return { phase: "completed" };
								}
								return result.status === "failure"
									? { phase: "failed", error: result.summary }
									: { phase: "completed" };
							},
						);
					} catch { /* ignore succession update error on completion */ }
				}
				settleCheckoutObservation(config);
				clearSteeringTimer();
				clearUnseenPollSteering(config);
				const retainForSuccession = ladderNextStep
					? ladderRetainsHold
					: Boolean((config.succession || config.retain_hold_on_failure) && result.status === "failure");
				if ((!loop || !config.write_paths?.length) && !retainForSuccession) {
					persistOwnership("released");
				}
				if (ladderNextStep) {
					if (ladderNextStep.action === "finished" && (ladderNextStep.final_outcome === "failure" || ladderNextStep.final_outcome === "exhausted")) {
						publishFailure(config, ladderNextStep.reason);
					}
				} else if (result.status === "failure") {
					publishFailure(config, result.summary);
				}
				if (predecessorTimer) { clearInterval(predecessorTimer); predecessorTimer = undefined; }
				if (failFastTimer) { clearInterval(failFastTimer); failFastTimer = undefined; }
				// Deliberately omit contracts.ts's roster fallback: team runs share a roster with no deliverable outbound edges.
				const ladderFinalizedOk = loopPassWaiting || partialWaitingForReview || (ladderNextStep?.action === "finished" && (ladderNextStep.final_outcome === "success" || ladderNextStep.final_outcome === "partial"));
				let suppressHandoff = Boolean(writeScopeFailureReason) || completion.handoff_suppression === "write_scope" || ladderRetainsHold || (Boolean(ladderNextStep) && !ladderFinalizedOk);
				if (loop) {
					const reviewer = loop.reviewer === memberRoot;
					const verdict = reviewer ? reviewVerdict(loop, result) : undefined;
					const decision = readFinalization(config.session_dir, config.task_id, loop, loop.reviewer);
					const execution = { ...executionFromResult(result.status), reason: result.summary };
					if (decision) {
						finalizeReview(config.session_dir, config.task_id, loop, attempt, undefined, decision.finalized_by, { force: true });
						const paired = reviewMemberAttempt(config.session_dir, config.task_id, loop, attemptNumber(decision.attempt_id), memberRoot);
						if (!reviewer && (paired === undefined || attempt > paired)) {
							finalizeMemberAfterDecision(config.session_dir, config.task_id, loop, memberRoot, attempt, decision.finalized_by);
						}
						suppressHandoff = verdict !== "approve";
						if (reviewer && decision.exhausted?.state === "failed") publishFailure(config, decision.exhausted.reason);
					} else if ((result.status === "failure" || (config.model_ladder?.length && result.status === "partial" && !partialWaitingForReview && !reviewer)) && !ladderRetainsHold) {
						if (isFallbackInstance(loop, config.instance_id) && readEscalation(config.session_dir, config.task_id, loop)) {
							updateEscalation(config.session_dir, config.task_id, loop, () => ({ phase: "failed", error: result.summary }));
						}
						settleReviewFailure(config, execution);
						if (config.succession && ladderNextStep?.action === "finished" && readFinalization(config.session_dir, config.task_id, loop, loop.reviewer)) {
							releaseRetainedLadderOwnership(config.succession.root_instance_id);
						}
					} else if (reviewer && !ladderRetainsHold) {
						const escalationEligible = Boolean(verdict === "reject" && loop.fallback?.instance_id && attempt === loop.max_revisions + 1);
						const activeEscForReview = loop.fallback?.instance_id ? readEscalation(config.session_dir, config.task_id, loop) : undefined;
						const isReviewingFallback = Boolean(activeEscForReview && attempt >= activeEscForReview.fallback_attempt);
						const targetRootForReview = isReviewingFallback && loop.fallback?.instance_id ? loop.fallback.instance_id : loop.target;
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
								...(isReviewingFallback ? { targetRootOverride: targetRootForReview } : {}),
							});
							if (builderLadder.isLadderBuilder && builderLadder.step) {
								const bStep = builderLadder.step;
								if (bStep.action === "continue_in_session") {
									exhausted = await reserveRevision(config.session_dir, config.task_id, config.review_plan!, loop, attempt + 1, Boolean(config.factory_managed), { builderTriesRemaining: builderLadder.remainingTries });
									if (exhausted === revisionExhaustionReason(loop, "run_budget")) exhaustedCappedBy = "max_total_attempts";
								} else if (bStep.action === "next_rung" || bStep.action === "fresh_same_rung") {
									exhausted = await reserveRevision(config.session_dir, config.task_id, config.review_plan!, loop, attempt + 1, Boolean(config.factory_managed), { builderTriesRemaining: builderLadder.remainingTries });
									if (!exhausted) {
										// Fresh builder agent will be launched by the dispatcher; do NOT send feedback to the parked agent.
										suppressHandoff = true;
									} else if (exhausted === revisionExhaustionReason(loop, "run_budget")) {
										exhaustedCappedBy = "max_total_attempts";
									}
								} else if (bStep.action === "persona_fallback" && loop.fallback?.instance_id && !isReviewingFallback) {
									const fbInstance = loop.fallback.instance_id;
									const targetMember = config.roster?.find(item => item.instance_id === loop.target);
									const destNodeId = targetMember?.node_id ?? loop.on_reject;
									const escHandoffId = handoffId({
										run_id: config.task_id,
										source_attempt_id: config.attempt_id!,
										destination_node_id: destNodeId,
										destination_attempt_id: `${fbInstance}.${attempt + 1}`,
										input_digest: inputDigest(completion.result),
									});
									const lastBuilderAtt = builderLadder.collected?.attempts.at(-1);
									const escResult = await commitEscalation(
										config.session_dir,
										config.task_id,
										config.review_plan!,
										loop,
										attempt,
										escHandoffId,
										Boolean(config.factory_managed),
										{
											triggerKind: "rejection",
											...(lastBuilderAtt ? { triggerInstanceId: lastBuilderAtt.instance_id, triggerBuilderAttemptId: lastBuilderAtt.attempt_id } : {}),
										},
									);
									exhausted = escResult.exhausted;
									if (!exhausted) {
										writeBuilderLadderFinalFromReview({
											sessionDir: config.session_dir,
											runId: config.task_id,
											reviewPlan: config.review_plan!,
											loop,
											finalOutcome: "exhausted",
											reason: bStep.reason,
											version: config.version,
										});
									}
								} else if (bStep.action === "finished") {
									exhausted = bStep.reason;
									exhaustedCappedBy = bStep.capped_by;
								} else if (bStep.action === "needs_attention") {
									suppressHandoff = true;
								}
							} else if (isReviewingFallback) {
								// Single-model fallback gets exactly one attempt; a rejection immediately exhausts the loop.
								exhausted = revisionExhaustionReason(loop, "loop_limit");
							} else if (escalationEligible) {
								const fbInstance = loop.fallback!.instance_id!;
								const targetMember = config.roster?.find(item => item.instance_id === loop.target);
								const destNodeId = targetMember?.node_id ?? loop.on_reject;
								const escHandoffId = handoffId({
									run_id: config.task_id,
									source_attempt_id: config.attempt_id!,
									destination_node_id: destNodeId,
									destination_attempt_id: `${fbInstance}.${attempt + 1}`,
									input_digest: inputDigest(completion.result),
								});
								const escResult = await commitEscalation(config.session_dir, config.task_id, config.review_plan!, loop, attempt, escHandoffId, Boolean(config.factory_managed));
								exhausted = escResult.exhausted;
							} else {
								exhausted = await reserveRevision(config.session_dir, config.task_id, config.review_plan!, loop, attempt + 1, Boolean(config.factory_managed));
							}
						}
						config = currentWorkerConfig()!;
						const lateDecision = readFinalization(config.session_dir, config.task_id, loop, loop.reviewer);
						if (lateDecision) {
							finalizeReview(config.session_dir, config.task_id, loop, attempt, undefined, lateDecision.finalized_by, { force: true });
							suppressHandoff = verdict !== "approve";
							if (lateDecision.exhausted?.state === "failed") publishFailure(config, lateDecision.exhausted.reason);
						} else {
							if (verdict !== "reject" || exhausted) finalizeReview(config.session_dir, config.task_id, loop, attempt, exhausted, loop.reviewer,
								config.factory_managed ? { managed: { plan: config.review_plan!, nonSuccess: !verdict } } : undefined);
							if (verdict === "approve") {
								if (config.model_ladder?.length) persistLadderFinal({ action: "finished", final_outcome: "success", reason: result.summary });
								writeBuilderLadderFinalFromReview({
									sessionDir: config.session_dir,
									runId: config.task_id,
									reviewPlan: config.review_plan!,
									loop,
									finalOutcome: "success",
									reason: result.summary,
									version: config.version,
									...(isReviewingFallback ? { targetRootOverride: targetRootForReview } : {}),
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
									...(isReviewingFallback ? { targetRootOverride: targetRootForReview } : {}),
								});
								suppressHandoff = true;
								if (loop.on_exhausted === "failed") publishFailure(config, exhausted);
							}
						}
					} else if (attempt > 1 && !ladderRetainsHold) {
						for (const dest of outbound) {
							if (!loop.members.includes(dest)) continue;
							const successor = parseWorkerConfig(readJson<unknown>(join(config.session_dir, `${dest}.config.json`)));
							const admission = admissionForEdge(
								{ ...successor, predecessor: config.instance_id, predecessor_attempt: attempt },
								config.instance_id,
								{ completion },
								attempt,
							);
							if (!admission.admit && admission.outcome === "blocked") {
								settleReviewFailure(config, execution, admission);
								suppressHandoff = true;
								break;
							}
						}
					}
					if (!isLoopBuilder && ladderNextStep?.action === "finished" && !partialWaitingForReview && readFinalization(config.session_dir, config.task_id, loop, loop.reviewer)) persistLadderFinal(ladderNextStep);
					if (ownershipAdmitted && (readFinalization(config.session_dir, config.task_id, loop, memberRoot) || readFinalization(config.session_dir, config.task_id, loop, loop.reviewer))) {
						persistOwnership("released");
					}
				}
				settleCheckoutObservation(config);

				if (completion.handoff_suppression === "write_scope") suppressHandoff = true;
				const deadMembers = !suppressHandoff && loop && (loop.reviewer !== memberRoot || (result.status === "success" && reviewVerdict(loop, result) === "reject"))
					? deadLoopMembers(config.session_dir, loop, config.roster ?? [], config.instance_id)
					: [];
				const routes = suppressHandoff || deadMembers.length
					? []
					: config.review_plan && completion.identity
					? reviewRoutes(config.session_dir, completion.identity, config.review_plan, result, outbound)
					: outbound.map(instance => ({ instance, attempt: 1 }));
				const handoffSourceConfig = config.succession?.root_instance_id
					? { ...config, instance_id: config.succession.root_instance_id }
					: config;
				const deliverHandoffEdge = async (
					dest: string,
					destinationAttempt: number,
					sourceScope: string | undefined,
				): Promise<
					| { sent: true; pendingEscalation?: boolean; offer?: HandoffOffer; transport?: "coms" | "pane_fallback" }
					| { sent: false; offer?: HandoffOffer; transport?: "failed" | "skipped"; error: string }
				> => {
					const fallbackReadyTarget = isFallbackInstance(loop, dest) && !existsSync(readyPath(config.session_dir, dest));
					if (fallbackReadyTarget) {
						const offer = config.handoff_protocol
							? offerHandoff(handoffSourceConfig, completion, path, undefined, undefined, dest, sourceScope, destinationAttempt)
							: undefined;
						return { sent: true, pendingEscalation: true, offer };
					}
					const ready = readJson<WorkerReady>(readyPath(config.session_dir, dest));
					if (ready.task_id !== config.task_id || ready.token !== config.token || ready.instance_id !== dest) {
						throw new Error(`Successor ${dest} readiness identity mismatch`);
					}
					// The durable offer comes first: the notification only wakes the destination, which decides from this record.
					let offer = config.handoff_protocol
						? offerHandoff(handoffSourceConfig, completion, path, undefined, undefined, dest, sourceScope, destinationAttempt)
						: undefined;
					const safeRecordOutcome = (transport: "failed" | "skipped", reason: string) => {
						if (!offer) return;
						try {
							offer = recordHandoffTransportOutcome(config, offer, { transport, reason }, sourceScope);
						} catch { /* best-effort; caller still receives offer.handoff_id and failure details */ }
					};
					try {
						let comsError: string | undefined;
						const notificationPrompt = handoffNotification(handoffSourceConfig, offer, path, result.status === "failure");
						const callableTools = (ctx as { tools?: ReadonlyArray<string | { name?: string }> }).tools;
						const hasToolsList = Array.isArray(callableTools);
						const canExecuteComsTool = typeof ctx.executeTool === "function"
							&& (!hasToolsList || callableTools.some(tool => (typeof tool === "string" ? tool : tool?.name) === "coms_send"));
						let useDirectComs = !canExecuteComsTool;
						if (canExecuteComsTool) {
							try {
								const response = await ctx.executeTool("coms_send", {
									target: ready.session_id,
									prompt: notificationPrompt,
								}, { signal }) as { isError?: boolean; content?: Array<{ type?: string; text?: string }>; result?: { content?: Array<{ type?: string; text?: string }> }; error?: string } | undefined;
								config = currentWorkerConfig()!;
								if (response?.isError) {
									const parts = Array.isArray(response.content)
										? response.content
										: Array.isArray(response.result?.content)
										? response.result.content
										: [];
									comsError = parts.map(part => part?.type === "text" ? (part.text ?? "") : "").join("\n").trim()
										|| (typeof response.error === "string" ? response.error : "")
										|| "coms_send failed";
								}
							} catch (sendErr) {
								config = currentWorkerConfig()!;
								comsError = errorMessage(sendErr);
							}
							if (!hasToolsList && comsError && /^(?:Error:\s*)?(?:Tool\s+(?:"coms_send"|'coms_send'|coms_send)\s+not found|Unknown tool:\s*coms_send)$/i.test(comsError.trim())) {
								// Older Pi builds omit ctx.tools; if executeTool reports Pi's missing/unknown coms_send error, fall through to direct Unix Coms.
								comsError = undefined;
								useDirectComs = true;
							}
						}
						if (useDirectComs) {
							const sendResult = await sendViaUnixComs({
								comsDir: config.coms_dir,
								comsProject: config.coms_project,
								senderSessionId: ownComsIdentity?.session_id ?? `worker-${config.instance_id}`,
								senderEndpoint: ownComsIdentity?.endpoint ?? "",
								senderName: config.instance_id,
								senderCwd: config.project_cwd,
								targetSessionOrInstance: ready.session_id,
								targetEndpoint: ready.endpoint,
								prompt: notificationPrompt,
								msgIdPrefix: "bs",
								signal,
								env: hostEnv ?? process.env,
							});
							config = currentWorkerConfig()!;
							if (!sendResult.delivered) {
								comsError = sendResult.error ?? "coms_send failed";
							}
						}
						return await resolveComsDeliveryWithFallback({
							config,
							offer,
							dest,
							ready,
							sourceScope,
							comsError,
							signal,
							tryPaneWake: injectedPaneWake,
							createHost: hostFactory,
							hostExec,
							env: hostEnv ?? process.env,
						});
					} catch (postOfferErr) {
						config = currentWorkerConfig()!;
						const reason = errorMessage(postOfferErr);
						safeRecordOutcome("failed", reason);
						return { sent: false, offer, ...(offer ? { transport: "failed" as const } : {}), error: reason };
					}
				};
				const finishDelivery = () => {
					delivered = true;
					if (loop && !ladderRetainsHold) park();
					else ctx.shutdown();
				};
				if (completion.handoff_suppression === "write_scope") {
					completion.delivery = "not_required";
					delete completion.delivery_error;
					saveCompletion(path, completion);
					finishDelivery();
					return { content: [{ type: "text", text: "Result persisted; blocking Write scope failure has no successor handoff." }], details: { status: "saved" }, terminate: true };
				}
				if (config.review_plan || config.topology === "graph" || config.outbound_edges !== undefined) {
					if (routes.length === 0) {
						completion.delivery = "not_required";
						saveCompletion(path, completion);
						finishDelivery();
						return { content: [{ type: "text", text: "Result persisted; graph handoff complete." }], details: { status: "saved" }, terminate: true };
					}
					const edgeDeliveries: Record<string, EdgeDeliveryState> = { ...(completion.edge_deliveries ?? {}) };
					const queuedOffers: HandoffOffer[] = [];
					const failedEdges: Array<[string, string]> = [];
					let pendingEscalationDelivery = false;
					const edgeSourceScope = config.succession?.root_instance_id ?? config.instance_id;
					for (const { instance: dest, attempt: destinationAttempt } of routes) {
						if (edgeDeliveries[dest]?.state === "sent") continue;
						const destinationKey = attemptKey(config.review_plan, dest, destinationAttempt);
						const offerFile = handoffOfferPath(config.session_dir, destinationKey, edgeSourceScope);
						const claimFile = handoffClaimPath(config.session_dir, destinationKey, edgeSourceScope);
						let existingOffer: HandoffOffer | undefined;
						if (config.handoff_protocol && existsSync(offerFile)) {
							try { existingOffer = parseHandoffOffer(readJson<unknown>(offerFile)); } catch { /* fall through */ }
						}
						const existingClaimed = existsSync(claimFile);
						if (existingClaimed || existingOffer?.state === "queued") {
							let claimedId = existingOffer?.handoff_id;
							if (!claimedId && existingClaimed) {
								try {
									const claim = parseHandoffClaim(readJson<unknown>(claimFile));
									if (!isLegacyClaim(claim)) claimedId = claim.handoff_id;
								} catch { /* fall through */ }
							}
							edgeDeliveries[dest] = {
								state: "sent",
								...(claimedId ? { handoff_id: claimedId } : {}),
								...(existingOffer?.transport ? { transport: existingOffer.transport } : {}),
								updated_at: new Date().toISOString(),
							};
							completion.edge_deliveries = { ...edgeDeliveries };
							saveCompletion(path, completion);
							if (existingOffer) queuedOffers.push(existingOffer);
							continue;
						}
						try {
							const edgeResult = await deliverHandoffEdge(dest, destinationAttempt, edgeSourceScope);
							config = currentWorkerConfig()!;
							if (edgeResult.sent) {
								if (edgeResult.offer) queuedOffers.push(edgeResult.offer);
								if (edgeResult.pendingEscalation) pendingEscalationDelivery = true;
								edgeDeliveries[dest] = {
									state: edgeResult.pendingEscalation ? "pending" : "sent",
									...(edgeResult.offer ? { handoff_id: edgeResult.offer.handoff_id } : {}),
									...(edgeResult.transport ? { transport: edgeResult.transport } : {}),
									updated_at: new Date().toISOString(),
								};
							} else {
								const handoffId = edgeResult.offer?.handoff_id ?? edgeDeliveries[dest]?.handoff_id;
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
							config = currentWorkerConfig()!;
							const message = errorMessage(edgeError);
							const handoffId = edgeDeliveries[dest]?.handoff_id;
							edgeDeliveries[dest] = {
								state: "failed",
								error: message,
								...(handoffId ? { handoff_id: handoffId } : {}),
								updated_at: new Date().toISOString(),
							};
							failedEdges.push([dest, message]);
						}
						completion.edge_deliveries = { ...edgeDeliveries };
						saveCompletion(path, completion);
					}
					completion.edge_deliveries = edgeDeliveries;
					if (failedEdges.length > 0) {
						completion.delivery = "failed";
						completion.delivery_error = failedEdges.map(([dest, message]) => `${dest}: ${message}`).join("; ");
						saveCompletion(path, completion);
						return {
							isError: true,
							content: [{ type: "text", text: `Result retained, but fan-out delivery failed for ${failedEdges.map(([dest, msg]) => `${dest} (${msg})`).join("; ")}. You may retry bootstrap_complete to send only the remaining edges. If you cannot, the dispatcher can repair delivery from the saved result (bootstrap_recover); do not redo your task.` }],
							details: { status: "error", edge_deliveries: edgeDeliveries },
						};
					}
					if (isFallbackInstance(loop, config.instance_id) && readEscalation(config.session_dir, config.task_id, loop)) {
						updateEscalation(config.session_dir, config.task_id, loop, () => ({ phase: "completed" }));
					}
					completion.delivery = pendingEscalationDelivery ? "pending" : "sent";
					delete completion.delivery_error;
					saveCompletion(path, completion);
					finishDelivery();
					const summary = queuedOffers.map(offer => `${offer.handoff_id} -> ${offer.destination.instance_id}`).join(", ");
					const completionText = queuedOffers.length
						? (loop
							? `Result persisted for attempt ${config.attempt_id}; handoffs queued (${summary}). Acceptance is recorded only when each successor claims its handoff; attempt ${config.attempt_id} is complete and you are parked until the review loop finalizes or assigns a new attempt.`
							: `Result persisted; handoffs queued (${summary}). Acceptance is recorded only when each successor claims its handoff; you are done and need not wait.`)
						: (loop
							? `Result persisted for attempt ${config.attempt_id}; graph fan-out complete.`
							: "Result persisted; graph fan-out complete.");
					return {
						content: [{ type: "text", text: completionText }],
						details: { status: "saved", edge_deliveries: edgeDeliveries },
						terminate: true,
					};
				}
				const successor = config.successor;
				let handoffOffer: HandoffOffer | undefined;
				if (suppressHandoff || !successor) {
					// Interim ladder attempts and suppressed completions must not queue a chain offer.
					completion.delivery = "not_required";
				} else {
					const chainScope = config.review_plan || config.outbound_edges !== undefined ? (config.succession?.root_instance_id ?? config.instance_id) : undefined;
					const chainResult = await deliverHandoffEdge(successor, 1, chainScope);
					config = currentWorkerConfig()!;
					if (!chainResult.sent) throw new Error(chainResult.error);
					handoffOffer = chainResult.offer;
					completion.delivery = "sent";
				}
				atomicJson(path, completion);
				delivered = true;
				ctx.shutdown();
				const transportSummary = handoffOffer?.transport === "pane_fallback"
					? "pane fallback delivered wake-up"
					: "Coms acknowledged the message";
				return {
					content: [{ type: "text", text: handoffOffer ? `Result persisted; handoff ${handoffOffer.handoff_id} queued for ${handoffOffer.destination.instance_id} (${transportSummary}). It is not accepted until the successor records its claim; you are done and need not wait.` : "Result persisted; chain handoff complete." }],
					details: { status: "saved", ...(handoffOffer ? { handoff_id: handoffOffer.handoff_id, handoff_state: handoffOffer.state, ...(handoffOffer.transport ? { transport: handoffOffer.transport } : {}) } : {}) },
					terminate: true,
				};
			} catch (error) {
				// Nothing was persisted: the worker may keep working instead of being locked out of its tools.
				config = currentWorkerConfig()!;
				if (!completed) completionRequested = false;
				const path = resultPath(config.session_dir, activeKey(config));
				if (existsSync(path)) {
					const completion = readJson<WorkerCompletion>(path);
					// A shutdown or park failure after the final delivery write must not reopen delivery.
					if (completion.delivery === "sent" || completion.delivery === "not_required") {
						return { content: [{ type: "text", text: "Result already persisted and delivered." }], details: { status: "saved" }, terminate: true };
					}
					completion.delivery = "failed"; completion.delivery_error = errorMessage(error); saveCompletion(path, completion);
					return { isError: true, content: [{ type: "text", text: `Result retained, but chain delivery failed: ${errorMessage(error)}. You may retry bootstrap_complete. If you cannot, the dispatcher can repair delivery from the saved result (bootstrap_recover); do not redo your task.` }], details: { status: "error" } };
				}
				return { isError: true, content: [{ type: "text", text: `Completion failed: ${errorMessage(error)}` }], details: { status: "error" } };
			} finally {
				completing = false;
				completionSettled = undefined;
				settled?.resolve();
			}
		},
	});
	pi.registerTool(completeToolDefinition(false) as any);

	pi.on("tool_result", async (event) => {
		markActivity();
		const result = directionResult;
		const managed = config?.factory_managed;
		if (event.toolName !== "bootstrap_request_direction" || !result || event.toolCallId !== result.toolCallId) return;
		const details = event.details as { status?: string; request_id?: string } | undefined;
		if (event.isError || details?.status !== "answered" || details.request_id !== result.requestId) return;
		// Consume the in-memory observation once; a duplicate hook cannot attest another result.
		directionResult = undefined;
		try {
			if (!config || !managed || pendingDirectionId !== result.requestId || activeKey(config) !== result.attemptKey) throw new Error("The original attempt has changed");
			const db = openRequestDatabase(managed.state_db_path);
			try {
				inTransaction(db, () => {
					const cancel = readCancellation();
					if (cancel.error || cancel.cancelled) throw new Error(cancel.error ?? "The original attempt was cancelled");
					recordDirectionDelivery(db, result.requestId, result.receiver);
				});
			} finally { db.close(); }
			pendingDirectionId = undefined;
		} catch (error) {
			return { isError: true, content: [{ type: "text", text: `Could not record receipt of answer to ${result.requestId}: ${errorMessage(error)}. Do not replay or continue this attempt.` }], details: { status: "delivery_uncertain", request_id: result.requestId } };
		}
		pollMidFlightSteering();
	});

	pi.registerTool({
		name: "bootstrap_request_direction", label: "Bootstrap Request Direction",
		description: "If enabled, ask a human to clarify the assignment or make a decision you must not guess. Offer a nonempty subset of plan choices, including all required choices. Wait without a deadline for a choice or explicit decline. If declined, do only authorized work or report that you cannot proceed.",
		parameters: Type.Object({
			question: Type.String({ description: "What you need decided" }),
			reason: Type.String({ description: "Why you cannot decide this yourself" }),
			evidence: Type.Optional(Type.Array(Type.String(), { description: "Evidence or references for the human" })),
			choices: Type.Array(Type.String(), { description: "Plan choice_id values to offer" }),
			recommendation: Type.Optional(Type.Object({ choice_id: Type.String(), rationale: Type.Optional(Type.String()) })),
		}),
		executionMode: "sequential",
		async execute(toolCallId, params, signal) {
			const managed = config?.factory_managed;
			if (!config || !managed || !config.intervention) throw new Error("This node is not enabled to request human direction");
			if (!released || !admitted || completed || completionRequested || holdForAttention) throw new Error("Only an admitted attempt that is still working may request direction");
			if (waitingForHumanSince !== undefined) throw new Error("This attempt is already waiting for human direction");
			const cancel = readCancellation();
			if (cancel.error || cancel.cancelled) throw new Error(cancel.error ?? "Bootstrap run or node was cancelled");
			const nodeAttempt = activeKey(config);
			if (!directionReady?.direction_incarnation) throw new Error("No original Bootstrap readiness identity");
			const { boot, start } = directionProcess(process.pid);
			const receiver: DirectionReceiver = { instance_id: config.instance_id, run_token: config.token, session_id: directionReady.session_id, incarnation: directionReady.direction_incarnation, pid: process.pid, boot, start };
			const open = findOpenRequest(managed.state_db_path, managed.attempt_id, config.node_id, nodeAttempt);
			if (pendingDirectionId && open !== pendingDirectionId) throw new Error(`Request ${pendingDirectionId}: the original open request evidence is missing or changed`);
			const db = openRequestDatabase(managed.state_db_path);
			let requestId: string;
			try {
				requestId = inTransaction(db, () => {
					if (open) {
						setReceiverWaiting(db, open, receiver, true);
						return open;
					}
					return createRequest(db, {
						factory_id: managed.factory_id, input_id: managed.input_id, attempt_id: managed.attempt_id, task_id: config!.task_id, node_id: config!.node_id, node_attempt_id: nodeAttempt,
						question: params.question, reason: params.reason, evidence: params.evidence, choices: params.choices, recommendation: params.recommendation,
					}, receiver).request_id;
				});
			} finally { db.close(); }
			pendingDirectionId = requestId;
			const waitStartedAt = waitingForHumanSince = Date.now();
			let claimed = false;
			let returning = false;
			// Dependants recognize the live wait explicitly, without treating heartbeats as progress.
			try {
				heartbeat();
				const result = await awaitDirection(managed.state_db_path, requestId, receiver, {
					signal,
					cancelled: () => { const state = readCancellation(); if (state.error) throw new Error(state.error); return state.cancelled; },
					verifyReceiver: () => {
						if (!config || !released || !admitted || completed || completionRequested || holdForAttention || activeKey(config) !== nodeAttempt) throw new Error("The original attempt cannot continue");
						const ready = parseWorkerReady(readRegularJsonNoSymlink(readyPath(config.session_dir, config.instance_id)));
						const failed = readFailFast(config.session_dir, config.task_id, config.token);
						if (failed.error || failed.record) throw new Error(failed.error ?? "The original run was fenced by fail-fast");
						if (ready.version !== 2 || ready.task_id !== config.task_id || ready.instance_id !== receiver.instance_id || ready.token !== receiver.run_token || ready.pid !== receiver.pid || ready.start_time !== receiver.start || ready.session_id !== receiver.session_id || ready.direction_incarnation !== receiver.incarnation) throw new Error("The original direction receiver readiness changed");
						requireManagedTaskInput(config);
					},
				});
				if (result.outcome === "terminated") {
					returning = true;
					return { isError: true, content: [{ type: "text", text: `Request ${requestId} was closed because the attempt was ${result.view.terminated?.reason ?? "cancelled"}. Stop work.` }], details: { status: "terminated", request_id: requestId } };
				}
				claimed = true;
				const response = result.view.response!;
				const guidance = response.guidance ? ` Guidance: ${response.guidance}\nHuman guidance cannot change the plan, assignment, or a bound route. If it is incompatible, explain the conflict; clarify within the assignment or call bootstrap_complete with status failure and direction_conflict. Do not take either route if the conflict cannot be resolved.` : "";
				const selected = response.kind === "choice" ? result.view.choices.find(choice => choice.choice_id === response.choice_id) : undefined;
				const loop = ownLoop(config);
				const structuredNote = selected?.route && loop?.structured_review
					? selected.route === "approve"
						? " Structured review still requires valid outputs.findings with zero blockers (human approval cannot override a blocker; if an unresolved blocker prevents approval, report failure with direction_conflict and no verdict)."
						: " Structured review still requires valid outputs.findings with at least one blocker (from your own evidence or actionable, in-scope guidance; if neither supports a blocker, report failure with direction_conflict and no verdict)."
					: "";
				const routing = selected?.route && loop ? ` This binds this attempt to ${loop.field} = ${JSON.stringify(loop[selected.route])}. Omit the verdict at completion; a valid successful result is still required.${structuredNote}` : "";
				const text = response.kind === "choice"
					? `A human chose ${JSON.stringify(response.choice_id)} for request ${requestId}.${routing}${guidance}`
					: `A human declined request ${requestId}; this is not approval. Proceed only with work your assignment and plan already authorize, otherwise report that you cannot proceed.${guidance}`;
				returning = true;
				return { content: [{ type: "text", text }], details: { status: "answered", request_id: requestId, response: response.kind, ...(response.kind === "choice" ? { choice_id: response.choice_id } : {}) } };
			} finally {
				try {
					// A successful claim already closed the wait in the same transaction. Do not
					// risk losing its tool result by reading storage again after that commit.
					if (!claimed) {
						const db = openRequestDatabase(managed.state_db_path);
						try { inTransaction(db, () => setReceiverWaiting(db, requestId, receiver, false)); }
						finally { db.close(); }
					}
				} finally {
					const waitEndedAt = Date.now();
					if (startedAt !== undefined) startedAt += waitEndedAt - waitStartedAt;
					activityAt = waitEndedAt;
					waitingForHumanSince = undefined;
					heartbeat();
				}
				// Don't attest delivery here: Pi receives the answer only after this tool returns.
				if (returning && claimed) directionResult = { requestId, toolCallId, attemptKey: nodeAttempt, receiver };
				else if (returning) pendingDirectionId = undefined;
			}
		},
	});

	pi.registerTool({
		name: "bootstrap_read_input",
		label: "Bootstrap Read Input",
		description: "Read bounded slices of immutable task input, the upstream-results index, an earlier node or attempt's full result, a verified upstream file artifact, or a pinned factory-knowledge topic.",
		parameters: Type.Object({
			kind: Type.Union([Type.Literal("task_input"), Type.Literal("upstream_index"), Type.Literal("result"), Type.Literal("artifact"), Type.Literal("knowledge")]),
			attempt_id: Type.Optional(Type.String({ description: "Select a specific earlier attempt for kind=result" })),
			node_id: Type.Optional(Type.String({ description: "node_id or instance_id (required for result; optional for artifact hash check)" })),
			path: Type.Optional(Type.String({ description: "Path relative to project_cwd (required for artifact)" })),
			topic: Type.Optional(Type.String({ description: "Knowledge topic ID (required for kind=knowledge)" })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset (default 0)" })),
			max_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 65536, description: "Max bytes to return (default 32768, max 65536)" })),
		}),
		async execute(_id, params): Promise<AgentToolResult<unknown>> {
			if (!config || !released || !admitted) throw new Error("Bootstrap worker is not admitted");
			try {
				if (params.kind === "task_input" && isManagedWorker(config)) {
					requireManagedTaskInput(config);
				}
				const data = readBoundedInput({
					config,
					kind: params.kind,
					node_id: params.node_id,
					attempt_id: params.attempt_id,
					path: params.path,
					topic: params.topic,
					offset: params.offset,
					max_bytes: params.max_bytes,
				});
				const meta = `[source: ${data.source}; offset ${data.offset}-${data.next_offset} of ${data.totalBytes} bytes${data.truncated ? `; truncated — pass offset=${data.next_offset} for next chunk` : ""}]`;
				return {
					content: [{ type: "text", text: `${meta}\n${data.text}` }],
					details: data,
				};
			} catch (error) {
				return { isError: true, content: [{ type: "text", text: errorMessage(error) }], details: { status: "error", error: errorMessage(error) } };
			}
		},
	});

	pi.registerTool({
		name: "bootstrap_verify",
		label: "Bootstrap Verify",
		description: "Record or run a check with before/after repository snapshots (including untracked files). Keep check history; edits during a check or unknown scope make it unverified, and later edits make it stale.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("start"), Type.Literal("finish"), Type.Literal("run"), Type.Literal("status")]),
			check_id: Type.Optional(Type.String({ description: "Check identifier (required for start, finish, run)" })),
			scope: Type.Optional(Type.Array(Type.String(), { description: "Relative paths/globs for this check; omit for a full-project snapshot" })),
			result: Type.Optional(Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("error")], { description: "Check outcome (required for finish)" })),
			command: Type.Optional(Type.String({ description: "Shell command (only for action=\"run\" when bash is allowed)" })),
			detail: Type.Optional(Type.String()),
			name: Type.Optional(Type.String()),
		}),
		async execute(_id, params): Promise<AgentToolResult<unknown>> {
			if (!config || !released || !admitted) throw new Error("Bootstrap worker is not admitted");
			try {
				const identity = {
					run_id: config.task_id,
					node_id: config.node_id,
					persona_name: config.persona_name,
					attempt_id: config.attempt_id ?? config.instance_id,
					instance_id: config.instance_id,
				};
				if (params.action === "status") {
					const ev = evaluateNodeVerification(config.session_dir, config.instance_id, config.project_cwd, requiredChecksOf(config), config.task_id, activeKey(config));
					return { content: [{ type: "text", text: JSON.stringify(ev, null, 2) }], details: ev };
				}
				if (!params.check_id?.trim()) throw new Error("check_id is required");
				if (params.action === "start") {
					const started = beginVerificationCheck(config.project_cwd, params.check_id.trim(), params.scope);
					pendingChecks.set(params.check_id.trim(), started);
					return {
						content: [{ type: "text", text: `Started verification check "${started.check_id}" (${started.scope_kind} scope, ${Object.keys(started.before_snapshot.files).length} files snapshotted).` }],
						details: { status: "started", check_id: started.check_id, scope_kind: started.scope_kind, files: Object.keys(started.before_snapshot.files).length },
					};
				}
				if (params.action === "finish") {
					if (!params.result) throw new Error("result is required for action=\"finish\"");
					const started = pendingChecks.get(params.check_id.trim());
					if (!started) throw new Error(`No started verification check found for "${params.check_id}"`);
					pendingChecks.delete(params.check_id.trim());
					const finished = finishVerificationCheck(config.session_dir, identity, started, {
						result: params.result,
						detail: params.detail,
						name: params.name,
					}, activeKey(config));
					return {
						content: [{ type: "text", text: `Verification "${finished.record.check_id}" recorded: result=${finished.record.result}, applicability=${finished.applicability}${finished.reason ? ` (${finished.reason})` : ""}.` }],
						details: finished,
					};
				}
				if (params.action === "run") {
					if (config.tools.length > 0 && !config.tools.includes("bash")) {
						throw new Error("Verification command execution requires bash tool permission");
					}
					if (!params.command?.trim()) throw new Error("command is required for action=\"run\"");
					const ran = await runVerificationCommand({
						sessionDir: config.session_dir,
						projectCwd: config.project_cwd,
						identity,
						recordKey: activeKey(config),
						checkId: params.check_id.trim(),
						command: params.command,
						scope: params.scope,
						name: params.name,
					});
					return {
						content: [{ type: "text", text: `Verification "${ran.record.check_id}" ran: result=${ran.record.result}, applicability=${ran.applicability}${ran.reason ? ` (${ran.reason})` : ""}.` }],
						details: ran,
					};
				}
				throw new Error(`Unsupported verification action: ${String(params.action)}`);
			} catch (error) {
				return { isError: true, content: [{ type: "text", text: errorMessage(error) }], details: { status: "error", error: errorMessage(error) } };
			}
		},
	});

	pi.on("agent_before_settle" as any, async (event: any, ctx: any) => {
		if (!config || !released || completed || completing || completionRequested || holdForAttention || !started || !admitted) return;
		if (event?.outcome !== "completed") return;
		const cancel = readCancellation();
		if (cancel.error) { failClosedCancelError(cancel.error, ctx); return; }
		if (cancel.cancelled) return;
		if (checkAndApplyFailFast(ctx)) return;
		const attemptKeyId = activeKey(config);
		if (completionReminderAttempt === attemptKeyId) return;
		completionReminderAttempt = attemptKeyId;
		const attemptLabel = config.attempt_id ?? config.instance_id;
		const loop = ownLoop(config);
		const revisionNote = loop && attemptNumber(config.attempt_id) > 1
			? ` Earlier attempts and earlier bootstrap_complete calls in this conversation do NOT complete ${attemptLabel}.`
			: "";
		return {
			entries: [
				...(Array.isArray(event?.entries) ? event.entries : []),
				{
					type: "custom_message",
					customType: "bootstrap-completion-reminder",
					content: `Attempt ${attemptLabel} is still active and has not recorded a result via bootstrap_complete.${revisionNote} ` +
						`Do not redo work you already completed in this attempt; finish any remaining work for ${attemptLabel} and call bootstrap_complete with your structured result. Use partial if usable work was delivered but non-mandatory criteria are unmet, and failure if no usable result exists or a mandatory criterion failed.`,
					display: true,
				},
			],
			continue: true,
		};
	});

	// Pi can emit several low-level agent runs while retrying. Keep only the current run's
	// classified evidence in memory and never write a model failure before final settlement.
	const captureAssistant = (message: unknown) => {
		if (!config || !released || !started || !admitted || completed || failureRecorded || !message || typeof message !== "object") return;
		const assistant = message as { role?: string; content?: unknown; stopReason?: string; errorMessage?: unknown };
		if (assistant.role !== "assistant") return;
		const key = activeKey(config);
		if (failureTrace?.key !== key) failureTrace = { key };
		const text = Array.isArray(assistant.content) ? assistant.content
			.filter(block => block?.type === "text" && typeof block.text === "string")
			.map(block => block.text).join("\n").trim() : "";
		const paths = [config.project_cwd, config.session_dir];
		if (text) failureTrace.last_response = sanitizeOperatorText(text, 2048, paths);
		failureTrace.provider_error = assistant.stopReason === "error" && typeof assistant.errorMessage === "string"
			? sanitizeOperatorText(assistant.errorMessage, 1024, paths) : undefined;
	};
	pi.on("agent_start", () => {
		settledModelEvidence = undefined;
		if (failureTrace) delete failureTrace.provider_error;
	});
	pi.on("agent_end", event => {
		settledModelEvidence = undefined;
		if (!config || !released || !started || !admitted || completed || failureRecorded) return;
		for (const message of event.messages) captureAssistant(message);
		const cause = classifyModelFailure(event.messages);
		if (cause) settledModelEvidence = { key: activeKey(config), cause };
	});

	pi.on("agent_settled", async (event, ctx) => {
		const modelEvidence = settledModelEvidence;
		settledModelEvidence = undefined;
		const settledPreReleaseAbort = preReleaseAbortInFlight;
		preReleaseAbortInFlight = false;
		startingHandoffId = undefined;
		if (!config || !released) return;
		const settledConfig = config;
		const releaseSettledCheckoutObservation = () => {
			try {
				releaseCheckoutObservationAttempt({
					projectCwd: settledConfig.project_cwd, sessionDir: settledConfig.session_dir,
					runId: settledConfig.task_id, instanceId: settledConfig.instance_id,
					attemptId: settledConfig.attempt_id ?? settledConfig.instance_id,
				});
			} catch { /* cleanup can still reconcile the hold */ }
		};
		if (failureRecorded && holdForAttention && !completed) {
			releaseSettledCheckoutObservation();
			return;
		}
		if (completed) {
			releaseSettledCheckoutObservation();
			if (holdForAttention) deferredHandoffs.clear();
			const wake = deferredHandoffs.entries().next();
			if (!wake.done) {
				const [id, message] = wake.value;
				deferredHandoffs.delete(id);
				// Pi is idle at this boundary. The fresh start runs the same durable
				// admission checks as an idle Coms notification, including cancellation and finalization.
				pi.sendMessage(message, { deliverAs: "followUp", triggerTurn: true });
			} else if (settledPreReleaseAbort && ownLoop(config) && delivered && !holdForAttention) {
				admitPendingOffersOnRelease(ctx);
			}
			return;
		}
		const cancel = readCancellation();
		if (cancel.error) {
			failClosedCancelError(cancel.error, ctx);
			releaseSettledCheckoutObservation();
			return;
		}
		if (cancel.cancelled) {
			recordCancelled(cancel.reason ?? "Run or node cancelled", ctx, true);
			releaseSettledCheckoutObservation();
			return;
		}
		if (settledPreReleaseAbort && !started && !holdForAttention && !failureRecorded) {
			admitPendingOffersOnRelease(ctx);
			return;
		}
		if (!started || !admitted) return;
		// An earlier failure stands: a refused wake also settles without a result, and must not rewrite the reason.
		if (!failureRecorded) {
			const cause = !event.aborted && modelEvidence?.key === activeKey(config) ? modelEvidence.cause : undefined;
			if (cause) recordFailure(modelFailureLabel(cause), config, false, cause);
			else recordFailure(event.aborted ? "Worker was aborted before recording a result" : "Worker settled without calling bootstrap_complete");
		}
		releaseSettledCheckoutObservation();
		ctx.shutdown();
	});

	pi.on("session_shutdown", async (event) => {
		preReleaseAbortInFlight = false;
		deferredHandoffs.clear();
		stopTimers();
		const replaced = event.reason === "new" || event.reason === "resume" || event.reason === "fork";
		if (config && initialized && replaced) {
			// Whether an outcome was already on record BEFORE this teardown records one: a tool still running in a replaced session is not stopped by recording cancellation.
			let outcomeRecorded = completed || failureRecorded || !started;
			try { outcomeRecorded ||= existsSync(dispositionPath(config.session_dir, activeKey(config))); } catch { /* unknown stays false */ }
			try { atomicJson(detachedFile(config), { task_id: config.task_id, token: config.token, reason: event.reason, detached_at: new Date().toISOString(), outcome_recorded: outcomeRecorded }); } catch { /* cleanup may have removed session files */ }
		}
		if (!config || !initialized || completed || failureRecorded || event.reason === "reload") return;
		const cancel = readCancellation();
		if (cancel.error) {
			if (!existsSync(errorFile())) recordFailure(cancel.error, config, replaced && started);
			return;
		}
		if (cancel.cancelled) {
			recordCancelled(cancel.reason ?? "Run or node cancelled", { shutdown: () => {} }, false, config, replaced && started);
			return;
		}
		// Keep a more specific error written earlier (possibly by a previous instance before a reload).
		if (existsSync(errorFile())) return;
		recordFailure(
			replaced
				? `Worker session was replaced (/${event.reason}) before recording a result`
				: "Worker exited before recording a result",
			config,
			replaced && started,
		);
	});
}
