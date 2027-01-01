/** Durable bootstrap state. Project files are indexed independently of the dispatcher's cwd. */
import type { InterventionPolicy } from "./intervention.ts";
import { parseLearnedConstraintsSnapshot, type LearnedConstraintsSnapshot } from "./constraints.ts";
import { parseFactoryKnowledgeSnapshot, type FactoryKnowledgeSnapshot } from "./knowledge.ts";
import { parsePreviousRunReport, type PreviousRunReport } from "./restart-report.ts";
import { parseLaneConfig, type LaneConfig, type RiskLaneAssessment } from "./lanes.ts";
import { parseReviewPlan, reviewLoopFor, type EscalationPhase, type ReviewPlan } from "./review-plan.ts";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
	COLLABORATION_MODES, DEPENDENCY_POLICIES, DISPOSITION_STATES, FAILURE_POLICIES, JOIN_POLICIES, WORKSPACE_STRATEGY,
	type CauseRef, type DependencyPolicy, type DispositionState, type ExecutionState, type FailurePolicy, type JoinPolicy, type ResolvedCollaborationMode, type WorkspaceStrategy,
} from "./outcomes.ts";
import type { ArtifactMetadata, OutputContract, RosterEntry, VerificationSummary } from "./contracts.ts";
import type { StructuredReviewFinding } from "./structured-review.ts";
import type { NonConvergenceSuspicion } from "./non-convergence.ts";
import type { HandoffTransport } from "./handoff.ts";
import { HOST_BACKENDS, type HostBackendName, type HostNodeRef } from "./host-backend.ts";
import { WRITE_SCOPE_MODES, type WriteScopeAssessment, type WriteScopeMode } from "./write-scope.ts";
import { normalizeDelegateConfig, type DelegateConfig } from "./delegate-config.ts";
import { checkDelegateEnvelope, checkDelegateEvidence, DELEGATE_VERSION, LADDER_VERSION, type DelegateEnvelope, type DelegateEvidence, type RunnerKind } from "./delegate-evidence.ts";
import { COMPLETION_USAGE_VERSION, parseCompletionUsage, readCompletionUsage, type CompletionUsage, type CompletionUsageState } from "./usage.ts";
import type { ResolvedModelRung } from "./model-utils.ts";
import type { ReportLadderHistory } from "./model-ladder.ts";
export { parseCompletionUsage, readCompletionUsage, type CompletionUsage, type CompletionUsageState };
export { LADDER_VERSION };

/**
 * Identities (see the bootstrap README): the run is the public `task_id`; a node is one planned assignment;
 * the persona is the reusable configuration it runs; an attempt is one execution of a node; the worker instance
 * is the live process/Coms identity (`instance_id`, with the session recorded in its ready file).
 */
export const NODE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/;
/** Persisted-format versions. Version 1 is the original persona-keyed format; chain/team records use version 2; fan-out graph records use version 3; join graph records use version 4; chain review records use version 5; graph review records use version 6. */
export const CURRENT_VERSION = 2;
export const GRAPH_VERSION = 3;
export const JOIN_GRAPH_VERSION = 4;
export const REVIEW_VERSION = 5;
export const GRAPH_REVIEW_VERSION = 6;
export const COMMAND_VERSION = 7;
export const LANE_VERSION = 8;
export const CONSTRAINTS_VERSION = 9;
/**
 * Token-ledger result record version (v10): adds optional `usage` on `WorkerCompletion`.
 * Batching rule: P2 takes exactly one `WorkerCompletion` bump (v10) and one SQLite bump (v14 in `factory/storage.ts`),
 * introduced together in ticket 01. No other P2 ticket may add a `WorkerCompletion` or SQLite version bump.
 */
export const TOKEN_LEDGER_VERSION = COMPLETION_USAGE_VERSION;
/**
 * Factory-knowledge record version (v11): adds `factory_knowledge` snapshot pinned at launch.
 * Batching rule: P3 takes no SQLite change and exactly one manifest/task-input bump (v11).
 */
export const KNOWLEDGE_VERSION = 11;
const READABLE_VERSIONS = [1, 2];

/** Kinds accepted by the current durable record formats. Delegate support is plan-only. */
export type PersistedNodeKind = "agent" | "command";
export type NodeKind = PersistedNodeKind | "delegate";
export type Topology = "chain" | "team" | "graph";

/** Deterministic execution evidence persisted by command nodes on completion or cancellation. */
export interface CommandEvidence {
	version: 1;
	command: string;
	args: string[];
	working_directory: string;
	exit_code: number | null;
	signal: NodeJS.Signals | null;
	started_at: string;
	finished_at: string;
	duration_ms: number;
	spawn_error?: string;
	termination_error?: string;
	process_group_id?: number;
	process_group_killed?: boolean;
	stdout_bytes: number;
	stderr_bytes: number;
	stdout_excerpt?: string;
	stderr_excerpt?: string;
}

export interface CommandProcessGroupRecord {
	version: 1;
	identity: CompletionIdentity;
	pgid: number;
	/** Absent in handles written by older command runners. */
	launch_mode?: "host_terminal" | "headless_process";
	scope?: string;
	descendant_marker?: string;
	start_time?: string;
	started_at: string;
}

export interface BootstrapResult {
	/** Persona that produced the result (several nodes may share one). */
	agent_name: string;
	/** The assignment this result belongs to. Absent on results written before node identities existed. */
	node_id?: string;
	status: "success" | "partial" | "failure";
	summary: string;
	detail: string;
	artifacts?: ArtifactMetadata[];
	outputs?: Record<string, unknown>;
	verification?: VerificationSummary[];
	metrics?: Record<string, number>;
	warnings?: string[];
	next_steps?: string[];
	command_evidence?: CommandEvidence;
}

/**
 * A report entry for a node that did not execute. It has no worker result and never claims success: its `status` is the not-executed
 * execution state itself, `summary` says why, and `causes` references the nodes (and evidence) responsible.
 */
export interface NotExecutedEntry {
	agent_name: string;
	node_id: string;
	status: "blocked" | "skipped" | "cancelled";
	summary: string;
	detail: string;
	execution_state: "blocked" | "skipped" | "cancelled";
	causes: CauseRef[];
	command_evidence?: CommandEvidence;
}
/** A worker error is evidence about a resultless attempt, not a result submitted by the worker. */
interface ModelFailureReportEntry {
	agent_name: string;
	node_id: string;
	status: "needs_attention";
	execution_state: "needs_attention";
	summary: string;
	detail: string;
	causes: CauseRef[];
	command_evidence?: undefined;
	model_failure_cause: import("./model-failure.ts").ModelFailureCause;
}
/** One node's line in a report: its worker's result, its model failure, or the record that it did not execute. */
export type ReportEntry = import("./failure-trace.ts").FailureTrace & ((BootstrapResult & { execution_state?: ExecutionState; execution_reason?: string; causes?: CauseRef[] }) | NotExecutedEntry | ModelFailureReportEntry) & {
	kind?: NodeKind;
	delegate_evidence?: DelegateEvidence;
	model_failure_cause?: import("./model-failure.ts").ModelFailureCause;
	skipped_ladder_rungs?: Array<{ rung: number; model: string; cause?: import("./model-failure.ts").ModelFailureCause }>;
	ladder_history?: ReportLadderHistory;
	review_history?: ReportReviewHistory;
	risk_lane?: RiskLaneAssessment;
	write_scope?: WriteScopeAssessment;
	usage?: CompletionUsageState;
	undelivered_edges?: Array<{ destination: string; reason: string }>;
};

export interface ReportEscalationSummary {
	reviewer_node_id: string;
	reviewer_instance_id: string;
	target_node_id: string;
	target_instance_id: string;
	fallback_instance_id: string;
	fallback_persona: string;
	fallback_model?: string;
	fallback_model_ladder?: ResolvedModelRung[];
	fallback_ladder_rung?: number;
	fallback_ladder_total_rungs?: number;
	fallback_ladder_try?: number;
	fallback_ladder_rung_tries?: number;
	fallback_current_model?: string;
	fallback_skipped_rungs?: Array<{ rung: number; model: string; cause?: string }>;
	fallback_attempts?: Array<{ attempt: number; model: string; thinking?: string; rung_index: number; try_in_rung: number; outcome: string; reason?: string }>;
	phase: "not_needed" | "reserved" | EscalationPhase;
	trigger?: string;
	trigger_kind?: "rejection" | "failure" | "unreachable";
	trigger_attempt?: number;
	fallback_attempt?: number;
	admitted?: boolean;
	started_attempts: number;
	reserved_attempts: number;
	/** Protected fallback capacity returned to the shared budget because escalation was ruled out (never an Attempt that started). */
	released_attempts?: number;
	committed_attempts: number;
	error?: string;
}

export interface ReportReviewHistory {
	version: 1;
	attempt_limit: number;
	attempts: Array<{
		number: number;
		state: ExecutionState;
		summary: string;
		verdict?: string;
		findings?: StructuredReviewFinding[];
		unreviewed?: boolean;
		escalation?: boolean;
		persona_name?: string;
		risk_lane?: RiskLaneAssessment;
		write_scope?: WriteScopeAssessment;
		usage?: CompletionUsageState;
	}>;
	/** Present on the decision node once the loop settles. */
	ended?: string;
	escalation?: ReportEscalationSummary;
	/** Report-only non-convergence suspicions (ticket 08), derived at report time from persisted verification records. Additive: it is written into `report.json` when present, and is never a Verdict, route or charge. */
	non_convergence?: NonConvergenceSuspicion[];
}

/**
 * One planned node's launch record, in the normalized in-memory form. Version 1 files stored the persona as
 * `agent_name` and had no separate node or attempt; they are normalized on read (`node_id` = persona name) and
 * written back unchanged in the version 1 form, never rewritten into version 2.
 */
export interface AgentLaunch {
	kind?: NodeKind;
	delegate?: DelegateConfig;
	command?: string;
	args?: string[];
	working_directory?: string;
	node_id: string;
	persona_name: string;
	/** One execution of the node. Absent for version 1 runs, which predate attempts. */
	attempt_id?: string;
	instance_id: string;
	expected_coms_name: string;
	expected_model: string;
	label: string;
	step?: number;
	predecessor?: string;
	successor?: string;
	/** Inbound source instance IDs (set for graph topology). */
	inbound_edges?: string[];
	tab_id?: string;
	pane_id?: string;
	terminal_id?: string;
	/** Backend-owned opaque per-launch handle reference. */
	host_ref?: HostNodeRef;
	status: "planned" | "creating" | "tab_created" | "launch_submitted" | "ready" | "released" | "closed";
	error?: string;
	/**
	 * How this node's dependency on its predecessor treats the predecessor's outcome (chain followers only). Absent on records written
	 * before policies existed, which ran under `allow_partial`: read it through `dependencyPolicyOf`.
	 */
	dependency_policy?: DependencyPolicy;
	/** How a join node combines its inbound edges (`all_success` or `allow_partial`). */
	join_policy?: JoinPolicy;
	/**
	 * Verification checks this node must pass (its `required_checks` and its output contract's): they are also what a dependent needs to
	 * find passing and current when it is admitted. Recorded so status can show their evidence.
	 */
	required_checks?: string[];
	/** Running-task duration deadline in ms once admitted/started. Absent unless configured. */
	task_timeout_ms?: number;
	/** Dependency-wait timeout in ms without useful upstream progress (chain followers only). */
	dependency_wait_timeout_ms?: number;
	/** Declared read-only paths within project_cwd. */
	read_paths?: string[];
	/** Declared writable paths within project_cwd (advisory shared-cwd ownership). */
	write_paths?: string[];
	/** Lexical write-scope patterns (without resolving symlinks inside project_cwd). */
	write_scope_paths?: string[];
	/** Earlier conflicting writers (instance_ids) this node waits for in deterministic plan order. */
	ownership_wait_for?: string[];
	/** Resolved model ladder declared by the node's persona (version 13 / LADDER_VERSION only). */
	model_ladder?: ResolvedModelRung[];
}

/** Run-wide attempt budget frozen on a ladder manifest when no review plan carries it. */
export interface LadderBudget {
	max_total_attempts: number;
	max_total_attempts_source: string;
	node_count: number;
}

export type CleanupMode = "on_success" | "manual";
export const DEFAULT_CLEANUP_SETTLE_MS = 3000;
export const MAX_CLEANUP_SETTLE_MS = 86_400_000;

interface CleanupPolicy {
	version: 1;
	mode: CleanupMode;
	settle_ms: number;
}

export const cleanupPolicyPath = (dir: string): string => join(dir, "cleanup-policy.json");

export interface FactoryManagedInfo {
	version: 1;
	factory_id: string;
	factory_name: string;
	input_id: string;
	attempt_id: string;
	request_id: string;
	bound_version: string;
	canonical_checkout: string;
	checkout_key: string;
	state_db_path: string;
	coord_db_path: string;
}

export interface BootstrapManifest extends DelegateEnvelope {
	/** Factory association metadata when launched by a software factory. Absent on standalone runs. */
	factory_managed?: FactoryManagedInfo;
	/** Versioned independently of node, graph and review records. Absent in runs launched before this policy existed. */
	cleanup_policy?: CleanupPolicy;
	cleanup_trigger?: "auto";
	cleanup_at?: string;
	version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | typeof KNOWLEDGE_VERSION | typeof DELEGATE_VERSION | typeof LADDER_VERSION;
	review_plan?: ReviewPlan;
	/** Run-wide attempt budget for ladder runs (version 13 / LADDER_VERSION only). */
	ladder_budget?: LadderBudget;
	/** Frozen project risk-lane globs captured at launch when lanes are configured on a decision run. */
	lanes?: LaneConfig;
	/** Frozen project learned-constraints snapshot captured at launch when `.pi/constraints.json` is active. */
	learned_constraints?: LearnedConstraintsSnapshot;
	/** Frozen project factory-knowledge snapshot captured at launch when `.pi/factory-knowledge/` is active. */
	factory_knowledge?: FactoryKnowledgeSnapshot;
	/** Whether the launch request used the legacy name/sub_task form or explicit nodes. Version 2+ only. */
	request_form?: "legacy" | "nodes";
	/** Collaboration mode governing peer Coms activation. Absent on pre-09 records (read as "legacy"). */
	collaboration_mode?: ResolvedCollaborationMode;
	/** How other members behave when one member fails. Absent on pre-09 records (read as "independent"). */
	failure_policy?: FailurePolicy;
	/** Workspace strategy used for this run ("shared_cwd" by default). */
	workspace_strategy?: WorkspaceStrategy;
	/** Host backend selected when the run launched; absent on legacy runs (read as "herdr"). */
	host_backend?: HostBackendName;
	/** Write scope observation mode resolved at launch; absent on built-in default ("warning_only"). */
	write_scope_mode?: WriteScopeMode;
	task_id: string;
	task: string;
	topology: Topology;
	project_cwd: string;
	session_dir: string;
	workspace_id: string;
	coms_project: string;
	dispatcher_coms_name?: string;
	dispatcher_session_id?: string;
	status: "launching" | "applied" | "error" | "cleaned";
	phase: string;
	created_at: string;
	updated_at: string;
	token: string;
	pane_manifest: AgentLaunch[];
	error?: string;
	cleanup_errors?: string[];
	/** Cleanup found no live tab/pane for these agents, or kept a checkout observation hold for a still-running or unverified writer. */
	cleanup_notes?: string[];
	/** Session files are unavailable (deleted or missing); no further project writes are attempted. */
	session_dir_removed?: boolean;
	/** Session files were deleted by an explicit delete_session_files cleanup. */
	session_files_deleted?: boolean;
	/** The launch was found interrupted (its launcher died) and the manifest was reconciled from durable markers. */
	reconciled?: boolean;
	/** Configurable run-level deadlines and grace period (additive; omitted when using defaults/legacy). */
	task_timeout_ms?: number;
	dependency_wait_timeout_ms?: number;
	liveness_timeout_ms?: number;
	cancel_grace_ms?: number;
}

/** Binding stored on a node-failure successor worker config (no plan uses this yet; leaves all existing record versions unchanged). */
export interface WorkerSuccessionBinding {
	version: 1;
	kind: "node_failure";
	root_instance_id: string;
	sequence: number;
	predecessor_instance_id: string;
	predecessor_attempt_id: string;
	handoff_id: string;
	input_digest: string;
	record_path: string;
}

/** Normalized worker configuration. Version 1 files (no `version`) carried `agent_name` and are normalized on read. */
export interface WorkerConfig extends DelegateEnvelope {
	/** Present only on a node-failure successor agent launched through the shared succession mechanism. */
	succession?: WorkerSuccessionBinding;
	/** Set on a persona-fallback worker config to record how escalation was triggered. */
	escalation_trigger?: "rejection" | "failure" | "unreachable";
	/** When true, keep write-path ownership and checkout observation held if this attempt fails before a succession is committed. */
	retain_hold_on_failure?: boolean;
	/** Launch-pinned attempt-one digest; absent on pre-input tracer records. */
	delegate_input_hash?: string;
	kind?: NodeKind;
	delegate?: DelegateConfig;
	command?: string;
	args?: string[];
	working_directory?: string;
	factory_managed?: FactoryManagedInfo;
	/** Set only for a factory-managed node its definition opted in to ask a human for direction. */
	intervention?: InterventionPolicy;
	submitted_brief?: string;
	/** Carried-over report from the previous run on an automatic **Restart**, separate from `submitted_brief`. */
	previous_run_report?: PreviousRunReport;
	version?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | typeof KNOWLEDGE_VERSION | typeof DELEGATE_VERSION | typeof LADDER_VERSION;
	review_plan?: ReviewPlan;
	/** Resolved model ladder for this node (version 13 / LADDER_VERSION only). */
	model_ladder?: ResolvedModelRung[];
	/** Run-wide attempt budget frozen at launch for ladder runs (version 13 / LADDER_VERSION only). */
	ladder_budget?: LadderBudget;
	/** Frozen project risk-lane globs captured at launch when lanes are configured on a decision run. */
	lanes?: LaneConfig;
	/** Frozen project learned-constraints snapshot captured at launch when `.pi/constraints.json` is active. */
	learned_constraints?: LearnedConstraintsSnapshot;
	/** Frozen project factory-knowledge snapshot captured at launch when `.pi/factory-knowledge/` is active. */
	factory_knowledge?: FactoryKnowledgeSnapshot;
	/** Source attempt for the active inbound handoff. Derived locally from the review plan. */
	predecessor_attempt?: number;
	/** Optional Host backend override for worker fixtures without a manifest. */
	host_backend?: HostBackendName;
	/** The run ID. */
	task_id: string;
	token: string;
	session_dir: string;
	project_cwd: string;
	coms_dir: string;
	coms_project: string;
	/** Worker instance and Coms identity. */
	instance_id: string;
	node_id: string;
	persona_name: string;
	attempt_id?: string;
	/** The persona's system prompt snapshot. */
	persona: string;
	expected_model?: string;
	tools: string[];
	sub_task: string;
	topology: Topology;
	step?: number;
	predecessor?: string;
	successor?: string;
	inbound_edges?: string[];
	outbound_edges?: string[];
	dependency_policy?: DependencyPolicy;
	/** How a join node combines its inbound edges (`all_success` or `allow_partial`). */
	join_policy?: JoinPolicy;
	/**
	 * Durable handoff protocol this worker speaks (see handoff.ts): the source records an offer bound to the input digest, the destination
	 * validates it and claims the handoff before model work. Absent in configurations written before it existed and for version 1 workers,
	 * which keep the original notification and receipt behavior.
	 */
	handoff_protocol?: 1;
	startup_message: string;
	ready_timeout_ms: number;
	task_timeout_ms?: number;
	dependency_wait_timeout_ms?: number;
	liveness_timeout_ms?: number;
	cancel_grace_ms?: number;
	/** The run's overall task, so each agent understands how its sub-task fits. */
	task?: string;
	goal?: string;
	acceptance_criteria?: string[];
	constraints?: string[];
	role?: string;
	ownership?: string[];
	read_paths?: string[];
	write_paths?: string[];
	write_scope_paths?: string[];
	ownership_wait_for?: string[];
	write_scope_mode?: WriteScopeMode;
	collaboration_mode?: ResolvedCollaborationMode;
	failure_policy?: FailurePolicy;
	node_acceptance_criteria?: string[];
	node_constraints?: string[];
	output_contract?: OutputContract;
	required_checks?: string[];
	upstream_contracts?: Record<string, { output_contract?: OutputContract; required_checks?: string[] }>;
	/** Everyone in the run, in plan order (for coordination and orientation only). */
	roster?: RosterEntry[];
}

export const BOOTSTRAP_LAUNCH_COMMAND = "bootstrap-launch";

export function workerStartupMessages(startupMessage: string, hasAllowedSkills: boolean): string[] {
	// Pi awaits CLI messages in order. The command checks discovered skills and the
	// release barrier, then Pi drives the assignment through its own prompt lifecycle.
	return hasAllowedSkills ? [`/${BOOTSTRAP_LAUNCH_COMMAND} ${startupMessage}`, startupMessage] : [startupMessage];
}

export function unknownAllowedSkills(persona: string, names: string[]): string {
	return `Persona ${JSON.stringify(persona)} names skills Pi did not discover: ${names.map(name => JSON.stringify(name)).join(", ")}`;
}

export interface WorkerReady {
	/** Absent on older readiness records. */
	version?: 1 | 2;
	/** Unique to the loaded worker, even on reload within the same Pi process. */
	direction_incarnation?: string;
	task_id: string;
	token: string;
	instance_id: string;
	pid: number;
	session_id: string;
	name: string;
	endpoint: string;
	model: string;
	/** Kernel process start time (Linux /proc), used to detect PID reuse. */
	start_time?: string;
	kept_skills?: string[];
	unmatched_skills?: string[];
	/** Backend-neutral Host terminal/pane reference recorded from the worker's Host environment. */
	host_ref?: HostNodeRef;
	/** Herdr pane ID recorded from the worker's Herdr environment when running inside a Herdr pane. */
	pane_id?: string;
	/** Steering protocol capability recorded by workers (1 = file-backed steering notes). Absent on older readiness records. */
	steering?: number;
}

/** Who a result belongs to; version 2 completions record it so a misplaced or foreign file is detected on read. */
export interface CompletionIdentity { run_id: string; node_id: string; persona_name: string; attempt_id: string; instance_id: string }

export interface EdgeDeliveryState {
	state: "pending" | "sent" | "failed";
	transport?: HandoffTransport;
	error?: string;
	handoff_id?: string;
	updated_at?: string;
}

export interface WorkerCompletion extends DelegateEnvelope {
	runner_kind?: RunnerKind;
	delegate_evidence?: DelegateEvidence;
	/** Absent on version 1 records, which carry only the persona-keyed result. */
	version?: 2 | 5 | 6 | 7 | 8 | 9 | typeof TOKEN_LEDGER_VERSION | typeof KNOWLEDGE_VERSION | typeof DELEGATE_VERSION | typeof LADDER_VERSION;
	review_plan?: ReviewPlan;
	identity?: CompletionIdentity;
	result: BootstrapResult;
	/** Per-attempt token and model usage recorded by agent nodes at v10; omitted on command nodes and pre-v10 completions. */
	usage?: CompletionUsage;
	delivery: "pending" | "sent" | "not_required" | "failed";
	/** A blocking scope outcome is a terminal failure, not a deliverable handoff. */
	handoff_suppression?: "write_scope";
	delivery_error?: string;
	/** Per-outbound-edge delivery state for fan-out graphs, keyed by destination instance_id. */
	edge_deliveries?: Record<string, EdgeDeliveryState>;
	completed_at: string;
}

export const STARTUP_EVIDENCE_MAX_BYTES = 512 * 1024;
export const SIMPLE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;

export function assertTaskId(id: string): void {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(id)) throw new Error("Invalid bootstrap task_id");
}

export function assertSimpleIdentifier(value: unknown, field: string): string {
	const text = nonEmpty(value, field);
	if (!SIMPLE_ID_PATTERN.test(text) || text.includes("..")) {
		throw new Error(`${field} must be a simple identifier`);
	}
	return text;
}

export function hasParentSegment(path: string): boolean {
	return path.split(/[\\/]/).includes("..");
}

export function isLexicallyContainedPath(root: string, candidate: string): boolean {
	if (!root || !candidate || root.includes("\0") || candidate.includes("\0") || hasParentSegment(root) || hasParentSegment(candidate)) return false;
	const normRoot = resolve(root);
	const normCandidate = resolve(normRoot, candidate);
	const rel = relative(normRoot, normCandidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

function readOpenedBoundedJson<T>(fd: number, label: string, path: string, maxBytes: number): T {
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) {
			throw new Error(`Refusing non-regular file for ${label}: ${path}`);
		}
		if (st.size > maxBytes) {
			throw new Error(`Refusing oversized ${label} (${st.size} > ${maxBytes} bytes): ${path}`);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const chunkSize = 65_536;
		while (true) {
			const remaining = maxBytes - total;
			const toRead = Math.min(chunkSize, remaining + 1);
			const buf = Buffer.allocUnsafe(toRead);
			let bytesRead = 0;
			try {
				bytesRead = readSync(fd, buf, 0, toRead, null);
			} catch (error: any) {
				if (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK") {
					throw new Error(`Refusing blocking read for ${label}: ${path}`);
				}
				throw error;
			}
			if (bytesRead === 0) break;
			total += bytesRead;
			if (total > maxBytes) {
				throw new Error(`Refusing oversized ${label} (> ${maxBytes} bytes): ${path}`);
			}
			chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
		}
		return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as T;
	} finally {
		closeSync(fd);
	}
}

/**
 * Guarded bounded JSON reader for operator config files (`bootstrap.json`): allows symlinks
 * in parent components or to the config file itself, while still resolving the target first
 * and rejecting FIFOs, sockets, directories, oversized payloads, and blocking reads.
 */
export function readConfigJson<T>(path: string, label = path, maxBytes = STARTUP_EVIDENCE_MAX_BYTES): T {
	const lst = lstatSync(path);
	let resolvedTarget: string;
	let st: ReturnType<typeof statSync>;
	try {
		resolvedTarget = realpathSync(path);
		st = statSync(resolvedTarget);
	} catch (error) {
		if (lst.isSymbolicLink()) {
			throw new Error(`Refusing unresolvable symlink for ${label}: ${path} (${errorMessage(error)})`);
		}
		throw error;
	}
	if (!st.isFile()) {
		throw new Error(`Refusing non-regular file for ${label}: ${path}`);
	}
	const fd = openSync(resolvedTarget, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	return readOpenedBoundedJson<T>(fd, label, path, maxBytes);
}

/**
 * Startup-only bounded JSON reader: rejects symlinks anywhere on the path, requires a regular
 * file via lstat + O_NONBLOCK open + fstat, and enforces a hard byte cap while reading
 * (including against growth after fstat) before calling JSON.parse.
 */
export function readStartupJson<T>(path: string, label = path, maxBytes = STARTUP_EVIDENCE_MAX_BYTES): T {
	assertNoSymlinkPath(path);
	const lst = lstatSync(path);
	if (lst.isSymbolicLink()) {
		throw new Error(`Refusing symlinked ${label}: ${path}`);
	}
	if (!lst.isFile()) {
		throw new Error(`Refusing non-regular file for ${label}: ${path}`);
	}
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	return readOpenedBoundedJson<T>(fd, label, path, maxBytes);
}

/**
 * Safely read a JSON regular file on a symlink-free physical path without following symlinks
 * or blocking on non-regular files such as FIFOs.
 */
export function readRegularJsonNoSymlink<T>(path: string, label = path): T {
	assertNoSymlinkPath(path);
	const lst = lstatSync(path);
	if (lst.isSymbolicLink()) {
		throw new Error(`Refusing symlinked ${label}: ${path}`);
	}
	if (!lst.isFile()) {
		throw new Error(`Refusing non-regular file for ${label}: ${path}`);
	}
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		if (!fstatSync(fd).isFile()) {
			throw new Error(`Refusing non-regular file for ${label}: ${path}`);
		}
		return JSON.parse(readFileSync(fd, "utf8")) as T;
	} finally {
		closeSync(fd);
	}
}

export function syncDirectory(path: string): void {
	const fd = openSync(path, "r");
	try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function assertNoSymlinkPath(path: string): void {
	const absolute = resolve(path);
	const components: string[] = [];
	for (let current = absolute; ; current = dirname(current)) {
		components.push(current);
		if (dirname(current) === current) break;
	}
	for (const component of components.reverse()) {
		try {
			if (lstatSync(component).isSymbolicLink()) throw new Error(`Storage path contains a symlink: ${component}`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
}

export function createDurableDirectoryPath(path: string): void {
	assertNoSymlinkPath(path);
	mkdirSync(path, { recursive: true, mode: 0o700 });
	for (let current = path; ; current = dirname(current)) {
		syncDirectory(current);
		if (dirname(current) === current) break;
		syncDirectory(dirname(current));
	}
}

export function pathEntryExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

export function atomicJson(path: string, value: unknown, durable = false): void {
	atomicText(path, JSON.stringify(value, null, 2) + "\n", durable);
}

export function atomicText(path: string, text: string, durable = false): void {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		if (!durable) {
			writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
		} else {
			const fd = openSync(temporary, "wx", 0o600);
			try {
				writeFileSync(fd, text, "utf8");
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		}
		renameSync(temporary, path);
		if (durable) syncDirectory(dirname(path));
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Process start time from /proc/<pid>/stat (field 22), or undefined where unavailable. */
export function processStartTime(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	} catch { return undefined; }
}

/** Whether the acknowledged worker process is still the same live process (not a reused PID). */
export function processAlive(ready: { pid: number; start_time?: string }): boolean {
	try { process.kill(ready.pid, 0); }
	catch (error: any) {
		if (error?.code === "ESRCH") return false;
		// EPERM: the PID exists but belongs to another user, so it cannot be our worker any more.
		if (error?.code === "EPERM") return false;
		throw error;
	}
	if (!ready.start_time) return true;
	const current = processStartTime(ready.pid);
	return current === undefined || current === ready.start_time;
}

export function inspectCommandProcessGroup(pgid: number, leaderStartTime?: string): { alive: boolean; leaderReused?: boolean } {
	if (!Number.isInteger(pgid) || pgid <= 0) return { alive: false };
	if (leaderStartTime !== undefined) {
		const currentLeaderStart = processStartTime(pgid);
		if (currentLeaderStart !== undefined && currentLeaderStart !== leaderStartTime) {
			return { alive: false, leaderReused: true };
		}
	}
	try {
		process.kill(-pgid, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return { alive: false };
		if (code === "EPERM") return { alive: true };
		throw error;
	}
	// On Linux, kill(-pgid, 0) succeeds while unreaped zombies ('Z'/'X') remain; inspect /proc to check for live members.
	if (process.platform === "linux" && existsSync("/proc")) {
		try {
			for (const entry of readdirSync("/proc")) {
				if (!/^\d+$/.test(entry)) continue;
				try {
					const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
					const rparen = stat.lastIndexOf(")");
					if (rparen === -1) continue;
					const fields = stat.slice(rparen + 2).split(" ");
					const state = fields[0];
					const pgrp = Number(fields[2]);
					if (pgrp === pgid && state !== "Z" && state !== "X") return { alive: true };
				} catch { /* exited mid-scan */ }
			}
			return { alive: false };
		} catch { /* fallback below */ }
	}
	return { alive: true };
}

export function processGroupAlive(pgid: number, leaderStartTime?: string): boolean {
	return inspectCommandProcessGroup(pgid, leaderStartTime).alive;
}

export async function killProcessGroup(pgid: number, graceMs: number, leaderStartTime?: string): Promise<boolean> {
	const initial = inspectCommandProcessGroup(pgid, leaderStartTime);
	if (initial.leaderReused || !initial.alive) return true;
	const boundedGrace = Math.min(Math.max(graceMs, 0), 1000);
	if (boundedGrace > 0) {
		try { process.kill(-pgid, "SIGTERM"); } catch { /* already gone */ }
		const termDeadline = Date.now() + boundedGrace;
		while (processGroupAlive(pgid, leaderStartTime) && Date.now() < termDeadline) {
			await delay(10);
		}
	}
	const mid = inspectCommandProcessGroup(pgid, leaderStartTime);
	if (!mid.leaderReused && mid.alive) {
		try { process.kill(-pgid, "SIGKILL"); } catch { /* already gone */ }
		const killDeadline = Date.now() + 2000;
		while (processGroupAlive(pgid, leaderStartTime) && Date.now() < killDeadline) {
			await delay(10);
		}
	}
	const after = inspectCommandProcessGroup(pgid, leaderStartTime);
	return after.leaderReused === true || !after.alive;
}

export function commandProcessGroupPath(dir: string, key: string): string {
	return join(dir, `${key}.pgid.json`);
}

export function parseCommandProcessGroupRecord(raw: unknown, expected: CompletionExpectation): CommandProcessGroupRecord {
	if (!isRecord(raw)) throw new Error("malformed command process group record");
	checkVersion(raw.version, "command process group record", false, "", [1]);
	assertIdentityMatches(raw.identity, expected, "command process group");
	if (!Number.isInteger(raw.pgid) || (raw.pgid as number) <= 0) {
		throw new Error("command process group pgid must be a positive integer");
	}
	const started_at = nonEmpty(raw.started_at, "command process group started_at");
	if (!Number.isFinite(Date.parse(started_at))) throw new Error("command process group started_at must be an ISO date");
	if (raw.start_time !== undefined && typeof raw.start_time !== "string") {
		throw new Error("command process group start_time must be a string");
	}
	if (raw.launch_mode !== undefined && raw.launch_mode !== "host_terminal" && raw.launch_mode !== "headless_process") {
		throw new Error("execution handle has an invalid launch mode");
	}
	if (raw.scope !== undefined && (raw.launch_mode !== "headless_process" || typeof raw.scope !== "string" ||
		!/^\/(?:[\w@.\\-]+\/)*bootstrap-[a-f\d-]{36}\.scope$/.test(raw.scope) || raw.scope.split("/").some(part => part === "." || part === ".."))) {
		throw new Error("execution handle has an invalid scope identity");
	}
	if (raw.descendant_marker !== undefined && (raw.launch_mode !== "headless_process" || typeof raw.descendant_marker !== "string" ||
		!/^[a-f\d-]{36}$/.test(raw.descendant_marker))) throw new Error("execution handle has an invalid descendant marker");
	return raw as unknown as CommandProcessGroupRecord;
}

// ---- versioned readers (validation happens at the read boundary) ----

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmpty(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new Error(`${field} must be a non-empty string`);
	return value;
}

export function checkVersion(value: unknown, what: string, absentIsV1: boolean, subject = "", readable: number[] = READABLE_VERSIONS): number {
	const version = value === undefined && absentIsV1 ? 1 : value;
	if (typeof version !== "number" || !readable.includes(version)) {
		throw new Error(`Unsupported ${what} version ${JSON.stringify(value)}${subject}: this release reads version${readable.length > 1 ? "s" : ""} ${readable.length === 2 ? readable.join(" and ") : readable.join(", ")}. The record was left untouched; inspect or clean it up with a release that supports it`);
	}
	return version;
}

/**
 * The policy governing a node's dependency on its predecessor: none for a node without one; otherwise the recorded policy, or
 * `allow_partial` for records written before policies existed (they ran, and are still read, under that behavior).
 */
export function dependencyPolicyOf(node: { dependency_policy?: DependencyPolicy }, hasDependency: boolean): DependencyPolicy | undefined {
	return hasDependency ? node.dependency_policy ?? "allow_partial" : undefined;
}

/** Inbound source instance IDs for a launched node or worker config. */
export function inboundEdgesOf(entry: { predecessor?: string; inbound_edges?: string[] }): string[] {
	return entry.inbound_edges ?? (entry.predecessor ? [entry.predecessor] : []);
}

/** Outbound destination instance IDs for a launched node, derived from inbound edges. */
export function outboundEdgesOf(entries: ReadonlyArray<{ instance_id: string; predecessor?: string; inbound_edges?: string[] }>, sourceInstanceId: string): string[] {
	return entries.filter(other => inboundEdgesOf(other).includes(sourceInstanceId)).map(other => other.instance_id);
}

/**
 * Effective collaboration mode for a manifest or worker config. Records written before independent mode existed
 * carry no `collaboration_mode` and retain `"legacy"` messaging behavior.
 */
export function collaborationModeOf(record: { collaboration_mode?: ResolvedCollaborationMode }): ResolvedCollaborationMode {
	return record.collaboration_mode ?? "legacy";
}

/** Effective failure policy for a manifest or worker config; defaults to `"independent"`. */
export function failurePolicyOf(record: { failure_policy?: FailurePolicy }): FailurePolicy {
	return record.failure_policy ?? "independent";
}

function checkPolicy(raw: Record<string, unknown>): void {
	if (raw.dependency_policy !== undefined && !(DEPENDENCY_POLICIES as readonly unknown[]).includes(raw.dependency_policy)) throw new Error(`dependency_policy must be one of ${DEPENDENCY_POLICIES.join(", ")}`);
	if (raw.join_policy !== undefined && !(JOIN_POLICIES as readonly unknown[]).includes(raw.join_policy)) throw new Error(`join_policy must be one of ${JOIN_POLICIES.join(", ")}`);
	for (const field of ["task_timeout_ms", "dependency_wait_timeout_ms", "liveness_timeout_ms", "cancel_grace_ms"] as const) {
		const value = raw[field];
		if (value !== undefined && (!Number.isInteger(value) || (value as number) < (field === "cancel_grace_ms" ? 0 : 100))) {
			throw new Error(`${field} must be an integer >= ${field === "cancel_grace_ms" ? 0 : 100}`);
		}
	}
}

function checkRunPolicies(raw: Record<string, unknown>): void {
	const allowedModes: readonly unknown[] = [...COLLABORATION_MODES, "legacy"];
	if (raw.collaboration_mode !== undefined && !allowedModes.includes(raw.collaboration_mode)) {
		throw new Error(`collaboration_mode must be ${COLLABORATION_MODES.join(" or ")}`);
	}
	if (raw.failure_policy !== undefined && !(FAILURE_POLICIES as readonly unknown[]).includes(raw.failure_policy)) {
		throw new Error(`failure_policy must be ${FAILURE_POLICIES.join(" or ")}`);
	}
	if (raw.workspace_strategy !== undefined && raw.workspace_strategy !== WORKSPACE_STRATEGY) {
		throw new Error(`Unsupported workspace_strategy ${JSON.stringify(raw.workspace_strategy)}: this release supports "${WORKSPACE_STRATEGY}" only. The record was left untouched`);
	}
	if (raw.write_scope_mode !== undefined && !(WRITE_SCOPE_MODES as readonly unknown[]).includes(raw.write_scope_mode)) {
		throw new Error(`write_scope_mode must be ${WRITE_SCOPE_MODES.join(" or ")}`);
	}
}

export function validateCommandString(value: unknown, field = "command"): string {
	if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
		throw new Error(`${field} must be a non-empty string without NUL characters`);
	}
	return value;
}

export function validateCommandArgs(value: unknown, field = "args"): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`);
	return value.map((item, idx) => {
		if (typeof item !== "string" || item.includes("\0")) {
			throw new Error(`${field}[${idx}] must be a string without NUL characters`);
		}
		return item;
	});
}

export function formatCommandDisplay(command: string, args: readonly string[] = []): string {
	return args.length ? `Run command: ${command} ${args.join(" ")}` : `Run command: ${command}`;
}

export function resolveCommandWorkingDirectory(projectCwd: string, workingDirectory: unknown, field = "working_directory"): string {
	const canonicalRoot = realpathSync(projectCwd);
	if (workingDirectory === undefined) return canonicalRoot;
	const raw = nonEmpty(workingDirectory, field);
	if (raw.includes("\0")) throw new Error(`${field} cannot contain NUL characters`);
	const candidate = resolve(canonicalRoot, raw);
	let realCandidate: string;
	try {
		if (!statSync(candidate).isDirectory()) throw new Error(`${field} must refer to an existing directory`);
		realCandidate = realpathSync(candidate);
		if (!statSync(realCandidate).isDirectory()) throw new Error(`${field} must refer to an existing directory`);
	} catch (error) {
		throw new Error(`${field}: ${errorMessage(error)}`);
	}
	const inside = realCandidate === canonicalRoot || realCandidate.startsWith(canonicalRoot === "/" ? "/" : `${canonicalRoot}/`);
	if (!inside) {
		throw new Error(`${field} resolves outside project_cwd (${realCandidate})`);
	}
	return realCandidate;
}

export function parseCommandEvidence(
	raw: unknown,
	expected?: { command?: string; args?: string[]; working_directory?: string },
): CommandEvidence {
	if (!isRecord(raw)) throw new Error("malformed command_evidence");
	if (raw.version !== 1) throw new Error(`Unsupported command_evidence version ${JSON.stringify(raw.version)}`);
	const command = validateCommandString(raw.command, "command_evidence.command");
	if (!Array.isArray(raw.args)) throw new Error("command_evidence.args must be an array of strings");
	const args = validateCommandArgs(raw.args, "command_evidence.args");
	const working_directory = nonEmpty(raw.working_directory, "command_evidence.working_directory");
	const exit_code = raw.exit_code === null ? null
		: (typeof raw.exit_code === "number" && Number.isInteger(raw.exit_code) ? raw.exit_code : (() => { throw new Error("command_evidence.exit_code must be null or an integer"); })());
	const signal = raw.signal === null ? null : nonEmpty(raw.signal, "command_evidence.signal");
	const spawn_error = raw.spawn_error === undefined ? undefined : nonEmpty(raw.spawn_error, "command_evidence.spawn_error");
	const termination_error = raw.termination_error === undefined ? undefined : nonEmpty(raw.termination_error, "command_evidence.termination_error");
	if (exit_code === null && signal === null && spawn_error === undefined && termination_error === undefined) {
		throw new Error("command_evidence must record exit_code, signal, spawn_error, or termination_error");
	}
	const started_at = nonEmpty(raw.started_at, "command_evidence.started_at");
	const finished_at = nonEmpty(raw.finished_at, "command_evidence.finished_at");
	if (!Number.isFinite(Date.parse(started_at)) || !Number.isFinite(Date.parse(finished_at))) {
		throw new Error("command_evidence timestamps must be valid ISO dates");
	}
	if (typeof raw.duration_ms !== "number" || !Number.isFinite(raw.duration_ms) || raw.duration_ms < 0) {
		throw new Error("command_evidence.duration_ms must be a non-negative finite number");
	}
	for (const byteField of ["stdout_bytes", "stderr_bytes"] as const) {
		const val = raw[byteField];
		if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
			throw new Error(`command_evidence.${byteField} must be a non-negative integer`);
		}
	}
	if (raw.process_group_id !== undefined && (!Number.isInteger(raw.process_group_id) || (raw.process_group_id as number) <= 0)) {
		throw new Error("command_evidence.process_group_id must be a positive integer");
	}
	if (raw.process_group_killed !== undefined && typeof raw.process_group_killed !== "boolean") {
		throw new Error("command_evidence.process_group_killed must be a boolean");
	}
	for (const excerptField of ["stdout_excerpt", "stderr_excerpt"] as const) {
		if (raw[excerptField] !== undefined && typeof raw[excerptField] !== "string") {
			throw new Error(`command_evidence.${excerptField} must be a string`);
		}
	}
	if (expected) {
		if (expected.command !== undefined && command !== expected.command) {
			throw new Error(`command_evidence command mismatch (${JSON.stringify(command)} !== ${JSON.stringify(expected.command)})`);
		}
		if (expected.args !== undefined && JSON.stringify(args) !== JSON.stringify(expected.args)) {
			throw new Error("command_evidence args mismatch");
		}
		if (expected.working_directory !== undefined && working_directory !== expected.working_directory) {
			throw new Error(`command_evidence working_directory mismatch (${JSON.stringify(working_directory)} !== ${JSON.stringify(expected.working_directory)})`);
		}
	}
	return raw as unknown as CommandEvidence;
}

const FEATURE_VERSIONS = {
	model_ladder: [LADDER_VERSION],
	delegate: [DELEGATE_VERSION, LADDER_VERSION],
	factory_knowledge: [KNOWLEDGE_VERSION, DELEGATE_VERSION, LADDER_VERSION],
	learned_constraints: [CONSTRAINTS_VERSION, KNOWLEDGE_VERSION, DELEGATE_VERSION, LADDER_VERSION],
	lanes: [LANE_VERSION, CONSTRAINTS_VERSION, KNOWLEDGE_VERSION, DELEGATE_VERSION, LADDER_VERSION],
	command: [COMMAND_VERSION, LANE_VERSION, CONSTRAINTS_VERSION, KNOWLEDGE_VERSION, DELEGATE_VERSION, LADDER_VERSION],
	optional_review_plan: [TOKEN_LEDGER_VERSION, CONSTRAINTS_VERSION, KNOWLEDGE_VERSION, DELEGATE_VERSION, LADDER_VERSION],
} as const;
type VersionedFeature = keyof typeof FEATURE_VERSIONS;

function versionAllows(feature: VersionedFeature, version: number): boolean {
	return (FEATURE_VERSIONS[feature] as readonly number[]).includes(version);
}

const SINGLE_RECORD_VERSIONS = [
	TOKEN_LEDGER_VERSION,
	KNOWLEDGE_VERSION,
	CONSTRAINTS_VERSION,
	LANE_VERSION,
	COMMAND_VERSION,
	GRAPH_REVIEW_VERSION,
	REVIEW_VERSION,
	LADDER_VERSION,
] as const;

function readableRecordVersions(raw: Record<string, unknown>, options: { graphPair?: boolean; allowTokenLedger?: boolean } = {}): number[] {
	if (typeof raw.version === "number" && (SINGLE_RECORD_VERSIONS as readonly number[]).includes(raw.version)) {
		if (raw.version === TOKEN_LEDGER_VERSION && !options.allowTokenLedger) {
			return options.graphPair && raw.topology === "graph" ? [GRAPH_VERSION, JOIN_GRAPH_VERSION] : [...READABLE_VERSIONS];
		}
		return [raw.version];
	}
	return options.graphPair && raw.topology === "graph" ? [GRAPH_VERSION, JOIN_GRAPH_VERSION] : [...READABLE_VERSIONS];
}

export interface RecordVersionContext {
	version?: number;
	hasModelLadder?: boolean;
	hasDelegate?: boolean;
	hasKnowledge?: boolean;
	hasConstraints?: boolean;
	hasLanes?: boolean;
	hasCommand?: boolean;
}

export type FeatureRecordVersion =
	| typeof LADDER_VERSION
	| typeof DELEGATE_VERSION
	| typeof KNOWLEDGE_VERSION
	| typeof CONSTRAINTS_VERSION
	| typeof LANE_VERSION
	| typeof COMMAND_VERSION;

const RECORD_VERSION_LADDER: ReadonlyArray<{ version: FeatureRecordVersion; matches: (ctx: RecordVersionContext) => boolean }> = [
	{ version: LADDER_VERSION, matches: ctx => ctx.version === LADDER_VERSION || ctx.hasModelLadder === true },
	{ version: DELEGATE_VERSION, matches: ctx => ctx.version === DELEGATE_VERSION || ctx.hasDelegate === true },
	{ version: KNOWLEDGE_VERSION, matches: ctx => ctx.version === KNOWLEDGE_VERSION || ctx.hasKnowledge === true },
	{ version: CONSTRAINTS_VERSION, matches: ctx => ctx.version === CONSTRAINTS_VERSION || ctx.hasConstraints === true },
	{ version: LANE_VERSION, matches: ctx => ctx.version === LANE_VERSION || ctx.hasLanes === true },
	{ version: COMMAND_VERSION, matches: ctx => ctx.version === COMMAND_VERSION || ctx.hasCommand === true },
];

/** Resolve the highest-precedence feature record version, or `undefined` if none of the feature gates apply. */
export function resolveRecordVersion(ctx: RecordVersionContext): FeatureRecordVersion | undefined {
	return RECORD_VERSION_LADDER.find(entry => entry.matches(ctx))?.version;
}

function validateModelLadderEntries(raw: unknown, label: string): void {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > 5) {
		throw new Error(`${label} must be a non-empty array of at most 5 rungs`);
	}
	let total = 0;
	for (const rung of raw) {
		if (!isRecord(rung) || typeof rung.model !== "string" || !rung.model.trim() ||
			typeof rung.tries !== "number" || !Number.isSafeInteger(rung.tries) || rung.tries < 1 || rung.tries > 10 ||
			(rung.thinking !== undefined && (typeof rung.thinking !== "string" || !rung.thinking.trim()))) {
			throw new Error(`${label} contains an invalid rung entry`);
		}
		total += rung.tries;
	}
	if (total > 10) throw new Error(`${label} exceeds 10 total tries`);
}

function validateLadderBudget(raw: unknown, label: string): void {
	if (!isRecord(raw) ||
		typeof raw.max_total_attempts !== "number" || !Number.isSafeInteger(raw.max_total_attempts) || raw.max_total_attempts < 1 ||
		typeof raw.max_total_attempts_source !== "string" || !raw.max_total_attempts_source ||
		typeof raw.node_count !== "number" || !Number.isSafeInteger(raw.node_count) || raw.node_count < 1) {
		throw new Error(`${label} is invalid`);
	}
}

function validateLaunchEvidenceFields(
	raw: Record<string, unknown>,
	version: number,
	subject: "Bootstrap manifest" | "Worker configuration",
	lowerLabel: "manifest" | "worker configuration",
	fieldPrefix: "manifest" | "worker_config",
): void {
	if (raw.factory_knowledge !== undefined) {
		if (!versionAllows("factory_knowledge", version)) {
			throw new Error(`Factory knowledge requires ${lowerLabel} version ${KNOWLEDGE_VERSION} (got version ${version})`);
		}
		parseFactoryKnowledgeSnapshot(raw.factory_knowledge, `${fieldPrefix}.factory_knowledge`);
	} else if (version === KNOWLEDGE_VERSION) {
		throw new Error(`${subject} version ${KNOWLEDGE_VERSION} requires factory_knowledge metadata`);
	}
	if (raw.learned_constraints !== undefined) {
		if (!versionAllows("learned_constraints", version)) {
			throw new Error(`Learned constraints require ${lowerLabel} version ${CONSTRAINTS_VERSION} (got version ${version})`);
		}
		parseLearnedConstraintsSnapshot(raw.learned_constraints, `${fieldPrefix}.learned_constraints`);
	} else if (version === CONSTRAINTS_VERSION) {
		throw new Error(`${subject} version ${CONSTRAINTS_VERSION} requires learned_constraints metadata`);
	}
	if (raw.lanes !== undefined) {
		if (!versionAllows("lanes", version)) {
			throw new Error(`Risk lanes require ${lowerLabel} version ${LANE_VERSION} (got version ${version})`);
		}
		if ((version === CONSTRAINTS_VERSION || version === KNOWLEDGE_VERSION || version === LADDER_VERSION) && raw.review_plan === undefined) {
			throw new Error("Risk lanes require review_plan configuration");
		}
		parseLaneConfig(raw.lanes);
	} else if (version === LANE_VERSION) {
		throw new Error(`${subject} version ${LANE_VERSION} requires risk lanes configuration`);
	}
	if (raw.ladder_budget !== undefined) {
		if (!versionAllows("model_ladder", version)) {
			throw new Error(`Model ladder budget requires ${lowerLabel} version ${LADDER_VERSION} (got version ${version})`);
		}
		validateLadderBudget(raw.ladder_budget, `${fieldPrefix}.ladder_budget`);
	}
	if (raw.model_ladder !== undefined) {
		if (!versionAllows("model_ladder", version)) {
			throw new Error(`Model ladder requires ${lowerLabel} version ${LADDER_VERSION} (got version ${version})`);
		}
		validateModelLadderEntries(raw.model_ladder, `${fieldPrefix}.model_ladder`);
	}
}

function checkNodeKindFields(raw: Record<string, unknown>, version: number): DelegateConfig | undefined {
	const kind = raw.kind;
	if (kind === "delegate" && versionAllows("delegate", version)) {
		if (raw.host_ref !== undefined || raw.pane_id !== undefined || raw.terminal_id !== undefined || raw.tab_id !== undefined) throw new Error("Delegate cannot have a Host terminal");
		return normalizeDelegateConfig(raw.delegate, nonEmpty(raw.node_id, "node_id"), { intervention: false, decision: false, parent: false }, { source: "plan_file" });
	}
	if (kind !== undefined && kind !== "agent" && kind !== "command") {
		throw new Error(`Unsupported node kind ${JSON.stringify(kind)}`);
	}
	if (kind === "command") {
		if (!versionAllows("command", version)) throw new Error(`Command nodes require record version ${COMMAND_VERSION} (got version ${version})`);
		validateCommandString(raw.command, "command");
		validateCommandArgs(raw.args, "args");
		if (raw.working_directory !== undefined) nonEmpty(raw.working_directory, "working_directory");
		return;
	}
	for (const field of ["command", "args", "working_directory"] as const) {
		if (raw[field] !== undefined) {
			throw new Error(`Agent node record cannot carry command-only field ${field}`);
		}
	}
}

/** Version 1 stored the persona as `agent_name` and had no node or attempt; version 2+ stores all three explicitly. */
function normalizeIdentity(raw: Record<string, unknown>, version: number): { node_id: string; persona_name: string; attempt_id?: string } {
	if (version === 1) {
		const persona = nonEmpty(raw.agent_name, "agent_name");
		return { node_id: persona, persona_name: persona };
	}
	const node = nonEmpty(raw.node_id, "node_id");
	if (!NODE_ID_PATTERN.test(node) || node.includes("..")) throw new Error(`node_id is not a valid node ID: ${node}`);
	return { node_id: node, persona_name: nonEmpty(raw.persona_name, "persona_name"), attempt_id: assertSimpleIdentifier(raw.attempt_id, "attempt_id") };
}

function checkEdgeList(value: unknown, field: string): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) throw new Error(`${field} must be an array of non-empty strings`);
	for (const item of value) assertSimpleIdentifier(item, field);
}

function isJoinNode(entry: unknown): boolean {
	return isRecord(entry) && (entry.join_policy !== undefined || (Array.isArray(entry.inbound_edges) && entry.inbound_edges.length > 1));
}

function checkGraphVersion(version: number, hasJoin: boolean, record: string): void {
	if (version === GRAPH_VERSION && hasJoin) throw new Error(`Graph ${record} version 3 cannot contain a join`);
	if (version === JOIN_GRAPH_VERSION && !hasJoin) throw new Error(`Graph ${record} version 4 requires a join`);
}

function checkReviewVersion(raw: Record<string, unknown>, version: number, hasTopology = false): void {
	if (versionAllows("optional_review_plan", version)) {
		if (raw.review_plan !== undefined) parseReviewPlan(raw.review_plan);
		return;
	}
	if (version === LANE_VERSION) {
		parseReviewPlan(raw.review_plan);
		return;
	}
	if (version === COMMAND_VERSION) {
		if (raw.review_plan !== undefined) parseReviewPlan(raw.review_plan);
		return;
	}
	if (version === GRAPH_REVIEW_VERSION) {
		if (hasTopology && raw.topology !== "graph") throw new Error('Graph review record version 6 requires topology "graph"');
		parseReviewPlan(raw.review_plan);
	} else if (version === REVIEW_VERSION) {
		if (hasTopology && raw.topology === "graph") throw new Error("Graph decision record cannot use version 5; version 6 is required");
		parseReviewPlan(raw.review_plan);
	} else if (raw.review_plan !== undefined) {
		throw new Error("Review plan requires review record version");
	}
}

function parseCleanupPolicy(policy: unknown): CleanupPolicy {
	if (!isRecord(policy)) throw new Error("Invalid cleanup policy");
	checkVersion(policy.version, "cleanup policy", false, "", [1]);
	if ((policy.mode !== "manual" && policy.mode !== "on_success") || !Number.isInteger(policy.settle_ms) ||
		(policy.settle_ms as number) < 0 || (policy.settle_ms as number) > MAX_CLEANUP_SETTLE_MS) {
		throw new Error("Invalid cleanup policy");
	}
	return { version: 1, mode: policy.mode, settle_ms: policy.settle_ms as number };
}

export function parseFactoryManagedInfo(raw: unknown): FactoryManagedInfo {
	if (!isRecord(raw)) throw new Error("Invalid factory_managed metadata");
	if (raw.version !== 1) throw new Error(`Unsupported factory_managed version ${JSON.stringify(raw.version)}`);
	if (typeof raw.bound_version !== "string" || !/^v[1-9]\d*$/.test(raw.bound_version)) {
		throw new Error(`Unsupported factory bound_version ${JSON.stringify(raw.bound_version)}`);
	}
	const checkout_key = nonEmpty(raw.checkout_key, "factory_managed.checkout_key");
	if (!/^dev:\d+:ino:\d+$/.test(checkout_key)) {
		throw new Error("Invalid factory_managed.checkout_key");
	}
	const request_id = nonEmpty(raw.request_id, "factory_managed.request_id");
	if (/[\s/\\\x00-\x1f\x7f]/.test(request_id) || request_id.includes("..")) {
		throw new Error("Invalid factory_managed.request_id");
	}
	const assertContainedAbs = (value: unknown, field: string): string => {
		const path = nonEmpty(value, field);
		if (!isAbsolute(path) || hasParentSegment(path)) throw new Error(`${field} must be an absolute path without parent traversal`);
		return path;
	};
	return {
		version: 1,
		factory_id: assertSimpleIdentifier(raw.factory_id, "factory_managed.factory_id"),
		factory_name: nonEmpty(raw.factory_name, "factory_managed.factory_name"),
		input_id: assertSimpleIdentifier(raw.input_id, "factory_managed.input_id"),
		attempt_id: assertSimpleIdentifier(raw.attempt_id, "factory_managed.attempt_id"),
		request_id,
		bound_version: raw.bound_version,
		canonical_checkout: assertContainedAbs(raw.canonical_checkout, "factory_managed.canonical_checkout"),
		checkout_key,
		state_db_path: assertContainedAbs(raw.state_db_path, "factory_managed.state_db_path"),
		coord_db_path: assertContainedAbs(raw.coord_db_path, "factory_managed.coord_db_path"),
	};
}

export interface FactoryReleaseMarker {
	task_id: string;
	token: string;
	factory_managed: {
		factory_id: string;
		input_id: string;
		attempt_id: string;
		request_id: string;
		bound_version?: string;
		release_nonce: string;
	};
}

/** Validate release.json contents for a factory-managed run against expected identity, token/digest, and nonce digest. */
export function parseFactoryReleaseMarker(
	raw: unknown,
	expected: {
		task_id: string;
		token?: string;
		token_digest?: string | null;
		release_nonce_digest?: string | null;
		factory_managed: { factory_id: string; input_id: string; attempt_id: string; request_id: string; bound_version?: string };
	},
): FactoryReleaseMarker {
	if (!isRecord(raw)) throw new Error("Release marker must be a JSON object");
	const task_id = nonEmpty(raw.task_id, "release.task_id");
	if (task_id !== expected.task_id) {
		throw new Error(`Release marker task_id mismatch (${task_id} !== ${expected.task_id})`);
	}
	const token = nonEmpty(raw.token, "release.token");
	if (expected.token !== undefined && token !== expected.token) {
		throw new Error("Release marker token mismatch");
	}
	if (expected.token_digest) {
		const tokenDigest = createHash("sha256").update(token, "utf8").digest("hex");
		if (tokenDigest !== expected.token_digest) {
			throw new Error("Release marker token digest mismatch");
		}
	}
	if (!isRecord(raw.factory_managed)) {
		throw new Error("Release marker is missing factory_managed authorization details");
	}
	const fm = raw.factory_managed;
	const identity = {
		factory_id: nonEmpty(fm.factory_id, "release.factory_managed.factory_id"),
		input_id: nonEmpty(fm.input_id, "release.factory_managed.input_id"),
		attempt_id: nonEmpty(fm.attempt_id, "release.factory_managed.attempt_id"),
		request_id: nonEmpty(fm.request_id, "release.factory_managed.request_id"),
	};
	for (const key of ["factory_id", "input_id", "attempt_id", "request_id"] as const) {
		if (identity[key] !== expected.factory_managed[key]) {
			throw new Error(`Release marker factory identity mismatch (${key})`);
		}
	}
	let bound_version: string | undefined;
	// Only legacy v1 markers may omit bound_version; a marker for any later version must name the version it released.
	if (fm.bound_version === undefined && expected.factory_managed.bound_version !== undefined && expected.factory_managed.bound_version !== "v1") {
		throw new Error(`Release marker is missing release.factory_managed.bound_version (expected ${expected.factory_managed.bound_version})`);
	}
	if (fm.bound_version !== undefined) {
		bound_version = nonEmpty(fm.bound_version, "release.factory_managed.bound_version");
		if (!/^v[1-9]\d*$/.test(bound_version)) {
			throw new Error(`Invalid release.factory_managed.bound_version (${bound_version})`);
		}
		if (expected.factory_managed.bound_version !== undefined && bound_version !== expected.factory_managed.bound_version) {
			throw new Error(`Release marker factory identity mismatch (bound_version)`);
		}
	}
	const release_nonce = nonEmpty(fm.release_nonce, "release.factory_managed.release_nonce");
	if (expected.release_nonce_digest) {
		const nonceDigest = createHash("sha256").update(release_nonce, "utf8").digest("hex");
		if (nonceDigest !== expected.release_nonce_digest) {
			throw new Error("Release marker nonce digest mismatch");
		}
	}
	return { task_id, token, factory_managed: { ...identity, ...(bound_version !== undefined ? { bound_version } : {}), release_nonce } };
}

export interface CoordAnchor {
	version: 1;
	anchor_id: string;
	state: "pending" | "committed";
	created_at: string;
}

export function coordAnchorPath(coordPath: string): string {
	return `${coordPath}.anchor.json`;
}

export function coordMetaRecordDigest(id: number, anchorId: string, createdAt: string): string {
	return createHash("sha256").update(JSON.stringify([id, anchorId, createdAt]), "utf8").digest("hex");
}

export function parseCoordAnchor(raw: unknown): CoordAnchor {
	if (!isRecord(raw)) throw new Error("Coordination continuity anchor must be a JSON object");
	if (raw.version !== 1) throw new Error(`Unsupported coordination anchor version ${JSON.stringify(raw.version)}`);
	if (raw.state !== "pending" && raw.state !== "committed") {
		throw new Error(`Invalid coordination anchor state ${JSON.stringify(raw.state)}`);
	}
	return {
		version: 1,
		anchor_id: nonEmpty(raw.anchor_id, "anchor.anchor_id"),
		state: raw.state,
		created_at: nonEmpty(raw.created_at, "anchor.created_at"),
	};
}

/** Validate a persisted manifest and normalize it to the in-memory shape. Throws a clear error for anything unreadable. */
function parseManifestFields(raw: unknown, taskId: string): BootstrapManifest {
	assertTaskId(taskId);
	if (!isRecord(raw)) throw new Error(`Invalid bootstrap manifest for "${taskId}"`);
	if (raw.factory_managed !== undefined) parseFactoryManagedInfo(raw.factory_managed);
	if (raw.topology === "graph" && (raw.version === 1 || raw.version === 2)) throw new Error(`Unsupported topology ${JSON.stringify(raw.topology)} for "${taskId}"`);
	const readable = readableRecordVersions(raw, { graphPair: true });
	const version = checkVersion(raw.version, "bootstrap manifest", false, ` for "${taskId}"`, raw.version === DELEGATE_VERSION ? [DELEGATE_VERSION] : readable);
	checkReviewVersion(raw, version, true);
	validateLaunchEvidenceFields(raw, version, "Bootstrap manifest", "manifest", "manifest");
	if (raw.task_id !== taskId || !Array.isArray(raw.pane_manifest)) throw new Error(`Invalid bootstrap manifest for "${taskId}"`);
	if (raw.topology !== "chain" && raw.topology !== "team" && raw.topology !== "graph") throw new Error(`Unsupported topology ${JSON.stringify(raw.topology)} for "${taskId}"`);
	if (raw.host_backend !== undefined && !(HOST_BACKENDS as readonly unknown[]).includes(raw.host_backend)) {
		throw new Error(`Unsupported host_backend ${JSON.stringify(raw.host_backend)} for "${taskId}": expected ${HOST_BACKENDS.join(" or ")}`);
	}
	checkPolicy(raw);
	checkRunPolicies(raw);
	const cleanup_policy = raw.cleanup_policy === undefined ? undefined : parseCleanupPolicy(raw.cleanup_policy);
	const nodes = new Set<string>();
	const instances = new Set<string>();
	const pane_manifest = raw.pane_manifest.map((entry, index): AgentLaunch => {
		try {
			if (!isRecord(entry)) throw new Error("not an object");
			const { agent_name: _legacyPersona, node_id: _node, persona_name: _persona, attempt_id: _attempt, ...rest } = entry;
			const identity = normalizeIdentity(entry, version);
			checkPolicy(entry);
			checkNodeKindFields(entry, version);
			checkEdgeList(entry.inbound_edges, "inbound_edges");
			checkEdgeList(entry.ownership_wait_for, "ownership_wait_for");
			if (entry.predecessor !== undefined) assertSimpleIdentifier(entry.predecessor, "predecessor");
			if (entry.successor !== undefined) assertSimpleIdentifier(entry.successor, "successor");
			if (entry.expected_coms_name !== undefined) assertSimpleIdentifier(entry.expected_coms_name, "expected_coms_name");
			if (entry.host_ref !== undefined) {
				if (!isRecord(entry.host_ref)) throw new Error("host_ref must be an object");
				if (raw.host_backend === "hc") {
					nonEmpty(entry.host_ref.name, "host_ref.name");
					nonEmpty(entry.host_ref.address, "host_ref.address");
				}
			}
			if (entry.model_ladder !== undefined) {
				if (!versionAllows("model_ladder", version)) {
					throw new Error(`model_ladder requires manifest version ${LADDER_VERSION} (got version ${version})`);
				}
				validateModelLadderEntries(entry.model_ladder, "model_ladder");
			}
			const instance = assertSimpleIdentifier(entry.instance_id, "instance_id");
			if (nodes.has(identity.node_id.toLowerCase())) throw new Error(`duplicate node ID ${identity.node_id}`);
			if (instances.has(instance)) throw new Error(`duplicate instance ${instance}`);
			nodes.add(identity.node_id.toLowerCase()); instances.add(instance);
			return { ...rest, ...identity, instance_id: instance } as unknown as AgentLaunch;
		} catch (error) { throw new Error(`Invalid bootstrap manifest for "${taskId}": agent ${index + 1}: ${errorMessage(error)}`); }
	});
	checkDelegateEnvelope(raw, version, pane_manifest.map(entry => entry.kind ?? "agent"));
	const hasFallbackLadder = isRecord(raw.review_plan) && Array.isArray(raw.review_plan.loops)
		&& raw.review_plan.loops.some(l => isRecord(l) && isRecord(l.fallback) && Array.isArray(l.fallback.model_ladder) && l.fallback.model_ladder.length > 0);
	if (version === LADDER_VERSION && !pane_manifest.some(entry => entry.model_ladder !== undefined) && !hasFallbackLadder) {
		throw new Error(`Bootstrap manifest version ${LADDER_VERSION} requires at least one node with model_ladder`);
	}
	if (version === COMMAND_VERSION && !pane_manifest.some(entry => entry.kind === "command")) {
		throw new Error(`Bootstrap manifest version ${COMMAND_VERSION} requires at least one command node`);
	}
	if (raw.topology === "graph") checkGraphVersion(version, pane_manifest.some(isJoinNode), "manifest");
	return { ...raw, ...(cleanup_policy && { cleanup_policy }), version, pane_manifest } as unknown as BootstrapManifest;
}

function validateStartupManifestFields(
	manifest: BootstrapManifest,
	taskId: string,
	options: { localOnly?: boolean; expectedSessionDir?: string } = {},
): BootstrapManifest {
	const allowedStatuses = options.localOnly
		? (["launching", "applied", "error"] as const)
		: (["launching", "applied", "error", "cleaned"] as const);
	if (!(allowedStatuses as readonly unknown[]).includes(manifest.status)) {
		throw new Error(`Invalid manifest status ${JSON.stringify(manifest.status)}`);
	}
	nonEmpty(manifest.phase, "phase");
	nonEmpty(manifest.token, "token");
	nonEmpty(manifest.task, "task");
	nonEmpty(manifest.workspace_id, "workspace_id");
	nonEmpty(manifest.coms_project, "coms_project");
	if (typeof manifest.created_at !== "string" || !Number.isFinite(Date.parse(manifest.created_at))) {
		throw new Error("Invalid manifest created_at");
	}
	if (typeof manifest.updated_at !== "string" || !Number.isFinite(Date.parse(manifest.updated_at))) {
		throw new Error("Invalid manifest updated_at");
	}
	const projectCwd = nonEmpty(manifest.project_cwd, "project_cwd");
	if (!isAbsolute(projectCwd) || hasParentSegment(projectCwd)) {
		throw new Error("Invalid manifest project_cwd");
	}
	const sessionDir = nonEmpty(manifest.session_dir, "session_dir");
	if (!isAbsolute(sessionDir) || hasParentSegment(sessionDir) || sessionDir !== join(projectCwd, ".pi", "agent-sessions", taskId)) {
		throw new Error("Session directory does not match the recorded project root");
	}
	if (options.expectedSessionDir && sessionDir !== options.expectedSessionDir) {
		throw new Error("Local manifest does not match its session directory");
	}
	if (manifest.pane_manifest.length === 0) {
		throw new Error("Manifest roster cannot be empty");
	}
	for (const entry of manifest.pane_manifest) {
		if (entry.working_directory !== undefined && !isLexicallyContainedPath(projectCwd, entry.working_directory)) {
			throw new Error("Command working_directory escapes project_cwd");
		}
		for (const field of ["read_paths", "write_paths", "write_scope_paths"] as const) {
			const paths = entry[field];
			if (paths === undefined) continue;
			if (!Array.isArray(paths)) throw new Error(`${field} must be an array`);
			for (const p of paths) {
				const rel = nonEmpty(p, field);
				if (isAbsolute(rel) || rel.includes("\\") || hasParentSegment(rel)) {
					throw new Error(`${field} must stay relative within project_cwd`);
				}
			}
		}
	}
	return manifest;
}

function validateAutomaticCleanup(manifest: BootstrapManifest): BootstrapManifest {
	if (manifest.cleanup_trigger !== undefined || manifest.cleanup_at !== undefined) {
		if (manifest.cleanup_policy?.mode !== "on_success" || manifest.cleanup_trigger !== "auto" ||
			typeof manifest.cleanup_at !== "string" || !Number.isFinite(Date.parse(manifest.cleanup_at))) {
			throw new Error("Invalid automatic cleanup record");
		}
	}
	return manifest;
}

export function parseManifest(raw: unknown, taskId: string): BootstrapManifest {
	return validateAutomaticCleanup(parseManifestFields(raw, taskId));
}

/** Preserve the launch shape and make a started cleanup journal self-contained. */
function storedManifest(manifest: BootstrapManifest): unknown {
	const { cleanup_policy: _policy, ...launch } = manifest;
	const stored = manifest.cleanup_trigger ? manifest : launch;
	if (manifest.version !== 1) return stored;
	return { ...stored, pane_manifest: manifest.pane_manifest.map(({ node_id: _node, persona_name, attempt_id: _attempt, ...rest }) => ({ agent_name: persona_name, ...rest })) };
}

/** Validate a persisted worker configuration and normalize version 1 (persona-keyed) files. */
export function parseWorkerConfig(raw: unknown): WorkerConfig {
	if (!isRecord(raw)) throw new Error("Invalid bootstrap child configuration");
	if (raw.factory_managed !== undefined) parseFactoryManagedInfo(raw.factory_managed);
	if (raw.submitted_brief !== undefined && (typeof raw.submitted_brief !== "string" || !raw.submitted_brief.isWellFormed())) {
		throw new Error("Invalid bootstrap child submitted_brief");
	}
	if (raw.previous_run_report !== undefined) {
		parsePreviousRunReport(raw.previous_run_report, "worker configuration previous_run_report");
	}
	if (raw.topology === "graph" && (raw.version === undefined || raw.version === 1 || raw.version === 2)) throw new Error(`Unsupported worker topology ${JSON.stringify(raw.topology)}`);
	const readable = readableRecordVersions(raw, { graphPair: true });
	const version = checkVersion(raw.version, "bootstrap worker configuration", true, "", raw.version === DELEGATE_VERSION ? [DELEGATE_VERSION] : readable);
	checkReviewVersion(raw, version, true);
	validateLaunchEvidenceFields(raw, version, "Worker configuration", "worker configuration", "worker_config");
	const { agent_name: _legacyPersona, ...rest } = raw;
	const identity = normalizeIdentity(raw, version);
	checkPolicy(raw);
	checkRunPolicies(raw);
	const delegate = checkNodeKindFields(raw, version);
	if (raw.delegate_input_hash !== undefined && (raw.kind !== "delegate" || typeof raw.delegate_input_hash !== "string" || !/^[0-9a-f]{64}$/.test(raw.delegate_input_hash))) {
		throw new Error("Invalid delegate task input digest in worker configuration");
	}
	if (raw.topology !== "chain" && raw.topology !== "team" && raw.topology !== "graph") throw new Error(`Unsupported worker topology ${JSON.stringify(raw.topology)}`);
	if (raw.host_backend !== undefined && !(HOST_BACKENDS as readonly unknown[]).includes(raw.host_backend)) {
		throw new Error(`Unsupported host_backend ${JSON.stringify(raw.host_backend)}: expected ${HOST_BACKENDS.join(" or ")}`);
	}
	checkEdgeList(raw.inbound_edges, "inbound_edges");
	checkEdgeList(raw.outbound_edges, "outbound_edges");
	if (raw.handoff_protocol !== undefined && raw.handoff_protocol !== 1) throw new Error(`Unsupported handoff protocol ${JSON.stringify(raw.handoff_protocol)}: this release reads protocol 1. The configuration was left untouched`);
	if (raw.retain_hold_on_failure !== undefined && typeof raw.retain_hold_on_failure !== "boolean") {
		throw new Error("Invalid worker configuration retain_hold_on_failure");
	}
	if (raw.escalation_trigger !== undefined && raw.escalation_trigger !== "rejection" && raw.escalation_trigger !== "failure" && raw.escalation_trigger !== "unreachable") {
		throw new Error("Invalid worker configuration escalation_trigger");
	}
	if (raw.succession !== undefined) {
		const s = raw.succession;
		if (!isRecord(s) || s.version !== 1 || s.kind !== "node_failure" ||
			typeof s.root_instance_id !== "string" || !s.root_instance_id ||
			typeof s.sequence !== "number" || !Number.isSafeInteger(s.sequence) || s.sequence < 1 ||
			typeof s.predecessor_instance_id !== "string" || !s.predecessor_instance_id ||
			typeof s.predecessor_attempt_id !== "string" || !s.predecessor_attempt_id ||
			typeof s.handoff_id !== "string" || !s.handoff_id ||
			typeof s.input_digest !== "string" || !/^[0-9a-f]{64}$/.test(s.input_digest) ||
			typeof s.record_path !== "string" || !s.record_path) {
			throw new Error("Invalid worker configuration succession binding");
		}
	}
	const roster = raw.roster === undefined ? undefined : (Array.isArray(raw.roster) ? raw.roster : (() => { throw new Error("roster must be an array"); })()).map((member: unknown) => {
		if (!isRecord(member)) throw new Error("roster entries must be objects");
		if (raw.topology === "graph") checkEdgeList(member.inbound_edges, "roster inbound_edges");
		checkNodeKindFields(member, version);
		const { agent_name: _persona, ...fields } = member;
		const persona = version === 1 ? nonEmpty(member.agent_name, "roster agent_name") : nonEmpty(member.persona_name, "roster persona_name");
		return { ...fields, instance_id: nonEmpty(member.instance_id, "roster instance_id"), node_id: version === 1 ? persona : nonEmpty(member.node_id, "roster node_id"), persona_name: persona };
	});
	const kinds = [raw.kind ?? "agent", ...(roster?.map(member => (member as { kind?: RunnerKind }).kind ?? "agent") ?? [])] as RunnerKind[];
	checkDelegateEnvelope(raw, version, kinds);
	if (version === COMMAND_VERSION && raw.kind !== "command" && !(roster?.some(m => (m as { kind?: string }).kind === "command"))) {
		throw new Error(`Worker configuration version ${COMMAND_VERSION} requires a command node`);
	}
	if (raw.topology === "graph") {
		checkGraphVersion(version, isJoinNode(raw) || (roster?.some(isJoinNode) ?? false), "worker configuration");
	}
	return { ...rest, ...identity, version, ...(delegate ? { delegate } : {}), ...(roster ? { roster } : {}) } as unknown as WorkerConfig;
}

/** What a result file must say about itself. The run and the instance are always known; a reader that knows more (the node, persona, attempt) checks more. */
export interface CompletionExpectation {
	run_id: string; instance_id: string; node_id?: string; persona_name?: string; attempt_id?: string;
	kind?: NodeKind;
	command?: string;
	args?: string[];
	working_directory?: string;
	/** Another node of the run shares this persona, so a persona-only (version 1) record cannot prove which node it is for. */
	personaShared?: boolean;
	/** Expected record version when the caller knows the run's topology and review mode. */
	version?: number;
}

/** Expected result record version (11 for factory-knowledge runs, 10 when carrying token usage, 9 for learned-constraints runs, 8 for risk-lane decision runs, 7 for command-node runs, 6 for graph decisions, 5 for chain reviews). */
export function expectedResultVersion(record: { version?: number; factory_knowledge?: FactoryKnowledgeSnapshot; learned_constraints?: LearnedConstraintsSnapshot; lanes?: LaneConfig; kind?: NodeKind; topology?: Topology; review_plan?: Pick<ReviewPlan, "loops">; pane_manifest?: ReadonlyArray<{ kind?: NodeKind }>; roster?: ReadonlyArray<{ kind?: NodeKind }> }): number | undefined {
	return resolveRecordVersion({
		version: record.version,
		hasDelegate: record.kind === "delegate",
		hasKnowledge: record.factory_knowledge !== undefined,
		hasConstraints: record.learned_constraints !== undefined,
		hasLanes: record.lanes !== undefined && record.review_plan !== undefined,
		hasCommand: record.kind === "command" || record.pane_manifest?.some(e => e.kind === "command") || record.roster?.some(m => m.kind === "command"),
	}) ?? (record.review_plan ? (record.topology === "graph" ? GRAPH_REVIEW_VERSION : REVIEW_VERSION) : undefined);
}

/** Validate a persisted `CompletionIdentity` block against `expected`; throws a contextual mismatch error. */
export function assertIdentityMatches(identity: unknown, expected: CompletionExpectation, label: string): CompletionIdentity {
	if (!isRecord(identity)) throw new Error(`${label} identity mismatch (no identity recorded)`);
	const recorded = identity as unknown as CompletionIdentity;
	for (const field of ["run_id", "node_id", "persona_name", "instance_id", "attempt_id"] as const) {
		if (expected[field] !== undefined && recorded[field] !== expected[field]) {
			throw new Error(`${label} identity mismatch (${field} ${JSON.stringify(recorded[field])}, expected ${JSON.stringify(expected[field])})`);
		}
	}
	return recorded;
}

function commandEvidenceSupportsSuccess(
	rawReviewPlan: unknown,
	recordedInstanceId: string,
	result: BootstrapResult,
	evidence: CommandEvidence,
): boolean {
	if (evidence.signal !== null || evidence.spawn_error !== undefined || evidence.termination_error !== undefined) {
		return false;
	}
	const loop = reviewLoopFor(rawReviewPlan as ReviewPlan | undefined, recordedInstanceId);
	if (!loop || loop.reviewer !== recordedInstanceId) {
		return evidence.exit_code === 0;
	}
	const verdict = result.outputs?.[loop.field];
	if (evidence.exit_code === 0) {
		return verdict === loop.approve;
	}
	if (evidence.exit_code === null || !Number.isInteger(evidence.exit_code) || evidence.exit_code < 1 || evidence.exit_code > 255) {
		return false;
	}
	if (loop.reject_exit_codes && !loop.reject_exit_codes.includes(evidence.exit_code)) {
		return false;
	}
	return verdict === loop.reject;
}

/** Validate a persisted result against the node whose file it is. Throws a message suitable for the per-agent error. */
export function parseCompletion(raw: unknown, expected: CompletionExpectation): WorkerCompletion {
	if (!isRecord(raw) || !isRecord(raw.result)) throw new Error("malformed result record");
	if (raw.review_plan !== undefined && (raw.version === 1 || raw.version === 2)) {
		throw new Error("Review plan requires review record version");
	}
	const expectedCmdVersion = expected.version ?? (expected.kind === "delegate" ? DELEGATE_VERSION : expected.kind === "command" ? COMMAND_VERSION : undefined);
	const readable = expectedCmdVersion !== undefined
		? (expected.kind === "command" ? [expectedCmdVersion] : [expectedCmdVersion, TOKEN_LEDGER_VERSION])
		: readableRecordVersions(raw, { allowTokenLedger: true });
	const allowedVersions = expectedCmdVersion === DELEGATE_VERSION ? [DELEGATE_VERSION]
		: expectedCmdVersion === LADDER_VERSION ? [LADDER_VERSION]
		: expectedCmdVersion === undefined && raw.version === DELEGATE_VERSION ? [DELEGATE_VERSION]
		: expectedCmdVersion === undefined && raw.version === LADDER_VERSION ? [LADDER_VERSION]
		: readable;
	const version = checkVersion(raw.version, "result record", true, "", allowedVersions);
	checkDelegateEnvelope(raw, version);
	if (version === DELEGATE_VERSION || (version === LADDER_VERSION && raw.runner_extensions !== undefined)) {
		const kind = raw.runner_kind;
		if ((kind !== "agent" && kind !== "command" && kind !== "delegate") || !(raw.runner_kinds as RunnerKind[]).includes(kind) || (expected.kind && expected.kind !== kind)) {
			throw new Error("Completion runner kind mismatch");
		}
		if (kind === "delegate") checkDelegateEvidence(raw.delegate_evidence);
		else if (raw.delegate_evidence !== undefined) throw new Error("Unexpected delegate_evidence on non-delegate result");
		expected = { ...expected, kind };
	}
	checkReviewVersion(raw, version, false);
	if (version === TOKEN_LEDGER_VERSION && (expected.version === REVIEW_VERSION || expected.version === GRAPH_REVIEW_VERSION || expected.version === LANE_VERSION)) {
		parseReviewPlan(raw.review_plan);
	}
	const result = raw.result as unknown as BootstrapResult;
	if (typeof result.summary !== "string" || !["success", "partial", "failure"].includes(result.status)) throw new Error("malformed result record");
	if (version === 1) {
		if (expected.persona_name !== undefined && result.agent_name !== expected.persona_name) throw new Error(`result identity mismatch (recorded for ${result.agent_name})`);
		if (expected.personaShared) throw new Error(`version 1 result is ambiguous: persona ${expected.persona_name} is shared by several nodes of this run`);
		return raw as unknown as WorkerCompletion;
	}
	const recorded = assertIdentityMatches(raw.identity, expected, "result");
	// The result inside the record must agree with the identity that wraps it.
	if (result.agent_name !== recorded.persona_name || (result.node_id !== undefined && result.node_id !== recorded.node_id)) throw new Error(`result identity mismatch (result recorded for ${result.node_id ?? "?"}/${result.agent_name})`);
	if (expected.kind === "command") {
		if (result.command_evidence === undefined) throw new Error("missing command_evidence for command node result");
		const evidence = parseCommandEvidence(result.command_evidence, expected);
		if (result.status === "success" && !commandEvidenceSupportsSuccess(raw.review_plan, recorded.instance_id, result, evidence)) {
			throw new Error("command_evidence contradicts claimed success status");
		}
	} else if (expected.kind === "agent") {
		if (result.command_evidence !== undefined) throw new Error("unexpected command_evidence on agent node result");
	} else if (result.command_evidence !== undefined) {
		const evidence = parseCommandEvidence(result.command_evidence);
		if (result.status === "success" && !commandEvidenceSupportsSuccess(raw.review_plan, recorded.instance_id, result, evidence)) {
			throw new Error("command_evidence contradicts claimed success status");
		}
	}
	if (version === TOKEN_LEDGER_VERSION || ((version === DELEGATE_VERSION || version === LADDER_VERSION) && raw.usage !== undefined)) {
		if (expected.kind === "command" || result.command_evidence !== undefined || raw.delegate_evidence !== undefined) {
			throw new Error("Command node result cannot use token-ledger completion version 10");
		}
		if (raw.usage !== undefined) {
			parseCompletionUsage(raw.usage);
		}
	} else if (raw.usage !== undefined) {
		throw new Error(`Completion usage requires result record version ${TOKEN_LEDGER_VERSION} (got version ${version})`);
	}
	if (raw.handoff_suppression !== undefined && (raw.handoff_suppression !== "write_scope" || result.status !== "failure")) {
		throw new Error("malformed result record (handoff_suppression)");
	}
	if (raw.edge_deliveries !== undefined) {
		if (!isRecord(raw.edge_deliveries)) throw new Error("malformed result record (edge_deliveries)");
		for (const entry of Object.values(raw.edge_deliveries)) {
			if (!isRecord(entry) || !["pending", "sent", "failed"].includes(entry.state as string)) {
				throw new Error("malformed result record (edge_deliveries)");
			}
			if (entry.transport !== undefined && !["coms", "pane_fallback", "failed", "skipped"].includes(entry.transport as string)) {
				throw new Error("malformed result record (edge_deliveries)");
			}
		}
	}
	return raw as unknown as WorkerCompletion;
}

/**
 * The result record for a finished node, stamped with the identity of the config that produced it (and v10 token usage when recorded).
 * Note: an agent completion written without `usage` stays on its pre-v10 version and therefore reads back as
 * `unavailable/pre_ledger_version` (still unavailable, never zero); `usage_not_recorded` only applies to a v10 record without `usage`.
 */
export function completionRecord(config: WorkerConfig, result: BootstrapResult, delivery: WorkerCompletion["delivery"], completedAt: string, usage?: CompletionUsage, delegateEvidence?: DelegateEvidence): WorkerCompletion {
	if (config.version === LADDER_VERSION) {
		const hasDelegateEnvelope = config.runner_extensions !== undefined || config.runner_kinds !== undefined;
		if (config.kind === "delegate") checkDelegateEvidence(delegateEvidence);
		return {
			version: LADDER_VERSION,
			...(hasDelegateEnvelope ? { runner_kind: config.kind ?? "agent", runner_kinds: config.runner_kinds, runner_extensions: config.runner_extensions } : {}),
			...(delegateEvidence ? { delegate_evidence: delegateEvidence } : {}),
			...(usage ? { usage: parseCompletionUsage(usage) } : {}),
			...(config.review_plan ? { review_plan: config.review_plan } : {}),
			identity: { run_id: config.task_id, node_id: config.node_id, persona_name: config.persona_name, attempt_id: config.attempt_id!, instance_id: config.instance_id },
			result: { ...result, agent_name: config.persona_name, node_id: config.node_id }, delivery, completed_at: completedAt,
		};
	}
	if (config.version === DELEGATE_VERSION) {
		if (config.kind === "delegate") checkDelegateEvidence(delegateEvidence);
		return {
			version: DELEGATE_VERSION, runner_kind: config.kind ?? "agent", runner_kinds: config.runner_kinds, runner_extensions: config.runner_extensions,
			...(delegateEvidence ? { delegate_evidence: delegateEvidence } : {}),
			...(usage ? { usage: parseCompletionUsage(usage) } : {}),
			...(config.review_plan ? { review_plan: config.review_plan } : {}),
			identity: { run_id: config.task_id, node_id: config.node_id, persona_name: config.persona_name, attempt_id: config.attempt_id!, instance_id: config.instance_id },
			result: { ...result, agent_name: config.persona_name, node_id: config.node_id }, delivery, completed_at: completedAt,
		};
	}
	if (config.version === 1) return { result: { ...result, agent_name: config.persona_name }, delivery, completed_at: completedAt };
	if (usage !== undefined) {
		if (config.kind === "command" || result.command_evidence !== undefined) {
			throw new Error("Command nodes cannot record completion usage");
		}
		const validatedUsage = parseCompletionUsage(usage);
		return {
			version: TOKEN_LEDGER_VERSION,
			...(config.review_plan ? { review_plan: config.review_plan } : {}),
			identity: { run_id: config.task_id, node_id: config.node_id, persona_name: config.persona_name, attempt_id: config.attempt_id!, instance_id: config.instance_id },
			result: { ...result, agent_name: config.persona_name, node_id: config.node_id },
			usage: validatedUsage,
			delivery,
			completed_at: completedAt,
		};
	}
	return {
		version: resolveRecordVersion({
			version: config.version,
			hasKnowledge: config.factory_knowledge !== undefined,
			hasConstraints: config.learned_constraints !== undefined,
			hasLanes: config.lanes !== undefined && config.review_plan !== undefined,
			hasCommand: config.kind === "command" || config.roster?.some(m => m.kind === "command"),
		}) ?? (config.review_plan ? (config.topology === "graph" ? GRAPH_REVIEW_VERSION : REVIEW_VERSION) : CURRENT_VERSION),
		...(config.review_plan ? { review_plan: config.review_plan } : {}),
		identity: { run_id: config.task_id, node_id: config.node_id, persona_name: config.persona_name, attempt_id: config.attempt_id!, instance_id: config.instance_id },
		result: { ...result, agent_name: config.persona_name, node_id: config.node_id }, delivery, completed_at: completedAt,
	};
}

/** Expectation for one launch record, for `parseCompletion`. */
export function expectationFor(manifest: BootstrapManifest, entry: AgentLaunch): CompletionExpectation {
	const version = expectedResultVersion(manifest);
	return {
		run_id: manifest.task_id, node_id: entry.node_id, persona_name: entry.persona_name, attempt_id: entry.attempt_id, instance_id: entry.instance_id,
		kind: entry.kind ?? "agent",
		...(entry.kind === "command" ? { command: entry.command, args: entry.args, working_directory: entry.working_directory } : {}),
		personaShared: entry.kind !== "command" && manifest.pane_manifest.some(other => other !== entry && other.kind !== "command" && other.persona_name.toLowerCase() === entry.persona_name.toLowerCase()),
		...(version !== undefined ? { version } : {}),
	};
}

/** "node" when the node is named after its persona, otherwise "node, persona X": the identifiers selectors and reports use. */
export function nodeIdentity(node: { node_id: string; persona_name: string; kind?: NodeKind }): string {
	if (node.kind === "command") return `${node.node_id} (command)`;
	return node.node_id.toLowerCase() === node.persona_name.toLowerCase() ? node.node_id : `${node.node_id}, persona ${node.persona_name}`;
}

/** Label for messages: the node, with its persona when that is a different name. */
export function nodeLabel(node: { node_id: string; persona_name: string; kind?: NodeKind }): string {
	if (node.kind === "command") return `${node.node_id} (command)`;
	return node.node_id.toLowerCase() === node.persona_name.toLowerCase() ? node.node_id : `${node.node_id} (persona ${node.persona_name})`;
}

/**
 * What the system recorded for a node that has no worker result: it did not execute (`blocked`, `skipped`, `cancelled`) or its outcome is
 * unresolved (`needs_attention`). `causes` references the nodes (and evidence) responsible, the direct cause first and the original ones after.
 * A node with a disposition never also has a result: the two are the node's execution record, either reported by its worker or by the system.
 */
export interface DispositionIdentity { run_id: string; node_id: string; persona_name: string; attempt_id?: string; instance_id: string }

export interface Disposition {
	version: 1;
	identity: DispositionIdentity;
	state: DispositionState;
	reason: string;
	causes: CauseRef[];
	recorded_at: string;
	command_evidence?: CommandEvidence;
	delegate_evidence?: DelegateEvidence;
}
const READABLE_DISPOSITION_VERSIONS = [1];

export function dispositionRecord(config: { task_id: string; node_id: string; persona_name: string; attempt_id?: string; instance_id: string }, state: DispositionState, reason: string, causes: CauseRef[], recordedAt: string, commandEvidence?: CommandEvidence, delegateEvidence?: DelegateEvidence): Disposition {
	return {
		version: 1,
		identity: {
			run_id: config.task_id, node_id: config.node_id, persona_name: config.persona_name,
			...(config.attempt_id !== undefined ? { attempt_id: config.attempt_id } : {}),
			instance_id: config.instance_id,
		},
		state, reason, causes, recorded_at: recordedAt,
		...(commandEvidence !== undefined ? { command_evidence: commandEvidence } : {}),
		...(delegateEvidence !== undefined ? { delegate_evidence: delegateEvidence } : {}),
	};
}

/** Validate a persisted disposition against the node whose file it is. Throws a message suitable for the per-agent error. */
export function parseDisposition(raw: unknown, expected: CompletionExpectation): Disposition {
	if (!isRecord(raw)) throw new Error("malformed disposition record");
	checkVersion(raw.version, "disposition record", false, "", READABLE_DISPOSITION_VERSIONS);
	assertIdentityMatches(raw.identity, expected, "disposition");
	if (!(DISPOSITION_STATES as readonly unknown[]).includes(raw.state) || typeof raw.reason !== "string" || !Array.isArray(raw.causes) || typeof raw.recorded_at !== "string") throw new Error("malformed disposition record");
	if (raw.command_evidence !== undefined) {
		if (expected.kind === "agent") throw new Error("unexpected command_evidence on agent disposition");
		parseCommandEvidence(raw.command_evidence, expected);
	}
	if (raw.delegate_evidence !== undefined) {
		if (expected.kind !== "delegate") throw new Error("unexpected delegate_evidence on non-delegate disposition");
		checkDelegateEvidence(raw.delegate_evidence);
	}
	return raw as unknown as Disposition;
}

export function readyPath(dir: string, instance: string): string { return join(dir, `${instance}.ready.json`); }

/** Validate a persisted `WorkerReady` record at the read boundary. */
export function parseWorkerReady(raw: unknown): WorkerReady {
	if (!isRecord(raw)) throw new Error("malformed readiness record");
	const version = checkVersion(raw.version, "worker readiness record", true, "", [1, 2]);
	if (version === 2) nonEmpty(raw.direction_incarnation, "direction_incarnation");
	const task_id = nonEmpty(raw.task_id, "task_id");
	const token = nonEmpty(raw.token, "token");
	const instance_id = nonEmpty(raw.instance_id, "instance_id");
	const session_id = nonEmpty(raw.session_id, "session_id");
	if (!Number.isInteger(raw.pid) || (raw.pid as number) <= 0) {
		throw new Error("pid must be a positive integer");
	}
	if (raw.name !== undefined) nonEmpty(raw.name, "name");
	if (raw.endpoint !== undefined) nonEmpty(raw.endpoint, "endpoint");
	if (raw.model !== undefined && typeof raw.model !== "string") throw new Error("model must be a string");
	if (raw.start_time !== undefined && typeof raw.start_time !== "string") throw new Error("start_time must be a string");
	if (raw.host_ref !== undefined && !isRecord(raw.host_ref)) throw new Error("host_ref must be an object");
	if (raw.pane_id !== undefined) nonEmpty(raw.pane_id, "pane_id");
	if (raw.steering !== undefined && (typeof raw.steering !== "number" || !Number.isInteger(raw.steering) || raw.steering < 1)) {
		throw new Error("steering must be a positive integer");
	}
	for (const field of ["kept_skills", "unmatched_skills"] as const) {
		const names = raw[field];
		if (names === undefined) continue;
		if (!Array.isArray(names)) throw new Error(`${field} must be an array of skill names`);
		for (const name of names) nonEmpty(name, field);
	}
	return { ...raw, task_id, token, instance_id, session_id, pid: raw.pid as number } as WorkerReady;
}
export function factoryRunPath(dir: string): string { return join(dir, "factory-run.json"); }
export function dispositionPath(dir: string, instance: string): string { return join(dir, `${instance}.disposition.json`); }
export function resultPath(dir: string, instance: string): string { return join(dir, `${instance}.result.json`); }

export class SessionStore {
	readonly indexRoot: string;
	constructor(indexRoot: string) { this.indexRoot = indexRoot; }

	private indexPath(taskId: string): string {
		assertTaskId(taskId);
		return join(this.indexRoot, `${taskId}.json`);
	}

	factoryRunIndexPath(taskId: string): string {
		assertTaskId(taskId);
		return join(this.indexRoot, "factory-runs", `${taskId}.json`);
	}

	launchHandlesRecoveryPath(taskId: string): string {
		assertTaskId(taskId);
		return join(this.indexRoot, "launch-handles", `${taskId}.json`);
	}

	saveLaunchHandlesRecovery(manifest: BootstrapManifest, durable = false): void {
		const path = this.launchHandlesRecoveryPath(manifest.task_id);
		const handles = manifest.pane_manifest
			.filter(entry =>
				entry.tab_id !== undefined
				|| entry.pane_id !== undefined
				|| entry.terminal_id !== undefined
				|| entry.host_ref !== undefined
				|| (entry.status !== "planned" && entry.status !== "creating"),
			)
			.map(entry => ({
				instance_id: entry.instance_id,
				status: entry.status,
				...(entry.tab_id !== undefined ? { tab_id: entry.tab_id } : {}),
				...(entry.pane_id !== undefined ? { pane_id: entry.pane_id } : {}),
				...(entry.terminal_id !== undefined ? { terminal_id: entry.terminal_id } : {}),
				...(entry.host_ref !== undefined ? { host_ref: entry.host_ref } : {}),
			}));
		if (handles.length === 0) return;
		if (durable) createDurableDirectoryPath(dirname(path));
		else mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		atomicJson(path, {
			version: 1,
			task_id: manifest.task_id,
			token: manifest.token,
			handles,
		}, durable);
	}

	applyLaunchHandlesRecovery(manifest: BootstrapManifest): void {
		const path = this.launchHandlesRecoveryPath(manifest.task_id);
		if (!pathEntryExists(path)) return;
		const rec = readStartupJson<{
			version?: unknown;
			task_id?: unknown;
			token?: unknown;
			handles?: Array<{
				instance_id?: unknown;
				status?: unknown;
				tab_id?: unknown;
				pane_id?: unknown;
				terminal_id?: unknown;
				host_ref?: unknown;
			}>;
		}>(path, `launch handle recovery (${manifest.task_id})`);
		if (rec?.version !== 1 || rec.task_id !== manifest.task_id || rec.token !== manifest.token || !Array.isArray(rec.handles)) {
			throw new Error(`Invalid launch handle recovery record for "${manifest.task_id}"`);
		}
		const byInstance = new Map(manifest.pane_manifest.map(entry => [entry.instance_id, entry]));
		for (const saved of rec.handles) {
			if (typeof saved?.instance_id !== "string") continue;
			const entry = byInstance.get(saved.instance_id);
			if (!entry) continue;
			if (entry.tab_id === undefined && typeof saved.tab_id === "string") entry.tab_id = saved.tab_id;
			if (entry.pane_id === undefined && typeof saved.pane_id === "string") entry.pane_id = saved.pane_id;
			if (entry.terminal_id === undefined && typeof saved.terminal_id === "string") entry.terminal_id = saved.terminal_id;
			if (entry.host_ref === undefined && isRecord(saved.host_ref)) entry.host_ref = saved.host_ref as HostNodeRef;
			if (
				(entry.status === "planned" || entry.status === "creating")
				&& (saved.status === "tab_created" || saved.status === "launch_submitted" || saved.status === "closed")
			) {
				entry.status = saved.status;
			}
		}
	}

	launchHandlesErrorPath(taskId: string): string {
		assertTaskId(taskId);
		return join(this.indexRoot, "launch-handles-errors", `${taskId}.json`);
	}

	saveLaunchHandlesError(manifest: BootstrapManifest, errors: string[], durable = false): void {
		const path = this.launchHandlesErrorPath(manifest.task_id);
		if (durable) createDurableDirectoryPath(dirname(path));
		else mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		atomicJson(path, {
			version: 1,
			task_id: manifest.task_id,
			token: manifest.token,
			errors,
		}, durable);
	}

	readLaunchHandlesError(manifest: BootstrapManifest): string[] {
		const MAX_RECOVERY_ERRORS = 16;
		const sanitizeRecoveryText = (text: string): string => {
			const cleaned = text
				.replace(/[\r\n\t\u2028\u2029]+/g, " ")
				.replace(/[\x00-\x1f\x7f-\x9f]|\p{Cf}/gu, "")
				.trim();
			const cps = Array.from(cleaned);
			return cps.length <= 500 ? cleaned : `${cps.slice(0, 499).join("")}…`;
		};
		const candidates = [this.launchHandlesErrorPath(manifest.task_id)];
		if (!manifest.session_dir_removed && manifest.status !== "cleaned") {
			candidates.push(join(manifest.session_dir, "launch-recovery-error.json"));
		}
		const collected: string[] = [];
		const pushBounded = (raw: string) => {
			if (collected.length >= MAX_RECOVERY_ERRORS) return;
			const safe = sanitizeRecoveryText(raw);
			if (safe && !collected.includes(safe)) collected.push(safe);
		};
		for (const candidate of candidates) {
			if (collected.length >= MAX_RECOVERY_ERRORS) break;
			if (!pathEntryExists(candidate)) continue;
			try {
				const rec = readStartupJson<{
					version?: unknown;
					task_id?: unknown;
					token?: unknown;
					errors?: unknown;
				}>(candidate, `launch handle recovery error (${manifest.task_id})`);
				if (rec?.version !== 1 || rec.task_id !== manifest.task_id || rec.token !== manifest.token || !Array.isArray(rec.errors)) {
					pushBounded(`Invalid launch handle recovery error record for "${manifest.task_id}"`);
					continue;
				}
				for (const item of rec.errors) {
					if (collected.length >= MAX_RECOVERY_ERRORS) break;
					if (typeof item === "string") pushBounded(item);
				}
			} catch (error) {
				pushBounded(`Unreadable launch handle recovery error record: ${errorMessage(error)}`);
			}
		}
		return collected;
	}

	removeLaunchHandlesRecovery(taskId: string, sessionDir?: string): void {
		rmSync(this.launchHandlesRecoveryPath(taskId), { force: true });
		rmSync(this.launchHandlesErrorPath(taskId), { force: true });
		if (sessionDir) {
			const sessionError = join(sessionDir, "launch-recovery-error.json");
			try {
				assertNoSymlinkPath(sessionError);
				rmSync(sessionError, { force: true });
			} catch { /* ignore absent or unsafe path */ }
		}
	}

	private indexCleanupPolicyPath(taskId: string): string {
		return join(this.indexRoot, "cleanup-policies", `${taskId}.json`);
	}

	save(manifest: BootstrapManifest, durable = false): void {
		const index = this.indexPath(manifest.task_id);
		if (durable) createDurableDirectoryPath(this.indexRoot);
		else mkdirSync(this.indexRoot, { recursive: true, mode: 0o700 });
		if (manifest.cleanup_policy && !manifest.cleanup_trigger) {
			const policy = { ...manifest.cleanup_policy, run_id: manifest.task_id };
			const indexed = this.indexCleanupPolicyPath(manifest.task_id);
			if (!existsSync(indexed)) {
				if (durable) createDurableDirectoryPath(dirname(indexed));
				else mkdirSync(dirname(indexed), { recursive: true, mode: 0o700 });
				atomicJson(indexed, policy, durable);
			}
			if (!manifest.session_dir_removed) {
				this.assertDirectory(manifest);
				const local = cleanupPolicyPath(manifest.session_dir);
				if (!existsSync(local)) atomicJson(local, policy, durable);
			}
		}
		manifest.updated_at = new Date().toISOString();
		// The independent index is also a recovery journal if the project becomes inaccessible.
		const stored = storedManifest(manifest);
		atomicJson(index, stored, durable);
		if (!manifest.session_dir_removed) {
			if (manifest.cleanup_trigger === "auto") this.assertDirectory(manifest);
			atomicJson(join(manifest.session_dir, "manifest.json"), stored, durable);
		}
	}

	load(taskId: string, cwd?: string, allowMissingSession = false): BootstrapManifest {
		const index = this.indexPath(taskId);
		const path = existsSync(index) ? index : cwd ? join(cwd, ".pi", "agent-sessions", taskId, "manifest.json") : index;
		if (!existsSync(path)) throw new Error(`No bootstrap session found for task_id "${taskId}". Use the task_id, not the workspace_id.`);
		const manifest = this.readManifest(taskId, path, allowMissingSession, readJson);
		this.applyLaunchHandlesRecovery(manifest);
		return manifest;
	}

	/** Read the launch roster even if a separate cleanup policy prevents status projection. */
	loadExecutionRoster(taskId: string, cwd?: string): BootstrapManifest {
		const index = this.indexPath(taskId);
		const path = pathEntryExists(index) || !cwd ? index : join(cwd, ".pi", "agent-sessions", taskId, "manifest.json");
		return this.readManifest(taskId, path, true, file => readRegularJsonNoSymlink(file, "launch roster"), undefined, false);
	}

	private readManifest(taskId: string, path: string, allowMissingSession: boolean, read: <T>(path: string) => T, expectedSessionDir?: string, includeCleanupPolicy = true): BootstrapManifest {
		// Fail closed on an unsupported or malformed record; it is never rewritten, so its ownership evidence stays intact.
		const manifest = parseManifestFields(read<unknown>(path), taskId);
		if (!isAbsolute(manifest.project_cwd) || manifest.session_dir !== join(manifest.project_cwd, ".pi", "agent-sessions", taskId)) {
			throw new Error("Session directory does not match the recorded project root");
		}
		if (expectedSessionDir && manifest.session_dir !== expectedSessionDir) throw new Error("Local manifest does not match its session directory");
		if (!manifest.session_dir_removed) {
			try { this.assertDirectory(manifest); }
			catch (error: any) {
				// Cleanup must remain possible from the independent index after project files disappear.
				if (!allowMissingSession || error?.code !== "ENOENT") throw error;
				manifest.session_dir_removed = true;
			}
		}
		if (!includeCleanupPolicy) return manifest;
		if (!manifest.cleanup_policy) {
			const local = cleanupPolicyPath(manifest.session_dir);
			const policyPath = !manifest.session_dir_removed && pathEntryExists(local) ? local : this.indexCleanupPolicyPath(taskId);
			if (pathEntryExists(policyPath)) {
				const raw = read<Record<string, unknown>>(policyPath);
				const policy = parseCleanupPolicy(raw);
				if (raw.run_id !== taskId) throw new Error("Cleanup policy belongs to a different run");
				manifest.cleanup_policy = policy;
			}
		}
		return validateAutomaticCleanup(manifest);
	}

	private readStartupRecord(
		taskId: string,
		path: string,
		label: string,
		options: { localOnly?: boolean; expectedSessionDir?: string } = {},
	): BootstrapManifest {
		const manifest = validateStartupManifestFields(
			parseManifestFields(readStartupJson<unknown>(path, label), taskId),
			taskId,
			options,
		);
		if (options.localOnly) {
			if (manifest.session_dir_removed) throw new Error("Local manifest marked session_dir_removed");
			this.assertDirectory(manifest);
		}
		if (!manifest.cleanup_policy && (manifest.cleanup_trigger !== undefined || manifest.cleanup_at !== undefined)) {
			const local = cleanupPolicyPath(manifest.session_dir);
			const policyPath = !manifest.session_dir_removed && pathEntryExists(local) ? local : this.indexCleanupPolicyPath(taskId);
			if (pathEntryExists(policyPath)) {
				const raw = readStartupJson<Record<string, unknown>>(policyPath, `cleanup policy (${taskId})`);
				const policy = parseCleanupPolicy(raw);
				if (raw.run_id !== taskId) throw new Error("Cleanup policy belongs to a different run");
				manifest.cleanup_policy = policy;
			}
		}
		return validateAutomaticCleanup(manifest);
	}

	removeUnlaunchedIndex(taskId: string): void {
		rmSync(this.indexPath(taskId), { force: true });
		rmSync(this.indexCleanupPolicyPath(taskId), { force: true });
		this.removeLaunchHandlesRecovery(taskId);
	}

	/** Most recently updated runs from the independent index (unreadable records are skipped). */
	list(limit = 10): BootstrapManifest[] {
		let files: string[];
		try {
			assertNoSymlinkPath(this.indexRoot);
			const rootStat = lstatSync(this.indexRoot);
			if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
			files = readdirSync(this.indexRoot).filter(file => file.endsWith(".json") && !file.startsWith("request-"));
		} catch { return []; }
		const runs: BootstrapManifest[] = [];
		for (const file of files) {
			try {
				const taskId = file.slice(0, -".json".length);
				assertTaskId(taskId);
				const manifest = this.readStartupRecord(taskId, join(this.indexRoot, file), `index manifest (${taskId})`);
				runs.push(manifest);
			} catch { /* skip unreadable, malformed, or unsupported records individually */ }
		}
		return runs.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit);
	}

	/** Local fallbacks for startup discovery only; an existing index entry always takes precedence. */
	listLocalOnly(cwd: string): BootstrapManifest[] {
		let root: string;
		let taskIds: string[];
		try {
			root = join(realpathSync(cwd), ".pi", "agent-sessions");
			assertNoSymlinkPath(root);
			const rootStat = lstatSync(root);
			if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || realpathSync(root) !== resolve(root)) return [];
			taskIds = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
		} catch { return []; }
		const runs: BootstrapManifest[] = [];
		for (const taskId of taskIds) {
			try {
				assertTaskId(taskId);
				const indexFile = this.indexPath(taskId);
				assertNoSymlinkPath(indexFile);
				if (pathEntryExists(indexFile)) continue;
				const dir = join(root, taskId);
				const dirStat = lstatSync(dir);
				if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || realpathSync(dir) !== resolve(dir)) continue;
				runs.push(this.readStartupRecord(taskId, join(dir, "manifest.json"), `local manifest (${taskId})`, {
					localOnly: true,
					expectedSessionDir: dir,
				}));
			} catch { /* Skip unreadable or invalid local records individually. */ }
		}
		return runs;
	}

	assertDirectory(manifest: BootstrapManifest): void {
		const dir = manifest.session_dir;
		if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== resolve(dir)) {
			throw new Error("Refusing a symlinked or non-directory bootstrap session path");
		}
		if (realpathSync(dirname(dir)) !== dirname(dir)) throw new Error("Refusing a symlinked sessions root");
	}
}

/**
 * Publish a complete file at `path` only if nothing exists there yet. link(2) is atomic and exclusive,
 * so readers never see a partial record and a crash never leaves an empty one. Returns false on EEXIST.
 */
export function publishExclusive(path: string, text: string, durable = false): boolean {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		if (!durable) {
			writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
		} else {
			const fd = openSync(temporary, "wx", 0o600);
			try {
				writeFileSync(fd, text, "utf8");
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		}
		try {
			linkSync(temporary, path);
			if (durable) syncDirectory(dirname(path));
			return true;
		}
		catch (error: any) { if (error?.code === "EEXIST") return false; throw error; }
	} finally { rmSync(temporary, { force: true }); }
}

interface LockOwner { pid: number; start_time?: string; instance: string; acquired_at: number; /** Unique per acquisition; absent in records written by older versions. */ id?: string }
/** Identifies this module instance: a /reload in the same process gets a new one. */
const LOCK_INSTANCE = randomUUID();
export const LOCK_WAIT_MS = 15 * 60_000;

function readLockOwner(path: string): LockOwner | undefined {
	try { return readJson<LockOwner>(path); } catch { return undefined; }
}

/** Whether another live holder owns the lock file. Our own instance never holds it outside withRunLock. */
export function lockHeld(key: string): boolean {
	const owner = readLockOwner(`${key}.lock`);
	if (!owner || !Number.isInteger(owner.pid)) return existsSync(`${key}.lock`) && Date.now() - safeMtime(`${key}.lock`) < 5000; // a torn record is being written
	try { return processAlive(owner); } catch { return true; }
}

function safeMtime(path: string): number {
	try { return lstatSync(path).mtimeMs; } catch { return 0; }
}

/** Identity of one specific lock record, so recovery of that record (and no other) can be claimed exclusively. */
export function lockRecordIdentity(path: string, owner: LockOwner | undefined): string | undefined {
	if (owner && Number.isInteger(owner.pid)) return createHash("sha1").update(`${owner.id ?? ""}:${owner.pid}:${owner.start_time ?? ""}:${owner.instance}:${owner.acquired_at}`).digest("hex").slice(0, 20);
	try { const info = lstatSync(path); return `torn-${info.ino}-${Math.trunc(info.mtimeMs)}`; } catch { return undefined; }
}

/**
 * Remove one specific stale lock record without ever disturbing a live holder.
 *
 * Deleting "whatever is at the lock path" is unsafe: a contender that judged record S stale may be
 * overtaken by another that removes S and publishes its own live lock, and the slower contender would
 * then remove that live lock. Instead, recovery of S needs an exclusive claim (published with link(2))
 * named after S. Only the claim holder may remove S, and S is a unique record that is never written
 * again, so after claiming, finding anything else at the path proves S is already gone and nothing is
 * removed. A claim whose holder died is superseded by the next generation. Returns false when a live
 * recovery of this record is in progress elsewhere (the caller waits and re-evaluates).
 */
function breakStaleLock(path: string, identity: string): boolean {
	for (let generation = 0; ; generation++) {
		const claim = `${path}.break-${identity}-${generation}`;
		const record: LockOwner = { pid: process.pid, start_time: processStartTime(process.pid), instance: LOCK_INSTANCE, acquired_at: Date.now() };
		if (publishExclusive(claim, JSON.stringify(record))) {
			try {
				if (lockRecordIdentity(path, readLockOwner(path)) === identity) rmSync(path, { force: true });
			} finally {
				// Every lower generation belonged to a dead breaker; nothing can need them once S is gone.
				for (let lower = 0; lower <= generation; lower++) rmSync(`${path}.break-${identity}-${lower}`, { force: true });
			}
			return true;
		}
		const holder = readLockOwner(claim);
		const alive = holder && Number.isInteger(holder.pid) ? ((): boolean => { try { return processAlive(holder); } catch { return true; } })() : Date.now() - safeMtime(claim) < 5000;
		if (alive) return false;
	}
}

function tryAcquireFileLock(path: string): { acquired: true } | { acquired: false; retry: boolean; pid?: number } {
	const record: LockOwner = { pid: process.pid, start_time: processStartTime(process.pid), instance: LOCK_INSTANCE, acquired_at: Date.now(), id: randomUUID() };
	if (publishExclusive(path, JSON.stringify(record))) return { acquired: true };
	const owner = readLockOwner(path);
	// A lock from this module without an active holder is a leftover. A different module instance
	// in the same process (after /reload) may still own a live lock.
	let stale = false;
	if (owner && Number.isInteger(owner.pid)) {
		try {
			const recycled = owner.start_time !== undefined && owner.start_time !== processStartTime(process.pid);
			stale = owner.pid === process.pid ? owner.instance === LOCK_INSTANCE || (recycled && processStartTime(process.pid) !== undefined) : !processAlive(owner);
		} catch { stale = false; }
	} else stale = Date.now() - safeMtime(path) > 5000;
	const identity = stale ? lockRecordIdentity(path, owner) : undefined;
	return { acquired: false, retry: stale && (identity === undefined || breakStaleLock(path, identity)), pid: owner?.pid };
}

function lockTimeout(path: string, pid: number | undefined): Error {
	return new Error(`Bootstrap run is locked by another process (pid ${pid ?? "unknown"}). Retry later, or remove ${path} if that process is gone.`);
}

export function isBootstrapLockTimeout(error: unknown): boolean {
	return error instanceof Error && /^Bootstrap run is locked by another process\b/.test(error.message);
}

async function acquireFileLock(path: string, waitMs: number, signal?: AbortSignal): Promise<void> {
	checkAbort(signal);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const deadline = Date.now() + waitMs;
	for (;;) {
		checkAbort(signal);
		const result = tryAcquireFileLock(path);
		if (result.acquired) return;
		if (result.retry) continue;
		if (Date.now() >= deadline) throw lockTimeout(path, result.pid);
		await delay(50, signal);
	}
}

function releaseFileLock(path: string): void {
	const owner = readLockOwner(path);
	if (owner?.instance === LOCK_INSTANCE && owner.pid === process.pid) rmSync(path, { force: true });
}

const syncLockWait = new Int32Array(new SharedArrayBuffer(4));

/** Serialize short synchronous record publications. The lock holder performs no asynchronous work. */
export function withSyncRunLock<T>(key: string, action: () => T, waitMs = 5000): T {
	const path = `${key}.lock`;
	const deadline = performance.now() + waitMs;
	for (;;) {
		const result = tryAcquireFileLock(path);
		if (result.acquired) {
			try { return action(); }
			finally { releaseFileLock(path); }
		}
		if (performance.now() >= deadline) throw lockTimeout(path, result.pid);
		if (!result.retry) Atomics.wait(syncLockWait, 0, 0, 10);
	}
}

const locks = new Map<string, Promise<void>>();

function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
	checkAbort(signal);
	if (!signal) return previous;
	return new Promise<void>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			reject(new Error("Bootstrap cancelled"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		previous.then(
			() => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			error => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Serialize launch/report/cleanup on a run without blocking unrelated runs: an in-process queue
 * plus a lock file (`<key>.lock`) that coordinates separate dispatcher processes.
 */
export async function withRunLock<T>(key: string, action: () => Promise<T>, waitMs = LOCK_WAIT_MS, signal?: AbortSignal): Promise<T> {
	checkAbort(signal);
	const previous = locks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>(resolve => { release = resolve; });
	locks.set(key, current);
	let acquiredTurn = false;
	try {
		await waitForTurn(previous, signal);
		acquiredTurn = true;
		await acquireFileLock(`${key}.lock`, waitMs, signal);
		try { return await action(); }
		finally { releaseFileLock(`${key}.lock`); }
	} finally {
		if (acquiredTurn) {
			release();
			if (locks.get(key) === current) locks.delete(key);
		} else {
			// Keep downstream in-process waiters behind the active holder until its turn finishes.
			void previous.then(() => {
				release();
				if (locks.get(key) === current) locks.delete(key);
			});
		}
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function checkAbort(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Bootstrap cancelled");
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
	checkAbort(signal);
	return new Promise((resolve, reject) => {
		const finish = () => { signal?.removeEventListener("abort", abort); resolve(); };
		const timer = setTimeout(finish, ms);
		const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(new Error("Bootstrap cancelled")); };
		signal?.addEventListener("abort", abort, { once: true });
	});
}
