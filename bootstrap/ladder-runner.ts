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
import { releaseCheckoutObservationGroup } from "./checkout-observation.ts";
import { handoffOfferPath, offerHandoff } from "./handoff.ts";
import {
	buildSuccessionSpecFromLadder, collectLadderAttempts, ladderCanStillMove, ladderFinalPath,
	readBoundLadderSpecs, readLadderFinal, readNodeCancelCause, readRootWorkerConfigSafe,
	runAttemptBudgetInfo, writeLadderFinal, type LadderFinalRecord,
} from "./ladder-state.ts";
import { decideLadderStep } from "./model-ladder.ts";
import { admission, evaluateJoinAdmission, evaluateSinglePredecessorStatus, executionOf, processState, sourceNode, sourceRecord } from "./node-admission.ts";
import { ownershipPath, ownershipRecord, parseOwnershipRecord, publishFailFast } from "./ownership.ts";
import { reviewLoopFor } from "./review-plan.ts";
import {
	atomicJson, dispositionPath, dispositionRecord, errorMessage, failurePolicyOf,
	inboundEdgesOf, outboundEdgesOf, parseCompletion, publishExclusive, readJson, resultPath, withRunLock,
	type AgentLaunch, type BootstrapManifest,
} from "./session-store.ts";
import { commitNodeSuccessionWithHold } from "./succession.ts";
import {
	successionCooperationGroupForRoot, successorInstanceForAttempt,
	updateNodeSuccession, writeBoundSuccessionSpec,
} from "./succession-store.ts";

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
	} catch {
		// Leave unreadable ownership untouched so it fails closed in status.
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
}): void {
	const { manifest, entry, record, releaseSuccessors = [], writerUncertain = false } = params;
	writeLadderFinal(manifest.session_dir, record);
	if (!writerUncertain) {
		releaseOwnershipRecord(manifest, entry, entry.instance_id, manifest.review_plan ? `${entry.instance_id}.1` : undefined);
		for (const succ of releaseSuccessors) {
			releaseOwnershipRecord(manifest, entry, succ.instance_id, succ.attempt_id);
		}
		try {
			releaseCheckoutObservationGroup({
				projectCwd: manifest.project_cwd,
				sessionDir: manifest.session_dir,
				runId: manifest.task_id,
				cooperationGroup: successionCooperationGroupForRoot(manifest.task_id, entry.instance_id),
			});
		} catch { /* best effort release */ }
	}
	if ((record.final_outcome === "failure" || record.final_outcome === "exhausted") && failurePolicyOf(manifest) === "fail_fast") {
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
	if (record.final_outcome === "partial" || record.final_outcome === "success") {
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
				const destinations = rootCfg.outbound_edges?.length
					? rootCfg.outbound_edges
					: rootCfg.successor
						? [rootCfg.successor]
						: outboundEdgesOf(manifest.pane_manifest, entry.instance_id);
				const sourceScope = rootCfg.topology === "graph" || rootCfg.review_plan ? entry.instance_id : undefined;
				for (const dest of destinations) {
					const offerFile = handoffOfferPath(manifest.session_dir, dest, sourceScope);
					if (existsSync(offerFile)) continue;
					offerHandoff(rootCfg, comp, resFile, record.finalized_at, "dispatcher", dest, sourceScope, 1);
				}
			}
		} catch { /* best effort; recovery can still redeliver */ }
	}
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
	const single = evaluateSinglePredecessorStatus({ ...rootCfg, predecessor: src }, awaitedLoop);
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
				const recheck = evaluateSinglePredecessorStatus({ ...rootCfg, predecessor: src }, awaitedLoop);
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

/**
 * Advance every eligible ladder node in a manifest under the shared `review-budget` lock:
 * commits the next succession via `commitNodeSuccessionWithHold` when tries remain,
 * or runs `finalizeLadderNode` (releasing holds and triggering `fail_fast` if configured)
 * when the ladder ends.
 */
export async function advanceModelLadders(manifest: BootstrapManifest): Promise<{ committed: number; finalized: number }> {
	let committed = 0;
	let finalized = 0;
	if (manifest.session_dir_removed || manifest.status !== "applied") return { committed, finalized };
	if (!existsSync(join(manifest.session_dir, "release.json"))) return { committed, finalized };
	if (!manifest.pane_manifest.some(entry => entry.model_ladder?.length)) return { committed, finalized };

	const hasReviewPlan = Boolean(manifest.review_plan);
	const runCancelled = existsSync(runCancelPath(manifest.session_dir));

	await withRunLock(join(manifest.session_dir, "review-budget"), async () => {
		for (const entry of manifest.pane_manifest) {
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
					version: manifest.version,
					runLockHeld: true,
				});
			} catch {
				continue;
			}
			if (collected.pending || collected.waiting_for_human || collected.attempts.length === 0) continue;

			// Finding 10: NEVER release holds or finalize when any attempt is stopped_for_attention (even on cancel!).
			if (collected.has_stopped_for_attention) continue;

			const last = collected.attempts[collected.attempts.length - 1]!;
			const lastKey = hasReviewPlan ? last.attempt_id : last.instance_id;
			const succRelease = collected.latest_succession
				? [{ instance_id: collected.latest_succession.successor_instance_id, attempt_id: collected.latest_succession.successor_attempt_id }]
				: [];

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
				finalized++;
				continue;
			}

			const { remaining, cap_label } = runAttemptBudgetInfo(manifest);
			const step = decideLadderStep({
				ladder,
				attempts: collected.attempts,
				remaining_run_budget: remaining,
				cap_label,
			});

			if (step.action === "needs_attention") continue;

			if (step.action === "finished") {
				if (collected.latest_succession && collected.latest_succession.phase === "admitted") {
					try {
						updateNodeSuccession(
							manifest.session_dir,
							manifest.task_id,
							entry.instance_id,
							collected.latest_succession.sequence,
							() => ({
								phase: step.final_outcome === "success" || step.final_outcome === "partial" ? "completed" : "failed",
								...(step.final_outcome === "failure" || step.final_outcome === "exhausted" ? { error: step.reason } : {}),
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
						final_outcome: step.final_outcome,
						last_attempt: last.attempt,
						last_instance_id: last.instance_id,
						last_attempt_id: last.attempt_id,
						last_key: lastKey,
						last_model: last.model,
						last_rung_index: last.rung_index,
						last_try_in_rung: last.try_in_rung,
						...(step.last_partial_stands ? { last_partial_stands: true } : {}),
						...(step.capped_by ? { capped_by: step.capped_by } : {}),
						...(step.ended_unreachable ? { ended_unreachable: true } : {}),
						...(step.unreachable_models?.length ? { unreachable_models: step.unreachable_models } : {}),
						reason: step.reason,
						finalized_at: new Date().toISOString(),
					},
				});
				finalized++;
				continue;
			}

			if (step.action !== "fresh_same_rung" && step.action !== "next_rung") continue;

			// Finding 6: if root crashed before ever being admitted, wait for (or block / stop on) its own dependencies!
			if (!collected.root_ever_admitted) {
				const depCheck = checkUnadmittedDependencies(manifest, entry);
				if (depCheck.outcome === "wait") continue;
				if (depCheck.outcome === "needs_attention") {
					const dispFile = dispositionPath(manifest.session_dir, collected.root_key);
					if (!existsSync(dispFile)) {
						publishExclusive(
							dispFile,
							JSON.stringify(
								dispositionRecord(
									{ ...entry, task_id: manifest.task_id, attempt_id: hasReviewPlan ? `${entry.instance_id}.1` : entry.attempt_id },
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
									{ ...entry, task_id: manifest.task_id, attempt_id: hasReviewPlan ? `${entry.instance_id}.1` : entry.attempt_id },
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

			// Ensure the latest succession is in phase "failed" before chaining.
			if (collected.latest_succession && collected.latest_succession.phase !== "failed") {
				if (collected.latest_succession.phase === "admitted") {
					try {
						updateNodeSuccession(
							manifest.session_dir,
							manifest.task_id,
							entry.instance_id,
							collected.latest_succession.sequence,
							() => ({ phase: "failed", error: step.reason }),
						);
					} catch {
						continue;
					}
				} else {
					continue;
				}
			}

			try {
				const specs = readBoundLadderSpecs(manifest.session_dir, manifest.task_id, manifest.token, entry.instance_id);
				const sequence = (collected.latest_succession?.sequence ?? 0) + 1;
				const successorInstanceId = successorInstanceForAttempt(entry.instance_id, step.next_attempt);
				const successorAttemptId = `${successorInstanceId}.${step.next_attempt}`;
				const boundSpec = buildSuccessionSpecFromLadder({
					specs,
					sequence,
					predecessorInstanceId: last.instance_id,
					predecessorAttemptId: last.attempt_id,
					successorInstanceId,
					successorAttemptId,
					model: step.model,
					thinking: step.thinking,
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
						successor_model: step.model,
						trigger_reason: step.reason,
					},
				});
				committed++;
			} catch (error) {
				manifest.cleanup_notes = manifest.cleanup_notes ?? [];
				const note = `Model ladder for ${entry.node_id} could not commit next agent: ${errorMessage(error)}`;
				if (!manifest.cleanup_notes.includes(note)) manifest.cleanup_notes.push(note);
			}
		}
	});
	return { committed, finalized };
}
