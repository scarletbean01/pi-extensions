/**
 * Shared agent-succession engine:
 *   1. Read committed durable record & verify no contradiction or interruption.
 *   2. Prove the previous Agent stopped (fail closed to `uncertain` & keep checkout hold).
 *   3. Prepare bound successor launch files without live substitution & enter `launching`.
 *   4. Launch through Host (persisting partial handles on update) and confirm identity & model.
 *   5. Deliver the durable offer wake-up (Coms first, then pane wake-up fallback).
 *
 * Used by BOTH `decision.fallback` (`review_fallback`) and node-failure succession (`node_failure`).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cancelPath, runCancelPath, type ProgressSnapshot } from "./cancellation.ts";
import { holdCheckoutObservationForSuccession, nodeCooperationGroupForRoot, releaseCheckoutObservationGroup, shouldHoldCheckoutOnNormalSuccession } from "./checkout-observation.ts";
import {
	contradictoryAdmissionReason, contradictoryNodeSuccessionReason, escalationFailureNotification, handoffClaimPath, handoffOfferPath,
	markHandoffQueued, nodeSuccessionNotification, parseHandoffOffer, sendViaUnixComs, writeEscalationFailureOffer, writeNodeSuccessionOffer,
	type HandoffOffer,
} from "./handoff.ts";
import type { Host } from "./host.ts";
import type { HostBackendName, HostNodeRef } from "./host-backend.ts";
import {
	prepareFallbackWorkerLaunch, prepareNodeSuccessionWorkerLaunch, type RegistryEntry,
} from "./launch.ts";
import { modelMatches } from "./model-utils.ts";
import {
	attemptKey, finalizeReview, interruptedEscalationReason, readEscalation, readFinalization,
	reviewLoopFor, syntheticFallbackLaunch, updateEscalation, type EscalationRecord, type ReviewLoop,
} from "./review-loop.ts";
import { requireReviewedBuilderAttempt } from "./review-pairing.ts";
import {
	atomicJson, checkAbort, delay, dispositionPath, dispositionRecord, errorMessage, expectationFor, parseCompletion, parseDisposition, parseWorkerConfig,
	parseWorkerReady, processAlive, publishExclusive, readJson, readRegularJsonNoSymlink,
	readyPath, resultPath, unknownAllowedSkills, withSyncRunLock,
	type AgentLaunch, type BootstrapManifest, type WorkerConfig,
} from "./session-store.ts";
import { ownershipPath, parseOwnershipRecord } from "./ownership.ts";
import { ladderFinalPath, PermanentLadderCommitError, workerLadderNextStep } from "./ladder-state.ts";
import { resolveLadderAttemptRecord } from "./ladder-speaker.ts";
import {
	clearLaunchOwner, commitNodeSuccession, interruptedSuccessionReason, latestNodeSuccession, readNodeSuccessions,
	successionOutcomeKey, successionRootInstances,
	SuccessionTransitionError, updateNodeSuccession, writeLaunchOwner,
	type SuccessionPhase, type SuccessionRecord, type SuccessionSourceKind,
} from "./succession-store.ts";

const DEFAULT_READY_TIMEOUT_MS = 60_000;

export interface SuccessionHostHandles {
	host_ref?: HostNodeRef;
	tab_id?: string;
	pane_id?: string;
	terminal_id?: string;
}

export interface SuccessionPreparedLaunch {
	entry: AgentLaunch;
	launcher: string;
	nodeEnvironment: Record<string, string>;
	config: WorkerConfig;
	expectedModel: string;
	personaName: string;
}

export interface SuccessionLabels {
	/** Capitalized prefix for startup/readiness/timeout errors (e.g. "Fallback" or "Successor"). */
	kindCap: string;
	/** Lowercase noun for the replacement (e.g. "fallback" or "successor"). */
	kindLower: string;
	/** Description of the previous agent (e.g. "original builder" or "previous agent"). */
	prevLabel: string;
	/** Short noun for the committed record in error messages (e.g. "escalation" or "succession"). */
	noun: string;
}

export interface SuccessionStateView extends SuccessionHostHandles {
	sourceKind: SuccessionSourceKind;
	nodeId: string;
	rootInstanceId: string;
	previousInstanceId: string;
	previousAttemptKey: string;
	/** Host handles for the previous agent when it was itself created by an earlier succession step. */
	previousHostHandles?: SuccessionHostHandles;
	successorInstanceId: string;
	successorAttemptKey: string;
	successorPersona: string;
	handoffId: string;
	phase: SuccessionPhase;
	offerSourceScope: string;
	cancelInstanceIds: string[];
	error?: string;
	/** When set, checkout holds use this cooperation group so unrelated writers stay blocked. */
	cooperationGroup?: string;
	/** Whether to persist a checkout hold record when committing/failing closed. */
	holdCheckoutOnUncertain: boolean;
	/** True when verified cleanup released any uncertain checkout hold for this succession. */
	checkoutHoldSettled?: boolean;
}

export interface SuccessionAdapter {
	readonly labels: SuccessionLabels;
	/** Return the current state view, or undefined if absent/finalized/unreadable. */
	readState(manifest: BootstrapManifest): SuccessionStateView | undefined;
	/** Check contradictory offer/claim evidence against the committed record. */
	contradictoryReason(manifest: BootstrapManifest, state: SuccessionStateView): string | undefined;
	/** Detect an interrupted transition when the run lock is not held. */
	interruptedReason(manifest: BootstrapManifest, state: SuccessionStateView, claimExists: boolean): string | undefined;
	/** Update phase, host handles, and/or error on the durable record. */
	update(manifest: BootstrapManifest, patch: Partial<SuccessionHostHandles & { phase: SuccessionPhase; error: string }>): void;
	/** Record a clean pre-launch or verified-closed startup failure. */
	recordStartupFailure(manifest: BootstrapManifest, state: SuccessionStateView, reason: string, nowIso: string): void;
	/** Prepare worker launch files from the bound spec without live substitution. */
	prepareLaunch(manifest: BootstrapManifest, deps: SuccessionRuntimeDeps): SuccessionPreparedLaunch;
	/** Locate or create the durable handoff offer before sending the wake-up. */
	ensureOffer(manifest: BootstrapManifest, state: SuccessionStateView): HandoffOffer | undefined;
	/** Format the Unix Coms wake-up prompt for this succession offer. */
	formatComsPrompt(manifest: BootstrapManifest, state: SuccessionStateView, offer: HandoffOffer): string;
	/** Optional unguarded resolver for the previous attempt key used during fencing (never guess a missing pairing). */
	resolvePreviousAttemptKey?: (manifest: BootstrapManifest, state: SuccessionStateView) => string;
}

export class SuccessionAuthorityError extends Error {
	constructor(cause: unknown) {
		super(errorMessage(cause), cause instanceof Error ? { cause } : undefined);
		this.name = "SuccessionAuthorityError";
	}
}

export function checkSuccessionAuthority(assertAuthority?: () => void): void {
	if (!assertAuthority) return;
	try {
		assertAuthority();
	} catch (error) {
		if (error instanceof SuccessionAuthorityError) throw error;
		throw new SuccessionAuthorityError(error);
	}
}

export interface SuccessionRuntimeDeps {
	store: { save(manifest: BootstrapManifest): void };
	hostForManifest(manifest: BootstrapManifest): Host;
	dispatcher(): { session_id?: string; endpoint?: string; name?: string } | undefined;
	hostBackendOf(manifest: BootstrapManifest): HostBackendName;
	now(): number;
	pollMs?: number;
	extensionDir?: string;
	env?: NodeJS.ProcessEnv;
	home?: string;
	/** Optional factory managing-session authority check run before fencing and launching. */
	assertAuthority?: () => void;
}

function readyTimeoutMsFor(manifest: BootstrapManifest, instanceId: string): number {
	try {
		const configPath = join(manifest.session_dir, `${instanceId}.config.json`);
		const config = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(configPath, "target worker config"));
		if (config.task_id !== manifest.task_id || config.token !== manifest.token || config.instance_id !== instanceId) {
			return DEFAULT_READY_TIMEOUT_MS;
		}
		return Number.isSafeInteger(config.ready_timeout_ms) && config.ready_timeout_ms >= 100
			? config.ready_timeout_ms
			: DEFAULT_READY_TIMEOUT_MS;
	} catch {
		return DEFAULT_READY_TIMEOUT_MS;
	}
}

function readRecordedWriterPid(dir: string, instanceId: string): { found: boolean; pid?: number; startTime?: string } {
	const rdyFile = readyPath(dir, instanceId);
	if (!existsSync(rdyFile)) return { found: false };
	try {
		const ready = parseWorkerReady(readJson<unknown>(rdyFile));
		return {
			found: true,
			...(Number.isInteger(ready.pid) ? { pid: ready.pid } : {}),
			...(ready.start_time !== undefined ? { startTime: ready.start_time } : {}),
		};
	} catch {
		// Unreadable readiness file: leave pid undefined so the hold fails closed.
		return { found: true };
	}
}

function ensureNodeCheckoutHold(manifest: BootstrapManifest, state: SuccessionStateView, writerMaySurvive = false): void {
	if (!state.holdCheckoutOnUncertain || !state.cooperationGroup || state.checkoutHoldSettled) return;
	if (!writerMaySurvive && !shouldHoldCheckoutOnNormalSuccession(manifest, state.rootInstanceId)) return;
	let pid: number | undefined;
	let startTime: string | undefined;
	let neverReady = false;
	if (writerMaySurvive) {
		// Read readiness files from disk now (not from the snapshot phase) so a freshly launched surviving successor is captured.
		const succReady = readRecordedWriterPid(manifest.session_dir, state.successorInstanceId);
		const chosen = succReady.found ? succReady : readRecordedWriterPid(manifest.session_dir, state.previousInstanceId);
		pid = chosen.pid;
		startTime = chosen.startTime;
		neverReady = !chosen.found;
	}
	try {
		holdCheckoutObservationForSuccession({
			projectCwd: manifest.project_cwd,
			sessionDir: manifest.session_dir,
			runId: manifest.task_id,
			nodeId: state.nodeId,
			instanceId: state.previousInstanceId,
			attemptId: state.previousAttemptKey,
			cooperationGroup: state.cooperationGroup,
			writerMaySurvive,
			...(pid !== undefined ? { pid } : {}),
			...(startTime !== undefined ? { startTime } : {}),
			...(neverReady ? { neverReady: true } : {}),
		});
	} catch { /* best effort fail-closed hold; ownership remains held_uncertain */ }
}

function keepUncertainCheckoutHold(manifest: BootstrapManifest, state: SuccessionStateView): void {
	ensureNodeCheckoutHold(manifest, state, true);
}

/** Reconcile a `node_failure` succession stuck in `admitted` after its durable result or disposition was already written. */
function reconcileAdmittedNodeOutcome(
	manifest: BootstrapManifest,
	state: SuccessionStateView,
	adapter: SuccessionAdapter,
): boolean {
	if (state.sourceKind !== "node_failure" || state.phase !== "admitted") return false;
	const dir = manifest.session_dir;
	const succKey = state.successorAttemptKey;
	const resFile = resultPath(dir, succKey);
	const dispFile = dispositionPath(dir, succKey);
	if (!existsSync(resFile) && !existsSync(dispFile)) return false;
	const rootEntry = manifest.pane_manifest.find(e => e.instance_id === state.rootInstanceId);
	if (!rootEntry) return false;
	if (existsSync(resFile)) {
		try {
			const comp = parseCompletion(readJson<unknown>(resFile), {
				...expectationFor(manifest, rootEntry),
				instance_id: state.successorInstanceId,
				persona_name: state.successorPersona,
				attempt_id: manifest.review_plan ? state.successorAttemptKey : undefined,
			});
			const succCfgPath = join(dir, `${state.successorInstanceId}.config.json`);
			let ladderStep: ReturnType<typeof workerLadderNextStep>;
			if (existsSync(succCfgPath)) {
				try {
					const succCfg = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(succCfgPath, "successor worker config"));
					if (succCfg.model_ladder?.length) {
						ladderStep = workerLadderNextStep(succCfg, {
							status: comp.result.status,
							summary: comp.result.summary,
							writeScopeBlocked: comp.handoff_suppression === "write_scope",
						});
					}
				} catch { /* fall back to standard non-ladder handling */ }
			}
			if (ladderStep && (ladderStep.action === "fresh_same_rung" || ladderStep.action === "next_rung")) {
				adapter.update(manifest, { phase: "failed", error: ladderStep.reason });
			} else if (comp.result.status === "failure" || ladderStep?.action === "needs_attention") {
				adapter.update(manifest, { phase: ladderStep?.action === "needs_attention" ? "uncertain" : "failed", error: ladderStep?.reason ?? comp.result.summary });
				if (ladderStep?.action === "needs_attention") keepUncertainCheckoutHold(manifest, state);
			} else {
				const loop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, state.rootInstanceId) : undefined;
				if (loop && ((loop.target === state.rootInstanceId && loop.builder_ladder_tries !== undefined) || loop.member_ladders?.includes(state.rootInstanceId)) &&
					!existsSync(ladderFinalPath(dir, state.rootInstanceId))) {
					return false;
				}
				adapter.update(manifest, { phase: "completed" });
				if (state.cooperationGroup) {
					try {
						releaseCheckoutObservationGroup({
							projectCwd: manifest.project_cwd,
							sessionDir: dir,
							runId: manifest.task_id,
							cooperationGroup: state.cooperationGroup,
						});
					} catch { /* best effort release */ }
				}
			}
			return true;
		} catch (error) {
			adapter.update(manifest, { phase: "uncertain", error: `Unusable successor result file: ${errorMessage(error)}` });
			keepUncertainCheckoutHold(manifest, state);
			return true;
		}
	}
	try {
		const disp = parseDisposition(readJson<unknown>(dispFile), {
			...expectationFor(manifest, rootEntry),
			instance_id: state.successorInstanceId,
			persona_name: state.successorPersona,
			attempt_id: manifest.review_plan ? state.successorAttemptKey : undefined,
		});
		if (disp.state === "needs_attention") {
			adapter.update(manifest, { phase: "uncertain", error: disp.reason });
			keepUncertainCheckoutHold(manifest, state);
		} else {
			adapter.update(manifest, { phase: "failed", error: disp.reason });
		}
		return true;
	} catch (error) {
		adapter.update(manifest, { phase: "uncertain", error: `Unusable successor disposition file: ${errorMessage(error)}` });
		keepUncertainCheckoutHold(manifest, state);
		return true;
	}
}

/** Step 2: Prove the previous agent stopped before launching its replacement. Fails closed on any uncertainty. */
export async function fencePreviousAgent(
	deps: Pick<SuccessionRuntimeDeps, "store" | "hostForManifest" | "pollMs">,
	manifest: BootstrapManifest,
	state: SuccessionStateView,
	labels: SuccessionLabels,
	signal?: AbortSignal,
	resolvePrevKey?: (manifest: BootstrapManifest, state: SuccessionStateView) => string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
	const dir = manifest.session_dir;
	const prevId = state.previousInstanceId;
	const prevEntry = manifest.pane_manifest.find(entry => entry.instance_id === prevId);
	if (prevEntry && prevEntry.status !== "closed" && prevEntry.status !== "planned") {
		const host = deps.hostForManifest(manifest);
		const discoveryContext = host.createDiscoveryContext?.();
		try {
			await host.closeNode({
				run_id: manifest.task_id,
				node_id: prevEntry.node_id,
				persona_name: prevEntry.persona_name,
				kind: prevEntry.kind === "delegate" ? undefined : prevEntry.kind,
				instance_id: prevEntry.instance_id,
				label: prevEntry.label,
				tab_id: prevEntry.tab_id,
				pane_id: prevEntry.pane_id,
				terminal_id: prevEntry.terminal_id,
				host_ref: prevEntry.host_ref,
			}, signal, discoveryContext);
			prevEntry.status = "closed";
			deps.store.save(manifest);
		} catch (error) {
			return { ok: false, reason: `Cannot prove ${labels.prevLabel} ${prevId} is closed: ${errorMessage(error)}` };
		}
	} else if (!prevEntry && state.previousHostHandles &&
		(state.previousHostHandles.host_ref || state.previousHostHandles.tab_id || state.previousHostHandles.pane_id || state.previousHostHandles.terminal_id)) {
		const host = deps.hostForManifest(manifest);
		const discoveryContext = host.createDiscoveryContext?.();
		try {
			await host.closeNode({
				run_id: manifest.task_id,
				node_id: state.nodeId,
				persona_name: state.successorPersona,
				kind: "agent",
				instance_id: prevId,
				label: `${manifest.task_id}:${prevId}`,
				tab_id: state.previousHostHandles.tab_id,
				pane_id: state.previousHostHandles.pane_id,
				terminal_id: state.previousHostHandles.terminal_id,
				host_ref: state.previousHostHandles.host_ref,
			}, signal, discoveryContext);
		} catch (error) {
			return { ok: false, reason: `Cannot prove ${labels.prevLabel} ${prevId} is closed: ${errorMessage(error)}` };
		}
	}
	const detachedPath = join(dir, `${prevId}.detached.json`);
	if (existsSync(detachedPath)) {
		try {
			const detached = readJson<{ outcome_recorded?: boolean; reason?: string }>(detachedPath);
			if (detached.outcome_recorded === false) {
				return { ok: false, reason: `${labels.prevLabel[0]!.toUpperCase() + labels.prevLabel.slice(1)} ${prevId} detached without recording an outcome` };
			}
		} catch (error) {
			return { ok: false, reason: `Unreadable detached state for ${prevId}: ${errorMessage(error)}` };
		}
	}
	const readyFile = readyPath(dir, prevId);
	if (existsSync(readyFile)) {
		let ready: ReturnType<typeof parseWorkerReady>;
		try {
			ready = parseWorkerReady(readJson<unknown>(readyFile));
		} catch (error) {
			return { ok: false, reason: `Unreadable readiness record for ${labels.prevLabel} ${prevId}: ${errorMessage(error)}` };
		}
		const waitEnd = Date.now() + Math.min(1000, readyTimeoutMsFor(manifest, prevId));
		while (processAlive(ready) && Date.now() < waitEnd) {
			await delay(deps.pollMs ?? 20, signal);
		}
		if (processAlive(ready)) {
			return { ok: false, reason: `${labels.prevLabel[0]!.toUpperCase() + labels.prevLabel.slice(1)} ${prevId} process (pid ${ready.pid}) is still alive after close; refusing to start ${labels.kindLower}` };
		}
	}
	const prevKey = resolvePrevKey ? resolvePrevKey(manifest, state) : state.previousAttemptKey;
	const progFile = join(dir, `${prevId}.progress.json`);
	if (existsSync(progFile) && !existsSync(resultPath(dir, prevKey)) && !existsSync(dispositionPath(dir, prevKey))) {
		try {
			const prog = readJson<ProgressSnapshot>(progFile);
			if (prog.token === manifest.token && prog.state === "working" && prog.attempt_id === prevKey) {
				return { ok: false, reason: `${labels.prevLabel[0]!.toUpperCase() + labels.prevLabel.slice(1)} ${prevId} still shows an in-progress attempt` };
			}
		} catch { /* ignore unreadable progress */ }
	}
	return { ok: true };
}

/** Whether a committed or mid-transition succession state needs dispatcher advancement. */
export function needsSuccessionAdvanceForState(dir: string, state: SuccessionStateView): boolean {
	if (state.phase === "committed" || state.phase === "fencing_original") return true;
	if (state.sourceKind === "node_failure" && state.phase === "admitted") {
		if (existsSync(resultPath(dir, state.successorAttemptKey)) || existsSync(dispositionPath(dir, state.successorAttemptKey))) {
			return true;
		}
	}
	if (state.phase === "launching") {
		const claimFile = handoffClaimPath(dir, state.successorAttemptKey, state.offerSourceScope);
		if (existsSync(claimFile)) return true;
		const rdyFile = readyPath(dir, state.successorInstanceId);
		if (!existsSync(rdyFile)) return true;
		try {
			return !processAlive(parseWorkerReady(readJson<unknown>(rdyFile)));
		} catch {
			return true;
		}
	}
	return false;
}

/** Run the single shared succession pipeline for one adapter. */
export async function advanceSuccession(
	deps: SuccessionRuntimeDeps,
	manifest: BootstrapManifest,
	adapter: SuccessionAdapter,
	signal?: AbortSignal,
): Promise<void> {
	const dir = manifest.session_dir;
	const state = adapter.readState(manifest);
	if (!state) return;
	const claimFile = handoffClaimPath(dir, state.successorAttemptKey, state.offerSourceScope);
	const labels = adapter.labels;

	// Re-assert the parked exclusive checkout hold idempotently for any unsettled node-failure succession
	// (covers a crash between committing the succession record and placing its hold).
	if (state.sourceKind === "node_failure" && state.phase !== "completed" && state.phase !== "failed") {
		ensureNodeCheckoutHold(manifest, state, state.phase === "uncertain");
	}

	// Reconcile a durable result/disposition saved right before a crash kept the phase at `admitted`.
	if (reconcileAdmittedNodeOutcome(manifest, state, adapter)) return;

	// Contradictory evidence is never promoted to admission, redelivery or a launch: it only leaves the succession uncertain.
	const contradiction = adapter.contradictoryReason(manifest, state);
	if (contradiction) {
		if (state.phase !== "uncertain") {
			adapter.update(manifest, { phase: "uncertain", error: contradiction });
		}
		keepUncertainCheckoutHold(manifest, state);
		return;
	}

	if (state.phase === "fencing_original") {
		adapter.update(manifest, {
			phase: "uncertain",
			error: adapter.interruptedReason(manifest, state, existsSync(claimFile))
				?? `Dispatcher was interrupted while fencing ${labels.prevLabel}; ${labels.noun} left uncertain without starting a second writer`,
		});
		keepUncertainCheckoutHold(manifest, state);
		return;
	}

	if (state.phase === "launching") {
		if (existsSync(claimFile)) {
			adapter.update(manifest, { phase: "admitted" });
			return;
		}
		const rdyFile = readyPath(dir, state.successorInstanceId);
		if (existsSync(rdyFile)) {
			let alive = false;
			try {
				alive = processAlive(parseWorkerReady(readJson<unknown>(rdyFile)));
			} catch {
				alive = false;
			}
			if (alive) return;
			adapter.update(manifest, {
				phase: "uncertain",
				error: `${labels.kindCap} worker ${state.successorInstanceId} exited or wrote unreadable readiness before claiming handoff`,
			});
			keepUncertainCheckoutHold(manifest, state);
			return;
		}
		if (state.host_ref || state.tab_id || state.pane_id || state.terminal_id) {
			try {
				await deps.hostForManifest(manifest).closeNode({
					run_id: manifest.task_id,
					node_id: state.nodeId,
					persona_name: state.successorPersona,
					kind: "agent",
					instance_id: state.successorInstanceId,
					label: `${manifest.task_id}:${state.successorInstanceId}`,
					tab_id: state.tab_id,
					pane_id: state.pane_id,
					terminal_id: state.terminal_id,
					host_ref: state.host_ref,
				}, signal);
			} catch { /* best effort before failing closed */ }
		}
		adapter.update(manifest, {
			phase: "uncertain",
			error: adapter.interruptedReason(manifest, state, false)
				?? `Dispatcher was interrupted during ${labels.kindLower} launch before readiness was confirmed; ${labels.noun} left uncertain without starting a second writer`,
		});
		keepUncertainCheckoutHold(manifest, state);
		return;
	}

	if (state.phase !== "committed") return;

	if (existsSync(claimFile)) {
		adapter.update(manifest, { phase: "admitted" });
		return;
	}
	const memberLoop = state.sourceKind === "node_failure" ? reviewLoopFor(manifest.review_plan, state.rootInstanceId) : undefined;
	const memberLoopClosed = () => Boolean(memberLoop?.member_ladders?.includes(state.rootInstanceId) &&
		readFinalization(dir, manifest.task_id, memberLoop, memberLoop.reviewer));
	const hasOperatorCancel = (): boolean => {
		if (existsSync(runCancelPath(dir))) return true;
		for (const id of state.cancelInstanceIds) {
			if (!existsSync(cancelPath(dir, id))) continue;
			// A task_timeout cancel record on a previous ladder attempt uses up a try; it is NOT an operator cancel.
			try {
				const rec = readJson<{ cause?: unknown }>(cancelPath(dir, id));
				if (rec?.cause === "task_timeout") continue;
			} catch {
				return true;
			}
			return true;
		}
		return false;
	};
	if (hasOperatorCancel()) {
		adapter.update(manifest, { phase: "failed", error: `Cancelled before ${labels.kindLower} launch` });
		return;
	}

	// Step 2: Fence previous agent.
	checkSuccessionAuthority(deps.assertAuthority);
	writeLaunchOwner(dir, state.rootInstanceId);
	try {
		adapter.update(manifest, { phase: "fencing_original" });
		const fenced = await fencePreviousAgent(deps, manifest, state, labels, signal, adapter.resolvePreviousAttemptKey);
		if (!fenced.ok) {
			adapter.update(manifest, { phase: "uncertain", error: fenced.reason });
			keepUncertainCheckoutHold(manifest, state);
			return;
		}

		if (memberLoopClosed()) {
			adapter.update(manifest, { phase: "failed", error: "Review loop finalized before replacement launch" });
			return;
		}

		// Step 3: Prepare bound launch files without substitution.
		let launch: SuccessionPreparedLaunch;
		try {
			launch = adapter.prepareLaunch(manifest, deps);
		} catch (error) {
			adapter.recordStartupFailure(
				manifest,
				state,
				`${labels.kindCap} startup rejected without substitution: ${errorMessage(error)}`,
				new Date(deps.now()).toISOString(),
			);
			return;
		}

		// Step 3b: Preflight Host before final authority check and before marking "launching".
		// If preflight fails, nothing was started — revert cleanly to "committed" and record the error
		// without throwing so status reads continue reporting run state during a Host outage.
		const host = deps.hostForManifest(manifest);
		let preflight: Awaited<ReturnType<typeof host.preflight>>;
		try {
			preflight = await host.preflight(signal);
		} catch (error) {
			const note = `${labels.kindCap} launch waiting for Host preflight (${state.successorInstanceId}): ${errorMessage(error)}`;
			try { adapter.update(manifest, { phase: "committed", error: note }); } catch { /* best effort */ }
			manifest.cleanup_notes = manifest.cleanup_notes ?? [];
			if (!manifest.cleanup_notes.includes(note)) {
				manifest.cleanup_notes.push(note);
				try { deps.store.save(manifest); } catch { /* best effort */ }
			}
			return;
		}

		// Re-check authority right before marking "launching" and starting Host launch with no await in between.
		// No launch has begun yet, so revert cleanly to "committed" for the next authorized manager.
		try {
			checkSuccessionAuthority(deps.assertAuthority);
		} catch (error) {
			try { adapter.update(manifest, { phase: "committed" }); } catch { /* best effort */ }
			throw error;
		}

		// Mark launching before Host start so any crash leaves the record uncertain instead of relaunching.
		adapter.update(manifest, { phase: "launching" });
		let handleStarted = false;
		let launchedHandle: SuccessionHostHandles = {};
		const closeAttemptedSuccessor = async (): Promise<boolean> => {
			if (!handleStarted && !launchedHandle.host_ref && !launchedHandle.tab_id && !launchedHandle.pane_id && !launchedHandle.terminal_id) {
				return true;
			}
			try {
				await host.closeNode({
					run_id: manifest.task_id,
					node_id: launch.entry.node_id,
					persona_name: launch.entry.persona_name,
					kind: "agent",
					instance_id: launch.entry.instance_id,
					label: launch.entry.label,
					tab_id: launchedHandle.tab_id,
					pane_id: launchedHandle.pane_id,
					terminal_id: launchedHandle.terminal_id,
					host_ref: launchedHandle.host_ref,
				}, signal);
				const rdy = readyPath(dir, state.successorInstanceId);
				if (existsSync(rdy)) {
					const parsed = parseWorkerReady(readJson<unknown>(rdy));
					if (processAlive(parsed)) return false;
				}
				return true;
			} catch {
				return false;
			}
		};
		const settleStartupFailure = async (reason: string, closeFirst = true) => {
			if (!existsSync(claimFile) && (!closeFirst || await closeAttemptedSuccessor())) {
				adapter.recordStartupFailure(manifest, state, reason, new Date(deps.now()).toISOString());
			} else {
				adapter.update(manifest, { phase: "uncertain", error: reason });
				keepUncertainCheckoutHold(manifest, state);
			}
		};

		try {
			const handle = await host.launchNode({
				name: launch.entry.label,
				runId: manifest.task_id,
				instanceId: launch.entry.instance_id,
				directory: manifest.project_cwd,
				launcher: launch.launcher,
				environment: launch.nodeEnvironment,
				preflight,
				onUpdate: partial => {
					handleStarted = true;
					launchedHandle = {
						...launchedHandle,
						...(partial.host_ref !== undefined ? { host_ref: partial.host_ref } : {}),
						...(partial.tab_id !== undefined ? { tab_id: partial.tab_id } : {}),
						...(partial.pane_id !== undefined ? { pane_id: partial.pane_id } : {}),
						...(partial.terminal_id !== undefined ? { terminal_id: partial.terminal_id } : {}),
					};
					adapter.update(manifest, launchedHandle);
				},
			}, signal);
			handleStarted = true;
			launchedHandle = {
				host_ref: handle.host_ref,
				...(handle.tab_id !== undefined ? { tab_id: handle.tab_id } : {}),
				...(handle.pane_id !== undefined ? { pane_id: handle.pane_id } : {}),
				...(handle.terminal_id !== undefined ? { terminal_id: handle.terminal_id } : {}),
			};
			adapter.update(manifest, launchedHandle);

			// Step 4: Confirm identity and bound model.
			const deadline = deps.now() + readyTimeoutMsFor(manifest, state.rootInstanceId);
			const rdyFile = readyPath(dir, state.successorInstanceId);
			const scopedErr = join(dir, `${state.successorAttemptKey}.error.json`);
			const bareErr = join(dir, `${state.successorInstanceId}.error.json`);
			let ready: ReturnType<typeof parseWorkerReady> | undefined;
			for (;;) {
				checkAbort(signal);
				if (existsSync(scopedErr) || existsSync(bareErr)) {
					const errFile = existsSync(scopedErr) ? scopedErr : bareErr;
					const errMsg = String(readJson<{ error?: unknown }>(errFile).error ?? `${labels.kindCap} worker failed on startup`);
					await settleStartupFailure(errMsg);
					ready = undefined;
					break;
				}
				if (existsSync(rdyFile)) {
					ready = parseWorkerReady(readJson<unknown>(rdyFile));
					if (ready.task_id !== manifest.task_id || ready.token !== manifest.token || ready.instance_id !== state.successorInstanceId ||
						ready.name !== state.successorInstanceId || !modelMatches(launch.expectedModel, ready.model) ||
						!ready.session_id || !ready.endpoint || !Number.isInteger(ready.pid)) {
						await settleStartupFailure(`${labels.kindCap} readiness identity or bound model mismatch (expected ${launch.expectedModel}, got ${ready.model ?? "unknown"})`);
						ready = undefined;
						break;
					}
					if (ready.unmatched_skills?.length) {
						await settleStartupFailure(unknownAllowedSkills(launch.personaName, ready.unmatched_skills));
						ready = undefined;
						break;
					}
					if (!processAlive(ready)) {
						await settleStartupFailure(`${labels.kindCap} worker exited after acknowledging readiness (pid ${ready.pid})`, false);
						ready = undefined;
						break;
					}
					const regPath = join(launch.config.coms_dir, "projects", manifest.coms_project, "agents", `${state.successorInstanceId}.json`);
					if (existsSync(regPath)) {
						const reg = readJson<RegistryEntry>(regPath);
						if (reg.pid !== ready.pid || reg.session_id !== ready.session_id || reg.name !== state.successorInstanceId) {
							await settleStartupFailure(`${labels.kindCap} Coms identity mismatch for ${state.successorInstanceId}`);
							ready = undefined;
							break;
						}
					}
					break;
				}
				if (deps.now() >= deadline) {
					await closeAttemptedSuccessor();
					adapter.update(manifest, {
						phase: "uncertain",
						error: `${labels.kindCap} readiness timeout waiting for ${state.successorInstanceId}`,
					});
					keepUncertainCheckoutHold(manifest, state);
					ready = undefined;
					break;
				}
				await delay(deps.pollMs ?? 50, signal);
			}
			if (!ready) return;

			// Step 5: Ensure durable offer and deliver wake-up (ADR 0003: wake-up is only a hint).
			if (!existsSync(claimFile)) {
				const offer = adapter.ensureOffer(manifest, state);
				if (offer) {
					const dispatcher = deps.dispatcher();
					let sent = false;
					if (dispatcher?.session_id && ready.endpoint) {
						const comsRes = await sendViaUnixComs({
							comsDir: launch.config.coms_dir,
							comsProject: manifest.coms_project,
							senderSessionId: dispatcher.session_id,
							senderEndpoint: dispatcher.endpoint ?? "",
							senderName: dispatcher.name ?? "bootstrap",
							senderCwd: manifest.project_cwd,
							targetSessionOrInstance: ready.session_id,
							targetEndpoint: ready.endpoint,
							prompt: adapter.formatComsPrompt(manifest, state, offer),
							msgIdPrefix: "bs",
							signal,
							env: deps.env,
						});
						if (comsRes.delivered) {
							markHandoffQueued(launch.config, offer, undefined, state.offerSourceScope, "coms");
							sent = true;
						}
					}
					if (!sent) {
						const wakeRes = await host.sendWakeUp({
							sessionDir: dir,
							destinationAttempt: offer.destination.attempt_id,
							handoffId: offer.handoff_id,
							destinationInstance: state.successorInstanceId,
							sourceInstance: state.offerSourceScope,
							reviewPlan: manifest.review_plan,
							topology: manifest.topology,
							signal,
						});
						if (wakeRes.outcome === "sent") {
							markHandoffQueued(launch.config, offer, undefined, state.offerSourceScope, "pane_fallback");
						}
					}
				}
			}
		} catch (error) {
			const reason = errorMessage(error);
			if (!handleStarted && !existsSync(claimFile) && !existsSync(readyPath(dir, state.successorInstanceId))) {
				try {
					adapter.recordStartupFailure(manifest, state, reason, new Date(deps.now()).toISOString());
				} catch (updateError) {
					if (!(updateError instanceof SuccessionTransitionError)) throw updateError;
				}
			} else {
				await closeAttemptedSuccessor();
				try {
					adapter.update(manifest, { phase: "uncertain", error: reason });
				} catch (updateError) {
					if (!(updateError instanceof SuccessionTransitionError)) throw updateError;
					if (adapter.readState(manifest)?.phase === "completed") return;
				}
				keepUncertainCheckoutHold(manifest, state);
			}
		}
	} finally {
		clearLaunchOwner(dir, state.rootInstanceId);
	}
}

function recordFallbackStartupFailure(
	manifest: BootstrapManifest,
	loop: ReviewLoop,
	esc: EscalationRecord,
	reason: string,
	nowIso: string,
): void {
	const dir = manifest.session_dir;
	const fbAttemptId = `${esc.fallback_instance_id}.${esc.fallback_attempt}`;
	// For a fallback with its own ladder, record the failed attempt only and let advanceModelLadders
	// decide whether to retry, skip an unreachable rung, or settle the loop.
	if (loop.fallback?.model_ladder?.length) {
		const errFile = join(dir, `${fbAttemptId}.error.json`);
		if (!existsSync(errFile)) {
			try { atomicJson(errFile, { error: reason }); } catch { /* best effort */ }
		}
		updateEscalation(dir, manifest.task_id, loop, () => ({ phase: "failed", error: reason }));
		return;
	}
	updateEscalation(dir, manifest.task_id, loop, () => ({ phase: "failed", error: reason }));
	const reviewerEntry = manifest.pane_manifest.find(item => item.instance_id === loop.reviewer);
	if (!reviewerEntry) return;
	const reviewerAttempt = resolveLadderAttemptRecord(dir, manifest.task_id, loop.reviewer, esc.fallback_attempt, true);
	const reviewerAttemptId = reviewerAttempt.attempt_id;
	const dispPath = dispositionPath(dir, reviewerAttemptId);
	if (!existsSync(resultPath(dir, reviewerAttemptId)) && !existsSync(dispPath)) {
		publishExclusive(
			dispPath,
			JSON.stringify(
				dispositionRecord(
					{ ...reviewerEntry, instance_id: reviewerAttempt.instance_id, attempt_id: reviewerAttemptId, task_id: manifest.task_id },
					"blocked",
					reason,
					[{ node_id: loop.on_reject, state: "failed", reason }],
					nowIso,
				),
				null,
				2,
			) + "\n",
		);
	}
	if (!existsSync(dispositionPath(dir, fbAttemptId)) && !existsSync(resultPath(dir, fbAttemptId))) {
		const targetEntry = manifest.pane_manifest.find(item => item.instance_id === loop.target);
		if (targetEntry) {
			publishExclusive(
				dispositionPath(dir, fbAttemptId),
				JSON.stringify(
					dispositionRecord(
						{
							...targetEntry,
							instance_id: esc.fallback_instance_id,
							persona_name: esc.fallback_persona,
							attempt_id: fbAttemptId,
							task_id: manifest.task_id,
						},
						"blocked",
						reason,
						[{ node_id: loop.on_reject, state: "failed", reason }],
						nowIso,
					),
					null,
					2,
				) + "\n",
			);
		}
	}
	finalizeReview(dir, manifest.task_id, loop, esc.fallback_attempt, reason, "dispatcher", {
		force: true,
		exhaustedState: "failed",
	});
}

function escalationToState(manifest: BootstrapManifest, loop: ReviewLoop, esc: EscalationRecord): SuccessionStateView {
	const isFailureTrigger = esc.trigger_kind === "failure" || esc.trigger_kind === "unreachable";
	const prevInst = esc.trigger_instance_id ?? loop.target;
	const offerSourceScope = isFailureTrigger ? prevInst : loop.reviewer;
	let previousHostHandles: SuccessionHostHandles | undefined;
	if (prevInst !== loop.target) {
		try {
			const prevSucc = readNodeSuccessions(manifest.session_dir, manifest.task_id, loop.target)
				.find(rec => rec.successor_instance_id === prevInst);
			if (prevSucc && (prevSucc.host_ref || prevSucc.tab_id || prevSucc.pane_id || prevSucc.terminal_id)) {
				previousHostHandles = {
					...(prevSucc.host_ref !== undefined ? { host_ref: prevSucc.host_ref } : {}),
					...(prevSucc.tab_id !== undefined ? { tab_id: prevSucc.tab_id } : {}),
					...(prevSucc.pane_id !== undefined ? { pane_id: prevSucc.pane_id } : {}),
					...(prevSucc.terminal_id !== undefined ? { terminal_id: prevSucc.terminal_id } : {}),
				};
			}
		} catch { /* unreadable chain fails closed in fencePreviousAgent */ }
	}
	return {
		sourceKind: "review_fallback",
		nodeId: loop.on_reject,
		rootInstanceId: loop.target,
		previousInstanceId: prevInst,
		previousAttemptKey: esc.trigger_builder_attempt_id ?? "",
		...(previousHostHandles ? { previousHostHandles } : {}),
		successorInstanceId: esc.fallback_instance_id,
		successorAttemptKey: `${esc.fallback_instance_id}.${esc.fallback_attempt}`,
		successorPersona: esc.fallback_persona,
		handoffId: esc.handoff_id,
		phase: esc.phase,
		offerSourceScope,
		cancelInstanceIds: [...new Set([loop.target, prevInst, esc.fallback_instance_id])],
		host_ref: esc.host_ref,
		tab_id: esc.tab_id,
		pane_id: esc.pane_id,
		terminal_id: esc.terminal_id,
		error: esc.error,
		cooperationGroup: nodeCooperationGroupForRoot(manifest.task_id, loop.target, manifest),
		holdCheckoutOnUncertain: true,
	};
}

/** Adapter running existing `decision.fallback` through the shared succession engine without changing any record or message. */
export function createReviewFallbackAdapter(loop: ReviewLoop): SuccessionAdapter {
	return {
		labels: {
			kindCap: "Fallback",
			kindLower: "fallback",
			prevLabel: "original builder",
			noun: "escalation",
		},
		readState(manifest) {
			if (!loop.fallback?.instance_id) return undefined;
			if (readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version)) return undefined;
			try {
				const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
				return esc ? escalationToState(manifest, loop, esc) : undefined;
			} catch {
				return undefined;
			}
		},
		contradictoryReason(manifest) {
			const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
			return esc ? contradictoryAdmissionReason(manifest.session_dir, manifest.review_plan, esc) : undefined;
		},
		interruptedReason(manifest, state, claimExists) {
			return interruptedEscalationReason(manifest.session_dir, { fallback_instance_id: state.successorInstanceId, phase: state.phase }, false, claimExists);
		},
		update(manifest, patch) {
			updateEscalation(manifest.session_dir, manifest.task_id, loop, () => patch);
		},
		recordStartupFailure(manifest, _state, reason, nowIso) {
			const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
			if (esc) recordFallbackStartupFailure(manifest, loop, esc, reason, nowIso);
		},
		prepareLaunch(manifest, deps) {
			if (!deps.extensionDir || !deps.env || !deps.home) {
				throw new Error("Dispatcher runtime paths unavailable to launch bound fallback");
			}
			const prepared = prepareFallbackWorkerLaunch({
				manifest,
				loop,
				extensionDir: deps.extensionDir,
				env: deps.env,
				home: deps.home,
				hostBackend: deps.hostBackendOf(manifest),
				durable: Boolean(manifest.factory_managed),
			});
			return {
				entry: prepared.entry,
				launcher: prepared.launcher,
				nodeEnvironment: prepared.nodeEnvironment,
				config: prepared.config,
				expectedModel: prepared.spec.model,
				personaName: prepared.spec.persona_name,
			};
		},
		ensureOffer(manifest, state) {
			const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
			if (esc && (esc.trigger_kind === "failure" || esc.trigger_kind === "unreachable")) {
				return writeEscalationFailureOffer(manifest.session_dir, loop, esc);
			}
			const offerFile = handoffOfferPath(manifest.session_dir, state.successorAttemptKey, loop.reviewer);
			if (!existsSync(offerFile)) return undefined;
			return parseHandoffOffer(readJson<unknown>(offerFile));
		},
		formatComsPrompt(manifest, state, offer) {
			const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
			if (esc && (esc.trigger_kind === "failure" || esc.trigger_kind === "unreachable")) {
				return escalationFailureNotification(manifest.token, manifest.task_id, offer);
			}
			return [
				`bootstrap-handoff:${manifest.token}:${loop.reviewer}`,
				`handoff-id: ${offer.handoff_id}`,
				`input-digest: ${offer.input_digest}`,
				`source: ${loop.reviewer} (${offer.source.attempt_id})`,
				`destination: ${loop.on_reject} (${offer.destination.attempt_id})`,
				`Read and claim the offered handoff for ${state.successorAttemptKey}.`,
			].join("\n");
		},
		resolvePreviousAttemptKey(manifest) {
			const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
			if (esc && (esc.trigger_kind === "failure" || esc.trigger_kind === "unreachable")) {
				return esc.trigger_builder_attempt_id ?? "";
			}
			// Unguarded: an unreadable or missing review pairing must fail closed and never launch a fallback.
			const triggerAttempt = esc?.trigger_attempt ?? (loop.max_revisions + 1);
			const original = requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, triggerAttempt);
			return attemptKey(manifest.review_plan, original.instance, original.attempt);
		},
	};
}

function recordNodeSuccessionStartupFailure(
	manifest: BootstrapManifest,
	record: SuccessionRecord,
	reason: string,
	nowIso: string,
): void {
	const dir = manifest.session_dir;
	const succKey = successionOutcomeKey(record, Boolean(manifest.review_plan));
	updateNodeSuccession(dir, manifest.task_id, record.root_instance_id, record.sequence, () => ({ phase: "failed", error: reason }));
	if (!existsSync(dispositionPath(dir, succKey)) && !existsSync(resultPath(dir, succKey))) {
		const rootEntry = manifest.pane_manifest.find(item => item.instance_id === record.root_instance_id);
		if (rootEntry) {
			publishExclusive(
				dispositionPath(dir, succKey),
				JSON.stringify(
					dispositionRecord(
						{
							...rootEntry,
							instance_id: record.successor_instance_id,
							persona_name: record.successor_persona,
							attempt_id: record.successor_attempt_id,
							task_id: manifest.task_id,
						},
						"blocked",
						reason,
						[{ node_id: record.node_id, state: "failed", reason }],
						nowIso,
					),
					null,
					2,
				) + "\n",
			);
		}
	}
}

function nodeSuccessionToState(
	manifest: BootstrapManifest,
	record: SuccessionRecord,
	previousRecord?: SuccessionRecord,
): SuccessionStateView {
	const hasReviewPlan = Boolean(manifest.review_plan);
	const prevKey = hasReviewPlan ? record.predecessor_attempt_id : record.predecessor_instance_id;
	const succKey = successionOutcomeKey(record, hasReviewPlan);
	let previousHostHandles: SuccessionHostHandles | undefined = previousRecord
		? {
			...(previousRecord.host_ref !== undefined ? { host_ref: previousRecord.host_ref } : {}),
			...(previousRecord.tab_id !== undefined ? { tab_id: previousRecord.tab_id } : {}),
			...(previousRecord.pane_id !== undefined ? { pane_id: previousRecord.pane_id } : {}),
			...(previousRecord.terminal_id !== undefined ? { terminal_id: previousRecord.terminal_id } : {}),
		}
		: undefined;
	if (!previousHostHandles && manifest.review_plan) {
		const fbLoop = manifest.review_plan.loops.find(l => l.fallback?.instance_id === record.root_instance_id);
		if (fbLoop) {
			try {
				const esc = readEscalation(manifest.session_dir, manifest.task_id, fbLoop);
				if (esc && (esc.host_ref || esc.tab_id || esc.pane_id || esc.terminal_id)) {
					previousHostHandles = {
						...(esc.host_ref !== undefined ? { host_ref: esc.host_ref } : {}),
						...(esc.tab_id !== undefined ? { tab_id: esc.tab_id } : {}),
						...(esc.pane_id !== undefined ? { pane_id: esc.pane_id } : {}),
						...(esc.terminal_id !== undefined ? { terminal_id: esc.terminal_id } : {}),
					};
				}
			} catch { /* unreadable escalation fails closed in fencePreviousAgent */ }
		}
	}
	return {
		sourceKind: "node_failure",
		nodeId: record.node_id,
		rootInstanceId: record.root_instance_id,
		previousInstanceId: record.predecessor_instance_id,
		previousAttemptKey: prevKey,
		...(previousHostHandles && Object.keys(previousHostHandles).length > 0 ? { previousHostHandles } : {}),
		successorInstanceId: record.successor_instance_id,
		successorAttemptKey: succKey,
		successorPersona: record.successor_persona,
		handoffId: record.handoff_id,
		phase: record.phase,
		offerSourceScope: record.predecessor_instance_id,
		cancelInstanceIds: [...new Set([record.root_instance_id, record.predecessor_instance_id, record.successor_instance_id])],
		host_ref: record.host_ref,
		tab_id: record.tab_id,
		pane_id: record.pane_id,
		terminal_id: record.terminal_id,
		error: record.error,
		cooperationGroup: nodeCooperationGroupForRoot(manifest.task_id, record.root_instance_id, manifest),
		holdCheckoutOnUncertain: true,
		...(record.checkout_hold_settled ? { checkoutHoldSettled: true } : {}),
	};
}

/** Adapter running a node-failure succession (no reviewer) through the shared succession engine. */
export function createNodeFailureAdapter(rootInstanceId: string, sequence: number): SuccessionAdapter {
	const readChainEntry = (manifest: BootstrapManifest): { current: SuccessionRecord; previous?: SuccessionRecord } | undefined => {
		try {
			const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootInstanceId);
			const idx = chain.findIndex(r => r.sequence === sequence);
			if (idx < 0) return undefined;
			// Only advance the head of the chain.
			if (idx !== chain.length - 1) return undefined;
			return { current: chain[idx]!, previous: idx > 0 ? chain[idx - 1] : undefined };
		} catch {
			return undefined;
		}
	};
	const readCurrent = (manifest: BootstrapManifest): SuccessionRecord | undefined => readChainEntry(manifest)?.current;
	return {
		labels: {
			kindCap: "Successor",
			kindLower: "successor",
			prevLabel: "previous agent",
			noun: "succession",
		},
		readState(manifest) {
			const entry = readChainEntry(manifest);
			return entry ? nodeSuccessionToState(manifest, entry.current, entry.previous) : undefined;
		},
		contradictoryReason(manifest) {
			const rec = readCurrent(manifest);
			return rec ? contradictoryNodeSuccessionReason(manifest.session_dir, Boolean(manifest.review_plan), rec) : undefined;
		},
		interruptedReason(manifest, state, claimExists) {
			return interruptedSuccessionReason(manifest.session_dir, state.successorInstanceId, state.phase, false, claimExists);
		},
		update(manifest, patch) {
			updateNodeSuccession(manifest.session_dir, manifest.task_id, rootInstanceId, sequence, () => patch);
		},
		recordStartupFailure(manifest, _state, reason, nowIso) {
			const rec = readCurrent(manifest);
			if (rec) recordNodeSuccessionStartupFailure(manifest, rec, reason, nowIso);
		},
		prepareLaunch(manifest, deps) {
			const rec = readCurrent(manifest);
			if (!rec) throw new Error(`Missing succession record for ${rootInstanceId} sequence ${sequence}`);
			if (!deps.extensionDir || !deps.env || !deps.home) {
				throw new Error("Dispatcher runtime paths unavailable to launch bound successor");
			}
			const prepared = prepareNodeSuccessionWorkerLaunch({
				manifest,
				record: rec,
				extensionDir: deps.extensionDir,
				env: deps.env,
				home: deps.home,
				hostBackend: deps.hostBackendOf(manifest),
				durable: Boolean(manifest.factory_managed),
			});
			return {
				entry: prepared.entry,
				launcher: prepared.launcher,
				nodeEnvironment: prepared.nodeEnvironment,
				config: prepared.config,
				expectedModel: prepared.spec.model,
				personaName: prepared.spec.persona_name,
			};
		},
		ensureOffer(manifest) {
			const rec = readCurrent(manifest);
			if (!rec) return undefined;
			return writeNodeSuccessionOffer(manifest.session_dir, Boolean(manifest.review_plan), rec);
		},
		formatComsPrompt(manifest, _state, offer) {
			return nodeSuccessionNotification(manifest.token, manifest.task_id, offer);
		},
	};
}

/** Whether any review fallback escalation or node-failure succession on this manifest needs advancement. */
export function needsAnySuccessionAdvance(manifest: BootstrapManifest): boolean {
	if (manifest.session_dir_removed) return false;
	const dir = manifest.session_dir;
	if (manifest.review_plan) {
		const fallbackNeeds = manifest.review_plan.loops.some(loop => {
			if (!loop.fallback?.instance_id) return false;
			try {
				const esc = readEscalation(dir, manifest.task_id, loop);
				return esc ? needsSuccessionAdvanceForState(dir, escalationToState(manifest, loop, esc)) : false;
			} catch {
				return false;
			}
		});
		if (fallbackNeeds) return true;
	}
	for (const root of successionRootInstances(dir)) {
		try {
			const latest = latestNodeSuccession(dir, manifest.task_id, root);
			if (latest && needsSuccessionAdvanceForState(dir, nodeSuccessionToState(manifest, latest))) {
				return true;
			}
		} catch {
			continue;
		}
	}
	return false;
}

/** Advance every eligible review fallback and node-failure succession through the shared engine. */
export async function advanceAllSuccessions(
	deps: SuccessionRuntimeDeps,
	manifest: BootstrapManifest,
	signal?: AbortSignal,
): Promise<void> {
	if (manifest.session_dir_removed || manifest.status !== "applied") return;
	if (!existsSync(join(manifest.session_dir, "release.json"))) return;
	if (manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (!loop.fallback?.instance_id) continue;
			await advanceSuccession(deps, manifest, createReviewFallbackAdapter(loop), signal);
		}
	}
	for (const root of successionRootInstances(manifest.session_dir)) {
		let latest: SuccessionRecord | undefined;
		try {
			latest = latestNodeSuccession(manifest.session_dir, manifest.task_id, root);
		} catch {
			continue;
		}
		if (!latest) continue;
		await advanceSuccession(deps, manifest, createNodeFailureAdapter(root, latest.sequence), signal);
	}
}

/** Re-export used by cleanup when closing a recorded fallback handle. */
export { syntheticFallbackLaunch };

/** Fail closed if any other node waiting on `rootInstanceId`'s write paths has already been admitted. */
function assertNoConflictingAdmittedWriter(manifest: BootstrapManifest, rootInstanceId: string): void {
	const dir = manifest.session_dir;
	for (const entry of manifest.pane_manifest) {
		if (entry.instance_id === rootInstanceId) continue;
		if (!entry.ownership_wait_for?.includes(rootInstanceId)) continue;
		const ownFile = ownershipPath(dir, entry.instance_id);
		if (!existsSync(ownFile)) continue;
		let ownState: string;
		try {
			const parsed = parseOwnershipRecord(readJson<unknown>(ownFile), {
				run_id: manifest.task_id,
				instance_id: entry.instance_id,
				node_id: entry.node_id,
				persona_name: entry.persona_name,
				attempt_id: manifest.review_plan ? attemptKey(manifest.review_plan, entry.instance_id, 1) : undefined,
			});
			ownState = parsed.state;
		} catch (error) {
			throw new Error(`Cannot commit succession for ${rootInstanceId}: conflicting writer ${entry.instance_id} ownership record is unusable (${errorMessage(error)})`);
		}
		if (ownState === "admitted") {
			throw new Error(`Cannot commit succession for ${rootInstanceId}: conflicting writer ${entry.instance_id} (${entry.node_id}) is already admitted on overlapping write paths`);
		}
	}
}

/** Require `retain_hold_on_failure: true` on the root worker config before committing sequence 1 so no writer can slip in between failure and commit. */
function assertRootRetainsHold(manifest: BootstrapManifest, rootInstanceId: string): void {
	const cfgPath = join(manifest.session_dir, `${rootInstanceId}.config.json`);
	if (!existsSync(cfgPath)) {
		throw new PermanentLadderCommitError(`Cannot commit succession for ${rootInstanceId}: missing root worker configuration`);
	}
	const rootCfg = parseWorkerConfig(readRegularJsonNoSymlink<unknown>(cfgPath, "root worker config"));
	if (!rootCfg.retain_hold_on_failure) {
		throw new PermanentLadderCommitError(`Cannot commit succession for ${rootInstanceId}: root worker config must set retain_hold_on_failure: true to hold write paths across failure`);
	}
}

/**
 * Commit a node-failure succession record, publish its offer (with the committed record as source),
 * and immediately place/preserve the parked exclusive checkout hold for the node's cooperation group.
 * Refuses to commit if a conflicting writer has already been admitted on overlapping write paths,
 * or if sequence 1's root worker did not set `retain_hold_on_failure: true`.
 */
export function commitNodeSuccessionWithHold(params: {
	manifest: BootstrapManifest;
	commit: Parameters<typeof commitNodeSuccession>[0];
	/** Allow fallback ladder roots whose config lives under `<fallback_instance_id>.config.json` (already sets retain_hold_on_failure). */
	skipRetainHoldCheck?: boolean;
}): { record: SuccessionRecord; offer: HandoffOffer } {
	return withSyncRunLock(join(params.manifest.session_dir, "succession-commit"), () => {
		assertNoConflictingAdmittedWriter(params.manifest, params.commit.root_instance_id);
		if (params.commit.sequence === 1 && !params.skipRetainHoldCheck) {
			assertRootRetainsHold(params.manifest, params.commit.root_instance_id);
		}
		const record = commitNodeSuccession(params.commit);
		const offer = writeNodeSuccessionOffer(params.manifest.session_dir, Boolean(params.manifest.review_plan), record);
		if (shouldHoldCheckoutOnNormalSuccession(params.manifest, record.root_instance_id)) {
			holdCheckoutObservationForSuccession({
				projectCwd: params.manifest.project_cwd,
				sessionDir: params.manifest.session_dir,
				runId: params.manifest.task_id,
				nodeId: record.node_id,
				instanceId: record.predecessor_instance_id,
				attemptId: record.predecessor_attempt_id,
				cooperationGroup: nodeCooperationGroupForRoot(params.manifest.task_id, record.root_instance_id, params.manifest),
				writerMaySurvive: false,
			});
		}
		return { record, offer };
	});
}
