/**
 * Dispatcher-side model-ladder advancement:
 * - Reads durable attempt history and asks the pure `bootstrap/model-ladder.ts` module what to do next.
 * - Guards budget checks and succession commits under the shared `review-budget` lock (same lock
 *   used by `reserveRevision` and `commitEscalation`).
 * - Never auto-advances or releases holds when any attempt is `stopped_for_attention` (even on cancel).
 * - Never launches a successor before the root node's own dependencies admit it.
 * - Finalizes `root_blocked` and operator-cancelled ladders cleanly, releasing holds.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runCancelPath } from "./cancellation.ts";
import { nodeCooperationGroupForRoot, releaseCheckoutObservationGroup } from "./checkout-observation.ts";
import {
	handoffId, handoffNotification, handoffOfferPath, handoffRecoveryPath, inputDigest, markHandoffQueued, offerHandoff,
	parseHandoffRecovery, sendViaUnixComs, type HandoffOffer, type HandoffRecovery, type HandoffRetry,
} from "./handoff.ts";
import type { Host } from "./host.ts";
import {
	buildSuccessionSpecFromLadder, clearLadderCommitError, collectLadderAttempts, isParkedBuilderUnavailable, isPermanentLadderCommitError,
	ladderCanStillMove, ladderFinalPath, loopAllowsStandingPartial,
	readBoundLadderSpecs, readLadderCommitError, readLadderFinal, readNodeCancelCause, readRootWorkerConfigSafe,
	runAttemptBudgetInfo, writeLadderCommitError, writeLadderFinal, type LadderFinalRecord,
} from "./ladder-state.ts";
import { decideLadderStep, remainingLadderTries, slotForNextAttempt, type LadderNextStep } from "./model-ladder.ts";
import { resolveLadderAttemptRecord } from "./ladder-speaker.ts";
import { admission, evaluateJoinAdmission, evaluateSinglePredecessorStatus, executionOf, processState, sourceNode, sourceRecord } from "./node-admission.ts";
import { ownershipPath, ownershipRecord, parseOwnershipRecord, publishFailFast } from "./ownership.ts";
import { attemptKey, attemptNumber, commitEscalationLocked, finalizeReview, readEscalation, readFinalization, reviewBudgetSummary, reviewLoopFor, reviewRoutes, reviewVerdict, revisionCapacity, revisionReserved, settleReviewFailure, updateEscalation, type EscalationTriggerKind } from "./review-loop.ts";
import { reviewMemberInputAttempt } from "./review-pairing.ts";
import {
	atomicJson, dispositionPath, dispositionRecord, errorMessage, failurePolicyOf,
	inboundEdgesOf, nodeLabel, outboundEdgesOf, parseCompletion, parseDisposition, parseWorkerReady, processAlive, publishExclusive, readJson, readyPath, resultPath, withRunLock,
	type AgentLaunch, type BootstrapManifest, type WorkerConfig,
} from "./session-store.ts";
import { checkSuccessionAuthority, commitNodeSuccessionWithHold, SuccessionAuthorityError } from "./succession.ts";
import {
	readNodeSuccessions, successorInstanceForAttempt, updateNodeSuccession, writeBoundSuccessionSpec,
} from "./succession-store.ts";

/** Collect every successor instance from the node's succession chain so finalization releases all retained holds. */
function collectAllSuccessorReleases(
	manifest: BootstrapManifest,
	rootInstanceId: string,
	fallback?: { successor_instance_id: string; successor_attempt_id: string },
): Array<{ instance_id: string; attempt_id: string }> {
	try {
		return readNodeSuccessions(manifest.session_dir, manifest.task_id, rootInstanceId)
			.map(rec => ({ instance_id: rec.successor_instance_id, attempt_id: rec.successor_attempt_id }));
	} catch {
		return fallback
			? [{ instance_id: fallback.successor_instance_id, attempt_id: fallback.successor_attempt_id }]
			: [];
	}
}

/** Release an admitted ownership record for a ladder root or successor once the ladder finishes. */
function releaseOwnershipRecord(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	instanceId: string,
	attemptId: string | undefined,
): void {
	const ownFile = ownershipPath(manifest.session_dir, instanceId);
	if (!existsSync(ownFile)) return;
	try {
		const existing = parseOwnershipRecord(readJson<unknown>(ownFile), {
			run_id: manifest.task_id,
			instance_id: instanceId,
			node_id: entry.node_id,
			persona_name: entry.persona_name,
			attempt_id: manifest.review_plan ? attemptId : undefined,
		});
		if (existing.state === "released") return;
		const released = ownershipRecord({
			identity: existing.identity,
			state: "released",
			write_paths: existing.write_paths,
			read_paths: existing.read_paths,
			waiting_for: existing.waiting_for,
			startup_seen: false,
			admitted_at: existing.admitted_at,
			released_at: new Date().toISOString(),
		});
		atomicJson(ownFile, released);
	} catch (error) {
		if (/identity mismatch/i.test(errorMessage(error))) throw error;
		// Leave unreadable ownership untouched so it fails closed in status.
	}
}

export interface LadderAdvanceDeps {
	hostForManifest?: (manifest: BootstrapManifest) => Host;
	dispatcher?: () => { session_id?: string; endpoint?: string; name?: string } | undefined;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	/** Optional factory managing-session authority check run before each commit or finalization. */
	assertAuthority?: () => void;
}

export interface PublishedLadderOffer {
	offer: HandoffOffer;
	sourceCfg: WorkerConfig;
	resultFile: string;
	dest: string;
	sourceScope: string | undefined;
}

async function wakePublishedLadderOffer(
	manifest: BootstrapManifest,
	item: PublishedLadderOffer,
	deps?: LadderAdvanceDeps,
): Promise<void> {
	if (!deps) return;
	const rdyFile = readyPath(manifest.session_dir, item.dest);
	const offerKey = attemptKey(manifest.review_plan, item.dest, 1);
	const recoveryFile = handoffRecoveryPath(manifest.session_dir, offerKey, item.sourceScope);
	let recoveryRecord: HandoffRecovery | undefined;
	let recoveryRetry: HandoffRetry | undefined;
	let sent = false;
	const dispatcher = deps.dispatcher?.();
	if (dispatcher?.session_id && existsSync(rdyFile)) {
		try {
			const ready = parseWorkerReady(readJson<unknown>(rdyFile));
			if (ready.task_id === manifest.task_id && ready.token === manifest.token && ready.instance_id === item.dest && ready.endpoint) {
				// Record the dispatcher sender in handoff-recovery.json BEFORE sending so the dependent accepts it (ADR 0003 / D3).
				const existingRecovery = existsSync(recoveryFile) ? parseHandoffRecovery(readJson<unknown>(recoveryFile)) : undefined;
				if (!existingRecovery || existingRecovery.handoff_id === item.offer.handoff_id) {
					recoveryRecord = existingRecovery ?? {
						version: 1,
						run_id: manifest.task_id,
						handoff_id: item.offer.handoff_id,
						input_digest: item.offer.input_digest,
						source: item.offer.source.instance_id,
						destination: item.dest,
						retries: [],
					};
					recoveryRetry = {
						seq: recoveryRecord.retries.length + 1,
						at: new Date().toISOString(),
						sender_session: dispatcher.session_id,
						transport: "pending",
					};
					recoveryRecord.retries.push(recoveryRetry);
					atomicJson(recoveryFile, recoveryRecord);
					const comsRes = await sendViaUnixComs({
						comsDir: item.sourceCfg.coms_dir,
						comsProject: manifest.coms_project,
						senderSessionId: dispatcher.session_id,
						senderEndpoint: dispatcher.endpoint ?? "",
						senderName: dispatcher.name ?? "bootstrap",
						senderCwd: manifest.project_cwd,
						targetSessionOrInstance: ready.session_id,
						targetEndpoint: ready.endpoint,
						prompt: handoffNotification(item.sourceCfg, item.offer, item.resultFile, false),
						msgIdPrefix: "bs",
						signal: deps.signal,
						env: deps.env,
					});
					if (comsRes.delivered) {
						recoveryRetry.transport = "acknowledged";
						recoveryRetry.acknowledged_at = new Date().toISOString();
						atomicJson(recoveryFile, recoveryRecord);
						markHandoffQueued(item.sourceCfg, item.offer, undefined, item.sourceScope, "coms");
						sent = true;
					} else {
						recoveryRetry.transport = "failed";
						recoveryRetry.error = comsRes.error ?? "coms: delivery unknown: no acknowledgement";
						atomicJson(recoveryFile, recoveryRecord);
					}
				}
			}
		} catch { /* fall through to pane wake-up */ }
	}
	if (!sent && deps.hostForManifest) {
		try {
			const wakeRes = await deps.hostForManifest(manifest).sendWakeUp({
				sessionDir: manifest.session_dir,
				destinationAttempt: item.offer.destination.attempt_id,
				handoffId: item.offer.handoff_id,
				destinationInstance: item.dest,
				sourceInstance: item.sourceScope,
				reviewPlan: manifest.review_plan,
				topology: manifest.topology,
				signal: deps.signal,
			});
			if (wakeRes.outcome === "sent") {
				if (recoveryRecord && recoveryRetry) {
					recoveryRetry.transport = "pane_fallback";
					recoveryRetry.acknowledged_at = new Date().toISOString();
					atomicJson(recoveryFile, recoveryRecord);
				}
				markHandoffQueued(item.sourceCfg, item.offer, undefined, item.sourceScope, "pane_fallback");
			}
		} catch { /* best effort; recovery can still redeliver */ }
	}
}

/** Perform the durable final-release step for a finished ladder (success, partial-stands, failure, capped, blocked, or cancelled). */
export function finalizeLadderNode(params: {
	manifest: BootstrapManifest;
	entry: AgentLaunch;
	record: LadderFinalRecord;
	releaseSuccessors?: readonly { instance_id: string; attempt_id: string }[];
	/** Skip releasing checkout group when a writer may still survive / is uncertain. */
	writerUncertain?: boolean;
	/** Skip triggering `fail_fast` (e.g. builder exhausted its ladder and is handing off to persona fallback). */
	skipFailFast?: boolean;
}): PublishedLadderOffer[] {
	const { manifest, entry, record, releaseSuccessors = [], writerUncertain = false, skipFailFast = false } = params;
	const publishedOffers: PublishedLadderOffer[] = [];
	writeLadderFinal(manifest.session_dir, record);
	const loop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, entry.instance_id) : undefined;
	const loopStillOpen = Boolean(loop && !readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer));
	if (!writerUncertain && !loopStillOpen) {
		releaseOwnershipRecord(manifest, entry, entry.instance_id, manifest.review_plan ? `${entry.instance_id}.1` : undefined);
		for (const succ of releaseSuccessors) {
			releaseOwnershipRecord(manifest, entry, succ.instance_id, manifest.review_plan ? `${succ.instance_id}.1` : succ.attempt_id);
		}
		try {
			releaseCheckoutObservationGroup({
				projectCwd: manifest.project_cwd,
				sessionDir: manifest.session_dir,
				runId: manifest.task_id,
				cooperationGroup: nodeCooperationGroupForRoot(manifest.task_id, entry.instance_id, manifest),
			});
		} catch { /* best effort release */ }
	}
	if (!skipFailFast && (record.final_outcome === "failure" || record.final_outcome === "exhausted") && failurePolicyOf(manifest) === "fail_fast") {
		try {
			publishFailFast({
				sessionDir: manifest.session_dir,
				taskId: manifest.task_id,
				token: manifest.token,
				cause: {
					node_id: entry.node_id,
					instance_id: record.last_instance_id,
					state: "failed",
					reason: record.reason,
				},
			});
		} catch { /* best effort */ }
	}
	// When the dispatcher finalizes a standing partial/success result (e.g. cap cut the ladder short after the
	// worker already suppressed its interim offer), publish the missing durable offer so dependents can consume it.
	// In a review loop, a successful builder's approval/forward handoff is owned by the reviewer, not finalizeLadderNode.
	if ((record.final_outcome === "partial" && !loop?.member_ladders?.includes(entry.instance_id)) || (record.final_outcome === "success" && !loop)) {
		try {
			const resFile = resultPath(manifest.session_dir, record.last_key);
			const rootCfg = readRootWorkerConfigSafe(manifest.session_dir, entry.instance_id);
			if (rootCfg?.handoff_protocol && existsSync(resFile)) {
				const comp = parseCompletion(readJson<unknown>(resFile), {
					run_id: manifest.task_id,
					node_id: entry.node_id,
					persona_name: entry.persona_name,
					instance_id: record.last_instance_id,
					attempt_id: record.last_attempt_id,
					kind: "agent",
					version: manifest.version,
				});
				const sourceCfg = { ...rootCfg, instance_id: entry.instance_id, attempt_id: record.last_attempt_id };
				const destinations = rootCfg.outbound_edges?.length
					? rootCfg.outbound_edges
					: rootCfg.successor
						? [rootCfg.successor]
						: outboundEdgesOf(manifest.pane_manifest, entry.instance_id);
				const sourceScope = rootCfg.topology === "graph" || rootCfg.review_plan ? entry.instance_id : undefined;
				for (const dest of destinations) {
					const offerKey = attemptKey(manifest.review_plan, dest, 1);
					const offerFile = handoffOfferPath(manifest.session_dir, offerKey, sourceScope);
					if (existsSync(offerFile)) continue;
					const offer = offerHandoff(sourceCfg, comp, resFile, record.finalized_at, "dispatcher", dest, sourceScope, 1);
					publishedOffers.push({ offer, sourceCfg, resultFile: resFile, dest, sourceScope });
				}
			}
		} catch { /* best effort; recovery can still redeliver */ }
	}
	return publishedOffers;
}

/** Check whether an unadmitted root node's upstream dependencies currently admit, wait, block, or need attention. */
function checkUnadmittedDependencies(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
):
	| { outcome: "admit" }
	| { outcome: "wait" }
	| { outcome: "blocked"; reason: string; causes: ReturnType<typeof dispositionRecord>["causes"] }
	| { outcome: "needs_attention"; reason: string; causes: ReturnType<typeof dispositionRecord>["causes"] } {
	const rootCfg = readRootWorkerConfigSafe(manifest.session_dir, entry.instance_id);
	if (!rootCfg) return { outcome: "admit" };
	const inbound = inboundEdgesOf(rootCfg);
	if (inbound.length === 0) return { outcome: "admit" };
	if (inbound.length > 1) {
		const res = evaluateJoinAdmission(rootCfg, inbound);
		if (res.outcome === "admit") return { outcome: "admit" };
		if (res.outcome === "wait") {
			for (const src of res.pendingSources) {
				if (ladderCanStillMove(rootCfg.session_dir, rootCfg.task_id, src, rootCfg.version)) continue;
				const exec = executionOf(sourceRecord(rootCfg, src));
				const node = sourceNode(rootCfg, src);
				if (exec?.state === "needs_attention") {
					const reason = exec.reason ?? `Upstream dependency ${node} needs attention`;
					return { outcome: "needs_attention", reason, causes: [{ node_id: node, state: "needs_attention", reason }] };
				}
				if (!exec && processState(rootCfg, src) === "exited") {
					// Re-read the upstream result once before settling permanently as needs_attention,
					// closing the race where the upstream saved its result right before exiting.
					if (executionOf(sourceRecord(rootCfg, src))) return { outcome: "wait" };
					const reason = `Upstream dependency ${node} exited without recording an outcome`;
					return { outcome: "needs_attention", reason, causes: [{ node_id: node, state: "needs_attention", reason }] };
				}
			}
			return { outcome: "wait" };
		}
		return { outcome: "blocked", reason: res.reason, causes: res.causes };
	}
	const src = inbound[0]!;
	const sourceLoop = reviewLoopFor(rootCfg.review_plan, src);
	const awaitedLoop = sourceLoop !== reviewLoopFor(rootCfg.review_plan, rootCfg.instance_id) ? sourceLoop : undefined;
	const memberRetry = sourceLoop?.member_ladders?.includes(entry.instance_id);
	const sourceAttempt = memberRetry ? reviewMemberInputAttempt(manifest.session_dir, manifest.task_id, entry.instance_id, 1, src, true) : undefined;
	if (memberRetry && !sourceAttempt) return { outcome: "wait" };
	const incoming = { ...rootCfg, predecessor: src, ...(sourceAttempt ? { predecessor_attempt: attemptNumber(sourceAttempt) } : {}) };
	const single = evaluateSinglePredecessorStatus(incoming, awaitedLoop);
	if (single.blocked) {
		return { outcome: "blocked", reason: single.blocked.reason, causes: single.blocked.causes };
	}
	if (!single.execution || single.execution.state === "needs_attention") {
		if (!ladderCanStillMove(rootCfg.session_dir, rootCfg.task_id, src, rootCfg.version)) {
			const node = sourceNode(rootCfg, src);
			if (single.execution?.state === "needs_attention") {
				const reason = single.execution.reason ?? `Upstream dependency ${node} needs attention`;
				return { outcome: "needs_attention", reason, causes: [{ node_id: node, state: "needs_attention", reason }] };
			}
			if (!single.execution && processState(rootCfg, src) === "exited") {
				// Re-read the upstream result once before settling permanently as needs_attention.
				const recheck = evaluateSinglePredecessorStatus(incoming, awaitedLoop);
				if (recheck.blocked) return { outcome: "blocked", reason: recheck.blocked.reason, causes: recheck.blocked.causes };
				if (recheck.execution) return { outcome: "wait" };
				const reason = `Upstream dependency ${node} exited without recording an outcome`;
				return { outcome: "needs_attention", reason, causes: [{ node_id: node, state: "needs_attention", reason }] };
			}
		}
		return { outcome: "wait" };
	}
	// Finding E: apply the full admission check (dependency_policy + required_checks), not just delivery/failure!
	const dec = admission(single.incoming, single.record, single.finalization);
	if (!dec.admit) {
		if (dec.outcome === "blocked") return { outcome: "blocked", reason: dec.reason, causes: dec.causes };
		return { outcome: "wait" };
	}
	return { outcome: "admit" };
}

function hasOpenLadderCloseError(manifest: BootstrapManifest, entry: AgentLaunch): boolean {
	return Boolean(manifest.cleanup_errors?.some(err =>
		err.startsWith("Node successions:") ||
		err.startsWith(`${nodeLabel(entry)}:`) ||
		err.startsWith(`${nodeLabel(entry)} (`) ||
		err.startsWith(`${entry.node_id} (`)
	));
}

/** Finalize a single operator-cancelled unfinished ladder entry (releasing holds and writing `ladder-final.json`). */
export function finalizeCancelledLadderEntry(manifest: BootstrapManifest, entry: AgentLaunch): boolean {
	if (!entry.model_ladder?.length || manifest.session_dir_removed) return false;
	if (hasOpenLadderCloseError(manifest, entry)) return false;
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
		runLockHeld: true,
	});
	const last = collected.attempts.at(-1);
	if (!collected.cancelled || collected.pending || !last || last.outcome === "successful" || collected.has_stopped_for_attention || collected.latest_succession?.phase === "uncertain") return false;
	const rootCancel = readNodeCancelCause(manifest.session_dir, manifest.task_id, entry.node_id, entry.persona_name, entry.instance_id);
	const lastCancel = last.instance_id === entry.instance_id
		? rootCancel
		: readNodeCancelCause(manifest.session_dir, manifest.task_id, entry.node_id, entry.persona_name, last.instance_id);
	const hasReviewPlan = Boolean(manifest.review_plan);
	const lastKey = hasReviewPlan && last.instance_id === entry.instance_id ? `${entry.instance_id}.1` : last.instance_id;
	const succRelease = collectAllSuccessorReleases(manifest, entry.instance_id, collected.latest_succession);
	clearLadderCommitError(manifest.session_dir, entry.instance_id);
	finalizeLadderNode({
		manifest,
		entry,
		releaseSuccessors: succRelease,
		record: {
			version: 1,
			run_id: manifest.task_id,
			node_id: entry.node_id,
			root_instance_id: entry.instance_id,
			final_outcome: "cancelled",
			last_attempt: last.attempt,
			last_instance_id: last.instance_id,
			last_attempt_id: last.attempt_id,
			last_key: lastKey,
			last_model: last.model,
			last_rung_index: last.rung_index,
			last_try_in_rung: last.try_in_rung,
			reason: last.reason ?? rootCancel.reason ?? lastCancel.reason ?? "Cancelled before next ladder attempt",
			finalized_at: new Date().toISOString(),
		},
	});
	return true;
}

/**
 * Advance every eligible ladder node in a manifest under the shared `review-budget` lock:
 * commits the next succession via `commitNodeSuccessionWithHold` when tries remain,
 * or runs `finalizeLadderNode` (releasing holds and triggering `fail_fast` if configured)
 * when the ladder ends.
 */
export async function advanceModelLadders(
	manifest: BootstrapManifest,
	deps?: LadderAdvanceDeps,
): Promise<{ committed: number; finalized: number }> {
	let committed = 0;
	let finalized = 0;
	if (manifest.session_dir_removed || manifest.status !== "applied") return { committed, finalized };
	if (!existsSync(join(manifest.session_dir, "release.json"))) return { committed, finalized };
	const hasFallbackLadder = Boolean(manifest.review_plan?.loops.some(l => l.fallback?.model_ladder?.length));
	if (!manifest.pane_manifest.some(entry => entry.model_ladder?.length) && !hasFallbackLadder) return { committed, finalized };

	const hasReviewPlan = Boolean(manifest.review_plan);
	const runCancelled = existsSync(runCancelPath(manifest.session_dir));
	const pendingWakeUps: PublishedLadderOffer[] = [];

	await withRunLock(join(manifest.session_dir, "review-budget"), async () => {
		const candidates: Array<{ entry: AgentLaunch; startAttempt?: number }> = manifest.pane_manifest.map(entry => ({ entry }));
		if (manifest.review_plan) {
			for (const loop of manifest.review_plan.loops) {
				if (!loop.fallback?.instance_id || !loop.fallback.model_ladder?.length) continue;
				try {
					const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
					if (!esc) continue;
					const targetEntry = manifest.pane_manifest.find(e => e.instance_id === loop.target);
					if (!targetEntry) continue;
					candidates.push({
						entry: {
							...targetEntry,
							instance_id: loop.fallback.instance_id,
							persona_name: loop.fallback.persona,
							attempt_id: `${loop.fallback.instance_id}.${esc.fallback_attempt}`,
							model_ladder: loop.fallback.model_ladder,
						},
						startAttempt: esc.fallback_attempt,
					});
				} catch { /* ignore unreadable escalation */ }
			}
		}
		for (const { entry, startAttempt } of candidates) {
			checkSuccessionAuthority(deps?.assertAuthority);
			const ladder = entry.model_ladder;
			if (!ladder?.length) continue;
			if (existsSync(ladderFinalPath(manifest.session_dir, entry.instance_id))) continue;
			let collected: ReturnType<typeof collectLadderAttempts>;
			try {
				if (readLadderFinal(manifest.session_dir, manifest.task_id, entry.instance_id)) continue;
				collected = collectLadderAttempts({
					sessionDir: manifest.session_dir,
					runId: manifest.task_id,
					nodeId: entry.node_id,
					personaName: entry.persona_name,
					rootInstanceId: entry.instance_id,
					ladder,
					hasReviewPlan,
					reviewPlan: manifest.review_plan,
					version: manifest.version,
					runLockHeld: true,
					...(startAttempt !== undefined ? { startAttempt } : {}),
				});
			} catch {
				continue;
			}
			if (collected.pending || collected.waiting_for_human || collected.attempts.length === 0) continue;

			// Finding 10: NEVER release holds or finalize when any attempt is stopped_for_attention (even on cancel!).
			if (collected.has_stopped_for_attention) continue;

			// Do not advance, finalize, or release holds while this ladder node has an open refused-close error.
			if (hasOpenLadderCloseError(manifest, entry)) continue;

			const last = collected.attempts[collected.attempts.length - 1]!;
			const lastKey = hasReviewPlan ? last.attempt_id : last.instance_id;
			const succRelease = collectAllSuccessorReleases(manifest, entry.instance_id, collected.latest_succession);
			const loop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, entry.instance_id) : undefined;
			const isFallbackRoot = Boolean(loop?.fallback?.instance_id === entry.instance_id);
			const isLoopBuilder = Boolean(loop && (loop.target === entry.instance_id || isFallbackRoot));
			const isOtherLoopMember = Boolean(loop && !isLoopBuilder);
			const loopFinal = loop && readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer);

			// Finding 5: root blocked/skipped by upstream dependencies is final — launch nothing!
			if (collected.root_blocked) {
				finalizeLadderNode({
					manifest,
					entry,
					releaseSuccessors: succRelease,
					record: {
						version: 1,
						run_id: manifest.task_id,
						node_id: entry.node_id,
						root_instance_id: entry.instance_id,
						final_outcome: "blocked",
						last_attempt: last.attempt,
						last_instance_id: last.instance_id,
						last_attempt_id: last.attempt_id,
						last_key: lastKey,
						last_model: last.model,
						last_rung_index: last.rung_index,
						last_try_in_rung: last.try_in_rung,
						reason: collected.root_blocked_reason ?? last.reason ?? "Blocked by upstream dependency",
						finalized_at: new Date().toISOString(),
					},
				});
				finalized++;
				continue;
			}

			// Finding 1 & 2: distinguish operator cancel from `task_timeout` (timeout uses a try!).
			const rootCancel = readNodeCancelCause(manifest.session_dir, manifest.task_id, entry.node_id, entry.persona_name, entry.instance_id);
			const lastCancel = last.instance_id === entry.instance_id
				? rootCancel
				: readNodeCancelCause(manifest.session_dir, manifest.task_id, entry.node_id, entry.persona_name, last.instance_id);
			const operatorCancelled = runCancelled || collected.cancelled || rootCancel.operatorCancel || lastCancel.operatorCancel;

			if (operatorCancelled && last.outcome !== "successful") {
				clearLadderCommitError(manifest.session_dir, entry.instance_id);
				const cancelReason = last.reason ?? rootCancel.reason ?? lastCancel.reason ?? "Cancelled before next ladder attempt";
				if (loop && manifest.review_plan && last.outcome !== "rejected") {
					try {
						settleReviewFailure(
							{
								session_dir: manifest.session_dir,
								task_id: manifest.task_id,
								review_plan: manifest.review_plan,
								instance_id: last.instance_id,
								node_id: entry.node_id,
								attempt_id: last.attempt_id,
								factory_managed: manifest.factory_managed,
								roster: manifest.pane_manifest,
							},
							{ state: "cancelled", reason: cancelReason, causes: [{ node_id: entry.node_id, state: "cancelled", reason: cancelReason }] },
						);
					} catch { /* best effort; finalization reconciled elsewhere */ }
				}
				pendingWakeUps.push(...finalizeLadderNode({
					manifest,
					entry,
					releaseSuccessors: succRelease,
					record: {
						version: 1,
						run_id: manifest.task_id,
						node_id: entry.node_id,
						root_instance_id: entry.instance_id,
						final_outcome: "cancelled",
						last_attempt: last.attempt,
						last_instance_id: last.instance_id,
						last_attempt_id: last.attempt_id,
						last_key: lastKey,
						last_model: last.model,
						last_rung_index: last.rung_index,
						last_try_in_rung: last.try_in_rung,
						reason: cancelReason,
						finalized_at: new Date().toISOString(),
					},
				}));
				finalized++;
				continue;
			}

			// A successful review (including rejection) or middle pass is parked, not terminal.
			if (isOtherLoopMember && !loopFinal && last.outcome === "successful") continue;
			const { remaining, cap_label } = isFallbackRoot && manifest.review_plan
				? (() => {
					const budget = manifest.review_plan.max_total_attempts;
					const source = manifest.review_plan.max_total_attempts_source ?? "built-in";
					const summary = reviewBudgetSummary(manifest.session_dir, manifest.task_id, manifest.review_plan);
					return {
						remaining: Math.max(0, budget - summary.reserved_attempts),
						cap_label: `max_total_attempts (${budget} from ${source})`,
					};
				})()
				: runAttemptBudgetInfo(manifest);
			const step = decideLadderStep({
				ladder,
				attempts: collected.attempts,
				remaining_run_budget: last.outcome === "rejected" ? undefined : remaining,
				cap_label,
				has_persona_fallback: !isFallbackRoot && isLoopBuilder && Boolean(loop?.fallback?.instance_id),
				in_review_loop: isLoopBuilder,
			});

			if (step.action === "needs_attention") continue;

			if (step.action === "persona_fallback" && loop?.fallback?.instance_id && manifest.review_plan && !isFallbackRoot) {
				// Builder ladder exhausted by rejection, failure, or unreachable model — hand off once to the fallback persona!
				const allSkipped = collected.attempts.length > 0 && new Set(collected.attempts.filter(a => a.outcome === "unreachable").map(a => a.rung_index)).size >= ladder.length;
				const endedUnreachable = allSkipped || last.outcome === "unreachable";
				const unreachableModels = [...new Set(collected.attempts.filter(a => a.outcome === "unreachable").map(a => a.model))];
				const triggerKind: EscalationTriggerKind = last.outcome === "rejected"
					? "rejection"
					: endedUnreachable ? "unreachable" : "failure";
				let triggerAttempt = last.outcome === "rejected" && last.review_attempt !== undefined ? last.review_attempt : 0;
				if (triggerAttempt === 0) {
					for (let n = 1; n <= loop.max_revisions + 1; n++) {
						const revActor = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, loop.reviewer, n, true);
						if (existsSync(resultPath(manifest.session_dir, revActor.key))) triggerAttempt = n;
					}
				}
				const fbAttempt = triggerAttempt + 1;
				let revActor: ReturnType<typeof resolveLadderAttemptRecord> | undefined;
				let revResFile: string | undefined;
				let revComp: ReturnType<typeof parseCompletion> | undefined;
				let escHandoffId: string;
				if (triggerKind === "rejection") {
					revActor = resolveLadderAttemptRecord(manifest.session_dir, manifest.task_id, loop.reviewer, triggerAttempt, true);
					revResFile = resultPath(manifest.session_dir, revActor.key);
					if (!existsSync(revResFile)) continue;
					try {
						revComp = parseCompletion(readJson<unknown>(revResFile), {
							run_id: manifest.task_id,
							instance_id: revActor.instance_id,
							attempt_id: revActor.attempt_id,
							version: manifest.version,
						});
					} catch {
						continue;
					}
					// Produce the exact same handoff ID the reviewer computes, so either side can win the race safely.
					escHandoffId = handoffId({
						run_id: manifest.task_id,
						source_attempt_id: revActor.attempt_id,
						destination_node_id: entry.node_id,
						destination_attempt_id: `${loop.fallback.instance_id}.${fbAttempt}`,
						input_digest: inputDigest(revComp.result),
					});
				} else {
					escHandoffId = handoffId({
						run_id: manifest.task_id,
						source_attempt_id: last.attempt_id,
						destination_node_id: entry.node_id,
						destination_attempt_id: `${loop.fallback.instance_id}.${fbAttempt}`,
						input_digest: `${manifest.task_id}:${entry.instance_id}:${last.attempt_id}:${triggerKind}`,
					});
				}
				const escResult = commitEscalationLocked(
					manifest.session_dir,
					manifest.task_id,
					manifest.review_plan,
					loop,
					triggerAttempt,
					escHandoffId,
					Boolean(manifest.factory_managed),
					{
						triggerKind,
						triggerInstanceId: last.instance_id,
						triggerBuilderAttemptId: last.attempt_id,
					},
				);
				if (!escResult.exhausted && triggerKind === "rejection" && revActor && revResFile && revComp) {
					const offerFile = handoffOfferPath(manifest.session_dir, `${loop.fallback.instance_id}.${fbAttempt}`, loop.reviewer);
					if (!existsSync(offerFile)) {
						const revRootCfg = readRootWorkerConfigSafe(manifest.session_dir, loop.reviewer);
						if (revRootCfg?.handoff_protocol) {
							try {
								offerHandoff(
									{ ...revRootCfg, instance_id: loop.reviewer, attempt_id: revActor.attempt_id },
									revComp,
									revResFile,
									undefined,
									"dispatcher",
									loop.fallback.instance_id,
									loop.reviewer,
									fbAttempt,
								);
							} catch { /* best effort; existing identical offer wins */ }
						}
					}
				}
				if (collected.latest_succession && collected.latest_succession.phase === "admitted") {
					try {
						updateNodeSuccession(
							manifest.session_dir,
							manifest.task_id,
							entry.instance_id,
							collected.latest_succession.sequence,
							() => ({ phase: "failed", error: step.reason }),
						);
					} catch { /* best effort */ }
				}
				if (escResult.exhausted) {
					try {
						settleReviewFailure(
							{
								session_dir: manifest.session_dir,
								task_id: manifest.task_id,
								review_plan: manifest.review_plan,
								instance_id: last.instance_id,
								node_id: entry.node_id,
								attempt_id: last.attempt_id,
								factory_managed: manifest.factory_managed,
								roster: manifest.pane_manifest,
							},
							{ state: "failed", reason: escResult.exhausted, causes: [{ node_id: entry.node_id, state: "failed", reason: escResult.exhausted }] },
						);
					} catch { /* best effort */ }
					finalizeLadderNode({
						manifest,
						entry,
						releaseSuccessors: succRelease,
						record: {
							version: 1,
							run_id: manifest.task_id,
							node_id: entry.node_id,
							root_instance_id: entry.instance_id,
							final_outcome: "failure",
							last_attempt: last.attempt,
							last_instance_id: last.instance_id,
							last_attempt_id: last.attempt_id,
							last_key: lastKey,
							last_model: last.model,
							last_rung_index: last.rung_index,
							last_try_in_rung: last.try_in_rung,
							...(endedUnreachable ? { ended_unreachable: true } : {}),
							...(unreachableModels.length ? { unreachable_models: unreachableModels } : {}),
							reason: escResult.exhausted,
							finalized_at: new Date().toISOString(),
						},
					});
					finalized++;
					continue;
				}
				finalizeLadderNode({
					manifest,
					entry,
					releaseSuccessors: succRelease,
					skipFailFast: true,
					record: {
						version: 1,
						run_id: manifest.task_id,
						node_id: entry.node_id,
						root_instance_id: entry.instance_id,
						final_outcome: "exhausted",
						last_attempt: last.attempt,
						last_instance_id: last.instance_id,
						last_attempt_id: last.attempt_id,
						last_key: lastKey,
						last_model: last.model,
						last_rung_index: last.rung_index,
						last_try_in_rung: last.try_in_rung,
						...(endedUnreachable ? { ended_unreachable: true } : {}),
						...(unreachableModels.length ? { unreachable_models: unreachableModels } : {}),
						reason: step.reason,
						finalized_at: new Date().toISOString(),
					},
				});
				committed++;
				continue;
			}

			let effectiveStep: LadderNextStep = step;
			if (step.action === "continue_in_session") {
				if (!loop) continue;
				const existingFinalization = readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer);
				if (existingFinalization) {
					// Finding 7: loop already finalized (e.g. reviewer crashed between finalize.json and ladder-final.json).
					const finalOutcome: LadderFinalRecord["final_outcome"] = existingFinalization.exhausted?.state === "needs_attention"
						? "exhausted"
						: existingFinalization.exhausted?.state === "failed"
							? "failure"
							: "success";
					const reason = existingFinalization.exhausted?.reason ?? step.reason;
					if (collected.latest_succession && collected.latest_succession.phase === "admitted") {
						try {
							updateNodeSuccession(
								manifest.session_dir,
								manifest.task_id,
								entry.instance_id,
								collected.latest_succession.sequence,
								() => ({
									phase: finalOutcome === "success" ? "completed" : "failed",
									...(finalOutcome !== "success" ? { error: reason } : {}),
								}),
							);
						} catch { /* best effort */ }
					}
					finalizeLadderNode({
						manifest,
						entry,
						releaseSuccessors: succRelease,
						record: {
							version: 1,
							run_id: manifest.task_id,
							node_id: entry.node_id,
							root_instance_id: entry.instance_id,
							final_outcome: finalOutcome,
							last_attempt: last.attempt,
							last_instance_id: last.instance_id,
							last_attempt_id: last.attempt_id,
							last_key: lastKey,
							last_model: last.model,
							last_rung_index: last.rung_index,
							last_try_in_rung: last.try_in_rung,
							...(existingFinalization.settled_capacity === "run_budget" ? { capped_by: cap_label ?? "max_total_attempts" } : {}),
							reason,
							finalized_at: new Date().toISOString(),
						},
					});
					finalized++;
					continue;
				}
				if (!isParkedBuilderUnavailable(manifest, loop, last)) continue;
				// Finding 2: parked builder exited or its tab closed before claiming the rejection revision;
				// replace it with a fresh same-rung succession covered by the reserved revision.
				const slot = slotForNextAttempt(ladder, collected.attempts);
				if (!slot) continue;
				effectiveStep = {
					action: "fresh_same_rung",
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					next_attempt: last.attempt + 1,
					model: slot.rung.model,
					...(slot.rung.thinking !== undefined ? { thinking: slot.rung.thinking } : {}),
					reason: `Parked agent ${last.instance_id} is closed or exited before claiming revision; starting fresh same-rung agent on ${slot.rung.model} (try ${slot.try_in_rung}/${slot.rung.tries}, rung ${slot.rung_index + 1}/${ladder.length})`,
				};
			}

			if (loop?.reviewer === entry.instance_id && loopFinal && isOtherLoopMember && last.outcome === "successful") {
				const comp = parseCompletion(readJson<unknown>(resultPath(manifest.session_dir, lastKey)), {
					run_id: manifest.task_id, instance_id: last.instance_id, attempt_id: last.attempt_id, version: manifest.version,
				});
				if (reviewVerdict(loop, comp.result) === "reject") {
					let cancelledReason: string | undefined;
					const dispFile = dispositionPath(manifest.session_dir, lastKey);
					if (existsSync(dispFile)) {
						try {
							const disp = parseDisposition(readJson<unknown>(dispFile), {
								run_id: manifest.task_id, node_id: entry.node_id, persona_name: entry.persona_name,
								instance_id: last.instance_id, attempt_id: last.attempt_id,
							});
							if (disp.state === "cancelled") cancelledReason = disp.reason;
						} catch { /* fall through */ }
					}
					if (cancelledReason !== undefined) {
						if (collected.latest_succession && collected.latest_succession.phase === "admitted") {
							try {
								updateNodeSuccession(manifest.session_dir, manifest.task_id, entry.instance_id, collected.latest_succession.sequence, () => ({
									phase: "failed",
									error: cancelledReason,
								}));
							} catch { /* best effort */ }
						}
						pendingWakeUps.push(...finalizeLadderNode({
							manifest,
							entry,
							releaseSuccessors: succRelease,
							record: {
								version: 1,
								run_id: manifest.task_id,
								node_id: entry.node_id,
								root_instance_id: entry.instance_id,
								final_outcome: "cancelled",
								last_attempt: last.attempt,
								last_instance_id: last.instance_id,
								last_attempt_id: last.attempt_id,
								last_key: lastKey,
								last_model: last.model,
								last_rung_index: last.rung_index,
								last_try_in_rung: last.try_in_rung,
								reason: cancelledReason,
								finalized_at: new Date().toISOString(),
							},
						}));
						finalized++;
						continue;
					}
					effectiveStep = {
						action: "finished", final_outcome: loopFinal.exhausted?.state === "needs_attention" ? "exhausted" : "failure",
						reason: loopFinal.exhausted?.reason ?? "Review was finalized without approval",
					};
				}
			}
			if (isOtherLoopMember && loopFinal && (effectiveStep.action === "fresh_same_rung" || effectiveStep.action === "next_rung")) {
				effectiveStep = { action: "finished", final_outcome: last.status === "partial" ? "partial" : "failure", reason: last.reason ?? "Review loop has finalized" };
			}

			if (effectiveStep.action === "finished") {
				if (isOtherLoopMember && !last.status) {
					// Error/timeout evidence alone does not prove that a resultless writer stopped.
					const ready = readyPath(manifest.session_dir, last.instance_id);
					if (existsSync(ready)) {
						try {
							const record = parseWorkerReady(readJson<unknown>(ready));
							if (record.task_id !== manifest.task_id || record.token !== manifest.token || record.instance_id !== last.instance_id || processAlive(record)) continue;
						} catch { continue; }
					} else if (!collected.latest_succession || collected.latest_succession.phase !== "failed") continue;
				}
				const standingMemberPartial = isOtherLoopMember && effectiveStep.final_outcome === "partial";
				const rootCfg = (standingMemberPartial || (isLoopBuilder && effectiveStep.final_outcome === "partial" && effectiveStep.last_partial_stands))
					? readRootWorkerConfigSafe(manifest.session_dir, entry.instance_id)
					: undefined;
				if (standingMemberPartial && !loopFinal && loop && rootCfg && loopAllowsStandingPartial(rootCfg, loop)) continue;
				const standing = effectiveStep.standing_instance_id && effectiveStep.standing_attempt_id
					? collected.attempts.find(att => att.instance_id === effectiveStep.standing_instance_id && att.attempt_id === effectiveStep.standing_attempt_id) ?? last
					: last;
				const standingKey = hasReviewPlan ? standing.attempt_id : standing.instance_id;
				// Finding 4: when a builder's standing partial is followed by unreachable rungs and the loop's next
				// member allows partial, publish the review offer and wait for the verdict before writing ladder-final.json.
				if (isLoopBuilder && !loopFinal && loop && rootCfg &&
					effectiveStep.final_outcome === "partial" && effectiveStep.last_partial_stands &&
					effectiveStep.ended_unreachable && loopAllowsStandingPartial(rootCfg, loop)) {
					try {
						const resFile = resultPath(manifest.session_dir, standingKey);
						if (rootCfg.handoff_protocol && existsSync(resFile)) {
							const comp = parseCompletion(readJson<unknown>(resFile), {
								run_id: manifest.task_id,
								node_id: entry.node_id,
								persona_name: entry.persona_name,
								instance_id: standing.instance_id,
								attempt_id: standing.attempt_id,
								kind: "agent",
								version: manifest.version,
							});
							const sourceCfg = { ...rootCfg, instance_id: entry.instance_id, attempt_id: standing.attempt_id };
							const outbound = (rootCfg.outbound_edges?.length
								? rootCfg.outbound_edges
								: rootCfg.successor
									? [rootCfg.successor]
									: outboundEdgesOf(manifest.pane_manifest, entry.instance_id))
								.filter(dest => loop.members.includes(dest));
							const routes = comp.identity && manifest.review_plan
								? reviewRoutes(manifest.session_dir, comp.identity, manifest.review_plan, comp.result, outbound)
								: outbound.map(dest => ({ instance: dest, attempt: standing.attempt }));
							const sourceScope = entry.instance_id;
							for (const { instance: dest, attempt: destAttempt } of routes) {
								const offerKey = attemptKey(manifest.review_plan, dest, destAttempt);
								const offerFile = handoffOfferPath(manifest.session_dir, offerKey, sourceScope);
								if (existsSync(offerFile)) continue;
								const offer = offerHandoff(sourceCfg, comp, resFile, new Date().toISOString(), "dispatcher", dest, sourceScope, destAttempt);
								pendingWakeUps.push({ offer, sourceCfg, resultFile: resFile, dest, sourceScope });
							}
						}
					} catch { /* best effort; recovery can still redeliver */ }
					continue;
				}
				// When a fallback ladder finishes with failure/exhausted, also mark the escalation record failed.
				if (isFallbackRoot && loop && (effectiveStep.final_outcome === "failure" || effectiveStep.final_outcome === "exhausted")) {
					try {
						if (readEscalation(manifest.session_dir, manifest.task_id, loop)) {
							updateEscalation(manifest.session_dir, manifest.task_id, loop, () => ({ phase: "failed", error: effectiveStep.reason }));
						}
					} catch { /* best effort */ }
				}
				const rejectedAtt = last.outcome === "rejected" ? last : standing;
				const finalizedOutcome: LadderFinalRecord["final_outcome"] =
					rejectedAtt.outcome === "rejected" && loop?.on_exhausted === "needs_attention"
						? "exhausted"
						: effectiveStep.final_outcome;
				// Settle the review loop before finalizing, so the shared checkout hold can be released.
				if (loop && manifest.review_plan && (finalizedOutcome === "failure" || finalizedOutcome === "exhausted" || standingMemberPartial)) {
					try {
						if (rejectedAtt.outcome === "rejected" && rejectedAtt.review_attempt !== undefined) {
							finalizeReview(manifest.session_dir, manifest.task_id, loop, rejectedAtt.review_attempt, effectiveStep.reason, "dispatcher", {
								exhaustedState: loop.on_exhausted,
							});
						} else {
							settleReviewFailure(
								{
									session_dir: manifest.session_dir,
									task_id: manifest.task_id,
									review_plan: manifest.review_plan,
									instance_id: standing.instance_id,
									node_id: entry.node_id,
									attempt_id: standing.attempt_id,
									factory_managed: manifest.factory_managed,
									roster: manifest.pane_manifest,
								},
								{ state: standingMemberPartial ? "partial" : "failed", reason: effectiveStep.reason, causes: [{ node_id: entry.node_id, state: standingMemberPartial ? "partial" : "failed", reason: effectiveStep.reason }] },
								undefined, { terminalReviewerLadder: entry.instance_id === loop.reviewer },
							);
						}
					} catch { /* best effort; finalization reconciled elsewhere */ }
				}
				if (collected.latest_succession && collected.latest_succession.phase === "admitted") {
					try {
						updateNodeSuccession(
							manifest.session_dir,
							manifest.task_id,
							entry.instance_id,
							collected.latest_succession.sequence,
							() => ({
								phase: finalizedOutcome === "success" || finalizedOutcome === "partial" ? "completed" : "failed",
								...(finalizedOutcome === "failure" || finalizedOutcome === "exhausted" ? { error: effectiveStep.reason } : {}),
							}),
						);
					} catch { /* best effort */ }
				}
				pendingWakeUps.push(...finalizeLadderNode({
					manifest,
					entry,
					releaseSuccessors: succRelease,
					record: {
						version: 1,
						run_id: manifest.task_id,
						node_id: entry.node_id,
						root_instance_id: entry.instance_id,
						final_outcome: finalizedOutcome,
						last_attempt: standing.attempt,
						last_instance_id: standing.instance_id,
						last_attempt_id: standing.attempt_id,
						last_key: standingKey,
						last_model: standing.model,
						last_rung_index: standing.rung_index,
						last_try_in_rung: standing.try_in_rung,
						...(effectiveStep.last_partial_stands ? { last_partial_stands: true } : {}),
						...(effectiveStep.capped_by ? { capped_by: effectiveStep.capped_by } : {}),
						...(effectiveStep.ended_unreachable ? { ended_unreachable: true } : {}),
						...(effectiveStep.unreachable_models?.length ? { unreachable_models: effectiveStep.unreachable_models } : {}),
						reason: effectiveStep.reason,
						finalized_at: new Date().toISOString(),
					},
				}));
				finalized++;
				continue;
			}

			if (effectiveStep.action !== "fresh_same_rung" && effectiveStep.action !== "next_rung") continue;

			// Finding 6: if root crashed before ever being admitted, wait for (or block / stop on) its own dependencies!
			// A fallback root is already authorized by its committed escalation record (for failure/unreachable triggers,
			// its input is the failed builder itself), so never block it on unadmitted dependencies.
			if (!isFallbackRoot && last.outcome !== "rejected" && !collected.root_ever_admitted) {
				const depCheck = checkUnadmittedDependencies(manifest, entry);
				if (depCheck.outcome === "wait") continue;
				if (depCheck.outcome === "needs_attention") {
					const dispFile = dispositionPath(manifest.session_dir, collected.root_key);
					if (!existsSync(dispFile)) {
						publishExclusive(
							dispFile,
							JSON.stringify(
								dispositionRecord(
									{ ...entry, task_id: manifest.task_id, attempt_id: hasReviewPlan ? collected.root_key : entry.attempt_id },
									"needs_attention",
									depCheck.reason,
									depCheck.causes,
									new Date().toISOString(),
								),
								null,
								2,
							) + "\n",
						);
					}
					continue;
				}
				if (depCheck.outcome === "blocked") {
					const dispFile = dispositionPath(manifest.session_dir, collected.root_key);
					if (!existsSync(dispFile)) {
						publishExclusive(
							dispFile,
							JSON.stringify(
								dispositionRecord(
									{ ...entry, task_id: manifest.task_id, attempt_id: hasReviewPlan ? collected.root_key : entry.attempt_id },
									"blocked",
									depCheck.reason,
									depCheck.causes,
									new Date().toISOString(),
								),
								null,
								2,
							) + "\n",
						);
					}
					finalizeLadderNode({
						manifest,
						entry,
						releaseSuccessors: succRelease,
						record: {
							version: 1,
							run_id: manifest.task_id,
							node_id: entry.node_id,
							root_instance_id: entry.instance_id,
							final_outcome: "blocked",
							last_attempt: last.attempt,
							last_instance_id: last.instance_id,
							last_attempt_id: last.attempt_id,
							last_key: lastKey,
							last_model: last.model,
							last_rung_index: last.rung_index,
							last_try_in_rung: last.try_in_rung,
							reason: depCheck.reason,
							finalized_at: new Date().toISOString(),
						},
					});
					finalized++;
					continue;
				}
			}

			let reviewRevision: number | undefined;
			if (isLoopBuilder && loop && manifest.review_plan && last.outcome === "rejected") {
				const revAttempt = last.review_attempt;
				if (revAttempt === undefined) continue;
				const nextRev = revAttempt + 1;
				if (!revisionReserved(manifest.session_dir, manifest.task_id, loop, nextRev)) {
					// If the reviewer died right after writing its rejection (before reserving the revision),
					// reserve it now under the already-held review-budget lock.
					const remainingTries = remainingLadderTries(ladder, collected.attempts);
					const cap = revisionCapacity(manifest.session_dir, manifest.task_id, manifest.review_plan, loop, revAttempt, Boolean(manifest.factory_managed), { builderTriesRemaining: remainingTries });
					if (cap.blocked_by) {
						const reason = `Model ladder cut short by ${cap.blocked_by === "run_budget" ? "max_total_attempts" : "loop_limit"} after review rejection`;
						try {
							finalizeReview(manifest.session_dir, manifest.task_id, loop, revAttempt, reason, "dispatcher", { exhaustedState: loop.on_exhausted });
						} catch { /* best effort */ }
						finalizeLadderNode({
							manifest,
							entry,
							releaseSuccessors: succRelease,
							record: {
								version: 1,
								run_id: manifest.task_id,
								node_id: entry.node_id,
								root_instance_id: entry.instance_id,
								final_outcome: loop.on_exhausted === "failed" ? "failure" : "exhausted",
								last_attempt: last.attempt,
								last_instance_id: last.instance_id,
								last_attempt_id: last.attempt_id,
								last_key: lastKey,
								last_model: last.model,
								last_rung_index: last.rung_index,
								last_try_in_rung: last.try_in_rung,
								...(cap.blocked_by === "run_budget" ? { capped_by: runAttemptBudgetInfo(manifest).cap_label ?? "max_total_attempts" } : {}),
								reason,
								finalized_at: new Date().toISOString(),
							},
						});
						finalized++;
						continue;
					}
					publishExclusive(
						join(manifest.session_dir, `${loop.reviewer}.${nextRev}.revision.json`),
						JSON.stringify({ version: 1, run_id: manifest.task_id, reviewer: loop.reviewer, attempt: nextRev }) + "\n",
						Boolean(manifest.factory_managed),
					);
				}
				reviewRevision = nextRev;
			}

			// Ensure the latest succession is in phase "failed" before chaining.
			if (collected.latest_succession && collected.latest_succession.phase !== "failed") {
				if (collected.latest_succession.phase === "admitted") {
					try {
						updateNodeSuccession(
							manifest.session_dir,
							manifest.task_id,
							entry.instance_id,
							collected.latest_succession.sequence,
							() => ({ phase: "failed", error: effectiveStep.reason }),
						);
					} catch {
						continue;
					}
				} else {
					continue;
				}
			}

			try {
				checkSuccessionAuthority(deps?.assertAuthority);
				const specs = readBoundLadderSpecs(manifest.session_dir, manifest.task_id, manifest.token, entry.instance_id);
				const sequence = (collected.latest_succession?.sequence ?? 0) + 1;
				// Non-builders retry the same iteration. A fresh instance makes the attempt ID unique
				// without reserving another builder/reviewer pass or changing the review pairing.
				const successorInstanceId = successorInstanceForAttempt(entry.instance_id, isOtherLoopMember ? sequence + 1 : effectiveStep.next_attempt);
				const successorAttemptId = `${successorInstanceId}.${isOtherLoopMember ? last.attempt : effectiveStep.next_attempt}`;
				const boundSpec = buildSuccessionSpecFromLadder({
					specs,
					sequence,
					predecessorInstanceId: last.instance_id,
					predecessorAttemptId: last.attempt_id,
					successorInstanceId,
					successorAttemptId,
					model: effectiveStep.model,
					thinking: effectiveStep.thinking,
				});
				writeBoundSuccessionSpec(manifest.session_dir, boundSpec);
				commitNodeSuccessionWithHold({
					manifest,
					commit: {
						dir: manifest.session_dir,
						run_id: manifest.task_id,
						node_id: entry.node_id,
						root_instance_id: entry.instance_id,
						sequence,
						predecessor_instance_id: last.instance_id,
						predecessor_attempt_id: last.attempt_id,
						predecessor_persona: entry.persona_name,
						successor_instance_id: successorInstanceId,
						successor_attempt_id: successorAttemptId,
						successor_persona: entry.persona_name,
						successor_model: effectiveStep.model,
						...(reviewRevision !== undefined ? { review_revision: reviewRevision } : {}),
						trigger_reason: effectiveStep.reason,
					},
					skipRetainHoldCheck: isFallbackRoot,
				});
				clearLadderCommitError(manifest.session_dir, entry.instance_id);
				committed++;
			} catch (error) {
				if (error instanceof SuccessionAuthorityError) throw error;
				// If the succession record itself was already written before a later step threw (e.g. offer/hold),
				// do not leave a bogus commit error blocking it.
				if (!readLadderCommitError(manifest.session_dir, manifest.task_id, entry.instance_id)) {
					try {
						const recheck = collectLadderAttempts({
							sessionDir: manifest.session_dir,
							runId: manifest.task_id,
							nodeId: entry.node_id,
							personaName: entry.persona_name,
							rootInstanceId: entry.instance_id,
							ladder,
							hasReviewPlan,
							reviewPlan: manifest.review_plan,
							version: manifest.version,
							runLockHeld: true,
						});
						if (recheck.latest_succession && attemptNumber(recheck.latest_succession.predecessor_attempt_id) >= last.attempt) {
							clearLadderCommitError(manifest.session_dir, entry.instance_id);
							continue;
						}
					} catch { /* record the error below */ }
				}
				manifest.cleanup_notes = manifest.cleanup_notes ?? [];
				const note = `Model ladder for ${entry.node_id} could not commit next agent: ${errorMessage(error)}`;
				if (!manifest.cleanup_notes.includes(note)) manifest.cleanup_notes.push(note);
				try {
					writeLadderCommitError(manifest.session_dir, {
						version: 1,
						run_id: manifest.task_id,
						node_id: entry.node_id,
						root_instance_id: entry.instance_id,
						after_attempt: last.attempt,
						error: note,
						permanent: isPermanentLadderCommitError(error),
						recorded_at: new Date().toISOString(),
					});
				} catch { /* best effort */ }
			}
		}
	});
	for (const item of pendingWakeUps) {
		await wakePublishedLadderOffer(manifest, item, deps);
	}
	return { committed, finalized };
}
