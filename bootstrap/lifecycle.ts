/**
 * Launch and run-lifecycle compatibility facade behind `BootstrapService`.
 *
 * Delegates planning (`planning.ts`), launch (`launch.ts`), passive observation (`observation.ts`),
 * and repair/cancellation/recovery/cleanup (`repair-cleanup.ts`) while preserving all public
 * interfaces, exports, lock ordering, and standalone compatibility behavior.
 */
import type { RecordCache } from "./record-cache.ts";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type CancelRecord } from "./cancellation.ts";
import { checkoutObservationNoPidHoldRunIds as readCheckoutObservationNoPidHoldRunIds } from "./checkout-observation.ts";
import { type LearnedConstraintsSummary } from "./constraints.ts";
import { type FactoryKnowledgeSummary } from "./knowledge.ts";
import { type PreviousRunReport } from "./restart-report.ts";
import { type NodeAttemptCount } from "./contracts.ts";
import { type BoundDirectionDefinition, type DirectionReceiver, type DirectionRequestView, type DirectionRoutingView, type requestDecisionEvidence, type StoredRequest } from "./factory-requests.ts";
import { type SettlementObservations } from "./factory-settlement.ts";
import {
	createHost, executableOnPath, findExecutableOnPath, hostBackendOf, launchCommand,
	requireSupportedHost, resolveExplicitOrContextHost, selectHostBackend,
	type HcCoreProbe, type Host, type HostBackendName, type HostExecutor, type HostPreflightResult,
} from "./host.ts";
import {
	buildAgentPiArgs, executePreparedLaunch, HOST_LAUNCH_CONCURRENCY, launchFromPreparedDefinition,
	shellQuote, type LaunchDeps, type RegistryEntry,
} from "./launch.ts";
import {
	assertNotFactoryRequestId, directionExhaustions as observeDirectionExhaustions,
	directionObservation as observeDirectionObservation, directionRouting as observeDirectionRouting,
	discoverSteerableRuns as discoverPassiveSteerableRuns, hasRun as hasSessionRun,
	isActiveNonTerminalRun as isPassiveActiveNonTerminalRun, isFactoryManagedRun as checkFactoryManagedRun,
	isSteerableRun as isPassiveSteerableRun, listSteerableNodes as listPassiveSteerableNodes,
	listSteerableRuns as listPassiveSteerableRuns, listSteeringNotes as listPassiveSteeringNotes,
	observeList, observeStatus, observeStatusForVisibility, readOnlyReport as buildReadOnlyReport, type StatusOptions,
	selectAgents, settlementObservations as observeSettlementObservations,
	validateFactoryNonReleaseEvidence as checkFactoryNonReleaseEvidence,
	validateFactoryPreReleaseAbortAndExit as checkFactoryPreReleaseAbortAndExit,
	verifiedFactoryBinding as checkVerifiedFactoryBinding,
	type AgentState, type ObservationDeps, type ReadOnlyReport, type RunStatus,
} from "./observation.ts";
import {
	normalizeAgents, planPreview, prepareDirectLaunch, prepareFactoryDefinition,
	prepareFromRetainedDefinition, requestForm, resolveStagedPlanForLaunch, stagePlan,
	STAGED_PLAN_MAX_BYTES, STAGED_PLAN_MAX_CLOCK_SKEW_MS, STAGED_PLAN_TTL_MS, STAGED_PLAN_VERSION,
	type GenerateRequest, type PlannedNode, type PlanningDeps, type PlanPreview,
	type PreparedPlan, type RequestedAgent, type ResolvedNodeIsolation, type RetainedFactoryDefinition,
	type StagedPlanRecord,
} from "./planning.ts";
import { type RecoveryDeps, type RecoveryReport, type RecoveryRequest } from "./recovery.ts";
import {
	addSteeringNote as addRunSteeringNote, advanceFactoryRun as advanceManagedRun, autoReport as persistAutoReport,
	broadcastSteeringNote as broadcastRunSteeringNote, cancel as cancelDirectRun, type AutoReportResult,
	cancelFactoryRun as cancelManagedRun, cancelSteeringNote as cancelRunSteeringNote,
	recoverFactoryNodeHold as recoverManagedNodeHold, releaseFactoryCheckoutHolds as releaseManagedCheckoutHolds,
	closeFactoryRunTerminals as closeManagedRunTerminals,
	cancelSteeringNotesBulk as cancelRunSteeringNotesBulk,
	cleanup as cleanupRun, closeOwnedEntries, persistPreReleaseCancel,
	reconcileRun, recover as recoverRun, report as persistReport,
	retryFactoryDelivery as retryManagedDelivery, statusForVisibilityWithStandaloneRepair,
	statusWithCleanup as readStatusWithCleanup, statusWithStandaloneRepair,
	waitForStatus as waitForRunStatus,
	type BroadcastSteeringNoteResult, type BroadcastSteeringTarget,
	type BulkCancelSteeringResult, type BulkCancelSteeringTarget,
	type CancelOptions, type CancelResult, type RepairCleanupDeps,
} from "./repair-cleanup.ts";
import {
	checkAbort, readJson, SessionStore,
	type AgentLaunch, type BootstrapManifest, type BootstrapResult, type FactoryManagedInfo,
	type ReportEntry,
} from "./session-store.ts";
import {
	MissingSteeringSessionError,
	type ProjectedSteeringNote, type SteerableNodeMode, type SteeringDisplayNote, type SteeringProjection,
} from "./steering.ts";
import { type SnapshotFileCacheEntry } from "./verification.ts";

export { MissingSteeringSessionError, type SteeringDisplayNote, type SteeringProjection };
export {
	buildAgentPiArgs,
	executableOnPath,
	HOST_LAUNCH_CONCURRENCY,
	launchCommand,
	normalizeAgents,
	requestForm,
	selectAgents,
	shellQuote,
	STAGED_PLAN_MAX_BYTES,
	STAGED_PLAN_MAX_CLOCK_SKEW_MS,
	STAGED_PLAN_TTL_MS,
	STAGED_PLAN_VERSION,
	type AgentState,
	type CancelOptions,
	type CancelResult,
	type GenerateRequest,
	type PlannedNode,
	type PlanPreview,
	type ReadOnlyReport,
	type RequestedAgent,
	type ResolvedNodeIsolation,
	type RunStatus,
	type StagedPlanRecord,
};

export interface ExecResult { stdout: string; stderr: string; code: number; killed?: boolean; truncated?: boolean }
export type Executor = (command: string, args: string[], options: { signal?: AbortSignal; timeout?: number; cwd?: string; maxBuffer?: number }) => Promise<ExecResult>;
interface ServiceOptions {
	exec: Executor;
	extensionDir: string;
	stateDir?: string;
	home?: string;
	env?: NodeJS.ProcessEnv;
	/** Runtime executable path override for testing non-node hosts (defaults to `process.execPath`). */
	execPath?: string;
	/** Readiness-barrier poll interval. */
	pollMs?: number;
	/** bootstrap_status wait poll interval. */
	statusPollMs?: number;
	/** Injected clock (ms since epoch) for deterministic deadline and grace-period checks. */
	now?: () => number;
	/** Optional worker signal seam for tests; defaults to best-effort Coms socket notification after durable persistence. */
	signalWorker?: (manifest: BootstrapManifest, entry: AgentLaunch, record: CancelRecord) => Promise<void>;
	/** Optional command process-group seam for tests (internal only; never reachable from agents or config). */
	killProcessGroup?: (pgid: number, graceMs: number, leaderStartTime?: string) => Promise<boolean>;
	/** Optional hc core probe override for testing Host backend selection. */
	probeHc?: HcCoreProbe;
	/** Optional Host factory seam for testing parallel launches and partial failures. */
	createHost?: typeof createHost;
}
export const MAX_WAIT_MS = 1_800_000;

export class BootstrapService {
	readonly store: SessionStore;
	private readonly env: NodeJS.ProcessEnv;
	private readonly home: string;
	private readonly execPath: string;
	private readonly options: ServiceOptions;
	private readonly snapshotFileHashCache = new Map<string, SnapshotFileCacheEntry>();
	private readonly recordCache: RecordCache = new Map();
	private passiveObservationDepth = 0;

	constructor(options: ServiceOptions) {
		this.options = options;
		this.env = options.env ?? process.env;
		this.home = options.home ?? homedir();
		this.execPath = options.execPath ?? process.execPath;
		this.store = new SessionStore(options.stateDir ?? this.env.PI_BOOTSTRAP_STATE_DIR ?? join(this.home, ".pi", "agent", "bootstrap-sessions"));
	}

	private now(): number {
		return this.options.now ? this.options.now() : Date.now();
	}

	getEnvironment(): { env: NodeJS.ProcessEnv; home: string } {
		return { env: this.env, home: this.home };
	}

	defaultCoordinationPath(): string {
		const dir = this.env.PI_FACTORY_COORDINATION_DIR ?? join(this.home, ".pi", "agent");
		return join(dir, "factory-coordination.sqlite");
	}

	// Safe only because every wrapped callback is synchronous (no `await` inside the window); a future async passive method must not reuse this counter.
	private withPassiveObservation<T>(fn: () => T): T {
		this.passiveObservationDepth++;
		try { return fn(); }
		finally { this.passiveObservationDepth--; }
	}

	/** Raw, read-only evidence for factory non-release policy; status observations are not proof. */
	validateFactoryNonReleaseEvidence(taskId: string, expectedMeta: FactoryManagedInfo): void {
		checkFactoryNonReleaseEvidence(taskId, expectedMeta);
	}

	/**
	 * Verify same-session pre-release non-release evidence: `validateFactoryNonReleaseEvidence` passes,
	 * both manifests record a pre-release error/cancel, a valid matching `abort.json` is present,
	 * and every launched node that acknowledged readiness has exited without leaving any command pgid
	 * or result record (nodes that never wrote `ready.json` are not tracked by PID; release is impossible
	 * because the durable SQLite fence is closed).
	 */
	validateFactoryPreReleaseAbortAndExit(taskId: string, expectedMeta: FactoryManagedInfo): { ok: true } | { ok: false; reason: string } {
		return checkFactoryPreReleaseAbortAndExit(taskId, expectedMeta);
	}

	isFactoryManagedRun(taskId: string, cwd?: string, loadedManifest?: BootstrapManifest): boolean {
		return checkFactoryManagedRun(this.observationDeps(), taskId, cwd, loadedManifest);
	}

	private hostForBackend(backend: HostBackendName): Host {
		const exec: HostExecutor = (command, args, options) => {
			const timeout = options?.timeoutMs ?? options?.timeout;
			return this.options.exec(command, args, {
				...(options ?? {}),
				...(timeout !== undefined ? { timeout } : {}),
			});
		};
		return (this.options.createHost ?? createHost)(backend, { exec, env: this.env });
	}

	private hostForManifest(manifest: { host_backend?: HostBackendName }): Host {
		return this.hostForBackend(hostBackendOf(manifest));
	}

	private checkHostAvailable(requireContext: boolean): void {
		const selected = resolveExplicitOrContextHost(this.env);
		if (selected) {
			const backend = requireSupportedHost(selected);
			this.hostForBackend(backend).checkAvailable({ requireContext });
			return;
		}
		if (!requireContext) {
			if (!findExecutableOnPath("hc", this.env) && !findExecutableOnPath("herdr", this.env)) {
				if (this.env.HERDR_ENV === "1") {
					throw new Error(
						"Bootstrap must run inside a Herdr-managed pane (HERDR_ENV=1 requires a non-empty HERDR_PANE_ID), " +
						"and neither hc (herdr-core) nor herdr was found on PATH.",
					);
				}
				throw new Error(
					"No Host executable was found on PATH: install hc (herdr-core) or herdr, or set PI_BOOTSTRAP_HOST=herdr|hc.",
				);
			}
			return;
		}
		if (!findExecutableOnPath("hc", this.env)) {
			if (this.env.HERDR_ENV === "1") {
				throw new Error("Bootstrap must run inside a Herdr-managed pane (HERDR_ENV=1 requires a non-empty HERDR_PANE_ID)");
			}
			throw new Error(
				"No Host backend is available: neither an active Host context (HC_TERMINAL_ID for hc, or HERDR_ENV=1 with HERDR_PANE_ID for herdr) " +
				"nor hc (herdr-core) on PATH was found. Run inside Herdr or hc, start an hc core, or set PI_BOOTSTRAP_HOST=herdr|hc.",
			);
		}
	}

	private async selectAndPreflightHost(signal?: AbortSignal): Promise<{ host: Host; preflight: HostPreflightResult }> {
		const selection = await selectHostBackend(this.env, { probeHc: this.options.probeHc, signal });
		const backend = requireSupportedHost(selection);
		const host = this.hostForBackend(backend);
		const preflight = await host.preflight(signal);
		return { host, preflight };
	}

	private dispatcher(): RegistryEntry | undefined {
		const root = join(this.env.PI_COMS_DIR ?? join(this.home, ".pi", "coms"), "projects");
		if (!existsSync(root)) return;
		for (const project of readdirSync(root)) {
			const dir = join(root, project, "agents");
			try {
				for (const file of readdirSync(dir).filter(file => file.endsWith(".json"))) {
					try { const entry = readJson<RegistryEntry>(join(dir, file)); if (entry.pid === process.pid) return entry; } catch { /* stale record */ }
				}
			} catch { /* unreadable project */ }
		}
	}

	private observationDeps(): ObservationDeps {
		return {
			store: this.store,
			env: this.env,
			now: () => this.now(),
			defaultCoordinationPath: () => this.defaultCoordinationPath(),
			snapshotFileHashCache: this.snapshotFileHashCache,
			recordCache: this.recordCache,
			readPassiveStatusForSteering: (taskId, cwd) => this.withPassiveObservation(() => this.status(taskId, cwd)),
		};
	}

	private repairCleanupDeps(): RepairCleanupDeps {
		return {
			...this.observationDeps(),
			env: this.env,
			home: this.home,
			extensionDir: this.options.extensionDir,
			pollMs: this.options.pollMs,
			statusPollMs: this.options.statusPollMs,
			signalWorker: this.options.signalWorker,
			killProcessGroup: this.options.killProcessGroup,
			hostForManifest: manifest => this.hostForManifest(manifest),
			dispatcher: () => this.dispatcher(),
			readStatus: (taskId, cwd, options) => this.status(taskId, cwd, options),
			readStatusForVisibility: (taskId, cwd, options) => this.statusForVisibility(taskId, cwd, options),
		};
	}

	private planningDeps(): PlanningDeps {
		const obs = this.observationDeps();
		const rc = this.repairCleanupDeps();
		return {
			env: this.env,
			home: this.home,
			execPath: this.execPath,
			extensionDir: this.options.extensionDir,
			store: this.store,
			now: () => this.now(),
			checkHostAvailable: requireContext => this.checkHostAvailable(requireContext),
			assertNotFactoryRequestId: requestId => assertNotFactoryRequestId(obs, requestId),
			isFactoryManagedRun: (taskId, cwd, loadedManifest) => checkFactoryManagedRun(obs, taskId, cwd, loadedManifest),
			reconcileRun: (manifest, persist) => reconcileRun(rc, manifest, persist),
		};
	}

	private launchDeps(): LaunchDeps {
		const obs = this.observationDeps();
		const rc = this.repairCleanupDeps();
		return {
			env: this.env,
			home: this.home,
			extensionDir: this.options.extensionDir,
			pollMs: this.options.pollMs,
			store: this.store,
			now: () => this.now(),
			selectAndPreflightHost: signal => this.selectAndPreflightHost(signal),
			dispatcher: () => this.dispatcher(),
			isFactoryManagedRun: (taskId, cwd, loadedManifest) => checkFactoryManagedRun(obs, taskId, cwd, loadedManifest),
			reconcileRun: (manifest, persist) => reconcileRun(rc, manifest, persist),
			persistPreReleaseCancel: (manifest, reason, scope, entries, nowIso, graceMs, writeDispositions, problems) =>
				persistPreReleaseCancel(manifest, reason, scope, entries, nowIso, graceMs, writeDispositions, problems),
			closeOwnedEntries: (manifest, selected, subset, signal, persist) =>
				closeOwnedEntries(rc, manifest, selected, subset, signal, persist),
		};
	}

	/** Dry run: the complete resolved plan (personas, models, tools, extensions, links) without creating anything. */
	plan(request: GenerateRequest, model?: { provider: string; id: string }): PlanPreview {
		return planPreview(this.planningDeps(), request, model);
	}

	/** Validate a dry-run request, prune expired staged plans, and persist a short-lived staged plan. */
	stagePlan(request: GenerateRequest, model?: { provider: string; id: string }): { plan: PlanPreview; plan_id: string; expires_at: string } {
		return stagePlan(this.planningDeps(), request, model);
	}

	/** Load a staged plan, re-validate live prerequisites and fingerprint, and launch via request_id idempotency. */
	async generateFromPlanId(
		planId: string,
		requestId: string | undefined,
		model?: { provider: string; id: string },
		signal?: AbortSignal,
		update?: (manifest: BootstrapManifest) => void,
	): Promise<BootstrapManifest> {
		const resolved = await resolveStagedPlanForLaunch(this.planningDeps(), { planId, requestId, model, signal });
		if (resolved.kind === "replayed") return resolved.manifest;
		return executePreparedLaunch(this.launchDeps(), { ...resolved.launchData, signal, update });
	}

	/** Resolve a version for publication, without generating run identities, writing state or contacting Herdr. */
	prepareDefinition(request: GenerateRequest, sessionModel?: { provider: string; id: string; thinkingLevel?: string }): RetainedFactoryDefinition {
		return prepareFactoryDefinition(this.planningDeps(), request, sessionModel);
	}

	/** Validate a retained factory definition against live prerequisites and ceilings without re-resolving aliases, personas, or defaults. */
	prepareFromDefinition(
		definition: RetainedFactoryDefinition,
		options: { checkHerdrEnv?: boolean } = {},
	): PreparedPlan {
		return prepareFromRetainedDefinition(this.planningDeps(), definition, options);
	}

	async launchFromDefinition(options: {
		definition: RetainedFactoryDefinition;
		submittedBrief: string;
		previousRunReport?: PreviousRunReport;
		signal?: AbortSignal;
		update?: (manifest: BootstrapManifest) => void;
		reserveAttempt: (workspaceId: string, candidateTaskId: string) => {
			request_id: string;
			task_id: string;
			factory_managed: FactoryManagedInfo;
		};
		beforeRelease: (manifest: BootstrapManifest, markReleaseCommitted?: () => void) => Record<string, unknown>;
		onBeforeReleaseError?: (taskId: string, error: string) => void;
	}): Promise<BootstrapManifest> {
		checkAbort(options.signal);
		const prepared = this.prepareFromDefinition(options.definition, { checkHerdrEnv: true });
		return launchFromPreparedDefinition(this.launchDeps(), {
			prepared,
			definition: options.definition,
			submittedBrief: options.submittedBrief,
			...(options.previousRunReport !== undefined ? { previousRunReport: options.previousRunReport } : {}),
			signal: options.signal,
			update: options.update,
			reserveAttempt: options.reserveAttempt,
			beforeRelease: options.beforeRelease,
			onBeforeReleaseError: options.onBeforeReleaseError,
		});
	}

	async generate(request: GenerateRequest, model?: { provider: string; id: string }, signal?: AbortSignal, update?: (manifest: BootstrapManifest) => void): Promise<BootstrapManifest> {
		const launchData = prepareDirectLaunch(this.planningDeps(), request, model, signal);
		return executePreparedLaunch(this.launchDeps(), { ...launchData, signal, update });
	}

	/**
	 * The factory binding of a managed run that its own evidence verifies: run-local manifest, sidecar and index agree with the claimed identity and the
	 * durable attempt and input records record the same bound version. Read-only. The claimed manifest is never proof by itself, so `undefined` means the
	 * claimed factory, version and state database are unverified and must not be followed or presented as definitive.
	 */
	verifiedFactoryBinding(manifest: BootstrapManifest): { factory_id: string; bound_version: string; state_db_path: string } | undefined {
		return checkVerifiedFactoryBinding(this.store, manifest);
	}

	list(limit = 10): BootstrapManifest[] {
		return this.withPassiveObservation(() => observeList(this.observationDeps(), limit));
	}

	status(taskId: string, cwd?: string, options?: StatusOptions): RunStatus {
		if (this.passiveObservationDepth > 0) {
			return observeStatus(this.observationDeps(), taskId, cwd, options);
		}
		return statusWithStandaloneRepair(this.repairCleanupDeps(), taskId, cwd, options);
	}

	/** Strictly read-only status observation; never resumes, repairs, or cleans up. */
	readPassiveStatus(taskId: string, cwd?: string, options?: StatusOptions): RunStatus {
		return this.withPassiveObservation(() => observeStatus(this.observationDeps(), taskId, cwd, options));
	}

	/** Visibility-only read that can render an explicit unavailable result after session files are removed. */
	statusForVisibility(taskId: string, cwd?: string, options?: StatusOptions): RunStatus {
		if (this.passiveObservationDepth > 0) {
			return observeStatusForVisibility(this.observationDeps(), taskId, cwd, options);
		}
		return statusForVisibilityWithStandaloneRepair(this.repairCleanupDeps(), taskId, cwd, options);
	}

	/** The finalization is the durable trigger; inspecting or discovering it does not write or wake anything. */
	directionExhaustions(
		ids: Pick<StoredRequest, "factory_id" | "input_id" | "attempt_id" | "task_id">,
		cwd: string,
		dbPath: string,
		definition: BoundDirectionDefinition,
		evidenceFor: (node: string, key: string) => ReturnType<typeof requestDecisionEvidence>,
		hasSavedAnswer = false,
		options?: StatusOptions,
	): DirectionRequestView[] {
		return this.withPassiveObservation(() =>
			observeDirectionExhaustions(this.observationDeps(), ids, cwd, dbPath, definition, evidenceFor, hasSavedAnswer, options));
	}

	/** Observe exact-attempt result and destination claims separately. Never deliver, reconcile on disk, or clean up. */
	directionRouting(request: StoredRequest, cwd: string, dbPath: string, evidence: ReturnType<typeof requestDecisionEvidence>, options?: StatusOptions): DirectionRoutingView {
		return this.withPassiveObservation(() =>
			observeDirectionRouting(this.observationDeps(), request, cwd, dbPath, evidence, options));
	}

	/** Verify the original receiver without treating heartbeat age, Herdr display state or a live PID as authority. */
	directionObservation(request: StoredRequest, cwd: string, dbPath: string, receiver?: DirectionReceiver): "receiver_verified" | "unverified" | "result" | "cancelled" | "failed" {
		return this.withPassiveObservation(() =>
			observeDirectionObservation(this.observationDeps(), request, cwd, dbPath, receiver));
	}

	/** Read-only settlement observations for a run; never resumes, repairs or cleans up. */
	settlementObservations(taskId: string, cwd?: string): SettlementObservations {
		return this.withPassiveObservation(() =>
			observeSettlementObservations(this.observationDeps(), taskId, cwd));
	}

	/** Factory operation boundary only: redeliver one demonstrably unclaimed handoff of a factory-managed run. The gate rechecks factory authority under the run lock. */
	async retryFactoryDelivery(taskId: string, request: { agent: string; source?: string }, options: RecoveryDeps & { cwd: string }, gate: () => void): Promise<RecoveryReport> {
		return retryManagedDelivery(this.repairCleanupDeps(), taskId, request, options, gate);
	}

	async recover(taskId: string, request: RecoveryRequest, options: RecoveryDeps & { cwd?: string } = {}, factoryGate?: () => void): Promise<RecoveryReport> {
		return recoverRun(this.repairCleanupDeps(), taskId, request, options, factoryGate);
	}

	/**
	 * Block until the run settles (no pending agents), needs attention (any worker or delivery error,
	 * a failed or cleaned run), or the wait expires. Replaces turn-by-turn polling by the dispatcher.
	 */
	async waitForStatus(taskId: string, waitMs: number, cwd?: string, signal?: AbortSignal, allowMissingSessionForVisibility = false, options?: StatusOptions): Promise<RunStatus & { timed_out: boolean }> {
		return waitForRunStatus(this.repairCleanupDeps(), MAX_WAIT_MS, taskId, waitMs, cwd, signal, allowMissingSessionForVisibility, options);
	}

	async autoReport(taskId: string, cwd?: string, signal?: AbortSignal): Promise<AutoReportResult | undefined> {
		return persistAutoReport(this.repairCleanupDeps(), taskId, cwd, signal);
	}

	async report(taskId: string, results: Array<Omit<BootstrapResult, "agent_name"> & { agent_name?: string }> | undefined, markdown: boolean, render: (results: ReportEntry[], nodeCounts?: NodeAttemptCount[], nodeCountsError?: string, learnedConstraints?: LearnedConstraintsSummary, steering?: SteeringProjection, factoryKnowledge?: FactoryKnowledgeSummary) => string, cwd?: string, signal?: AbortSignal): Promise<{ report_json: string; report_md?: string; results: ReportEntry[]; node_counts?: NodeAttemptCount[]; node_counts_error?: string; learned_constraints?: LearnedConstraintsSummary; factory_knowledge?: FactoryKnowledgeSummary; steering?: SteeringProjection }> {
		return persistReport(this.repairCleanupDeps(), taskId, results, markdown, render, cwd, signal);
	}

	/**
	 * Read-only report for a factory-managed run, from authoritative recorded status and results alone. It never takes the run lock,
	 * reconciles or persists anything, writes report files, accepts replacement results, cleans up or delivers; the guarded persisted
	 * `report` stays refused for these runs. Missing, pending or damaged evidence is listed as such and never reported as success:
	 * the run outcome is the one status derives from every node, not a tally of the entries that happen to have results.
	 */
	readOnlyReport(taskId: string, cwd?: string): ReadOnlyReport {
		return this.withPassiveObservation(() => buildReadOnlyReport(this.observationDeps(), taskId, cwd));
	}

	/** Read and, for an eligible run, evaluate automatic cleanup under the dispatcher run lock. */
	statusWithCleanup(taskId: string, cwd?: string, onCleaned?: (status: RunStatus) => void, signal?: AbortSignal, allowMissingSessionForVisibility = false, options?: StatusOptions): RunStatus | Promise<RunStatus> {
		return readStatusWithCleanup(this.repairCleanupDeps(), taskId, cwd, onCleaned, signal, allowMissingSessionForVisibility, options);
	}

	async cancel(taskId: string, options: CancelOptions = {}): Promise<CancelResult> {
		return cancelDirectRun(this.repairCleanupDeps(), taskId, options);
	}

	/** Factory operation boundary only: the gate commits intent under the current manager's transaction. */
	async cancelFactoryRun(taskId: string, gate: (manifest: BootstrapManifest, writeIntent: () => void) => void, cwd: string): Promise<CancelResult> {
		return cancelManagedRun(this.repairCleanupDeps(), taskId, gate, cwd);
	}

	/** Factory operation boundary only: advance eligible model-ladder/succession steps under verified managing authority. */
	async advanceFactoryRun(taskId: string, gate: (manifest: BootstrapManifest) => void, cwd: string, signal?: AbortSignal): Promise<{ advanced: boolean; committed: number; finalized: number }> {
		return advanceManagedRun(this.repairCleanupDeps(), taskId, gate, cwd, signal);
	}

	async releaseFactoryCheckoutHolds(taskId: string, cwd: string): Promise<{ kept: Array<{ node_id: string; instance_id: string; pid?: number; process_group_id?: number; reason: "writer_alive" | "process_group_alive" | "unverified_writer" }>; errors: string[] }> {
		return releaseManagedCheckoutHolds(this.repairCleanupDeps(), taskId, cwd);
	}

	async closeFactoryRunTerminals(taskId: string, cwd: string): Promise<{ closed: number; errors: string[] }> {
		return closeManagedRunTerminals(this.repairCleanupDeps(), taskId, cwd);
	}

	checkoutObservationNoPidHoldRunIds(cwd: string): ReadonlySet<string> | undefined {
		return readCheckoutObservationNoPidHoldRunIds(cwd);
	}

	async recoverFactoryNodeHold(taskId: string, nodeId: string, gate: (manifest: BootstrapManifest) => void, cwd: string, signal?: AbortSignal): Promise<{ recovered: boolean; node_id: string; instance_id: string; settled_successions: number; kept_holds: Array<{ node_id: string; instance_id: string; pid?: number; process_group_id?: number; reason: "writer_alive" | "process_group_alive" | "unverified_writer" }>; reason: string }> {
		return recoverManagedNodeHold(this.repairCleanupDeps(), taskId, nodeId, gate, cwd, signal);
	}

	async cleanup(taskId: string, tabIds?: string[], deleteSessionFiles = false, cwd?: string, signal?: AbortSignal, agentNames?: string[]): Promise<BootstrapManifest> {
		return cleanupRun(this.repairCleanupDeps(), taskId, tabIds, deleteSessionFiles, cwd, signal, agentNames);
	}

	hasRun(taskId: string, cwd?: string): boolean {
		return hasSessionRun(this.store, taskId, cwd);
	}

	/**
	 * True when `taskId` is an active steerable run (in `cwd` when specified).
	 * Returns false for missing, cleaned, error, settled, or other-project runs;
	 * surfaces corruption/validation errors on otherwise-eligible runs.
	 */
	isSteerableRun(taskId: string, cwd?: string): boolean {
		return this.withPassiveObservation(() => isPassiveSteerableRun(this.observationDeps(), taskId, cwd));
	}

	/**
	 * True when `taskId` names an active, non-terminal in-project run (even if its nodes
	 * are currently ineligible for steering, e.g. older workers lacking steering capability).
	 */
	isActiveNonTerminalRun(taskId: string, cwd?: string): boolean {
		return this.withPassiveObservation(() => isPassiveActiveNonTerminalRun(this.observationDeps(), taskId, cwd));
	}

	discoverSteerableRuns(cwd?: string, options: { failOnUnreadableLocalEvidence?: boolean } = {}): {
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
		return this.withPassiveObservation(() => discoverPassiveSteerableRuns(this.observationDeps(), cwd, options));
	}

	listSteerableRuns(cwd?: string, options: {
		failOnUnreadableLocalEvidence?: boolean;
		skipped?: Array<{ task_id: string; reason: string }>;
	} = {}): Array<{
		task_id: string;
		topology: BootstrapManifest["topology"];
		status: BootstrapManifest["status"];
		phase: string;
		project_cwd: string;
		steerable_nodes: number;
		factory_managed: boolean;
	}> {
		return this.withPassiveObservation(() => listPassiveSteerableRuns(this.observationDeps(), cwd, options));
	}

	listSteerableNodes(taskId: string, cwd?: string): Array<{
		node_id: string;
		instance_id: string;
		persona_name: string;
		state: SteerableNodeMode;
		pending_steering: number;
		consumed_steering: number;
	}> {
		return this.withPassiveObservation(() => listPassiveSteerableNodes(this.observationDeps(), taskId, cwd));
	}

	addSteeringNote(taskId: string, nodeId: string, text: string, cwd?: string): ProjectedSteeringNote & {
		target_mode: SteerableNodeMode;
		concurrently_finished?: boolean;
		post_state_label?: string;
	} {
		return this.withPassiveObservation(() => addRunSteeringNote(this.observationDeps(), taskId, nodeId, text, cwd));
	}

	listSteeringNotes(taskId: string, options: { nodeId?: string; cwd?: string } = {}): ProjectedSteeringNote[] {
		return this.withPassiveObservation(() => listPassiveSteeringNotes(this.observationDeps(), taskId, options));
	}

	cancelSteeringNote(taskId: string, noteId: string, cwd?: string): ProjectedSteeringNote {
		return this.withPassiveObservation(() => cancelRunSteeringNote(this.observationDeps(), taskId, noteId, cwd));
	}

	broadcastSteeringNote(
		taskId: string,
		target: BroadcastSteeringTarget,
		text: string,
		cwd?: string,
	): BroadcastSteeringNoteResult {
		return this.withPassiveObservation(() => broadcastRunSteeringNote(this.observationDeps(), taskId, target, text, cwd));
	}

	cancelSteeringNotesBulk(
		taskId: string,
		target: BulkCancelSteeringTarget,
		cwd?: string,
	): BulkCancelSteeringResult {
		return this.withPassiveObservation(() => cancelRunSteeringNotesBulk(this.observationDeps(), taskId, target, cwd));
	}
}
