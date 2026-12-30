/**
 * Run repair, cancellation, handoff recovery, persisted reporting, and automatic/explicit cleanup.
 *
 * All mutating run operations serialize on the existing `withRunLock(join(store.indexRoot, taskId), ...)`
 * protocol, preserving the direct-run pre-lock cancellation intent observed by the launch readiness barrier,
 * factory-authority boundaries, and standalone dead-loop/timed-out-join compatibility repair.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
	cancelPath, claimOutcome, computeDownstreamBlockers, DEFAULT_CANCEL_GRACE_MS, graceRemainingMs,
	readCancelRecordSafe, runCancelPath, writeCancelRecord, writeRunCancelRecord,
	type CancelRecord, type ProgressSnapshot,
} from "./cancellation.ts";
import { type LearnedConstraintsSummary } from "./constraints.ts";
import { type FactoryKnowledgeSummary } from "./knowledge.ts";
import { canonicalJson, type NodeAttemptCount } from "./contracts.ts";
import { hostBackendOf, type Host, type HostBackendName } from "./host.ts";
import { prepareFallbackWorkerLaunch, type RegistryEntry } from "./launch.ts";
import { modelMatches } from "./model-utils.ts";
import {
	assembleReportEntries, assertSafeManagedFallbackManifest, cancelIdentity, reportHasOnlyModelFailuresOutstanding, type StatusOptions,
	evaluateAutomaticCleanup, isFactoryManagedRun, observeManifest, observeRunStatus,
	readCancelledRejection, readNodeAttemptCounts, selectAgents, steeringContext,
	type AgentState, type ObservationDeps, type RunStatus, type StandaloneStatusRepair,
} from "./observation.ts";
import { type CauseRef, type ExecutionState } from "./outcomes.ts";
import { ownershipPath, ownershipRecord, parseOwnershipRecord } from "./ownership.ts";
import { chainEdges, inspectRun, retryDelivery, type RecoveryDeps, type RecoveryReport, type RecoveryRequest } from "./recovery.ts";
import {
	attemptAuthorized, attemptClaimedOrStarted, attemptKey, attemptNumber, blockedReviewForwardEdge,
	escalationPath, fallbackAttemptNumber, fallbackMaxReviewAttempt, finalizeMemberAfterDecision, finalizeReview, finishReviewFinalizations,
	interruptedEscalationReason, readEscalation, readFinalization, readLoopTransition,
	reviewFeedbackDestination, reviewIterationForBuilder, reviewLoopFor, reviewVerdict, settleReviewFailure, syntheticFallbackLaunch, updateEscalation,
	type EscalationRecord, type ReviewLoop,
} from "./review-loop.ts";
import { requireReviewedBuilderAttempt, reviewedBuilderAttempt, reviewMemberAttempt } from "./review-pairing.ts";
import {
	assertSimpleIdentifier, atomicJson, atomicText, checkAbort, commandProcessGroupPath, delay, dependencyPolicyOf,
	dispositionPath, dispositionRecord, errorMessage, expectationFor, inboundEdgesOf,
	killProcessGroup, lockHeld, nodeLabel, parseCommandProcessGroupRecord, parseCompletion,
	parseDisposition, parseWorkerConfig, parseWorkerReady, pathEntryExists, processAlive, processGroupAlive,
	publishExclusive, readJson, readRegularJsonNoSymlink, readyPath, resultPath, unknownAllowedSkills, withRunLock,
	type AgentLaunch, type BootstrapManifest, type BootstrapResult, type Disposition,
	type ReportEntry,
} from "./session-store.ts";
import {
	cancelSteeringNoteRecord, cancelSteeringNotesBatch, createSteeringNoteRecord, createSteeringNoteRecordsBatch,
	MissingSteeringSessionError, projectSteeringNotes, readSteeringRecords, resolveNodeSteerability,
	scrubSteeringNoteText, steeringClaimPath,
	type ProjectedSteeringNote, type SteerableNodeMode, type SteeringEffectiveState,
	type SteeringNoteRecord, type SteeringProjection, type SteeringRunContext,
} from "./steering.ts";
import { advanceAllSuccessions, needsAnySuccessionAdvance } from "./succession.ts";
import { clearLaunchOwner, isLaunchOwnerAlive, readNodeSuccessions, successionOutcomeKey, updateNodeSuccession } from "./succession-store.ts";
import { advanceModelLadders, finalizeCancelledLadderEntry } from "./ladder-runner.ts";
import { activeClaimedRevisionAttempt, collectLadderAttempts, needsAnyLadderAdvance, readLadderFinal, readNodeCancelCause, resolveLadderNodeSpeaker, writeLadderFinal } from "./ladder-state.ts";
import { slotForNextAttempt } from "./model-ladder.ts";
import { resolveLadderAttemptRecord, resolveLadderRootInstance } from "./ladder-speaker.ts";
import { contradictoryAdmissionReason, currentAttempt, handoffClaimPath, handoffOfferPath, markHandoffQueued, parseHandoffOffer, sendViaUnixComs } from "./handoff.ts";
import { inspectFactoryReleaseState } from "./factory-evidence.ts";
import { verifyManagedBoundReviewPlan } from "./factory-requests.ts";
import { effectiveDependencyPolicy, decideAdmission, executionFromResult } from "./outcomes.ts";
import { FACTORY_TERMINALS_CLOSED_FILE, hasNoProcessIdUncertainHold, hasUncertainCheckoutHoldForInstances, readyProcessStopped, recordFactoryTerminalsClosed, releaseCheckoutObservationRun, type KeptCheckoutHold } from "./checkout-observation.ts";
import { resolveRunnerCapabilities } from "./node-runner-capabilities.ts";

import { executionState, stopExecution } from "./node-runner-scope.ts";

const KEPT_HOLD_NOTE_PREFIX = "Checkout observation hold kept for ";

function formatKeptHoldNote(hold: KeptCheckoutHold): string {
	if (hold.reason === "writer_alive") {
		return `${KEPT_HOLD_NOTE_PREFIX}${hold.node_id} (${hold.instance_id}, pid ${hold.pid} is still alive); run bootstrap_cleanup again once it exits`;
	}
	if (hold.reason === "process_group_alive") {
		return `${KEPT_HOLD_NOTE_PREFIX}${hold.node_id} (${hold.instance_id}, process group ${hold.process_group_id} is still alive); run bootstrap_cleanup again once it exits`;
	}
	return `${KEPT_HOLD_NOTE_PREFIX}${hold.node_id} (${hold.instance_id}, writer stop could not be verified without pid evidence)`;
}

function formatFactoryKeptHoldNote(hold: KeptCheckoutHold): string {
	if (hold.reason === "writer_alive") {
		return `${KEPT_HOLD_NOTE_PREFIX}${hold.node_id} (${hold.instance_id}, pid ${hold.pid} is still alive); wait for it to exit and retry /factory recover-node or /factory settle`;
	}
	if (hold.reason === "process_group_alive") {
		return `${KEPT_HOLD_NOTE_PREFIX}${hold.node_id} (${hold.instance_id}, process group ${hold.process_group_id} is still alive); stop the process group and retry /factory recover-node or /factory settle`;
	}
	return `${KEPT_HOLD_NOTE_PREFIX}${hold.node_id} (${hold.instance_id}, writer stop could not be verified without pid evidence); verify closure/removal of corrupt pgid records and retry /factory recover-node or /factory settle`;
}

async function closeRecordedEntryTerminal(
	host: Host,
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	signal: AbortSignal | undefined,
	discoveryContext: unknown,
): Promise<{ closed: boolean; note?: string; error?: string }> {
	if (entry.status === "closed" || entry.status === "planned") return { closed: false };
	const caps = resolveRunnerCapabilities(entry);
	if ((caps?.launch_mode ?? "host_terminal") !== "host_terminal") return { closed: true };
	try {
		const res = await host.closeNode({
			run_id: manifest.task_id,
			node_id: entry.node_id,
			persona_name: entry.persona_name,
			kind: entry.kind === "delegate" ? undefined : entry.kind,
			instance_id: entry.instance_id,
			label: entry.label,
			tab_id: entry.tab_id,
			pane_id: entry.pane_id,
			terminal_id: entry.terminal_id,
			host_ref: entry.host_ref,
		}, signal, discoveryContext);
		return { closed: true, ...(res.outcome === "already_gone" ? { note: res.note } : {}) };
	} catch (error) {
		return { closed: false, error: `${nodeLabel(entry)}: ${errorMessage(error)}` };
	}
}

async function closeRecordedFallbackTerminal(
	host: Host,
	manifest: BootstrapManifest,
	loop: ReviewLoop,
	esc: EscalationRecord,
	signal: AbortSignal | undefined,
	discoveryContext: unknown,
): Promise<{ note?: string; error?: string }> {
	if (!esc.host_ref && !esc.tab_id && !esc.pane_id && !esc.terminal_id) return {};
	try {
		const res = await host.closeNode({
			run_id: manifest.task_id,
			node_id: loop.on_reject,
			persona_name: esc.fallback_persona,
			kind: "agent",
			instance_id: esc.fallback_instance_id,
			label: `${manifest.task_id}:${esc.fallback_instance_id}`,
			tab_id: esc.tab_id,
			pane_id: esc.pane_id,
			terminal_id: esc.terminal_id,
			host_ref: esc.host_ref,
		}, signal, discoveryContext);
		return res.outcome === "already_gone" ? { note: res.note } : {};
	} catch (error) {
		return { error: `${loop.on_reject} (${esc.fallback_persona}): ${errorMessage(error)}` };
	}
}

async function closeRecordedSuccessionTerminal(
	host: Host,
	manifest: BootstrapManifest,
	succ: ReturnType<typeof readNodeSuccessions>[number],
	signal: AbortSignal | undefined,
	discoveryContext: unknown,
): Promise<{ note?: string; error?: string }> {
	if (!succ.host_ref && !succ.tab_id && !succ.pane_id && !succ.terminal_id) return {};
	try {
		const res = await host.closeNode({
			run_id: manifest.task_id,
			node_id: succ.node_id,
			persona_name: succ.successor_persona,
			kind: "agent",
			instance_id: succ.successor_instance_id,
			label: `${manifest.task_id}:${succ.successor_instance_id}`,
			tab_id: succ.tab_id,
			pane_id: succ.pane_id,
			terminal_id: succ.terminal_id,
			host_ref: succ.host_ref,
		}, signal, discoveryContext);
		return res.outcome === "already_gone" ? { note: res.note } : {};
	} catch (error) {
		return { error: `${succ.node_id} (${succ.successor_instance_id}): ${errorMessage(error)}` };
	}
}

function resolveRecoveredLadderPosition(params: {
	manifest: BootstrapManifest;
	entry: AgentLaunch;
	rootInstanceId: string;
	ladder: NonNullable<AgentLaunch["model_ladder"]>;
	latestAttempt: number;
	latestModel?: string;
}): { rung_index: number; try_in_rung: number; model: string } {
	const fallbackModel = params.latestModel ?? params.ladder[0]!.model;
	try {
		const collected = collectLadderAttempts({
			sessionDir: params.manifest.session_dir,
			runId: params.manifest.task_id,
			nodeId: params.entry.node_id,
			personaName: params.entry.persona_name,
			rootInstanceId: params.rootInstanceId,
			ladder: params.ladder,
			hasReviewPlan: Boolean(params.manifest.review_plan),
			reviewPlan: params.manifest.review_plan,
			version: params.manifest.version,
			runLockHeld: true,
		});
		const exact = collected.attempts.find(a => a.attempt === params.latestAttempt);
		if (exact) return { rung_index: exact.rung_index, try_in_rung: exact.try_in_rung, model: exact.model };
		const nextSlot = slotForNextAttempt(params.ladder, collected.attempts);
		if (nextSlot) return { rung_index: nextSlot.rung_index, try_in_rung: nextSlot.try_in_rung, model: params.latestModel ?? nextSlot.rung.model };
		const last = collected.attempts.at(-1);
		if (last) return { rung_index: last.rung_index, try_in_rung: last.try_in_rung, model: params.latestModel ?? last.model };
	} catch { /* fall back to matching rung index by model */ }
	if (params.latestModel) {
		const idx = params.ladder.findIndex(r => r.model === params.latestModel);
		if (idx >= 0) return { rung_index: idx, try_in_rung: 1, model: params.latestModel };
	}
	return { rung_index: 0, try_in_rung: 1, model: fallbackModel };
}

const CLEANUP_SETTLE_HOLD_SLACK_MS = 250;

export interface CancelOptions {
	agents?: string[];
	reason?: string;
	grace_ms?: number;
	force_close?: boolean;
	cwd?: string;
	signal?: AbortSignal;
}

export interface CancelResult {
	task_id: string;
	scope: "run" | "node";
	reason: string;
	requested_at: string;
	grace_ms: number;
	cancelled: string[];
	cancelling: Array<{ node_id: string; instance_id: string; grace_remaining_ms: number; force_close_allowed: boolean; note: string }>;
	already_completed: string[];
	already_settled: string[];
	blocked_dependents: Array<{ node_id: string; instance_id: string; blocked_by: string }>;
	force_closed: string[];
	record_errors?: string[];
	cleanup_errors: string[];
	cleanup_notes: string[];
	limitations: string;
	manifest: BootstrapManifest;
}

export interface RepairCleanupDeps extends ObservationDeps {
	env?: NodeJS.ProcessEnv;
	home?: string;
	extensionDir?: string;
	pollMs?: number;
	statusPollMs?: number;
	signalWorker?: (manifest: BootstrapManifest, entry: AgentLaunch, record: CancelRecord) => Promise<void>;
	killProcessGroup?: (pgid: number, graceMs: number, leaderStartTime?: string) => Promise<boolean>;
	hostForManifest: (manifest: { host_backend?: HostBackendName }) => Host;
	dispatcher: () => RegistryEntry | undefined;
	/** Routes through `BootstrapService.status` so instance-level hooks/spies remain observed. */
	readStatus: (taskId: string, cwd?: string, options?: StatusOptions) => RunStatus;
	/** Routes through `BootstrapService.statusForVisibility` so instance-level hooks/spies remain observed. */
	readStatusForVisibility: (taskId: string, cwd?: string, options?: StatusOptions) => RunStatus;
}

export function assertDirectRunMutationAllowed(
	deps: Pick<ObservationDeps, "store" | "defaultCoordinationPath">,
	taskId: string,
	action: string,
	cwd?: string,
	loadedManifest?: BootstrapManifest,
): void {
	if (isFactoryManagedRun(deps, taskId, cwd, loadedManifest)) {
		throw new Error(`Refusing direct ${action} on factory-managed run "${taskId}"; factory-managed runs cannot bypass factory authority`);
	}
}

/**
 * A manifest still marked "launching" whose run lock nobody holds belongs to a launcher that died
 * (crash, killed process, /reload mid-launch). Derive the truth from durable markers: work was either
 * released (release.json with our token) or never released (abort waiting children). With
 * `persist`, the caller holds the run lock and the reconciled state is saved.
 */
export function reconcileRun(
	deps: Pick<ObservationDeps, "store" | "defaultCoordinationPath">,
	manifest: BootstrapManifest,
	persist: boolean,
): BootstrapManifest {
	if (persist && isFactoryManagedRun(deps, manifest.task_id, manifest.project_cwd, manifest)) {
		throw new Error(`Refusing standalone reconciliation persistence on factory-managed run "${manifest.task_id}"`);
	}
	if (manifest.status !== "launching") return manifest;
	if (!persist && lockHeld(join(deps.store.indexRoot, manifest.task_id))) return manifest; // a live launch is in progress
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
		if (persist && available) {
			try { atomicJson(join(manifest.session_dir, "abort.json"), { task_id: manifest.task_id, token: manifest.token, error: manifest.error }); }
			catch { /* index remains recovery source */ }
		}
	}
	if (persist) deps.store.save(manifest);
	return manifest;
}

function releaseOwnershipRecord(manifest: BootstrapManifest, entry: AgentLaunch, nowIso: string, allowRoot = false): void {
	if (!allowRoot && !entry.predecessor) return;
	const ownFile = ownershipPath(manifest.session_dir, entry.instance_id);
	if (!existsSync(ownFile)) return;
	try {
		const existing = parseOwnershipRecord(readJson<unknown>(ownFile), expectationFor(manifest, entry));
		if (existing.state === "released") return;
		atomicJson(ownFile, ownershipRecord({
			identity: { run_id: manifest.task_id, node_id: entry.node_id, persona_name: entry.persona_name, attempt_id: existing.identity.attempt_id, instance_id: entry.instance_id },
			state: "released",
			write_paths: existing.write_paths,
			read_paths: existing.read_paths,
			waiting_for: existing.waiting_for,
			startup_seen: false,
			admitted_at: existing.admitted_at,
			released_at: nowIso,
			updated_at: nowIso,
		}));
	} catch { /* retain unusable or foreign ownership record */ }
}

function settleDeadLoopMember(manifest: BootstrapManifest, loop: ReviewLoop, entry: AgentLaunch, attempt: number, author: string, nowIso: string): boolean {
	if (manifest.session_dir_removed) return false;
	const latest = currentAttempt(manifest, entry)?.number ?? attempt;
	if (latest > attempt) return false;
	if (readLoopTransition(manifest.session_dir, manifest.task_id, entry.instance_id, attempt)?.winner === "revision") return false;
	if (attemptClaimedOrStarted(manifest.session_dir, entry.instance_id, attempt + 1)) return false;
	if (entry.instance_id !== loop.reviewer) {
		if (!finalizeMemberAfterDecision(manifest.session_dir, manifest.task_id, loop, entry.instance_id, attempt, author)) return false;
	}
	releaseOwnershipRecord(manifest, entry, nowIso, true);
	return true;
}

export function createStandaloneStatusRepair(): StandaloneStatusRepair {
	return {
		finalizeDeadFeedbackLoop({ manifest, loop, attemptNum, reason }) {
			finalizeReview(manifest.session_dir, manifest.task_id, loop, attemptNum, reason, "dispatcher", {
				force: true,
				allowAhead: true,
				exhaustedState: "needs_attention",
			});
			return readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version);
		},
		settleDeadLoopMember({ manifest, loop, entry, attemptNum, author, nowIso }) {
			return settleDeadLoopMember(manifest, loop, entry, attemptNum, author, nowIso);
		},
		persistBlockedDisposition({ manifest, entry, key, attemptId, reason, causes, nowIso }) {
			atomicJson(
				dispositionPath(manifest.session_dir, key),
				dispositionRecord({ ...entry, attempt_id: attemptId, task_id: manifest.task_id }, "blocked", reason, causes, nowIso),
			);
		},
	};
}

export function readStatusWithStandaloneRepair(deps: ObservationDeps, manifest: BootstrapManifest, options?: StatusOptions): RunStatus {
	const repairStandalone = !isFactoryManagedRun(deps, manifest.task_id, manifest.project_cwd, manifest);
	return observeRunStatus(deps, manifest, repairStandalone ? createStandaloneStatusRepair() : undefined, options);
}

export function statusWithStandaloneRepair(deps: ObservationDeps, taskId: string, cwd?: string, options?: StatusOptions): RunStatus {
	assertSafeManagedFallbackManifest(deps, taskId, cwd);
	return readStatusWithStandaloneRepair(deps, observeManifest(deps, deps.store.load(taskId, cwd)), options);
}

export function statusForVisibilityWithStandaloneRepair(deps: ObservationDeps, taskId: string, cwd?: string, options?: StatusOptions): RunStatus {
	assertSafeManagedFallbackManifest(deps, taskId, cwd);
	return readStatusWithStandaloneRepair(deps, observeManifest(deps, deps.store.load(taskId, cwd, true)), options);
}

function attemptRecord(manifest: BootstrapManifest, entry: AgentLaunch, number?: number) {
	const current = number === undefined ? currentAttempt(manifest, entry) : { number, source: undefined };
	const resolved = manifest.review_plan && !manifest.session_dir_removed
		? resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, current?.number ?? 1, true)
		: undefined;
	const instance_id = resolved?.instance_id ?? entry.instance_id;
	const key = resolved?.key ?? attemptKey(manifest.review_plan, entry.instance_id, current?.number);
	const attempt_id = manifest.review_plan ? key : entry.attempt_id;
	return { key, attempt_id, instance_id, current, expected: { ...expectationFor(manifest, entry), instance_id, attempt_id } };
}

function readAttemptForCancel(manifest: BootstrapManifest, entry: AgentLaunch, problems: Map<string, string>) {
	try { return attemptRecord(manifest, entry); }
	catch (error) {
		problems.set(entry.instance_id, `${nodeLabel(entry)}: ${errorMessage(error)}`);
		return undefined;
	}
}

function assertTabIdsSupportedForManifest(manifest: BootstrapManifest, tabIds?: string[]): void {
	if (tabIds !== undefined && hostBackendOf(manifest) !== "herdr") {
		throw new Error(`Cleanup by tab_ids is only supported for Herdr runs; run ${manifest.task_id} uses the ${hostBackendOf(manifest)} backend (select by agents or omit tab_ids)`);
	}
}

function resolveSelectedAgents(manifest: BootstrapManifest, agentNames?: string[], tabIds?: string[]): AgentLaunch[] {
	assertTabIdsSupportedForManifest(manifest, tabIds);
	if (tabIds?.length === 0) throw new Error("tab_ids must not be empty; omit it to clean all owned tabs");
	if (agentNames?.length === 0) throw new Error("agents must not be empty; omit it to select the whole run");
	if (tabIds?.some(id => !manifest.pane_manifest.some(entry => entry.tab_id === id))) throw new Error("Refusing to close tab IDs not owned by this bootstrap run");
	const byAgent = new Set<AgentLaunch>();
	for (const selector of agentNames ?? []) {
		const found = selectAgents(manifest.pane_manifest, selector);
		if (!found.length) throw new Error(`Unknown agent for this bootstrap run: ${selector}`);
		for (const entry of found) byAgent.add(entry);
	}
	const subset = tabIds !== undefined || agentNames !== undefined;
	return subset ? manifest.pane_manifest.filter(entry => (entry.tab_id !== undefined && !!tabIds?.includes(entry.tab_id)) || byAgent.has(entry)) : manifest.pane_manifest;
}

async function signalNode(
	deps: Pick<RepairCleanupDeps, "now" | "signalWorker">,
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	record: CancelRecord,
): Promise<void> {
	if (deps.signalWorker) {
		await deps.signalWorker(manifest, entry, record);
		return;
	}
	// Best-effort Coms wake-up if a live Unix socket endpoint exists; durable cancel files remain primary.
	const readyFile = readyPath(manifest.session_dir, entry.instance_id);
	if (!existsSync(readyFile)) return;
	try {
		const ready = parseWorkerReady(readJson<unknown>(readyFile));
		if (!ready.endpoint || !existsSync(ready.endpoint)) return;
		await new Promise<void>(resolve => {
			const socket = createConnection(ready.endpoint);
			const done = () => { socket.destroy(); resolve(); };
			socket.setTimeout(500, done);
			socket.on("error", done);
			socket.on("connect", () => {
				socket.write(JSON.stringify({
					type: "prompt",
					msg_id: `cancel-${randomUUID()}`,
					sender_session: manifest.dispatcher_session_id ?? "bootstrap-dispatcher",
					sender_endpoint: "",
					sender_name: manifest.dispatcher_coms_name ?? "bootstrap",
					sender_cwd: manifest.project_cwd,
					hops: 0,
					timestamp: new Date(deps.now()).toISOString(),
					prompt: `bootstrap-cancel:${manifest.token}:${entry.instance_id}\n${record.reason}`,
				}) + "\n", done);
			});
		});
	} catch { /* socket unavailable; durable cancel file is authoritative */ }
}

function ownsLocalExecution(manifest: BootstrapManifest, entry: AgentLaunch, key: string): boolean {
	const caps = resolveRunnerCapabilities(entry);
	return !manifest.session_dir_removed && (caps?.completion_channel === "exit_code" ||
		caps?.completion_channel === "stdout_stream" || pathEntryExists(commandProcessGroupPath(manifest.session_dir, key)));
}

async function stopLocalExecution(
	deps: Pick<RepairCleanupDeps, "killProcessGroup">,
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	key: string,
	expected: ReturnType<typeof expectationFor>,
	graceMs: number,
): Promise<{ verifiedDead: boolean; hadLiveProcess?: boolean; reason?: string }> {
	const rdyFile = readyPath(manifest.session_dir, entry.instance_id);
	if (existsSync(rdyFile)) {
		try {
			const ready = parseWorkerReady(readJson<unknown>(rdyFile));
			if (ready.task_id === manifest.task_id && ready.token === manifest.token && ready.pid !== process.pid && processAlive(ready)) {
				try { process.kill(ready.pid, "SIGKILL"); } catch { /* exited */ }
				const deadline = Date.now() + 2000;
				while (processAlive(ready) && Date.now() < deadline) {
					await delay(10);
				}
				if (processAlive(ready)) {
					return { verifiedDead: false, hadLiveProcess: true, reason: `command runner pid ${ready.pid} did not terminate` };
				}
			}
		} catch { /* unreadable ready file: continue to pgid verification */ }
	}
	let hadLiveProcess = false;
	const pgFile = commandProcessGroupPath(manifest.session_dir, key);
	if (pathEntryExists(pgFile)) {
		let pg: ReturnType<typeof parseCommandProcessGroupRecord>;
		try {
			pg = parseCommandProcessGroupRecord(readRegularJsonNoSymlink<unknown>(pgFile, "command process group record"), expected);
		} catch (error) {
			return { verifiedDead: false, hadLiveProcess: true, reason: `unusable process group record: ${errorMessage(error)}` };
		}
		const killPg = deps.killProcessGroup ?? killProcessGroup;
		if (pg.launch_mode === "headless_process" || resolveRunnerCapabilities(entry)?.launch_mode === "headless_process") {
			const handle = { ...pg, launch_mode: "headless_process" as const };
			hadLiveProcess = executionState(handle) === "live";
			if (!await stopExecution(handle, graceMs, killPg)) {
				return { verifiedDead: false, hadLiveProcess, reason: `delegate process group ${pg.pgid} or its descendants could not be verified stopped` };
			}
			return { verifiedDead: true, hadLiveProcess };
		}
		if (processGroupAlive(pg.pgid, pg.start_time)) {
			hadLiveProcess = true;
			const killed = await killPg(pg.pgid, graceMs, pg.start_time);
			if (!killed || processGroupAlive(pg.pgid, pg.start_time)) {
				return { verifiedDead: false, hadLiveProcess: true, reason: `command process group ${pg.pgid} did not terminate` };
			}
		}
	}
	return { verifiedDead: true, hadLiveProcess };
}

function isCleanupErrorForEntries(err: string, selected: readonly AgentLaunch[], manifest: BootstrapManifest): boolean {
	if (
		(!manifest.session_dir_removed && err.startsWith("Node successions:")) ||
		err.startsWith("Checkout observation cleanup failed:")
	) {
		return true;
	}
	for (const entry of selected) {
		if (
			err.startsWith(`${nodeLabel(entry)}:`) ||
			err.startsWith(`${nodeLabel(entry)} (`) ||
			err.startsWith(`${entry.node_id} (`)
		) {
			return true;
		}
	}
	if (manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (!loop.fallback?.instance_id) continue;
			if (!selected.some(entry => entry.instance_id === loop.target || entry.instance_id === loop.reviewer)) continue;
			if (err.startsWith(`${loop.fallback.instance_id}:`) || err.startsWith(`${loop.on_reject} (${loop.fallback.persona}):`)) return true;
		}
	}
	return false;
}

/** Verify Host ownership and close only the selected owned terminals, updating manifest state. */
export async function closeOwnedEntries(
	deps: Pick<RepairCleanupDeps, "store" | "now" | "hostForManifest" | "killProcessGroup">,
	manifest: BootstrapManifest,
	selected: AgentLaunch[],
	subset: boolean,
	signal?: AbortSignal,
	persist = true,
): Promise<{ closed: string[] }> {
	if (persist) deps.store.applyLaunchHandlesRecovery(manifest);
	const automatic = manifest.phase === "auto-cleaning";
	const preservedErrors = subset ? (manifest.cleanup_errors ?? []).filter(err => !isCleanupErrorForEntries(err, selected, manifest)) : [];
	const selectedErrors: string[] = [];
	manifest.cleanup_errors = [...preservedErrors];
	manifest.cleanup_notes = [];
	const closed: string[] = [];
	const host = deps.hostForManifest(manifest);
	const discoveryContext = host.createDiscoveryContext?.();
	for (const entry of selected) {
		if (entry.status === "closed" || entry.status === "planned") continue;
		try {
			checkAbort(signal);
			const caps = resolveRunnerCapabilities(entry);
			const attempt = !manifest.session_dir_removed ? attemptRecord(manifest, entry) : undefined;
			const ownsExecution = attempt && ownsLocalExecution(manifest, entry, attempt.key);
			if (ownsExecution) {
				const graceMs = manifest.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS;
				const stop = await stopLocalExecution(deps, manifest, entry, attempt.key, attempt.expected, graceMs);
				if (!stop.verifiedDead) {
					const reason = stop.reason!;
					if (!existsSync(resultPath(manifest.session_dir, attempt.key)) && !existsSync(dispositionPath(manifest.session_dir, attempt.key))) {
						atomicJson(
							dispositionPath(manifest.session_dir, attempt.key),
							dispositionRecord({ ...entry, attempt_id: attempt.attempt_id, task_id: manifest.task_id }, "needs_attention", reason, [], new Date(deps.now()).toISOString()),
						);
					}
					throw new Error(reason);
				}
			}
			const closeResult = (caps?.launch_mode ?? "host_terminal") === "host_terminal" ? await host.closeNode({
				run_id: manifest.task_id,
				node_id: entry.node_id,
				persona_name: entry.persona_name,
				// Host ownership references only represent agent and command terminals.
				kind: entry.kind === "delegate" ? undefined : entry.kind,
				instance_id: entry.instance_id,
				label: entry.label,
				tab_id: entry.tab_id,
				pane_id: entry.pane_id,
				terminal_id: entry.terminal_id,
				host_ref: entry.host_ref,
			}, signal, discoveryContext) : undefined;
			if (closeResult?.outcome === "already_gone") {
				manifest.cleanup_notes.push(closeResult.note);
			}
			entry.status = "closed";
			if (ownsExecution) {
				releaseOwnershipRecord(manifest, entry, new Date(deps.now()).toISOString(), true);
			}
			closed.push(entry.node_id);
			if (persist) deps.store.save(manifest);
		} catch (error) {
			selectedErrors.push(`${nodeLabel(entry)}: ${errorMessage(error)}`);
			manifest.cleanup_errors = [...preservedErrors, ...selectedErrors];
			if (automatic && persist) {
				manifest.status = "error";
				manifest.phase = "cleanup-incomplete";
				deps.store.save(manifest);
			}
		}
	}
	if (!manifest.session_dir_removed && manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (!loop.fallback?.instance_id) continue;
			if (subset && !selected.some(entry => entry.instance_id === loop.target || entry.instance_id === loop.reviewer)) continue;
			let esc: EscalationRecord | undefined;
			try {
				esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
			} catch (error) {
				selectedErrors.push(`${loop.fallback.instance_id}: ${errorMessage(error)}`);
				continue;
			}
			if (!esc || (!esc.host_ref && !esc.tab_id && !esc.pane_id && !esc.terminal_id)) continue;
			const targetEntry = manifest.pane_manifest.find(entry => entry.instance_id === loop.target);
			const fbTarget = targetEntry
				? syntheticFallbackLaunch(manifest.task_id, manifest.review_plan, targetEntry, loop, esc)
				: {
					run_id: manifest.task_id,
					node_id: loop.on_reject,
					persona_name: esc.fallback_persona,
					kind: "agent" as const,
					instance_id: esc.fallback_instance_id,
					label: `${manifest.task_id}:${esc.fallback_instance_id}`,
					tab_id: esc.tab_id,
					pane_id: esc.pane_id,
					terminal_id: esc.terminal_id,
					host_ref: esc.host_ref,
				};
			try {
				checkAbort(signal);
				const closeResult = await host.closeNode({
					run_id: manifest.task_id,
					node_id: fbTarget.node_id,
					persona_name: fbTarget.persona_name,
					kind: "agent",
					instance_id: fbTarget.instance_id,
					label: fbTarget.label,
					tab_id: esc.tab_id,
					pane_id: esc.pane_id,
					terminal_id: esc.terminal_id,
					host_ref: esc.host_ref,
				}, signal, discoveryContext);
				if (closeResult.outcome === "already_gone") {
					manifest.cleanup_notes.push(closeResult.note);
				}
			} catch (error) {
				selectedErrors.push(`${loop.on_reject} (${esc.fallback_persona}): ${errorMessage(error)}`);
			}
		}
	}
	if (!manifest.session_dir_removed) {
		let succRecords: ReturnType<typeof readNodeSuccessions> = [];
		try {
			succRecords = readNodeSuccessions(manifest.session_dir, manifest.task_id);
		} catch (error) {
			selectedErrors.push(`Node successions: ${errorMessage(error)}`);
		}
		for (const succ of succRecords) {
			if (subset && !selected.some(entry => entry.instance_id === succ.root_instance_id)) continue;
			if (!succ.host_ref && !succ.tab_id && !succ.pane_id && !succ.terminal_id) continue;
			try {
				checkAbort(signal);
				const closeResult = await host.closeNode({
					run_id: manifest.task_id,
					node_id: succ.node_id,
					persona_name: succ.successor_persona,
					kind: "agent",
					instance_id: succ.successor_instance_id,
					label: `${manifest.task_id}:${succ.successor_instance_id}`,
					tab_id: succ.tab_id,
					pane_id: succ.pane_id,
					terminal_id: succ.terminal_id,
					host_ref: succ.host_ref,
				}, signal, discoveryContext);
				if (closeResult.outcome === "already_gone") {
					manifest.cleanup_notes.push(closeResult.note);
				}
			} catch (error) {
				selectedErrors.push(`${succ.node_id} (${succ.successor_instance_id}): ${errorMessage(error)}`);
			}
		}
		for (const entry of manifest.pane_manifest) {
			if (subset && !selected.some(s => s.instance_id === entry.instance_id)) continue;
			if (!entry.model_ladder?.length) continue;
			if (!isLaunchOwnerAlive(manifest.session_dir, entry.instance_id)) {
				clearLaunchOwner(manifest.session_dir, entry.instance_id);
			}
		}
	}
	const allClosed = manifest.pane_manifest.every(entry => entry.status === "closed" || entry.status === "planned");
	if (!selectedErrors.length) {
		try {
			const fullClose = !subset && allClosed;
			const closedRoots = new Set(selected.filter(entry => entry.status === "closed").map(entry => entry.instance_id));
			const succRecords = !manifest.session_dir_removed ? readNodeSuccessions(manifest.session_dir, manifest.task_id) : [];
			const subsetInstanceIds = [...new Set([
				...closedRoots,
				...succRecords
					.filter(succ => closedRoots.has(succ.root_instance_id))
					.flatMap(succ => [succ.predecessor_instance_id, succ.successor_instance_id]),
			])];
			// Closure scopes reconciliation; the registry still checks the original writer's liveness.
			const kept = releaseCheckoutObservationRun({
				projectCwd: manifest.project_cwd, runId: manifest.task_id, sessionDir: manifest.session_dir,
				...(fullClose ? { releaseGroups: true, verifiedAllClosed: true } : { instanceIds: subsetInstanceIds }),
			});
			for (const hold of kept) {
				const note = formatKeptHoldNote(hold);
				if (!manifest.cleanup_notes.includes(note)) manifest.cleanup_notes.push(note);
			}
			if (!manifest.session_dir_removed) {
				for (const succ of succRecords) {
					if (succ.phase !== "uncertain" || succ.checkout_hold_settled) continue;
					if (!closedRoots.has(succ.root_instance_id)) continue;
					const stillHeld = kept.some(hold =>
						hold.instance_id === succ.predecessor_instance_id || hold.instance_id === succ.successor_instance_id);
					if (stillHeld) continue;
					if (!readyProcessStopped(manifest.session_dir, succ.predecessor_instance_id) || !readyProcessStopped(manifest.session_dir, succ.successor_instance_id)) continue;
					updateNodeSuccession(manifest.session_dir, manifest.task_id, succ.root_instance_id, succ.sequence, () => ({
						checkout_hold_settled: true,
					}));
				}
			}
		} catch (error) { selectedErrors.push(`Checkout observation cleanup failed: ${errorMessage(error)}`); }
	}
	manifest.cleanup_errors = [...preservedErrors, ...selectedErrors];
	if (persist) {
		if (allClosed && !manifest.cleanup_errors.length) { manifest.status = "cleaned"; manifest.phase = "cleaned"; }
		// A successful subset close leaves the run's status alone; preserved errors from unselected
		// entries stay in cleanup_errors while other nodes keep running and advancing.
		else if (subset && !selectedErrors.length) manifest.phase = "partially-cleaned";
		else { manifest.status = "error"; manifest.phase = "cleanup-incomplete"; }
	}
	return { closed };
}

function successionDeps(deps: RepairCleanupDeps) {
	return {
		store: deps.store,
		hostForManifest: (manifest: BootstrapManifest) => deps.hostForManifest(manifest),
		dispatcher: () => deps.dispatcher(),
		hostBackendOf,
		now: () => deps.now(),
		pollMs: deps.pollMs,
		extensionDir: deps.extensionDir,
		env: deps.env,
		home: deps.home,
	};
}

/** Read and, for an eligible run, advance committed successions/escalations or evaluate automatic cleanup under the run lock. */
export function statusWithCleanup(
	deps: RepairCleanupDeps,
	taskId: string,
	cwd?: string,
	onCleaned?: (status: RunStatus) => void,
	signal?: AbortSignal,
	allowMissingSessionForVisibility = false,
	options?: StatusOptions,
): RunStatus | Promise<RunStatus> {
	checkAbort(signal);
	const observed = allowMissingSessionForVisibility ? deps.readStatusForVisibility(taskId, cwd, options) : deps.readStatus(taskId, cwd, options);
	if (allowMissingSessionForVisibility && observed.manifest.session_dir_removed) return observed;
	if (isFactoryManagedRun(deps, taskId, cwd, observed.manifest)) return observed;
	const hasCommittedEscalation = needsAnySuccessionAdvance(observed.manifest) || needsAnyLadderAdvance(observed.manifest);
	if (!hasCommittedEscalation && !evaluateAutomaticCleanup(deps, observed).ready) return observed;
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, cwd, allowMissingSessionForVisibility);
		if (allowMissingSessionForVisibility && loaded.session_dir_removed) return readStatusWithStandaloneRepair(deps, observeManifest(deps, loaded), options);
		const manifest = reconcileRun(deps, loaded, true);
		const succDeps = successionDeps(deps);
		await advanceModelLadders(manifest, succDeps);
		await advanceAllSuccessions(succDeps, manifest, signal);
		await advanceModelLadders(manifest, succDeps);
		const status = readStatusWithStandaloneRepair(deps, manifest, options);
		if (!evaluateAutomaticCleanup(deps, status).ready) return status;

		// A decision already commits the loop. Fill in individual finalizations if its
		// agent exited during publication, before touching any Herdr resources.
		manifest.cleanup_trigger = "auto";
		manifest.cleanup_at ??= new Date(deps.now()).toISOString();
		manifest.phase = "auto-cleaning";
		deps.store.save(manifest);
		try {
			if (manifest.review_plan) finishReviewFinalizations(manifest.session_dir, taskId, manifest.review_plan, manifest.topology, manifest.version);
		} catch (error) {
			manifest.cleanup_errors = [errorMessage(error)];
			manifest.status = "error";
			manifest.phase = "cleanup-incomplete";
			deps.store.save(manifest);
			return readStatusWithStandaloneRepair(deps, manifest, options);
		}
		await closeOwnedEntries(deps, manifest, manifest.pane_manifest, false, signal);
		deps.store.save(manifest);
		const cleaned = readStatusWithStandaloneRepair(deps, manifest, options);
		if (manifest.status === "cleaned") onCleaned?.(cleaned);
		return cleaned;
	}, undefined, signal);
}

/**
 * Polls leave the checkout alone, so the result a wait returns gets the assessment once, here. Only the assessed
 * fields are copied over: what settled the wait stays as it was observed.
 */
function withCheckoutAssessment(deps: RepairCleanupDeps, status: RunStatus, taskId: string, cwd: string | undefined, allowMissingSessionForVisibility: boolean): RunStatus {
	const options: StatusOptions = { assessCheckout: true };
	const assessed = allowMissingSessionForVisibility ? deps.readStatusForVisibility(taskId, cwd, options) : deps.readStatus(taskId, cwd, options);
	const byInstance = new Map(assessed.agents.map(agent => [agent.instance_id, agent]));
	return {
		...status,
		agents: status.agents.map(agent => {
			const { verification, evidence, risk_lane } = byInstance.get(agent.instance_id) ?? {};
			return { ...agent, ...(verification ? { verification } : {}), ...(evidence ? { evidence } : {}), ...(risk_lane ? { risk_lane } : {}) };
		}),
	};
}

/**
 * Block until the run settles (no pending agents), needs attention (any worker or delivery error,
 * a failed or cleaned run), or the wait expires. Replaces turn-by-turn polling by the dispatcher.
 */
export async function waitForStatus(
	deps: RepairCleanupDeps,
	maxWaitMs: number,
	taskId: string,
	waitMs: number,
	cwd?: string,
	signal?: AbortSignal,
	allowMissingSessionForVisibility = false,
	options?: StatusOptions,
): Promise<RunStatus & { timed_out: boolean }> {
	if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > maxWaitMs) throw new Error(`wait_ms must be an integer between 0 and ${maxWaitMs}`);
	checkAbort(signal);
	const deadline = deps.now() + waitMs;
	const wallDeadline = Date.now() + waitMs;
	let settleHoldDeadline: number | undefined;
	let settleHoldWallDeadline: number | undefined;
	for (;;) {
		const managed = isFactoryManagedRun(deps, taskId, cwd);
		let status = managed
			? (allowMissingSessionForVisibility ? deps.readStatusForVisibility(taskId, cwd) : deps.readStatus(taskId, cwd))
			: await statusWithCleanup(deps, taskId, cwd, undefined, signal, allowMissingSessionForVisibility);
		const expired = managed ? [] : status.agents.filter(agent => agent.execution === "running" && agent.deadline_exceeded && !agent.cancelling);
		if (expired.length) {
			for (const agent of expired) {
				await cancel(deps, taskId, {
					agents: [agent.node_id],
					reason: `Task duration deadline exceeded (${agent.task_timeout_ms}ms)`,
					cwd,
					signal,
				});
			}
			status = await statusWithCleanup(deps, taskId, cwd, undefined, signal, allowMissingSessionForVisibility);
		}
		const baseSettled = !status.pending.length || status.worker_errors.length > 0 || status.delivery_errors.length > 0
			|| status.manifest.status === "error" || status.manifest.status === "cleaned" || !!status.manifest.session_dir_removed;
		const autoCleanupEval = !managed && !status.pending.length && status.worker_errors.length === 0 && status.delivery_errors.length === 0
			&& status.manifest.status === "applied" && status.outcome.state === "succeeded"
			&& status.manifest.cleanup_policy?.mode === "on_success"
			? evaluateAutomaticCleanup(deps, status)
			: undefined;
		const now = deps.now();
		const wallNow = Date.now();
		let waitingForAutoCleanup = Boolean(autoCleanupEval && !autoCleanupEval.ready && autoCleanupEval.transientWait && waitMs > 0);
		if (waitingForAutoCleanup && autoCleanupEval?.settleRemainingMs !== undefined) {
			if (settleHoldDeadline === undefined) {
				settleHoldDeadline = now + autoCleanupEval.settleRemainingMs + CLEANUP_SETTLE_HOLD_SLACK_MS;
				settleHoldWallDeadline = wallNow + autoCleanupEval.settleRemainingMs + CLEANUP_SETTLE_HOLD_SLACK_MS;
			}
			if (
				(settleHoldDeadline < deadline && now >= settleHoldDeadline)
				|| (settleHoldWallDeadline !== undefined && settleHoldWallDeadline < wallDeadline && wallNow >= settleHoldWallDeadline)
			) {
				waitingForAutoCleanup = false;
			}
		}
		const settled = baseSettled && !waitingForAutoCleanup;
		const effectiveDeadline = waitingForAutoCleanup && settleHoldDeadline !== undefined ? Math.min(deadline, settleHoldDeadline) : deadline;
		const effectiveWallDeadline = waitingForAutoCleanup && settleHoldWallDeadline !== undefined ? Math.min(wallDeadline, settleHoldWallDeadline) : wallDeadline;
		const remaining = Math.min(effectiveDeadline - now, effectiveWallDeadline - wallNow);
		if (settled || remaining <= 0) {
			const result = options?.assessCheckout ? withCheckoutAssessment(deps, status, taskId, cwd, allowMissingSessionForVisibility) : status;
			return { ...result, timed_out: !settled };
		}
		const pollInterval = deps.statusPollMs ?? 1000;
		const sleepMs = autoCleanupEval?.settleRemainingMs !== undefined
			? Math.min(pollInterval, remaining, Math.max(1, autoCleanupEval.settleRemainingMs))
			: Math.min(pollInterval, remaining);
		await delay(sleepMs, signal);
	}
}

export interface AutoReportResult {
	report_json: string;
	already_existed: boolean;
	existing_report_fresh?: boolean;
	existing_report_md?: boolean;
	results: ReportEntry[];
	report_error?: string;
	node_counts?: NodeAttemptCount[];
	node_counts_error?: string;
	learned_constraints?: LearnedConstraintsSummary;
	factory_knowledge?: FactoryKnowledgeSummary;
	steering?: SteeringProjection;
}

export async function autoReport(
	deps: RepairCleanupDeps,
	taskId: string,
	cwd?: string,
	signal?: AbortSignal,
): Promise<AutoReportResult | undefined> {
	assertDirectRunMutationAllowed(deps, taskId, "bootstrap_report", cwd);
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		reconcileRun(deps, deps.store.load(taskId, cwd, true), true);
		const status = deps.readStatus(taskId, cwd, { assessCheckout: true });
		if (
			status.manifest.session_dir_removed
			|| !status.outcome.terminal
			|| status.outcome.state === "needs_attention"
			|| status.pending.length > 0
			|| status.delivery_errors.length > 0
			|| status.worker_errors.length > 0
			|| status.manifest.status === "error"
			|| (status.manifest.cleanup_errors?.length ?? 0) > 0
		) {
			return undefined;
		}
		const nodeCounts = readNodeAttemptCounts(status.manifest);
		const learnedConstraints = status.manifest.learned_constraints
			? { digest: status.manifest.learned_constraints.digest, used_ids: [...status.manifest.learned_constraints.used_ids] }
			: undefined;
		const factoryKnowledge = status.manifest.factory_knowledge
			? { digest: status.manifest.factory_knowledge.digest, topic_ids: [...status.manifest.factory_knowledge.topic_ids] }
			: undefined;
		const jsonPath = join(status.manifest.session_dir, "report.json");
		const mdPath = join(status.manifest.session_dir, "report.md");
		let existedBefore = false;
		try {
			existedBefore = pathEntryExists(jsonPath);
			if (existedBefore) {
				const raw = readRegularJsonNoSymlink<unknown>(jsonPath, "report.json");
				let existingResults: ReportEntry[];
				let existingNotice: string | undefined;
				if (Array.isArray(raw)) {
					existingResults = raw as ReportEntry[];
				} else if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && Array.isArray((raw as Record<string, unknown>).results)) {
					existingResults = (raw as Record<string, unknown>).results as ReportEntry[];
					existingNotice = typeof (raw as Record<string, unknown>).node_counts_error === "string"
						? (raw as Record<string, unknown>).node_counts_error as string
						: undefined;
				} else {
					throw new Error(`Existing report.json is malformed: ${jsonPath}`);
				}
				const notice = existingNotice ? { node_counts_error: existingNotice } : nodeCounts.error ? { node_counts_error: nodeCounts.error } : {};
				let existingReportFresh = false;
				const existingReportMd = pathEntryExists(mdPath);
				try {
					const expectedCollected = assembleReportEntries(status, undefined);
					const expected = nodeCounts.error ? { results: expectedCollected, node_counts_error: nodeCounts.error } : expectedCollected;
					// Only claim freshness when report.json exactly matches the current assembled report.
					existingReportFresh = canonicalJson(raw) === canonicalJson(JSON.parse(JSON.stringify(expected)));
				} catch {
					existingReportFresh = false;
				}
				return {
					report_json: jsonPath,
					already_existed: true,
					existing_report_fresh: existingReportFresh,
					...(existingReportMd ? { existing_report_md: true } : {}),
					results: existingResults,
					...(nodeCounts.counts ? { node_counts: nodeCounts.counts } : {}),
					...notice,
					...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}),
					...(factoryKnowledge ? { factory_knowledge: factoryKnowledge } : {}),
					...(status.steering ? { steering: status.steering } : {}),
				};
			}
			const collected = assembleReportEntries(status, undefined);
			const notice = nodeCounts.error ? { node_counts_error: nodeCounts.error } : {};
			atomicJson(jsonPath, nodeCounts.error ? { results: collected, ...notice } : collected);
			return {
				report_json: jsonPath,
				already_existed: false,
				results: collected,
				...(nodeCounts.counts ? { node_counts: nodeCounts.counts } : {}),
				...notice,
				...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}),
				...(factoryKnowledge ? { factory_knowledge: factoryKnowledge } : {}),
				...(status.steering ? { steering: status.steering } : {}),
			};
		} catch (error) {
			const notice = nodeCounts.error ? { node_counts_error: nodeCounts.error } : {};
			return {
				report_json: jsonPath,
				already_existed: existedBefore,
				results: [],
				report_error: errorMessage(error),
				...(nodeCounts.counts ? { node_counts: nodeCounts.counts } : {}),
				...notice,
				...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}),
				...(factoryKnowledge ? { factory_knowledge: factoryKnowledge } : {}),
			};
		}
	}, undefined, signal);
}

export async function report(
	deps: RepairCleanupDeps,
	taskId: string,
	results: Array<Omit<BootstrapResult, "agent_name"> & { agent_name?: string }> | undefined,
	markdown: boolean,
	render: (results: ReportEntry[], nodeCounts?: NodeAttemptCount[], nodeCountsError?: string, learnedConstraints?: LearnedConstraintsSummary, steering?: SteeringProjection, factoryKnowledge?: FactoryKnowledgeSummary) => string,
	cwd?: string,
	signal?: AbortSignal,
): Promise<{ report_json: string; report_md?: string; results: ReportEntry[]; node_counts?: NodeAttemptCount[]; node_counts_error?: string; learned_constraints?: LearnedConstraintsSummary; factory_knowledge?: FactoryKnowledgeSummary; steering?: SteeringProjection }> {
	assertDirectRunMutationAllowed(deps, taskId, "bootstrap_report", cwd);
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		reconcileRun(deps, deps.store.load(taskId, cwd, true), true);
		const status = deps.readStatus(taskId, cwd, { assessCheckout: true });
		if (status.manifest.session_dir_removed) throw new Error(status.manifest.session_files_deleted ? "Session files were explicitly deleted; reports can no longer be written" : "Session files are unavailable (the project directory is missing); reports cannot be written");
		if (!results && (status.pending.length || status.delivery_errors.length || status.worker_errors.length) && !reportHasOnlyModelFailuresOutstanding(status)) throw new Error(`Run is not complete. Pending: ${status.pending.join(", ") || "none"}. Delivery errors: ${status.delivery_errors.join("; ") || "none"}. Worker errors: ${status.worker_errors.join("; ") || "none"}`);
		const nodeCounts = readNodeAttemptCounts(status.manifest);
		const learnedConstraints = status.manifest.learned_constraints
			? { digest: status.manifest.learned_constraints.digest, used_ids: [...status.manifest.learned_constraints.used_ids] }
			: undefined;
		const factoryKnowledge = status.manifest.factory_knowledge
			? { digest: status.manifest.factory_knowledge.digest, topic_ids: [...status.manifest.factory_knowledge.topic_ids] }
			: undefined;
		const collected = assembleReportEntries(status, results);
		const json = join(status.manifest.session_dir, "report.json");
		const notice = nodeCounts.error ? { node_counts_error: nodeCounts.error } : {};
		// Preserve the historical array format for reports that could already be saved.
		atomicJson(json, nodeCounts.error ? { results: collected, ...notice } : collected);
		const mdPath = join(status.manifest.session_dir, "report.md");
		// Never leave a Markdown report that disagrees with the new report.json.
		if (markdown) atomicText(mdPath, render(collected, nodeCounts.counts, nodeCounts.error, learnedConstraints, status.steering, factoryKnowledge)); else rmSync(mdPath, { force: true });
		return { report_json: json, report_md: markdown ? mdPath : undefined, results: collected, ...(nodeCounts.counts ? { node_counts: nodeCounts.counts } : {}), ...notice, ...(learnedConstraints ? { learned_constraints: learnedConstraints } : {}), ...(factoryKnowledge ? { factory_knowledge: factoryKnowledge } : {}), ...(status.steering ? { steering: status.steering } : {}) };
	}, undefined, signal);
}

/** Factory operation boundary only: redeliver one demonstrably unclaimed handoff of a factory-managed run. The gate rechecks factory authority under the run lock. */
export async function retryFactoryDelivery(
	deps: RepairCleanupDeps,
	taskId: string,
	request: { agent: string; source?: string },
	options: RecoveryDeps & { cwd: string },
	gate: () => void,
): Promise<RecoveryReport> {
	if (!isFactoryManagedRun(deps, taskId, options.cwd)) throw new Error("Factory redelivery requires a factory-managed run");
	return recover(deps, taskId, { action: "retry_delivery", ...request }, options, gate);
}

function boundFactoryReviewPlanError(manifest: BootstrapManifest): string | undefined {
	if (!manifest.factory_managed) return undefined;
	try {
		verifyManagedBoundReviewPlan(manifest.factory_managed, manifest.task_id, manifest.review_plan, manifest.pane_manifest);
		if (!manifest.session_dir_removed) {
			const localPath = join(manifest.session_dir, "manifest.json");
			if (existsSync(localPath)) {
				const local = readRegularJsonNoSymlink<BootstrapManifest>(localPath, "run manifest.json");
				verifyManagedBoundReviewPlan(manifest.factory_managed, manifest.task_id, local.review_plan, local.pane_manifest);
			}
		}
		return undefined;
	} catch (error) {
		return errorMessage(error);
	}
}

/** Inspect (read-only) or repair the delivery of chain handoffs from saved evidence; see recovery.ts. Repair holds the run lock, so it is serialized with launch, report and cleanup. */
export async function recover(
	deps: RepairCleanupDeps,
	taskId: string,
	request: RecoveryRequest,
	options: RecoveryDeps & { cwd?: string } = {},
	factoryGate?: () => void,
): Promise<RecoveryReport> {
	const select = (manifest: BootstrapManifest): AgentLaunch[] => {
		if (manifest.session_dir_removed) throw new Error("Session files are unavailable; handoff recovery needs them");
		if (manifest.topology !== "chain" && manifest.topology !== "graph") throw new Error("Only a chain or graph has handoffs to recover");
		if (request.agent === undefined) return manifest.pane_manifest;
		const found = selectAgents(manifest.pane_manifest, request.agent);
		if (!found.length) throw new Error(`Unknown agent for this bootstrap run: ${request.agent}`);
		return found;
	};
	if (request.action === "inspect") {
		assertSafeManagedFallbackManifest(deps, taskId, options.cwd);
		const manifest = observeManifest(deps, deps.store.load(taskId, options.cwd, true));
		return inspectRun(manifest, select(manifest), Date.now(), boundFactoryReviewPlanError(manifest));
	}
	if (request.action !== "retry_delivery") throw new Error('action must be "inspect" or "retry_delivery"');
	if (!factoryGate) assertDirectRunMutationAllowed(deps, taskId, "bootstrap_recover retry_delivery", options.cwd);
	if (request.agent === undefined) throw new Error("retry_delivery needs agent: the successor node whose inbound handoff to repair");
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, options.cwd, true);
		// Factory authority never repairs or resumes the run: it reads it as observed and redelivers only the one handoff.
		const manifest = factoryGate ? observeManifest(deps, loaded) : reconcileRun(deps, loaded, true);
		factoryGate?.();
		const boundError = boundFactoryReviewPlanError(manifest);
		if (boundError) {
			return {
				task_id: taskId,
				action: "retry_delivery",
				assessments: [],
				record_errors: [boundError],
				refused: `${boundError}. Nothing was sent`,
				next_steps: [`Inspect the bound factory version and run manifest before deciding on a new run.`],
			};
		}
		const recordProblems = new Map<string, string>();
		const edges = chainEdges(manifest, select(manifest), recordProblems);
		if (recordProblems.size) return {
			task_id: taskId, action: "retry_delivery", assessments: [], record_errors: [...recordProblems.values()],
			refused: "Review handoff evidence is unusable. Nothing was sent", next_steps: [],
		};
		if (!edges.length) throw new Error(`${request.agent} has no inbound handoff (it is the first step). To repair delivery from a node, name its successor`);
		if (manifest.review_plan) {
			const matching = edges.filter(({ source }) => request.source === undefined || source.node_id === request.source || source.instance_id === request.source);
			if (!matching.length) {
				const choices = [...new Set(edges.map(e => e.source.node_id))].join(", ");
				throw new Error(`${request.source} is not an inbound edge of ${request.agent}${choices ? ` (choices: ${choices})` : ""}`);
			}
			matching.sort((a, b) => attemptNumber(b.destination.attempt_id) - attemptNumber(a.destination.attempt_id));
			const newestAttempt = attemptNumber(matching[0].destination.attempt_id);
			const atNewest = matching.filter(e => attemptNumber(e.destination.attempt_id) === newestAttempt);
			if (request.source === undefined && inboundEdgesOf(matching[0].destination).length > 1 && newestAttempt === 1) {
				const choices = inboundEdgesOf(matching[0].destination)
					.map(id => manifest.pane_manifest.find(entry => entry.instance_id === id)?.node_id ?? id)
					.join(", ");
				throw new Error(`${request.agent} is a join with multiple inbound edges (${choices}); pass source to name which inbound handoff to repair`);
			}
			if (request.source !== undefined && new Set(atNewest.map(e => e.source.instance_id)).size > 1) {
				throw new Error(`Ambiguous source ${request.source} for ${request.agent}; name an instance_id`);
			}
			const succMatches = matching.filter(e => e.succession !== undefined);
			const unclaimedFeedback = request.source === undefined && succMatches.length
				? atNewest.filter(e =>
					e.succession === undefined &&
					attemptNumber(e.destination.attempt_id) > 1 &&
					!existsSync(handoffClaimPath(manifest.session_dir, attemptKey(manifest.review_plan, e.destination.instance_id, attemptNumber(e.destination.attempt_id)), e.source.instance_id)))
				: [];
			const newest = unclaimedFeedback.length
				? unclaimedFeedback.at(-1)!
				: (request.source === undefined && succMatches.length)
					? succMatches.at(-1)!
					: atNewest[0];
			const host = deps.hostForManifest(manifest);
			const paneWake = options.paneWake ?? (req => host.sendWakeUp(req));
			return retryDelivery(manifest, newest.source, newest.destination, { ...options, paneWake, senderSession: options.senderSession ?? deps.dispatcher()?.session_id }, newest.succession, newest.escalationFailure);
		}

		let edge = edges[0];
		const successionEdges = edges.filter(e => e.succession !== undefined);
		if (successionEdges.length && request.source === undefined) {
			edge = successionEdges.at(-1)!;
		} else if (edges.length > 1) {
			if (request.source === undefined) {
				const choices = edges.map(e => e.source.node_id).join(", ");
				throw new Error(`${request.agent} is a join with multiple inbound edges (${choices}); pass source to name which inbound handoff to repair`);
			}
			const matches = edges.filter(e => e.source.node_id === request.source || e.source.instance_id === request.source);
			if (!matches.length) {
				const choices = edges.map(e => e.source.node_id).join(", ");
				throw new Error(`${request.source} is not an inbound edge of ${request.agent} (choices: ${choices})`);
			}
			if (matches.length > 1) {
				throw new Error(`Ambiguous source ${request.source} for ${request.agent}; name an instance_id`);
			}
			edge = matches[0];
		} else if (request.source !== undefined) {
			if (edge.source.node_id !== request.source && edge.source.instance_id !== request.source) {
				throw new Error(`${request.source} is not an inbound edge of ${request.agent} (inbound edge: ${edge.source.node_id})`);
			}
		}
		// The successor accepts a re-send only from the Coms session recorded for it, which is this dispatcher's own.
		const host = deps.hostForManifest(manifest);
		const paneWake = options.paneWake ?? (req => host.sendWakeUp(req));
		return retryDelivery(manifest, edge.source, edge.destination, { ...options, paneWake, senderSession: options.senderSession ?? deps.dispatcher()?.session_id }, edge.succession, edge.escalationFailure);
	}, undefined, options.signal);
}

/** Propagate `blocked` dispositions to followers whose inbound edge is terminal and unacceptable (without overwriting existing results/dispositions). */
function propagateBlockedChain(manifest: BootstrapManifest, targetedInstances: Set<string>, nowIso: string, problems: Map<string, string>): void {
	if (manifest.session_dir_removed) return;
	const byInstance = new Map(manifest.pane_manifest.map(entry => [entry.instance_id, entry]));
	for (let pass = 0; pass < manifest.pane_manifest.length; pass++) {
		let changed = false;
		for (const entry of manifest.pane_manifest) {
			if (targetedInstances.has(entry.instance_id)) continue;
			const attempt = readAttemptForCancel(manifest, entry, problems);
			if (!attempt) continue;
			const { current, key: activeKey, attempt_id: activeAttempt, instance_id: activeInstanceId } = attempt;
			let key = activeKey;
			let attempt_id = activeAttempt;
			let entryInstanceId = activeInstanceId;
			let inbound = current?.source ? [current.source] : inboundEdgesOf(entry);
			const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
			const forward = byInstance.get(inboundEdgesOf(entry)[0]);
			let pairedForward: ReturnType<typeof attemptRecord> | undefined;
			if (current && loop && entry.instance_id !== loop.target && forward && loop.members.includes(forward.instance_id)) {
				let sourceIteration: number | undefined;
				if (forward.instance_id === loop.target) {
					const { session_dir: dir, task_id: run } = manifest;
					try {
						// A terminal builder may not appear in the legacy scan of successive handoff claims.
						const maxIteration = loop.fallback?.instance_id
							? fallbackMaxReviewAttempt(loop, readEscalation(dir, run, loop))
							: loop.max_revisions + 1;
						for (const iteration of [current.number + 1, current.number]) {
							if (iteration > maxIteration) continue;
							const assigned = reviewedBuilderAttempt(dir, run, loop, iteration);
							const prior = !assigned && iteration > 1 ? reviewedBuilderAttempt(dir, run, loop, iteration - 1) : undefined;
							const number = assigned?.attempt ?? (prior ? prior.attempt + 1 : undefined);
							if (number === undefined || number === iteration || (!assigned && !attemptAuthorized(dir, run, loop, forward.instance_id, number))) continue;
							if (reviewIterationForBuilder(dir, run, loop, { instance: forward.instance_id, attempt: number }) !== iteration) continue;
							const record = attemptRecord(manifest, forward, number);
							if (existsSync(resultPath(dir, record.key)) || existsSync(dispositionPath(dir, record.key))) {
								pairedForward = record;
								sourceIteration = iteration;
								break;
							}
						}
						if (!pairedForward) {
							const sourceAttempt = readAttemptForCancel(manifest, forward, problems)?.current?.number;
							if (sourceAttempt !== undefined) sourceIteration = reviewIterationForBuilder(dir, run, loop, { instance: forward.instance_id, attempt: sourceAttempt });
						}
					} catch (error) {
						problems.set(forward.instance_id, `${nodeLabel(forward)}: ${errorMessage(error)}`);
						continue;
					}
				} else {
					sourceIteration = readAttemptForCancel(manifest, forward, problems)?.current?.number;
				}
				if (sourceIteration === current.number + 1) {
					// A parked follower's previous result belongs to the previous iteration. Its next attempt can be blocked
					// before it has a handoff to claim, if the source of that attempt already failed or was cancelled.
					const resolvedEntry = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, sourceIteration, Boolean(manifest.review_plan));
					entryInstanceId = resolvedEntry.instance_id;
					key = resolvedEntry.key;
					attempt_id = manifest.review_plan ? resolvedEntry.attempt_id : attempt_id;
					inbound = [forward.instance_id];
				}
			}
			if (!inbound.length) continue;
			if (existsSync(resultPath(manifest.session_dir, key)) || existsSync(dispositionPath(manifest.session_dir, key))) continue;
			const claimFile = inbound.length > 1
				? handoffClaimPath(manifest.session_dir, key)
				: handoffClaimPath(manifest.session_dir, key, (manifest.topology === "graph" || manifest.review_plan) ? inbound[0] : undefined);
			if (existsSync(claimFile)) continue;
			const policy = inbound.length > 1
				? effectiveDependencyPolicy(entry.join_policy, dependencyPolicyOf(entry, true))
				: dependencyPolicyOf(entry, true)!;
			const reasons: string[] = [];
			const causes: CauseRef[] = [];
			const seenCause = new Set<string>();
			for (const sourceId of inbound) {
				const pred = byInstance.get(sourceId);
				if (!pred) continue;
				let predExec: { state: ExecutionState; causes: CauseRef[]; reason?: string } | undefined;
				const predRecord = pred === forward && pairedForward ? pairedForward : readAttemptForCancel(manifest, pred, problems);
				if (!predRecord) continue;
				let predKey = predRecord.key;
				let predExpected = predRecord.expected;
				let ladderWaiting = false;
				let ladderFinal: ReturnType<typeof readLadderFinal>;
				if (pred.model_ladder?.length) {
					const speaker = resolveLadderNodeSpeaker(manifest.session_dir, manifest.task_id, pred.instance_id);
					if (speaker.state === "done") {
						ladderFinal = speaker.final;
						predKey = speaker.final.last_key;
						predExpected = {
							...expectationFor(manifest, pred),
							instance_id: speaker.final.last_instance_id,
							attempt_id: manifest.review_plan
								? speaker.final.last_attempt_id
								: (speaker.final.last_instance_id === pred.instance_id ? pred.attempt_id : speaker.final.last_attempt_id),
						};
					} else if (speaker.state === "waiting") {
						ladderWaiting = true;
						if (!manifest.review_plan && speaker.active_instance_id !== pred.instance_id) {
							predKey = speaker.active_instance_id;
							predExpected = {
								...expectationFor(manifest, pred),
								instance_id: speaker.active_instance_id,
								attempt_id: speaker.active_attempt_id ?? pred.attempt_id,
							};
						}
					}
				}
				const predDispPath = dispositionPath(manifest.session_dir, predKey);
				const predResPath = resultPath(manifest.session_dir, predKey);
				if (existsSync(predResPath)) {
					try {
						const comp = parseCompletion(readJson<unknown>(predResPath), predExpected);
						const reviewLoop = reviewLoopFor(manifest.review_plan, pred.instance_id);
						const cancelledDisp = reviewLoop && readCancelledRejection(manifest, pred, reviewLoop, predKey, comp.result);
						if (cancelledDisp) {
							predExec = cancelledDisp;
						} else if (ladderWaiting) {
							continue;
						} else if (reviewLoop && reviewLoop.reviewer === pred.instance_id && !reviewLoop.members.includes(entry.instance_id)) {
							const finalization = readFinalization(manifest.session_dir, manifest.task_id, reviewLoop, pred.instance_id, manifest.topology, manifest.version);
							if (!finalization) {
								const verdict = reviewVerdict(reviewLoop, comp.result);
								if (verdict === "reject") continue;
							}
							const baseExec = { ...executionFromResult(comp.result.status), reason: comp.result.summary };
							const closedEdge = blockedReviewForwardEdge(reviewLoop, finalization, pred.node_id, baseExec, comp.result);
							if (closedEdge) {
								reasons.push(closedEdge.reason);
								for (const cause of closedEdge.causes) {
									const causeKey = `${cause.node_id}/${cause.state}/${cause.check?.name ?? ""}`;
									if (!seenCause.has(causeKey)) { seenCause.add(causeKey); causes.push(cause); }
								}
								continue;
							}
							predExec = baseExec;
						} else {
							predExec = { ...executionFromResult(comp.result.status), reason: comp.result.summary };
						}
					} catch { continue; }
				} else if (existsSync(predDispPath)) {
					try {
						const disp = parseDisposition(readJson<unknown>(predDispPath), predExpected);
						if (ladderWaiting) {
							if (disp.state !== "cancelled" && disp.state !== "blocked") continue;
							if (disp.state === "cancelled" && readNodeCancelCause(
								manifest.session_dir,
								manifest.task_id,
								disp.identity.node_id,
								disp.identity.persona_name,
								disp.identity.instance_id,
							).isTimeout) continue;
						}
						predExec = { state: disp.state, causes: disp.causes, reason: disp.reason };
					} catch { continue; }
				} else if (ladderFinal) {
					const mapped: ExecutionState | undefined = ladderFinal.final_outcome === "cancelled" ? "cancelled"
						: ladderFinal.final_outcome === "blocked" ? "blocked"
						: ladderFinal.final_outcome === "failure" || ladderFinal.final_outcome === "exhausted" ? "failed"
						: undefined;
					if (mapped) predExec = { state: mapped, causes: [{ node_id: pred.node_id, state: mapped, reason: ladderFinal.reason }], reason: ladderFinal.reason };
				} else if (ladderWaiting) {
					continue;
				}
				if (!predExec) continue;
				const decision = decideAdmission({ policy, predecessor: { node_id: pred.node_id, execution: predExec }, checks: [] });
				if (!decision.admit && decision.outcome === "blocked") {
					reasons.push(decision.reason);
					for (const cause of decision.causes) {
						const key = `${cause.node_id}/${cause.state}/${cause.check?.name ?? ""}`;
						if (!seenCause.has(key)) { seenCause.add(key); causes.push(cause); }
					}
				}
			}
			if (reasons.length > 0) {
				const path = dispositionPath(manifest.session_dir, key);
				const record = dispositionRecord({ ...entry, instance_id: entryInstanceId, attempt_id, task_id: manifest.task_id }, "blocked", reasons.join("; "), causes, nowIso);
				if (manifest.review_plan) {
					const wrote = publishExclusive(path, JSON.stringify(record, null, 2) + "\n");
					if (wrote) {
						changed = true;
						if (loop) {
							try {
								settleReviewFailure({
									...entry, instance_id: entryInstanceId, attempt_id, task_id: manifest.task_id,
									session_dir: manifest.session_dir, review_plan: manifest.review_plan, roster: manifest.pane_manifest, factory_managed: manifest.factory_managed,
								}, { state: "blocked", causes, reason: reasons.join("; ") });
							} catch (error) {
								problems.set(entry.instance_id, `${nodeLabel(entry)}: ${errorMessage(error)}`);
							}
						}
					}
				} else {
					atomicJson(path, record);
					changed = true;
				}
			}
		}
		if (!changed) break;
	}
}

/**
 * Cancel a whole run or selected nodes without closing tabs or deleting session files.
 * Persists durable cancellation intent before signalling workers. After the grace period,
 * `force_close: true` closes verified owned tabs/panes for the cancelled nodes.
 */
export function persistPreReleaseCancel(
	manifest: BootstrapManifest,
	reason: string,
	scope: "run" | "node",
	entries: AgentLaunch[],
	nowIso: string,
	graceMs: number,
	writeDispositions: boolean,
	problems: Map<string, string>,
): void {
	if (scope === "run") {
		writeRunCancelRecord(manifest.session_dir, { run_id: manifest.task_id, reason, requestedAt: nowIso, graceMs });
		if (!existsSync(join(manifest.session_dir, "release.json"))) {
			try { atomicJson(join(manifest.session_dir, "abort.json"), { task_id: manifest.task_id, token: manifest.token, error: reason }); } catch { /* best effort */ }
		}
	}
	for (const entry of entries) {
		const attempt = readAttemptForCancel(manifest, entry, problems);
		if (!attempt) continue;
		const { key, attempt_id } = attempt;
		writeCancelRecord(manifest.session_dir, { identity: cancelIdentity(manifest, entry), scope, reason, requestedAt: nowIso, graceMs });
		if (writeDispositions && !existsSync(dispositionPath(manifest.session_dir, key))) {
			atomicJson(dispositionPath(manifest.session_dir, key), dispositionRecord({ ...entry, attempt_id, task_id: manifest.task_id }, "cancelled", reason, [], nowIso));
			releaseOwnershipRecord(manifest, entry, nowIso);
		}
	}
}

function activeLadderSuccessor(manifest: BootstrapManifest, entry: AgentLaunch): {
	launch: AgentLaunch;
	key: string;
	record: ReturnType<typeof readNodeSuccessions>[number];
} | undefined {
	if (!entry.model_ladder?.length || manifest.session_dir_removed) return undefined;
	const speaker = resolveLadderNodeSpeaker(manifest.session_dir, manifest.task_id, entry.instance_id);
	if (speaker.state !== "waiting" || speaker.active_instance_id === entry.instance_id) return undefined;
	const rec = speaker.chain.at(-1);
	if (!rec || rec.successor_instance_id !== speaker.active_instance_id) return undefined;
	let attemptId = rec.successor_attempt_id;
	let key = successionOutcomeKey(rec, Boolean(manifest.review_plan));
	if (manifest.review_plan) {
		const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
		if (loop) {
			try {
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
				const last = collected.attempts.at(-1);
				const defaultSource = loop.target === entry.instance_id ? loop.reviewer : inboundEdgesOf(entry)[0];
				const esc = loop.fallback?.instance_id ? readEscalation(manifest.session_dir, manifest.task_id, loop) : undefined;
				const sourceForAttempt = (n: number): string | undefined =>
					loop.reviewer === entry.instance_id && loop.fallback?.instance_id &&
					n >= (esc?.fallback_attempt ?? fallbackAttemptNumber(loop)) &&
					n <= fallbackMaxReviewAttempt(loop, esc)
						? loop.fallback.instance_id
						: defaultSource;
				const activeClaimed = defaultSource && activeClaimedRevisionAttempt(
					manifest.session_dir,
					sourceForAttempt,
					rec.successor_instance_id,
					last?.instance_id === rec.successor_instance_id ? last.attempt : attemptNumber(rec.successor_attempt_id),
				);
				const currentNum = activeClaimed ?? (last?.instance_id === rec.successor_instance_id ? last.attempt : undefined);
				if (currentNum !== undefined) {
					attemptId = `${rec.successor_instance_id}.${currentNum}`;
					key = attemptId;
				}
			} catch { /* fall back to succession record's first attempt */ }
		}
	}
	const launch: AgentLaunch = {
		...entry,
		instance_id: rec.successor_instance_id,
		persona_name: rec.successor_persona,
		attempt_id: attemptId,
		label: `${manifest.task_id}:${rec.successor_instance_id}`,
		...(rec.tab_id !== undefined ? { tab_id: rec.tab_id } : { tab_id: undefined }),
		...(rec.pane_id !== undefined ? { pane_id: rec.pane_id } : { pane_id: undefined }),
		...(rec.terminal_id !== undefined ? { terminal_id: rec.terminal_id } : { terminal_id: undefined }),
		...(rec.host_ref !== undefined ? { host_ref: rec.host_ref } : { host_ref: undefined }),
		status: "ready",
	};
	return { launch, key, record: rec };
}

function validateForceCloseGrace(manifest: BootstrapManifest, selected: AgentLaunch[], available: boolean, nowMs: number, problems: Map<string, string>): void {
	for (const entry of selected) {
		const activeSucc = available ? activeLadderSuccessor(manifest, entry) : undefined;
		if (activeSucc) {
			const succKey = activeSucc.key;
			const succExpected = { ...expectationFor(manifest, entry), instance_id: activeSucc.launch.instance_id, persona_name: activeSucc.launch.persona_name, attempt_id: activeSucc.launch.attempt_id };
			if (!existsSync(resultPath(manifest.session_dir, succKey))) {
				let skipSucc = false;
				if (existsSync(dispositionPath(manifest.session_dir, succKey))) {
					try {
						const disp = parseDisposition(readJson<unknown>(dispositionPath(manifest.session_dir, succKey)), succExpected);
						if (disp.state !== "cancelled" && disp.state !== "needs_attention") skipSucc = true;
					} catch { /* fall through */ }
				}
				if (!skipSucc) {
					const succCancel = readCancelRecordSafe(manifest.session_dir, cancelIdentity(manifest, activeSucc.launch));
					if (succCancel.error) throw new Error(succCancel.error);
					const rootCancel = readCancelRecordSafe(manifest.session_dir, cancelIdentity(manifest, entry));
					if (rootCancel.error) throw new Error(rootCancel.error);
					const cancelRec = succCancel.record ?? (rootCancel.record?.cause !== "task_timeout" ? rootCancel.record : undefined);
					if (!cancelRec) {
						throw new Error(`Cannot force-close ${nodeLabel(entry)}: cancellation must be requested first and the grace period must elapse`);
					}
					const remaining = graceRemainingMs(cancelRec, nowMs);
					if (remaining > 0) {
						throw new Error(`Cannot force-close ${nodeLabel(entry)} before the cancellation grace period elapses (${remaining}ms remaining)`);
					}
				}
				continue;
			}
		}
		const attempt = readAttemptForCancel(manifest, entry, problems);
		if (!attempt) continue;
		const { key, expected } = attempt;
		if ((entry.status === "closed" || entry.status === "planned") && attempt.instance_id === entry.instance_id) continue;
		if (available && existsSync(resultPath(manifest.session_dir, key))) {
			const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
			let finalizedLoop = !loop;
			if (loop) {
				try {
					const finalization = readFinalization(manifest.session_dir, manifest.task_id, loop, entry.instance_id, manifest.topology, manifest.version);
					finalizedLoop = !!finalization;
					if (finalization?.finalized_by === "dispatcher" && existsSync(dispositionPath(manifest.session_dir, key))) {
						const { result } = parseCompletion(readJson<unknown>(resultPath(manifest.session_dir, key)), expected);
						finalizedLoop = !readCancelledRejection(manifest, entry, loop, key, result, finalization);
					}
				} catch (error) {
					problems.set(entry.instance_id, `${nodeLabel(entry)}: ${errorMessage(error)}`);
					finalizedLoop = false;
				}
			}
			if (finalizedLoop) continue;
		}
		if (available && existsSync(dispositionPath(manifest.session_dir, key))) {
			try {
				const disp = parseDisposition(readJson<unknown>(dispositionPath(manifest.session_dir, key)), expected);
				if (disp.state !== "cancelled" && disp.state !== "needs_attention") continue;
			} catch { /* fall through */ }
		}
		const cancelInfo = available
			? readCancelRecordSafe(manifest.session_dir, cancelIdentity(manifest, attempt.instance_id === entry.instance_id ? entry : { ...entry, instance_id: attempt.instance_id }))
			: {};
		const rootCancelInfo = available && attempt.instance_id !== entry.instance_id && !cancelInfo.record && !cancelInfo.error
			? readCancelRecordSafe(manifest.session_dir, cancelIdentity(manifest, entry))
			: undefined;
		if (cancelInfo.error) throw new Error(cancelInfo.error);
		if (rootCancelInfo?.error) throw new Error(rootCancelInfo.error);
		const cancelRec = cancelInfo.record ?? (rootCancelInfo?.record?.cause !== "task_timeout" ? rootCancelInfo?.record : undefined);
		if (!cancelRec) {
			throw new Error(`Cannot force-close ${nodeLabel(entry)}: cancellation must be requested first and the grace period must elapse`);
		}
		const remaining = graceRemainingMs(cancelRec, nowMs);
		if (remaining > 0) {
			throw new Error(`Cannot force-close ${nodeLabel(entry)} before the cancellation grace period elapses (${remaining}ms remaining)`);
		}
	}
}

function settleCancelledReview(manifest: BootstrapManifest, entry: AgentLaunch, problems: Map<string, string>): void {
	const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
	if (!loop) return;
	try {
		const attempt = readAttemptForCancel(manifest, entry, problems);
		if (!attempt) return;
		const path = dispositionPath(manifest.session_dir, attempt.key);
		if (!existsSync(path)) return;
		const disposition = parseDisposition(readJson<unknown>(path), attempt.expected);
		if (disposition.state !== "cancelled" || existsSync(resultPath(manifest.session_dir, attempt.key))) return;
		for (const member of manifest.pane_manifest) {
			if (loop.members.includes(member.instance_id) && !readAttemptForCancel(manifest, member, problems)) return;
		}
		settleReviewFailure({
			...entry, instance_id: attempt.instance_id, attempt_id: attempt.attempt_id, task_id: manifest.task_id,
			session_dir: manifest.session_dir, review_plan: manifest.review_plan, roster: manifest.pane_manifest,
		}, disposition);
	} catch (error) {
		problems.set(entry.instance_id, `${nodeLabel(entry)}: ${errorMessage(error)}`);
	}
}

async function propagateLoopBodyCancel(
	deps: Pick<RepairCleanupDeps, "now" | "signalWorker">,
	params: {
		manifest: BootstrapManifest;
		scope: "run" | "node";
		reason: string;
		nowMs: number;
		nowIso: string;
		graceMs: number;
		released: boolean;
		forceClose: boolean;
		cancelledOrCancellingInstances: Set<string>;
		cancelling: CancelResult["cancelling"];
		problems: Map<string, string>;
	},
): Promise<void> {
	const { manifest, scope, reason, nowMs, nowIso, graceMs, released, forceClose, cancelledOrCancellingInstances, cancelling, problems } = params;
	if (!manifest.review_plan) return;
	const byInstance = new Map(manifest.pane_manifest.map(entry => [entry.instance_id, entry]));
	const isWorkingAttempt = (entry: AgentLaunch, key: string): boolean => {
		if (!released || entry.status === "closed") return false;
		const readyFile = readyPath(manifest.session_dir, entry.instance_id);
		if (existsSync(readyFile)) {
			try { if (!processAlive(parseWorkerReady(readJson<unknown>(readyFile)))) return false; } catch { /* ignore */ }
		}
		try {
			const progress = readJson<ProgressSnapshot>(join(manifest.session_dir, `${entry.instance_id}.progress.json`));
			return progress.token === manifest.token && progress.state === "working" && progress.attempt_id === key;
		} catch { return false; }
	};
	for (const loop of manifest.review_plan.loops) {
		if (!loop.members.some(id => cancelledOrCancellingInstances.has(id))) continue;
		try {
			if (readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version)) continue;
			let maxAttempt = 1;
			for (const id of loop.members) {
				const entry = byInstance.get(id);
				const att = entry ? readAttemptForCancel(manifest, entry, problems) : undefined;
				if (att?.current) {
					const iteration = id === loop.target ? reviewIterationForBuilder(manifest.session_dir, manifest.task_id, loop, { instance: id, attempt: att.current.number }) : att.current.number;
					if (iteration !== undefined) maxAttempt = Math.max(maxAttempt, iteration);
				}
			}
			const firstIdx = loop.members.findIndex(id => cancelledOrCancellingInstances.has(id));
			const sourceEntry = byInstance.get(loop.members[firstIdx]);
			if (!sourceEntry) continue;
			for (const memberId of loop.members.slice(firstIdx + 1)) {
				const member = byInstance.get(memberId);
				if (!member) continue;
				const memberAttempt = reviewMemberAttempt(manifest.session_dir, manifest.task_id, loop, maxAttempt, memberId);
				if (memberAttempt === undefined) continue;
				const { instance_id: actor, key } = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, memberId, memberAttempt, true);
				const active = actor === memberId ? member : { ...member, instance_id: actor, status: "launch_submitted" as const };
				if (existsSync(resultPath(manifest.session_dir, key)) || existsSync(dispositionPath(manifest.session_dir, key))) continue;
				if (isWorkingAttempt(active, key)) {
					const arb = claimOutcome(manifest.session_dir, cancelIdentity(manifest, active, key), "cancelled", nowIso, key);
					if (!arb.won) continue;
					const cancelRecord = writeCancelRecord(manifest.session_dir, {
						identity: cancelIdentity(manifest, member),
						scope,
						reason,
						requestedAt: nowIso,
						graceMs,
					});
					cancelledOrCancellingInstances.add(memberId);
					if (!forceClose) await signalNode(deps, manifest, active, cancelRecord);
					if (!cancelling.some(c => c.instance_id === memberId)) {
						const remaining = graceRemainingMs(cancelRecord, nowMs);
						cancelling.push({
							node_id: member.node_id,
							instance_id: member.instance_id,
							grace_remaining_ms: remaining,
							force_close_allowed: remaining === 0,
							note: "In-progress tool or model turn cannot be interrupted or undone by hooks; waiting to settle or force_close after grace period.",
						});
					}
				} else {
					const dispReason = `${sourceEntry.node_id} was cancelled: ${reason}`;
					const record = dispositionRecord(
						{ ...active, attempt_id: key, task_id: manifest.task_id },
						"blocked",
						dispReason,
						[{ node_id: sourceEntry.node_id, state: "cancelled", reason }],
						nowIso,
					);
					publishExclusive(dispositionPath(manifest.session_dir, key), JSON.stringify(record, null, 2) + "\n");
				}
			}
			const reviewerKey = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, loop.reviewer, maxAttempt, true).key;
			if (existsSync(resultPath(manifest.session_dir, reviewerKey)) || existsSync(dispositionPath(manifest.session_dir, reviewerKey))) {
				finalizeReview(manifest.session_dir, manifest.task_id, loop, maxAttempt, undefined, "dispatcher", { force: true });
			}
		} catch (error) {
			problems.set(loop.reviewer, `${loop.reviewer}: ${errorMessage(error)}`);
		}
	}
}

async function cancelEntries(
	deps: Pick<RepairCleanupDeps, "store" | "now" | "signalWorker" | "killProcessGroup" | "hostForManifest">,
	params: {
		manifest: BootstrapManifest;
		selected: AgentLaunch[];
		scope: "run" | "node";
		reason: string;
		nowMs: number;
		nowIso: string;
		graceMs: number;
		available: boolean;
		released: boolean;
		forceClose: boolean;
		/** Factory-managed cancellation: only the worker's own record proves a node stopped, so the dispatcher never writes a cancelled disposition for it. */
		workerAcknowledgesOnly?: boolean;
		problems: Map<string, string>;
	},
) {
	const { manifest, selected, scope, reason, nowMs, nowIso, graceMs, available, released, forceClose, problems } = params;
	const cancelled: string[] = [];
	const cancelling: CancelResult["cancelling"] = [];
	const already_completed: string[] = [];
	const already_settled: string[] = [];
	const forceClosedSuccessors: string[] = [];
	const cancelledOrCancellingInstances = new Set<string>();
	const forceCloseTargets: AgentLaunch[] = [];

	const isRunnerAlive = (entry: AgentLaunch): boolean => {
		if (!available || entry.status === "closed") return false;
		const readyFile = readyPath(manifest.session_dir, entry.instance_id);
		if (!existsSync(readyFile)) return false;
		try {
			const ready = parseWorkerReady(readJson<unknown>(readyFile));
			return ready.task_id === manifest.task_id && ready.token === manifest.token && ready.instance_id === entry.instance_id && processAlive(ready);
		} catch { return false; }
	};

	const isActivelyWorking = (entry: AgentLaunch, key: string): boolean => {
		if (!available || !released || entry.status === "closed") return false;
		const readyFile = readyPath(manifest.session_dir, entry.instance_id);
		if (existsSync(readyFile)) {
			try { if (!processAlive(parseWorkerReady(readJson<unknown>(readyFile)))) return false; } catch { /* ignore */ }
		}
		try {
			const progress = readJson<ProgressSnapshot>(join(manifest.session_dir, `${entry.instance_id}.progress.json`));
			return progress.token === manifest.token && progress.state === "working" && (!manifest.review_plan || progress.attempt_id === key);
		} catch { return false; }
	};

	const persistCancel = (entry: AgentLaunch, attemptId?: string) => writeCancelRecord(manifest.session_dir, {
		identity: cancelIdentity(manifest, entry, attemptId), scope, reason, requestedAt: nowIso, graceMs,
	});

	const claimCancelledNextAttempt = (entry: AgentLaunch, nextAttempt: number, loop: ReviewLoop): boolean => {
		const maxAttempt = loop.fallback?.instance_id
			? fallbackMaxReviewAttempt(loop, readEscalation(manifest.session_dir, manifest.task_id, loop))
			: loop.max_revisions + 1;
		if (nextAttempt > maxAttempt) return false;
		const actor = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, nextAttempt, true);
		const key = actor.key;
		const actorEntry = actor.instance_id === entry.instance_id ? entry : { ...entry, instance_id: actor.instance_id };
		const identity = cancelIdentity(manifest, actorEntry, key);
		// Publish the reason before the claim so a worker observing the claim can recover it.
		// The current result may still win approval. Scope the intent to the future attempt.
		const existing = readCancelRecordSafe(manifest.session_dir, cancelIdentity(manifest, entry));
		if (existing.error) throw new Error(existing.error);
		if (!existing.record) persistCancel(entry, key);
		return claimOutcome(manifest.session_dir, identity, "cancelled", nowIso, key).won;
	};

	// Resolve saved decisions before other members in a whole-run cancel. A parked
	// member's old result must not turn the same saved decision into a cancellation.
	const savedReviewers = scope === "run" ? selected.filter(entry => {
		const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
		const attempt = available && loop?.reviewer === entry.instance_id && readAttemptForCancel(manifest, entry, problems);
		return attempt && existsSync(resultPath(manifest.session_dir, attempt.key));
	}) : [];
	const savedReviewerIds = new Set(savedReviewers.map(entry => entry.instance_id));
	for (const entry of [...savedReviewers, ...selected.filter(entry => !savedReviewerIds.has(entry.instance_id))]) {
		const attempt = readAttemptForCancel(manifest, entry, problems);
		if (!attempt) continue;
		const { key, attempt_id, current, expected } = attempt;
		const isUnfinishedLadder = (entry: AgentLaunch): boolean => {
			if (!available || !entry.model_ladder?.length) return false;
			try {
				if (readLadderFinal(manifest.session_dir, manifest.task_id, entry.instance_id)) return false;
				const collected = collectLadderAttempts({
					sessionDir: manifest.session_dir,
					runId: manifest.task_id,
					nodeId: entry.node_id,
					personaName: entry.persona_name,
					rootInstanceId: entry.instance_id,
					ladder: entry.model_ladder,
					hasReviewPlan: Boolean(manifest.review_plan),
					reviewPlan: manifest.review_plan,
					version: manifest.version,
				});
				if (collected.root_blocked) return false;
				if (collected.pending) return true;
				const last = collected.attempts.at(-1);
				return !last || last.outcome !== "successful";
			} catch {
				return false;
			}
		};
		const instanceCloseErrorPrefixes = (entry: AgentLaunch, instanceId: string) => [
			`${nodeLabel(entry)} (${instanceId}):`,
			`${entry.node_id} (${instanceId}):`,
		];
		const setInstanceCloseError = (entry: AgentLaunch, instanceId: string, message: string): void => {
			const prefixes = instanceCloseErrorPrefixes(entry, instanceId);
			const next = (manifest.cleanup_errors ?? []).filter(err => !prefixes.some(prefix => err.startsWith(prefix)));
			next.push(message);
			manifest.cleanup_errors = next;
			deps.store.save(manifest);
		};
		const clearInstanceCloseError = (entry: AgentLaunch, instanceId: string): void => {
			const prev = manifest.cleanup_errors ?? [];
			if (!prev.length) return;
			const prefixes = instanceCloseErrorPrefixes(entry, instanceId);
			const next = prev.filter(err => !prefixes.some(prefix => err.startsWith(prefix)));
			if (next.length !== prev.length) {
				manifest.cleanup_errors = next;
				deps.store.save(manifest);
			}
		};
		const closeSuccessorInstance = async (
			entry: AgentLaunch,
			succRec: ReturnType<typeof readNodeSuccessions>[number],
		): Promise<{ hasHandle: boolean; error?: string }> => {
			const hasHandle = Boolean(succRec.host_ref || succRec.tab_id || succRec.pane_id || succRec.terminal_id);
			let closeError: string | undefined;
			if (hasHandle) {
				try {
					await deps.hostForManifest(manifest).closeNode({
						run_id: manifest.task_id,
						node_id: entry.node_id,
						persona_name: succRec.successor_persona,
						kind: "agent",
						instance_id: succRec.successor_instance_id,
						label: `${manifest.task_id}:${succRec.successor_instance_id}`,
						tab_id: succRec.tab_id,
						pane_id: succRec.pane_id,
						terminal_id: succRec.terminal_id,
						host_ref: succRec.host_ref,
					});
				} catch (error) {
					closeError = `Failed to close successor ${succRec.successor_instance_id}: ${errorMessage(error)}`;
				}
			}
			const rdyFile = readyPath(manifest.session_dir, succRec.successor_instance_id);
			let stillAlive = false;
			if (!closeError && existsSync(rdyFile)) {
				// Wait up to 1s like fencePreviousAgent so a process exiting shortly after tab close is not marked stuck.
				const waitEnd = Date.now() + 1000;
				for (;;) {
					try {
						const ready = parseWorkerReady(readJson<unknown>(rdyFile));
						if (!processAlive(ready)) { stillAlive = false; break; }
						stillAlive = true;
					} catch {
						stillAlive = false;
						break;
					}
					if (Date.now() >= waitEnd) break;
					await delay(20);
				}
				if (stillAlive) closeError = `Successor ${succRec.successor_instance_id} process is still alive after force-close`;
			}
			if (closeError) {
				// Do NOT write a needs_attention disposition here: reconcileAdmittedNodeOutcome would latch
				// the succession record to permanent "uncertain", blocking a subsequent successful force_close.
				const fullError = `${nodeLabel(entry)} (${succRec.successor_instance_id}): ${closeError}`;
				problems.set(succRec.successor_instance_id, fullError);
				setInstanceCloseError(entry, succRec.successor_instance_id, fullError);
				return { hasHandle, error: closeError };
			}
			clearInstanceCloseError(entry, succRec.successor_instance_id);
			return { hasHandle };
		};
		const enqueueForceClose = async (entry: AgentLaunch, speakingInstanceId: string): Promise<boolean> => {
			if (!forceClose) return true;
			if (speakingInstanceId !== entry.instance_id) {
				let succRec: ReturnType<typeof readNodeSuccessions>[number] | undefined;
				try {
					succRec = readNodeSuccessions(manifest.session_dir, manifest.task_id, entry.instance_id)
						.find(r => r.successor_instance_id === speakingInstanceId);
				} catch (error) {
					problems.set(speakingInstanceId, `${nodeLabel(entry)} (${speakingInstanceId}): ${errorMessage(error)}`);
					return false;
				}
				if (succRec) {
					const result = await closeSuccessorInstance(entry, succRec);
					if (result.error) return false;
					if (result.hasHandle && !forceClosedSuccessors.includes(entry.node_id)) {
						forceClosedSuccessors.push(entry.node_id);
					}
				}
			}
			if (entry.status !== "closed" && entry.status !== "planned") forceCloseTargets.push(entry);
			return true;
		};
		const cancelUnfinishedLadder = async (entry: AgentLaunch): Promise<void> => {
			const cancelRecord = persistCancel(entry);
			cancelledOrCancellingInstances.add(entry.instance_id);
			const activeSucc = activeLadderSuccessor(manifest, entry);
			if (!activeSucc) {
				if (forceClose) {
					if (entry.status !== "closed" && entry.status !== "planned") forceCloseTargets.push(entry);
				} else {
					await signalNode(deps, manifest, entry, cancelRecord);
				}
				cancelled.push(entry.node_id);
				return;
			}
			const { launch: succLaunch, key: succKey, record: succRec } = activeSucc;
			const succCancel = persistCancel(succLaunch);
			const succHasResult = existsSync(resultPath(manifest.session_dir, succKey));
			const succDispFile = dispositionPath(manifest.session_dir, succKey);
			let succDisp: Disposition | undefined;
			if (existsSync(succDispFile)) {
				try {
					succDisp = parseDisposition(readJson<unknown>(succDispFile), {
						...expectationFor(manifest, entry),
						instance_id: succLaunch.instance_id,
						persona_name: succLaunch.persona_name,
						attempt_id: succLaunch.attempt_id,
					});
				} catch { /* ignore unreadable disp */ }
			}
			const succWorking = isActivelyWorking(succLaunch, succKey);
			if (forceClose) {
				const { hasHandle, error: closeError } = await closeSuccessorInstance(entry, succRec);
				if (closeError) return;
				if (forceClose && !hasHandle && succRec.phase === "uncertain") {
					const prevId = succRec.predecessor_instance_id;
					const prevChainRec = prevId === entry.instance_id
						? undefined
						: readNodeSuccessions(manifest.session_dir, manifest.task_id, entry.instance_id)
							.find(r => r.successor_instance_id === prevId);
					const prevHandle = prevId === entry.instance_id
						? { tab_id: entry.tab_id, pane_id: entry.pane_id, terminal_id: entry.terminal_id, host_ref: entry.host_ref, label: entry.label, persona_name: entry.persona_name }
						: prevChainRec
							? { tab_id: prevChainRec.tab_id, pane_id: prevChainRec.pane_id, terminal_id: prevChainRec.terminal_id, host_ref: prevChainRec.host_ref, label: `${manifest.task_id}:${prevId}`, persona_name: prevChainRec.successor_persona }
							: undefined;
					if (prevHandle && (prevHandle.host_ref || prevHandle.tab_id || prevHandle.pane_id || prevHandle.terminal_id)) {
						try {
							await deps.hostForManifest(manifest).closeNode({
								run_id: manifest.task_id,
								node_id: entry.node_id,
								persona_name: prevHandle.persona_name,
								kind: "agent",
								instance_id: prevId,
								label: prevHandle.label,
								tab_id: prevHandle.tab_id,
								pane_id: prevHandle.pane_id,
								terminal_id: prevHandle.terminal_id,
								host_ref: prevHandle.host_ref,
							});
							forceClosedSuccessors.push(entry.node_id);
							clearInstanceCloseError(entry, prevId);
						} catch (error) {
							const prevError = `${nodeLabel(entry)} (${prevId}): Failed to close previous agent ${prevId}: ${errorMessage(error)}`;
							problems.set(prevId, prevError);
							setInstanceCloseError(entry, prevId, prevError);
							return;
						}
					}
					already_settled.push(entry.node_id);
					return;
				}
				if (hasHandle) forceClosedSuccessors.push(entry.node_id);
				if (!succHasResult && !succDisp) {
					const forceReason = succWorking
						? `${succCancel.reason} (force-closed after grace period; any in-flight tool side effects could not be undone)`
						: `${succCancel.reason} (force-closed after grace period)`;
					atomicJson(succDispFile, dispositionRecord({ ...succLaunch, task_id: manifest.task_id }, "cancelled", forceReason, [], nowIso));
				}
				cancelled.push(entry.node_id);
				return;
			}
			await signalNode(deps, manifest, succLaunch, succCancel);
			if (!succHasResult && !succDisp && (succWorking || params.workerAcknowledgesOnly)) {
				const remaining = graceRemainingMs(succCancel, nowMs);
				cancelling.push({
					node_id: entry.node_id,
					instance_id: succLaunch.instance_id,
					grace_remaining_ms: remaining,
					force_close_allowed: params.workerAcknowledgesOnly ? false : remaining === 0,
					note: params.workerAcknowledgesOnly
						? "Waiting for the active ladder agent to acknowledge cancellation. Force-close is refused for factory runs; if it never does, the hold needs operator clearance."
						: "In-progress tool or model turn cannot be interrupted or undone by hooks; waiting to settle or force_close after grace period.",
				});
				return;
			}
			if (!succHasResult && !succDisp) {
				atomicJson(succDispFile, dispositionRecord({ ...succLaunch, task_id: manifest.task_id }, "cancelled", succCancel.reason, [], nowIso));
			}
			cancelled.push(entry.node_id);
		};
		// Decide from the node's live state (active later ladder agent) BEFORE inspecting what attempt 1 left behind.
		if (available && entry.model_ladder?.length && activeLadderSuccessor(manifest, entry) && isUnfinishedLadder(entry)) {
			await cancelUnfinishedLadder(entry);
			continue;
		}
		if (available && existsSync(resultPath(manifest.session_dir, key))) {
			let completedResult: BootstrapResult | undefined;
			try {
				completedResult = parseCompletion(readJson<unknown>(resultPath(manifest.session_dir, key)), expected).result;
			} catch { /* unusable result file does not block cancellation */ }
			if (completedResult) {
				const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
				if (!loop) {
					if (isUnfinishedLadder(entry)) {
						await cancelUnfinishedLadder(entry);
						continue;
					}
					already_completed.push(entry.node_id);
					continue;
				}
				try {
					const finalization = readFinalization(manifest.session_dir, manifest.task_id, loop, entry.instance_id, manifest.topology, manifest.version);
					if (finalization) {
						if (readCancelledRejection(manifest, entry, loop, key, completedResult, finalization)) {
							already_settled.push(entry.node_id);
							await enqueueForceClose(entry, attempt.instance_id);
						} else {
							already_completed.push(entry.node_id);
						}
						continue;
					}
				} catch (error) {
					problems.set(entry.instance_id, `${nodeLabel(entry)}: ${errorMessage(error)}`);
					continue;
				}
				// Parked loop member: stop future revisions and settle any already-reserved next attempt.
				const number = current?.number ?? 1;
				const nextAttempt = number + 1;
				let reservedNext = attemptAuthorized(manifest.session_dir, manifest.task_id, loop, entry.instance_id, nextAttempt);
				const escalationCommittedForLoop = Boolean(
					loop.fallback?.instance_id &&
					available &&
					readEscalation(manifest.session_dir, manifest.task_id, loop),
				);
				if (entry.instance_id === loop.reviewer) {
					let entryVerdict: ReturnType<typeof reviewVerdict>;
					try {
						entryVerdict = reviewVerdict(loop, completedResult);
					} catch (error) {
						problems.set(entry.instance_id, `${nodeLabel(entry)}: ${errorMessage(error)}`);
						continue;
					}
					if (entryVerdict !== "reject") {
						finalizeReview(manifest.session_dir, manifest.task_id, loop, number, undefined, "dispatcher");
						already_completed.push(entry.node_id);
						continue;
					}
				}
				const feedback = entry.instance_id === loop.reviewer
					? reviewFeedbackDestination(manifest.session_dir, manifest.task_id, loop, number) : undefined;
				const feedbackTargetRoot = feedback ? resolveLadderRootInstance(manifest.session_dir, manifest.task_id, feedback.instance) : undefined;
				const target = feedbackTargetRoot ? manifest.pane_manifest.find(member => member.instance_id === feedbackTargetRoot) : undefined;
				const targetAttempt = target && readAttemptForCancel(manifest, target, problems);
				if (feedback && target && targetAttempt?.current?.number === feedback.attempt - 1 && !escalationCommittedForLoop &&
					(nextAttempt > loop.max_revisions + 1 || claimCancelledNextAttempt(target, feedback.attempt, loop))) {
					const record = persistCancel(entry);
					if (attempt.instance_id !== entry.instance_id) {
						persistCancel({ ...entry, instance_id: attempt.instance_id });
					}
					const disposition = dispositionRecord({ ...entry, instance_id: attempt.instance_id, attempt_id, task_id: manifest.task_id }, "cancelled", record.reason, [], nowIso);
					publishExclusive(dispositionPath(manifest.session_dir, key), JSON.stringify(disposition, null, 2) + "\n");
					finalizeReview(manifest.session_dir, manifest.task_id, loop, number, undefined, "dispatcher", { force: true });
					const decision = readFinalization(manifest.session_dir, manifest.task_id, loop, entry.instance_id, manifest.topology, manifest.version);
					const logicalKey = attemptKey(manifest.review_plan, entry.instance_id, number);
					if (decision?.finalized_by === "dispatcher" && (decision.attempt_id === key || decision.attempt_id === logicalKey)) {
						cancelledOrCancellingInstances.add(entry.instance_id);
						if (!await enqueueForceClose(entry, attempt.instance_id)) continue;
						cancelled.push(entry.node_id);
						continue;
					}
					// An admitted revision can win while the cancellation is being published.
					reservedNext = attemptAuthorized(manifest.session_dir, manifest.task_id, loop, entry.instance_id, nextAttempt);
					if (decision || !reservedNext) {
						already_completed.push(entry.node_id);
						continue;
					}
				}
				if (reservedNext) {
					const nextActor = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, entry.instance_id, nextAttempt, true);
					const nextKey = nextActor.key;
					const nextEntry = nextActor.instance_id === entry.instance_id ? entry : { ...entry, instance_id: nextActor.instance_id };
					const arbitration = claimOutcome(manifest.session_dir, cancelIdentity(manifest, nextEntry, nextKey), "cancelled", nowIso, nextKey);
					if (!arbitration.won) {
						already_completed.push(entry.node_id);
						continue;
					}
					const cancelRecord = persistCancel(entry);
					if (nextActor.instance_id !== entry.instance_id) persistCancel(nextEntry);
					cancelledOrCancellingInstances.add(entry.instance_id);
					if (!await enqueueForceClose(entry, nextActor.instance_id)) continue;
					const nextDispFile = dispositionPath(manifest.session_dir, nextKey);
					if (!existsSync(nextDispFile)) {
						const dispReason = forceClose ? `${cancelRecord.reason} (force-closed after grace period)` : cancelRecord.reason;
						atomicJson(nextDispFile, dispositionRecord({ ...nextEntry, attempt_id: nextKey, task_id: manifest.task_id }, "cancelled", dispReason, [], nowIso));
					}
					if (!forceClose) await signalNode(deps, manifest, nextEntry, cancelRecord);
					cancelled.push(entry.node_id);
					continue;
				}
				if (entry.instance_id === loop.reviewer) {
					already_completed.push(entry.node_id);
					continue;
				}
				// Arbitrate downstream loop members before persisting cancel intent or signalling.
				const selfIdx = loop.members.indexOf(entry.instance_id);
				const iteration = entry.instance_id === loop.target
					? reviewIterationForBuilder(manifest.session_dir, manifest.task_id, loop, { instance: entry.instance_id, attempt: number }) : number;
				let reviewerWon = false;
				let unusableReviewer: AgentLaunch | undefined;
				let reviewerVerdict: ReturnType<typeof reviewVerdict>;
				for (const memberId of loop.members.slice(selfIdx + 1)) {
					const member = manifest.pane_manifest.find(e => e.instance_id === memberId);
					if (!member || iteration === undefined) continue;
					const memberAttempt = reviewMemberAttempt(manifest.session_dir, manifest.task_id, loop, iteration, memberId);
					if (memberAttempt === undefined) continue;
					const memberActor = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, memberId, memberAttempt, true);
					const memberKey = memberActor.key;
					if (existsSync(resultPath(manifest.session_dir, memberKey))) {
						if (memberId === loop.reviewer) {
							reviewerWon = true;
							try {
								const saved = parseCompletion(readJson<unknown>(resultPath(manifest.session_dir, memberKey)), {
									...expectationFor(manifest, member), instance_id: memberActor.instance_id, attempt_id: memberKey,
								});
								reviewerVerdict = reviewVerdict(loop, saved.result);
							} catch (error) {
								problems.set(member.instance_id, `${nodeLabel(member)}: ${errorMessage(error)}`);
								unusableReviewer = member;
							}
						}
						continue;
					}
					const memberArb = claimOutcome(manifest.session_dir, cancelIdentity(manifest, { ...member, instance_id: memberActor.instance_id }, memberKey), "cancelled", nowIso, memberKey);
					if (!memberArb.won && memberId === loop.reviewer) reviewerWon = true;
				}
				if (unusableReviewer) {
					problems.set(entry.instance_id, `${nodeLabel(entry)}: cancellation skipped because downstream reviewer ${nodeLabel(unusableReviewer)} has an unusable saved result`);
					continue;
				}
				if (reviewerWon) {
					if (reviewerVerdict !== "approve" && !savedReviewerIds.has(loop.reviewer) &&
						claimCancelledNextAttempt(entry, nextAttempt, loop)) cancelled.push(entry.node_id);
					else already_completed.push(entry.node_id);
					continue;
				}
				const cancelRecord = persistCancel(entry);
				cancelledOrCancellingInstances.add(entry.instance_id);
				if (!forceClose) await signalNode(deps, manifest, entry, cancelRecord);
				if (!await enqueueForceClose(entry, attempt.instance_id)) continue;
				cancelled.push(entry.node_id);
				continue;
			}
		}
		const dispFile = dispositionPath(manifest.session_dir, key);
		let existingDisposition: Disposition | undefined;
		if (available && existsSync(dispFile)) {
			try { existingDisposition = parseDisposition(readJson<unknown>(dispFile), expected); } catch { /* ignore */ }
		}
		if (existingDisposition && (existingDisposition.state === "blocked" || existingDisposition.state === "skipped")) {
			already_settled.push(entry.node_id);
			continue;
		}
		if (existingDisposition?.state === "cancelled" && !forceClose) {
			if (isUnfinishedLadder(entry)) {
				await cancelUnfinishedLadder(entry);
				continue;
			}
			already_settled.push(entry.node_id);
			cancelledOrCancellingInstances.add(entry.instance_id);
			continue;
		}
		if (!available) {
			if (forceClose && entry.status !== "closed" && entry.status !== "planned") forceCloseTargets.push(entry);
			else already_settled.push(entry.node_id);
			continue;
		}

		// Arbitrate outcome exclusively via link(2) before persisting node cancel intent, so a winning completion is never overwritten.
		const arbitration = claimOutcome(manifest.session_dir, cancelIdentity(manifest, entry, attempt_id), "cancelled", nowIso, key);
		if (!arbitration.won) {
			const loop = reviewLoopFor(manifest.review_plan, entry.instance_id);
			let finalizedLoop = !loop;
			if (loop) {
				try { finalizedLoop = !!readFinalization(manifest.session_dir, manifest.task_id, loop, entry.instance_id, manifest.topology, manifest.version); }
				catch (error) {
					problems.set(entry.instance_id, `${nodeLabel(entry)}: ${errorMessage(error)}`);
					continue;
				}
			}
			if (finalizedLoop) {
				try { rmSync(cancelPath(manifest.session_dir, entry.instance_id), { force: true }); } catch { /* best effort */ }
			} else if (loop && claimCancelledNextAttempt(entry, (current?.number ?? 1) + 1, loop)) {
				cancelled.push(entry.node_id);
				continue;
			}
			already_completed.push(entry.node_id);
			continue;
		}
		// Persist durable cancellation intent BEFORE signalling the worker.
		// If a task timeout already wrote the cancel record, writeCancelRecord atomically upgrades it.
		const cancelRecord = writeCancelRecord(manifest.session_dir, {
			identity: cancelIdentity(manifest, entry),
			scope,
			reason,
			requestedAt: nowIso,
			graceMs,
		});

		cancelledOrCancellingInstances.add(entry.instance_id);
		if (!forceClose) await signalNode(deps, manifest, entry, cancelRecord);

		const working = isActivelyWorking(entry, key);
		const ownsExecution = ownsLocalExecution(manifest, entry, key);
		if (forceClose) {
			if (!existingDisposition && !existsSync(resultPath(manifest.session_dir, key))) {
				if (ownsExecution) {
					const stop = await stopLocalExecution(deps, manifest, entry, key, expected, Math.min(graceMs, 50));
					if (!stop.verifiedDead) {
						atomicJson(dispFile, dispositionRecord({ ...entry, attempt_id, task_id: manifest.task_id }, "needs_attention", stop.reason!, [], nowIso));
						problems.set(entry.instance_id, `${nodeLabel(entry)}: ${stop.reason!}`);
						continue;
					}
				}
				if (entry.status !== "closed" && entry.status !== "planned") forceCloseTargets.push(entry);
				const forceReason = (working || existsSync(handoffClaimPath(manifest.session_dir, key, manifest.review_plan ? current?.source : undefined)))
					? `${cancelRecord.reason} (force-closed after grace period; any in-flight tool side effects could not be undone)`
					: `${cancelRecord.reason} (force-closed after grace period)`;
				atomicJson(dispFile, dispositionRecord({ ...entry, attempt_id, task_id: manifest.task_id }, "cancelled", forceReason, [], nowIso));
				releaseOwnershipRecord(manifest, entry, nowIso, ownsExecution);
				cancelled.push(entry.node_id);
			} else {
				if (ownsExecution) {
					const stop = await stopLocalExecution(deps, manifest, entry, key, expected, Math.min(graceMs, 50));
					if (!stop.verifiedDead) {
						problems.set(entry.instance_id, `${nodeLabel(entry)}: ${stop.reason!}`);
						continue;
					}
				}
				if (entry.status !== "closed" && entry.status !== "planned") forceCloseTargets.push(entry);
				if (existingDisposition?.state === "cancelled") already_settled.push(entry.node_id);
			}
			continue;
		}

		const runnerAlive = isRunnerAlive(entry);
		if (working || (params.workerAcknowledgesOnly && !existingDisposition)) {
			if (!working && params.workerAcknowledgesOnly && ownsExecution && !existsSync(resultPath(manifest.session_dir, key)) && !runnerAlive) {
				const stop = await stopLocalExecution(deps, manifest, entry, key, expected, graceMs);
				if (!stop.verifiedDead) {
					problems.set(entry.instance_id, `${nodeLabel(entry)}: ${stop.reason!}`);
					continue;
				}
			}
			const remaining = graceRemainingMs(cancelRecord, nowMs);
			cancelling.push({
				node_id: entry.node_id,
				instance_id: entry.instance_id,
				grace_remaining_ms: remaining,
				force_close_allowed: params.workerAcknowledgesOnly ? false : remaining === 0,
				note: params.workerAcknowledgesOnly
					? "Waiting for the worker to acknowledge cancellation. Force-close is refused for factory runs; if it never does, the hold needs operator clearance."
					: "In-progress tool or model turn cannot be interrupted or undone by hooks; waiting to settle or force_close after grace period.",
			});
		} else {
			if (!existingDisposition) {
				if (ownsExecution && !existsSync(resultPath(manifest.session_dir, key)) && !runnerAlive) {
					const stop = await stopLocalExecution(deps, manifest, entry, key, expected, graceMs);
					if (!stop.verifiedDead) {
						atomicJson(dispFile, dispositionRecord({ ...entry, attempt_id, task_id: manifest.task_id }, "needs_attention", stop.reason!, [], nowIso));
						problems.set(entry.instance_id, `${nodeLabel(entry)}: ${stop.reason!}`);
						continue;
					}
					const stoppedReason = stop.hadLiveProcess
						? `${cancelRecord.reason} (stopped orphaned ${entry.kind ?? "local"} process group; prior side effects could not be undone)`
						: cancelRecord.reason;
					atomicJson(dispFile, dispositionRecord({ ...entry, attempt_id, task_id: manifest.task_id }, "cancelled", stoppedReason, [], nowIso));
					releaseOwnershipRecord(manifest, entry, nowIso, true);
					cancelled.push(entry.node_id);
					continue;
				}
				atomicJson(dispFile, dispositionRecord({ ...entry, attempt_id, task_id: manifest.task_id }, "cancelled", cancelRecord.reason, [], nowIso));
				releaseOwnershipRecord(manifest, entry, nowIso);
			}
			cancelled.push(entry.node_id);
		}
	}

	return { cancelled, cancelling, already_completed, already_settled, cancelledOrCancellingInstances, forceCloseTargets, forceClosedSuccessors };
}

function isTerminalForBlocking(manifest: BootstrapManifest, entry: AgentLaunch, problems: Map<string, string>): boolean {
	const attempt = readAttemptForCancel(manifest, entry, problems);
	if (!attempt) return false;
	const { key, expected } = attempt;
	if (existsSync(resultPath(manifest.session_dir, key))) {
		try { parseCompletion(readJson<unknown>(resultPath(manifest.session_dir, key)), expected); return true; } catch { /* ignore */ }
	}
	if (existsSync(dispositionPath(manifest.session_dir, key))) {
		try {
			const disp = parseDisposition(readJson<unknown>(dispositionPath(manifest.session_dir, key)), expected);
			return disp.state === "skipped" || disp.state === "cancelled";
		} catch { /* ignore */ }
	}
	return false;
}

async function cancelRun(
	deps: RepairCleanupDeps,
	taskId: string,
	options: CancelOptions,
	factoryGate?: (manifest: BootstrapManifest, writeIntent: () => void) => void,
): Promise<CancelResult> {
	checkAbort(options.signal);
	if (factoryGate && !isFactoryManagedRun(deps, taskId, options.cwd)) throw new Error("Factory cancellation requires a factory-managed run");
	const reason = options.reason?.trim() || (options.agents ? "Node cancelled" : "Run cancelled");
	if (options.grace_ms !== undefined && (!Number.isInteger(options.grace_ms) || options.grace_ms < 0 || options.grace_ms > 300_000)) {
		throw new Error("grace_ms must be an integer between 0 and 300000");
	}
	const initial = deps.store.load(taskId, options.cwd, true);
	const selectedInitial = resolveSelectedAgents(initial, options.agents);
	const scope: "run" | "node" = options.agents !== undefined ? "node" : "run";
	const initialNowIso = new Date(deps.now()).toISOString();
	const initialGraceMs = options.grace_ms ?? initial.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS;
	const problems = new Map<string, string>();

	// If a launch is currently holding the run lock at the readiness barrier, persist cancel intent first so generate() aborts immediately.
	if (!factoryGate && initial.status === "launching" && !initial.session_dir_removed && lockHeld(join(deps.store.indexRoot, taskId))) {
		persistPreReleaseCancel(initial, reason, scope, selectedInitial, initialNowIso, initialGraceMs, false, problems);
	}

	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, options.cwd, true);
		const manifest = factoryGate ? observeManifest(deps, loaded) : reconcileRun(deps, loaded, true);
		const selected = resolveSelectedAgents(manifest, options.agents);
		const graceMs = options.grace_ms ?? manifest.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS;
		const nowMs = deps.now();
		const nowIso = new Date(nowMs).toISOString();
		const available = !manifest.session_dir_removed;
		const released = available && existsSync(join(manifest.session_dir, "release.json"));

		if (options.force_close) {
			validateForceCloseGrace(manifest, selected, available, nowMs, problems);
		}
		if (factoryGate) {
			if (!available || !released || manifest.status !== "applied") throw new Error("Factory cancellation requires verified released work and retained session evidence");
			factoryGate(manifest, () => {
				writeRunCancelRecord(manifest.session_dir, { run_id: taskId, reason, requestedAt: nowIso, graceMs });
				// The intent is acknowledged to the operator, so it must be crash-durable: flush the file and its directory entry.
				for (const target of [runCancelPath(manifest.session_dir), manifest.session_dir]) {
					const fd = openSync(target, "r");
					try { fsyncSync(fd); } finally { closeSync(fd); }
				}
			});
		}
		if (available && scope === "run" && !options.force_close) {
			if (!factoryGate) writeRunCancelRecord(manifest.session_dir, { run_id: taskId, reason, requestedAt: nowIso, graceMs });
			if (!released) {
				try { atomicJson(join(manifest.session_dir, "abort.json"), { task_id: taskId, token: manifest.token, error: reason }); } catch { /* best effort */ }
			}
		}

		if (available && manifest.review_plan) {
			for (const loop of manifest.review_plan.loops) {
				if (!loop.fallback?.instance_id) continue;
				if (scope !== "run" && !selected.some(entry => entry.instance_id === loop.target || entry.instance_id === loop.reviewer)) continue;
				try {
					const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
					if (esc && !readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version)) {
						const targetEntry = manifest.pane_manifest.find(entry => entry.instance_id === loop.target);
						if (targetEntry) {
							const fbLaunch = syntheticFallbackLaunch(manifest.task_id, manifest.review_plan, targetEntry, loop, esc);
							const cancelRec = writeCancelRecord(manifest.session_dir, {
								identity: cancelIdentity(manifest, fbLaunch),
								scope,
								reason,
								requestedAt: nowIso,
								graceMs,
							});
							if (!options.force_close) await signalNode(deps, manifest, fbLaunch, cancelRec);
							else if (esc.host_ref || esc.tab_id || esc.pane_id || esc.terminal_id) {
								await deps.hostForManifest(manifest).closeNode({
									run_id: manifest.task_id,
									node_id: fbLaunch.node_id,
									persona_name: fbLaunch.persona_name,
									kind: "agent",
									instance_id: fbLaunch.instance_id,
									label: fbLaunch.label,
									tab_id: esc.tab_id,
									pane_id: esc.pane_id,
									terminal_id: esc.terminal_id,
									host_ref: esc.host_ref,
								}, options.signal);
							}
						}
					}
				} catch (error) {
					problems.set(loop.fallback.instance_id, `${loop.on_reject} (${loop.fallback.persona}): ${errorMessage(error)}`);
				}
			}
		}

		const {
			cancelled,
			cancelling,
			already_completed,
			already_settled,
			cancelledOrCancellingInstances,
			forceCloseTargets,
			forceClosedSuccessors,
		} = await cancelEntries(deps, { manifest, selected, scope, reason, nowMs, nowIso, graceMs, available, released, forceClose: !!options.force_close, workerAcknowledgesOnly: !!factoryGate, problems });

		let force_closed: string[] = [...forceClosedSuccessors];
		if (options.force_close && forceCloseTargets.length) {
			const openTotal = manifest.pane_manifest.filter(entry => entry.status !== "closed" && entry.status !== "planned").length;
			const subset = scope === "node" || forceCloseTargets.length < openTotal;
			const { closed } = await closeOwnedEntries(deps, manifest, forceCloseTargets, subset, options.signal);
			for (const id of closed) if (!force_closed.includes(id)) force_closed.push(id);
			// Finalize cancelled ladders ONLY after their terminal is proven closed, so a refused close
			// keeps holds intact and remains retryable.
			if (!manifest.session_dir_removed) {
				for (const entry of forceCloseTargets) {
					if (entry.status === "closed" && entry.model_ladder?.length && cancelled.includes(entry.node_id)) {
						finalizeCancelledLadderEntry(manifest, entry);
					}
				}
			}
			deps.store.save(manifest);
			// Re-check if any worker committed a result right as its resource closed.
			for (const entry of forceCloseTargets) {
				const attempt = readAttemptForCancel(manifest, entry, problems);
				if (!attempt) continue;
				const { key } = attempt;
				if (available && existsSync(resultPath(manifest.session_dir, key)) && !existsSync(dispositionPath(manifest.session_dir, key))) {
					if (!(entry.model_ladder?.length && cancelled.includes(entry.node_id)) && !already_completed.includes(entry.node_id)) {
						already_completed.push(entry.node_id);
					}
				}
			}
		}

		if (options.force_close && !manifest.session_dir_removed && forceClosedSuccessors.length) {
			for (const entry of selected) {
				if (entry.status === "closed" && entry.model_ladder?.length &&
					cancelled.includes(entry.node_id) && forceClosedSuccessors.includes(entry.node_id)) {
					finalizeCancelledLadderEntry(manifest, entry);
				}
			}
		}

		if (available && manifest.review_plan) {
			for (const entry of selected) {
				if (cancelledOrCancellingInstances.has(entry.instance_id)) settleCancelledReview(manifest, entry, problems);
			}
			await propagateLoopBodyCancel(deps, { manifest, scope, reason, nowMs, nowIso, graceMs, released, forceClose: !!options.force_close, cancelledOrCancellingInstances, cancelling, problems });
		}
		const targetedInstances = new Set(selected.map(entry => entry.instance_id));
		if (!manifest.review_plan || cancelledOrCancellingInstances.size) propagateBlockedChain(manifest, targetedInstances, nowIso, problems);
		const blocked_dependents = computeDownstreamBlockers(manifest.pane_manifest, cancelledOrCancellingInstances)
			.filter(dep => {
				if (already_completed.includes(dep.node_id)) return false;
				const entry = manifest.pane_manifest.find(e => e.instance_id === dep.instance_id);
				return !entry || !available || !isTerminalForBlocking(manifest, entry, problems);
			});

		return {
			task_id: taskId,
			scope,
			reason,
			requested_at: nowIso,
			grace_ms: graceMs,
			cancelled,
			cancelling,
			already_completed,
			already_settled,
			blocked_dependents,
			force_closed,
			...(problems.size ? { record_errors: [...problems.values()] } : {}),
			cleanup_errors: manifest.cleanup_errors ?? [],
			cleanup_notes: manifest.cleanup_notes ?? [],
			limitations: "Hooks cannot undo tool side effects already in progress. Cancellation stops new admission and leaves tabs/files untouched (use bootstrap_cleanup, or force_close after the grace period).",
			manifest,
		};
	}, undefined, options.signal);
}

export async function cancel(deps: RepairCleanupDeps, taskId: string, options: CancelOptions = {}): Promise<CancelResult> {
	assertDirectRunMutationAllowed(deps, taskId, "bootstrap_cancel", options.cwd);
	return cancelRun(deps, taskId, options);
}

/** Factory operation boundary only: the gate commits intent under the current manager's transaction. */
export async function cancelFactoryRun(
	deps: RepairCleanupDeps,
	taskId: string,
	gate: (manifest: BootstrapManifest, writeIntent: () => void) => void,
	cwd: string,
): Promise<CancelResult> {
	return cancelRun(deps, taskId, { cwd }, gate);
}

/**
 * Factory operation boundary only: advance eligible model-ladder / node-succession steps of a
 * factory-managed run under the run lock, re-checking managing-session authority via `gate`
 * before each commit, fence, or launch. Never evaluates automatic cleanup or releases capacity holds.
 */
export async function advanceFactoryRun(
	deps: RepairCleanupDeps,
	taskId: string,
	gate: (manifest: BootstrapManifest) => void,
	cwd: string,
	signal?: AbortSignal,
): Promise<{ advanced: boolean; committed: number; finalized: number }> {
	checkAbort(signal);
	if (!isFactoryManagedRun(deps, taskId, cwd)) {
		throw new Error("Factory run advancement requires a factory-managed run");
	}
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, cwd, true);
		const manifest = observeManifest(deps, loaded);
		if (manifest.session_dir_removed || manifest.status !== "applied") {
			return { advanced: false, committed: 0, finalized: 0 };
		}
		if (!needsAnySuccessionAdvance(manifest) && !needsAnyLadderAdvance(manifest)) {
			return { advanced: false, committed: 0, finalized: 0 };
		}
		const assertAuthority = () => gate(manifest);
		assertAuthority();
		const succDeps = { ...successionDeps(deps), assertAuthority };
		const first = await advanceModelLadders(manifest, succDeps);
		await advanceAllSuccessions(succDeps, manifest, signal);
		const second = await advanceModelLadders(manifest, succDeps);
		const committed = first.committed + second.committed;
		const finalized = first.finalized + second.finalized;
		return { advanced: committed > 0 || finalized > 0, committed, finalized };
	}, undefined, signal);
}

/**
 * Post-commit Factory terminal cleanup for a settled factory-managed run.
 * Closes recorded root, fallback, and succession Host terminals via `host.closeNode` while leaving
 * `manifest.status` as `"applied"` and retaining all session evidence. Defers to
 * `releaseFactoryCheckoutHolds` when a no-PID surviving-writer hold is still active.
 */
export async function closeFactoryRunTerminals(
	deps: RepairCleanupDeps,
	taskId: string,
	cwd: string,
): Promise<{ closed: number; errors: string[] }> {
	if (!isFactoryManagedRun(deps, taskId, cwd)) {
		throw new Error("Factory terminal cleanup requires a factory-managed run");
	}
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, cwd, true);
		const manifest = observeManifest(deps, loaded);
		if (manifest.session_dir_removed) return { closed: 0, errors: [] };
		if (hasNoProcessIdUncertainHold({ projectCwd: manifest.project_cwd, sessionDir: manifest.session_dir, runId: manifest.task_id })) {
			return { closed: 0, errors: [] };
		}
		if (!manifest.factory_managed) return { closed: 0, errors: ["Missing factory_managed metadata"] };
		const evidence = inspectFactoryReleaseState({
			taskId: manifest.task_id,
			token: manifest.token,
			sessionDir: manifest.session_dir,
			primaryMeta: manifest.factory_managed,
		});
		if (evidence.kind !== "released" || evidence.attempt_state !== "settled") {
			return { closed: 0, errors: ["Factory attempt is not settled"] };
		}
		const errors: string[] = [];
		const instanceIds = new Set<string>(manifest.pane_manifest.map(e => e.instance_id));
		let succRecords: ReturnType<typeof readNodeSuccessions> = [];
		try {
			succRecords = readNodeSuccessions(manifest.session_dir, manifest.task_id);
			for (const succ of succRecords) {
				instanceIds.add(succ.predecessor_instance_id);
				instanceIds.add(succ.successor_instance_id);
			}
		} catch (error) {
			errors.push(`Node successions unreadable: ${errorMessage(error)}`);
		}
		if (manifest.review_plan) {
			for (const loop of manifest.review_plan.loops) {
				if (loop.fallback?.instance_id) instanceIds.add(loop.fallback.instance_id);
			}
		}
		const allPanesClosed = manifest.pane_manifest.every(entry => entry.status === "closed" || entry.status === "planned");
		if (errors.length === 0 && allPanesClosed && hasValidFactoryTerminalsClosedMarker(manifest, instanceIds)) {
			return { closed: 0, errors: [] };
		}
		const host = deps.hostForManifest(manifest);
		const discoveryContext = host.createDiscoveryContext?.();
		let manifestChanged = false;
		let closed = 0;
		for (const entry of manifest.pane_manifest) {
			const res = await closeRecordedEntryTerminal(host, manifest, entry, undefined, discoveryContext);
			if (res.error) { errors.push(res.error); continue; }
			if (res.closed && entry.status !== "closed") {
				entry.status = "closed";
				manifestChanged = true;
				closed++;
			}
		}
		if (manifest.review_plan) {
			for (const loop of manifest.review_plan.loops) {
				if (!loop.fallback?.instance_id) continue;
				let esc: EscalationRecord | undefined;
				try { esc = readEscalation(manifest.session_dir, manifest.task_id, loop); }
				catch (error) { errors.push(`${loop.fallback.instance_id}: ${errorMessage(error)}`); continue; }
				if (!esc) continue;
				const res = await closeRecordedFallbackTerminal(host, manifest, loop, esc, undefined, discoveryContext);
				if (res.error) errors.push(res.error);
			}
		}
		for (const succ of succRecords) {
			const res = await closeRecordedSuccessionTerminal(host, manifest, succ, undefined, discoveryContext);
			if (res.error) errors.push(res.error);
		}
		if (manifestChanged) deps.store.save(manifest);
		if (errors.length === 0) {
			recordFactoryTerminalsClosed({
				sessionDir: manifest.session_dir,
				runId: manifest.task_id,
				token: manifest.token,
				instanceIds: [...instanceIds],
			});
		}
		return { closed, errors };
	});
}

function hasValidFactoryTerminalsClosedMarker(
	manifest: BootstrapManifest,
	requiredInstanceIds: ReadonlySet<string>,
): boolean {
	try {
		const markerPath = join(manifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE);
		if (!pathEntryExists(markerPath)) return false;
		const marker = readRegularJsonNoSymlink<unknown>(markerPath, "factory terminals closed marker");
		if (!marker || typeof marker !== "object" || Array.isArray(marker)) return false;
		const m = marker as Record<string, unknown>;
		if (
			m.version !== 1
			|| m.run_id !== manifest.task_id
			|| m.token !== manifest.token
			|| typeof m.verified_at !== "string"
			|| !Array.isArray(m.instance_ids)
			|| !m.instance_ids.every(id => typeof id === "string")
		) {
			return false;
		}
		const closedSet = new Set(m.instance_ids as string[]);
		for (const id of requiredInstanceIds) {
			if (!closedSet.has(id)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Post-commit Factory hold retirement for no-PID uncertain holds (`never_ready` / `unusable_pgid`).
 * Does nothing (and never touches the Host) unless the run actually has a no-PID surviving-writer hold.
 * Retires only after verifying every recorded terminal is closed, no ready PID is live/unreadable,
 * and (for `unusable_pgid`) the corrupt `.pgid.json` record is gone.
 */
export async function releaseFactoryCheckoutHolds(
	deps: RepairCleanupDeps,
	taskId: string,
	cwd: string,
): Promise<{ kept: KeptCheckoutHold[]; errors: string[] }> {
	if (!isFactoryManagedRun(deps, taskId, cwd)) {
		throw new Error("Factory checkout hold retirement requires a factory-managed run");
	}
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, cwd, true);
		const manifest = observeManifest(deps, loaded);
		if (manifest.session_dir_removed) return { kept: [], errors: [] };
		if (!hasNoProcessIdUncertainHold({ projectCwd: manifest.project_cwd, sessionDir: manifest.session_dir, runId: manifest.task_id })) {
			return { kept: [], errors: [] };
		}
		if (!manifest.factory_managed) return { kept: [], errors: ["Missing factory_managed metadata"] };
		const evidence = inspectFactoryReleaseState({
			taskId: manifest.task_id,
			token: manifest.token,
			sessionDir: manifest.session_dir,
			primaryMeta: manifest.factory_managed,
		});
		if (evidence.kind !== "released" || (evidence.attempt_state !== "cleared" && evidence.attempt_state !== "settled")) {
			return { kept: [], errors: ["Factory attempt is not cleared or settled"] };
		}
		const errors: string[] = [];
		const instanceIds = new Set<string>(manifest.pane_manifest.map(e => e.instance_id));
		let succRecords: ReturnType<typeof readNodeSuccessions> = [];
		try {
			succRecords = readNodeSuccessions(manifest.session_dir, manifest.task_id);
			for (const succ of succRecords) {
				instanceIds.add(succ.predecessor_instance_id);
				instanceIds.add(succ.successor_instance_id);
			}
		} catch (error) {
			errors.push(`Node successions unreadable: ${errorMessage(error)}`);
		}
		if (manifest.review_plan) {
			for (const loop of manifest.review_plan.loops) {
				if (!loop.fallback?.instance_id) continue;
				instanceIds.add(loop.fallback.instance_id);
			}
		}
		for (const instanceId of instanceIds) {
			if (!readyProcessStopped(manifest.session_dir, instanceId)) {
				errors.push(`Cannot verify terminal closed while ${instanceId} is alive or has unreadable readiness`);
			}
		}
		if (errors.length > 0) return { kept: [], errors };
		const host = deps.hostForManifest(manifest);
		const discoveryContext = host.createDiscoveryContext?.();
		let manifestChanged = false;
		for (const entry of manifest.pane_manifest) {
			const res = await closeRecordedEntryTerminal(host, manifest, entry, undefined, discoveryContext);
			if (res.error) { errors.push(res.error); continue; }
			if (res.closed) { entry.status = "closed"; manifestChanged = true; }
		}
		if (manifest.review_plan) {
			for (const loop of manifest.review_plan.loops) {
				if (!loop.fallback?.instance_id) continue;
				let esc: EscalationRecord | undefined;
				try { esc = readEscalation(manifest.session_dir, manifest.task_id, loop); }
				catch (error) { errors.push(`${loop.fallback.instance_id}: ${errorMessage(error)}`); continue; }
				if (!esc) continue;
				const res = await closeRecordedFallbackTerminal(host, manifest, loop, esc, undefined, discoveryContext);
				if (res.error) errors.push(res.error);
			}
		}
		for (const succ of succRecords) {
			const res = await closeRecordedSuccessionTerminal(host, manifest, succ, undefined, discoveryContext);
			if (res.error) errors.push(res.error);
		}
		if (errors.length > 0) return { kept: [], errors };
		if (manifestChanged) deps.store.save(manifest);
		recordFactoryTerminalsClosed({
			sessionDir: manifest.session_dir,
			runId: manifest.task_id,
			token: manifest.token,
			instanceIds: [...instanceIds],
		});
		const kept = releaseCheckoutObservationRun({
			projectCwd: manifest.project_cwd,
			runId: manifest.task_id,
			sessionDir: manifest.session_dir,
			releaseGroups: true,
			verifiedAllClosed: true,
		});
		return { kept, errors: [] };
	});
}

function releaseRecoveredOwnership(
	sessionDir: string,
	runId: string,
	nodeId: string,
	personaName: string,
	instanceId: string,
	attemptId: string | undefined,
	nowIso: string,
): void {
	const ownFile = ownershipPath(sessionDir, instanceId);
	if (!existsSync(ownFile)) return;
	try {
		const existing = parseOwnershipRecord(readJson<unknown>(ownFile), {
			run_id: runId,
			instance_id: instanceId,
			node_id: nodeId,
			persona_name: personaName,
			...(attemptId !== undefined ? { attempt_id: attemptId } : {}),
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
			released_at: nowIso,
		}));
	} catch { /* leave unreadable ownership untouched so settlement fails closed */ }
}

/**
 * Factory operation boundary only: verify and settle one stopped Node's uncertain checkout hold
 * (including any review-loop fallback Persona and its successions) without touching siblings,
 * recording a terminal non-success outcome so the independent sibling finishes and the Run settles
 * as failed/blocked without triggering automatic Restart.
 */
export async function recoverFactoryNodeHold(
	deps: RepairCleanupDeps,
	taskId: string,
	nodeId: string,
	gate: (manifest: BootstrapManifest) => void,
	cwd: string,
	signal?: AbortSignal,
): Promise<{
	recovered: boolean;
	node_id: string;
	instance_id: string;
	settled_successions: number;
	kept_holds: KeptCheckoutHold[];
	reason: string;
}> {
	checkAbort(signal);
	if (!isFactoryManagedRun(deps, taskId, cwd)) {
		throw new Error("Factory node hold recovery requires a factory-managed run");
	}
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, cwd, true);
		const manifest = observeManifest(deps, loaded);
		gate(manifest);
		if (manifest.session_dir_removed) {
			throw new Error("Cannot recover node hold after session directory removal");
		}
		const matches = manifest.pane_manifest.filter(e => e.node_id === nodeId);
		if (matches.length !== 1) {
			throw new Error(`Expected exactly one node matching "${nodeId}", found ${matches.length}`);
		}
		const entry = matches[0]!;
		const loop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, entry.instance_id) : undefined;
		const fallbackLoop = loop?.target === entry.instance_id && loop.fallback?.instance_id ? loop : undefined;
		const attempt = attemptRecord(manifest, entry);
		const holdRecoveredFile = join(manifest.session_dir, `${entry.instance_id}.hold-recovered.json`);
		const needsNonLadderOutcome = (): boolean => {
			if (entry.model_ladder?.length || loop || !attempt) return false;
			if (existsSync(resultPath(manifest.session_dir, attempt.key))) return false;
			const dispFile = dispositionPath(manifest.session_dir, attempt.key);
			if (!existsSync(dispFile)) return true;
			try { return parseDisposition(readJson<unknown>(dispFile), attempt.expected).state === "needs_attention"; }
			catch { return false; }
		};
		let esc: EscalationRecord | undefined;
		if (fallbackLoop) {
			try {
				esc = readEscalation(manifest.session_dir, manifest.task_id, fallbackLoop);
			} catch (error) {
				return {
					recovered: false,
					node_id: entry.node_id,
					instance_id: entry.instance_id,
					settled_successions: 0,
					kept_holds: [{ node_id: entry.node_id, instance_id: fallbackLoop.fallback!.instance_id!, reason: "unverified_writer" }],
					reason: `Cannot read fallback escalation for ${entry.node_id}: ${errorMessage(error)}`,
				};
			}
		}
		const succRecords = [
			...readNodeSuccessions(manifest.session_dir, manifest.task_id, entry.instance_id),
			...(esc ? readNodeSuccessions(manifest.session_dir, manifest.task_id, esc.fallback_instance_id) : []),
		];
		const launchOwnerIds = [entry.instance_id, ...(esc ? [esc.fallback_instance_id] : [])];
		const subsetInstanceIds = [...new Set([
			...launchOwnerIds,
			...succRecords.flatMap(succ => [succ.predecessor_instance_id, succ.successor_instance_id]),
		])];
		const hasUncertainHold = hasUncertainCheckoutHoldForInstances({
			projectCwd: manifest.project_cwd,
			sessionDir: manifest.session_dir,
			runId: manifest.task_id,
			instanceIds: subsetInstanceIds,
		});
		const hasUncertainSuccession = succRecords.some(s => s.phase === "uncertain" && !s.checkout_hold_settled);
		const hasUncertainEscalation = Boolean(esc && esc.phase === "uncertain" && !esc.checkout_hold_settled);
		const hasUnfinishedRecovery = Boolean(
			(succRecords.some(s => s.phase === "uncertain" && s.checkout_hold_settled) &&
				((entry.model_ladder?.length && !readLadderFinal(manifest.session_dir, manifest.task_id, entry.instance_id)) ||
					(loop && !readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version)))) ||
			(esc?.checkout_hold_settled && loop && !readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version)) ||
			(existsSync(holdRecoveredFile) && needsNonLadderOutcome()),
		);
		if (!hasUncertainHold && !hasUncertainSuccession && !hasUncertainEscalation && !hasUnfinishedRecovery) {
			return {
				recovered: false,
				node_id: entry.node_id,
				instance_id: entry.instance_id,
				settled_successions: 0,
				kept_holds: [],
				reason: `${entry.node_id} has no uncertain checkout hold, uncertain succession, or uncertain escalation to recover`,
			};
		}
		for (const ownerId of launchOwnerIds) {
			if (isLaunchOwnerAlive(manifest.session_dir, ownerId)) {
				return {
					recovered: false,
					node_id: entry.node_id,
					instance_id: entry.instance_id,
					settled_successions: 0,
					kept_holds: [{ node_id: entry.node_id, instance_id: ownerId, reason: "writer_alive" }],
					reason: `${entry.node_id} (${ownerId}) has an active launch owner`,
				};
			}
		}
		for (const instanceId of subsetInstanceIds) {
			if (!readyProcessStopped(manifest.session_dir, instanceId)) {
				const rdyFile = readyPath(manifest.session_dir, instanceId);
				let pid: number | undefined;
				try {
					const ready = parseWorkerReady(readJson<unknown>(rdyFile));
					if (Number.isInteger(ready.pid)) pid = ready.pid;
				} catch { /* leave undefined for unverified */ }
				return {
					recovered: false,
					node_id: entry.node_id,
					instance_id: entry.instance_id,
					settled_successions: 0,
					kept_holds: [{
						node_id: entry.node_id,
						instance_id: instanceId,
						...(pid !== undefined ? { pid } : {}),
						reason: pid !== undefined ? "writer_alive" : "unverified_writer",
					}],
					reason: `${entry.node_id} (${instanceId}) is still alive or has unreadable readiness`,
				};
			}
		}
		// Verify command/delegate local execution (process group / systemd scope) is stopped before releasing holds.
		if (attempt && ownsLocalExecution(manifest, entry, attempt.key)) {
			const graceMs = manifest.cancel_grace_ms ?? DEFAULT_CANCEL_GRACE_MS;
			const stop = await stopLocalExecution(deps, manifest, entry, attempt.key, attempt.expected, graceMs);
			if (!stop.verifiedDead) {
				return {
					recovered: false,
					node_id: entry.node_id,
					instance_id: entry.instance_id,
					settled_successions: 0,
					kept_holds: [{ node_id: entry.node_id, instance_id: entry.instance_id, reason: "unverified_writer" }],
					reason: stop.reason ?? `${entry.node_id} local execution could not be verified stopped`,
				};
			}
		}
		gate(manifest);
		const host = deps.hostForManifest(manifest);
		const discoveryContext = host.createDiscoveryContext?.();
		const closeErrors: string[] = [];
		const rootClose = await closeRecordedEntryTerminal(host, manifest, entry, signal, discoveryContext);
		if (rootClose.error) closeErrors.push(rootClose.error);
		if (esc && fallbackLoop) {
			const fbClose = await closeRecordedFallbackTerminal(host, manifest, fallbackLoop, esc, signal, discoveryContext);
			if (fbClose.error) closeErrors.push(fbClose.error);
		}
		for (const succ of succRecords) {
			const succClose = await closeRecordedSuccessionTerminal(host, manifest, succ, signal, discoveryContext);
			if (succClose.error) closeErrors.push(succClose.error);
		}
		if (closeErrors.length > 0) {
			return {
				recovered: false,
				node_id: entry.node_id,
				instance_id: entry.instance_id,
				settled_successions: 0,
				kept_holds: [{ node_id: entry.node_id, instance_id: entry.instance_id, reason: "unverified_writer" }],
				reason: `Failed to close recorded terminal(s) for ${entry.node_id}: ${closeErrors.join("; ")}`,
			};
		}
		gate(manifest);
		const kept = releaseCheckoutObservationRun({
			projectCwd: manifest.project_cwd,
			runId: manifest.task_id,
			sessionDir: manifest.session_dir,
			instanceIds: subsetInstanceIds,
			verifiedNodeClosed: true,
		});
		if (kept.length > 0) {
			return {
				recovered: false,
				node_id: entry.node_id,
				instance_id: entry.instance_id,
				settled_successions: 0,
				kept_holds: kept,
				reason: `Checkout observation hold kept for ${entry.node_id}: ${kept.map(formatFactoryKeptHoldNote).join("; ")}`,
			};
		}
		if (entry.status !== "closed" && entry.status !== "planned") {
			entry.status = "closed";
			deps.store.save(manifest);
		}
		let settledSuccessions = 0;
		for (const succ of succRecords) {
			if (succ.phase !== "uncertain" || succ.checkout_hold_settled) continue;
			updateNodeSuccession(manifest.session_dir, manifest.task_id, succ.root_instance_id, succ.sequence, () => ({
				checkout_hold_settled: true,
			}));
			settledSuccessions++;
		}
		if (esc && fallbackLoop && !esc.checkout_hold_settled) {
			updateEscalation(manifest.session_dir, manifest.task_id, fallbackLoop, () => ({ checkout_hold_settled: true }));
		}
		const nowIso = new Date(deps.now()).toISOString();
		const recoveryReason = `Uncertain hold recovered for stopped node ${entry.node_id} (unknown effects)`;
		const rootSuccs = succRecords.filter(s => s.root_instance_id === entry.instance_id);
		const latestRootSucc = rootSuccs.at(-1);
		if (entry.model_ladder?.length && !readLadderFinal(manifest.session_dir, manifest.task_id, entry.instance_id)) {
			const lastAttempt = latestRootSucc ? attemptNumber(latestRootSucc.successor_attempt_id) : 1;
			const lastInstanceId = latestRootSucc?.successor_instance_id ?? entry.instance_id;
			const lastAttemptId = latestRootSucc?.successor_attempt_id ?? (manifest.review_plan ? `${entry.instance_id}.1` : (entry.attempt_id ?? `${entry.instance_id}.1`));
			const lastKey = manifest.review_plan ? lastAttemptId : lastInstanceId;
			const pos = resolveRecoveredLadderPosition({
				manifest,
				entry,
				rootInstanceId: entry.instance_id,
				ladder: entry.model_ladder,
				latestAttempt: lastAttempt,
				latestModel: latestRootSucc?.successor_model ?? entry.expected_model,
			});
			writeLadderFinal(manifest.session_dir, {
				version: 1,
				run_id: manifest.task_id,
				node_id: entry.node_id,
				root_instance_id: entry.instance_id,
				final_outcome: "failure",
				last_attempt: lastAttempt,
				last_instance_id: lastInstanceId,
				last_attempt_id: lastAttemptId,
				last_key: lastKey,
				last_model: pos.model,
				last_rung_index: pos.rung_index,
				last_try_in_rung: pos.try_in_rung,
				reason: recoveryReason,
				finalized_at: nowIso,
			}, true);
		}
		if (esc && fallbackLoop?.fallback?.model_ladder?.length && !readLadderFinal(manifest.session_dir, manifest.task_id, esc.fallback_instance_id)) {
			const fbSuccs = succRecords.filter(s => s.root_instance_id === esc.fallback_instance_id);
			const latestFbSucc = fbSuccs.at(-1);
			const fbAtt = latestFbSucc ? attemptNumber(latestFbSucc.successor_attempt_id) : esc.fallback_attempt;
			const fbInst = latestFbSucc?.successor_instance_id ?? esc.fallback_instance_id;
			const fbAttId = latestFbSucc?.successor_attempt_id ?? `${esc.fallback_instance_id}.${fbAtt}`;
			const pos = resolveRecoveredLadderPosition({
				manifest,
				entry,
				rootInstanceId: esc.fallback_instance_id,
				ladder: fallbackLoop.fallback.model_ladder,
				latestAttempt: fbAtt,
				latestModel: latestFbSucc?.successor_model ?? esc.fallback_model,
			});
			writeLadderFinal(manifest.session_dir, {
				version: 1,
				run_id: manifest.task_id,
				node_id: entry.node_id,
				root_instance_id: esc.fallback_instance_id,
				final_outcome: "failure",
				last_attempt: fbAtt,
				last_instance_id: fbInst,
				last_attempt_id: fbAttId,
				last_key: manifest.review_plan ? fbAttId : fbInst,
				last_model: pos.model,
				last_rung_index: pos.rung_index,
				last_try_in_rung: pos.try_in_rung,
				reason: recoveryReason,
				finalized_at: nowIso,
			}, true);
		}
		// Release ownership for the recovered node, all its successions, and any fallback instance.
		releaseRecoveredOwnership(
			manifest.session_dir,
			manifest.task_id,
			entry.node_id,
			entry.persona_name,
			entry.instance_id,
			manifest.review_plan ? `${entry.instance_id}.1` : undefined,
			nowIso,
		);
		for (const succ of succRecords) {
			const isFb = esc && succ.root_instance_id === esc.fallback_instance_id;
			releaseRecoveredOwnership(
				manifest.session_dir,
				manifest.task_id,
				entry.node_id,
				succ.successor_persona,
				succ.successor_instance_id,
				manifest.review_plan ? attemptKey(manifest.review_plan, succ.successor_instance_id, isFb ? esc!.fallback_attempt : 1) : succ.successor_attempt_id,
				nowIso,
			);
		}
		if (esc) {
			releaseRecoveredOwnership(
				manifest.session_dir,
				manifest.task_id,
				entry.node_id,
				esc.fallback_persona,
				esc.fallback_instance_id,
				manifest.review_plan ? attemptKey(manifest.review_plan, esc.fallback_instance_id, esc.fallback_attempt) : undefined,
				nowIso,
			);
		}
		// Settle the review loop as a builder failure so reviewers/middle nodes block and the loop finalizes (no parked state left).
		if (loop && !readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version)) {
			const rootCfgPath = join(manifest.session_dir, `${entry.instance_id}.config.json`);
			if (pathEntryExists(rootCfgPath)) {
				const rootCfg = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(rootCfgPath, "recovered node worker config"));
				const failureExec = { state: "failed" as const, reason: recoveryReason, causes: [{ node_id: entry.node_id, state: "failed" as const, reason: recoveryReason }] };
				const settleCfg = esc ? { ...rootCfg, instance_id: esc.fallback_instance_id, attempt_id: `${esc.fallback_instance_id}.${esc.fallback_attempt}` } : rootCfg;
				settleReviewFailure(settleCfg, failureExec, undefined, { suppressCapacityEscalation: true });
			}
		} else if (!entry.model_ladder?.length && !loop) {
			// Record a durable recovery marker so factory settlement suppresses automatic Restart (unknown effects).
			atomicJson(holdRecoveredFile, {
				version: 1,
				run_id: manifest.task_id,
				node_id: entry.node_id,
				instance_id: entry.instance_id,
				...(attempt?.attempt_id !== undefined ? { attempt_id: attempt.attempt_id } : {}),
				reason: recoveryReason,
				recovered_at: nowIso,
			}, true);
			if (attempt && !existsSync(resultPath(manifest.session_dir, attempt.key))) {
				const dispFile = dispositionPath(manifest.session_dir, attempt.key);
				if (!existsSync(dispFile)) {
					atomicJson(
						dispFile,
						dispositionRecord({ ...entry, attempt_id: attempt.attempt_id, task_id: manifest.task_id }, "blocked", recoveryReason, [], nowIso),
						true,
					);
				} else {
					try {
						const existing = parseDisposition(readJson<unknown>(dispFile), attempt.expected);
						if (existing.state === "needs_attention") {
							atomicJson(
								dispFile,
								dispositionRecord(
									{ ...entry, attempt_id: attempt.attempt_id, task_id: manifest.task_id },
									"blocked",
									recoveryReason,
									existing.causes,
									nowIso,
									existing.command_evidence,
									existing.delegate_evidence,
								),
								true,
							);
						}
					} catch { /* leave unreadable disposition untouched so settlement fails closed */ }
				}
			}
		}
		return {
			recovered: true,
			node_id: entry.node_id,
			instance_id: entry.instance_id,
			settled_successions: settledSuccessions,
			kept_holds: [],
			reason: `Settled uncertain hold for stopped node ${entry.node_id}`,
		};
	}, undefined, signal);
}

export async function cleanup(
	deps: RepairCleanupDeps,
	taskId: string,
	tabIds?: string[],
	deleteSessionFiles = false,
	cwd?: string,
	signal?: AbortSignal,
	agentNames?: string[],
): Promise<BootstrapManifest> {
	assertDirectRunMutationAllowed(deps, taskId, "bootstrap_cleanup", cwd);
	return withRunLock(join(deps.store.indexRoot, taskId), async () => {
		const loaded = deps.store.load(taskId, cwd, true);
		assertTabIdsSupportedForManifest(loaded, tabIds);
		const manifest = reconcileRun(deps, loaded, true);
		if (manifest.status === "cleaned" && (!deleteSessionFiles || manifest.session_dir_removed)) {
			if (!manifest.cleanup_errors?.length && !tabIds?.length && !agentNames?.length) {
				const allClosed = manifest.pane_manifest.every(entry => entry.status === "closed" || entry.status === "planned");
				if (allClosed) {
					let finalizedAny = false;
					if (!manifest.session_dir_removed) {
						for (const entry of manifest.pane_manifest) {
							if (entry.status !== "closed" || !entry.model_ladder?.length) continue;
							if (finalizeCancelledLadderEntry(manifest, entry)) finalizedAny = true;
						}
					}
					const kept = releaseCheckoutObservationRun({
						projectCwd: manifest.project_cwd, runId: manifest.task_id, sessionDir: manifest.session_dir,
						releaseGroups: true, verifiedAllClosed: true,
					});
					const prevNotes = manifest.cleanup_notes ?? [];
					const retainedNotes = prevNotes.filter(note => !note.startsWith(KEPT_HOLD_NOTE_PREFIX));
					for (const hold of kept) {
						const note = formatKeptHoldNote(hold);
						if (!retainedNotes.includes(note)) retainedNotes.push(note);
					}
					if (finalizedAny || JSON.stringify(prevNotes) !== JSON.stringify(retainedNotes)) {
						manifest.cleanup_notes = retainedNotes;
						deps.store.save(manifest);
					}
				}
			}
			return manifest;
		}
		const selected = resolveSelectedAgents(manifest, agentNames, tabIds);
		const subset = tabIds !== undefined || agentNames !== undefined;
		if (!subset && manifest.review_plan && !manifest.session_dir_removed) {
			try { finishReviewFinalizations(manifest.session_dir, taskId, manifest.review_plan, manifest.topology, manifest.version); }
			catch (error) {
				manifest.cleanup_errors = [errorMessage(error)];
				manifest.status = "error";
				manifest.phase = "cleanup-incomplete";
				deps.store.save(manifest);
				return manifest;
			}
		}
		// A full cleanup ends the run: children still at the readiness barrier must exit. A subset close does not.
		if (!subset && !manifest.session_dir_removed) atomicJson(join(manifest.session_dir, "abort.json"), { task_id: taskId, token: manifest.token, error: "Run cleaned up" });
		await closeOwnedEntries(deps, manifest, selected, subset, signal);
		if (!manifest.session_dir_removed) {
			for (const entry of selected) {
				if (entry.status !== "closed" || !entry.model_ladder?.length) continue;
				if (manifest.cleanup_errors?.some(err =>
					err.startsWith("Node successions:") ||
					err.startsWith(`${nodeLabel(entry)}:`) ||
					err.startsWith(`${nodeLabel(entry)} (`) ||
					err.startsWith(`${entry.node_id} (`)
				)) continue;
				const activeSucc = activeLadderSuccessor(manifest, entry);
				if (activeSucc && !manifest.cleanup_errors?.some(err => err.includes(activeSucc.launch.instance_id))) {
					const rdyFile = readyPath(manifest.session_dir, activeSucc.launch.instance_id);
					if (existsSync(rdyFile)) {
						// Wait up to 1s like force-close so a late-exiting successor finalizes cleanly as cancelled.
						const waitEnd = Date.now() + 1000;
						for (;;) {
							try {
								const ready = parseWorkerReady(readJson<unknown>(rdyFile));
								if (!processAlive(ready)) break;
							} catch {
								break;
							}
							if (Date.now() >= waitEnd) break;
							await delay(20);
						}
					}
				}
				finalizeCancelledLadderEntry(manifest, entry);
			}
		}
		if (manifest.status === "cleaned" && deleteSessionFiles && !manifest.session_dir_removed) {
			deps.store.assertDirectory(manifest);
			rmSync(manifest.session_dir, { recursive: true });
			manifest.session_dir_removed = true;
			manifest.session_files_deleted = true;
		}
		deps.store.save(manifest);
		if (manifest.status === "cleaned") {
			deps.store.removeLaunchHandlesRecovery(taskId, manifest.session_dir_removed ? undefined : manifest.session_dir);
		}
		return manifest;
	}, undefined, signal);
}

function assertRunAcceptsSteeringNotes(
	taskId: string,
	manifest: BootstrapManifest,
	runContext: SteeringRunContext,
	outcomeState: string,
): void {
	if (manifest.session_dir_removed || manifest.status === "cleaned") {
		throw new Error(`Run "${taskId}" is cleaned or its session directory is unavailable`);
	}
	if (manifest.status === "error") {
		throw new Error(`Run "${taskId}" is in error state (${manifest.phase}) and cannot accept steering notes`);
	}
	if (runContext.run_cancelled) {
		throw new Error(`Run "${taskId}" is cancelled and cannot accept steering notes`);
	}
	if (runContext.outcome_terminal) {
		throw new Error(`Run "${taskId}" has already settled (${outcomeState}) and cannot accept steering notes`);
	}
}

function matchPersonaEntries(
	manifest: BootstrapManifest,
	taskId: string,
	rawPersonaName: string,
): { canonicalPersona: string; entries: BootstrapManifest["pane_manifest"] } {
	const wantedPersona = rawPersonaName.trim();
	if (!wantedPersona) {
		throw new Error("Persona name cannot be empty in @persona:<name>");
	}
	const safePersonaLabel = scrubSteeringNoteText(wantedPersona, { maxChars: 120, redactGenericPaths: true }) || "<invalid>";
	const entries = manifest.pane_manifest.filter(
		entry => entry.persona_name.toLowerCase() === wantedPersona.toLowerCase(),
	);
	if (entries.length === 0) {
		throw new Error(`Unknown persona "${safePersonaLabel}" in run "${taskId}"`);
	}
	return { canonicalPersona: entries[0]!.persona_name, entries };
}

function resolvePostWriteSteeringStatus(
	deps: ObservationDeps,
	taskId: string,
	cwd: string | undefined,
	manifest: BootstrapManifest,
	items: ReadonlyArray<{ record: SteeringNoteRecord; initialMode: SteerableNodeMode }>,
): Array<ProjectedSteeringNote & {
	target_mode: SteerableNodeMode;
	concurrently_finished?: boolean;
	post_state_label?: string;
}> {
	const claimedById = new Set<string>();
	let anyUnclaimed = false;
	for (const { record } of items) {
		try {
			if (pathEntryExists(steeringClaimPath(manifest.session_dir, record.note_id))) {
				claimedById.add(record.note_id);
			} else {
				anyUnclaimed = true;
			}
		} catch {
			anyUnclaimed = true;
		}
	}
	let post: ReturnType<typeof steeringContext> | undefined;
	if (anyUnclaimed) {
		try {
			post = steeringContext(deps, taskId, cwd);
		} catch {
			// Never throw after notes have already been durably written.
		}
	}
	return items.map(({ record, initialMode }) => {
		let targetMode: SteerableNodeMode = initialMode;
		let concurrentlyFinished = false;
		let postStateLabel: string | undefined;
		let state: ProjectedSteeringNote["state"] = "pending";
		if (claimedById.has(record.note_id)) {
			state = "consumed";
		} else if (post) {
			try {
				const postNode = post.nodesByInstance.get(record.instance_id);
				const postEligibility = postNode
					? resolveNodeSteerability(post.runContext, postNode, { requireLiveWorker: true })
					: undefined;
				if (!postEligibility || !postEligibility.steerable) {
					concurrentlyFinished = true;
					postStateLabel = postEligibility ? postEligibility.stateLabel : "unavailable";
					state = "unconsumed";
				} else {
					targetMode = postEligibility.mode;
				}
			} catch {
				// Never throw after notes have already been durably written.
			}
		}
		return {
			note_id: record.note_id,
			seq: record.seq,
			task_id: record.task_id,
			node_id: record.node_id,
			instance_id: record.instance_id,
			created_at: record.created_at,
			author: record.author,
			text: record.text,
			state,
			target_mode: targetMode,
			...(concurrentlyFinished ? { concurrently_finished: true, post_state_label: postStateLabel } : {}),
		};
	});
}

export function addSteeringNote(
	deps: ObservationDeps,
	taskId: string,
	nodeId: string,
	text: string,
	cwd?: string,
): ProjectedSteeringNote & {
	target_mode: SteerableNodeMode;
	concurrently_finished?: boolean;
	post_state_label?: string;
} {
	const { status, runContext, nodesByInstance } = steeringContext(deps, taskId, cwd);
	const { manifest } = status;
	assertRunAcceptsSteeringNotes(taskId, manifest, runContext, status.outcome.state);
	const wantedNode = assertSimpleIdentifier(nodeId, "node_id").toLowerCase();
	const entry = manifest.pane_manifest.find(item => item.node_id.toLowerCase() === wantedNode);
	if (!entry) {
		throw new Error(`Unknown node_id "${nodeId}" in run "${taskId}"`);
	}
	const nodeState = nodesByInstance.get(entry.instance_id);
	if (!nodeState) {
		throw new Error(`Node "${entry.node_id}" state is unavailable in run "${taskId}"`);
	}
	const eligibility = resolveNodeSteerability(runContext, nodeState, { requireLiveWorker: true });
	if (!eligibility.steerable) {
		throw new Error(eligibility.reason);
	}
	const speaker = entry.model_ladder?.length && !manifest.session_dir_removed
		? resolveLadderNodeSpeaker(manifest.session_dir, manifest.task_id, entry.instance_id)
		: { state: "not_ladder" as const };
	const targetInstanceId = speaker.state === "waiting"
		? speaker.active_instance_id
		: speaker.state === "done"
			? speaker.final.last_instance_id
			: entry.instance_id;
	const record = createSteeringNoteRecord({
		sessionDir: manifest.session_dir,
		taskId: manifest.task_id,
		runToken: manifest.token,
		nodeId: entry.node_id,
		instanceId: targetInstanceId,
		text,
		durable: Boolean(manifest.factory_managed),
	});
	return resolvePostWriteSteeringStatus(deps, taskId, cwd, manifest, [{ record, initialMode: eligibility.mode }])[0]!;
}

export function cancelSteeringNote(
	deps: ObservationDeps,
	taskId: string,
	noteId: string,
	cwd?: string,
): ProjectedSteeringNote {
	const { status, runContext, nodesByInstance } = steeringContext(deps, taskId, cwd);
	const { manifest } = status;
	if (manifest.session_dir_removed) {
		throw new MissingSteeringSessionError(taskId, manifest.status === "cleaned");
	}
	try {
		return cancelSteeringNoteRecord({
			sessionDir: manifest.session_dir,
			taskId: manifest.task_id,
			runToken: manifest.token,
			noteId,
			runContext,
			nodesByInstance,
			durable: Boolean(manifest.factory_managed),
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(manifest.session_dir)) {
			throw new MissingSteeringSessionError(taskId, manifest.status === "cleaned");
		}
		throw error;
	}
}

export type BroadcastSteeringTarget =
	| { kind: "all" }
	| { kind: "persona"; personaName: string };

export interface BroadcastSteeringNoteResult {
	task_id: string;
	target: { kind: "all" } | { kind: "persona"; persona_name: string };
	created: Array<ProjectedSteeringNote & {
		target_mode: SteerableNodeMode;
		concurrently_finished?: boolean;
		post_state_label?: string;
	}>;
	skipped: Array<{
		node_id: string;
		instance_id: string;
		persona_name: string;
		state_label: string;
		reason: string;
	}>;
}

export function broadcastSteeringNote(
	deps: ObservationDeps,
	taskId: string,
	target: BroadcastSteeringTarget,
	text: string,
	cwd?: string,
): BroadcastSteeringNoteResult {
	const { status, runContext, nodesByInstance } = steeringContext(deps, taskId, cwd);
	const { manifest } = status;
	assertRunAcceptsSteeringNotes(taskId, manifest, runContext, status.outcome.state);

	let matchedEntries = manifest.pane_manifest;
	let canonicalPersona = "";
	if (target.kind === "persona") {
		const matched = matchPersonaEntries(manifest, taskId, target.personaName);
		canonicalPersona = matched.canonicalPersona;
		matchedEntries = matched.entries;
	}

	const eligible: Array<{ entry: typeof matchedEntries[number]; mode: SteerableNodeMode }> = [];
	const skipped: BroadcastSteeringNoteResult["skipped"] = [];
	for (const entry of matchedEntries) {
		const nodeState = nodesByInstance.get(entry.instance_id);
		if (!nodeState) {
			skipped.push({
				node_id: entry.node_id,
				instance_id: entry.instance_id,
				persona_name: entry.persona_name,
				state_label: "unavailable",
				reason: `Node "${entry.node_id}" state is unavailable in run "${taskId}"`,
			});
			continue;
		}
		const eligibility = resolveNodeSteerability(runContext, nodeState, { requireLiveWorker: true });
		if (!eligibility.steerable) {
			skipped.push({
				node_id: entry.node_id,
				instance_id: entry.instance_id,
				persona_name: entry.persona_name,
				state_label: eligibility.stateLabel,
				reason: eligibility.reason,
			});
			continue;
		}
		eligible.push({ entry, mode: eligibility.mode });
	}

	if (eligible.length === 0) {
		const detail = skipped.length > 0 ? `: ${skipped.map(s => `${s.node_id} (${s.state_label})`).join("; ")}` : "";
		if (target.kind === "persona") {
			throw new Error(`No eligible nodes for persona "${canonicalPersona}" in run "${taskId}"${detail}`);
		}
		throw new Error(`Run "${taskId}" has no eligible Agent Nodes for steering${detail}`);
	}

	const resolveTargetInstance = (entry: AgentLaunch): string => {
		if (!entry.model_ladder?.length || manifest.session_dir_removed) return entry.instance_id;
		const speaker = resolveLadderNodeSpeaker(manifest.session_dir, manifest.task_id, entry.instance_id);
		return speaker.state === "waiting"
			? speaker.active_instance_id
			: speaker.state === "done"
				? speaker.final.last_instance_id
				: entry.instance_id;
	};
	const targetEntries = eligible.map(item => ({
		...item,
		targetInstanceId: resolveTargetInstance(item.entry),
	}));
	const records = createSteeringNoteRecordsBatch({
		sessionDir: manifest.session_dir,
		taskId: manifest.task_id,
		runToken: manifest.token,
		targets: targetEntries.map(item => ({ nodeId: item.entry.node_id, instanceId: item.targetInstanceId })),
		text,
		durable: Boolean(manifest.factory_managed),
	});

	const modeByInstance = new Map(targetEntries.map(item => [item.targetInstanceId, item.mode]));
	const created = resolvePostWriteSteeringStatus(
		deps,
		taskId,
		cwd,
		manifest,
		records.map(record => ({ record, initialMode: modeByInstance.get(record.instance_id) ?? "waiting" })),
	);

	return {
		task_id: manifest.task_id,
		target: target.kind === "persona" ? { kind: "persona", persona_name: canonicalPersona } : { kind: "all" },
		created,
		skipped,
	};
}

export type BulkCancelSteeringTarget =
	| { kind: "all" }
	| { kind: "persona"; personaName: string }
	| { kind: "note_ids"; noteIds: string[] };

export interface BulkCancelSteeringResult {
	task_id: string;
	cancelled: ProjectedSteeringNote[];
	not_cancelled: Array<{
		note_id: string;
		node_id?: string;
		state?: SteeringEffectiveState | "unknown";
		reason: string;
	}>;
}

export function cancelSteeringNotesBulk(
	deps: ObservationDeps,
	taskId: string,
	target: BulkCancelSteeringTarget,
	cwd?: string,
): BulkCancelSteeringResult {
	const { status, runContext, nodesByInstance } = steeringContext(deps, taskId, cwd);
	const { manifest } = status;
	if (manifest.session_dir_removed) {
		throw new MissingSteeringSessionError(taskId, manifest.status === "cleaned");
	}
	try {
		let noteIds: string[];
		if (target.kind === "note_ids") {
			noteIds = target.noteIds;
		} else {
			let instanceFilter: Set<string> | undefined;
			if (target.kind === "persona") {
				const { entries } = matchPersonaEntries(manifest, taskId, target.personaName);
				instanceFilter = new Set(entries.map(entry => entry.instance_id));
			}
			const records = readSteeringRecords(manifest.session_dir, { task_id: manifest.task_id, run_token: manifest.token });
			const projected = projectSteeringNotes(records, runContext, nodesByInstance);
			noteIds = projected
				.filter(note => note.state === "pending" && (!instanceFilter || instanceFilter.has(note.instance_id)))
				.map(note => note.note_id);
		}
		if (noteIds.length === 0) {
			return { task_id: manifest.task_id, cancelled: [], not_cancelled: [] };
		}
		const result = cancelSteeringNotesBatch({
			sessionDir: manifest.session_dir,
			taskId: manifest.task_id,
			runToken: manifest.token,
			noteIds,
			runContext,
			nodesByInstance,
			durable: Boolean(manifest.factory_managed),
		});
		return { task_id: manifest.task_id, ...result };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && !existsSync(manifest.session_dir)) {
			throw new MissingSteeringSessionError(taskId, manifest.status === "cleaned");
		}
		throw error;
	}
}
