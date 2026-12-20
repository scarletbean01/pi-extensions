/** Pure contract and static capability declarations for the generic Node runner host. */
import type { DelegateConfig } from "./delegate-config.ts";
import type { DelegateInputs } from "./delegate-inputs.ts";
import type { DelegateEvidence } from "./delegate-evidence.ts";
import type { WriteScopeMode } from "./write-scope.ts";
import type { HostExecutor } from "./host.ts";
import type { createHost } from "./host.ts";
import type { tryPaneWake } from "./pane-wake.ts";
import type { ReviewLoop } from "./review-loop.ts";
import type { BootstrapResult, CommandEvidence, NodeKind, WorkerConfig } from "./session-store.ts";
import type { SnapshotOptions } from "./snapshot.ts";
import type { SteeringNoteRecord } from "./steering.ts";

export type RunnerLaunchMode = "host_terminal" | "headless_process";
export type RunnerLocalCheckoutAccess = "exclusive_or_shared" | "none";
export type RunnerLoopRevisionMode = "parked_process" | "resumable_session" | "clean_slate";
export type RunnerExternalEffects = "bounded_local" | "unbounded" | "none";
export type RunnerCompletionChannel = "stdout_stream" | "exit_code" | "host_ipc";

/** Static capabilities declared by each Node runner adapter so lifecycle code never branches on kind names. */
export interface NodeRunnerCapabilities {
	readonly launch_mode: RunnerLaunchMode;
	readonly local_checkout_access: RunnerLocalCheckoutAccess;
	readonly loop_revision_mode: RunnerLoopRevisionMode;
	readonly steering_notes: boolean;
	readonly direction_requests: boolean;
	readonly token_telemetry: boolean;
	readonly decision_verdicts: boolean;
	/** Whether the runner accepts Pi's structured findings review protocol. */
	readonly structured_review?: boolean;
	/** Whether the runner participates in Pi persona-based loop fallback. */
	readonly persona_fallback?: boolean;
	/** Whether its endpoint accepts dispatcher recovery without a dispatcher Coms session. */
	readonly direct_coms_handoff?: boolean;
	/** Whether dispatcher recovery can wake this runner through a Host terminal. */
	readonly pane_wake?: boolean;
	readonly external_effects: RunnerExternalEffects;
	readonly completion_channel: RunnerCompletionChannel;
}

export interface NodeRunnerDriverOptions {
	skipComsServer?: boolean;
	sessionId?: string;
	sendComs?: (targetSession: string, prompt: string) => Promise<{ delivered: boolean; error?: string; msgId?: string }>;
	tryPaneWake?: typeof tryPaneWake;
	createHost?: typeof createHost;
	hostExec?: HostExecutor;
	env?: NodeJS.ProcessEnv;
	onShutdown?: () => void;
	pollMs?: number;
	killProcessGroup?: (pgid: number, graceMs: number, leaderStartTime?: string) => Promise<boolean>;
	processGroupAlive?: (pgid: number, leaderStartTime?: string) => boolean;
	writeProcessGroup?: (path: string, text: string, durable: boolean) => boolean;
	beforeOutcomeClaim?: () => void;
	/** Lets tests drive cancellation and predecessor polls independently of wall-clock timing. */
	scheduleIdlePoll?: (kind: "cancel" | "predecessor", tick: () => void, intervalMs: number) => ReturnType<typeof setInterval>;
	/** Test-only barrier awaited inside the pre-release loop before checking `release.json`. */
	holdRelease?: Promise<void>;
	/** Test-only snapshot options for write-scope observation. */
	snapshotOptions?: SnapshotOptions;
}

export interface DelegateResumeContext {
	session_id: string;
	system_prompt?: string;
}

export interface NodeRunnerInvocationContext {
	key: string;
	inputKey: string;
	taskInputPath: string;
	upstreamIndexPath: string;
	delegateInputs?: DelegateInputs;
	delegateResume?: DelegateResumeContext;
	steeringNotes?: readonly SteeringNoteRecord[];
	predecessorsMap: Record<string, string>;
	baseEnv: NodeJS.ProcessEnv;
	delegatePolicy?: {
		permission_posture: DelegateConfig["permission_posture"];
		write_scope: { mode: WriteScopeMode; paths: readonly string[] };
	};
}

export interface NodeRunnerInvocation {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	stdin: "ignore" | "pipe";
	captureLimitBytes: number;
	systemPrompt?: string;
}

export interface NodeRunnerProcessOutcome {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	spawnError?: string;
	terminationError?: string;
	spawnedPid?: number;
	pgKilled: boolean;
	stdoutBytes: number;
	stderrBytes: number;
	stdoutText: string;
	stderrText: string;
	timeout?: { cause: "deadline" | "inactivity"; reason: string };
	cancelledReason?: string;
	cancelErrorReason?: string;
	survivingGroup: boolean;
}

export interface NodeRunnerClassification {
	result: BootstrapResult;
	commandEvidence?: CommandEvidence;
	delegateEvidence?: DelegateEvidence;
}

export interface NodeRunnerEventStream {
	inactivityMs: number;
	onLine(line: string): boolean;
	finish(outcome: NodeRunnerProcessOutcome, transcript: Pick<DelegateEvidence, "transcript_path" | "transcript_sha256">): NodeRunnerClassification;
}

/** Pure adapter loaded by the generic Node runner host. Adapters never spawn, signal, or reap processes. */
export interface NodeRunnerAdapter {
	readonly kind: NodeKind;
	readonly label: string;
	readonly capabilities: NodeRunnerCapabilities;
	validateConfig(config: WorkerConfig): void;
	buildInvocation(config: WorkerConfig, context: NodeRunnerInvocationContext): NodeRunnerInvocation;
	openEventStream?(config: WorkerConfig, invocation?: NodeRunnerInvocation): NodeRunnerEventStream;
	buildEvidence?(config: WorkerConfig, invocation: NodeRunnerInvocation, outcome: NodeRunnerProcessOutcome): CommandEvidence | undefined;
	classifyOutcome(
		config: WorkerConfig,
		invocation: NodeRunnerInvocation,
		outcome: NodeRunnerProcessOutcome,
		decisionLoop?: ReviewLoop,
		evidence?: CommandEvidence,
	): NodeRunnerClassification;
}

export type NodeRunnerAdapterRegistry = Readonly<Record<string, NodeRunnerAdapter>>;
