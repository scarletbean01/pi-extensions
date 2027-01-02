/**
 * Passive run observation: status projection, read-only reporting, direction
 * observation/routing/exhaustions, settlement observations, and steering discovery/projection.
 *
 * This module is strictly read-only: it never acquires run locks, never writes run or
 * coordination records, never repairs standalone manifests/loops, and never auto-cleans.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
	DEFAULT_LIVENESS_MS, diagnoseLiveness, graceRemainingMs, humanWaitStartedAt,
	readCancelRecordSafe, readOutcomeClaimSafe, readRunCancelRecordSafe, runCancelPath,
	type CancelIdentity, type LivenessState, type ProgressSnapshot,
} from "./cancellation.ts";
import { type LearnedConstraintsSummary } from "./constraints.ts";
import { type FactoryKnowledgeSummary } from "./knowledge.ts";
import {
	deriveNodeAttemptCountsFromIndex, readValidatedUpstreamIndex,
	type NodeAttemptCount, type RosterEntry,
} from "./contracts.ts";
import { verifyEvidence } from "./evidence.ts";
import {
	inspectFactoryReleaseState, isFactoryRequestId, isFactoryTaskId, ManagedManifestContradictionError,
	parseNormalizedFactoryManagedInfo, readAndValidateManagedManifest, verifyFactoryNonReleaseEvidence,
} from "./factory-evidence.ts";
import { readFactoryRunIndex } from "./factory-index.ts";
import {
	directionProcess, verifyBoundReviewPlan,
	type BoundDirectionDefinition, type DirectionReceiver, type DirectionRequestView,
	type DirectionRoutingView, type requestDecisionEvidence, type StoredRequest,
} from "./factory-requests.ts";
import { localExecutionRisks, observeSettlement, type LocalExecutionObservation, type SettlementInput, type SettlementObservations } from "./factory-settlement.ts";
import { executionState } from "./node-runner-scope.ts";
import {
	currentAttempt, describeHandoff, uncertainEscalationReason, uncertainNodeSuccessionReason, handoffClaimPath, handoffId, handoffOfferPath,
	hasAnyHandoffClaim, inputDigest, isLegacyClaim, parseHandoffClaim, reviewDeliveryClaimed, type HandoffView,
} from "./handoff.ts";
import { isLaunchOwnerAlive, readNodeSuccessions, successionOutcomeKey, successionRootInstances, successorExitedWithoutOutcome, type SuccessionRecord } from "./succession-store.ts";
import { assessRiskLane, laneAfterPath, laneRecordError, type RiskLaneAssessment } from "./lanes.ts";
import { riskLaneCooperationGroup } from "./checkout-observation.ts";
import type { RecordCache } from "./record-cache.ts";
import {
	aggregateRun, decideAdmission, deriveEdgeState, effectiveDependencyPolicy, executionFromResult,
	NOT_EXECUTED_STATES,
	type CauseRef, type DependencyPolicy, type EdgeState, type EvidenceStatus,
	type ExecutionState, type JoinPolicy, type RunOutcome,
} from "./outcomes.ts";
import {
	evaluateOwnershipDependencies, ownershipPath, parseOwnershipRecord, readFailFast,
	type OwnershipAdmissionRecord, type OwnershipStatus, type OwnershipWaitDetail,
} from "./ownership.ts";
import { resolveRunnerCapabilities } from "./node-runner-capabilities.ts";
import { resolveStubDelegateCapabilities } from "./delegate-stub.ts";
import { instanceForNode } from "./planning.ts";
import {
	attemptAuthorized, attemptClaimedOrStarted, attemptKey, attemptNumber, blockedReviewForwardEdge,
	fallbackAttemptNumber, fallbackMaxReviewAttempt, fallbackTriesOf, finalizedReviewRejection, finalizePath, reviewBudgetSummary, reviewFeedbackDestination, revisionSourceForAttempt,
	readEscalation, readFinalization, readLoopTransition, revisionCapacity, revisionExhaustionReason,
	revisionReserved, reviewLoopFor, reviewRoutes, reviewVerdict, type EscalationRecord, type ReviewLoop,
} from "./review-loop.ts";
import {
	buildLadderExhaustionView, definitionHasAnyLadder, hasBoundModelLadder,
	hasLadderCandidateInDir, readFallbackFailureNote, readLoopBuilderLadderEvidence, readSafeLadderEvidence,
} from "./ladder-exhaustion.ts";
import { isLadderExhaustionReason } from "./model-ladder.ts";
import { requireReviewedBuilderAttempt, reviewedBuilderAttempt, reviewAttemptForBuilder, reviewMemberAttempt, reviewMemberInputAttempt } from "./review-pairing.ts";
import {
	assertNoSymlinkPath, assertSimpleIdentifier, assertTaskId, commandProcessGroupPath,
	coordAnchorPath, coordMetaRecordDigest, dependencyPolicyOf, dispositionPath, errorMessage,
	expectationFor, expectedResultVersion, factoryRunPath, inboundEdgesOf, lockHeld, nodeLabel,
	outboundEdgesOf, parseCommandProcessGroupRecord, parseCompletion, parseCoordAnchor,
	parseDisposition, parseWorkerReady, pathEntryExists, processAlive, processGroupAlive,
	readCompletionUsage, readJson, readRegularJsonNoSymlink, readyPath, resultPath, SessionStore,
	type AgentLaunch, type BootstrapManifest, type BootstrapResult, type CommandEvidence,
	type CompletionUsageState, type Disposition, type FactoryManagedInfo, type NodeKind, type NotExecutedEntry,
	type ReportEntry, type ReportEscalationSummary, type ReportReviewHistory, type WorkerCompletion,
} from "./session-store.ts";
import {
	validateStructuredReviewResult,
} from "./structured-review.ts";
import { suspicionsForLoop } from "./non-convergence.ts";
import {
	LAUNCH_PANE_STATES, MissingSteeringSessionError, projectSteeringNotes, readSteeringRecords,
	resolveNodeSteerability, scrubSteeringNoteText, STEERING_DISPLAY_MAX_CHARS,
	summarizeSteeringProjection,
	type ProjectedSteeringNote, type SteerableNodeMode, type SteeringNodeState,
	type SteeringProjection, type SteeringRunContext,
} from "./steering.ts";
import {
	evaluateNodeVerification, verificationPath, verificationRecordError,
	type RepoSnapshot, type SnapshotFileCacheEntry, type SnapshotOptions, type VerificationEvaluation,
} from "./verification.ts";
import {
	applyIntraRunConcurrencyAttribution, readWriteScopeBeforeSafe, readWriteScopeRecordSafe,
	writeScopeModeOf, type WriteScopeAssessment,
} from "./write-scope.ts";
import type { DelegateEvidence } from "./delegate-evidence.ts";
import { projectFailureTrace, type FailureTrace } from "./failure-trace.ts";
import { modelFailureLabel, readModelFailureCause, type ModelFailureCause } from "./model-failure.ts";
import { activeClaimedRevisionAttempt, collectLadderAttempts, isParkedBuilderUnavailable, loopAllowsStandingPartial, readBuilderReviewOutcome, readLadderCommitError, readRootWorkerConfigSafe, resolveLadderNodeSpeaker, runAttemptBudgetInfo } from "./ladder-state.ts";
import { ladderFinalPath, readLadderFinal, resolveBuilderAttemptRecord, resolveLadderAttemptRecord, type LadderFinalRecord } from "./ladder-speaker.ts";
import { appendFallbackToLadderHistory, buildLadderReportHistory, classifyAttemptOutcome, decideLadderStep, skippedLadderRungs, slotForNextAttempt, summarizeLadder, type LadderAttemptRecord, type ReportLadderHistory } from "./model-ladder.ts";

/** One agent's observable state, derived from durable files only (never from Herdr idle status). */
export interface AgentState extends FailureTrace {
	kind?: NodeKind;
	command?: string;
	args?: string[];
	working_directory?: string;
	command_evidence?: CommandEvidence;
	delegate_evidence?: DelegateEvidence;
	/** Paths of the result's artifacts, kept only to redact them from runner errors. Not shown. */
	artifact_paths?: string[];
	model_failure_cause?: ModelFailureCause;
	/** Current model for a ladder node (derived from durable records via `model-ladder.ts`). */
	current_model?: string;
	ladder_rung?: number;
	ladder_total_rungs?: number;
	ladder_try?: number;
	ladder_rung_tries?: number;
	waiting_for_next_agent?: boolean;
	checkout_wait_since?: number;
	checkout_wait_reason?: string;
	ladder_attempts?: LadderAttemptRecord[];
	ladder_final?: LadderFinalRecord;
	ladder_final_has_result?: boolean;
	ladder_final_result_error?: string;
	ladder_history?: ReportLadderHistory;
	node_id: string;
	persona_name: string;
	attempt_id?: string;
	attempt_limit?: number;
	last_verdict?: string;
	risk_lane?: RiskLaneAssessment;
	parked?: boolean;
	finalized?: boolean;
	finalized_by?: string;
	unreviewed_attempts?: Array<{ attempt_id: string; state: ExecutionState; summary: string; result_path: string }>;
	instance_id: string;
	tab_id?: string;
	state: "pending" | "waiting" | "working" | "done" | "error" | "closed";
	/** How this node's dependency on its predecessor is gated (absent for a node without one). */
	dependency_policy?: DependencyPolicy;
	/** Launch/resource state: whether the node's tab exists and was released. Independent of what the node did (`execution`). */
	resource: AgentLaunch["status"];
	/** Where the node is in its execution, from its durable records only. */
	execution: ExecutionState;
	/** Why a node is blocked (the direct cause first, then the original ones) or needs attention. */
	execution_causes: CauseRef[];
	execution_reason?: string;
	/** Handoff for a single inbound edge. Joins use handoffs_in instead. */
	handoff?: HandoffView;
	/** Handoff for a single forward edge. Fan-out and feedback use handoffs_out. */
	handoff_out?: HandoffView;
	/** Graph forward handoffs and decision feedback handoffs, keyed by destination instance_id. */
	handoffs_out?: Record<string, HandoffView>;
	/** Join handoffs into this node in a graph run, keyed by source instance_id. */
	handoffs_in?: Record<string, HandoffView>;
	/** Join policy when this node has multiple inbound edges. */
	join_policy?: JoinPolicy;
	/** Derived inbound edge states keyed by source node_id. */
	edge_states?: Record<string, EdgeState>;
	/** Evidence for the checks this node is required to pass, judged against the project as it is now: passing, missing, unverified, stale or failed. */
	evidence?: Array<{ check: string; status: EvidenceStatus }>;
	result_status?: BootstrapResult["status"];
	summary?: string;
	delivery?: WorkerCompletion["delivery"];
	heartbeat_age_ms?: number;
	/** Time since the worker's last model/tool activity; a live heartbeat with stale activity suggests a stall. */
	activity_age_ms?: number;
	/** Liveness diagnosis (separate from execution state and running-task duration). */
	liveness?: LivenessState;
	wait_reason?: "human" | "upstream_human" | "dependency";
	/** Running duration since the node was admitted, excluding human waits. */
	elapsed_ms?: number;
	task_timeout_ms?: number;
	deadline_exceeded?: boolean;
	/** Per-node counts from the durable steering projection. */
	pending_steering?: number;
	consumed_steering?: number;
	/** Durable cancellation requested while in-flight work is still settling. */
	cancelling?: boolean;
	/** The node reads as cancelled only because a cancel record exists and the worker looks idle or gone; no worker disposition or claim proves it stopped. */
	cancel_inferred?: boolean;
	/** Liveness of the worker process from its own ready record, read even when its pane is closed: alive, positively exited, or unknown (no readable ready record). */
	process_state?: "alive" | "exited" | "unknown";
	/** The last readable heartbeat said "working" and was not stale. A positive liveness fact, kept apart from pane state. */
	recent_working_heartbeat?: boolean;
	cancel_requested_at?: string;
	grace_remaining_ms?: number;
	force_close_allowed?: boolean;
	verification?: VerificationEvaluation[];
	read_paths?: string[];
	write_paths?: string[];
	ownership_wait_for?: string[];
	ownership_status?: OwnershipStatus;
	ownership_waiting_on?: OwnershipWaitDetail[];
	write_scope?: WriteScopeAssessment;
	usage?: CompletionUsageState;
	error?: string;
}

/** Read-only report of a factory-managed run. `complete` is true only when every node's outcome is recorded and nothing is pending or in error. */
export interface ReadOnlyReport {
	read_only: true;
	complete: boolean;
	/** Why the report is incomplete or uncertain: pending nodes, delivery or worker errors, missing results, a run in error. Empty when complete. */
	issues: string[];
	run_status: BootstrapManifest["status"];
	phase: string;
	/** The run's own outcome (from every node), never recomputed from the entries that have results. */
	outcome: RunOutcome;
	escalation?: ReportEscalationSummary;
	agents: AgentState[];
	results: ReportEntry[];
	/** Nodes with neither a recorded result nor a not-executed record. */
	unreported: Array<{ node_id: string; agent_name: string; execution: string; reason?: string }>;
	/** Report-only per-node attempt and rollback counts derived from upstream-index.json. */
	node_counts?: NodeAttemptCount[];
	learned_constraints?: LearnedConstraintsSummary;
	factory_knowledge?: FactoryKnowledgeSummary;
	steering?: SteeringProjection;
	manifest: BootstrapManifest;
}

export interface RunStatus {
	manifest: BootstrapManifest;
	results: BootstrapResult[];
	pending: string[];
	delivery_errors: string[];
	worker_errors: string[];
	agents: AgentState[];
	outcome: RunOutcome;
	escalation?: ReportEscalationSummary;
	steering?: SteeringProjection;
	cleanup_wait_reason?: string;
}

export interface StatusOptions {
	/**
	 * Compare saved check and lane records with the checkout, for status text and reports shown to a user or agent.
	 * Without it `verification`, `evidence` and `risk_lane` are left out, and unreadable records are still reported.
	 */
	assessCheckout?: boolean;
}

export interface ObservationDeps {
	store: SessionStore;
	now: () => number;
	defaultCoordinationPath: () => string;
	snapshotFileHashCache: Map<string, SnapshotFileCacheEntry>;
	recordCache?: RecordCache;
	env?: NodeJS.ProcessEnv;
	/** Optional hook so steering queries can route through `BootstrapService.status` under passive observation mode. */
	readPassiveStatusForSteering?: (taskId: string, cwd?: string) => RunStatus;
}

/** Optional repair hooks supplied ONLY by `repair-cleanup.ts` for standalone compatibility status reads. */
export interface StandaloneStatusRepair {
	finalizeDeadFeedbackLoop(params: {
		manifest: BootstrapManifest;
		loop: ReviewLoop;
		attemptNum: number;
		reason: string;
	}): ReturnType<typeof readFinalization>;
	settleDeadLoopMember(params: {
		manifest: BootstrapManifest;
		loop: ReviewLoop;
		entry: AgentLaunch;
		attemptNum: number;
		author: string;
		nowIso: string;
	}): boolean;
	persistBlockedDisposition(params: {
		manifest: BootstrapManifest;
		entry: AgentLaunch;
		key: string;
		attemptId: string | undefined;
		reason: string;
		causes: CauseRef[];
		nowIso: string;
	}): void;
}

/** Select agents by stable identity: instance ID or node ID first, then a persona name only when it names exactly one agent node. */
export function selectAgents(entries: AgentLaunch[], selector: string): AgentLaunch[] {
	const wanted = selector.trim().toLowerCase();
	const byIdentity = entries.filter(entry => entry.instance_id === wanted || entry.node_id.toLowerCase() === wanted);
	if (byIdentity.length > 1) throw new Error(`Ambiguous agent selector "${selector}": it matches ${byIdentity.map(entry => `${entry.node_id} (${entry.instance_id})`).join(", ")}. Use an instance ID`);
	if (byIdentity.length === 1) return byIdentity;
	const byPersona = entries.filter(entry => entry.kind !== "command" && entry.persona_name.toLowerCase() === wanted);
	if (byPersona.length > 1) throw new Error(`Ambiguous agent selector "${selector}": persona ${byPersona[0].persona_name} is used by nodes ${byPersona.map(entry => `${entry.node_id} (${entry.instance_id})`).join(", ")}. Select by node ID or instance ID`);
	return byPersona;
}

/** The node a reported result belongs to, or undefined when it names none. A persona shared by several nodes needs a node_id. */
export function resultNode(
	entries: AgentLaunch[],
	result: { node_id?: string; agent_name?: string },
	reviewPlan?: BootstrapManifest["review_plan"],
): AgentLaunch | undefined {
	if (result.node_id !== undefined) {
		const entry = entries.find(entry => entry.node_id.toLowerCase() === result.node_id!.trim().toLowerCase());
		if (entry && entry.kind !== "command" && result.agent_name !== undefined &&
			result.agent_name.toLowerCase() !== entry.persona_name.toLowerCase()) {
			const loop = reviewLoopFor(reviewPlan, entry.instance_id);
			const fallbackMatches = Boolean(
				loop?.target === entry.instance_id &&
				loop.fallback?.persona &&
				result.agent_name.toLowerCase() === loop.fallback.persona.toLowerCase(),
			);
			if (!fallbackMatches) {
				throw new Error(`Result for node ${entry.node_id} names persona ${result.agent_name}, but that node runs ${entry.persona_name}`);
			}
		}
		return entry;
	}
	if (result.agent_name === undefined) throw new Error("Each result needs a node_id (or an agent_name that names exactly one node)");
	const matches = entries.filter(entry => entry.kind !== "command" && entry.persona_name.toLowerCase() === result.agent_name!.trim().toLowerCase());
	if (matches.length > 1) throw new Error(`Result names persona ${result.agent_name}, which is used by nodes ${matches.map(entry => entry.node_id).join(", ")}; supply node_id`);
	return matches[0];
}

/** A detach marker counts as suspected detached work unless the worker's own outcome was already on record when it detached. */
export function detachedWithoutOutcome(sessionDir: string, agent: { instance_id: string }): boolean {
	const path = join(sessionDir, `${agent.instance_id}.detached.json`);
	if (!existsSync(path)) return false;
	try { return readJson<{ outcome_recorded?: unknown }>(path).outcome_recorded !== true; } catch { return true; }
}

/** Instance ids whose ready record is readable and whose process is alive, found without reading the run manifest. */
export function liveWorkersIn(sessionDir: string): string[] {
	let names: string[];
	try { names = readdirSync(sessionDir); } catch { return []; }
	const live: string[] = [];
	for (const name of names.filter(item => item.endsWith(".ready.json"))) {
		try { if (processAlive(parseWorkerReady(readJson<unknown>(join(sessionDir, name))))) live.push(name.slice(0, -".ready.json".length)); } catch { /* unreadable ready record: liveness unknown, not risk */ }
	}
	return live;
}

export function readCoordManagedRun(coordPath: string, query: { taskId?: string; requestIdDigest?: string }): { found: boolean; corrupt?: string } {
	const anchorPath = coordAnchorPath(coordPath);
	let db: DatabaseSync | undefined;
	try {
		assertNoSymlinkPath(coordPath);
		if (!existsSync(coordPath)) {
			if (!existsSync(anchorPath)) return { found: false };
			assertNoSymlinkPath(anchorPath);
			const anchor = parseCoordAnchor(readJson<unknown>(anchorPath));
			if (anchor.state === "committed") {
				return { found: false, corrupt: "Factory coordination database missing despite continuity anchor" };
			}
			return { found: false };
		}
		db = new DatabaseSync(coordPath);
		db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON; BEGIN");
		const version = db.prepare("PRAGMA user_version").get()?.user_version;
		if (version === 0) {
			if (existsSync(anchorPath)) {
				assertNoSymlinkPath(anchorPath);
				const anchor = parseCoordAnchor(readJson<unknown>(anchorPath));
				if (anchor.state === "committed") {
					return { found: false, corrupt: "Factory coordination database reset despite continuity anchor" };
				}
			}
			return { found: false };
		}
		if (version !== 1 && version !== 2) return { found: false, corrupt: `Unsupported factory coordination version ${version}` };
		const hasMeta = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'coord_meta'").get());
		const hasManaged = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'managed_runs'").get());
		if (!hasMeta || !hasManaged) return { found: false, corrupt: "Factory coordination storage missing required tables" };
		if (!existsSync(anchorPath)) return { found: false, corrupt: "Factory coordination continuity anchor is missing" };
		assertNoSymlinkPath(anchorPath);
		const anchor = parseCoordAnchor(readJson<unknown>(anchorPath));
		const meta = db.prepare("SELECT id, anchor_id, created_at, record_digest FROM coord_meta WHERE id = 1").get() as
			| { id: number; anchor_id: string; created_at: string; record_digest: string }
			| undefined;
		if (!meta || coordMetaRecordDigest(meta.id, meta.anchor_id, meta.created_at) !== meta.record_digest || meta.anchor_id !== anchor.anchor_id) {
			return { found: false, corrupt: "Factory coordination continuity anchor mismatch" };
		}
		if (query.taskId) {
			const row = db.prepare("SELECT task_id FROM managed_runs WHERE task_id = ?").get(query.taskId);
			if (row) return { found: true };
		}
		if (query.requestIdDigest) {
			const row = db.prepare("SELECT task_id FROM managed_runs WHERE request_id_digest = ?").get(query.requestIdDigest);
			if (row) return { found: true };
		}
		return { found: false };
	} catch (error) {
		return { found: false, corrupt: errorMessage(error) };
	} finally {
		if (db) {
			try { db.close(); } catch { /* ignore cleanup error */ }
		}
	}
}

/** Raw, read-only evidence for factory non-release policy; status observations are not proof. */
export function validateFactoryNonReleaseEvidence(taskId: string, expectedMeta: FactoryManagedInfo): void {
	verifyFactoryNonReleaseEvidence(taskId, expectedMeta);
}

/**
 * Verify same-session pre-release non-release evidence: `validateFactoryNonReleaseEvidence` passes,
 * both manifests record a pre-release error/cancel, a valid matching `abort.json` is present,
 * and every launched node that acknowledged readiness has exited without leaving any command pgid
 * or result record (nodes that never wrote `ready.json` are not tracked by PID; release is impossible
 * because the durable SQLite fence is closed).
 */
export function validateFactoryPreReleaseAbortAndExit(taskId: string, expectedMeta: FactoryManagedInfo): { ok: true } | { ok: false; reason: string } {
	try {
		validateFactoryNonReleaseEvidence(taskId, expectedMeta);
		const meta = parseNormalizedFactoryManagedInfo(expectedMeta, "expected factory non-release identity");
		const sessionDir = join(meta.canonical_checkout, ".pi", "agent-sessions", taskId);
		const indexRoot = readFactoryRunIndex(taskId, meta);
		const indexed = readAndValidateManagedManifest({
			manifestPath: join(indexRoot, `${taskId}.json`),
			taskId,
			expectedSessionDir: sessionDir,
			expectedMeta: meta,
			sourceLabel: "indexed manifest",
		});
		const local = readAndValidateManagedManifest({
			manifestPath: join(sessionDir, "manifest.json"),
			taskId,
			expectedSessionDir: sessionDir,
			expectedMeta: meta,
			expectedToken: indexed.token,
			sourceLabel: "run manifest.json",
		});
		for (const [label, manifest] of [["indexed manifest", indexed], ["run manifest.json", local]] as const) {
			if (manifest.status !== "error" || (manifest.phase !== "failed" && manifest.phase !== "cancelled")) {
				return { ok: false, reason: `${label} has status "${manifest.status}" / phase "${manifest.phase}", expected pre-release error` };
			}
		}
		const abortPath = join(sessionDir, "abort.json");
		if (!pathEntryExists(abortPath)) {
			return { ok: false, reason: "abort.json marker is missing" };
		}
		const abort = readRegularJsonNoSymlink<{ task_id?: unknown; token?: unknown; error?: unknown }>(abortPath, "abort.json");
		if (abort.task_id !== taskId || abort.token !== local.token || typeof abort.error !== "string" || !abort.error.trim()) {
			return { ok: false, reason: "abort.json marker identity or error is invalid" };
		}
		for (const entry of local.pane_manifest) {
			const rPath = readyPath(sessionDir, entry.instance_id);
			if (pathEntryExists(rPath)) {
				const rawReady = readRegularJsonNoSymlink<unknown>(rPath, `${entry.instance_id}.ready.json`);
				const ready = parseWorkerReady(rawReady);
				if (ready.task_id !== taskId || ready.token !== local.token || ready.instance_id !== entry.instance_id) {
					return { ok: false, reason: `ready record identity mismatch for ${nodeLabel(entry)}` };
				}
				if (processAlive(ready)) {
					return { ok: false, reason: `launched node ${nodeLabel(entry)} (pid ${ready.pid}) is still running` };
				}
			}
			const keys = new Set([entry.attempt_id, entry.instance_id].filter((k): k is string => Boolean(k)));
			for (const key of keys) {
				if (pathEntryExists(commandProcessGroupPath(sessionDir, key))) {
					return { ok: false, reason: `unexpected command process-group record exists for ${nodeLabel(entry)}` };
				}
				if (pathEntryExists(resultPath(sessionDir, key))) {
					return { ok: false, reason: `unexpected result record exists for ${nodeLabel(entry)}` };
				}
			}
		}
		return { ok: true };
	} catch (error) {
		return { ok: false, reason: errorMessage(error) };
	}
}

export function isFactoryManagedRun(
	deps: Pick<ObservationDeps, "store" | "defaultCoordinationPath">,
	taskId: string,
	cwd?: string,
	loadedManifest?: BootstrapManifest,
): boolean {
	if (isFactoryTaskId(taskId)) return true;
	let manifest = loadedManifest;
	if (!manifest) {
		try { manifest = deps.store.load(taskId, cwd, true); } catch { /* inspect sidecars directly */ }
	}
	if (manifest?.factory_managed !== undefined) return true;
	const candidates: string[] = [
		join(deps.store.indexRoot, `${taskId}.json`),
		deps.store.factoryRunIndexPath(taskId),
	];
	const sessionDir = manifest?.session_dir ?? (cwd ? join(resolve(cwd), ".pi", "agent-sessions", taskId) : undefined);
	if (sessionDir) {
		candidates.push(join(sessionDir, "manifest.json"), factoryRunPath(sessionDir));
	}
	const coordPaths = new Set<string>([deps.defaultCoordinationPath()]);
	for (const candidate of candidates) {
		if (!existsSync(candidate)) continue;
		const isFactorySidecar = candidate.endsWith("factory-run.json") || candidate.includes(`${sep}factory-runs${sep}`);
		if (isFactorySidecar) return true;
		try {
			const raw = readJson<Record<string, unknown>>(candidate);
			if (raw?.factory_managed !== undefined) return true;
		} catch {
			// Ignore unreadable non-sidecar manifest candidates here so remaining candidates/coord DB are still checked.
		}
	}
	for (const coordPath of coordPaths) {
		if (readCoordManagedRun(coordPath, { taskId }).found) return true;
	}
	return false;
}

export function assertNotFactoryRequestId(
	deps: Pick<ObservationDeps, "store" | "defaultCoordinationPath">,
	requestId: string,
): void {
	if (isFactoryRequestId(requestId)) {
		throw new Error(`Refusing direct bootstrap_generate of factory-managed request_id "${requestId}"`);
	}
	const requestDigest = createHash("sha256").update(requestId).digest("hex");
	const requestPath = join(deps.store.indexRoot, `request-${requestDigest}.json`);
	if (existsSync(requestPath)) {
		let existing: { task_id?: unknown; factory_managed?: unknown } | undefined;
		try { existing = readJson<{ task_id?: unknown; factory_managed?: unknown }>(requestPath); }
		catch { throw new Error("Unreadable request reservation record"); }
		if (existing?.factory_managed !== undefined || (typeof existing?.task_id === "string" && isFactoryManagedRun(deps, existing.task_id))) {
			throw new Error(`Refusing direct bootstrap_generate replay of factory-managed request_id "${requestId}"`);
		}
	}
	const coordCheck = readCoordManagedRun(deps.defaultCoordinationPath(), { requestIdDigest: requestDigest });
	if (coordCheck.found) {
		throw new Error(`Refusing direct bootstrap_generate replay of factory-managed request_id "${requestId}" across state roots`);
	}
}

export function assertSafeManagedFallbackManifest(
	deps: Pick<ObservationDeps, "store" | "defaultCoordinationPath">,
	taskId: string,
	cwd?: string,
): void {
	if (!cwd || existsSync(join(deps.store.indexRoot, `${taskId}.json`))) return;
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const safeEntryExists = (p: string): boolean => {
		try { return pathEntryExists(p); }
		catch { return true; }
	};
	const managed = isFactoryTaskId(taskId)
		|| safeEntryExists(factoryRunPath(sessionDir))
		|| safeEntryExists(deps.store.factoryRunIndexPath(taskId))
		|| readCoordManagedRun(deps.defaultCoordinationPath(), { taskId }).found;
	if (!managed) return;
	const localManifestPath = join(sessionDir, "manifest.json");
	let exists = false;
	try {
		assertNoSymlinkPath(localManifestPath);
		exists = pathEntryExists(localManifestPath);
	} catch (error) {
		throw new ManagedManifestContradictionError(`Unable to inspect run manifest.json: ${errorMessage(error)}`);
	}
	if (!exists) return;
	try {
		readRegularJsonNoSymlink<unknown>(localManifestPath, "run manifest.json");
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new ManagedManifestContradictionError("Malformed JSON in run manifest.json");
		}
		throw new ManagedManifestContradictionError(errorMessage(error));
	}
}

export function cancelIdentity(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	attemptId = manifest.review_plan ? undefined : entry.attempt_id,
): CancelIdentity {
	return {
		run_id: manifest.task_id,
		node_id: entry.node_id,
		persona_name: entry.persona_name,
		...(attemptId !== undefined ? { attempt_id: attemptId } : {}),
		instance_id: entry.instance_id,
	};
}

/** Read-only derivation of an interrupted standalone launching manifest from durable markers. Never writes. */
export function observeStandaloneLaunching(indexRoot: string, manifest: BootstrapManifest): BootstrapManifest {
	if (manifest.status !== "launching") return manifest;
	if (lockHeld(join(indexRoot, manifest.task_id))) return manifest; // a live launch is in progress
	const available = !manifest.session_dir_removed;
	let released = false;
	try {
		const release = available ? readJson<{ task_id: string; token: string }>(join(manifest.session_dir, "release.json")) : undefined;
		released = release?.task_id === manifest.task_id && release.token === manifest.token;
	} catch { /* no release marker */ }
	manifest.reconciled = true;
	if (released) {
		for (const entry of manifest.pane_manifest) if (entry.status !== "closed") entry.status = "released";
		manifest.status = "applied";
		manifest.phase = "released";
		manifest.error = "Launcher was interrupted after work was released; state reconciled from release marker";
	} else {
		manifest.error = `Launcher was interrupted before work was released (last phase: ${manifest.phase}); partial tabs need bootstrap_cleanup`;
		manifest.status = "error";
		manifest.phase = "interrupted";
	}
	return manifest;
}

/** The single read-only evidence check behind a factory-managed run's observed state and its verified version binding. */
export function managedReleaseCheck(
	store: SessionStore,
	manifest: BootstrapManifest,
): ReturnType<typeof inspectFactoryReleaseState> {
	return inspectFactoryReleaseState({
		taskId: manifest.task_id,
		token: manifest.token,
		sessionDir: manifest.session_dir,
		sessionDirRemoved: manifest.session_dir_removed,
		primaryMeta: manifest.factory_managed,
		indexRunPath: store.factoryRunIndexPath(manifest.task_id),
	});
}

/**
 * The factory binding of a managed run that its own evidence verifies: run-local manifest, sidecar and index agree with the claimed identity and the
 * durable attempt and input records record the same bound version. Read-only. The claimed manifest is never proof by itself, so `undefined` means the
 * claimed factory, version and state database are unverified and must not be followed or presented as definitive.
 */
export function verifiedFactoryBinding(
	store: SessionStore,
	manifest: BootstrapManifest,
): { factory_id: string; bound_version: string; state_db_path: string } | undefined {
	if (manifest.factory_managed === undefined) return undefined;
	return managedReleaseCheck(store, manifest).verified_binding;
}

export function observeManagedManifest(store: SessionStore, manifest: BootstrapManifest): BootstrapManifest {
	const observed: BootstrapManifest = {
		...manifest,
		pane_manifest: manifest.pane_manifest.map(entry => ({ ...entry })),
	};
	const activeLaunch = observed.status === "launching" && lockHeld(join(store.indexRoot, observed.task_id));
	const check = managedReleaseCheck(store, observed);
	if (observed.status === "launching") {
		if (activeLaunch) {
			const validActiveState = !observed.session_dir_removed && (
				check.kind === "held"
				|| check.kind === "released"
				|| (check.kind === "uncertain" && check.marker_publication_pending === true)
			);
			if (validActiveState) {
				return observed;
			}
			observed.status = "error";
			observed.phase = "uncertain";
			observed.error = `Factory release state is uncertain: ${
				observed.session_dir_removed
					? "Contradictory session_dir_removed flag during active factory launch"
					: (check.reason ?? "contradictory or incomplete durable evidence")
			} (inspect via /factory inspect)`;
			return observed;
		}
		observed.reconciled = true;
		if (check.kind === "released") {
			for (const entry of observed.pane_manifest) if (entry.status !== "closed") entry.status = "released";
			observed.status = "applied";
			observed.phase = "released";
			observed.error = "Launcher was interrupted after work was released; state reconciled from factory and release evidence";
		} else if (check.kind === "held" || check.kind === "historical_non_release") {
			observed.status = "error";
			observed.phase = "held";
			observed.error = check.attempt_state === "failed_before_release"
				? "Factory launch failed before release authorization; capacity holds remain active (inspect via /factory inspect)"
				: "Factory launch was interrupted before release authorization; capacity holds remain active (inspect via /factory inspect)";
		} else {
			observed.status = "error";
			observed.phase = "uncertain";
			observed.error = `Factory release state is uncertain: ${check.reason ?? "contradictory or incomplete durable evidence"} (inspect via /factory inspect)`;
		}
		return observed;
	}
	if (observed.status === "applied") {
		if (check.kind !== "released") {
			observed.status = "error";
			observed.phase = "uncertain";
			observed.error = `Factory release state is uncertain: ${check.reason ?? "durable factory release proof is inconsistent"} (inspect via /factory inspect)`;
		}
		return observed;
	}
	if (observed.status === "error") {
		if (check.kind === "held" || check.kind === "historical_non_release") {
			if (observed.phase === "interrupted") {
				observed.phase = "held";
				observed.error = "Factory launch was interrupted before release authorization; capacity holds remain active (inspect via /factory inspect)";
			}
			return observed;
		}
		observed.status = "error";
		observed.phase = "uncertain";
		observed.error = `Factory release state is uncertain: ${check.reason ?? "persisted error manifest contradicts durable factory release evidence"} (inspect via /factory inspect)`;
		return observed;
	}
	if (observed.status === "cleaned") {
		observed.status = "error";
		observed.phase = "uncertain";
		observed.error = `Factory release state is uncertain: invalid cleaned status on factory-managed run${check.reason ? ` (${check.reason})` : ""} (inspect via /factory inspect)`;
		return observed;
	}
	return observed;
}

/**
 * Read-only manifest observation shared by status, recover(inspect), list, and graph uses.
 * Standalone runs keep marker-only observation; factory-managed runs verify durable
 * factory/coordination SQLite proof and release.json without ever mutating state.
 */
export function observeManifest(
	deps: Pick<ObservationDeps, "store" | "defaultCoordinationPath">,
	manifest: BootstrapManifest,
): BootstrapManifest {
	if (!isFactoryManagedRun(deps, manifest.task_id, manifest.project_cwd, manifest)) {
		return observeStandaloneLaunching(deps.store.indexRoot, manifest);
	}
	return observeManagedManifest(deps.store, manifest);
}

export function decisionAttemptRiskLane(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	number: number,
	liveIfNoAfterSnapshot: boolean,
	fileHashCache?: Map<string, SnapshotFileCacheEntry>,
): RiskLaneAssessment | undefined {
	const params = riskLaneParams(manifest, entry, number, liveIfNoAfterSnapshot, fileHashCache);
	return params && assessRiskLane(params);
}

function riskLaneParams(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	number: number,
	liveIfNoAfterSnapshot: boolean,
	fileHashCache?: Map<string, SnapshotFileCacheEntry>,
): Parameters<typeof assessRiskLane>[0] | undefined {
	if (!manifest.lanes || manifest.session_dir_removed) return undefined;
	const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
	if (!loop || loop.reviewer !== entry.instance_id) return undefined;
	return {
		sessionDir: manifest.session_dir,
		runId: manifest.task_id,
		projectCwd: manifest.project_cwd,
		lanes: manifest.lanes,
		reviewerInstance: loop.reviewer,
		reviewerNodeId: entry.node_id,
		reviewPlan: manifest.review_plan,
		attempt: number,
		liveIfNoAfterSnapshot,
		...(fileHashCache ? { fileHashCache } : {}),
		cooperationGroup: riskLaneCooperationGroup({ task_id: manifest.task_id, instance_id: entry.instance_id, review_plan: manifest.review_plan }),
	};
}

export function readAttemptWriteScope(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	number: number,
	agentExecution?: ExecutionState,
): { assessment?: WriteScopeAssessment; error?: string } {
	if (manifest.session_dir_removed) return {};
	const key = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, number, Boolean(manifest.review_plan)).key;
	const allowed = entry.write_scope_paths ?? entry.write_paths ?? [];
	const mode = writeScopeModeOf(manifest);
	const rec = readWriteScopeRecordSafe(manifest.session_dir, key);
	if (rec.exists) {
		if (rec.error) {
			return {
				assessment: {
					version: 1,
					mode,
					status: "unknown",
					allowed_paths: allowed,
					changed_paths: [],
					violations: [],
					attributable: false,
					reason: rec.error,
					error: rec.error,
				},
				error: `${nodeLabel(entry)}: ${rec.error}`,
			};
		}
		return { assessment: rec.record!.assessment };
	}
	const before = readWriteScopeBeforeSafe(manifest.session_dir, key);
	if (!before.exists) return {};
	if (before.error) {
		return {
			assessment: {
				version: 1,
				mode,
				status: "unknown",
				allowed_paths: allowed,
				changed_paths: [],
				violations: [],
				attributable: false,
				reason: before.error,
				error: before.error,
			},
			error: `${nodeLabel(entry)}: ${before.error}`,
		};
	}
	if (agentExecution && agentExecution !== "running" && agentExecution !== "waiting" && agentExecution !== "pending") {
		return {
			assessment: {
				version: 1,
				mode,
				status: "unknown",
				allowed_paths: allowed,
				changed_paths: [],
				violations: [],
				attributable: false,
				reason: "After-attempt snapshot was not recorded",
			},
		};
	}
	return {};
}

/** Reports and status read the same attempt-scoped, identity-checked records. */
export function reviewAttempt(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	number: number,
	loop: ReviewLoop,
	{ lane = true }: { lane?: boolean } = {},
): ReportReviewHistory["attempts"][number] | undefined {
	const isFallbackAttempt = Boolean(loop.fallback?.instance_id && number === fallbackAttemptNumber(loop));
	const fallbackBuilder = isFallbackAttempt && entry.instance_id === loop.target
		? requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, number) : undefined;
	const resolvedBuilder = !fallbackBuilder
		? resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, number, Boolean(manifest.review_plan))
		: undefined;
	const actorInstance = fallbackBuilder?.instance ?? resolvedBuilder?.instance_id ?? entry.instance_id;
	const actorPersona = fallbackBuilder && actorInstance === loop.fallback?.instance_id ? loop.fallback.persona : entry.persona_name;
	const key = resolvedBuilder?.key ?? attemptKey(manifest.review_plan, actorInstance, fallbackBuilder?.attempt ?? number);
	const expected = { ...expectationFor(manifest, entry), instance_id: actorInstance, persona_name: actorPersona, attempt_id: key };
	const resultFile = resultPath(manifest.session_dir, key);
	if (existsSync(resultFile)) {
		let result: BootstrapResult;
		let completion: WorkerCompletion;
		let route: "approve" | "reject" | undefined;
		let findings: ReturnType<typeof validateStructuredReviewResult>;
		try {
			completion = parseCompletion(readJson<unknown>(resultFile), expected);
			({ result } = completion);
			route = entry.instance_id === loop.reviewer ? reviewVerdict(loop, result) : undefined;
			findings = entry.instance_id === loop.reviewer && loop.structured_review
				? validateStructuredReviewResult(loop, result, route)
				: undefined;
		} catch (error) { throw new Error(`${nodeLabel(entry)} attempt ${number}: ${errorMessage(error)}`); }
		const verdict = route && loop[route];
		const risk_lane = lane ? decisionAttemptRiskLane(manifest, entry, number, false) : undefined;
		const writeScope = readAttemptWriteScope(manifest, entry, number, executionFromResult(result.status).state);
		return {
			number,
			state: executionFromResult(result.status).state,
			summary: result.summary,
			...(isFallbackAttempt ? { escalation: true, persona_name: actorPersona } : {}),
			...(verdict ? { verdict } : {}),
			...(risk_lane ? { risk_lane } : {}),
			...(writeScope.assessment ? { write_scope: writeScope.assessment } : {}),
			usage: readCompletionUsage(completion, entry.kind),
			...(findings !== undefined ? { findings } : {}),
		};
	}
	const dispositionFile = dispositionPath(manifest.session_dir, key);
	if (existsSync(dispositionFile)) {
		try {
			const disposition = parseDisposition(readJson<unknown>(dispositionFile), expected);
			const risk_lane = lane ? decisionAttemptRiskLane(manifest, entry, number, false) : undefined;
			const writeScope = readAttemptWriteScope(manifest, entry, number, disposition.state);
			return {
				number,
				state: disposition.state,
				summary: disposition.reason,
				...(isFallbackAttempt ? { escalation: true, persona_name: actorPersona } : {}),
				...(risk_lane ? { risk_lane } : {}),
				...(writeScope.assessment ? { write_scope: writeScope.assessment } : {}),
			};
		} catch (error) { throw new Error(`${nodeLabel(entry)} attempt ${number}: ${errorMessage(error)}`); }
	}
}

export function readCancelledRejection(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	loop: ReviewLoop,
	attemptId: string,
	result: BootstrapResult,
	finalization?: ReturnType<typeof readFinalization>,
): Disposition | undefined {
	if (entry.instance_id !== loop.reviewer) return;
	const file = dispositionPath(manifest.session_dir, attemptId);
	if (!existsSync(file)) return;
	finalization ??= readFinalization(manifest.session_dir, manifest.task_id, loop, entry.instance_id, manifest.topology, manifest.version);
	const attemptNum = attemptNumber(attemptId);
	const logicalAttemptId = `${entry.instance_id}.${attemptNum}`;
	if (finalization?.finalized_by !== "dispatcher" ||
		(finalization.attempt_id !== attemptId && finalization.attempt_id !== logicalAttemptId) ||
		reviewVerdict(loop, result) !== "reject") return;
	const speaker = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, attemptNum, true);
	const disposition = parseDisposition(readJson<unknown>(file), { ...expectationFor(manifest, entry), instance_id: speaker.instance_id, attempt_id: attemptId });
	if (disposition.state === "cancelled") return disposition;
}

/** Resolve one agent's ownership status and surface any corrupt, foreign, or unsupported ownership record as an error. */
export function resolveAgentOwnershipStatus(params: {
	manifest: BootstrapManifest;
	entry: AgentLaunch;
	label: string;
	roster: Array<Pick<RosterEntry, "instance_id" | "node_id" | "persona_name" | "kind">>;
	completion: WorkerCompletion | undefined;
	disposition: Disposition | undefined;
	state: AgentState;
	workerErrors: string[];
	now: number;
	runLockHeld?: boolean;
}): void {
	const { manifest, entry, label, roster, completion, disposition, state, workerErrors, now, runLockHeld } = params;
	const ownFile = ownershipPath(manifest.session_dir, entry.instance_id);
	if (!entry.write_paths?.length && !entry.read_paths?.length && !entry.ownership_wait_for?.length && !existsSync(ownFile)) return;
	let ownRecord: OwnershipAdmissionRecord | undefined;
	if (existsSync(ownFile)) {
		try {
			ownRecord = parseOwnershipRecord(readJson<unknown>(ownFile), expectationFor(manifest, entry));
		} catch (error) {
			const message = `unusable ownership record: ${errorMessage(error)}`;
			state.error ??= message;
			workerErrors.push(`${label}: ${message}`);
		}
	}
	if ((completion && (!reviewLoopFor(manifest.review_plan, entry.instance_id) || !entry.write_paths?.length || state.finalized)) || (disposition && disposition.state !== "needs_attention")) {
		state.ownership_status = "released";
	} else if (entry.ownership_wait_for?.length && ownRecord?.state !== "admitted" && ownRecord?.state !== "released") {
		const evalOwn = evaluateOwnershipDependencies({
			sessionDir: manifest.session_dir,
			taskId: manifest.task_id,
			token: manifest.token,
			waitingFor: entry.ownership_wait_for,
			version: manifest.version,
			topology: manifest.topology,
			reviewPlan: manifest.review_plan,
			lanes: manifest.lanes,
			instanceId: entry.instance_id,
			roster,
			nowMs: now,
			runLockHeld,
		});
		if (!evalOwn.admitted) {
			state.ownership_waiting_on = evalOwn.waiting_on;
			state.ownership_status = evalOwn.waiting_on.some(w => w.status === "uncertain") ? "held_uncertain" : "waiting";
		} else if (ownRecord) {
			state.ownership_status = ownRecord.state;
		}
	} else if (ownRecord) {
		state.ownership_status = ownRecord.state;
	}
}

export function steeringProjection(
	manifest: BootstrapManifest,
	agents: AgentState[],
	outcome: RunOutcome,
): SteeringProjection | undefined {
	if (manifest.session_dir_removed) return { available: false, unavailable_reason: "session_dir_removed" };
	const cancelled = readRunCancelRecordSafe(manifest.session_dir, manifest.task_id);
	// observeRunStatus already reports corrupt cancellation evidence as a worker error; projection must not hide that existing status.
	const runContext: SteeringRunContext = {
		status: manifest.status,
		phase: manifest.phase,
		session_dir_removed: false,
		run_cancelled: Boolean(cancelled.record),
		outcome_terminal: outcome.terminal,
		outcome_state: outcome.state,
	};
	const nodesByInstance = new Map<string, SteeringNodeState>();
	for (const agent of agents) {
		const nodeState: SteeringNodeState = {
			node_id: agent.node_id,
			instance_id: agent.instance_id,
			kind: agent.kind,
			execution: agent.execution,
			parked: agent.parked,
			finalized: agent.finalized,
			wait_reason: agent.wait_reason === "human" ? "human" : undefined,
			cancelling: agent.cancelling,
			state: agent.state,
			error: agent.error,
		};
		nodesByInstance.set(agent.instance_id, nodeState);
		const entry = manifest.pane_manifest.find(item => item.instance_id === agent.instance_id);
		if (entry?.model_ladder?.length) {
			const speaker = resolveLadderNodeSpeaker(manifest.session_dir, manifest.task_id, agent.instance_id);
			const activeId = speaker.state === "waiting"
				? speaker.active_instance_id
				: speaker.state === "done"
					? speaker.final.last_instance_id
					: agent.instance_id;
			if (activeId !== agent.instance_id) nodesByInstance.set(activeId, nodeState);
		}
	}
	let records: ReturnType<typeof readSteeringRecords>;
	try {
		records = readSteeringRecords(manifest.session_dir, { task_id: manifest.task_id, run_token: manifest.token });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(manifest.session_dir)) {
			return { available: false, unavailable_reason: "session_dir_removed" };
		}
		return {
			available: false,
			unavailable_reason: "run_evidence_unavailable",
			error: scrubSteeringNoteText(errorMessage(error), {
				maxChars: STEERING_DISPLAY_MAX_CHARS,
				blockedPaths: [manifest.project_cwd, manifest.session_dir],
				redactGenericPaths: true,
			}),
		};
	}
	const projected = projectSteeringNotes(records, runContext, nodesByInstance);
	if (projected.length === 0) return undefined;
	const summary = summarizeSteeringProjection({
		projected,
		blockedPaths: [manifest.project_cwd, manifest.session_dir],
		nodeIds: manifest.pane_manifest.map(entry => entry.node_id),
	});
	const byNode = new Map(summary.nodes.map(node => [node.node_id, node]));
	for (const agent of agents) {
		const nodeCounts = byNode.get(agent.node_id);
		agent.pending_steering = nodeCounts?.pending ?? 0;
		agent.consumed_steering = nodeCounts?.consumed ?? 0;
	}
	return summary;
}

/**
 * Unified delivery-settlement rule for a durable success result:
 * - Unknown/unsupported delivery states always fail closed.
 * - Unrouted (`routes.length === 0`): settled when persisted delivery is final (`not_required` or `sent`),
 *   or when `pending` and the agent has already exited (a still-live agent may still be finishing bookkeeping).
 * - Routed (`routes.length > 0`): a still-live agent with `pending` or `failed` delivery must not be closed mid-write;
 *   otherwise every outgoing route must be recorded as delivered or demonstrably claimed/accepted by its successor.
 */
export function completionDeliverySettled(
	sessionDir: string,
	manifest: BootstrapManifest,
	agent: AgentState,
	completion: WorkerCompletion,
	routes: Array<{ instance: string; attempt: number }>,
	exited: boolean,
): { settled: boolean; waitReason?: string } {
	const delivery = completion.delivery as string;
	if (routes.length === 0) {
		if (delivery === "not_required" || delivery === "sent") return { settled: true };
		if (delivery === "pending") {
			return exited
				? { settled: true }
				: { settled: false, waitReason: `Automatic cleanup has not run yet: waiting for ${agent.node_id} delivery to settle while its agent is still live.` };
		}
	}
	if (routes.length === 0 || (delivery !== "pending" && delivery !== "sent" && delivery !== "not_required" && delivery !== "failed")) {
		return {
			settled: false,
			waitReason: `Automatic cleanup has not run yet: ${agent.node_id} delivery state is ${JSON.stringify(delivery)}.`,
		};
	}

	if (!exited && (delivery === "pending" || delivery === "failed")) {
		return {
			settled: false,
			waitReason: `Automatic cleanup has not run yet: waiting for ${agent.node_id} delivery (${delivery}) to settle while its agent is still live.`,
		};
	}

	const perEdge = manifest.topology === "graph" || Boolean(manifest.review_plan);
	const unsettledTargets: string[] = [];
	for (const route of routes) {
		const delivered = perEdge
			? completion.edge_deliveries?.[route.instance]?.state === "sent"
			: delivery === "sent";
		if (delivered) continue;

		if (perEdge && completion.identity) {
			if (reviewDeliveryClaimed(sessionDir, completion, [route])) continue;
		} else {
			const claimFile = handoffClaimPath(sessionDir, route.instance);
			if (existsSync(claimFile)) {
				const destEntry = manifest.pane_manifest.find(item => item.instance_id === route.instance);
				let claim;
				try {
					claim = parseHandoffClaim(readJson<unknown>(claimFile), {
						run_id: manifest.task_id,
						source_instance_id: completion.identity?.instance_id ?? agent.instance_id,
						destination: {
							instance_id: route.instance,
							...(destEntry ? { node_id: destEntry.node_id, attempt_id: destEntry.attempt_id } : {}),
						},
					});
				} catch (error) {
					return {
						settled: false,
						waitReason: `Automatic cleanup is blocked: unreadable or mismatched handoff acceptance ${claimFile} (${errorMessage(error)}).`,
					};
				}
				if (completion.identity) {
					if (isLegacyClaim(claim)) {
						return {
							settled: false,
							waitReason: `Automatic cleanup is blocked: handoff acceptance ${claimFile} is missing source attempt ${completion.identity.attempt_id}.`,
						};
					}
					if (claim.source.attempt_id !== completion.identity.attempt_id || claim.source.instance_id !== completion.identity.instance_id) {
						return {
							settled: false,
							waitReason: `Automatic cleanup is blocked: handoff acceptance ${claimFile} names source ${claim.source.attempt_id} instead of ${completion.identity.attempt_id}.`,
						};
					}
					if (claim.input_digest !== inputDigest(completion.result)) {
						return {
							settled: false,
							waitReason: `Automatic cleanup is blocked: handoff acceptance ${claimFile} input digest does not match saved result.`,
						};
					}
				}
				continue;
			}
		}

		const targetNode = manifest.pane_manifest.find(item => item.instance_id === route.instance)?.node_id ?? route.instance;
		unsettledTargets.push(targetNode);
	}
	if (unsettledTargets.length) {
		return {
			settled: false,
			waitReason: `Automatic cleanup has not run yet: ${agent.node_id} handoff to ${unsettledTargets.join(", ")} has not settled; resolve with bootstrap_recover or bootstrap_cleanup.`,
		};
	}
	return { settled: true };
}

/** Pure read-only evaluation of whether a run qualifies for automatic cleanup. Never mutates or cleans. */
export function evaluateAutomaticCleanup(
	deps: Pick<ObservationDeps, "store" | "now" | "defaultCoordinationPath">,
	{ manifest, agents, outcome, worker_errors, delivery_errors }: RunStatus,
): { ready: boolean; waitReason?: string; transientWait?: boolean; settleRemainingMs?: number } {
	if (isFactoryManagedRun(deps, manifest.task_id, manifest.project_cwd, manifest)) {
		return { ready: false };
	}
	if (manifest.cleanup_policy?.mode !== "on_success" || manifest.status !== "applied" || manifest.session_dir_removed ||
		manifest.cleanup_errors?.length || !outcome.terminal || outcome.state !== "succeeded" || !agents.length) {
		return { ready: false };
	}
	if (worker_errors.length) return { ready: false, waitReason: "Automatic cleanup has not run: agent errors have not settled; resolve with bootstrap_recover or bootstrap_cleanup." };
	if (delivery_errors.length) return { ready: false, waitReason: "Automatic cleanup has not run: delivery errors have not settled; resolve with bootstrap_recover or bootstrap_cleanup." };

	const { task_id, session_dir } = manifest;
	if (existsSync(join(session_dir, "abort.json")) || readFailFast(session_dir, task_id, manifest.token).record) {
		return { ready: false, waitReason: "Automatic cleanup is blocked by an abort or fail-fast record." };
	}
	const runCancelRequested = existsSync(runCancelPath(session_dir));

	const now = deps.now();
	const settleMs = manifest.cleanup_policy.settle_ms;
	let latestCompletedAt = -Infinity;
	const loopCancelRequestedAt: number[] = [];
	let settleWindowPending = false;
	let maxSettleRemainingMs = 0;

	for (let index = 0; index < manifest.pane_manifest.length; index++) {
		const entry = manifest.pane_manifest[index];
		const agent = agents[index];
		const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
		if (agent.execution !== "succeeded" || agent.parked || agent.error || (loop && !agent.finalized)) {
			return {
				ready: false,
				waitReason: agent.parked || (loop && !agent.finalized)
					? `Automatic cleanup has not run yet: waiting for review loop on ${agent.node_id} to finalize.`
					: `Automatic cleanup has not run yet: ${agent.node_id} is not settled.`,
			};
		}
		if (!/^a[0-9]+-[a-z0-9-]+$/.test(entry.instance_id) || entry.label !== `${task_id}:${entry.instance_id}`) {
			return { ready: false };
		}
		try {
			const attempt = attemptNumber(agent.attempt_id);
			const isFallbackTargetAttempt = Boolean(loop?.target === entry.instance_id && loop.fallback?.instance_id && attempt === fallbackAttemptNumber(loop));
			const ladderSpeaker = entry.model_ladder?.length ? resolveLadderNodeSpeaker(session_dir, task_id, entry.instance_id) : { state: "not_ladder" as const };
			const actorInstance = isFallbackTargetAttempt
				? loop!.fallback!.instance_id!
				: ladderSpeaker.state === "done"
					? ladderSpeaker.final.last_instance_id
					: entry.instance_id;
			const actorPersona = isFallbackTargetAttempt ? loop!.fallback!.persona : entry.persona_name;
			const actorAttemptId = ladderSpeaker.state === "done" ? ladderSpeaker.final.last_attempt_id : agent.attempt_id;
			const actorEntry = { ...entry, instance_id: actorInstance, persona_name: actorPersona };
			if (loop?.fallback?.instance_id) {
				const esc = readEscalation(session_dir, task_id, loop);
				if (esc && esc.phase !== "completed") {
					return {
						ready: false,
						waitReason: `Automatic cleanup is blocked while escalation fallback is ${esc.phase}.`,
					};
				}
			}
			const nodeSuccs = readNodeSuccessions(session_dir, task_id, entry.instance_id);
			if (nodeSuccs.length > 0) {
				const latestSucc = nodeSuccs[nodeSuccs.length - 1]!;
				if (latestSucc.phase !== "completed" || nodeSuccs.some(r => r.phase === "uncertain")) {
					return {
						ready: false,
						waitReason: `Automatic cleanup is blocked while node succession is ${latestSucc.phase}.`,
					};
				}
			}
			const cancelInfo = readCancelRecordSafe(session_dir, cancelIdentity(manifest, actorEntry));
			const targetCancelInfo = isFallbackTargetAttempt ? readCancelRecordSafe(session_dir, cancelIdentity(manifest, entry)) : { record: undefined };
			if (cancelInfo.error || targetCancelInfo.error) return { ready: false };
			const key = ladderSpeaker.state === "done" ? ladderSpeaker.final.last_key : attemptKey(manifest.review_plan, actorInstance, attempt);
			const { claim, error } = readOutcomeClaimSafe(session_dir, cancelIdentity(manifest, actorEntry, actorAttemptId), key);
			if (error || claim?.outcome === "cancelled" || ((runCancelRequested || cancelInfo.record || targetCancelInfo.record) && claim?.outcome !== "completed")) {
				return { ready: false, waitReason: `Automatic cleanup is blocked by cancellation state on ${agent.node_id}.` };
			}
			const completion = parseCompletion(readJson<unknown>(resultPath(session_dir, key)), {
				...expectationFor(manifest, entry),
				instance_id: actorInstance,
				persona_name: actorPersona,
				attempt_id: actorAttemptId,
			});
			if (completion.result.status !== "success" || existsSync(dispositionPath(session_dir, key))) return { ready: false };
			const ready = parseWorkerReady(readJson<unknown>(readyPath(session_dir, actorInstance)));
			const exited = (ready.task_id === task_id && ready.token === manifest.token && ready.instance_id === actorInstance && !processAlive(ready))
				|| (!isFallbackTargetAttempt && entry.status === "closed");
			const completedAt = Date.parse(completion.completed_at);
			if (Number.isFinite(completedAt)) latestCompletedAt = Math.max(latestCompletedAt, completedAt);
			if (cancelInfo.record && loop && (!cancelInfo.record.identity.attempt_id || cancelInfo.record.identity.attempt_id === agent.attempt_id)) {
				const requestedAt = Date.parse(cancelInfo.record.requested_at);
				if (!Number.isFinite(requestedAt)) return { ready: false };
				loopCancelRequestedAt.push(requestedAt);
			}

			const outbound = isFallbackTargetAttempt ? [loop!.reviewer] : outboundEdgesOf(manifest.pane_manifest, entry.instance_id);
			const routes = manifest.review_plan && completion.identity
				? reviewRoutes(session_dir, completion.identity, manifest.review_plan, completion.result, outbound)
				: outbound.map(instance => ({ instance, attempt: 1 }));
			if (loop?.reviewer === entry.instance_id && reviewVerdict(loop, completion.result) !== "approve") return { ready: false };

			const delivery = completionDeliverySettled(session_dir, manifest, agent, completion, routes, exited);
			if (!delivery.settled) return { ready: false, waitReason: delivery.waitReason };

			if (!exited && (!Number.isFinite(completedAt) || now - completedAt < settleMs)) {
				settleWindowPending = true;
				const remaining = Number.isFinite(completedAt) ? Math.max(1, settleMs - (now - completedAt)) : settleMs;
				maxSettleRemainingMs = Math.max(maxSettleRemainingMs, remaining);
			}
		} catch {
			return { ready: false };
		}
	}
	if (settleWindowPending) {
		return {
			ready: false,
			waitReason: "Automatic cleanup has not run yet: within the cleanup settle window (cleanup_settle_ms).",
			transientWait: true,
			settleRemainingMs: maxSettleRemainingMs,
		};
	}
	if (!loopCancelRequestedAt.every(requestedAt => Number.isFinite(latestCompletedAt) && requestedAt >= latestCompletedAt)) {
		return { ready: false };
	}
	return { ready: true };
}

/**
 * Passive, read-only status derivation from durable run records.
 * Never repairs, writes files, or auto-cleans unless explicit `repair` hooks are supplied
 * by the separate repair seam (`repair-cleanup.ts`).
 */
export function observeRunStatus(
	deps: ObservationDeps,
	manifest: BootstrapManifest,
	repair?: StandaloneStatusRepair,
	{ assessCheckout = false }: StatusOptions = {},
): RunStatus {
	const factoryManaged = isFactoryManagedRun(deps, manifest.task_id, manifest.project_cwd, manifest);
	const results: BootstrapResult[] = [];
	const pending: string[] = [];
	const deliveryErrors: string[] = [];
	const workerErrors: string[] = [];
	const recoveryErrors = deps.store.readLaunchHandlesError(manifest);
	if (recoveryErrors.length) {
		const existing = new Set(manifest.cleanup_errors ?? []);
		manifest.cleanup_errors = [...(manifest.cleanup_errors ?? [])];
		for (const err of recoveryErrors) {
			if (!existing.has(err)) {
				manifest.cleanup_errors.push(err);
				existing.add(err);
			}
			workerErrors.push(`run: ${err}`);
		}
	}
	const agents: AgentState[] = [];
	const humanWaits = new Set<string>();
	const unsettledReviews = new Set<string>();
	const closedReviewEdges = new Map<string, NonNullable<ReturnType<typeof blockedReviewForwardEdge>>>();
	const settledAttention = new Set<string>();
	const available = !manifest.session_dir_removed;
	const reviewAttempts = new Map<string, ReturnType<typeof currentAttempt>>();
	const reviewErrors = new Map<string, string>();
	const finalizationErrors = new Set<string>();
	const escalations = new Map<string, EscalationRecord | undefined>();
	const escalationErrors = new Map<string, string>();
	if (available && manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (!loop.fallback?.instance_id) continue;
			try {
				escalations.set(loop.reviewer, readEscalation(manifest.session_dir, manifest.task_id, loop));
			} catch (error) {
				escalationErrors.set(loop.reviewer, errorMessage(error));
			}
		}
	}
	if (available && manifest.review_plan) for (const entry of manifest.pane_manifest) {
		try {
			let att = currentAttempt(manifest, entry);
			const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
			try {
				const finalization = loop ? readFinalization(manifest.session_dir, manifest.task_id, loop, entry.instance_id, manifest.topology, manifest.version) : undefined;
				if (finalization && att && attemptNumber(finalization.attempt_id) < att.number) {
					att = { ...att, number: attemptNumber(finalization.attempt_id) };
				}
			} catch { finalizationErrors.add(entry.instance_id); /* validated below per-agent */ }
			reviewAttempts.set(entry.instance_id, att);
		} catch (error) { reviewErrors.set(entry.instance_id, errorMessage(error)); }
	}

	const memberAttemptRecord = (entry: AgentLaunch, attempt = reviewAttempts.get(entry.instance_id)?.number ?? 1) => {
		const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
		return available && loop?.member_ladders?.includes(entry.instance_id)
			? resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, attempt, true)
			: { instance_id: entry.instance_id, key: attemptKey(manifest.review_plan, entry.instance_id, attempt) };
	};
	const keyFor = (entry: AgentLaunch) => memberAttemptRecord(entry).key;

	// A node is settled once it has a result, or a record that it never executed: a successor's undelivered handoff no longer matters then.
	const finished = new Set(manifest.pane_manifest.filter(entry => available && (existsSync(resultPath(manifest.session_dir, keyFor(entry))) || existsSync(dispositionPath(manifest.session_dir, keyFor(entry))))).map(entry => entry.instance_id));
	const processStateOf = (entry: (typeof manifest.pane_manifest)[number]): "alive" | "exited" | "unknown" =>
		available ? processStateOfEntry(manifest, entry) : "unknown";
	const exited = (entry: (typeof manifest.pane_manifest)[number]): boolean => entry.status !== "closed" && processStateOf(entry) === "exited";
	const now = deps.now();
	const nowIso = new Date(now).toISOString();
	const livenessTimeoutMs = manifest.liveness_timeout_ms ?? DEFAULT_LIVENESS_MS;
	const roster = manifest.pane_manifest.map(item => ({ instance_id: item.instance_id, node_id: item.node_id, persona_name: item.persona_name, ...(item.kind ? { kind: item.kind } : {}) }));
	const entryByInstance = new Map(manifest.pane_manifest.map(item => [item.instance_id, item]));
	const deadFeedbackTargets = new Map<string, string>();
	const deadFeedbackMembers = new Set<string>();
	const failFastInfo = available ? readFailFast(manifest.session_dir, manifest.task_id, manifest.token) : {};
	if (failFastInfo.error) workerErrors.push(`run: ${failFastInfo.error}`);
	const runCancelInfo = available ? readRunCancelRecordSafe(manifest.session_dir, manifest.task_id) : {};
	if (runCancelInfo.error) workerErrors.push(`run: ${runCancelInfo.error}`);
	// Handoff records, keyed by edge (`source->destination`): delivery (queued), acceptance and rejection are read from the durable records alone.
	const handoffs = new Map<string, HandoffView>();
	const revisionRejections = new Map<string, HandoffView>();
	const sourceScope = (sourceId: string) => (manifest.topology === "graph" || manifest.review_plan ? sourceId : undefined);
	if (available) for (const entry of manifest.pane_manifest) {
		for (const sourceId of (reviewAttempts.get(entry.instance_id)?.source ? [reviewAttempts.get(entry.instance_id)!.source!] : inboundEdgesOf(entry))) {
			try {
				const view = describeHandoff(manifest.session_dir, sourceId, keyFor(entry), { run_id: manifest.task_id, source_instance_id: sourceId, destination: { node_id: entry.node_id, instance_id: memberAttemptRecord(entry).instance_id, attempt_id: manifest.review_plan ? keyFor(entry) : entry.attempt_id }, version: expectedResultVersion(manifest) }, sourceScope(sourceId), entry.instance_id);
				if (view) handoffs.set(`${sourceId}->${entry.instance_id}`, view);
			} catch { /* one unreadable record must not hide the run */ }
		}
		const revLoop = reviewLoopFor(manifest.review_plan, entry.instance_id);
		if (revLoop) {
			const nextAttempt = (reviewAttempts.get(entry.instance_id)?.number ?? 1) + 1;
			if (nextAttempt <= revLoop.max_revisions + 1) {
				try {
					const { predecessor: revSource } = revisionSourceForAttempt(manifest.session_dir, manifest.task_id, revLoop, entry.instance_id, nextAttempt, inboundEdgesOf(entry)[0]);
					if (!revSource) continue;
					const next = memberAttemptRecord(entry, nextAttempt);
					const view = describeHandoff(manifest.session_dir, revSource, next.key, { run_id: manifest.task_id, source_instance_id: revSource, destination: { node_id: entry.node_id, instance_id: next.instance_id, attempt_id: next.key }, version: expectedResultVersion(manifest) }, sourceScope(revSource), entry.instance_id);
					if (view?.rejections.length) revisionRejections.set(entry.instance_id, view);
				} catch { /* one unreadable record must not hide the run */ }
			}
		}
	}
	const failFastCancelReason = failFastInfo.record
		? `Cancelled by fail-fast policy after ${failFastInfo.record.cause.node_id} (${failFastInfo.record.cause.state}): ${failFastInfo.record.cause.reason}`
		: undefined;
	const isFailFastCancel = (reason: string): boolean =>
		failFastCancelReason !== undefined && reason === failFastCancelReason;
	type RouteCancellation =
		| { settled: true; scope: "run" | "node"; reason: string }
		| { settled: false };
	const routeTargetCache = new Map<string, RouteCancellation>();
	const inspectTargetCancellation = (target: string, targetAttempt: number): RouteCancellation => {
		const targetKey = attemptKey(manifest.review_plan, target, targetAttempt);
		const cached = routeTargetCache.get(targetKey);
		if (cached) return cached;
		const set = (value: RouteCancellation): RouteCancellation => { routeTargetCache.set(targetKey, value); return value; };
		const targetEntry = entryByInstance.get(target);
		if (!targetEntry) return set({ settled: false });
		if (reviewErrors.has(target)) return set({ settled: false });
		const resFile = resultPath(manifest.session_dir, targetKey);
		if (existsSync(resFile)) return set({ settled: false });
		if (failFastInfo.error || runCancelInfo.error || targetEntry.error) return set({ settled: false });
		const failure = manifest.review_plan && !existsSync(join(manifest.session_dir, `${targetKey}.error.json`)) && targetAttempt === 1
			? join(manifest.session_dir, `${targetEntry.instance_id}.error.json`)
			: join(manifest.session_dir, `${targetKey}.error.json`);
		if (existsSync(failure)) return set({ settled: false });
		const cancelInfo = readCancelRecordSafe(manifest.session_dir, cancelIdentity(manifest, targetEntry));
		const claimInfo = readOutcomeClaimSafe(manifest.session_dir, { ...cancelIdentity(manifest, targetEntry), ...(manifest.review_plan ? { attempt_id: targetKey } : {}) }, targetKey);
		if (cancelInfo.error || claimInfo.error) return set({ settled: false });
		const ownFile = ownershipPath(manifest.session_dir, targetEntry.instance_id);
		if (existsSync(ownFile)) {
			try { parseOwnershipRecord(readJson<unknown>(ownFile), expectationFor(manifest, targetEntry)); }
			catch { return set({ settled: false }); }
		}
		if (keyFor(targetEntry) === targetKey) {
			const targetInbound = reviewAttempts.get(targetEntry.instance_id)?.source ? [reviewAttempts.get(targetEntry.instance_id)!.source!] : inboundEdgesOf(targetEntry);
			if (targetInbound.some(src => (handoffs.get(`${src}->${targetEntry.instance_id}`)?.problems.length ?? 0) > 0)) {
				return set({ settled: false });
			}
		}
		const matching = cancelInfo.record && (!manifest.review_plan || !cancelInfo.record.identity.attempt_id || cancelInfo.record.identity.attempt_id === targetKey)
			? cancelInfo.record : undefined;
		const bootstrapMatching = matching && !isFailFastCancel(matching.reason) ? matching : undefined;
		const dispFile = dispositionPath(manifest.session_dir, targetKey);
		if (existsSync(dispFile)) {
			const targetExpected = manifest.review_plan ? { ...expectationFor(manifest, targetEntry), attempt_id: targetKey } : expectationFor(manifest, targetEntry);
			try {
				const disp = parseDisposition(readJson<unknown>(dispFile), targetExpected);
				if (disp.state !== "cancelled") return set({ settled: false });
				if (!bootstrapMatching && !runCancelInfo.record && isFailFastCancel(disp.reason)) {
					return set({ settled: false });
				}
				const scope: "run" | "node" = bootstrapMatching?.scope ?? (runCancelInfo.record ? "run" : "node");
				return set({ settled: true, scope, reason: bootstrapMatching?.reason ?? runCancelInfo.record?.reason ?? disp.reason });
			} catch {
				return set({ settled: false });
			}
		}
		const activeCancel = bootstrapMatching ?? (claimInfo.claim?.outcome === "completed" ? undefined : runCancelInfo.record);
		if (!activeCancel) return set({ settled: false });
		let workingTarget = false;
		if (!exited(targetEntry) && targetEntry.status !== "closed") {
			try {
				const progress = readJson<ProgressSnapshot>(join(manifest.session_dir, `${targetEntry.instance_id}.progress.json`));
				workingTarget = progress.token === manifest.token && progress.state === "working" && (!manifest.review_plan || progress.attempt_id === targetKey);
			} catch { /* no progress yet */ }
		}
		if (workingTarget) return set({ settled: false });
		return set({ settled: true, scope: bootstrapMatching ? bootstrapMatching.scope : "run", reason: activeCancel.reason });
	};
	const statusSnapshotOptions: SnapshotOptions = {
		fileHashCache: deps.snapshotFileHashCache,
		snapshotCache: new Map<string, RepoSnapshot>(),
	};
	for (const entry of manifest.pane_manifest) {
		const label = nodeLabel(entry);
		const key = keyFor(entry);
		const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
		const attemptId = manifest.review_plan ? key : entry.attempt_id;
		const expected = { ...expectationFor(manifest, entry), instance_id: memberAttemptRecord(entry).instance_id, attempt_id: attemptId };
		const source = reviewAttempts.get(entry.instance_id)?.source;
		const inbound = source ? [source] : inboundEdgesOf(entry);
		const outboundTargets = outboundEdgesOf(manifest.pane_manifest, entry.instance_id);
		const state: AgentState = {
			...(entry.kind === "command" ? { kind: "command", command: entry.command, args: entry.args, working_directory: entry.working_directory } : {}),
			node_id: entry.node_id, persona_name: entry.persona_name, attempt_id: attemptId, ...(manifest.review_plan ? { attempt_limit: (loop?.max_revisions ?? 0) + 1 } : {}), instance_id: entry.instance_id, tab_id: entry.tab_id, state: entry.status === "closed" ? "closed" : "pending",
			dependency_policy: dependencyPolicyOf(entry, inbound.length > 0),
			...(entry.join_policy !== undefined ? { join_policy: entry.join_policy } : inbound.length > 1 ? { join_policy: "all_success" as const } : {}),
			resource: entry.status, execution: "pending", execution_causes: [],
			...(entry.task_timeout_ms !== undefined ? { task_timeout_ms: entry.task_timeout_ms } : manifest.task_timeout_ms !== undefined ? { task_timeout_ms: manifest.task_timeout_ms } : {}),
			...(entry.read_paths?.length ? { read_paths: entry.read_paths } : {}),
			...(entry.write_paths?.length ? { write_paths: entry.write_paths } : {}),
			...(entry.ownership_wait_for?.length ? { ownership_wait_for: entry.ownership_wait_for } : {}),
		};
		agents.push(state);
		const reviewError = reviewErrors.get(entry.instance_id);
		if (reviewError) {
			state.error = reviewError;
			state.state = "error";
			state.execution = "needs_attention";
			pending.push(entry.node_id);
			workerErrors.push(`${label}: ${reviewError}`);
			continue;
		}
		const handoff = inbound.length === 1 ? handoffs.get(`${inbound[0]}->${entry.instance_id}`) : undefined;
		const revRejection = revisionRejections.get(entry.instance_id);
		if (handoff) {
			state.handoff = revRejection ? { ...handoff, rejections: [...handoff.rejections, ...revRejection.rejections] } : handoff;
		} else if (revRejection) {
			state.handoff = revRejection;
		}
		if (manifest.topology === "graph" && inbound.length > 1) {
			state.handoffs_in = Object.fromEntries(
				inbound.map(sourceId => [
					sourceId,
					handoffs.get(`${sourceId}->${entry.instance_id}`) ?? {
						state: "none",
						source: sourceId,
						destination: entry.instance_id,
						rejections: [],
						problems: [],
					},
				]),
			);
		}
		const outboundView = (target: string) => {
			const attempt = reviewAttempts.get(entry.instance_id)?.number ?? 1;
			if (!loop?.members.includes(target)) return handoffs.get(`${entry.instance_id}->${target}`);
			let targetAttempt: number | undefined;
			try {
				targetAttempt = entry.instance_id === loop.target
					? reviewAttemptForBuilder(manifest.session_dir, manifest.task_id, loop, { instance: entry.instance_id, attempt }) : attempt;
			} catch { return undefined; /* pairing error is reported on the node */ }
			if (targetAttempt === undefined) return undefined;
			if (targetAttempt === (reviewAttempts.get(target)?.number ?? 1)) return handoffs.get(`${entry.instance_id}->${target}`);
			// The recipient may still be parked on the previous attempt while this offer is queued.
			const targetKey = attemptKey(manifest.review_plan, target, targetAttempt);
			return describeHandoff(manifest.session_dir, entry.instance_id, targetKey, {
				run_id: manifest.task_id, destination: { instance_id: target, node_id: entryByInstance.get(target)!.node_id, attempt_id: targetKey }, version: expectedResultVersion(manifest),
			}, sourceScope(entry.instance_id), target);
		};
		const outbound = available && outboundTargets.length === 1 ? outboundView(outboundTargets[0]) : undefined;
		if (outbound) state.handoff_out = outbound;
		let feedback: HandoffView | undefined;
		const attempt = reviewAttempts.get(entry.instance_id)?.number ?? 1;
		if (available && loop?.reviewer === entry.instance_id && attempt <= loop.max_revisions) {
			try {
				const target = reviewFeedbackDestination(manifest.session_dir, manifest.task_id, loop, attempt);
				const targetKey = attemptKey(manifest.review_plan, target.instance, target.attempt);
				feedback = describeHandoff(manifest.session_dir, entry.instance_id, targetKey, {
					run_id: manifest.task_id,
					destination: { node_id: entryByInstance.get(target.instance)!.node_id, attempt_id: targetKey },
					version: expectedResultVersion(manifest),
				}, sourceScope(entry.instance_id), target.instance);
			} catch { /* pairing error is reported on the node */ }
		}
		if (feedback || (manifest.topology === "graph" && outboundTargets.length > 0)) {
			state.handoffs_out = Object.fromEntries(
				outboundTargets.map(target => [
					target,
					(available ? (outboundTargets.length === 1 ? outbound : outboundView(target)) : undefined) ?? {
						state: "none",
						source: entry.instance_id,
						destination: target,
						rejections: [],
						problems: [],
					},
				]),
			);
		}
		if (feedback) state.handoffs_out![feedback.destination] = feedback;
		const inboundProblems = inbound.flatMap(sourceId => handoffs.get(`${sourceId}->${entry.instance_id}`)?.problems ?? []);
		if (inboundProblems.length) {
			const problemMessage = `handoff evidence problem: ${inboundProblems.join("; ")}`;
			workerErrors.push(`${label}: ${problemMessage}`);
			state.error ??= problemMessage;
		}
		let heartbeat: "working" | "waiting" | undefined;
		const scopedFailure = join(manifest.session_dir, `${key}.error.json`);
		const failure = manifest.review_plan && !existsSync(scopedFailure) && reviewAttempts.get(entry.instance_id)?.number === 1
			? join(manifest.session_dir, `${entry.instance_id}.error.json`) : scopedFailure;
		let supplementalCancelError: string | undefined;
		if (available && existsSync(failure)) {
			// A torn or foreign file must not hide every other agent's status.
			let message: string;
			try {
				const record = readJson<{ error: string; model_failure_cause?: unknown; supplemental_cancellation?: unknown }>(failure);
				const cause = !entry.kind || entry.kind === "agent" ? readModelFailureCause(record.model_failure_cause) : undefined;
				if (cause) state.model_failure_cause = cause;
				if (!entry.kind || entry.kind === "agent") Object.assign(state, projectFailureTrace(record, [manifest.project_cwd, manifest.session_dir]));
				message = cause ? modelFailureLabel(cause) : String(record.error);
				if (!cause && record.supplemental_cancellation === true) supplementalCancelError = message;
			} catch (error) { message = `unreadable error record (${errorMessage(error)})`; }
			if (supplementalCancelError === undefined) {
				workerErrors.push(`${label}: ${message}`);
				state.error = message;
			}
		} else if (entry.error) {
			workerErrors.push(`${label}: ${entry.error}`);
			state.error = entry.error;
		}
		const isExited = exited(entry);
		state.process_state = processStateOf(entry);
		if (available) {
			try {
				const progress = readJson<ProgressSnapshot>(join(manifest.session_dir, `${entry.instance_id}.progress.json`));
				if (progress.token === manifest.token && Number.isFinite(progress.updated_at) && (!manifest.review_plan || progress.attempt_id === key)) {
					const diag = diagnoseLiveness({
						nowMs: now,
						progress,
						alive: !isExited,
						livenessTimeoutMs,
						taskTimeoutMs: state.task_timeout_ms,
					});
					state.heartbeat_age_ms = diag.heartbeat_age_ms;
					if (diag.activity_age_ms !== undefined) state.activity_age_ms = diag.activity_age_ms;
					if (diag.elapsed_ms !== undefined) state.elapsed_ms = diag.elapsed_ms;
					if (state.task_timeout_ms !== undefined) state.deadline_exceeded = diag.deadline_exceeded;
					state.liveness = diag.liveness;
					if (state.process_state === "alive" && diag.liveness === "healthy" && humanWaitStartedAt(progress) !== undefined) humanWaits.add(entry.instance_id);
					heartbeat = progress.state === "working" ? "working" : "waiting";
					if (progress.state === "waiting" && Number.isFinite(progress.checkout_wait_since) && typeof progress.checkout_wait_reason === "string" && progress.checkout_wait_reason.trim()) {
						state.checkout_wait_since = progress.checkout_wait_since;
						state.checkout_wait_reason = progress.checkout_wait_reason;
					}
					state.recent_working_heartbeat = heartbeat === "working" && (diag.liveness === "healthy" || diag.liveness === "stalled");
					if (state.state === "pending") state.state = heartbeat;
				}
			} catch { /* no heartbeat yet */ }
		}
		const cancelInfo = available ? readCancelRecordSafe(manifest.session_dir, cancelIdentity(manifest, entry)) : {};
		if (cancelInfo.error) {
			state.error ??= cancelInfo.error;
			workerErrors.push(`${label}: ${cancelInfo.error}`);
		}
		const claimInfo = available ? readOutcomeClaimSafe(manifest.session_dir, { ...cancelIdentity(manifest, entry), instance_id: memberAttemptRecord(entry).instance_id, attempt_id: attemptId }, key) : {};
		if (claimInfo.error) {
			state.error ??= claimInfo.error;
			workerErrors.push(`${label}: ${claimInfo.error}`);
		}
		if (failFastInfo.error) state.error ??= failFastInfo.error;
		if (runCancelInfo.error) {
			state.error ??= runCancelInfo.error;
		}
		const nodeCancel = cancelInfo.record;
		const matchingNodeCancel = nodeCancel && (!manifest.review_plan || !nodeCancel.identity.attempt_id || nodeCancel.identity.attempt_id === attemptId)
			? nodeCancel : undefined;
		const cancelRecord = matchingNodeCancel ?? (claimInfo.claim?.outcome === "completed" ? undefined : runCancelInfo.record);
		const path = resultPath(manifest.session_dir, keyFor(entry));
		let completion: WorkerCompletion | undefined;
		if (available && existsSync(path)) {
			// One unreadable or foreign result must not hide the rest of the run.
			try {
				completion = parseCompletion(readJson<unknown>(path), expected);
			} catch (error) {
				completion = undefined;
				state.error = `unusable result file: ${errorMessage(error)}`;
				workerErrors.push(`${label}: ${state.error}`);
			}
		}
		// A node that never executed has a disposition instead of a result; the worker's result, when there is one, is authoritative.
		let disposition: Disposition | undefined;
		const dispositionFile = dispositionPath(manifest.session_dir, keyFor(entry));
		if (available && !completion && existsSync(dispositionFile)) {
			try { disposition = parseDisposition(readJson<unknown>(dispositionFile), expected); }
			catch (error) { state.error = `unusable disposition file: ${errorMessage(error)}`; workerErrors.push(`${label}: ${state.error}`); }
		}
		if (supplementalCancelError !== undefined && !completion && disposition?.state !== "cancelled") {
			workerErrors.push(`${label}: ${supplementalCancelError}`);
			state.error ??= supplementalCancelError;
		}
		if (available && entry.kind === "command" && !completion && !disposition) {
			const pgFile = commandProcessGroupPath(manifest.session_dir, key);
			if (existsSync(pgFile)) {
				let pgActive = false;
				try {
					const pg = parseCommandProcessGroupRecord(readJson<unknown>(pgFile), expected);
					pgActive = processGroupAlive(pg.pgid, pg.start_time);
				} catch (error) {
					state.error ??= `unusable process group record: ${errorMessage(error)}`;
					workerErrors.push(`${label}: ${state.error}`);
				}
				if (pgActive && isExited) {
					const msg = "command runner exited while command process group is still active";
					state.error ??= msg;
					workerErrors.push(`${label}: ${msg}`);
				} else if (pgActive && !isExited) {
					heartbeat ??= "working";
				}
			}
		}
		// Parse and resolve ownership state before computing execution so corrupt/unsupported records fail closed as needs_attention.
		let finalization: ReturnType<typeof readFinalization>;
		let loopDecision: ReturnType<typeof readFinalization>;
		let finalizationError = false;
		if (available && loop) {
			try {
				finalization = readFinalization(manifest.session_dir, manifest.task_id, loop, entry.instance_id, manifest.topology, manifest.version);
				let expectedFinalAttemptId = attemptKey(manifest.review_plan, entry.instance_id, attemptNumber(attemptId));
				if (loop.target === entry.instance_id && loop.builder_ladder_tries !== undefined && entry.model_ladder?.length) {
					const collected = collectLadderAttempts({
						sessionDir: manifest.session_dir,
						runId: manifest.task_id,
						nodeId: entry.node_id,
						personaName: entry.persona_name,
						rootInstanceId: entry.instance_id,
						ladder: entry.model_ladder,
						hasReviewPlan: true,
						reviewPlan: manifest.review_plan,
						version: manifest.version,
					});
					const lastAtt = collected.attempts.at(-1);
					const activeClaimed = lastAtt
						? activeClaimedRevisionAttempt(manifest.session_dir, loop.reviewer, lastAtt.instance_id, lastAtt.attempt)
						: undefined;
					const latestBuilderNum = activeClaimed ?? lastAtt?.attempt;
					if (latestBuilderNum !== undefined) expectedFinalAttemptId = attemptKey(manifest.review_plan, entry.instance_id, latestBuilderNum);
				}
				if (finalization && finalization.attempt_id !== expectedFinalAttemptId &&
					!(loop.target === entry.instance_id && loop.fallback?.instance_id && escalations.get(loop.reviewer))) {
					throw new Error("Finalization does not match the latest attempt");
				}
				if (finalization) {
					state.finalized = true;
					state.finalized_by = finalization.finalized_by;
					if (loop.reviewer !== entry.instance_id) {
						loopDecision = readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version);
					}
				}
			} catch (error) {
				finalization = undefined;
				finalizationError = true;
				state.error = errorMessage(error);
				workerErrors.push(`${label}: ${state.error}`);
			}
		}
		const runLockHeld = available ? lockHeld(join(deps.store.indexRoot, manifest.task_id)) : false;
		if (available) resolveAgentOwnershipStatus({ manifest, entry, label, roster, completion, disposition, state, workerErrors, now, runLockHeld });
		if (completion) {
			if (state.task_timeout_ms !== undefined) state.deadline_exceeded = false;
			results.push({ ...completion.result, node_id: entry.node_id });
			state.execution = executionFromResult(completion.result.status).state; state.execution_reason = completion.result.summary;
			state.result_status = completion.result.status; state.summary = completion.result.summary; state.delivery = completion.delivery;
			if (completion.result.command_evidence) state.command_evidence = completion.result.command_evidence;
			if (completion.delegate_evidence) state.delegate_evidence = completion.delegate_evidence;
			if (completion.result.artifacts?.length) state.artifact_paths = completion.result.artifacts.flatMap(artifact => artifact.path ? [artifact.path] : []);
			state.usage = readCompletionUsage(completion, entry.kind);
			if (state.state !== "closed") state.state = "done";
			let routes: Array<{ instance: string; attempt: number }> = outboundTargets.map(instance => ({ instance, attempt: 1 }));
			let reviewClaimed = false;
			let reviewRoutesError = false;
			if (completion.delivery === "pending" || completion.delivery === "failed") {
				try {
					if (manifest.review_plan && completion.identity) {
						routes = reviewRoutes(manifest.session_dir, completion.identity, manifest.review_plan, completion.result, outboundTargets);
						reviewClaimed = routes.length > 0 && reviewDeliveryClaimed(manifest.session_dir, completion, routes);
					}
				} catch (error) {
					reviewRoutesError = true;
					state.error = errorMessage(error);
					workerErrors.push(`${label}: ${state.error}`);
				}
			}
			let reviewerRoute: "approve" | "reject" | undefined;
			let reviewerVerdictError: string | undefined;
			if (loop?.reviewer === entry.instance_id) {
				try {
					reviewerRoute = reviewVerdict(loop, completion.result);
				} catch (error) {
					reviewerVerdictError = errorMessage(error);
				}
			}
			if (finalization && reviewerVerdictError) {
				state.execution = "needs_attention";
				state.error ??= reviewerVerdictError;
				state.parked = false;
				if (!reviewRoutesError) workerErrors.push(`${label}: ${state.error}`);
			}
			let deadFeedback = false;
			let openRevisionTransition = false;
			if (loop && !finalization) {
				const attemptNum = attemptNumber(attemptId);
				if (loop.reviewer === entry.instance_id) {
					try {
						if (reviewerVerdictError) throw new Error(reviewerVerdictError);
						const rejected = reviewerRoute === "reject";
						if (rejected) {
							state.execution = "waiting";
							state.execution_reason = `The review rejected the work: ${completion.result.summary}`;
						}
						if (rejected && attemptAuthorized(manifest.session_dir, manifest.task_id, loop, entry.instance_id, attemptNum + 1)) {
							const activeEsc = escalations.get(loop.reviewer);
							const escError = escalationErrors.get(loop.reviewer);
							if (escError) {
								deadFeedback = true;
								state.execution = "needs_attention";
								state.execution_reason = escError;
								state.error ??= escError;
								state.parked = false;
								workerErrors.push(`${label}: ${escError}`);
								pending.push(entry.node_id);
							} else if (activeEsc) {
								if (activeEsc.phase === "uncertain") {
									deadFeedback = true;
									state.execution = "needs_attention";
									state.execution_reason = activeEsc.error ?? "Fallback escalation state is uncertain";
									state.error ??= state.execution_reason;
									state.parked = false;
									workerErrors.push(`${label}: ${state.execution_reason}`);
									pending.push(entry.node_id);
								} else if (activeEsc.phase === "failed") {
									const fbLadderStillOpen = Boolean(
										loop.fallback?.model_ladder?.length &&
										!existsSync(ladderFinalPath(manifest.session_dir, activeEsc.fallback_instance_id)),
									);
									if (!fbLadderStillOpen) {
										deadFeedback = true;
										state.execution = "failed";
										state.execution_reason = activeEsc.error ?? "Fallback escalation failed to start";
										state.error ??= state.execution_reason;
										state.parked = false;
										workerErrors.push(`${loop.on_reject} (persona ${activeEsc.fallback_persona}): ${state.execution_reason}`);
									}
								} else {
									const fbReadyPath = readyPath(manifest.session_dir, activeEsc.fallback_instance_id);
									const fbAttKey = `${activeEsc.fallback_instance_id}.${activeEsc.fallback_attempt}`;
									let fbExitedMidWork = false;
									if (existsSync(fbReadyPath)) {
										try {
											const rdy = parseWorkerReady(readJson<unknown>(fbReadyPath));
											if (!processAlive(rdy) && !existsSync(resultPath(manifest.session_dir, fbAttKey)) &&
												!existsSync(dispositionPath(manifest.session_dir, fbAttKey))) {
												fbExitedMidWork = true;
											}
										} catch { /* ignore unreadable ready */ }
									}
									const fbErrPath = join(manifest.session_dir, `${fbAttKey}.error.json`);
									if (existsSync(fbErrPath) || fbExitedMidWork) {
										deadFeedback = true;
										state.execution = "needs_attention";
										state.execution_reason = existsSync(fbErrPath)
											? `Fallback ${activeEsc.fallback_persona} recorded an error before completing`
											: `Fallback ${activeEsc.fallback_persona} exited before completing escalation`;
										state.error ??= state.execution_reason;
										state.parked = false;
										workerErrors.push(`${label}: ${state.execution_reason}`);
										pending.push(entry.node_id);
									}
								}
							} else {
								const deadMembers = loop.members.filter(memberId => {
									// A ladder builder whose ladder has not finalized yet can be replaced by the dispatcher;
									// a cancelled ladder builder is not a dead parked agent waiting for feedback.
									if ((memberId === loop.target && loop.builder_ladder_tries !== undefined) || loop.member_ladders?.includes(memberId)) {
										if (!existsSync(ladderFinalPath(manifest.session_dir, memberId))) return false;
										try {
											const lf = readLadderFinal(manifest.session_dir, manifest.task_id, memberId);
											if (lf?.final_outcome === "cancelled") return false;
										} catch { /* fall through */ }
									}
									const memberEntry = entryByInstance.get(memberId);
									if (!memberEntry || (memberEntry.status !== "closed" && !exited(memberEntry))) return false;
									if (memberId === entry.instance_id) return true;
									const memberAttempt = reviewAttempts.get(memberId)?.number ?? 1;
									const memberKey = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, memberId, memberAttempt, true).key;
									return existsSync(resultPath(manifest.session_dir, memberKey));
								});
								if (deadMembers.length) {
									deadFeedback = true;
									const targetNode = entryByInstance.get(loop.target)?.node_id ?? loop.target;
									const deadNames = deadMembers.map(id => entryByInstance.get(id)?.node_id ?? id);
									const revisionStarted = loop.members.some(id => {
										const paired = reviewMemberAttempt(manifest.session_dir, manifest.task_id, loop, attemptNum, id);
										return paired !== undefined && (reviewAttempts.get(id)?.number ?? 1) > paired;
									});
									state.execution = "needs_attention";
									state.execution_reason = `Feedback edge to ${targetNode} is dead: parked agent ${deadNames.join(", ")} exited ${revisionStarted ? "during" : "before"} revision`;
									state.error ??= state.execution_reason;
									state.parked = false;
									workerErrors.push(`${label}: ${state.execution_reason}`);
									if (repair && !factoryManaged && manifest.topology === "graph") {
										finalization = repair.finalizeDeadFeedbackLoop({
											manifest,
											loop,
											attemptNum,
											reason: state.execution_reason,
										});
									}
									if (finalization) {
										loopDecision = finalization;
										state.finalized = true;
										settledAttention.add(entry.node_id);
										for (const memberId of loop.members) {
											const memberEntry = entryByInstance.get(memberId);
											const memberAttempt = reviewMemberAttempt(manifest.session_dir, manifest.task_id, loop, attemptNum, memberId);
											if (repair && !factoryManaged && memberEntry && memberAttempt !== undefined) {
												repair.settleDeadLoopMember({
													manifest,
													loop,
													entry: memberEntry,
													attemptNum: memberAttempt,
													author: finalization.finalized_by,
													nowIso,
												});
											}
										}
									} else {
										pending.push(entry.node_id);
										deadFeedbackTargets.set(loop.target, entry.node_id);
										for (const id of loop.members) {
											const member = entryByInstance.get(id);
											if (member && id !== loop.reviewer) deadFeedbackMembers.add(member.node_id);
										}
									}
								}
							}
						}
					} catch (error) {
						deadFeedback = true;
						state.execution = "needs_attention";
						state.error ??= errorMessage(error);
						state.parked = false;
						workerErrors.push(`${label}: ${state.error}`);
						pending.push(entry.node_id);
					}
				} else {
					try {
						const nextAttemptKey = (loop.target === entry.instance_id && loop.builder_ladder_tries !== undefined && entry.model_ladder?.length)
							? resolveBuilderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, attemptNum + 1, true).key
							: memberAttemptRecord(entry, attemptNum + 1).key;
						if (readLoopTransition(manifest.session_dir, manifest.task_id, memberAttemptRecord(entry).instance_id, attemptNum)?.winner === "revision" &&
							!existsSync(resultPath(manifest.session_dir, nextAttemptKey))) {
							openRevisionTransition = true;
							state.execution = "needs_attention";
							state.execution_reason = `Revision attempt ${attemptNum + 1} transition was recorded without claiming the handoff`;
							state.error ??= state.execution_reason;
							state.parked = false;
							workerErrors.push(`${label}: ${state.execution_reason}`);
							pending.push(entry.node_id);
						}
					} catch (error) {
						openRevisionTransition = true;
						state.execution = "needs_attention";
						state.error ??= errorMessage(error);
						state.parked = false;
						workerErrors.push(`${label}: ${state.error}`);
						pending.push(entry.node_id);
					}
				}
				if (!deadFeedback && !openRevisionTransition) {
					unsettledReviews.add(entry.node_id);
					state.parked = completion.delivery === "sent" || completion.delivery === "not_required" || reviewClaimed;
					pending.push(entry.node_id);
				}
			}
			// A rejection can lose to cancellation between result publication and finalization.
			// Keep the verdict in the attempt history and use the dispatcher's disposition for execution.
			let cancelledRejection: Disposition | undefined;
			if (loop && finalization?.finalized_by === "dispatcher" && existsSync(dispositionFile)) {
				try {
					cancelledRejection = readCancelledRejection(manifest, entry, loop, key, completion.result, finalization);
				} catch (error) {
					state.error = errorMessage(error);
					workerErrors.push(`${label}: ${state.error}`);
				}
			}
			const rejection = !cancelledRejection && loop && finalizedReviewRejection(loop, finalization, entry.node_id, completion.result);
			if (rejection) {
				state.execution = rejection.state;
				state.execution_reason = rejection.reason;
				const dispatcherDeadFeedback = finalization?.finalized_by === "dispatcher" && rejection.state === "needs_attention" && rejection.reason.startsWith("Feedback edge to ");
				if (dispatcherDeadFeedback && !deadFeedback) {
					state.error ??= rejection.reason;
					workerErrors.push(`${label}: ${rejection.reason}`);
				}
				if (state.execution === "needs_attention" && (!state.error || dispatcherDeadFeedback) && !deadFeedback) settledAttention.add(entry.node_id);
			}
			if (cancelledRejection) {
				state.execution = "cancelled";
				state.execution_reason = cancelledRejection.reason;
				state.execution_causes = cancelledRejection.causes;
			}
			const closedEdge = loop && blockedReviewForwardEdge(loop, finalization, entry.node_id,
				cancelledRejection ?? { ...executionFromResult(completion.result.status), reason: completion.result.summary },
				cancelledRejection ? undefined : completion.result);
			if (closedEdge && (!state.error || (deadFeedback && !!finalization) || (finalization?.finalized_by === "dispatcher" && finalization.exhausted?.state === "needs_attention"))) {
				closedReviewEdges.set(entry.instance_id, closedEdge);
			}
			// Once the successor has its own durable result or record that it never executed, or an active bootstrap_cancel
			// ensures it can never claim/run, an undelivered handoff no longer keeps the run incomplete.
			// An accepted handoff proves delivery whatever the source recorded (e.g. a lost acknowledgement).
			const dispatcherDeadFeedback = finalization?.finalized_by === "dispatcher" && finalization.exhausted?.state === "needs_attention" && finalization.exhausted.reason.startsWith("Feedback edge to ");
			const autoCleanup = manifest.cleanup_policy?.mode === "on_success";
			const perEdge = manifest.topology === "graph" || Boolean(manifest.review_plan);
			const agentExited = isExited || entry.status === "closed";
			const exitedApprovalWithoutSuccessors = !autoCleanup && loop?.reviewer === entry.instance_id && finalization &&
				outboundTargets.length === 0 && agentExited && reviewerRoute === "approve";
			const oldBaseSettled = exitedApprovalWithoutSuccessors || ((closedEdge || loopDecision) && (!state.error || dispatcherDeadFeedback));
			const loopFinalizationError = finalizationError || Boolean(loop?.members.some(member => finalizationErrors.has(member)));
			const routeResults = routes.map(({ instance: target, attempt }) => {
				const edgeSent = perEdge && completion.edge_deliveries?.[target]?.state === "sent";
				const edgeClaimed = perEdge && completion.identity
					? reviewDeliveryClaimed(manifest.session_dir, completion, [{ instance: target, attempt }])
					: handoffs.get(`${entry.instance_id}->${target}`)?.state === "accepted";
				const oldRouteSettled = autoCleanup
					? edgeSent || edgeClaimed || (!loop && finished.has(target))
					: (Boolean(manifest.review_plan && completion.identity) && edgeClaimed) ||
						(!loop && (finished.has(target) || handoffs.get(`${entry.instance_id}->${target}`)?.state === "accepted"));
				const cancelSettlement = !oldBaseSettled && !oldRouteSettled && !closedEdge && !loopFinalizationError
					? inspectTargetCancellation(target, attempt)
					: { settled: false as const };
				const newlySettledByCancel = cancelSettlement.settled;
				return { target, attempt, edgeSent, oldRouteSettled, newlySettledByCancel, cancelSettlement };
			});
			let oldHandoffSettled: boolean;
			if (autoCleanup) {
				const oldRoutesSettled = !reviewRoutesError && (routes.length === 0
					? agentExited && completion.delivery !== "failed" && (!loop || Boolean(finalization))
					: routeResults.every(r => r.oldRouteSettled));
				oldHandoffSettled = oldBaseSettled || oldRoutesSettled;
			} else {
				oldHandoffSettled = oldBaseSettled || (!reviewRoutesError && routes.length > 0 && routeResults.every(r => r.oldRouteSettled));
			}
			const handoffSettled = oldHandoffSettled || (!reviewRoutesError && routes.length > 0 && routeResults.every(r => r.oldRouteSettled || r.newlySettledByCancel));
			if (reviewClaimed) state.delivery = "sent";
			if (!reviewRoutesError && (completion.delivery === "pending" || completion.delivery === "failed")) {
				for (const r of routeResults) {
					if (!r.newlySettledByCancel || !r.cancelSettlement.settled) continue;
					if (r.edgeSent) continue;
					const existingOut = state.handoffs_out?.[r.target] ?? (state.handoff_out?.destination === r.target ? state.handoff_out : undefined);
					if (existingOut?.state === "queued" || existingOut?.state === "accepted") continue;
					const targetNode = entryByInstance.get(r.target)?.node_id ?? r.target;
					const why = r.cancelSettlement.scope === "run" ? `run was cancelled: ${r.cancelSettlement.reason}` : `${targetNode} was cancelled: ${r.cancelSettlement.reason}`;
					if (state.handoffs_out?.[r.target]) {
						state.handoffs_out[r.target] = { ...state.handoffs_out[r.target], not_delivered_reason: why };
					}
					if (state.handoff_out?.destination === r.target) {
						state.handoff_out = { ...state.handoff_out, not_delivered_reason: why };
					} else if (!state.handoff_out && outboundTargets.length === 1 && outboundTargets[0] === r.target) {
						state.handoff_out = {
							state: "none",
							source: entry.instance_id,
							destination: r.target,
							rejections: [],
							problems: [],
							not_delivered_reason: why,
						};
					}
				}
			}
			if (completion.delivery === "failed" && !handoffSettled && !deadFeedback) deliveryErrors.push(`${label}: ${completion.delivery_error}`);
			if (completion.delivery === "pending" && !handoffSettled) {
				if (!unsettledReviews.has(entry.node_id)) pending.push(entry.node_id);
				if (manifest.review_plan && (!autoCleanup || routes.length > 0 || (loop && !finalization))) unsettledReviews.add(entry.node_id);
				if (isExited) { workerErrors.push(`${label}: process exited during chain handoff`); state.error ??= "process exited during chain handoff"; }
			}
		} else if (disposition) {
			if (state.task_timeout_ms !== undefined) state.deadline_exceeded = false;
			state.execution = disposition.state; state.execution_causes = disposition.causes; state.execution_reason = disposition.reason;
			if (disposition.command_evidence) state.command_evidence = disposition.command_evidence;
			if (disposition.delegate_evidence) state.delegate_evidence = disposition.delegate_evidence;
			if (disposition.state === "needs_attention") {
				state.error ??= disposition.reason;
				workerErrors.push(`${label}: needs attention: ${disposition.reason}`);
				pending.push(entry.node_id);
			} else if (state.state !== "closed") state.state = "done";
			const closedEdge = loop && blockedReviewForwardEdge(loop, finalization, entry.node_id, disposition);
			if (closedEdge && !state.error) closedReviewEdges.set(entry.instance_id, closedEdge);
			if (loop && !finalization && (disposition.state === "blocked" || disposition.state === "cancelled")) {
				unsettledReviews.add(entry.node_id);
				pending.push(entry.node_id);
			}
		} else if (cancelRecord && !state.error) {
			const remaining = graceRemainingMs(cancelRecord, now);
			if (heartbeat === "working" && !isExited && entry.status !== "closed") {
				pending.push(entry.node_id);
				state.execution = "running";
				state.cancelling = true;
				state.cancel_requested_at = cancelRecord.requested_at;
				state.grace_remaining_ms = remaining;
				state.force_close_allowed = remaining === 0 && !factoryManaged;
				state.execution_reason = `${cancelRecord.reason} (cancelling; in-progress tool work cannot be undone by hooks)`;
			} else {
				state.execution = "cancelled";
				state.cancel_inferred = true;
				const acceptedView = handoff?.state === "accepted" ? handoff : Object.values(state.handoffs_in ?? {}).find(h => h.state === "accepted");
				state.execution_reason = (heartbeat === "working" || acceptedView)
					? `${cancelRecord.reason} (stopped after work started; prior side effects could not be undone)`
					: cancelRecord.reason;
				if (state.state !== "closed") state.state = "done";
			}
		} else if (manifest.status === "error" && manifest.phase === "cancelled") {
			state.execution = "cancelled";
			state.execution_reason = manifest.error ?? "Cancelled before release";
			if (state.state !== "closed") state.state = "done";
		} else {
			pending.push(entry.node_id);
			// An accepted handoff with no result is the case where effects are unknown: the task is never replayed on its own.
			const acceptedView = handoff?.state === "accepted" ? handoff : Object.values(state.handoffs_in ?? {}).find(h => h.state === "accepted");
			const accepted = acceptedView ? `accepted handoff ${acceptedView.handoff_id ?? `from ${acceptedView.source}`}` : undefined;
			const acceptedNoResult = (prefix: string, sep = "; ", conj = "and") => `${prefix} ${accepted}${sep}no result was recorded ${conj} the task is not replayed automatically`;
			if (isExited && !state.model_failure_cause) {
				const message = accepted ? acceptedNoResult("process exited after it") : "process exited before recording a result";
				workerErrors.push(`${label}: ${message}`); state.error ??= message;
			}
			// Closing a node's tab or pane is a resource operation, not a cancellation: with no outcome on record, the outcome is unknown.
			if (state.error || state.state === "closed") {
				state.execution = "needs_attention";
				state.execution_reason = state.error ?? (accepted ? acceptedNoResult("Resource closed after it") : "Resource closed before an outcome was recorded");
				if (accepted && !state.execution_reason.includes("not replayed")) state.execution_reason += `; ${acceptedNoResult("it", " and ", "so")}`;
			}
			else if (manifest.status === "error" && (manifest.phase === "uncertain" || manifest.phase === "held") && factoryManaged) {
				state.execution = "needs_attention";
				state.execution_reason = manifest.error ?? `Factory-managed run is ${manifest.phase}`;
			}
			else state.execution = heartbeat === "working" ? "running" : heartbeat === "waiting" ? "waiting" : "pending";
		}
		let nodeVerification: ReturnType<typeof evaluateNodeVerification> | undefined;
		if (available && existsSync(verificationPath(manifest.session_dir, key))) {
			if (!assessCheckout) {
				const error = verificationRecordError(deps.recordCache, manifest.session_dir, entry.instance_id, manifest.task_id, key);
				if (error !== undefined) workerErrors.push(`${label}: unusable verification record: ${error}`);
			} else try {
				nodeVerification = evaluateNodeVerification(manifest.session_dir, entry.instance_id, manifest.project_cwd, undefined, manifest.task_id, key, statusSnapshotOptions);
				if (nodeVerification.evaluations.length) state.verification = nodeVerification.evaluations;
			} catch (error) {
				workerErrors.push(`${label}: unusable verification record: ${errorMessage(error)}`);
			}
		}
		if (state.error && state.state !== "done" && state.state !== "closed") state.state = "error";
		// Evidence for the checks this node must pass, against the project as it is now.
		if (assessCheckout && available && entry.required_checks?.length) {
			if (nodeVerification) {
				const byCheckId = new Map(nodeVerification.evaluations.map(ev => [ev.check_id, ev]));
				state.evidence = entry.required_checks.map(check => {
					const ev = byCheckId.get(check);
					const status: EvidenceStatus = !ev ? "missing"
						: ev.result !== "pass" ? "failed"
						: ev.applicability === "current" ? "passing"
						: ev.applicability === "stale" ? "stale"
						: "unverified";
					return { check, status };
				});
			} else {
				const speaker = entry.model_ladder?.length ? resolveLadderNodeSpeaker(manifest.session_dir, manifest.task_id, entry.instance_id) : { state: "not_ladder" as const };
				const evInstance = speaker.state === "done" ? speaker.final.last_instance_id : speaker.state === "waiting" ? speaker.active_instance_id : entry.instance_id;
				const evKey = speaker.state === "done" ? speaker.final.last_key : speaker.state === "waiting" ? (manifest.review_plan && speaker.active_attempt_id ? speaker.active_attempt_id : speaker.active_instance_id) : key;
				state.evidence = verifyEvidence(manifest.session_dir, evInstance, manifest.project_cwd, entry.required_checks, manifest.task_id, evKey, statusSnapshotOptions).map(({ check, status }) => ({ check, status }));
			}
		}
	}
	let runEscalation: ReportEscalationSummary | undefined;
	const stateByInstance = new Map(agents.map(agent => [agent.instance_id, agent]));
	const settledPending = new Set<string>();
	if (available) for (const loop of manifest.review_plan?.loops ?? []) {
		let lastVerdict: string | undefined;
		for (const member of loop.members) {
			const entry = entryByInstance.get(member)!;
			const agent = stateByInstance.get(member)!;
			const latest = reviewAttempts.get(member)?.number ?? 1;
			const isReviewer = member === loop.reviewer;
			// Latest outcomes were already validated above. Read the earlier records as well,
			// including those preceding the last verdict, so status and report agree on integrity.
			for (let number = 1; number <= latest; number++) {
				if (number === latest && (!isReviewer || !agent.result_status)) continue;
				try {
					const attempt = reviewAttempt(manifest, entry, number, loop, { lane: false });
					if (attempt?.verdict) lastVerdict = attempt.verdict;
				} catch (error) {
					const reason = errorMessage(error);
					workerErrors.push(reason);
					agent.error ??= reason;
					agent.execution = "needs_attention";
					agent.execution_reason = reason;
					agent.state = "error";
					agent.parked = false;
					unsettledReviews.delete(agent.node_id);
					if (!pending.includes(agent.node_id)) pending.push(agent.node_id);
				}
			}
			if (agent.finalized) {
				for (let number = latest + 1; number <= loop.max_revisions + 1; number++) {
					const key = attemptKey(manifest.review_plan, member, number);
					const resFile = resultPath(manifest.session_dir, key);
					if (!existsSync(resFile)) continue;
					try {
						const attempt = reviewAttempt(manifest, entry, number, loop, { lane: false });
						if (attempt) (agent.unreviewed_attempts ??= []).push({ attempt_id: key, state: attempt.state, summary: attempt.summary, result_path: resFile });
					} catch (error) {
						const reason = errorMessage(error);
						workerErrors.push(reason);
						agent.error ??= reason;
						agent.execution = "needs_attention";
						agent.execution_reason = reason;
						agent.state = "error";
						agent.parked = false;
						unsettledReviews.delete(agent.node_id);
						if (!pending.includes(agent.node_id)) pending.push(agent.node_id);
					}
				}
			}
		}
		if (lastVerdict) for (const member of loop.members) stateByInstance.get(member)!.last_verdict = lastVerdict;
		if (manifest.lanes) {
			const revEntry = entryByInstance.get(loop.reviewer);
			const revState = stateByInstance.get(loop.reviewer);
			if (revEntry && revState) {
				const attempt = attemptNumber(revState.attempt_id);
				const hasLaneActivity = Boolean(
					revState.result_status ||
					revState.execution === "running" ||
					revState.execution === "blocked" ||
					revState.execution === "needs_attention" ||
					pathEntryExists(laneAfterPath(manifest.session_dir, loop.reviewer, attempt)),
				);
				if (hasLaneActivity) {
					const live = !revState.result_status && revState.execution !== "blocked" && revState.execution !== "cancelled";
					let laneError: string | undefined;
					if (assessCheckout) {
						const riskLane = decisionAttemptRiskLane(manifest, revEntry, attempt, live, live ? deps.snapshotFileHashCache : undefined);
						if (riskLane) revState.risk_lane = riskLane;
						laneError = riskLane?.error;
					} else {
						const params = riskLaneParams(manifest, revEntry, attempt, live);
						laneError = params && laneRecordError(params, deps.recordCache);
					}
					if (laneError) workerErrors.push(`${nodeLabel(revEntry)}: ${laneError}`);
				}
			}
		}
		if (available) {
			let revDecision: ReturnType<typeof readFinalization>;
			try { revDecision = readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version); }
			catch { /* corrupt finalization already recorded on the reviewer */ }
			if (loop.fallback?.instance_id) {
				const targetEntry = entryByInstance.get(loop.target);
				const targetState = stateByInstance.get(loop.target);
				const revEntry = entryByInstance.get(loop.reviewer);
				const revState = stateByInstance.get(loop.reviewer);
				const esc = escalations.get(loop.reviewer);
				const escError = escalationErrors.get(loop.reviewer);
				if (escError && revEntry && revState && !revState.error) {
					revState.error = escError;
					revState.execution = "needs_attention";
					revState.execution_reason = escError;
					revState.parked = false;
					unsettledReviews.delete(revState.node_id);
					if (!pending.includes(revState.node_id)) pending.push(revState.node_id);
					workerErrors.push(`${nodeLabel(revEntry)}: ${escError}`);
				}
				const fbLadder = loop.fallback.model_ladder;
				const fbCollected = esc && fbLadder?.length
					? (() => {
						try {
							return collectLadderAttempts({
								sessionDir: manifest.session_dir,
								runId: manifest.task_id,
								nodeId: targetEntry?.node_id ?? loop.on_reject,
								personaName: esc.fallback_persona,
								rootInstanceId: esc.fallback_instance_id,
								ladder: fbLadder,
								hasReviewPlan: true,
								reviewPlan: manifest.review_plan,
								version: manifest.version,
								startAttempt: esc.fallback_attempt,
							});
						} catch { return undefined; }
					})()
					: undefined;
				if (esc && targetEntry && targetState) {
					// r3 Finding 1: when a fallback ladder has a final record, resolve its result from that record's
					// last_key/last_instance_id (not a trailing unreachable attempt); while a standing partial waits
					// for allow_partial review, resolve from that standing partial attempt and show waiting.
					const fbFinal = fbCollected?.final_record;
					const fbStep = fbLadder?.length && fbCollected
						? decideLadderStep({ ladder: fbLadder, attempts: fbCollected.attempts, in_review_loop: true })
						: undefined;
					const fbWaitingPartial = !fbFinal && Boolean(
						fbStep && fbStep.action === "finished" &&
						fbStep.final_outcome === "partial" &&
						fbStep.last_partial_stands &&
						fbStep.ended_unreachable && (() => {
							const fbCfg = readRootWorkerConfigSafe(manifest.session_dir, esc.fallback_instance_id);
							return Boolean(fbCfg && loopAllowsStandingPartial(fbCfg, loop));
						})(),
					);
					const fbStanding = fbWaitingPartial && fbStep?.action === "finished" && fbStep.standing_instance_id && fbStep.standing_attempt_id
						? fbCollected?.attempts.find(att => att.instance_id === fbStep.standing_instance_id && att.attempt_id === fbStep.standing_attempt_id)
						: undefined;
					const fbLast = fbCollected?.attempts.at(-1);
					const fbAttKey = fbFinal
						? fbFinal.last_key
						: fbStanding
							? fbStanding.attempt_id
							: fbLast
								? fbLast.attempt_id
								: attemptKey(manifest.review_plan, esc.fallback_instance_id, esc.fallback_attempt);
					const fbInstForFile = fbFinal
						? fbFinal.last_instance_id
						: fbStanding
							? fbStanding.instance_id
							: fbLast
								? fbLast.instance_id
								: esc.fallback_instance_id;
					const fbResFile = resultPath(manifest.session_dir, fbAttKey);
					const fbDispFile = dispositionPath(manifest.session_dir, fbAttKey);
					const fbErrFile = join(manifest.session_dir, `${fbAttKey}.error.json`);
					const interruptedReason = uncertainEscalationReason(
						manifest.session_dir,
						manifest.review_plan,
						esc,
						lockHeld(join(deps.store.indexRoot, manifest.task_id)),
					);
					if (existsSync(fbResFile)) {
						try {
							const fbComp = parseCompletion(readJson<unknown>(fbResFile), {
								...expectationFor(manifest, targetEntry),
								instance_id: fbInstForFile,
								persona_name: esc.fallback_persona,
								attempt_id: fbAttKey,
							});
							const existingIdx = results.findIndex(r => r.node_id?.toLowerCase() === targetEntry.node_id.toLowerCase());
							const fbResult = { ...fbComp.result, node_id: targetEntry.node_id };
							if (existingIdx >= 0) results[existingIdx] = fbResult;
							else results.push(fbResult);
							targetState.attempt_id = fbAttKey;
							targetState.result_status = fbComp.result.status;
							targetState.summary = fbComp.result.summary;
							targetState.delivery = fbComp.delivery;
							if (fbWaitingPartial && fbStanding && !revDecision) {
								targetState.execution = "waiting";
								targetState.state = "waiting";
								targetState.execution_reason = `waiting for review of partial result on ${fbStanding.model} (attempt ${fbStanding.attempt})`;
								delete targetState.error;
								delete targetState.model_failure_cause;
								for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
									if (workerErrors[idx]!.startsWith(`${nodeLabel(targetEntry)}:`)) workerErrors.splice(idx, 1);
								}
								if (!pending.includes(targetState.node_id)) pending.push(targetState.node_id);
							} else {
								targetState.execution = executionFromResult(fbComp.result.status).state;
								targetState.execution_reason = fbComp.result.summary;
								if (revDecision) {
									targetState.finalized = true;
									targetState.parked = false;
									unsettledReviews.delete(targetState.node_id);
									settledPending.add(targetState.node_id);
									// r4 Finding 1: only override builder state for a fallback with a ladder (fbFinal set);
									// keep single-model fallback behavior identical to pre-ticket-11 runs.
									if (fbFinal) {
										if (fbFinal.final_outcome === "success") {
											targetState.execution = "succeeded";
											targetState.execution_reason = fbFinal.reason;
											delete targetState.error;
											delete targetState.model_failure_cause;
										} else if (revDecision.exhausted?.state === "needs_attention") {
											targetState.execution = "needs_attention";
											targetState.execution_reason = revDecision.exhausted.reason;
											settledAttention.add(targetState.node_id);
											delete targetState.error;
											delete targetState.model_failure_cause;
										} else if (revDecision.exhausted?.state === "failed") {
											targetState.execution = "failed";
											targetState.execution_reason = revDecision.exhausted.reason;
											delete targetState.model_failure_cause;
										}
										for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
											if (workerErrors[idx]!.startsWith(`${nodeLabel(targetEntry)}:`)) workerErrors.splice(idx, 1);
										}
									}
								}
							}
						} catch (error) {
							const reason = `${nodeLabel(targetEntry)} attempt ${esc.fallback_attempt}: ${errorMessage(error)}`;
							workerErrors.push(reason);
							targetState.error ??= reason;
							targetState.execution = "needs_attention";
							targetState.execution_reason = reason;
							targetState.parked = false;
							unsettledReviews.delete(targetState.node_id);
							if (!pending.includes(targetState.node_id)) pending.push(targetState.node_id);
						}
					} else if (!revDecision) {
						const hasFallbackError = existsSync(fbErrFile);
						let fallbackError: { error?: unknown; model_failure_cause?: unknown } | undefined;
						if (hasFallbackError) {
							try { fallbackError = readJson<typeof fallbackError>(fbErrFile); } catch { /* keep existing fallback diagnostics */ }
						}
						if (esc.phase === "uncertain" || interruptedReason) {
							const reason = interruptedReason ?? esc.error ?? "Fallback escalation state is uncertain";
							targetState.error ??= reason;
							targetState.execution = "needs_attention";
							targetState.execution_reason = reason;
							targetState.parked = false;
							unsettledReviews.delete(targetState.node_id);
							if (!pending.includes(targetState.node_id)) pending.push(targetState.node_id);
							if (!workerErrors.some(err => err.includes(reason))) workerErrors.push(`${nodeLabel(targetEntry)}: ${reason}`);
						} else if (esc.phase === "failed" || hasFallbackError) {
							if (fbLadder?.length && !fbCollected?.final_record) {
								// Fallback ladder is still active (e.g. startup failure on rung 1 awaiting skip to rung 2).
								targetState.execution = "waiting";
								targetState.state = "waiting";
								targetState.parked = false;
								unsettledReviews.add(targetState.node_id);
								if (!pending.includes(targetState.node_id)) pending.push(targetState.node_id);
							} else {
								const cause = readModelFailureCause(fallbackError?.model_failure_cause);
								if (cause) targetState.model_failure_cause = cause;
								const failed = esc.phase === "failed";
								const reason = cause ? modelFailureLabel(cause) : failed ? esc.error ?? "Fallback escalation failed to start"
									: String(fallbackError?.error ?? `Fallback ${esc.fallback_persona} recorded an error`);
								targetState.error ??= reason;
								targetState.execution = failed ? "failed" : "needs_attention";
								targetState.execution_reason = reason;
								targetState.parked = false;
								unsettledReviews.delete(targetState.node_id);
								if (!failed && !pending.includes(targetState.node_id)) pending.push(targetState.node_id);
								if (!workerErrors.some(err => err.includes(reason))) workerErrors.push(`${nodeLabel(targetEntry)}: ${reason}`);
							}
						} else if (existsSync(fbDispFile)) {
							try {
								const fbDisp = parseDisposition(readJson<unknown>(fbDispFile), {
									...expectationFor(manifest, targetEntry),
									instance_id: fbInstForFile,
									persona_name: esc.fallback_persona,
									attempt_id: fbAttKey,
								});
								targetState.execution = fbDisp.state;
								targetState.execution_reason = fbDisp.reason;
								targetState.execution_causes = fbDisp.causes;
								if (fbDisp.state === "needs_attention") {
									targetState.error ??= fbDisp.reason;
									unsettledReviews.delete(targetState.node_id);
									if (!pending.includes(targetState.node_id)) pending.push(targetState.node_id);
									if (!workerErrors.some(err => err.includes(fbDisp.reason))) workerErrors.push(`${nodeLabel(targetEntry)}: ${fbDisp.reason}`);
								}
							} catch (error) {
								const reason = errorMessage(error);
								workerErrors.push(`${nodeLabel(targetEntry)}: ${reason}`);
								targetState.error ??= reason;
								targetState.execution = "needs_attention";
							}
						} else {
							targetState.execution = esc.phase === "admitted" ? "running" : "waiting";
							targetState.state = esc.phase === "admitted" ? "working" : "waiting";
							targetState.parked = false;
							unsettledReviews.add(targetState.node_id);
							if (!pending.includes(targetState.node_id)) pending.push(targetState.node_id);
						}
					}
					if (revDecision?.exhausted?.state === "failed" && revState && revEntry) {
						const revFallbackKey = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, esc.reviewer, esc.fallback_attempt, true).key;
						if (esc.phase === "failed" && !existsSync(fbResFile) && !existsSync(resultPath(manifest.session_dir, revFallbackKey))) {
							targetState.execution = "failed";
							targetState.execution_reason = revDecision.exhausted.reason;
							targetState.parked = false;
							settledPending.add(revState.node_id);
							settledPending.add(targetState.node_id);
							unsettledReviews.delete(revState.node_id);
							unsettledReviews.delete(targetState.node_id);
						}
					}
				}
				const finalized = Boolean(revDecision);
				const fbTries = fallbackTriesOf(loop.fallback);
				const fbMaxCap = 2 * fbTries;
				if (esc) {
					const fbSummary = fbLadder?.length && fbCollected
						? summarizeLadder({ ladder: fbLadder, attempts: fbCollected.attempts, in_review_loop: true })
						: undefined;
					const fbSkipped = fbCollected ? skippedLadderRungs(fbCollected.attempts) : [];
					const fbAttKey = attemptKey(manifest.review_plan, esc.fallback_instance_id, esc.fallback_attempt);
					const revAttKey = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, esc.reviewer, esc.fallback_attempt, true).key;
					const fbSourceScope = (esc.trigger_kind === "failure" || esc.trigger_kind === "unreachable")
						? (esc.trigger_instance_id ?? loop.target)
						: loop.reviewer;
					const fbStarted = existsSync(handoffClaimPath(manifest.session_dir, fbAttKey, fbSourceScope)) ||
						existsSync(join(manifest.session_dir, `${fbAttKey}.progress.json`)) ||
						existsSync(resultPath(manifest.session_dir, fbAttKey));
					let revFallbackClaimed = existsSync(handoffClaimPath(manifest.session_dir, revAttKey, esc.fallback_instance_id));
					if (!revFallbackClaimed && loop.member_ladders?.includes(esc.reviewer)) {
						try {
							revFallbackClaimed = Boolean(reviewMemberInputAttempt(manifest.session_dir, manifest.task_id, esc.reviewer, esc.fallback_attempt, esc.fallback_instance_id));
						} catch { /* ignore unreadable claim */ }
					}
					const revStarted = revFallbackClaimed ||
						existsSync(join(manifest.session_dir, `${revAttKey}.progress.json`)) ||
						existsSync(resultPath(manifest.session_dir, revAttKey));
					// Count started attempts and reviews across the whole fallback ladder, not just the first pair.
					const fbBuilderStartedCount = fbCollected?.attempts.length
						? fbCollected.attempts.length
						: (fbStarted ? 1 : 0);
					let fbReviewStartedCount = 0;
					const maxFbRev = fallbackMaxReviewAttempt(loop, esc);
					if (fbLadder?.length) {
						for (let r = esc.fallback_attempt; r <= maxFbRev; r++) {
							const rKey = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, esc.reviewer, r, true).key;
							let rClaimed = existsSync(handoffClaimPath(manifest.session_dir, rKey, esc.fallback_instance_id));
							if (!rClaimed && loop.member_ladders?.includes(esc.reviewer)) {
								try { rClaimed = Boolean(reviewMemberInputAttempt(manifest.session_dir, manifest.task_id, esc.reviewer, r, esc.fallback_instance_id)); } catch { /* ignore */ }
							}
							if (rClaimed || existsSync(resultPath(manifest.session_dir, rKey))) fbReviewStartedCount += 1;
						}
					} else {
						fbReviewStartedCount = revStarted ? 1 : 0;
					}
					let fbFailureSuccessions = 0;
					if (fbLadder?.length) {
						try {
							fbFailureSuccessions = readNodeSuccessions(manifest.session_dir, manifest.task_id, esc.fallback_instance_id)
								.filter(rec => rec.review_revision === undefined).length;
						} catch { /* ignore unreadable chain */ }
					}
					const interruptedReason = !revDecision && !esc.checkout_hold_settled
						? uncertainEscalationReason(
							manifest.session_dir,
							manifest.review_plan,
							esc,
							lockHeld(join(deps.store.indexRoot, manifest.task_id)),
						)
						: undefined;
					const triggerDesc = esc.trigger_kind === "unreachable"
						? `builder ladder ended unreachable (${esc.trigger_builder_attempt_id ?? esc.target})`
						: esc.trigger_kind === "failure"
							? `builder ladder exhausted by failure (${esc.trigger_builder_attempt_id ?? esc.target})`
							: esc.version === 2
								? `builder ladder exhausted by rejection (${esc.reviewer}.${esc.trigger_attempt})`
								: `structured review rejection at loop_limit (${esc.reviewer}.${esc.trigger_attempt})`;
					const budget = manifest.review_plan ? reviewBudgetSummary(manifest.session_dir, manifest.task_id, manifest.review_plan) : undefined;
					const committedAttempts = (budget?.committed_fallback_attempts ?? 2) + fbFailureSuccessions;
					const reservedAttempts = finalized ? 0 : (budget?.protected_fallback_attempts ?? Math.max(0, fbMaxCap - committedAttempts));
					const releasedAttempts = finalized ? Math.max(0, fbMaxCap - committedAttempts) : undefined;
					const fbSuccessorWon = Boolean(
						fbCollected?.attempts.some(a => a.outcome === "successful") &&
						(finalized || fbCollected?.final_record?.final_outcome === "success"),
					);
					const fbNextPhase = !interruptedReason && !fbSuccessorWon && esc.phase === "failed" &&
						fbLadder?.length && !fbCollected?.final_record && fbCollected?.latest_succession
						? fbCollected.latest_succession.phase
						: undefined;
					const effectivePhase = interruptedReason
						? "uncertain"
						: fbSuccessorWon
							? "completed"
							: fbNextPhase ?? esc.phase;
					const escErrorText = interruptedReason
						? interruptedReason
						: (effectivePhase === "completed" || (fbNextPhase && fbNextPhase !== "failed" && fbNextPhase !== "uncertain"))
							? undefined
							: esc.error;
					runEscalation ??= {
						reviewer_node_id: revEntry?.node_id ?? loop.reviewer,
						reviewer_instance_id: loop.reviewer,
						target_node_id: targetEntry?.node_id ?? loop.on_reject,
						target_instance_id: loop.target,
						fallback_instance_id: esc.fallback_instance_id,
						fallback_persona: esc.fallback_persona,
						...(esc.fallback_model !== undefined ? { fallback_model: esc.fallback_model } : {}),
						...(fbLadder?.length ? { fallback_model_ladder: fbLadder } : {}),
						...(fbSummary ? {
							fallback_ladder_rung: fbSummary.current_rung_index + 1,
							fallback_ladder_total_rungs: fbSummary.total_rungs,
							fallback_ladder_try: fbSummary.current_try_in_rung,
							fallback_ladder_rung_tries: fbSummary.rung_tries_allowed,
							fallback_current_model: fbSummary.current_model,
						} : {}),
						...(fbSkipped.length ? { fallback_skipped_rungs: fbSkipped } : {}),
						...(fbCollected?.attempts.length ? {
							fallback_attempts: fbCollected.attempts.map(a => ({
								attempt: a.attempt,
								model: a.model,
								...(a.thinking ? { thinking: a.thinking } : {}),
								rung_index: a.rung_index,
								try_in_rung: a.try_in_rung,
								outcome: a.outcome,
								...(a.reason ? { reason: a.reason } : {}),
							})),
						} : {}),
						phase: effectivePhase,
						trigger: triggerDesc,
						...(esc.trigger_kind ? { trigger_kind: esc.trigger_kind } : {}),
						trigger_attempt: esc.trigger_attempt,
						fallback_attempt: esc.fallback_attempt,
						admitted: fbStarted || esc.phase === "admitted" || effectivePhase === "completed",
						started_attempts: fbBuilderStartedCount + fbReviewStartedCount,
						reserved_attempts: reservedAttempts,
						...(releasedAttempts ? { released_attempts: releasedAttempts } : {}),
						committed_attempts: committedAttempts,
						...(escErrorText !== undefined ? { error: escErrorText } : {}),
					};
				} else {
					runEscalation ??= {
						reviewer_node_id: revEntry?.node_id ?? loop.reviewer,
						reviewer_instance_id: loop.reviewer,
						target_node_id: targetEntry?.node_id ?? loop.on_reject,
						target_instance_id: loop.target,
						fallback_instance_id: loop.fallback.instance_id,
						fallback_persona: loop.fallback.persona,
						...(loop.fallback.model !== undefined ? { fallback_model: loop.fallback.model } : {}),
						...(loop.fallback.model_ladder?.length ? { fallback_model_ladder: loop.fallback.model_ladder } : {}),
						phase: escError ? "uncertain" : (finalized ? "not_needed" : "reserved"),
						admitted: false,
						started_attempts: 0,
						reserved_attempts: escError || finalized ? 0 : fbMaxCap,
						...(!escError && finalized ? { released_attempts: fbMaxCap } : {}),
						committed_attempts: 0,
						...(escError !== undefined ? { error: escError } : {}),
					};
				}
			}
			if (repair && !factoryManaged && revDecision?.finalized_by === "dispatcher" && revDecision.exhausted?.state === "needs_attention") {
			for (const member of loop.members) {
				const memberEntry = entryByInstance.get(member);
				const memberState = stateByInstance.get(member);
				if (!memberEntry || !memberState || memberState.execution === "running" || memberState.execution === "needs_attention") continue;
				const memberAttempt = reviewAttempts.get(member)?.number ?? 1;
				try {
					const settled = repair.settleDeadLoopMember({
						manifest,
						loop,
						entry: memberEntry,
						attemptNum: memberAttempt,
						author: revDecision.finalized_by,
						nowIso,
					});
					if (settled) {
						memberState.finalized = true;
						memberState.parked = false;
						if (memberState.ownership_status === "admitted") memberState.ownership_status = "released";
						unsettledReviews.delete(memberState.node_id);
						if (!memberState.error) settledPending.add(memberState.node_id);
					}
				} catch (error) {
					const reason = errorMessage(error);
					workerErrors.push(reason);
					memberState.error ??= reason;
					memberState.execution = "needs_attention";
					memberState.execution_reason = reason;
					memberState.state = "error";
					memberState.parked = false;
					unsettledReviews.delete(memberState.node_id);
					if (!pending.includes(memberState.node_id)) pending.push(memberState.node_id);
				}
			}
		}
		}
	}
	const settledByReview = new Set<string>();
	// Project node-failure succession chains (no reviewer) onto their single root node.
	if (available) {
		const hasReviewPlan = Boolean(manifest.review_plan);
		const runLockIsHeld = lockHeld(join(deps.store.indexRoot, manifest.task_id));
		for (const rootId of successionRootInstances(manifest.session_dir)) {
			const rootEntry = entryByInstance.get(rootId);
			const rootState = stateByInstance.get(rootId);
			if (!rootEntry || !rootState) continue;
			const succLoopEsc = manifest.review_plan ? reviewLoopFor(manifest.review_plan, rootId) : undefined;
			if (succLoopEsc?.target === rootId && succLoopEsc.fallback?.instance_id) {
				try { if (readEscalation(manifest.session_dir, manifest.task_id, succLoopEsc)) continue; } catch { /* fall through to fail closed */ }
			}
			let chain: SuccessionRecord[];
			try {
				chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootId);
			} catch (error) {
				const reason = errorMessage(error);
				rootState.error ??= reason;
				rootState.execution = "needs_attention";
				rootState.execution_reason = reason;
				rootState.parked = false;
				if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
				workerErrors.push(`${nodeLabel(rootEntry)}: ${reason}`);
				continue;
			}
			if (chain.length === 0) continue;
			const latest = chain[chain.length - 1]!;
			const succKey = successionOutcomeKey(latest, hasReviewPlan);
			const succResFile = resultPath(manifest.session_dir, succKey);
			const succDispFile = dispositionPath(manifest.session_dir, succKey);
			const succErrFile = join(manifest.session_dir, `${succKey}.error.json`);
			const succExited = successorExitedWithoutOutcome(manifest.session_dir, latest.successor_instance_id, succKey);
			let recoveredFinal: ReturnType<typeof readLadderFinal>;
			try { recoveredFinal = readLadderFinal(manifest.session_dir, manifest.task_id, rootId); } catch { /* fall through */ }
			let uncertainReason: string | undefined;
			for (const rec of chain) {
				if (rec.phase === "uncertain" && rec.checkout_hold_settled === true && recoveredFinal?.final_outcome === "failure") {
					continue;
				}
				const r = rec.phase === "uncertain"
					? (rec.error ?? `Succession ${rec.successor_instance_id} is uncertain`)
					: uncertainNodeSuccessionReason(manifest.session_dir, hasReviewPlan, rec, runLockIsHeld);
				if (r) {
					uncertainReason = r;
					break;
				}
			}
			rootState.attempt_id = latest.successor_attempt_id;
			rootState.parked = false;
			if (uncertainReason) {
				rootState.error ??= uncertainReason;
				rootState.execution = "needs_attention";
				rootState.execution_reason = uncertainReason;
				if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
				if (!workerErrors.some(err => err.includes(uncertainReason!))) {
					workerErrors.push(`${nodeLabel(rootEntry)}: ${uncertainReason}`);
				}
			} else if (latest.phase === "uncertain" && latest.checkout_hold_settled === true && recoveredFinal?.final_outcome === "failure") {
				rootState.execution = "failed";
				rootState.execution_reason = recoveredFinal.reason;
				rootState.error = recoveredFinal.reason;
				settledPending.add(rootState.node_id);
			} else if (existsSync(succResFile) && (latest.phase === "completed" || latest.phase === "failed" || latest.phase === "admitted")) {
				try {
					const succComp = parseCompletion(readJson<unknown>(succResFile), {
						...expectationFor(manifest, rootEntry),
						instance_id: latest.successor_instance_id,
						persona_name: latest.successor_persona,
						attempt_id: latest.successor_attempt_id,
					});
					const existingIdx = results.findIndex(r => r.node_id?.toLowerCase() === rootEntry.node_id.toLowerCase());
					const succResult = { ...succComp.result, node_id: rootEntry.node_id };
					if (existingIdx >= 0) results[existingIdx] = succResult;
					else results.push(succResult);
					rootState.result_status = succComp.result.status;
					rootState.summary = succComp.result.summary;
					rootState.delivery = succComp.delivery;
					rootState.execution = executionFromResult(succComp.result.status).state;
					rootState.execution_reason = succComp.result.summary;
					const succLoop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, rootEntry.instance_id) : undefined;
					const succLoopOpen = Boolean(succLoop && !readFinalization(manifest.session_dir, manifest.task_id, succLoop, succLoop.reviewer, manifest.topology, manifest.version));
					if (succComp.result.status !== "failure") {
						if (!succLoopOpen) settledPending.add(rootState.node_id);
						delete rootState.error;
					} else {
						rootState.error = succComp.result.summary;
					}
				} catch (error) {
					const reason = `${nodeLabel(rootEntry)} (${latest.successor_attempt_id}): ${errorMessage(error)}`;
					rootState.error ??= reason;
					rootState.execution = "needs_attention";
					rootState.execution_reason = reason;
					if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
					workerErrors.push(reason);
				}
			} else if (existsSync(succErrFile) || succExited) {
				let errMsg = succExited
					? `Successor ${latest.successor_persona} exited before completing`
					: `Successor ${latest.successor_persona} recorded an error`;
				if (existsSync(succErrFile)) {
					try { errMsg = String(readJson<{ error?: unknown }>(succErrFile).error ?? errMsg); } catch { /* keep generic */ }
				}
				rootState.error ??= errMsg;
				rootState.execution = "needs_attention";
				rootState.execution_reason = errMsg;
				if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
				if (!workerErrors.some(err => err.includes(errMsg))) workerErrors.push(`${nodeLabel(rootEntry)}: ${errMsg}`);
			} else if (latest.phase === "failed") {
				const reason = latest.error ?? "Node succession failed";
				rootState.error ??= reason;
				rootState.execution = "failed";
				rootState.execution_reason = reason;
			} else if (existsSync(succDispFile)) {
				try {
					const disp = parseDisposition(readJson<unknown>(succDispFile), {
						...expectationFor(manifest, rootEntry),
						instance_id: latest.successor_instance_id,
						persona_name: latest.successor_persona,
						attempt_id: latest.successor_attempt_id,
					});
					rootState.execution = disp.state;
					rootState.execution_reason = disp.reason;
					rootState.execution_causes = disp.causes;
					if (disp.state === "needs_attention") {
						rootState.error ??= disp.reason;
						if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
					}
				} catch (error) {
					const reason = errorMessage(error);
					rootState.error ??= reason;
					rootState.execution = "needs_attention";
					rootState.execution_reason = reason;
					workerErrors.push(`${nodeLabel(rootEntry)}: ${reason}`);
				}
			} else {
				rootState.execution = latest.phase === "admitted" ? "running" : "waiting";
				rootState.state = latest.phase === "admitted" ? "working" : "waiting";
				rootState.execution_reason = `node succession (${latest.successor_persona}) is ${latest.phase}`;
				delete rootState.error;
				if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
			}
		}
		// Project model-ladder state (current model, rung/try, waiting for next agent) from the single pure rules module.
		if (manifest.pane_manifest.some(entry => entry.model_ladder?.length) || manifest.review_plan?.loops.some(loop => loop.fallback?.model_ladder?.length)) {
		const runBudgetInfo = (() => {
			try { return runAttemptBudgetInfo(manifest); } catch { return {}; }
		})();
		for (const rootEntry of manifest.pane_manifest) {
			const rootState = stateByInstance.get(rootEntry.instance_id);
			if (!rootState) continue;
			const escLoop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, rootEntry.instance_id) : undefined;
			const isSingleModelWithFallbackLadder = !rootEntry.model_ladder?.length && Boolean(escLoop?.target === rootEntry.instance_id && escLoop.fallback?.model_ladder?.length);
			if (!rootEntry.model_ladder?.length && !isSingleModelWithFallbackLadder) continue;
			if (escLoop?.target === rootEntry.instance_id && escLoop.fallback?.instance_id) {
				let activeEsc: ReturnType<typeof readEscalation> | undefined;
				try { activeEsc = readEscalation(manifest.session_dir, manifest.task_id, escLoop); } catch { /* fall through to fail closed */ }
				if (activeEsc) {
					// Finding 1 & r2 #6: preserve the builder's full climb history (whether ladder or single-model)
					// and attach fallback attempts/usage, while leaving execution/result state strictly owned by escalation.
					try {
						let history: ReportLadderHistory;
						if (rootEntry.model_ladder?.length) {
							const builderCollected = collectLadderAttempts({
								sessionDir: manifest.session_dir,
								runId: manifest.task_id,
								nodeId: rootEntry.node_id,
								personaName: rootEntry.persona_name,
								rootInstanceId: rootEntry.instance_id,
								ladder: rootEntry.model_ladder,
								hasReviewPlan,
								reviewPlan: manifest.review_plan,
								version: manifest.version,
								runLockHeld: runLockIsHeld,
							});
							rootState.ladder_attempts = builderCollected.attempts;
							history = buildLadderReportHistory(rootEntry.model_ladder, builderCollected.attempts, {
								in_review_loop: true,
								has_persona_fallback: true,
							});
						} else {
							const builderModel = rootEntry.expected_model ?? rootEntry.persona_name;
							const builderAttempts: LadderAttemptRecord[] = [];
							const maxBuilderAtt = Math.max(1, activeEsc.fallback_attempt - 1);
							for (let n = 1; n <= maxBuilderAtt; n++) {
								try {
									const revAtt = reviewAttempt(manifest, rootEntry, n, escLoop, { lane: false });
									if (!revAtt) continue;
									const attId = attemptKey(manifest.review_plan, rootEntry.instance_id, n);
									const status = revAtt.state === "succeeded" ? "success" as const
										: revAtt.state === "partial" ? "partial" as const
										: revAtt.state === "failed" ? "failure" as const
										: undefined;
									// r3 Finding 2: check the reviewer's verdict for every builder attempt, not just trigger_attempt.
									const bRevOutcome = readBuilderReviewOutcome(
										manifest.session_dir,
										manifest.task_id,
										escLoop,
										rootEntry.instance_id,
										n,
										manifest.version,
									);
									const bOutcome = bRevOutcome.state === "rejected"
										? "rejected" as const
										: bRevOutcome.state === "approved"
											? "successful" as const
											: classifyAttemptOutcome({ has_result: status !== undefined, status, error: revAtt.summary });
									const bReason = bRevOutcome.state === "rejected" || bRevOutcome.state === "approved"
										? bRevOutcome.reason
										: revAtt.summary;
									builderAttempts.push({
										attempt: n,
										instance_id: rootEntry.instance_id,
										attempt_id: attId,
										model: revAtt.usage?.status === "recorded" ? revAtt.usage.usage.model : builderModel,
										rung_index: 0,
										try_in_rung: n,
										outcome: bOutcome,
										...(status ? { status } : {}),
										reason: bReason,
										...(bRevOutcome.state === "rejected" || bRevOutcome.state === "approved" ? { review_attempt: bRevOutcome.review_attempt } : {}),
										...(revAtt.usage ? { usage: revAtt.usage } : {}),
									});
								} catch { /* ignore unreadable builder attempt */ }
							}
							const singleLadder = [{ model: builderModel, tries: Math.max(1, builderAttempts.length) }];
							history = buildLadderReportHistory(singleLadder, builderAttempts, {
								in_review_loop: true,
								has_persona_fallback: true,
							});
						}
						const fbLadder = escLoop.fallback.model_ladder;
						if (fbLadder?.length) {
							try {
								const fbCollected = collectLadderAttempts({
									sessionDir: manifest.session_dir,
									runId: manifest.task_id,
									nodeId: rootEntry.node_id,
									personaName: activeEsc.fallback_persona,
									rootInstanceId: activeEsc.fallback_instance_id,
									ladder: fbLadder,
									hasReviewPlan: true,
									reviewPlan: manifest.review_plan,
									version: manifest.version,
									runLockHeld: runLockIsHeld,
									startAttempt: activeEsc.fallback_attempt,
								});
								const fbSummary = summarizeLadder({
									ladder: fbLadder,
									attempts: fbCollected.attempts,
									in_review_loop: true,
								});
								if (fbCollected.final_record) {
									rootState.current_model = fbCollected.final_record.last_model;
									rootState.ladder_rung = fbCollected.final_record.last_rung_index + 1;
									rootState.ladder_total_rungs = fbLadder.length;
									rootState.ladder_try = fbCollected.final_record.last_try_in_rung;
									rootState.ladder_rung_tries = fbLadder[fbCollected.final_record.last_rung_index]?.tries ?? fbCollected.final_record.last_try_in_rung;
								} else {
									const fbNextStep = fbSummary.next_step;
									const fbStanding = fbNextStep.action === "finished" && fbNextStep.final_outcome === "partial" &&
										fbNextStep.last_partial_stands && fbNextStep.ended_unreachable &&
										fbNextStep.standing_instance_id && fbNextStep.standing_attempt_id
										? fbCollected.attempts.find(att => att.instance_id === fbNextStep.standing_instance_id && att.attempt_id === fbNextStep.standing_attempt_id)
										: undefined;
									if (fbStanding) {
										rootState.current_model = fbStanding.model;
										rootState.ladder_rung = fbStanding.rung_index + 1;
										rootState.ladder_total_rungs = fbLadder.length;
										rootState.ladder_try = fbStanding.try_in_rung;
										rootState.ladder_rung_tries = fbLadder[fbStanding.rung_index]?.tries ?? fbStanding.try_in_rung;
									} else {
										rootState.current_model = fbSummary.current_model;
										rootState.ladder_rung = fbSummary.current_rung_index + 1;
										rootState.ladder_total_rungs = fbSummary.total_rungs;
										rootState.ladder_try = fbSummary.current_try_in_rung;
										rootState.ladder_rung_tries = fbSummary.rung_tries_allowed;
									}
								}
								if (fbCollected.attempts.length > 0) {
									history = appendFallbackToLadderHistory(history, fbLadder, fbCollected.attempts, activeEsc.fallback_persona);
								}
							} catch { /* keep builder history even if fallback records are unreadable */ }
						} else {
							const fbModel = activeEsc.fallback_model ?? escLoop.fallback.model ?? activeEsc.fallback_persona;
							const fbThinking = escLoop.fallback.thinking;
							rootState.current_model = fbModel;
							rootState.ladder_rung = 1;
							rootState.ladder_total_rungs = 1;
							rootState.ladder_try = 1;
							rootState.ladder_rung_tries = 1;
							const fbAttKey = attemptKey(manifest.review_plan, activeEsc.fallback_instance_id, activeEsc.fallback_attempt);
							const fbResFile = resultPath(manifest.session_dir, fbAttKey);
							const fbDispFile = dispositionPath(manifest.session_dir, fbAttKey);
							const fbErrFile = join(manifest.session_dir, `${fbAttKey}.error.json`);
							const fbAttempts: LadderAttemptRecord[] = [];
							if (existsSync(fbResFile)) {
								try {
									const fbComp = parseCompletion(readJson<unknown>(fbResFile), {
										...expectationFor(manifest, rootEntry),
										instance_id: activeEsc.fallback_instance_id,
										persona_name: activeEsc.fallback_persona,
										attempt_id: fbAttKey,
									});
									const fbUsage = readCompletionUsage(fbComp, "agent");
									const actualModel = fbComp.usage?.model ?? fbModel;
									rootState.current_model = actualModel;
									// r2 Finding 4: incorporate the reviewer's verdict so a rejected single-model fallback is not shown as success.
									const fbRevOutcome = readBuilderReviewOutcome(
										manifest.session_dir,
										manifest.task_id,
										escLoop,
										activeEsc.fallback_instance_id,
										activeEsc.fallback_attempt,
										manifest.version,
									);
									const fbOutcome = fbRevOutcome.state === "rejected"
										? "rejected" as const
										: fbRevOutcome.state === "approved"
											? "successful" as const
											: classifyAttemptOutcome({ has_result: true, status: fbComp.result.status, error: fbComp.result.summary });
									const fbReason = fbRevOutcome.state === "rejected" || fbRevOutcome.state === "approved"
										? fbRevOutcome.reason
										: fbComp.result.summary;
									fbAttempts.push({
										attempt: activeEsc.fallback_attempt,
										instance_id: activeEsc.fallback_instance_id,
										attempt_id: fbAttKey,
										model: actualModel,
										...(fbThinking !== undefined ? { thinking: fbThinking } : {}),
										rung_index: 0,
										try_in_rung: 1,
										outcome: fbOutcome,
										status: fbComp.result.status,
										reason: fbReason,
										...(fbRevOutcome.state === "rejected" || fbRevOutcome.state === "approved" ? { review_attempt: fbRevOutcome.review_attempt } : {}),
										usage: fbUsage,
									});
								} catch { /* keep builder history if fallback result is unreadable */ }
							} else if (existsSync(fbDispFile)) {
								try {
									const fbDisp = parseDisposition(readJson<unknown>(fbDispFile), {
										...expectationFor(manifest, rootEntry),
										instance_id: activeEsc.fallback_instance_id,
										persona_name: activeEsc.fallback_persona,
										attempt_id: fbAttKey,
									});
									fbAttempts.push({
										attempt: activeEsc.fallback_attempt,
										instance_id: activeEsc.fallback_instance_id,
										attempt_id: fbAttKey,
										model: fbModel,
										...(fbThinking !== undefined ? { thinking: fbThinking } : {}),
										rung_index: 0,
										try_in_rung: 1,
										outcome: classifyAttemptOutcome({ cancelled: fbDisp.state === "cancelled", interrupted: fbDisp.state === "needs_attention", error: fbDisp.reason }),
										reason: fbDisp.reason,
									});
								} catch { /* ignore unreadable fallback disposition */ }
							} else if (existsSync(fbErrFile)) {
								try {
									const fbErr = readJson<{ error?: unknown; model_failure_cause?: unknown }>(fbErrFile);
									const cause = readModelFailureCause(fbErr.model_failure_cause);
									fbAttempts.push({
										attempt: activeEsc.fallback_attempt,
										instance_id: activeEsc.fallback_instance_id,
										attempt_id: fbAttKey,
										model: fbModel,
										...(fbThinking !== undefined ? { thinking: fbThinking } : {}),
										rung_index: 0,
										try_in_rung: 1,
										outcome: classifyAttemptOutcome({ has_result: false, ...(cause ? { model_failure_cause: cause } : {}), error: String(fbErr.error ?? "") }),
										...(cause ? { model_failure_cause: cause } : {}),
										reason: cause ? modelFailureLabel(cause) : String(fbErr.error ?? "Fallback error"),
									});
								} catch { /* ignore unreadable fallback error */ }
							}
							if (fbAttempts.length > 0) {
								history = appendFallbackToLadderHistory(
									history,
									[{ model: fbAttempts[0]!.model, ...(fbThinking !== undefined ? { thinking: fbThinking } : {}), tries: 1 }],
									fbAttempts,
									activeEsc.fallback_persona,
								);
							}
						}
						rootState.ladder_history = history;
						// Clear stale root unreachable/model-failure workerErrors once the fallback has superseded the root attempt and settled without error.
						if (
							activeEsc.trigger_kind === "unreachable" &&
							(rootState.execution === "succeeded" || rootState.execution === "partial")
						) {
							for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
								if (workerErrors[idx]!.startsWith(`${nodeLabel(rootEntry)}:`)) workerErrors.splice(idx, 1);
							}
							delete rootState.error;
						}
					} catch { /* keep escalation state unchanged if ladder history read fails */ }
					continue;
				}
			}
			if (!rootEntry.model_ladder?.length) continue;
			try {
				const collected = collectLadderAttempts({
					sessionDir: manifest.session_dir,
					runId: manifest.task_id,
					nodeId: rootEntry.node_id,
					personaName: rootEntry.persona_name,
					rootInstanceId: rootEntry.instance_id,
					ladder: rootEntry.model_ladder,
					hasReviewPlan,
					reviewPlan: manifest.review_plan,
					version: manifest.version,
					runLockHeld: runLockIsHeld,
				});
				const rootLoop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, rootEntry.instance_id) : undefined;
				const isLoopBuilder = Boolean(rootLoop && rootLoop.target === rootEntry.instance_id);
				const latestSucc = collected.latest_succession;
				const activeSucc = collected.pending && latestSucc
					? (() => {
						const slot = slotForNextAttempt(rootEntry.model_ladder!, collected.attempts);
						return {
							attempt: hasReviewPlan ? attemptNumber(latestSucc.successor_attempt_id) : latestSucc.sequence + 1,
							model: latestSucc.successor_model ?? slot?.rung.model ?? rootEntry.model_ladder![0]!.model,
							...(slot?.rung.thinking !== undefined ? { thinking: slot.rung.thinking } : {}),
							rung_index: slot?.rung_index ?? Math.max(0, rootEntry.model_ladder!.length - 1),
							try_in_rung: slot?.try_in_rung ?? 1,
						};
					})()
					: undefined;
				const lastCollected = collected.attempts.at(-1);
				const defaultRevSource = isLoopBuilder ? rootLoop?.reviewer : rootEntry.predecessor ?? inboundEdgesOf(rootEntry)[0];
				const revSourceForAttempt = (n: number): string | undefined =>
					!isLoopBuilder && rootLoop?.reviewer === rootEntry.instance_id && rootLoop.fallback?.instance_id && n === fallbackAttemptNumber(rootLoop)
						? rootLoop.fallback.instance_id
						: defaultRevSource;
				const activeClaimedRev = (rootLoop && defaultRevSource && lastCollected && !collected.final_record)
					? activeClaimedRevisionAttempt(manifest.session_dir, revSourceForAttempt, lastCollected.instance_id, lastCollected.attempt)
					: undefined;
				if (activeSucc && latestSucc && !collected.final_record && lastCollected?.instance_id !== latestSucc.successor_instance_id) {
					rootState.attempt_id = latestSucc.successor_attempt_id;
				} else if (lastCollected) {
					rootState.attempt_id = activeClaimedRev !== undefined ? `${lastCollected.instance_id}.${activeClaimedRev}` : lastCollected.attempt_id;
					if (activeClaimedRev !== undefined && !collected.final_record) {
						const rdyFile = readyPath(manifest.session_dir, lastCollected.instance_id);
						let alive = false;
						if (existsSync(rdyFile)) {
							try { alive = processAlive(parseWorkerReady(readJson<unknown>(rdyFile))); } catch { /* ignore */ }
						}
						if (alive) {
							rootState.execution = "running";
							rootState.state = "working";
							rootState.execution_reason = `revising on ${lastCollected.model} (attempt ${activeClaimedRev})`;
							rootState.parked = false;
							delete rootState.error;
							settledPending.delete(rootState.node_id);
							if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
						}
					} else if (rootLoop && lastCollected.instance_id === latestSucc?.successor_instance_id && !collected.final_record) {
						const lastResFile = resultPath(manifest.session_dir, lastCollected.attempt_id);
						if (existsSync(lastResFile)) {
							try {
								const lastComp = parseCompletion(readJson<unknown>(lastResFile), {
									...expectationFor(manifest, rootEntry),
									instance_id: lastCollected.instance_id,
									persona_name: latestSucc.successor_persona,
									attempt_id: lastCollected.attempt_id,
								});
								const existingIdx = results.findIndex(r => r.node_id?.toLowerCase() === rootEntry.node_id.toLowerCase());
								const lastResult = { ...lastComp.result, node_id: rootEntry.node_id };
								if (existingIdx >= 0) results[existingIdx] = lastResult;
								else results.push(lastResult);
								rootState.result_status = lastComp.result.status;
								rootState.summary = lastComp.result.summary;
								rootState.delivery = lastComp.delivery;
								rootState.execution = executionFromResult(lastComp.result.status).state;
								rootState.execution_reason = lastComp.result.summary;
								if (rootLoop.reviewer === rootEntry.instance_id && reviewVerdict(rootLoop, lastComp.result) === "reject") {
									rootState.execution = "waiting";
								}
								if (lastComp.result.status === "success" && lastCollected.outcome !== "rejected") {
									const rdyFile = readyPath(manifest.session_dir, lastCollected.instance_id);
									let alive = false;
									if (existsSync(rdyFile)) {
										try { alive = processAlive(parseWorkerReady(readJson<unknown>(rdyFile))); } catch { /* ignore */ }
									}
									if (alive) {
										rootState.state = "done";
										rootState.parked = true;
									}
								}
							} catch { /* keep prior projection */ }
						}
					}
				}
				const summary = summarizeLadder({
					ladder: rootEntry.model_ladder,
					attempts: collected.attempts,
					remaining_run_budget: lastCollected?.outcome === "rejected" ? undefined : runBudgetInfo.remaining,
					cap_label: runBudgetInfo.cap_label,
					in_review_loop: isLoopBuilder,
					active_attempt: activeSucc,
				});
				rootState.current_model = summary.current_model;
				rootState.ladder_rung = summary.current_rung_index + 1;
				rootState.ladder_total_rungs = summary.total_rungs;
				rootState.ladder_try = summary.current_try_in_rung;
				rootState.ladder_rung_tries = summary.rung_tries_allowed;
				rootState.ladder_attempts = collected.attempts;
				rootState.ladder_history = buildLadderReportHistory(rootEntry.model_ladder, collected.attempts, {
					in_review_loop: isLoopBuilder,
					has_persona_fallback: Boolean(isLoopBuilder && rootLoop?.fallback?.instance_id),
				});
				if (collected.final_record) {
					const revDecision = rootLoop && readFinalization(manifest.session_dir, manifest.task_id, rootLoop, rootLoop.reviewer, manifest.topology, manifest.version);
					const finalRec = collected.final_record;
					rootState.ladder_final = finalRec;
					// Finding 5: keep model, rung, try, and rung_tries coherent from the final record (never mixed with last attempt).
					rootState.current_model = finalRec.last_model;
					rootState.ladder_rung = finalRec.last_rung_index + 1;
					rootState.ladder_total_rungs = rootEntry.model_ladder.length;
					rootState.ladder_try = finalRec.last_try_in_rung;
					rootState.ladder_rung_tries = rootEntry.model_ladder[finalRec.last_rung_index]?.tries ?? finalRec.last_try_in_rung;
					rootState.waiting_for_next_agent = false;
					// BUG-19: recompute model_failure_cause strictly from the final attempt, never a stale earlier rung.
					const finalAttempt = collected.attempts.find(att => att.attempt_id === finalRec.last_attempt_id);
					if (finalAttempt?.model_failure_cause) rootState.model_failure_cause = finalAttempt.model_failure_cause;
					else delete rootState.model_failure_cause;
					// BUG-18 & Finding 6: reconcile results strictly against final_record.last_key,
					// and distinguish missing result file from an unreadable/corrupt one.
					const finalResultFile = resultPath(manifest.session_dir, finalRec.last_key);
					const existingResIdx = results.findIndex(r => r.node_id?.toLowerCase() === rootEntry.node_id.toLowerCase());
					let finalComp: WorkerCompletion | undefined;
					let finalResultError: string | undefined;
					if (existsSync(finalResultFile)) {
						try {
							finalComp = parseCompletion(readJson<unknown>(finalResultFile), {
								...expectationFor(manifest, rootEntry),
								instance_id: finalRec.last_instance_id,
								persona_name: rootEntry.persona_name,
								attempt_id: finalRec.last_attempt_id,
							});
						} catch (error) {
							finalResultError = `${nodeLabel(rootEntry)} (${finalRec.last_attempt_id}): unusable final result record: ${errorMessage(error)}`;
						}
					}
					if (finalComp) {
						const finalResult = { ...finalComp.result, node_id: rootEntry.node_id };
						if (existingResIdx >= 0) results[existingResIdx] = finalResult;
						else results.push(finalResult);
						rootState.result_status = finalComp.result.status;
						rootState.summary = finalComp.result.summary;
						rootState.delivery = finalComp.delivery;
						rootState.usage = readCompletionUsage(finalComp, rootEntry.kind);
						rootState.ladder_final_has_result = true;
						delete rootState.ladder_final_result_error;
					} else {
						if (existingResIdx >= 0) results.splice(existingResIdx, 1);
						delete rootState.result_status;
						delete rootState.summary;
						delete rootState.delivery;
						delete rootState.usage;
						rootState.ladder_final_has_result = false;
						if (finalResultError) {
							rootState.ladder_final_result_error = finalResultError;
						} else {
							delete rootState.ladder_final_result_error;
						}
					}
					if (finalResultError) {
						rootState.error = finalResultError;
						rootState.execution = "needs_attention";
						rootState.execution_reason = finalResultError;
						rootState.state = "error";
						if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
						if (!workerErrors.some(err => err.includes(finalResultError!))) workerErrors.push(finalResultError);
						continue;
					}
					if ((finalRec.final_outcome === "success" || finalRec.final_outcome === "partial") && !finalComp) {
						const missingErr = `${nodeLabel(rootEntry)} (${finalRec.last_attempt_id}): final ${finalRec.final_outcome} record has no result file`;
						rootState.ladder_final_result_error = missingErr;
						rootState.error = missingErr;
						rootState.execution = "needs_attention";
						rootState.execution_reason = missingErr;
						rootState.state = "error";
						if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
						if (!workerErrors.some(err => err.includes(missingErr))) workerErrors.push(missingErr);
						continue;
					}
					settledPending.add(rootState.node_id);
					unsettledReviews.delete(rootState.node_id);
					for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
						if (workerErrors[idx]!.startsWith(`${nodeLabel(rootEntry)}:`)) workerErrors.splice(idx, 1);
					}
					if (finalRec.final_outcome === "exhausted" || finalRec.final_outcome === "failure") {
						if ((isLoopBuilder || rootLoop?.reviewer === rootEntry.instance_id) && revDecision?.exhausted?.state === "needs_attention") {
							rootState.execution = "needs_attention";
							settledAttention.add(rootState.node_id);
						} else {
							rootState.execution = "failed";
						}
						rootState.state = "done";
						rootState.execution_reason = finalRec.reason;
						rootState.error = finalRec.reason;
					} else if (finalRec.final_outcome === "blocked") {
						rootState.execution = "blocked";
						rootState.state = "done";
						rootState.execution_reason = finalRec.reason;
						delete rootState.error;
					} else if (finalRec.final_outcome === "cancelled") {
						rootState.execution = "cancelled";
						rootState.state = "done";
						rootState.execution_reason = finalRec.reason;
						delete rootState.error;
					} else if (finalRec.final_outcome === "partial") {
						rootState.execution = "partial";
						rootState.state = "done";
						rootState.execution_reason = finalRec.reason;
						delete rootState.error;
					} else if (finalRec.final_outcome === "success") {
						rootState.execution = "succeeded";
						rootState.state = "done";
						rootState.execution_reason = finalRec.reason;
						delete rootState.error;
					}
					if (rootLoop?.reviewer === rootEntry.instance_id && revDecision) {
						rootState.finalized = true;
						rootState.parked = false;
						const blocked = blockedReviewForwardEdge(rootLoop, revDecision, rootEntry.node_id, {
							state: rootState.execution, reason: rootState.execution_reason, causes: rootState.execution_causes,
						});
						if (blocked) closedReviewEdges.set(rootEntry.instance_id, blocked);
					}
					continue;
				}
				const commitErr = readLadderCommitError(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
				if (commitErr && !collected.final_record && !collected.cancelled) {
					rootState.waiting_for_next_agent = false;
					rootState.execution = "needs_attention";
					rootState.execution_reason = commitErr.error;
					rootState.error = commitErr.error;
					if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
					if (!workerErrors.some(err => err.includes(commitErr.error))) {
						workerErrors.push(`${nodeLabel(rootEntry)}: ${commitErr.error}`);
					}
					continue;
				}
				const rootTerminalOpen = rootEntry.status !== "closed" && rootEntry.status !== "planned";
				const nodeClosePrefix = `${nodeLabel(rootEntry)}:`;
				const succClosePrefix = `${rootEntry.node_id} (`;
				const succLabelClosePrefix = `${nodeLabel(rootEntry)} (`;
				const activeSuccHasHandle = Boolean(
					latestSucc && (latestSucc.host_ref || latestSucc.tab_id || latestSucc.pane_id || latestSucc.terminal_id),
				);
				const openCloseError = !collected.final_record && collected.cancelled
					? manifest.cleanup_errors?.find(err =>
						(rootTerminalOpen && err.startsWith(nodeClosePrefix)) ||
						(activeSuccHasHandle && (err.startsWith(succLabelClosePrefix) || err.startsWith(succClosePrefix))) ||
						(rootTerminalOpen && err.startsWith(succClosePrefix)),
					)
					: undefined;
				if (openCloseError) {
					rootState.waiting_for_next_agent = false;
					rootState.execution = "needs_attention";
					rootState.execution_reason = openCloseError;
					rootState.error = openCloseError;
					if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
					if (!workerErrors.includes(openCloseError)) {
						workerErrors.push(openCloseError);
					}
					continue;
				}
				if (collected.has_stopped_for_attention && !collected.pending && !collected.root_blocked) {
					const reason = collected.attempts.find(a => a.outcome === "stopped_for_attention")?.reason
						?? (summary.next_step.action === "needs_attention" ? summary.next_step.reason : "Model ladder stopped for attention");
					rootState.waiting_for_next_agent = false;
					rootState.execution = "needs_attention";
					rootState.execution_reason = reason;
					rootState.error ??= reason;
					if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
					if (!workerErrors.some(err => err.includes(reason))) {
						workerErrors.push(`${nodeLabel(rootEntry)}: ${reason}`);
					}
					continue;
				}
				// r2 #5: when a builder's standing partial is followed by unreachable rungs and the loop's next
				// member allows partial, show the node waiting for review on the partial attempt's model/rung
				// instead of surfacing the unreachable rung's outage as needs_attention.
				const waitingForPartialReview = !collected.final_record && isLoopBuilder && rootLoop &&
					summary.next_step.action === "finished" &&
					summary.next_step.final_outcome === "partial" &&
					summary.next_step.last_partial_stands &&
					summary.next_step.ended_unreachable && (() => {
						const rootCfg = readRootWorkerConfigSafe(manifest.session_dir, rootEntry.instance_id);
						return Boolean(rootCfg && loopAllowsStandingPartial(rootCfg, rootLoop));
					})();
				if (waitingForPartialReview && summary.next_step.action === "finished") {
					const standingStep = summary.next_step;
					const standing = standingStep.standing_instance_id && standingStep.standing_attempt_id
						? collected.attempts.find(att => att.instance_id === standingStep.standing_instance_id && att.attempt_id === standingStep.standing_attempt_id)
						: undefined;
					if (standing) {
						rootState.current_model = standing.model;
						rootState.ladder_rung = standing.rung_index + 1;
						rootState.ladder_total_rungs = rootEntry.model_ladder.length;
						rootState.ladder_try = standing.try_in_rung;
						rootState.ladder_rung_tries = rootEntry.model_ladder[standing.rung_index]?.tries ?? standing.try_in_rung;
						rootState.waiting_for_next_agent = false;
						rootState.execution = "waiting";
						rootState.state = "waiting";
						rootState.execution_reason = `waiting for review of partial result on ${standing.model} (attempt ${standing.attempt})`;
						delete rootState.error;
						delete rootState.model_failure_cause;
						for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
							if (workerErrors[idx]!.startsWith(`${nodeLabel(rootEntry)}:`)) workerErrors.splice(idx, 1);
						}
						if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
						continue;
					}
				}
				const succWaitingToStart = latestSucc && (
					latestSucc.phase === "committed" || latestSucc.phase === "fencing_original" || latestSucc.phase === "launching"
				);
				const needsNextAgent = !collected.pending && !collected.root_blocked && !collected.cancelled && (
					summary.next_step.action === "fresh_same_rung" || summary.next_step.action === "next_rung" ||
					(summary.next_step.action === "continue_in_session" && isLoopBuilder && Boolean(rootLoop && lastCollected && isParkedBuilderUnavailable(manifest, rootLoop, lastCollected)))
				);
				const succProgress = (() => {
					if (!latestSucc || collected.final_record) return undefined;
					try {
						const p = readJson<ProgressSnapshot>(join(manifest.session_dir, `${latestSucc.successor_instance_id}.progress.json`));
						if (p.token === manifest.token && (!hasReviewPlan || p.attempt_id === latestSucc.successor_attempt_id)) return p;
					} catch { /* no heartbeat yet */ }
					return undefined;
				})();
				if (succProgress?.state === "waiting" && Number.isFinite(succProgress.checkout_wait_since) && typeof succProgress.checkout_wait_reason === "string" && succProgress.checkout_wait_reason.trim()) {
					rootState.checkout_wait_since = succProgress.checkout_wait_since;
					rootState.checkout_wait_reason = succProgress.checkout_wait_reason;
					rootState.waiting_for_next_agent = false;
					rootState.execution = "waiting";
					rootState.state = "waiting";
					rootState.execution_reason = succProgress.checkout_wait_reason;
					delete rootState.error;
					if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
					for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
						if (workerErrors[idx]!.startsWith(`${nodeLabel(rootEntry)}:`)) workerErrors.splice(idx, 1);
					}
				} else if (succWaitingToStart || needsNextAgent) {
					const waitingReason = succWaitingToStart ? latestSucc!.trigger_reason : summary.next_step.reason;
					rootState.waiting_for_next_agent = true;
					rootState.execution = "waiting";
					rootState.state = "waiting";
					rootState.execution_reason = `waiting for next agent on ${summary.current_model} (try ${summary.current_try_in_rung}/${summary.rung_tries_allowed}, rung ${summary.current_rung_index + 1}/${summary.total_rungs}): ${waitingReason}`;
					delete rootState.error;
					if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
					for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
						if (workerErrors[idx]!.startsWith(`${nodeLabel(rootEntry)}:`)) workerErrors.splice(idx, 1);
					}
				} else {
					rootState.waiting_for_next_agent = false;
				}
			} catch (error) {
				const reason = errorMessage(error);
				rootState.error ??= reason;
				rootState.execution = "needs_attention";
				rootState.execution_reason = reason;
				if (!pending.includes(rootState.node_id)) pending.push(rootState.node_id);
			}
		}
		}
	}
	for (const agent of agents) {
		if (deadFeedbackMembers.has(agent.node_id) && agent.parked) {
			agent.parked = false;
			unsettledReviews.delete(agent.node_id);
		} else {
			deadFeedbackMembers.delete(agent.node_id);
		}
	}
	const orderedManifest: AgentLaunch[] = [];
	const visitedInstance = new Set<string>();
	const visitingInstance = new Set<string>();
	const visitManifest = (entry: AgentLaunch) => {
		if (visitedInstance.has(entry.instance_id) || visitingInstance.has(entry.instance_id)) return;
		visitingInstance.add(entry.instance_id);
		for (const sourceId of inboundEdgesOf(entry)) {
			const srcEntry = entryByInstance.get(sourceId);
			if (srcEntry) visitManifest(srcEntry);
		}
		visitingInstance.delete(entry.instance_id);
		visitedInstance.add(entry.instance_id);
		orderedManifest.push(entry);
	};
	for (const entry of manifest.pane_manifest) visitManifest(entry);
	for (const entry of manifest.pane_manifest) {
		if (!visitedInstance.has(entry.instance_id)) orderedManifest.push(entry);
	}
	for (const entry of orderedManifest) {
		const inbound = inboundEdgesOf(entry);
		const deadFeedbackSource = deadFeedbackTargets.get(entry.instance_id);
		if (!inbound.length && !deadFeedbackSource) continue;
		const destState = stateByInstance.get(entry.instance_id)!;
		const destLoop = reviewLoopFor(manifest.review_plan, entry.instance_id);
		const edgeStates: Record<string, EdgeState> = {};
		for (const sourceId of inbound) {
			const srcState = stateByInstance.get(sourceId);
			if (!srcState) continue;
			const view = handoffs.get(`${sourceId}->${entry.instance_id}`);
			const edgePolicy = inbound.length > 1
				? effectiveDependencyPolicy(entry.join_policy, dependencyPolicyOf(entry, true))
				: (dependencyPolicyOf(entry, true) ?? "require_success");
			const closed = view?.state !== "accepted" ? closedReviewEdges.get(sourceId) : undefined;
			// A finalized decision in a graph run can settle an unadmitted or dependency-timed-out successor before its worker polls, or add causes to an already-blocked one.
			const isDependencyTimeoutReason = (reason: string | undefined): boolean =>
				!!reason && /^No (?:upstream|useful|predecessor) progress or handoff from /.test(reason);
			const clearTimeoutWorkerError = (nodeEntry: AgentLaunch, nodeState: AgentState) => {
				nodeState.error = undefined;
				const prefix = `${nodeLabel(nodeEntry)}: needs attention: `;
				for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
					if (workerErrors[idx].startsWith(prefix)) workerErrors.splice(idx, 1);
				}
			};
			const alreadyBlocked = destState.execution === "blocked";
			const timedOutWaiting = manifest.topology === "graph" && destState.execution === "needs_attention" &&
				!destState.result_status && isDependencyTimeoutReason(destState.execution_reason);
			if (closed && (destState.execution === "pending" || destState.execution === "waiting" || timedOutWaiting || alreadyBlocked || settledByReview.has(destState.node_id))) {
				const existingCauses = new Set(timedOutWaiting ? [] : destState.execution_causes.map(c => `${c.node_id}/${c.state}/${c.check?.name ?? ""}`));
				if (timedOutWaiting) destState.execution_causes = [];
				let addedCause = false;
				for (const cause of closed.causes) {
					const causeKey = `${cause.node_id}/${cause.state}/${cause.check?.name ?? ""}`;
					if (!existingCauses.has(causeKey)) { existingCauses.add(causeKey); destState.execution_causes.push(cause); addedCause = true; }
				}
				if (timedOutWaiting) clearTimeoutWorkerError(entry, destState);
				if ((!alreadyBlocked && !settledByReview.has(destState.node_id)) || timedOutWaiting) {
					destState.execution = "blocked";
					destState.execution_reason = closed.reason;
					destState.state = "done";
					settledByReview.add(destState.node_id);
					if (repair && !factoryManaged && timedOutWaiting && manifest.review_plan) {
						repair.persistBlockedDisposition({
							manifest,
							entry,
							key: keyFor(entry),
							attemptId: destState.attempt_id,
							reason: destState.execution_reason,
							causes: destState.execution_causes,
							nowIso,
						});
					}
				} else if (addedCause && closed.reason && !destState.execution_reason?.includes(closed.reason)) {
					destState.execution_reason = destState.execution_reason
						? `${destState.execution_reason}; ${closed.reason}`
						: closed.reason;
				}
			}
			const sourceLoop = reviewLoopFor(manifest.review_plan, sourceId);
			const edgePendingReview = unsettledReviews.has(srcState.node_id) && (!sourceLoop || sourceLoop !== destLoop);
			const edgeState = closed ? "dead" : deriveEdgeState({
				sourceExecution: edgePendingReview ? "waiting" : srcState.execution,
				dependencyPolicy: edgePolicy,
				handoffClaimed: view?.state === "accepted",
			});
			edgeStates[srcState.node_id] = edgeState;
			if (destState.execution === "blocked" && !closed && edgeState === "dead") {
				const adm = decideAdmission({
					policy: edgePolicy,
					predecessor: { node_id: srcState.node_id, execution: { state: srcState.execution, causes: srcState.execution_causes, reason: srcState.execution_reason } },
					checks: [],
				});
				if (!adm.admit && adm.outcome === "blocked") {
					const existingCauses = new Set(destState.execution_causes.map(c => `${c.node_id}/${c.state}/${c.check?.name ?? ""}`));
					let addedCause = false;
					for (const cause of adm.causes) {
						const causeKey = `${cause.node_id}/${cause.state}/${cause.check?.name ?? ""}`;
						if (!existingCauses.has(causeKey)) { existingCauses.add(causeKey); destState.execution_causes.push(cause); addedCause = true; }
					}
					if (addedCause && adm.reason && !destState.execution_reason?.includes(adm.reason)) {
						destState.execution_reason = destState.execution_reason && adm.reason.startsWith(destState.execution_reason)
							? adm.reason
							: destState.execution_reason
								? `${destState.execution_reason}; ${adm.reason}`
								: adm.reason;
					}
				}
			}
		}
		if (deadFeedbackSource) edgeStates[deadFeedbackSource] = "dead";
		destState.edge_states = edgeStates;
	}
	if (manifest.topology === "graph" && manifest.review_plan && (settledByReview.size > 0 || agents.some(agent => agent.execution === "blocked"))) {
		const isDependencyTimeoutReason = (reason: string | undefined): boolean =>
			!!reason && /^No (?:upstream|useful|predecessor) progress or handoff from /.test(reason);
		let changed = true;
		while (changed) {
			changed = false;
			for (const entry of orderedManifest) {
				const destState = stateByInstance.get(entry.instance_id)!;
				const timedOut = destState.execution === "needs_attention" && !destState.result_status && isDependencyTimeoutReason(destState.execution_reason);
				if (destState.execution !== "pending" && destState.execution !== "waiting" && !timedOut) continue;
				for (const sourceId of inboundEdgesOf(entry)) {
					const srcState = stateByInstance.get(sourceId);
					if (!srcState || srcState.execution !== "blocked") continue;
					if (timedOut) {
						destState.error = undefined;
						const prefix = `${nodeLabel(entry)}: needs attention: `;
						for (let idx = workerErrors.length - 1; idx >= 0; idx--) {
							if (workerErrors[idx].startsWith(prefix)) workerErrors.splice(idx, 1);
						}
					}
					destState.execution = "blocked";
					destState.state = "done";
					destState.execution_reason = srcState.execution_reason ?? `${srcState.node_id} is blocked`;
					destState.execution_causes = srcState.execution_causes.length
						? [...srcState.execution_causes]
						: [{ node_id: srcState.node_id, state: "blocked", reason: srcState.execution_reason ?? "blocked" }];
					if (destState.edge_states) destState.edge_states[srcState.node_id] = "dead";
					settledByReview.add(destState.node_id);
					if (repair && !factoryManaged && timedOut && manifest.review_plan) {
						repair.persistBlockedDisposition({
							manifest,
							entry,
							key: keyFor(entry),
							attemptId: destState.attempt_id,
							reason: destState.execution_reason,
							causes: destState.execution_causes,
							nowIso,
						});
					}
					changed = true;
					break;
				}
			}
		}
	}
	const waitingOn = (id: string) => {
		const source = reviewAttempts.get(id)?.source;
		return source ? [source] : inboundEdgesOf(entryByInstance.get(id)!);
	};
	for (const agent of agents) {
		if (agent.execution === "running" && !agent.cancelling && humanWaits.has(agent.instance_id)) agent.wait_reason = "human";
	}
	for (const agent of agents) {
		if (agent.execution !== "waiting" || agent.ownership_status === "waiting" || agent.parked) continue;
		const upstream = new Set(waitingOn(agent.instance_id));
		if (!upstream.size) continue;
		agent.wait_reason = "dependency";
		for (const id of upstream) {
			const parent = stateByInstance.get(id);
			if (parent?.wait_reason === "human") { agent.wait_reason = "upstream_human"; break; }
			if (parent?.execution === "waiting" || parent?.execution === "pending") {
				for (const predecessor of waitingOn(id)) upstream.add(predecessor);
			}
		}
	}
	const humanWaitingLoopMembers = new Map<string, string>();
	for (const loop of manifest.review_plan?.loops ?? []) {
		const waitingInstance = loop.members.find(instanceId => stateByInstance.get(instanceId)?.wait_reason === "human");
		if (!waitingInstance) continue;
		const waitingNodeId = stateByInstance.get(waitingInstance)!.node_id;
		for (const instanceId of loop.members) humanWaitingLoopMembers.set(instanceId, waitingNodeId);
	}
	for (const agent of agents) {
		if (!agent.ownership_waiting_on?.length) continue;
		agent.ownership_waiting_on = agent.ownership_waiting_on.map(holder => {
			const holderAgent = stateByInstance.get(holder.instance_id);
			const humanWaitNode = holderAgent?.wait_reason === "human" ? holderAgent.node_id : humanWaitingLoopMembers.get(holder.instance_id);
			if (holder.status !== "running" || !humanWaitNode) return holder;
			return { ...holder, human_wait_node_id: humanWaitNode };
		});
	}
	const writeScopeEntries: Array<{ key: string; agent: AgentState; write_scope?: WriteScopeAssessment }> = [];
	for (const agent of agents) {
		const entry = entryByInstance.get(agent.instance_id);
		if (!entry) continue;
		const attempt = attemptNumber(agent.attempt_id);
		const read = readAttemptWriteScope(manifest, entry, attempt, agent.execution);
		if (read.error) workerErrors.push(read.error);
		if (read.assessment) {
			agent.write_scope = read.assessment;
			writeScopeEntries.push({
				key: attemptKey(manifest.review_plan, agent.instance_id, attempt),
				agent,
				write_scope: read.assessment,
			});
		}
	}
	if (writeScopeEntries.length > 1) {
		applyIntraRunConcurrencyAttribution(writeScopeEntries);
		for (const item of writeScopeEntries) {
			if (item.write_scope) item.agent.write_scope = item.write_scope;
		}
	}
	const outcome = aggregateRun([...agents.map(agent => unsettledReviews.has(agent.node_id) && agent.execution !== "needs_attention" ? "waiting" as const : agent.execution), ...(failFastInfo.error ? ["needs_attention" as const] : [])]);
	// Exhaustion needs an operator's attention, but leaves no attempt that can still run.
	if (settledAttention.size > 0 && settledAttention.size === outcome.counts.needs_attention &&
		!outcome.counts.pending && !outcome.counts.waiting && !outcome.counts.running) outcome.terminal = true;
	const status: RunStatus = {
		manifest, results, pending: pending.filter(node => !settledByReview.has(node) && !settledPending.has(node) && !deadFeedbackMembers.has(node)),
		delivery_errors: deliveryErrors, worker_errors: workerErrors, agents, outcome,
		...(runEscalation ? { escalation: runEscalation } : {}),
	};
	const steering = steeringProjection(manifest, agents, outcome);
	if (steering) status.steering = steering;
	const cleanupEval = evaluateAutomaticCleanup(deps, status);
	if (!cleanupEval.ready && cleanupEval.waitReason) status.cleanup_wait_reason = cleanupEval.waitReason;
	return status;
}

export function observeList(deps: ObservationDeps, limit = 10): BootstrapManifest[] {
	return deps.store.list(limit).map(manifest => observeManifest(deps, manifest));
}

export function observeStatus(deps: ObservationDeps, taskId: string, cwd?: string, options?: StatusOptions): RunStatus {
	assertSafeManagedFallbackManifest(deps, taskId, cwd);
	return observeRunStatus(deps, observeManifest(deps, deps.store.load(taskId, cwd)), undefined, options);
}

/** Visibility-only read that can render an explicit unavailable result after session files are removed. */
export function observeStatusForVisibility(deps: ObservationDeps, taskId: string, cwd?: string, options?: StatusOptions): RunStatus {
	assertSafeManagedFallbackManifest(deps, taskId, cwd);
	return observeRunStatus(deps, observeManifest(deps, deps.store.load(taskId, cwd, true)), undefined, options);
}

export function readNodeAttemptCounts(manifest: BootstrapManifest): { counts?: NodeAttemptCount[]; error?: string } {
	if (manifest.version === 1 || manifest.session_dir_removed) return {};
	try {
		const index = readValidatedUpstreamIndex(manifest.session_dir, manifest.task_id, manifest.pane_manifest);
		if (!index) {
			if (manifest.status === "applied" || manifest.status === "cleaned") {
				return { error: "Missing upstream-index.json for released run" };
			}
			return {};
		}
		return { counts: deriveNodeAttemptCountsFromIndex(index, manifest.pane_manifest) };
	} catch (error) {
		return { error: `Unusable upstream-index.json: ${errorMessage(error)}` };
	}
}

function reportableModelFailure(agent: AgentState): ModelFailureCause | undefined {
	return agent.execution === "needs_attention" && !agent.result_status ? agent.model_failure_cause : undefined;
}

function reportableAttemptFailure(agent: AgentState): string | undefined {
	if (agent.result_status || (agent.execution !== "needs_attention" && agent.execution !== "failed")) return undefined;
	const cause = reportableModelFailure(agent);
	if (cause) return modelFailureLabel(cause);
	return agent.last_response || agent.provider_error ? agent.error : undefined;
}

/** The manual report can account for a recorded resultless failure, but not unrelated unfinished work. */
export function reportHasOnlyModelFailuresOutstanding(status: RunStatus): boolean {
	const failures = new Map(status.agents.flatMap(agent => {
		const failure = reportableAttemptFailure(agent);
		return failure ? [[agent.node_id, `${nodeLabel(agent)}: ${failure}`] as const] : [];
	}));
	const messages = new Set<string>(failures.values());
	return failures.size > 0 && !status.delivery_errors.length
		&& status.pending.every(node => failures.has(node)) && status.worker_errors.every(error => messages.has(error));
}

/**
 * One entry per node, from recorded results (or the explicit ones given) and the records of nodes that never executed, with review-loop
 * history. Reads only; shared by the persisted report and the read-only managed report. `allowUnreported` leaves nodes that have neither
 * a result nor a not-executed record out instead of failing, so a read-only report can say they are missing.
 */
export function assembleReportEntries(
	status: RunStatus,
	results: Array<Omit<BootstrapResult, "agent_name"> & { agent_name?: string }> | undefined,
	options: { allowUnreported?: boolean } = {},
): ReportEntry[] {
	const entries = status.manifest.pane_manifest;
	const agentByNode = new Map(status.agents.map(agent => [agent.node_id, agent]));
	const executionByNode = status.manifest.review_plan ? agentByNode : undefined;
	// Nodes that never executed are reported from their records; they have no worker result and cannot be given one.
	const notExecuted = new Map<AgentLaunch, AgentState>();
	status.agents.forEach((agent, index) => { if (!agent.result_status && (NOT_EXECUTED_STATES as readonly string[]).includes(agent.execution)) notExecuted.set(entries[index], agent); });
	const seen = new Set<AgentLaunch>();
	// Shared helper for finalized ladder failures that left no result file (Finding 6 & #12).
	const buildFinalNoResultEntry = (
		entry: AgentLaunch,
		agent: AgentState,
		undeliveredEdges: Array<{ destination: string; reason: string }>,
	): ReportEntry | undefined => {
		const finalRec = agent.ladder_final;
		if (!finalRec || agent.ladder_final_has_result) return undefined;
		if (agent.ladder_final_result_error) return undefined;
		if (finalRec.final_outcome !== "failure" && finalRec.final_outcome !== "exhausted") return undefined;
		const skipped = skippedLadderRungs(agent.ladder_attempts);
		const reason = finalRec.reason ?? agent.execution_reason ?? agent.error ?? "Model ladder ended without recording a result";
		const shared = {
			agent_name: entry.persona_name,
			node_id: entry.node_id,
			...(entry.kind === "command" ? { kind: "command" as const } : entry.kind === "delegate" ? { kind: "delegate" as const } : {}),
			summary: reason,
			detail: "",
			execution_reason: reason,
			causes: agent.execution_causes,
			...(skipped.length ? { skipped_ladder_rungs: skipped } : {}),
			...(agent.ladder_history ? { ladder_history: agent.ladder_history } : {}),
			...(undeliveredEdges.length ? { undelivered_edges: undeliveredEdges } : {}),
			...(agent.risk_lane ? { risk_lane: agent.risk_lane } : {}),
			...(agent.write_scope ? { write_scope: agent.write_scope } : {}),
		};
		if (agent.execution === "needs_attention" && agent.model_failure_cause) {
			return {
				...shared,
				status: "needs_attention",
				execution_state: "needs_attention",
				model_failure_cause: agent.model_failure_cause,
			};
		}
		return {
			...shared,
			status: "failure",
			execution_state: agent.execution,
			...(agent.model_failure_cause ? { model_failure_cause: agent.model_failure_cause } : {}),
		};
	};
	const undeliveredEdgesFor = (observedAgent: AgentState | undefined) => observedAgent
		? (observedAgent.handoffs_out ? Object.values(observedAgent.handoffs_out) : observedAgent.handoff_out ? [observedAgent.handoff_out] : [])
			.filter(view => Boolean(view.not_delivered_reason))
			.map(view => ({
				destination: entries.find(item => item.instance_id === view.destination)?.node_id ?? view.destination,
				reason: `not delivered (${view.not_delivered_reason})`,
			}))
		: [];
	// Explicit results are attributed to a node: by node_id, or by persona name when exactly one node uses that persona.
	const collected: ReportEntry[] = (results ?? status.results).map(result => {
		const entry = resultNode(entries, result, status.manifest.review_plan);
		if (!entry || seen.has(entry)) throw new Error(`Unknown or duplicate result agent: ${result.node_id ?? result.agent_name}`);
		const skipped = notExecuted.get(entry);
		if (skipped) throw new Error(`Node ${entry.node_id} did not execute (${skipped.execution}); it cannot have a result`);
		seen.add(entry);
		const observedAgent = agentByNode.get(entry.node_id);
		const modelFailureCause = observedAgent?.model_failure_cause;
		const skippedRungs = skippedLadderRungs(observedAgent?.ladder_attempts);
		const observed = executionByNode?.get(entry.node_id) ?? (observedAgent?.ladder_final ? observedAgent : undefined);
		const undeliveredEdges = undeliveredEdgesFor(observedAgent);
		if (observedAgent?.ladder_final && !observedAgent.ladder_final_has_result) {
			if (observedAgent.ladder_final_result_error) {
				throw new Error(observedAgent.ladder_final_result_error);
			}
			const finalNoResult = buildFinalNoResultEntry(entry, observedAgent, undeliveredEdges);
			if (finalNoResult) return finalNoResult;
			throw new Error(`Node ${entry.node_id} finalized as ${observedAgent.ladder_final.final_outcome} without a valid final result`);
		}
		const reportedState = executionFromResult(result.status).state;
		const savedState = observed?.result_status ? executionFromResult(observed.result_status).state : reportedState;
		const includeExecutionReason = Boolean(
			observed?.execution_reason && (
				observed.execution !== savedState ||
				observed.ladder_final?.ended_unreachable ||
				observed.ladder_final?.capped_by
			),
		);
		return {
			...result, agent_name: result.agent_name ?? entry.persona_name, node_id: entry.node_id,
			...(entry.kind === "command" ? { kind: "command" as const } : entry.kind === "delegate" ? { kind: "delegate" as const } : {}),
			execution_state: observed?.execution ?? reportedState,
			...(modelFailureCause ? { model_failure_cause: modelFailureCause } : {}),
			...(skippedRungs.length ? { skipped_ladder_rungs: skippedRungs } : {}),
			...(observedAgent?.ladder_history ? { ladder_history: observedAgent.ladder_history } : {}),
			...(includeExecutionReason ? { execution_reason: observed!.execution_reason } : {}),
			...(observed?.execution_causes.length ? { causes: observed.execution_causes } : {}),
			...(undeliveredEdges.length ? { undelivered_edges: undeliveredEdges } : {}),
			...(observedAgent?.command_evidence ? { command_evidence: observedAgent.command_evidence } : {}),
			...(observedAgent?.delegate_evidence ? { delegate_evidence: observedAgent.delegate_evidence } : {}),
			...(observedAgent?.risk_lane ? { risk_lane: observedAgent.risk_lane } : {}),
			...(observedAgent?.write_scope ? { write_scope: observedAgent.write_scope } : {}),
			...(observedAgent?.usage ? { usage: observedAgent.usage } : {}),
		};
	});
	for (const entry of entries) {
		if (seen.has(entry) || notExecuted.has(entry)) continue;
		const agent = agentByNode.get(entry.node_id);
		if (agent?.ladder_final && !agent.ladder_final_has_result) {
			const finalNoResult = buildFinalNoResultEntry(entry, agent, undeliveredEdgesFor(agent));
			if (finalNoResult) {
				seen.add(entry);
				collected.push(finalNoResult);
			}
			continue;
		}
		const failure = agent && reportableAttemptFailure(agent);
		if (agent && failure) {
			const cause = reportableModelFailure(agent);
			seen.add(entry);
			const outcome = agent.execution === "failed"
				? { status: "failure", execution_state: "failed" } as const
				: { status: "needs_attention", execution_state: "needs_attention" } as const;
			collected.push({
				agent_name: entry.persona_name, node_id: entry.node_id, ...outcome,
				summary: failure, detail: "", causes: agent.execution_causes, ...(cause ? { model_failure_cause: cause } : {}),
				...projectFailureTrace(agent),
				...(agent.write_scope ? { write_scope: agent.write_scope } : {}),
			});
			continue;
		}
		if (agent?.ladder_attempts?.length && agent.execution === "failed" && !agent.result_status) {
			const skipped = skippedLadderRungs(agent.ladder_attempts);
			seen.add(entry);
			collected.push({
				agent_name: entry.persona_name, node_id: entry.node_id, status: "failure", execution_state: "failed",
				summary: agent.execution_reason ?? agent.error ?? "Model ladder failed without recording a result", detail: "",
				causes: agent.execution_causes,
				...(skipped.length ? { skipped_ladder_rungs: skipped } : {}),
				...(agent.ladder_history ? { ladder_history: agent.ladder_history } : {}),
				...(agent.write_scope ? { write_scope: agent.write_scope } : {}),
			});
		}
	}
	if (!options.allowUnreported && seen.size + notExecuted.size !== entries.length) throw new Error(`Report must include exactly one result for each planned agent${notExecuted.size ? ` that executed (${[...notExecuted.keys()].map(entry => entry.node_id).join(", ")} did not execute and are reported from their records)` : ""}`);
	for (const [entry, agent] of notExecuted) {
		const state = agent.execution as NotExecutedEntry["status"];
		const skipped = skippedLadderRungs(agent.ladder_attempts);
		collected.push({
			...(entry.kind === "command" ? { kind: "command" as const } : entry.kind === "delegate" ? { kind: "delegate" as const } : {}),
			agent_name: entry.persona_name,
			node_id: entry.node_id,
			status: state,
			...projectFailureTrace(agent),
			summary: `Not executed (${state}): ${agent.execution_reason ?? "no reason recorded"}`,
			detail: "",
			execution_state: state,
			causes: agent.execution_causes,
			...(skipped.length ? { skipped_ladder_rungs: skipped } : {}),
			...(agent.ladder_history ? { ladder_history: agent.ladder_history } : {}),
			...(agent.command_evidence ? { command_evidence: agent.command_evidence } : {}),
			...(agent.delegate_evidence ? { delegate_evidence: agent.delegate_evidence } : {}),
			...(agent.risk_lane ? { risk_lane: agent.risk_lane } : {}),
			...(agent.write_scope ? { write_scope: agent.write_scope } : {}),
		});
	}
	// Plan order for the nodes the report supplied no order for; explicit results keep the order they were given.
	if (!results) collected.sort((a, b) => entries.findIndex(entry => entry.node_id === a.node_id) - entries.findIndex(entry => entry.node_id === b.node_id));
	for (const result of collected) {
		const agent = executionByNode?.get(result.node_id!);
		const loop = agent && reviewLoopFor(status.manifest.review_plan, agent.instance_id);
		if (!agent || !loop) continue;
		const entry = entries.find(item => item.instance_id === agent.instance_id)!;
		const escStatus = status.escalation;
		const hasLoopEsc = Boolean(escStatus && (loop.target === agent.instance_id || loop.reviewer === agent.instance_id));
		const latest = Math.max(
			attemptNumber(agent.attempt_id),
			hasLoopEsc && escStatus?.fallback_attempt ? escStatus.fallback_attempt : 1,
		);
		const attempts: ReportReviewHistory["attempts"] = [];
		for (let number = 1; number <= latest; number++) {
			const attempt = reviewAttempt(status.manifest, entry, number, loop);
			if (attempt) attempts.push(attempt);
		}
		// Some terminal outcomes (such as a dispatcher cancellation) are derived from run records.
		const last = attempts.at(-1);
		if (last?.number === latest) {
			last.state = agent.execution;
			if (!last.risk_lane && agent.risk_lane) last.risk_lane = agent.risk_lane;
			if (!last.write_scope && agent.write_scope) last.write_scope = agent.write_scope;
		} else if (agent.execution_reason && agent.finalized && !hasLoopEsc) {
			attempts.push({ number: latest, state: agent.execution, summary: agent.execution_reason, ...(agent.risk_lane ? { risk_lane: agent.risk_lane } : {}), ...(agent.write_scope ? { write_scope: agent.write_scope } : {}) });
		}
		const ended = loop.reviewer === agent.instance_id && agent.finalized
			? agent.execution === "succeeded" && last?.verdict === loop.approve
				? `approved — ${last.summary}`
				: agent.execution_reason ?? agent.execution
			: undefined;
		if (agent.finalized) {
			for (let number = latest + 1; number <= loop.max_revisions + 1; number++) {
				const key = attemptKey(status.manifest.review_plan, entry.instance_id, number);
				if (!existsSync(resultPath(status.manifest.session_dir, key))) continue;
				const attempt = reviewAttempt(status.manifest, entry, number, loop);
				if (attempt) attempts.push({ ...attempt, unreviewed: true });
			}
		}
		// Report-only: derived from persisted records on the decision node, never fed back into routing, admission or spend.
		const suspicions = loop.reviewer === agent.instance_id
			? suspicionsForLoop({ sessionDir: status.manifest.session_dir, runId: status.manifest.task_id, plan: status.manifest.review_plan!, loop, attempts })
			: [];
		result.review_history = {
			version: 1,
			attempt_limit: loop.max_revisions + 1,
			attempts,
			...(ended ? { ended } : {}),
			...(suspicions.length ? { non_convergence: suspicions } : {}),
			...(hasLoopEsc && escStatus ? { escalation: escStatus } : {}),
		};
	}
	return collected;
}

/**
 * Read-only report for a factory-managed run, from authoritative recorded status and results alone. It never takes the run lock,
 * reconciles or persists anything, writes report files, accepts replacement results, cleans up or delivers; the guarded persisted
 * `report` stays refused for these runs. Missing, pending or damaged evidence is listed as such and never reported as success:
 * the run outcome is the one status derives from every node, not a tally of the entries that happen to have results.
 */
export function readOnlyReport(deps: ObservationDeps, taskId: string, cwd?: string): ReadOnlyReport {
	if (!isFactoryManagedRun(deps, taskId, cwd)) {
		throw new Error(`Run "${taskId}" is not factory-managed; use bootstrap_report to persist a standalone report`);
	}
	const status = observeStatusForVisibility(deps, taskId, cwd, { assessCheckout: true });
	const manifest = status.manifest;
	const results = assembleReportEntries(status, undefined, { allowUnreported: true });
	const reported = new Set(results.map(entry => entry.node_id));
	const unreported = manifest.pane_manifest.filter(entry => !reported.has(entry.node_id)).map(entry => {
		const agent = status.agents.find(item => item.node_id === entry.node_id);
		return { node_id: entry.node_id, agent_name: entry.persona_name, execution: agent?.execution ?? "unknown", ...(agent?.execution_reason ? { reason: agent.execution_reason } : {}) };
	});
	const issues: string[] = [];
	if (manifest.status === "error") issues.push(manifest.error ? `Run error: ${manifest.error}` : `Run is in error state (${manifest.phase})`);
	else if (manifest.status !== "applied") issues.push(`Run status is ${manifest.status}/${manifest.phase}, not a released run`);
	if (manifest.session_dir_removed) issues.push(manifest.session_files_deleted ? "Session files were explicitly deleted; recorded results are unavailable" : "Session files are unavailable (the project directory is missing); recorded results are unavailable");
	if (status.steering && !status.steering.available) issues.push(status.steering.unavailable_reason === "session_dir_removed"
		? "Steering notes are unavailable because session files were removed"
		: `Steering notes are unavailable: ${status.steering.error}`);
	if (status.pending.length) issues.push(`Pending: ${status.pending.join(", ")}`);
	for (const error of status.delivery_errors) issues.push(`Delivery error: ${error}`);
	for (const error of status.worker_errors) issues.push(`Worker error: ${error}`);
	for (const agent of status.agents) {
		if (agent.risk_lane?.unknown_scope && !agent.risk_lane.error) {
			issues.push(`Unknown risk-lane change scope for ${agent.node_id}: ${agent.risk_lane.reason ?? "missing or incomplete snapshot"}`);
		}
	}
	for (const node of unreported.filter(item => !status.pending.includes(item.node_id))) issues.push(`No recorded result for ${node.node_id} (${node.execution}${node.reason ? `: ${node.reason}` : ""})`);
	const nodeCounts = readNodeAttemptCounts(manifest);
	if (nodeCounts.error) issues.push(nodeCounts.error);
	const learnedConstraints = manifest.learned_constraints
		? { digest: manifest.learned_constraints.digest, used_ids: [...manifest.learned_constraints.used_ids] }
		: undefined;
	const factoryKnowledge = manifest.factory_knowledge
		? { digest: manifest.factory_knowledge.digest, topic_ids: [...manifest.factory_knowledge.topic_ids] }
		: undefined;
	return {
		read_only: true,
		complete: issues.length === 0 && status.outcome.terminal,
		issues,
		run_status: manifest.status,
		phase: manifest.phase,
		outcome: status.outcome,
		...(status.escalation ? { escalation: status.escalation } : {}),
		agents: status.agents,
		results,
		unreported,
		...(nodeCounts.counts ? { node_counts: nodeCounts.counts } : {}),
		...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}),
		...(factoryKnowledge ? { factory_knowledge: factoryKnowledge } : {}),
		...(status.steering ? { steering: status.steering } : {}),
		manifest,
	};
}

function directionAttempt(deps: ObservationDeps, request: StoredRequest, cwd: string, dbPath: string) {
	const status = observeStatus(deps, request.task_id, cwd);
	const { manifest } = status;
	const managed = manifest.factory_managed;
	if (!managed || managed.factory_id !== request.factory_id || managed.input_id !== request.input_id || managed.attempt_id !== request.attempt_id || managed.state_db_path !== dbPath) throw new Error("Run binding does not match the original direction request");
	if (manifest.session_dir_removed) throw new Error("Run evidence is missing");
	const entry = manifest.pane_manifest.find(agent => agent.node_id === request.node_id);
	const node = status.agents.find(agent => agent.node_id === request.node_id);
	if (!entry || !node) throw new Error("Original requester is missing from the run roster");
	const dir = manifest.session_dir;
	const key = request.node_attempt_id;
	const scoped = Boolean(manifest.review_plan);
	const matchesKey = (inst: string) =>
		scoped ? key.startsWith(`${inst}.`) && /^[1-9]\d*$/.test(key.slice(inst.length + 1)) : key === inst;
	let actorInstanceId = entry.instance_id;
	let actorPersona = entry.persona_name;
	let actorAttemptId = scoped ? key : entry.attempt_id;
	if (!matchesKey(entry.instance_id)) {
		let matched: SuccessionRecord | undefined;
		if (entry.model_ladder?.length) {
			try {
				matched = readNodeSuccessions(dir, manifest.task_id, entry.instance_id).find(
					rec => rec.node_id === entry.node_id && rec.root_instance_id === entry.instance_id && matchesKey(rec.successor_instance_id),
				);
			} catch { /* fall through to fail closed */ }
		}
		if (!matched) throw new Error("Request does not identify an attempt of the original node");
		actorInstanceId = matched.successor_instance_id;
		actorPersona = matched.successor_persona;
		actorAttemptId = scoped ? key : matched.successor_attempt_id;
	}
	const actorEntry: AgentLaunch = {
		...entry,
		instance_id: actorInstanceId,
		persona_name: actorPersona,
		attempt_id: actorAttemptId,
	};
	return { manifest, entry, actorEntry, actorInstanceId, actorPersona, actorAttemptId, node, dir, key, scoped };
}

/** Cheap discovery, not authority: only a candidate goes through full run and outcome verification. */
function hasExhaustionCandidate(taskId: string, cwd: string, definition: BoundDirectionDefinition): boolean {
	assertTaskId(taskId);
	const dir = join(cwd, ".pi", "agent-sessions", taskId);
	const reviewers = definition.agents.flatMap(({ node, decision }, i) => decision ? [{ instance: instanceForNode(node.node_id, i), decision }] : []);
	const hasAnyLadder = definitionHasAnyLadder(definition);
	if (!reviewers.length && !hasAnyLadder) return false;
	assertNoSymlinkPath(dir);
	// Missing directories are not proof that no request exists.
	const files = new Set(readdirSync(dir));
	if (hasAnyLadder && hasLadderCandidateInDir(files)) return true;
	for (const { instance, decision } of reviewers) {
		if (files.has(`${instance}.finalize.json`)) {
			const path = finalizePath(dir, instance);
			const header = readRegularJsonNoSymlink<Record<string, unknown>>(path, `review finalization (${path})`);
			if (header?.version !== 1 || header.exhausted !== undefined || header.settled_capacity !== undefined) return true;
			// A marker-less decision is normal for approval, but not for a reviewer-finalized rejection.
			if (header.run_id !== taskId || header.instance_id !== instance ||
				!Array.from({ length: decision.max_revisions + 1 }, (_, n) => `${instance}.${n + 1}`).includes(String(header.attempt_id))) return true;
			const key = String(header.attempt_id);
			if (header.finalized_by === instance) {
				if (!files.has(`${key}.result.json`)) {
					if (!files.has(`${key}.disposition.json`)) return true;
				} else {
					const completion = readRegularJsonNoSymlink<WorkerCompletion>(resultPath(dir, key), "decision result during exhaustion discovery");
					if (!completion?.result || (completion.result.status === "success" && completion.result.outputs?.[decision.field] !== decision.approve)) return true;
				}
			}
		} else {
			for (let n = 1; n <= decision.max_revisions + 1; n++) {
				if (files.has(`${instance}.${n}.transition.json`) && readLoopTransition(dir, taskId, instance, n)?.winner === "finalized") return true;
			}
		}
	}
	return false;
}

/** The finalization is the durable trigger; inspecting or discovering it does not write or wake anything. */
export function directionExhaustions(
	deps: ObservationDeps,
	ids: Pick<StoredRequest, "factory_id" | "input_id" | "attempt_id" | "task_id">,
	cwd: string,
	dbPath: string,
	definition: BoundDirectionDefinition,
	evidenceFor: (node: string, key: string) => ReturnType<typeof requestDecisionEvidence>,
	hasSavedAnswer = false,
	{ assessCheckout = false }: StatusOptions = {},
): DirectionRequestView[] {
	if (!hasSavedAnswer && !hasExhaustionCandidate(ids.task_id, cwd, definition)) return [];
	assertSafeManagedFallbackManifest(deps, ids.task_id, cwd);
	const manifest = observeManifest(deps, deps.store.load(ids.task_id, cwd));
	const managed = manifest.factory_managed;
	if (!managed || managed.factory_id !== ids.factory_id || managed.input_id !== ids.input_id || managed.attempt_id !== ids.attempt_id || managed.state_db_path !== dbPath || manifest.session_dir_removed) {
		throw new Error("Run binding or evidence is missing for revision escalation");
	}
	const dir = manifest.session_dir;
	verifyBoundReviewPlan(definition, manifest.review_plan, manifest.pane_manifest);
	const laneFor = (entry: AgentLaunch, attempt: number, resultFile: string) => assessCheckout
		? decisionAttemptRiskLane(manifest, entry, attempt, !pathEntryExists(resultFile), deps.snapshotFileHashCache)
		: undefined;
	const results: DirectionRequestView[] = [];
	const handledLadderRoots = new Set<string>();
	const emittedRequestIds = new Set<string>();
	const isLadderLoop = (loop: ReviewLoop) =>
		loop.builder_ladder_tries !== undefined || Boolean(loop.fallback?.model_ladder?.length) || Boolean(loop.member_ladders?.length);

	for (const { node, decision } of definition.agents) {
		if (!decision) continue;
		const entry = manifest.pane_manifest.find(item => item.node_id === node.node_id);
		if (!entry) throw new Error(`Missing decision ${node.node_id} in the run roster`);
		const loop = reviewLoopFor(manifest.review_plan, entry.instance_id)!;
		const ladderLoop = isLadderLoop(loop);
		const builderLadder = ladderLoop ? readLoopBuilderLadderEvidence({ manifest, loop }) : undefined;
		if (builderLadder) handledLadderRoots.add(builderLadder.rootInstanceId);
		const reviewerLadderEv = entry.model_ladder?.length
			? readSafeLadderEvidence({ manifest, rootEntry: entry, ladder: entry.model_ladder, loop })
			: undefined;
		if (entry.model_ladder?.length) handledLadderRoots.add(entry.instance_id);
		const middleLadders = loop.members.slice(1, -1).flatMap(midInst => {
			const midEntry = manifest.pane_manifest.find(item => item.instance_id === midInst);
			if (!midEntry?.model_ladder?.length) return [];
			handledLadderRoots.add(midEntry.instance_id);
			const ev = readSafeLadderEvidence({ manifest, rootEntry: midEntry, ladder: midEntry.model_ladder, loop });
			return ev ? [{ entry: midEntry, ladder: midEntry.model_ladder, evidence: ev }] : [];
		});
		const endedMemberLadder = [
			...(reviewerLadderEv ? [{ entry, ladder: entry.model_ladder!, evidence: reviewerLadderEv }] : []),
			...middleLadders,
		].find(m =>
			m.evidence.exhausted || (m.evidence.final.ended_unreachable && !m.evidence.final.capped_by),
		);
		const finalization = readFinalization(dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version);
		if (!finalization) {
			if (builderLadder?.evidence.exhausted) {
				const fallbackNote = !builderLadder.isFallback
					? readFallbackFailureNote({ manifest, loop })
					: undefined;
				const view = buildLadderExhaustionView({
					ids, manifest, nodeId: builderLadder.nodeId, rootInstanceId: builderLadder.rootInstanceId,
					ladder: builderLadder.ladder, evidence: builderLadder.evidence, onExhausted: loop.on_exhausted,
					...(fallbackNote ? { fallbackNote } : {}),
				});
				if (!emittedRequestIds.has(view.request_id)) {
					emittedRequestIds.add(view.request_id);
					results.push(view);
				}
			} else if (endedMemberLadder?.evidence.exhausted) {
				const view = buildLadderExhaustionView({
					ids, manifest, nodeId: endedMemberLadder.entry.node_id, rootInstanceId: endedMemberLadder.entry.instance_id,
					ladder: endedMemberLadder.ladder, evidence: endedMemberLadder.evidence, onExhausted: loop.on_exhausted,
				});
				if (!emittedRequestIds.has(view.request_id)) {
					emittedRequestIds.add(view.request_id);
					results.push(view);
				}
			}
			continue;
		}
		if (!pathEntryExists(finalizePath(dir, loop.reviewer))) throw new Error(`Missing finalization evidence for ${loop.reviewer}`);
		const key = finalization.attempt_id;
		const attempt = attemptNumber(key);
		const actor = entry.model_ladder?.length ? resolveLadderAttemptRecord(dir, manifest.task_id, entry.instance_id, attempt, true) : undefined;
		const actorInst = actor?.instance_id ?? entry.instance_id;
		const actorKey = actor?.key ?? key;
		const actorEntry: AgentLaunch = actorInst !== entry.instance_id
			? { ...entry, instance_id: actorInst, attempt_id: actorKey }
			: entry;
		const capacity = revisionCapacity(dir, manifest.task_id, manifest.review_plan!, loop, attempt, true);
		const resultFile = resultPath(dir, actorKey);
		const dispositionFile = dispositionPath(dir, actorKey);
		// A dispatcher-settled reviewer ladder may finalize with neither a result nor a disposition (e.g. outage or crash).
		if (reviewerLadderEv && !pathEntryExists(resultFile) && !pathEntryExists(dispositionFile)) {
			if (!reviewerLadderEv.exhausted && reviewerLadderEv.final.ended_unreachable && !reviewerLadderEv.final.capped_by) {
				continue;
			}
			if (reviewerLadderEv.exhausted) {
				const view = buildLadderExhaustionView({
					ids, manifest,
					nodeId: entry.node_id,
					rootInstanceId: entry.instance_id,
					ladder: entry.model_ladder!,
					evidence: reviewerLadderEv,
					onExhausted: loop.on_exhausted,
					requestKey: key,
					nodeAttemptId: key,
					reviewKey: key,
					createdAt: reviewerLadderEv.final.finalized_at,
					verdict: { state: "not_applicable" },
				});
				if (!emittedRequestIds.has(view.request_id)) {
					emittedRequestIds.add(view.request_id);
					results.push(view);
				}
				continue;
			}
		}
		const expected = { ...expectationFor(manifest, actorEntry), attempt_id: actorKey };
		const outcome = readOutcomeClaimSafe(dir, cancelIdentity(manifest, actorEntry, actorKey), actorKey);
		if (outcome.error) throw new Error(outcome.error);
		const result = pathEntryExists(resultFile) ? parseCompletion(readRegularJsonNoSymlink(resultFile, "finalized review result"), expected).result : undefined;
		const disposition = pathEntryExists(dispositionFile) ? parseDisposition(readRegularJsonNoSymlink(dispositionFile, "finalized review disposition"), expected) : undefined;
		if (result ? outcome.claim?.outcome !== "completed" || disposition : !disposition || outcome.claim?.outcome === "completed") throw new Error(`Missing or contradictory review outcome for ${key}`);
		const route = result && reviewVerdict(loop, result);
		const limit = capacity.blocked_by;
		const exhausted = finalization.exhausted;
		const explicit = exhausted && (exhausted.reason === revisionExhaustionReason(loop, "loop_limit") || exhausted.reason === revisionExhaustionReason(loop, "run_budget"));
		const ladderExplicit = Boolean(
			ladderLoop && exhausted && isLadderExhaustionReason(exhausted.reason),
		);
		if (exhausted && !explicit && !ladderExplicit && finalization.finalized_by !== "dispatcher") throw new Error(`Unknown exhaustion cause for ${key}`);
		if (explicit && (!limit || exhausted.reason !== revisionExhaustionReason(loop, limit) || exhausted.state !== loop.on_exhausted || route !== "reject" || revisionReserved(dir, manifest.task_id, loop, attempt + 1))) {
			if (!(ladderLoop && builderLadder && exhausted.state === loop.on_exhausted && route === "reject" && !revisionReserved(dir, manifest.task_id, loop, attempt + 1))) {
				throw new Error(`Contradictory exhaustion evidence for ${key}`);
			}
		}
		if (ladderExplicit) {
			const stateOk = exhausted!.state === loop.on_exhausted || (finalization.finalized_by === "dispatcher" && exhausted!.state === "needs_attention");
			const reasonOk = !builderLadder || exhausted!.reason === builderLadder.evidence.final.reason;
			if (!stateOk || !reasonOk || route !== "reject" || revisionReserved(dir, manifest.task_id, loop, attempt + 1)) {
				throw new Error(`Contradictory exhaustion evidence for ${key}`);
			}
		}
		if (finalization.settled_capacity && (route || disposition?.state === "cancelled" || finalization.settled_capacity !== limit)) {
			throw new Error(`Contradictory settled revision capacity for ${key}`);
		}
		// If a non-builder member's ladder (reviewer or middle node) ended the loop without a verdict, let that ladder decide.
		if (!route && endedMemberLadder) {
			if (!endedMemberLadder.evidence.exhausted && endedMemberLadder.evidence.final.ended_unreachable && !endedMemberLadder.evidence.final.capped_by) {
				continue;
			}
			if (endedMemberLadder.evidence.exhausted) {
				const createdAt = outcome.claim?.claimed_at ?? disposition!.recorded_at;
				const risk_lane = laneFor(entry, attempt, resultFile);
				const view = buildLadderExhaustionView({
					ids, manifest,
					nodeId: endedMemberLadder.entry.node_id,
					rootInstanceId: endedMemberLadder.entry.instance_id,
					ladder: endedMemberLadder.ladder,
					evidence: endedMemberLadder.evidence,
					onExhausted: loop.on_exhausted,
					requestKey: key,
					nodeAttemptId: key,
					reviewKey: key,
					createdAt,
					verdict: { state: "not_applicable" },
					riskLane: risk_lane,
				});
				if (!emittedRequestIds.has(view.request_id)) {
					emittedRequestIds.add(view.request_id);
					results.push(view);
				}
				continue;
			}
		}
		// If the builder's ladder ended because every/last remaining rung was unreachable, Restart applies and no request is raised.
		if (builderLadder && !builderLadder.evidence.exhausted && builderLadder.evidence.final.ended_unreachable && !builderLadder.evidence.final.capped_by) {
			continue;
		}
		const hasLadderExhaustion = Boolean(builderLadder?.evidence.exhausted);
		const loopEsc = loop.fallback?.instance_id ? readEscalation(dir, manifest.task_id, loop) : undefined;
		const fallbackStartupFailed = Boolean(
			loopEsc &&
			loopEsc.phase === "failed" &&
			!loop.fallback?.model_ladder?.length &&
			finalization.finalized_by === "dispatcher" &&
			finalization.exhausted &&
			disposition?.state !== "cancelled" &&
			attempt === loopEsc.fallback_attempt &&
			!route,
		);
		// An approval at the limit is still a success. Don't retroactively exhaust a loop because another loop later reserved budget.
		if (route === "approve") continue;
		if (!hasLadderExhaustion && !fallbackStartupFailed && (!limit || (!explicit && !ladderExplicit && !finalization.settled_capacity))) {
			if (route === "reject" && finalization.finalized_by !== "dispatcher") throw new Error(`Missing exhaustion cause for ${key}`);
			continue;
		}
		const outboundDests = outboundEdgesOf(manifest.pane_manifest, entry.instance_id).map(target => `${target}.1`);
		const hasFeedbackTarget = Boolean(route) || (!ladderLoop && !fallbackStartupFailed) || Boolean(reviewedBuilderAttempt(dir, manifest.task_id, loop, attempt));
		const feedbackDests = hasFeedbackTarget
			? (() => {
				const feedback = reviewFeedbackDestination(dir, manifest.task_id, loop, attempt);
				return [attemptKey(manifest.review_plan, feedback.instance, feedback.attempt)];
			})()
			: [];
		const destinations = [...outboundDests, ...feedbackDests];
		if (destinations.some(destination => pathEntryExists(handoffOfferPath(dir, destination, entry.instance_id)) || pathEntryExists(handoffClaimPath(dir, destination, entry.instance_id)))) {
			throw new Error(`Exhaustion evidence for ${key} contradicts a saved handoff`);
		}
		if (route) {
			const evidence = evidenceFor(node.node_id, key);
			if ((evidence.requireRoute && !evidence.approval) || (evidence.approval && (!evidence.approvalDelivered || evidence.approval.verdict !== loop[route]))) throw new Error(`Exhausted verdict for ${key} contradicts the bound human choice or delivery evidence`);
		}
		const risk_lane = laneFor(entry, attempt, resultFile);
		const createdAt = outcome.claim?.claimed_at ?? disposition!.recorded_at;
		if (builderLadder?.evidence.exhausted) {
			const fallbackNote = !builderLadder.isFallback
				? readFallbackFailureNote({
					manifest,
					loop,
					fallbackStartupFailed,
					finalizationExhaustedReason: finalization.exhausted?.reason,
				})
				: undefined;
			const view = buildLadderExhaustionView({
				ids, manifest,
				nodeId: builderLadder.nodeId,
				rootInstanceId: builderLadder.rootInstanceId,
				ladder: builderLadder.ladder,
				evidence: builderLadder.evidence,
				onExhausted: loop.on_exhausted,
				requestKey: key,
				nodeAttemptId: key,
				reviewKey: key,
				createdAt,
				verdict: route ? { state: "recorded", value: loop[route] } : { state: "not_applicable" },
				riskLane: risk_lane,
				...(fallbackNote ? { fallbackNote } : {}),
			});
			if (!emittedRequestIds.has(view.request_id)) {
				emittedRequestIds.add(view.request_id);
				results.push(view);
			}
			handledLadderRoots.add(entry.instance_id);
			continue;
		}
		const effectiveLimit = limit ?? "loop_limit";
		const request_id = `exhaust_${createHash("sha256").update(JSON.stringify([manifest.task_id, key])).digest("hex")}`;
		if (emittedRequestIds.has(request_id)) continue;
		emittedRequestIds.add(request_id);
		handledLadderRoots.add(entry.instance_id);
		const exhaustionReason = fallbackStartupFailed
			? `${revisionExhaustionReason(loop, effectiveLimit)}; fallback ${loopEsc!.fallback_persona} failed to start (${finalization.exhausted?.reason ?? loopEsc!.error ?? "startup failed"}); plan on_exhausted: ${loop.on_exhausted}.`
			: `${revisionExhaustionReason(loop, effectiveLimit)}; plan on_exhausted: ${loop.on_exhausted}.`;
		results.push({ ...ids, request_id, node_id: node.node_id, node_attempt_id: key,
			question: "This review loop is out of revision capacity. What should happen next?",
			reason: exhaustionReason,
			evidence: [`Run ${manifest.task_id}, finalized review ${key}`],
			choices: [{ choice_id: "retry", label: "Retry with a new brief" }, { choice_id: "takeover", label: "Take over the work manually" }, { choice_id: "discard", label: "Discard the escalation" }],
			exhaustion: { blocked_by: effectiveLimit, on_exhausted: loop.on_exhausted }, state: "pending", response_recorded: false,
			created_at: createdAt, consumption: "not_applicable", can_respond: true, can_redeliver: false,
			reconciliation: "pending", verdict: route ? { state: "recorded", value: loop[route] } : { state: "not_applicable" }, admissions: null,
			...(risk_lane ? { risk_lane } : {}),
		});
	}

	// Standalone ladder nodes (no reviewer) and reviewer nodes whose own ladder was used up.
	for (const entry of manifest.pane_manifest) {
		if (!entry.model_ladder?.length) continue;
		if (handledLadderRoots.has(entry.instance_id)) continue;
		const loop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, entry.instance_id) : undefined;
		// Skip a builder that handed off to a fallback persona (handled above via loop check).
		if (loop && loop.target === entry.instance_id) continue;
		const ev = readSafeLadderEvidence({ manifest, rootEntry: entry, ladder: entry.model_ladder, loop });
		if (!ev || !ev.exhausted) continue;
		const onExhausted = loop ? loop.on_exhausted : (ev.final.final_outcome === "exhausted" ? "needs_attention" : "failed");
		const view = buildLadderExhaustionView({
			ids, manifest,
			nodeId: entry.node_id,
			rootInstanceId: entry.instance_id,
			ladder: entry.model_ladder,
			evidence: ev,
			onExhausted,
		});
		if (!emittedRequestIds.has(view.request_id)) {
			emittedRequestIds.add(view.request_id);
			results.push(view);
		}
	}
	return results;
}

/** Observe exact-attempt result and destination claims separately. Never deliver, reconcile on disk, or clean up. */
export function directionRouting(
	deps: ObservationDeps,
	request: StoredRequest,
	cwd: string,
	dbPath: string,
	evidence: ReturnType<typeof requestDecisionEvidence>,
	{ assessCheckout = false }: StatusOptions = {},
): DirectionRoutingView {
	const { manifest, entry, actorEntry, dir, key } = directionAttempt(deps, request, cwd, dbPath);
	verifyBoundReviewPlan(evidence.definition, manifest.review_plan, manifest.pane_manifest);
	const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
	if (loop?.reviewer !== entry.instance_id || !evidence.decision) throw new Error("Run decision does not match the bound definition");
	const path = resultPath(dir, key);
	const risk_lane = assessCheckout
		? decisionAttemptRiskLane(manifest, entry, attemptNumber(key), !pathEntryExists(path), deps.snapshotFileHashCache)
		: undefined;
	const outcome = readOutcomeClaimSafe(dir, cancelIdentity(manifest, actorEntry, key), key);
	if (outcome.error) throw new Error(outcome.error);
	if (!pathEntryExists(path)) {
		if (outcome.claim?.outcome === "completed") throw new Error("Decision has a completion claim without its result");
		const choices = JSON.parse(request.choices) as Array<{ route?: string }>;
		const revision = choices.some(choice => choice.route === "reject")
			? revisionCapacity(dir, manifest.task_id, manifest.review_plan!, loop, attemptNumber(key), true) : undefined;
		return { verdict: { state: "not_recorded" }, admissions: null, ...(revision ? { revision } : {}), ...(risk_lane ? { risk_lane } : {}) };
	}
	if (outcome.claim?.outcome !== "completed" || pathEntryExists(dispositionPath(dir, key))) throw new Error("Decision result lacks a matching completion claim or conflicts with termination evidence");
	const completion = parseCompletion(readRegularJsonNoSymlink(path, "decision result"), { ...expectationFor(manifest, actorEntry), attempt_id: key });
	const route = reviewVerdict(loop, completion.result);
	if (!route) return { verdict: { state: "not_applicable" }, admissions: null, ...(risk_lane ? { risk_lane } : {}) };
	const value = loop[route];
	if ((evidence.requireRoute && !evidence.approval) || (evidence.approval && (!evidence.approvalDelivered || value !== evidence.approval.verdict))) throw new Error("Recorded verdict contradicts the approval or its delivery evidence");
	const verdict = { state: "recorded", value } as const;
	try {
		const revisionAttempt = attemptNumber(key) + 1;
		if (route === "reject") revisionCapacity(dir, manifest.task_id, manifest.review_plan!, loop, revisionAttempt - 1, true);
		const outbound = outboundEdgesOf(manifest.pane_manifest, entry.instance_id);
		const destinations = route === "approve" ? outbound.map(instance => ({ instance, attempt: 1 })) : [reviewFeedbackDestination(dir, manifest.task_id, loop, attemptNumber(key))];
		const digest = inputDigest(completion.result);
		const admissions = destinations.map(({ instance, attempt }) => {
			const target = manifest.pane_manifest.find(item => item.instance_id === instance)!;
			const targetKey = attemptKey(manifest.review_plan, instance, attempt);
			const claim = describeHandoff(dir, entry.instance_id, targetKey, {
				run_id: manifest.task_id, destination: { instance_id: instance, node_id: target.node_id, attempt_id: targetKey }, version: expectedResultVersion(manifest),
			}, entry.instance_id, instance);
			const expectedId = handoffId({ run_id: manifest.task_id, source_attempt_id: key, destination_node_id: target.node_id, destination_attempt_id: targetKey, input_digest: digest });
			const edge = { node_id: target.node_id, kind: route === "approve" ? "successor" as const : "revision" as const };
			const problem = claim?.problems[0] ?? (claim?.handoff_id && (claim.handoff_id !== expectedId || claim.input_digest !== digest) ? "Handoff does not match the recorded verdict result" : undefined);
			if (problem) return { ...edge, state: "unknown" as const, reason: problem };
			if (claim?.state === "accepted") return claim.offered_at && !claim.legacy
				? { ...edge, state: "admitted" as const }
				: { ...edge, state: "unknown" as const, reason: "Acceptance has no matching offer" };
			const progressFile = join(dir, `${instance}.progress.json`);
			const progress = pathEntryExists(progressFile) ? readRegularJsonNoSymlink<ProgressSnapshot>(progressFile, "destination progress") : undefined;
			if (progress && progress.token !== manifest.token) return { ...edge, state: "unknown" as const, reason: "Destination progress belongs to another run" };
			if (pathEntryExists(resultPath(dir, targetKey)) || (progress?.attempt_id === targetKey && progress.started_at !== undefined)) {
				return { ...edge, state: "unknown" as const, reason: "Destination execution has no matching admission claim" };
			}
			return { ...edge, state: "not_admitted" as const };
		});
		return { verdict, admissions: admissions.length ? admissions : null, ...(risk_lane ? { risk_lane } : {}) };
	} catch (error) { return { verdict, admissions: "unknown", routing_error: errorMessage(error), ...(risk_lane ? { risk_lane } : {}) }; }
}

/** Verify the original receiver without treating heartbeat age, Herdr display state or a live PID as authority. */
export function directionObservation(
	deps: ObservationDeps,
	request: StoredRequest,
	cwd: string,
	dbPath: string,
	receiver?: DirectionReceiver,
): "receiver_verified" | "unverified" | "result" | "cancelled" | "failed" {
	const { manifest, entry, actorEntry, actorInstanceId, actorAttemptId, node, dir, key, scoped } = directionAttempt(deps, request, cwd, dbPath);
	const cancel = readRunCancelRecordSafe(dir, manifest.task_id);
	const nodeCancel = readCancelRecordSafe(dir, cancelIdentity(manifest, actorEntry));
	const rootCancel = actorInstanceId !== entry.instance_id ? readCancelRecordSafe(dir, cancelIdentity(manifest, entry)) : undefined;
	const rootOperatorCancel = rootCancel?.record && rootCancel.record.cause !== "task_timeout" ? rootCancel.record : undefined;
	const failed = readFailFast(dir, manifest.task_id, manifest.token);
	const outcome = readOutcomeClaimSafe(dir, cancelIdentity(manifest, actorEntry, scoped ? key : actorAttemptId), key);
	const error = cancel.error ?? nodeCancel.error ?? rootCancel?.error ?? failed.error ?? outcome.error;
	if (error) throw new Error(error);
	const resultFile = resultPath(dir, key);
	if (pathEntryExists(resultFile)) {
		if (outcome.claim?.outcome === "cancelled" || pathEntryExists(dispositionPath(dir, key))) throw new Error("Original attempt has contradictory result and termination evidence");
		const completion = parseCompletion(readRegularJsonNoSymlink(resultFile, "direction requester result"), { ...expectationFor(manifest, actorEntry), attempt_id: scoped ? key : actorAttemptId });
		return completion.result.status === "failure" ? "failed" : "result";
	}
	if (cancel.record || nodeCancel.record || rootOperatorCancel || failed.record || outcome.claim?.outcome === "cancelled" || node.cancelling || node.execution === "cancelled") return "cancelled";
	if (node.execution === "failed") return "failed";
	if (outcome.claim || pathEntryExists(dispositionPath(dir, key))) throw new Error("Original attempt has terminal evidence without a result");
	let speakerMatches = scoped ? node.attempt_id === key : node.instance_id === key;
	if (!scoped && !speakerMatches && actorInstanceId !== entry.instance_id) {
		const speaker = resolveLadderNodeSpeaker(dir, manifest.task_id, entry.instance_id);
		speakerMatches = speaker.state === "waiting" && speaker.active_instance_id === actorInstanceId;
	}
	if (manifest.status !== "applied" || (actorInstanceId === entry.instance_id && entry.status === "closed") || node.execution !== "running" || !speakerMatches) {
		const actorProc = actorInstanceId === entry.instance_id ? node.process_state : processStateOfEntry(manifest, actorEntry);
		throw new Error(actorProc === "exited" ? "Original requester exited" : "Original attempt is not running or its resource evidence changed");
	}
	if (!receiver) return "unverified";
	const ready = parseWorkerReady(readRegularJsonNoSymlink(readyPath(dir, actorInstanceId), "direction requester readiness"));
	if (ready.version !== 2 || receiver.instance_id !== actorInstanceId || receiver.run_token !== manifest.token || ready.token !== manifest.token || ready.task_id !== manifest.task_id || ready.instance_id !== actorInstanceId || ready.pid !== receiver.pid || ready.session_id !== receiver.session_id || ready.start_time !== receiver.start || ready.direction_incarnation !== receiver.incarnation) throw new Error("Original requester readiness identity is missing or changed");
	const proc = directionProcess(receiver.pid);
	if (proc.boot !== receiver.boot || proc.start !== receiver.start || ["Z", "X", "x"].includes(proc.state)) throw new Error("Original requester exited or its process identity changed");
	return "receiver_verified";
}

function processStateOfEntry(manifest: BootstrapManifest, entry: AgentLaunch): "alive" | "exited" | "unknown" {
	const readyFile = readyPath(manifest.session_dir, entry.instance_id);
	if (manifest.session_dir_removed || !pathEntryExists(readyFile)) return "unknown";
	try {
		const ready = parseWorkerReady(readRegularJsonNoSymlink<unknown>(readyFile, "worker readiness"));
		if (ready.task_id === manifest.task_id && ready.token === manifest.token && ready.instance_id === entry.instance_id) {
			return processAlive(ready) ? "alive" : "exited";
		}
	} catch { /* unreadable readiness is not proof of life */ }
	return "unknown";
}

function hasTerminalOutcomeForKey(manifest: BootstrapManifest, entry: AgentLaunch, key: string): boolean {
	const expected = { ...expectationFor(manifest, entry), attempt_id: manifest.review_plan ? key : entry.attempt_id ?? key };
	const resFile = resultPath(manifest.session_dir, key);
	if (pathEntryExists(resFile)) {
		try {
			parseCompletion(readRegularJsonNoSymlink<unknown>(resFile, "delegate result"), expected);
			return true;
		} catch { return false; }
	}
	const dispFile = dispositionPath(manifest.session_dir, key);
	if (pathEntryExists(dispFile)) {
		try {
			parseDisposition(readRegularJsonNoSymlink<unknown>(dispFile, "delegate disposition"), expected);
			return true;
		} catch { return false; }
	}
	return false;
}

export function observeLocalExecution(
	manifest: BootstrapManifest,
	status?: RunStatus,
	hooks?: { onBeforeEmptyRecheck?: (handlePath: string) => void },
): LocalExecutionObservation[] {
	const entries = manifest.pane_manifest.filter(entry => entry.kind === "delegate" || entry.kind === "command");
	if (!entries.length) return [];
	let files: string[];
	try {
		if (manifest.session_dir_removed) throw new Error("session evidence was removed");
		assertNoSymlinkPath(manifest.session_dir);
		files = readdirSync(manifest.session_dir).filter(file => file.endsWith(".pgid.json"));
	} catch {
		return entries.map(entry => ({ label: entry.node_id, state: "unknown" }));
	}
	return entries.flatMap(entry => {
		const agent = status?.agents.find(agent => agent.instance_id === entry.instance_id);
		const keys = files.map(file => file.slice(0, -".pgid.json".length)).filter(key => {
			if (key === entry.instance_id) return true;
			const prefix = `${entry.instance_id}.`;
			return Boolean(manifest.review_plan && key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length)));
		});
		let current = manifest.review_plan ? agent?.attempt_id : entry.instance_id;
		let currentError = false;
		if (!current && manifest.review_plan) {
			try {
				const att = currentAttempt(manifest, entry);
				current = attemptKey(manifest.review_plan, entry.instance_id, att?.number);
			} catch { currentError = true; }
		}
		const observations = keys.map((key): LocalExecutionObservation => {
			try {
				const expected = { ...expectationFor(manifest, entry), attempt_id: manifest.review_plan ? key : entry.attempt_id ?? key };
				const handle = parseCommandProcessGroupRecord(readRegularJsonNoSymlink(commandProcessGroupPath(manifest.session_dir, key), "execution handle"), expected);
				return { label: key, state: entry.kind === "delegate" && handle.launch_mode !== "headless_process" ? "unknown" : executionState(handle) };
			} catch { return { label: key, state: "unknown" }; }
		});
		if (currentError) {
			observations.push({ label: entry.node_id, state: "unknown" });
			return observations;
		}
		if (entry.kind === "delegate") {
			// The exec gate never releases until the handle is on disk; absence proves no harness ran only once the runner exited or recorded a valid terminal outcome.
			if (!current || !keys.includes(current)) {
				const runnerState = agent?.process_state ?? processStateOfEntry(manifest, entry);
				const terminalRecorded = Boolean(agent?.result_status) || Boolean(current && hasTerminalOutcomeForKey(manifest, entry, current));
				let safeEmpty = Boolean(current) && (runnerState === "exited" || terminalRecorded);
				if (safeEmpty && current) {
					// Re-check handle absence after reading outcome/liveness to close the listing-to-outcome TOCTOU window (N1).
					const handlePath = commandProcessGroupPath(manifest.session_dir, current);
					hooks?.onBeforeEmptyRecheck?.(handlePath);
					try {
						assertNoSymlinkPath(handlePath);
						safeEmpty = !pathEntryExists(handlePath);
					} catch {
						safeEmpty = false;
					}
				}
				const pendingStart = !safeEmpty && Boolean(current && !terminalRecorded && runnerState === "alive");
				observations.push({
					label: current ?? entry.node_id,
					state: safeEmpty ? "empty" : "unknown",
					...(pendingStart ? { pending_start: true as const } : {}),
				});
			}
		} else if (!agent && (!current || !keys.includes(current))) {
			observations.push({ label: current ?? entry.node_id, state: "unknown" });
		}
		return observations;
	});
}

function observeLadderSettlementAgents(
	manifest: BootstrapManifest,
): { extras: Array<SettlementInput["agents"][number]>; clearableOwnershipRoots: Set<string> } {
	const extras: Array<SettlementInput["agents"][number]> = [];
	const clearableOwnershipRoots = new Set<string>();
	if (manifest.session_dir_removed) return { extras, clearableOwnershipRoots };
	const hasReviewPlan = Boolean(manifest.review_plan);
	const readReadyState = (instanceId: string): "alive" | "exited" | "unknown" => {
		const rdyFile = readyPath(manifest.session_dir, instanceId);
		if (!existsSync(rdyFile)) return "unknown";
		try {
			return processAlive(parseWorkerReady(readJson<unknown>(rdyFile))) ? "alive" : "exited";
		} catch {
			return "unknown";
		}
	};
	const isProgressWorking = (instanceId: string): boolean => {
		const progFile = join(manifest.session_dir, `${instanceId}.progress.json`);
		if (!existsSync(progFile)) return false;
		try {
			const snap = readJson<ProgressSnapshot>(progFile);
			return snap.token === manifest.token && snap.state === "working";
		} catch {
			return false;
		}
	};
	const checkOwnership = (entry: AgentLaunch, instanceId: string, label: string, attemptId: string | undefined, ladderAllStopped: boolean): void => {
		const ownFile = ownershipPath(manifest.session_dir, instanceId);
		if (!existsSync(ownFile)) return;
		try {
			const expected = {
				...expectationFor(manifest, entry),
				instance_id: instanceId,
				attempt_id: attemptId ?? (hasReviewPlan ? attemptKey(manifest.review_plan, instanceId, 1) : entry.attempt_id),
			};
			const own = parseOwnershipRecord(readJson<unknown>(ownFile), expected);
			if (own.state === "admitted") {
				if (ladderAllStopped) {
					// Every agent of this ladder is positively stopped/absent with no working heartbeat or detach.
					// Keep execution settlement "unknown" (never auto-settles), without blocking operator clearance.
					extras.push({ node_id: label, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
				} else {
					extras.push({ node_id: label, resource: "planned", execution: "waiting", state: "waiting", ownership_status: own.state });
				}
			}
		} catch {
			extras.push({ node_id: `${label} ownership`, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
		}
	};
	const observeOneLadderRoot = (entry: AgentLaunch, opts?: { labelPrefix?: string; rootAttemptId?: string; rootOwnershipAttemptId?: string; forceCheckRoot?: boolean; alsoCheckLaunchOwnerFor?: string; skipMissingFinal?: boolean }): void => {
		const labelPrefix = opts?.labelPrefix ?? entry.node_id;
		const hasFinal = existsSync(ladderFinalPath(manifest.session_dir, entry.instance_id));
		const launchOwnerAlive = isLaunchOwnerAlive(manifest.session_dir, entry.instance_id)
			|| Boolean(opts?.alsoCheckLaunchOwnerFor && isLaunchOwnerAlive(manifest.session_dir, opts.alsoCheckLaunchOwnerFor));
		if (launchOwnerAlive) {
			extras.push({ node_id: `${labelPrefix} (launch owner)`, resource: "planned", execution: "running", state: "working", process_state: "alive" });
		}
		let chain: SuccessionRecord[];
		try {
			chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, entry.instance_id);
		} catch {
			extras.push({ node_id: `${labelPrefix} (successions)`, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
			return;
		}
		const rootProc = readReadyState(entry.instance_id);
		const rootWorking = isProgressWorking(entry.instance_id);
		const rootDetached = (chain.length > 0 || opts?.forceCheckRoot) && detachedWithoutOutcome(manifest.session_dir, { instance_id: entry.instance_id });
		const succStates = chain.map(succ => {
			const succId = succ.successor_instance_id;
			const succKey = successionOutcomeKey(succ, hasReviewPlan);
			const succProc = readReadyState(succId);
			const succWorking = isProgressWorking(succId);
			const succDetached = detachedWithoutOutcome(manifest.session_dir, { instance_id: succId });
			const succHasOutcome = existsSync(resultPath(manifest.session_dir, succKey)) || existsSync(dispositionPath(manifest.session_dir, succKey));
			return { succ, succId, succKey, succProc, succWorking, succDetached, succHasOutcome };
		});
		const anyLiveOrRisk = launchOwnerAlive
			|| rootProc === "alive"
			|| (rootProc !== "exited" && rootWorking)
			|| rootDetached
			|| succStates.some(s => s.succProc === "alive" || (s.succProc !== "exited" && s.succWorking) || s.succDetached);
		// Retained ownership on a ladder node stops being resume risk only when the root has positively exited
		// and no agent of the ladder is alive, working without exit, detached, or launching.
		const hasUncertainOrInterrupted = succStates.some(
			s => s.succ.phase === "uncertain" || (!launchOwnerAlive && (s.succ.phase === "fencing_original" || s.succ.phase === "launching")),
		);
		const ladderAllStopped = !anyLiveOrRisk && rootProc === "exited" && (!hasFinal || hasUncertainOrInterrupted || succStates.length > 0);
		if (ladderAllStopped && hasUncertainOrInterrupted) {
			clearableOwnershipRoots.add(entry.instance_id);
		}
		if (!hasFinal && !(opts?.skipMissingFinal && chain.length === 0)) {
			extras.push({ node_id: `${labelPrefix} (ladder)`, resource: "planned", execution: "waiting", state: "waiting", process_state: rootProc });
		}
		const rootLabel = `${labelPrefix} (${entry.instance_id})`;
		if (chain.length > 0 || opts?.forceCheckRoot) {
			if (rootDetached) {
				extras.push({ node_id: rootLabel, resource: "planned", execution: "needs_attention", state: "error", detached_without_outcome: true });
			}
			checkOwnership(entry, entry.instance_id, rootLabel, opts?.rootOwnershipAttemptId ?? opts?.rootAttemptId, ladderAllStopped && hasUncertainOrInterrupted);
			const rootKey = opts?.rootAttemptId ?? (hasReviewPlan ? attemptKey(manifest.review_plan, entry.instance_id, 1) : entry.instance_id);
			const rootHasOutcome = existsSync(resultPath(manifest.session_dir, rootKey)) || existsSync(dispositionPath(manifest.session_dir, rootKey));
			if (rootProc === "alive" && (rootWorking || (!rootHasOutcome && !hasFinal))) {
				extras.push({ node_id: rootLabel, resource: "planned", execution: "running", state: "working", process_state: "alive" });
			}
		}
		for (const { succ, succId, succProc, succWorking, succDetached, succHasOutcome } of succStates) {
			const succLabel = `${labelPrefix} (${succId})`;
			if (succ.phase === "uncertain") {
				if (succ.checkout_hold_settled === true && hasFinal && succProc !== "alive" && !succDetached) {
					extras.push({ node_id: succLabel, resource: "closed", execution: "failed", state: "done", process_state: "exited" });
				} else if (succProc === "alive") {
					extras.push({ node_id: succLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "alive" });
				} else if (succProc !== "exited" && succWorking) {
					extras.push({ node_id: succLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown", recent_working_heartbeat: true });
				} else {
					// Unknown liveness with no live process or working heartbeat: blocks auto-settlement without blocking operator clearance.
					extras.push({ node_id: succLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
				}
			} else if (succ.phase === "committed" || succ.phase === "fencing_original" || succ.phase === "launching") {
				const phaseProc = succ.phase === "committed" && succProc === "unknown" ? "exited" : succProc;
				extras.push({ node_id: succLabel, resource: "planned", execution: "waiting", state: "waiting", process_state: phaseProc });
			} else if (succ.phase === "admitted" && !hasFinal) {
				extras.push({ node_id: succLabel, resource: "planned", execution: "running", state: "working", process_state: succProc });
			} else if (succProc === "alive" && (succWorking || (!succHasOutcome && !hasFinal))) {
				extras.push({ node_id: succLabel, resource: "planned", execution: "running", state: "working", process_state: "alive" });
			}
			if (succDetached) {
				extras.push({ node_id: succLabel, resource: "planned", execution: "needs_attention", state: "error", detached_without_outcome: true });
			}
			checkOwnership(entry, succId, succLabel, hasReviewPlan ? attemptKey(manifest.review_plan, succId, 1) : succ.successor_attempt_id, ladderAllStopped && hasUncertainOrInterrupted);
		}
	};
	for (const entry of manifest.pane_manifest) {
		if (!entry.model_ladder?.length) continue;
		observeOneLadderRoot(entry);
	}
	if (manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (!loop.fallback?.instance_id) continue;
			let esc: EscalationRecord | undefined;
			try {
				esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
			} catch {
				extras.push({ node_id: `${loop.on_reject} (fallback escalation)`, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
				continue;
			}
			if (!esc) continue;
			const targetEntry = manifest.pane_manifest.find(e => e.instance_id === loop.target);
			if (!targetEntry) {
				extras.push({ node_id: `${loop.on_reject} (fallback)`, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
				continue;
			}
			const fbId = esc.fallback_instance_id;
			const fbAttKey = attemptKey(manifest.review_plan, fbId, esc.fallback_attempt);
			const fbLabel = `${targetEntry.node_id} (fallback ${esc.fallback_persona})`;
			const fbEntry: AgentLaunch = {
				...targetEntry,
				instance_id: fbId,
				persona_name: esc.fallback_persona,
				attempt_id: fbAttKey,
				...(loop.fallback.model_ladder ? { model_ladder: loop.fallback.model_ladder } : {}),
			};
			const fbProc = readReadyState(fbId);
			const fbWorking = isProgressWorking(fbId);
			const fbDetached = detachedWithoutOutcome(manifest.session_dir, { instance_id: fbId });
			const fbHasOutcome = existsSync(resultPath(manifest.session_dir, fbAttKey)) || existsSync(dispositionPath(manifest.session_dir, fbAttKey));
			const fbHasFinal = Boolean(loop.fallback.model_ladder?.length && existsSync(ladderFinalPath(manifest.session_dir, fbId)));
			const targetLaunchOwnerAlive = !targetEntry.model_ladder?.length && isLaunchOwnerAlive(manifest.session_dir, loop.target);
			if (targetLaunchOwnerAlive) {
				extras.push({ node_id: `${fbLabel} (launch owner)`, resource: "planned", execution: "running", state: "working", process_state: "alive" });
			}
			let loopFinalized = false;
			try {
				loopFinalized = Boolean(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version));
			} catch {
				extras.push({ node_id: `${loop.on_reject} (fallback finalization)`, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
				continue;
			}
			let skipMissingFinal = false;
			if (esc.checkout_hold_settled === true && loopFinalized && fbProc !== "alive" && !fbDetached) {
				extras.push({ node_id: fbLabel, resource: "closed", execution: "failed", state: "done", process_state: "exited" });
				skipMissingFinal = true;
			} else if (esc.phase === "committed" || esc.phase === "fencing_original" || esc.phase === "launching") {
				if (!loopFinalized) {
					const phaseProc = esc.phase === "committed" && fbProc === "unknown" ? "exited" : fbProc;
					extras.push({ node_id: fbLabel, resource: "planned", execution: "waiting", state: "waiting", process_state: phaseProc });
				} else if (esc.phase === "committed") {
					// Finalized (e.g. cancelled) before anything launched.
					if (fbProc === "alive") {
						extras.push({ node_id: fbLabel, resource: "planned", execution: "running", state: "working", process_state: "alive" });
					} else if (fbProc !== "exited" && fbWorking) {
						extras.push({ node_id: fbLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown", recent_working_heartbeat: true });
					} else if (fbProc === "unknown" && !fbHasOutcome) {
						skipMissingFinal = true;
					}
				} else {
					// Finalized while fencing_original or launching: require saved outcome + exited process to settle.
					if (fbProc === "alive") {
						extras.push({ node_id: fbLabel, resource: "planned", execution: "running", state: "working", process_state: "alive" });
					} else if (fbProc !== "exited" && fbWorking) {
						extras.push({ node_id: fbLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown", recent_working_heartbeat: true });
					} else if (fbHasOutcome && fbProc === "exited") {
						skipMissingFinal = true;
					} else {
						extras.push({ node_id: fbLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
					}
				}
			} else if (esc.phase === "uncertain") {
				if (fbProc === "alive") {
					extras.push({ node_id: fbLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "alive" });
				} else if (fbProc !== "exited" && fbWorking) {
					extras.push({ node_id: fbLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown", recent_working_heartbeat: true });
				} else {
					extras.push({ node_id: fbLabel, resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" });
				}
			} else if (esc.phase === "admitted" && !fbHasOutcome && !fbHasFinal) {
				extras.push({ node_id: fbLabel, resource: "planned", execution: "running", state: "working", process_state: fbProc });
			}
			const fbOwnAttemptId = hasReviewPlan ? attemptKey(manifest.review_plan, fbId, 1) : fbAttKey;
			if (loop.fallback.model_ladder?.length) {
				observeOneLadderRoot(fbEntry, { labelPrefix: fbLabel, rootAttemptId: fbAttKey, rootOwnershipAttemptId: fbOwnAttemptId, forceCheckRoot: true, alsoCheckLaunchOwnerFor: loop.target, skipMissingFinal });
			} else {
				const fbAllStopped = !targetLaunchOwnerAlive && fbProc === "exited" && !fbDetached
					&& (esc.phase === "uncertain" || (!targetLaunchOwnerAlive && (esc.phase === "fencing_original" || esc.phase === "launching")));
				if (fbDetached) {
					extras.push({ node_id: `${fbLabel} (${fbId})`, resource: "planned", execution: "needs_attention", state: "error", detached_without_outcome: true });
				}
				checkOwnership(fbEntry, fbId, `${fbLabel} (${fbId})`, fbOwnAttemptId, fbAllStopped);
				if (fbProc === "alive" && (fbWorking || !fbHasOutcome)) {
					extras.push({ node_id: `${fbLabel} (${fbId})`, resource: "planned", execution: "running", state: "working", process_state: "alive" });
				}
			}
		}
	}
	return { extras, clearableOwnershipRoots };
}

/**
 * True when a dependent node recorded `needs_attention` before ever accepting a handoff or executing,
 * has no live worker or surviving detach, and has a readable (non-corrupt) ownership record if present.
 */
export function isUnstartedNeedsAttentionDependent(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	key: string,
	disposition: Disposition | undefined,
): boolean {
	if (manifest.session_dir_removed || manifest.version === 1) return false;
	if (!disposition || disposition.state !== "needs_attention") return false;
	if (inboundEdgesOf(entry).length === 0) return false;
	if (entry.model_ladder?.length || reviewLoopFor(manifest.review_plan, entry.instance_id)) return false;
	if (pathEntryExists(resultPath(manifest.session_dir, key))) return false;
	if (hasAnyHandoffClaim(manifest.session_dir, entry, key)) return false;
	if (detachedWithoutOutcome(manifest.session_dir, entry)) return false;
	const ownFile = ownershipPath(manifest.session_dir, entry.instance_id);
	if (pathEntryExists(ownFile)) {
		try {
			parseOwnershipRecord(readJson<unknown>(ownFile), expectationFor(manifest, entry));
		} catch {
			return false;
		}
	}
	return true;
}

/** Read-only settlement observations for a run; never resumes, repairs or cleans up. */
export function settlementObservations(deps: ObservationDeps, taskId: string, cwd?: string): SettlementObservations {
	let st: RunStatus;
	try { st = observeStatus(deps, taskId, cwd); } catch (error) {
		assertTaskId(taskId);
		let manifest: BootstrapManifest | undefined;
		try { manifest = deps.store.loadExecutionRoster(taskId, cwd); } catch { /* no trustworthy launch roster */ }
		const dir = manifest?.session_dir ?? (cwd && join(cwd, ".pi", "agent-sessions", taskId));
		const live = dir ? liveWorkersIn(dir) : [];
		const risk = manifest ? localExecutionRisks(observeLocalExecution(manifest)) : ["run launch roster is unreadable; local execution cannot be ruled out"];
		risk.push(...live.map(id => `${id} has a live worker process and no recorded outcome (the run status is unreadable)`));
		if (risk.length === 0) throw error;
		const reason = `settlement evidence is unreadable: ${errorMessage(error)}`;
		return { evidence_unreadable: true, cancellation: { intent: "unknown", error: reason }, resource_closure: { state: "unknown", recorded_closed: [], not_recorded_closed: [] }, execution_settlement: { state: "unknown", reason }, outcome: "incomplete", resume_risk: risk, attention: [] };
	}
	const cancel = st.manifest.session_dir_removed ? { error: "run session evidence is no longer present" } : readRunCancelRecordSafe(st.manifest.session_dir, taskId);
	const { extras: ladderExtras, clearableOwnershipRoots } = observeLadderSettlementAgents(st.manifest);
	const isClearableUnstartedAttention = (agent: AgentState): boolean => {
		if (agent.ownership_status !== "admitted") return false;
		if (agent.execution !== "needs_attention" && !(agent.execution === "blocked" && agent.process_state === "exited")) return false;
		if (agent.result_status || agent.process_state === "alive" || agent.recent_working_heartbeat) return false;
		const entry = st.manifest.pane_manifest.find(e => e.instance_id === agent.instance_id);
		if (!entry) return false;
		const key = st.manifest.review_plan ? (agent.attempt_id || entry.instance_id) : entry.instance_id;
		const dispFile = dispositionPath(st.manifest.session_dir, key);
		if (!pathEntryExists(dispFile)) return false;
		let disp: Disposition;
		try {
			disp = parseDisposition(readJson<unknown>(dispFile), {
				...expectationFor(st.manifest, entry),
				...(st.manifest.review_plan ? { attempt_id: key } : {}),
			});
		} catch {
			return false;
		}
		return isUnstartedNeedsAttentionDependent(st.manifest, entry, key, disp);
	};
	return observeSettlement({
		localExecution: observeLocalExecution(st.manifest, st),
		manifestStatus: st.manifest.status,
		sessionDirRemoved: Boolean(st.manifest.session_dir_removed),
		cancel: { ...(cancel.record ? { record: cancel.record } : {}), ...(cancel.error ? { error: cancel.error } : {}) },
		agents: [
			...st.agents.map(agent => ({
				...agent,
				...(clearableOwnershipRoots.has(agent.instance_id) && agent.ownership_status === "admitted"
					? { ownership_status: undefined, process_state: "unknown" as const }
					: isClearableUnstartedAttention(agent)
						? { ownership_status: undefined }
						: {}),
				detached_without_outcome: !st.manifest.session_dir_removed && !agent.result_status && detachedWithoutOutcome(st.manifest.session_dir, agent),
			})),
			...ladderExtras,
		],
		outcome: st.outcome, pending: st.pending, workerErrors: st.worker_errors, deliveryErrors: st.delivery_errors,
	});
}

export function hasRun(store: SessionStore, taskId: string, cwd?: string): boolean {
	try { assertTaskId(taskId); } catch { return false; }
	if (pathEntryExists(join(store.indexRoot, `${taskId}.json`))) return true;
	return Boolean(cwd && pathEntryExists(join(cwd, ".pi", "agent-sessions", taskId, "manifest.json")));
}

function sameProjectPath(a: string, b: string): boolean {
	const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
	return canonical(a) === canonical(b);
}

export function sessionFolderMissing(manifest: BootstrapManifest): boolean {
	assertNoSymlinkPath(manifest.session_dir);
	if (manifest.session_dir_removed) return true;
	try {
		lstatSync(manifest.session_dir);
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true;
		throw error;
	}
}

export function steeringContext(
	deps: ObservationDeps,
	taskId: string,
	cwd?: string,
): {
	status: RunStatus;
	runContext: SteeringRunContext;
	nodesByInstance: Map<string, SteeringNodeState>;
} {
	assertTaskId(taskId);
	const storedManifest = deps.store.load(taskId, cwd, true);
	if (storedManifest.session_dir_removed) {
		try { sessionFolderMissing(storedManifest); }
		catch (error) { throw new Error(`Cannot inspect run "${taskId}" for steering: ${errorMessage(error)}`); }
		throw new MissingSteeringSessionError(taskId, storedManifest.status === "cleaned");
	}
	let status: RunStatus;
	try {
		status = deps.readPassiveStatusForSteering
			? deps.readPassiveStatusForSteering(taskId, cwd)
			: observeStatus(deps, taskId, cwd);
	} catch (error) {
		if (sessionFolderMissing(storedManifest) || ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(storedManifest.session_dir))) {
			throw new MissingSteeringSessionError(taskId, storedManifest.status === "cleaned");
		}
		throw error;
	}
	const { manifest } = status;
	let runCancelled = manifest.status === "error" && manifest.phase === "cancelled";
	const runInactiveOrSettled = Boolean(manifest.session_dir_removed)
		|| manifest.status === "cleaned"
		|| manifest.status === "error"
		|| status.outcome.terminal;
	if (!runInactiveOrSettled && pathEntryExists(manifest.session_dir)) {
		const runCancel = readRunCancelRecordSafe(manifest.session_dir, manifest.task_id);
		if (runCancel.error) throw new Error(runCancel.error);
		if (runCancel.record) runCancelled = true;
	}
	const runContext: SteeringRunContext = {
		status: manifest.status,
		phase: manifest.phase,
		session_dir_removed: Boolean(manifest.session_dir_removed),
		run_cancelled: runCancelled,
		outcome_terminal: status.outcome.terminal,
		outcome_state: status.outcome.state,
	};
	const nodesByInstance = new Map<string, SteeringNodeState>();
	for (const agent of status.agents) {
		let steeringCapable: boolean | undefined;
		let processState = agent.process_state;
		const entry = manifest.pane_manifest.find(entry => entry.instance_id === agent.instance_id);
		const runner = entry ?? agent;
		const speaker = entry?.model_ladder?.length && !manifest.session_dir_removed
			? resolveLadderNodeSpeaker(manifest.session_dir, manifest.task_id, agent.instance_id)
			: { state: "not_ladder" as const };
		const activeInstanceId = speaker.state === "waiting"
			? speaker.active_instance_id
			: speaker.state === "done"
				? speaker.final.last_instance_id
				: agent.instance_id;
		const runtimeCaps = resolveStubDelegateCapabilities(runner, deps.env);
		const caps = runtimeCaps ?? resolveRunnerCapabilities(runner);
		if (activeInstanceId !== agent.instance_id && !manifest.session_dir_removed) {
			try {
				const ready = parseWorkerReady(readJson<unknown>(readyPath(manifest.session_dir, activeInstanceId)));
				if (ready.task_id === manifest.task_id && ready.token === manifest.token && ready.instance_id === activeInstanceId) {
					processState = processAlive(ready) ? "alive" : "exited";
					if (processState === "alive" && caps?.steering_notes && caps.completion_channel === "host_ipc") {
						steeringCapable = typeof ready.steering === "number" && ready.steering >= 1;
					}
				} else {
					processState = "unknown";
				}
			} catch {
				processState = "unknown";
				steeringCapable = false;
			}
		} else if (processState === "alive" && caps?.steering_notes && caps.completion_channel === "host_ipc" && !manifest.session_dir_removed) {
			try {
				const ready = parseWorkerReady(readJson<unknown>(readyPath(manifest.session_dir, activeInstanceId)));
				if (ready.task_id === manifest.task_id && ready.token === manifest.token && ready.instance_id === activeInstanceId) {
					steeringCapable = typeof ready.steering === "number" && ready.steering >= 1;
				}
			} catch {
				steeringCapable = false;
			}
		}
		const nodeState: SteeringNodeState = {
			node_id: agent.node_id,
			instance_id: agent.instance_id,
			kind: agent.kind,
			execution: agent.execution,
			parked: agent.parked,
			finalized: agent.finalized,
			wait_reason: agent.wait_reason,
			cancelling: agent.cancelling,
			state: agent.state,
			error: agent.error,
			process_state: processState,
			resource_status: agent.resource,
			...(steeringCapable !== undefined ? { steering_capable: steeringCapable } : {}),
			...(runtimeCaps && { runtime_steering_notes: runtimeCaps.steering_notes }),
			...(caps ? { mid_flight_steering: caps.completion_channel === "host_ipc" } : {}),
		};
		nodesByInstance.set(agent.instance_id, nodeState);
		if (activeInstanceId !== agent.instance_id) nodesByInstance.set(activeInstanceId, nodeState);
	}
	return { status, runContext, nodesByInstance };
}

/**
 * True when `taskId` is an active steerable run (in `cwd` when specified).
 * Returns false for missing, cleaned, error, settled, or other-project runs;
 * surfaces corruption/validation errors on otherwise-eligible runs.
 */
export function isSteerableRun(deps: ObservationDeps, taskId: string, cwd?: string): boolean {
	try { assertTaskId(taskId); } catch { return false; }
	const indexPath = join(deps.store.indexRoot, `${taskId}.json`);
	const localPath = cwd ? join(cwd, ".pi", "agent-sessions", taskId, "manifest.json") : undefined;
	if (!pathEntryExists(indexPath) && !(localPath && pathEntryExists(localPath))) {
		return false;
	}
	let manifest: BootstrapManifest;
	try {
		manifest = observeManifest(deps, deps.store.load(taskId, cwd, true));
	} catch (error) {
		throw new Error(`Cannot inspect run "${taskId}" for steering: ${errorMessage(error)}`);
	}
	if (cwd && !sameProjectPath(manifest.project_cwd, cwd)) {
		return false;
	}
	if (manifest.session_dir_removed) {
		try { sessionFolderMissing(manifest); }
		catch (error) { throw new Error(`Cannot inspect run "${taskId}" for steering: ${errorMessage(error)}`); }
		return false;
	}
	if (manifest.status === "cleaned" || manifest.status === "error") {
		return false;
	}
	try {
		return listSteerableNodes(deps, taskId, cwd).length > 0;
	} catch (error) {
		throw new Error(`Cannot inspect run "${taskId}" for steering: ${errorMessage(error)}`);
	}
}

/**
 * True when `taskId` names an active, non-terminal in-project run (even if its nodes
 * are currently ineligible for steering, e.g. older workers lacking steering capability).
 */
export function isActiveNonTerminalRun(deps: ObservationDeps, taskId: string, cwd?: string): boolean {
	try { assertTaskId(taskId); } catch { return false; }
	if (!hasRun(deps.store, taskId, cwd)) return false;
	const manifest = observeManifest(deps, deps.store.load(taskId, cwd, true));
	if (cwd && !sameProjectPath(manifest.project_cwd, cwd)) return false;
	if (manifest.session_dir_removed || manifest.status === "cleaned" || manifest.status === "error") return false;
	if (sessionFolderMissing(manifest)) return false;
	const { status } = steeringContext(deps, taskId, cwd);
	return !status.outcome.terminal;
}

export function discoverSteerableRuns(
	deps: ObservationDeps,
	cwd?: string,
	options: { failOnUnreadableLocalEvidence?: boolean } = {},
): {
	runs: Array<{
		task_id: string;
		topology: BootstrapManifest["topology"];
		status: BootstrapManifest["status"];
		phase: string;
		project_cwd: string;
		steerable_nodes: number;
		factory_managed: boolean;
	}>;
	skipped: Array<{ task_id: string; reason: string }>;
} {
	const byTask = new Map<string, BootstrapManifest>();
	const skipped: Array<{ task_id: string; reason: string }> = [];
	for (const m of deps.store.list(Number.MAX_SAFE_INTEGER)) {
		if (cwd && !sameProjectPath(m.project_cwd, cwd)) continue;
		byTask.set(m.task_id, m);
	}
	if (cwd) {
		let sessionsRoot: string | undefined;
		try {
			const candidate = join(realpathSync(cwd), ".pi", "agent-sessions");
			if (pathEntryExists(candidate)) {
				assertNoSymlinkPath(candidate);
				if (lstatSync(candidate).isDirectory()) sessionsRoot = candidate;
			}
		} catch (error) {
			throw new Error(`Cannot inspect local bootstrap sessions for steering: ${errorMessage(error)}`);
		}
		if (sessionsRoot) {
			const hasSessionEvidence = (sessionDir: string): boolean => {
				try { return readdirSync(sessionDir).some(name => name !== "manifest.json"); }
				catch { return true; }
			};
			for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
				try { assertTaskId(entry.name); } catch { continue; }
				if (entry.isSymbolicLink()) {
					skipped.push({ task_id: entry.name, reason: `Refusing symlinked bootstrap session path` });
					continue;
				}
				if (!entry.isDirectory()) continue;
				if (byTask.has(entry.name)) continue;
				const sessionDir = join(sessionsRoot, entry.name);
				const localManifest = join(sessionDir, "manifest.json");
				const indexManifest = join(deps.store.indexRoot, `${entry.name}.json`);
				if (!pathEntryExists(localManifest) && !pathEntryExists(indexManifest)) {
					if (options.failOnUnreadableLocalEvidence && hasSessionEvidence(sessionDir)) {
						skipped.push({
							task_id: entry.name,
							reason: "session evidence remains but no readable manifest is available",
						});
					}
					continue;
				}
				let loaded: BootstrapManifest;
				try {
					loaded = deps.store.load(entry.name, cwd, true);
				} catch (error) {
					// A directory containing only an unloadable manifest may be a harmless orphan. Other
					// session files are evidence that implicit selection should warn about via skipped.
					if (!pathEntryExists(indexManifest)) {
						if (options.failOnUnreadableLocalEvidence && hasSessionEvidence(sessionDir)) {
							skipped.push({
								task_id: entry.name,
								reason: `manifest.json is unreadable while session evidence remains (${errorMessage(error)})`,
							});
						}
						continue;
					}
					const msg = errorMessage(error);
					const fileHint = `${entry.name}.json`;
					skipped.push({
						task_id: entry.name,
						reason: msg.includes(".json") ? msg : `${fileHint}: ${msg}`,
					});
					continue;
				}
				if (sameProjectPath(loaded.project_cwd, cwd)) {
					byTask.set(loaded.task_id, loaded);
				}
			}
		}
	}
	const runs: Array<{
		task_id: string;
		topology: BootstrapManifest["topology"];
		status: BootstrapManifest["status"];
		phase: string;
		project_cwd: string;
		steerable_nodes: number;
		factory_managed: boolean;
	}> = [];
	for (const manifest of byTask.values()) {
		if (manifest.status === "cleaned" || manifest.status === "error" || manifest.session_dir_removed) continue;
		try {
			if (sessionFolderMissing(manifest)) continue;
			// Cheap pre-filter before full status(): a run cannot be steered unless at least one
			// non-command node has a live worker process or is still launching, and in non-loop runs has not yet finished.
			const liveWorkerIds = new Set(liveWorkersIn(manifest.session_dir));
			const canPotentiallySteer = (entry: BootstrapManifest["pane_manifest"][number]) =>
				entry.kind !== "command" && (liveWorkerIds.has(entry.instance_id) || LAUNCH_PANE_STATES.has(entry.status));
			if (!manifest.pane_manifest.some(canPotentiallySteer)) continue;
			if (!manifest.review_plan) {
				const allPotentiallySteerableFinished = manifest.pane_manifest.every(
					entry => !canPotentiallySteer(entry)
						|| pathEntryExists(resultPath(manifest.session_dir, entry.instance_id))
						|| pathEntryExists(dispositionPath(manifest.session_dir, entry.instance_id)),
				);
				if (allPotentiallySteerableFinished) continue;
			}
			const nodes = listSteerableNodes(deps, manifest.task_id, cwd);
			if (nodes.length > 0) {
				runs.push({
					task_id: manifest.task_id,
					topology: manifest.topology,
					status: manifest.status,
					phase: manifest.phase,
					project_cwd: manifest.project_cwd,
					steerable_nodes: nodes.length,
					factory_managed: Boolean(manifest.factory_managed),
				});
			}
		} catch (error) {
			try {
				if (sessionFolderMissing(manifest)) continue;
			} catch (inspectionError) {
				skipped.push({ task_id: manifest.task_id, reason: errorMessage(inspectionError) });
				continue;
			}
			skipped.push({ task_id: manifest.task_id, reason: errorMessage(error) });
		}
	}
	return { runs, skipped };
}

export function listSteerableRuns(
	deps: ObservationDeps,
	cwd?: string,
	options: {
		failOnUnreadableLocalEvidence?: boolean;
		skipped?: Array<{ task_id: string; reason: string }>;
	} = {},
): Array<{
	task_id: string;
	topology: BootstrapManifest["topology"];
	status: BootstrapManifest["status"];
	phase: string;
	project_cwd: string;
	steerable_nodes: number;
	factory_managed: boolean;
}> {
	const result = discoverSteerableRuns(deps, cwd, options);
	if (options.skipped) options.skipped.push(...result.skipped);
	return result.runs;
}

export function listSteerableNodes(
	deps: ObservationDeps,
	taskId: string,
	cwd?: string,
): Array<{
	node_id: string;
	instance_id: string;
	persona_name: string;
	state: SteerableNodeMode;
	pending_steering: number;
	consumed_steering: number;
}> {
	const { status, runContext, nodesByInstance } = steeringContext(deps, taskId, cwd);
	if (runContext.session_dir_removed || runContext.status === "cleaned" || runContext.status === "error" || runContext.run_cancelled || runContext.outcome_terminal) {
		return [];
	}
	const records = readSteeringRecords(status.manifest.session_dir, { task_id: status.manifest.task_id, run_token: status.manifest.token });
	const projected = projectSteeringNotes(records, runContext, nodesByInstance);
	const out: Array<{
		node_id: string;
		instance_id: string;
		persona_name: string;
		state: SteerableNodeMode;
		pending_steering: number;
		consumed_steering: number;
	}> = [];
	for (const entry of status.manifest.pane_manifest) {
		const nodeState = nodesByInstance.get(entry.instance_id);
		if (!nodeState) continue;
		const eligibility = resolveNodeSteerability(runContext, nodeState, { requireLiveWorker: true });
		if (!eligibility.steerable) continue;
		const nodeNotes = projected.filter(note => note.instance_id === entry.instance_id);
		out.push({
			node_id: entry.node_id,
			instance_id: entry.instance_id,
			persona_name: entry.persona_name,
			state: eligibility.mode,
			pending_steering: nodeNotes.filter(note => note.state === "pending").length,
			consumed_steering: nodeNotes.filter(note => note.state === "consumed").length,
		});
	}
	return out;
}

export function listSteeringNotes(
	deps: ObservationDeps,
	taskId: string,
	options: { nodeId?: string; cwd?: string } = {},
): ProjectedSteeringNote[] {
	const { status, runContext, nodesByInstance } = steeringContext(deps, taskId, options.cwd);
	const { manifest } = status;
	if (manifest.session_dir_removed) {
		throw new MissingSteeringSessionError(taskId, manifest.status === "cleaned");
	}
	let instanceFilter: string | undefined;
	if (options.nodeId !== undefined) {
		const wantedNode = assertSimpleIdentifier(options.nodeId, "node_id").toLowerCase();
		const entry = manifest.pane_manifest.find(item => item.node_id.toLowerCase() === wantedNode);
		if (!entry) {
			throw new Error(`Unknown node_id "${options.nodeId}" in run "${taskId}"`);
		}
		instanceFilter = entry.instance_id;
	}
	let records: ReturnType<typeof readSteeringRecords>;
	try {
		records = readSteeringRecords(manifest.session_dir, { task_id: manifest.task_id, run_token: manifest.token });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(manifest.session_dir)) {
			throw new MissingSteeringSessionError(taskId, manifest.status === "cleaned");
		}
		throw error;
	}
	const projected = projectSteeringNotes(records, runContext, nodesByInstance);
	return instanceFilter ? projected.filter(note => note.instance_id === instanceFilter) : projected;
}
