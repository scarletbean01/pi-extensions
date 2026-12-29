/**
 * Strictly read-only, no-symlink ladder exhaustion evidence reader.
 * Shared by `bootstrap/observation.ts` and `factory/viewer/requests.ts` so both derive
 * identical exhaustion requests, rung summaries, and fail-closed errors from disk.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { cancelPath, parseCancelRecord } from "./cancellation.ts";
import type { DirectionRequestView } from "./factory-requests.ts";
import { readLadderFinal, resolveLadderAttemptRecord, type LadderFinalRecord } from "./ladder-speaker.ts";
import { readModelFailureCause } from "./model-failure.ts";
import {
	buildLadderExhaustionCopy,
	isLadderExhaustionFinal,
	slotForNextAttempt,
	type LadderAttemptRecord,
} from "./model-ladder.ts";
import type { ResolvedModelRung } from "./model-utils.ts";
import {
	attemptKey,
	attemptNumber,
	readEscalation,
	readFinalization,
	reviewVerdict,
	type ReviewLoop,
} from "./review-loop.ts";
import { readReviewPairing } from "./review-pairing.ts";
import {
	dispositionPath,
	expectationFor,
	isRecord,
	parseCompletion,
	parseDisposition,
	pathEntryExists,
	readRegularJsonNoSymlink,
	resultPath,
	type AgentLaunch,
	type BootstrapManifest,
} from "./session-store.ts";
import { readNodeSuccessions, type SuccessionRecord } from "./succession-store.ts";

export const EXHAUSTION_CHOICES = [
	{ choice_id: "retry", label: "Retry with a new brief" },
	{ choice_id: "takeover", label: "Take over the work manually" },
	{ choice_id: "discard", label: "Discard the escalation" },
] as const;

export function hasBoundModelLadder(agent: { model_ladder?: unknown }): boolean {
	return Array.isArray(agent.model_ladder) && agent.model_ladder.length > 0;
}

export function definitionHasAnyLadder(definition: {
	agents: ReadonlyArray<{
		model_ladder?: unknown;
		decision?: { fallback?: unknown };
	}>;
}): boolean {
	return definition.agents.some(agent => {
		if (hasBoundModelLadder(agent)) return true;
		const fb = agent.decision?.fallback;
		return isRecord(fb) && Array.isArray(fb.model_ladder) && fb.model_ladder.length > 0;
	});
}

export function hasLadderCandidateInDir(files: ReadonlySet<string>): boolean {
	for (const name of files) {
		if (name.endsWith(".ladder-final.json") || name.endsWith(".succession.json")) return true;
	}
	return false;
}

export function exhaustionRequestId(taskId: string, key: string): string {
	return `exhaust_${createHash("sha256").update(JSON.stringify([taskId, key])).digest("hex")}`;
}

interface LadderSegment {
	instance_id: string;
	persona_name: string;
	start_attempt: number;
	end_attempt: number;
}

function readOptionalErrorRecord(
	sessionDir: string,
	key: string,
): { error?: string; model_failure_cause?: ReturnType<typeof readModelFailureCause> } | undefined {
	const file = join(sessionDir, `${key}.error.json`);
	if (!pathEntryExists(file)) return undefined;
	const raw = readRegularJsonNoSymlink<unknown>(file, `ladder attempt error (${key})`);
	if (!isRecord(raw)) throw new Error(`Invalid ladder error record for ${key}`);
	const error = typeof raw.error === "string" ? raw.error : undefined;
	const model_failure_cause = raw.model_failure_cause !== undefined
		? readModelFailureCause(raw.model_failure_cause)
		: undefined;
	return { error, model_failure_cause };
}

function readCancelIsTimeout(
	sessionDir: string,
	expected: { run_id: string; node_id: string; persona_name: string; instance_id: string },
): boolean {
	const file = cancelPath(sessionDir, expected.instance_id);
	if (!pathEntryExists(file)) return false;
	const record = parseCancelRecord(
		readRegularJsonNoSymlink<unknown>(file, `ladder cancel record (${expected.instance_id})`),
		expected,
	);
	return record.cause === "task_timeout";
}

function buildReviewPairingIndex(
	sessionDir: string,
	runId: string,
	loop: ReviewLoop,
	builderRoot: string,
	maxReviewScan: number,
): Map<number, number> {
	const byBuilderAttempt = new Map<number, number>();
	for (let review = 1; review <= maxReviewScan; review++) {
		const paired = readReviewPairing(sessionDir, runId, loop, review);
		if (paired && paired.instance === builderRoot) {
			byBuilderAttempt.set(paired.attempt, review);
		}
	}
	return byBuilderAttempt;
}

/**
 * Strictly read all attempt records for a finalized ladder node (or fallback ladder)
 * using only no-symlink regular file reads. Throws on corrupt/unreadable evidence.
 */
export function readSafeLadderAttempts(params: {
	manifest: BootstrapManifest;
	rootEntry: AgentLaunch;
	ladder: readonly ResolvedModelRung[];
	final?: LadderFinalRecord;
	chain: readonly SuccessionRecord[];
	loop?: ReviewLoop;
	startAttempt?: number;
	activeAttemptNum?: number;
}): LadderAttemptRecord[] {
	const { manifest, rootEntry, ladder, final, chain, loop, startAttempt = 1, activeAttemptNum } = params;
	const dir = manifest.session_dir;
	const runId = manifest.task_id;
	const hasReviewPlan = Boolean(manifest.review_plan);
	const isLoopBuilder = Boolean(loop && (loop.target === rootEntry.instance_id || loop.fallback?.instance_id === rootEntry.instance_id));

	const segments: LadderSegment[] = [];
	if (!hasReviewPlan) {
		segments.push({
			instance_id: rootEntry.instance_id,
			persona_name: rootEntry.persona_name,
			start_attempt: 1,
			end_attempt: 1,
		});
		for (let i = 0; i < chain.length; i++) {
			const rec = chain[i]!;
			const att = i + 2;
			segments.push({
				instance_id: rec.successor_instance_id,
				persona_name: rec.successor_persona,
				start_attempt: att,
				end_attempt: att,
			});
		}
	} else {
		// Mirror `collectLadderAttempts`: each segment ends at the next succession's `predecessor_attempt_id`,
		// because non-builder replacements (reviewers, middle nodes) retry the same iteration number.
		const rootEnd = chain.length > 0 ? attemptNumber(chain[0]!.predecessor_attempt_id) : undefined;
		const lastSegmentStart = chain.length > 0 ? attemptNumber(chain[chain.length - 1]!.successor_attempt_id) : startAttempt;
		const upper = Math.max(final?.last_attempt ?? activeAttemptNum ?? startAttempt, lastSegmentStart);
		segments.push({
			instance_id: rootEntry.instance_id,
			persona_name: rootEntry.persona_name,
			start_attempt: startAttempt,
			end_attempt: rootEnd ?? upper,
		});
		for (let i = 0; i < chain.length; i++) {
			const rec = chain[i]!;
			const segStart = attemptNumber(rec.successor_attempt_id);
			const segEnd = i + 1 < chain.length ? attemptNumber(chain[i + 1]!.predecessor_attempt_id) : Math.max(upper, segStart);
			segments.push({
				instance_id: rec.successor_instance_id,
				persona_name: rec.successor_persona,
				start_attempt: segStart,
				end_attempt: segEnd,
			});
		}
	}

	const reviewerEntry = loop ? manifest.pane_manifest.find(item => item.node_id !== undefined && item.instance_id === loop.reviewer) : undefined;
	const maxReviewScan = loop
		? Math.max(
			(loop.max_revisions ?? 0) + 1 + (loop.fallback?.model_ladder?.length ? loop.fallback.model_ladder.reduce((s, r) => s + r.tries, 0) : loop.fallback ? 1 : 0),
			final?.last_attempt ?? activeAttemptNum ?? 1,
			1,
		)
		: 0;
	const reviewByBuilderAttempt = isLoopBuilder && loop
		? buildReviewPairingIndex(dir, runId, loop, rootEntry.instance_id, maxReviewScan)
		: undefined;

	const attempts: LadderAttemptRecord[] = [];
	for (let segIdx = 0; segIdx < segments.length; segIdx++) {
		const seg = segments[segIdx]!;
		const isLastSeg = segIdx === segments.length - 1;
		for (let att = seg.start_attempt; att <= seg.end_attempt; att++) {
			const slot = slotForNextAttempt(ladder, attempts);
			if (!slot) break;
			const key = hasReviewPlan ? `${seg.instance_id}.${att}` : seg.instance_id;
			const attemptId = `${seg.instance_id}.${att}`;
			const resFile = resultPath(dir, key);
			const dispFile = dispositionPath(dir, key);
			const hasRes = pathEntryExists(resFile);
			const hasDisp = pathEntryExists(dispFile);
			const errRec = readOptionalErrorRecord(dir, key)
				?? (key !== seg.instance_id && att === seg.start_attempt ? readOptionalErrorRecord(dir, seg.instance_id) : undefined);
			if (!hasRes && !hasDisp && !errRec) {
				// A succession record proves the predecessor attempt was used (e.g. crashed or closed without leaving a record).
				// Likewise, a finalized attempt at `final.last_attempt_id` counts even if it exited without writing a record.
				const provenUsed = (!isLastSeg && att === seg.end_attempt)
					|| Boolean(final && isLastSeg && seg.instance_id === final.last_instance_id && att === final.last_attempt && final.final_outcome !== "cancelled");
				if (!provenUsed) continue;
				attempts.push({
					attempt: att,
					instance_id: seg.instance_id,
					attempt_id: attemptId,
					model: slot.rung.model,
					...(slot.rung.thinking !== undefined ? { thinking: slot.rung.thinking } : {}),
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					outcome: "unsuccessful",
					reason: "Exited without recording a result",
				});
				continue;
			}

			const actorEntry: AgentLaunch = {
				...rootEntry,
				instance_id: seg.instance_id,
				persona_name: seg.persona_name,
				attempt_id: attemptId,
			};
			const expected = { ...expectationFor(manifest, actorEntry), attempt_id: attemptId };
			const comp = hasRes
				? parseCompletion(readRegularJsonNoSymlink(resFile, `ladder result (${key})`), expected)
				: undefined;
			const disp = hasDisp
				? parseDisposition(readRegularJsonNoSymlink(dispFile, `ladder disposition (${key})`), expected)
				: undefined;

			let outcome: LadderAttemptRecord["outcome"] = "unsuccessful";
			let status: LadderAttemptRecord["status"];
			let reason: string | undefined;
			let model_failure_cause = errRec?.model_failure_cause;
			let review_attempt: number | undefined;

			if (errRec?.model_failure_cause) {
				outcome = "unreachable";
				reason = errRec.error;
			} else if (comp) {
				status = comp.result.status;
				reason = comp.result.summary;
				if (comp.handoff_suppression === "write_scope") {
					outcome = "stopped_for_attention";
				} else if (isLoopBuilder && loop && reviewByBuilderAttempt) {
					const pairedRev = reviewByBuilderAttempt.get(att);
					if (pairedRev !== undefined && reviewerEntry) {
						const revKey = `${loop.reviewer}.${pairedRev}`;
						const revResFile = resultPath(dir, revKey);
						if (pathEntryExists(revResFile)) {
							const revExpected = { ...expectationFor(manifest, reviewerEntry), attempt_id: revKey };
							const revComp = parseCompletion(
								readRegularJsonNoSymlink(revResFile, `paired review result (${revKey})`),
								revExpected,
							);
							const verdict = reviewVerdict(loop, revComp.result);
							if (verdict === "reject") {
								outcome = "rejected";
								reason = revComp.result.summary;
								review_attempt = pairedRev;
							} else if (verdict === "approve") {
								outcome = "successful";
								reason = revComp.result.summary;
								review_attempt = pairedRev;
							} else {
								outcome = comp.result.status === "success" ? "successful" : "unsuccessful";
							}
						} else {
							outcome = comp.result.status === "success" ? "successful" : "unsuccessful";
						}
					} else {
						outcome = comp.result.status === "success" ? "successful" : "unsuccessful";
					}
				} else {
					outcome = comp.result.status === "success" ? "successful" : "unsuccessful";
				}
			} else if (disp) {
				reason = disp.reason;
				if (disp.state === "cancelled") {
					outcome = readCancelIsTimeout(dir, {
						run_id: runId,
						node_id: rootEntry.node_id,
						persona_name: seg.persona_name,
						instance_id: seg.instance_id,
					}) ? "unsuccessful" : "not_counted";
				} else if (disp.state === "blocked") {
					outcome = "stopped_for_attention";
				} else {
					outcome = "unsuccessful";
				}
			} else if (errRec) {
				outcome = "unsuccessful";
				reason = errRec.error;
			}

			attempts.push({
				attempt: att,
				instance_id: seg.instance_id,
				attempt_id: attemptId,
				model: slot.rung.model,
				...(slot.rung.thinking !== undefined ? { thinking: slot.rung.thinking } : {}),
				rung_index: slot.rung_index,
				try_in_rung: slot.try_in_rung,
				outcome,
				...(status ? { status } : {}),
				...(reason ? { reason } : {}),
				...(model_failure_cause ? { model_failure_cause } : {}),
				...(review_attempt !== undefined ? { review_attempt } : {}),
			});
		}
	}
	// Guard against rung-slot drift between reconstructed attempts and the durable final record.
	if (final && final.final_outcome !== "cancelled" && attempts.length > 0) {
		const matchedFinal = attempts.find(att => att.attempt_id === final.last_attempt_id);
		if (matchedFinal && matchedFinal.rung_index !== final.last_rung_index) {
			throw new Error(`Ladder attempt history for ${rootEntry.instance_id} disagrees with final record (computed rung ${matchedFinal.rung_index + 1}, recorded rung ${final.last_rung_index + 1})`);
		}
	}
	return attempts;
}

/**
 * Return true when a review loop has finalized without an approving verdict
 * (used so an uncapped standing `partial` in any loop iteration counts as used up).
 */
function loopFinalizedWithoutApproval(manifest: BootstrapManifest, loop: ReviewLoop): boolean {
	const dir = manifest.session_dir;
	const fin = readFinalization(dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version);
	if (!fin) return false;
	const revAttempt = attemptNumber(fin.attempt_id);
	const revActor = resolveLadderAttemptRecord(dir, manifest.task_id, loop.reviewer, revAttempt, true);
	const resFile = resultPath(dir, revActor.key);
	if (!pathEntryExists(resFile)) return true;
	const reviewerEntry = manifest.pane_manifest.find(item => item.instance_id === loop.reviewer);
	if (!reviewerEntry) return true;
	const expected = {
		...expectationFor(manifest, {
			...reviewerEntry,
			instance_id: revActor.instance_id,
			attempt_id: revActor.attempt_id,
		}),
		attempt_id: revActor.attempt_id,
	};
	const comp = parseCompletion(
		readRegularJsonNoSymlink(resFile, `finalized review result (${revActor.key})`),
		expected,
	);
	return reviewVerdict(loop, comp.result) !== "approve";
}

/**
 * Determine strictly read-only whether any node in the run ended `failed` or `blocked`
 * (used so an uncapped standing `partial` ladder counts as used up when it blocked a dependent or failed the run).
 */
function runHasFailedOrBlockedNode(manifest: BootstrapManifest, excludeRootInstanceId?: string): boolean {
	const dir = manifest.session_dir;
	const hasReviewPlan = Boolean(manifest.review_plan);
	if (manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (loopFinalizedWithoutApproval(manifest, loop)) return true;
		}
	}
	for (const entry of manifest.pane_manifest) {
		if (entry.instance_id === excludeRootInstanceId) continue;
		const speaker = entry.model_ladder?.length ? resolveLadderAttemptRecord(dir, manifest.task_id, entry.instance_id, 1, hasReviewPlan) : undefined;
		const checkKeys = new Set<string>([
			hasReviewPlan ? `${entry.instance_id}.1` : entry.instance_id,
			...(speaker ? [speaker.key] : []),
		]);
		if (entry.model_ladder?.length) {
			const finalFile = join(dir, `${entry.instance_id}.ladder-final.json`);
			if (pathEntryExists(finalFile)) {
				try {
					const lf = readLadderFinal(dir, manifest.task_id, entry.instance_id);
					if (lf && (lf.final_outcome === "failure" || lf.final_outcome === "blocked" || lf.final_outcome === "exhausted")) {
						return true;
					}
					if (lf) checkKeys.add(lf.last_key);
				} catch {
					return true;
				}
			}
		}
		for (const key of checkKeys) {
			const dispFile = dispositionPath(dir, key);
			if (pathEntryExists(dispFile)) {
				try {
					const raw = readRegularJsonNoSymlink<unknown>(dispFile, `run outcome disposition (${key})`);
					if (isRecord(raw) && (raw.state === "blocked" || raw.state === "failed" || raw.state === "needs_attention")) return true;
				} catch {
					return true;
				}
			}
			const resFile = resultPath(dir, key);
			if (pathEntryExists(resFile)) {
				try {
					const raw = readRegularJsonNoSymlink<unknown>(resFile, `run outcome result (${key})`);
					if (isRecord(raw) && isRecord(raw.result) && raw.result.status === "failure") return true;
				} catch {
					return true;
				}
			}
		}
	}
	return false;
}

export interface SafeLadderEvidence {
	final: LadderFinalRecord;
	chain: SuccessionRecord[];
	attempts: LadderAttemptRecord[];
	exhausted: boolean;
}

/**
 * Load and validate a ladder node's durable finalization and succession evidence.
 * Returns `undefined` when no `ladder-final.json` exists (while still throwing on corrupt succession chains).
 */
export function readSafeLadderEvidence(params: {
	manifest: BootstrapManifest;
	rootEntry: AgentLaunch;
	ladder: readonly ResolvedModelRung[];
	loop?: ReviewLoop;
	startAttempt?: number;
}): SafeLadderEvidence | undefined {
	const { manifest, rootEntry, ladder, loop, startAttempt } = params;
	const dir = manifest.session_dir;
	const runId = manifest.task_id;
	const chain = readNodeSuccessions(dir, runId, rootEntry.instance_id);
	const final = readLadderFinal(dir, runId, rootEntry.instance_id);
	if (!final) return undefined;
	const attempts = readSafeLadderAttempts({ manifest, rootEntry, ladder, final, chain, loop, startAttempt });
	const runFailedOrBlocked = final.final_outcome === "partial" && !final.capped_by && !final.ended_unreachable
		? (loop ? loopFinalizedWithoutApproval(manifest, loop) : false) || runHasFailedOrBlockedNode(manifest, rootEntry.instance_id)
		: false;
	const exhausted = isLadderExhaustionFinal(final, { runFailedOrBlocked });
	return { final, chain, attempts, exhausted };
}

/**
 * Build a `DirectionRequestView` for a used-up ladder node (standalone or inside a review loop).
 */
export function buildLadderExhaustionView(params: {
	ids: Pick<DirectionRequestView, "factory_id" | "input_id" | "attempt_id" | "task_id">;
	manifest: BootstrapManifest;
	nodeId: string;
	rootInstanceId: string;
	ladder: readonly ResolvedModelRung[];
	evidence: SafeLadderEvidence;
	onExhausted: "needs_attention" | "failed";
	requestKey?: string;
	nodeAttemptId?: string;
	reviewKey?: string;
	createdAt?: string;
	verdict?: DirectionRequestView["verdict"];
	riskLane?: DirectionRequestView["risk_lane"];
	fallbackNote?: string;
}): DirectionRequestView {
	const {
		ids,
		manifest,
		nodeId,
		rootInstanceId,
		ladder,
		evidence,
		onExhausted,
		requestKey,
		nodeAttemptId,
		reviewKey,
		createdAt,
		verdict,
		riskLane,
		fallbackNote,
	} = params;
	const { final, attempts } = evidence;
	const copy = buildLadderExhaustionCopy({
		runId: manifest.task_id,
		nodeId,
		rootInstanceId,
		ladder,
		attempts,
		final,
		reviewKey,
		onExhausted,
		...(fallbackNote ? { fallbackNote } : {}),
	});
	const keyForId = requestKey ?? final.root_instance_id;
	return {
		...ids,
		request_id: exhaustionRequestId(manifest.task_id, keyForId),
		node_id: nodeId,
		node_attempt_id: nodeAttemptId ?? final.last_attempt_id,
		question: copy.question,
		reason: copy.reason,
		evidence: copy.evidence,
		choices: EXHAUSTION_CHOICES.map(c => ({ ...c })),
		exhaustion: copy.exhaustion,
		state: "pending",
		response_recorded: false,
		created_at: createdAt ?? final.finalized_at,
		consumption: "not_applicable",
		can_respond: true,
		can_redeliver: false,
		reconciliation: "pending",
		verdict: verdict ?? { state: "not_applicable" },
		admissions: null,
		...(riskLane ? { risk_lane: riskLane } : {}),
	};
}

/**
 * Inspect a review loop's ladder builder (and fallback, if any) safely.
 * Returns the active exhausted ladder evidence if one exists, skipping a builder that handed off to a fallback.
 */
export function readLoopBuilderLadderEvidence(params: {
	manifest: BootstrapManifest;
	loop: ReviewLoop;
}): {
	nodeId: string;
	rootInstanceId: string;
	ladder: readonly ResolvedModelRung[];
	evidence: SafeLadderEvidence;
	isFallback: boolean;
} | undefined {
	const { manifest, loop } = params;
	const dir = manifest.session_dir;
	const runId = manifest.task_id;
	const esc = loop.fallback?.instance_id ? readEscalation(dir, runId, loop) : undefined;
	const builderEntry = manifest.pane_manifest.find(item => item.instance_id === loop.target);

	if (esc && loop.fallback?.instance_id) {
		if (loop.fallback.model_ladder?.length && builderEntry) {
			const fbEntry: AgentLaunch = {
				...builderEntry,
				node_id: builderEntry.node_id,
				instance_id: loop.fallback.instance_id,
				persona_name: loop.fallback.persona,
				model_ladder: loop.fallback.model_ladder,
			};
			const fbEv = readSafeLadderEvidence({
				manifest,
				rootEntry: fbEntry,
				ladder: loop.fallback.model_ladder,
				loop,
				startAttempt: esc.fallback_attempt,
			});
			if (fbEv) {
				return {
					nodeId: builderEntry.node_id,
					rootInstanceId: loop.fallback.instance_id,
					ladder: loop.fallback.model_ladder,
					evidence: fbEv,
					isFallback: true,
				};
			}
			// Fallback ladder has no final yet: do not report builder's pre-handoff final as exhausted.
			return undefined;
		}
		// Fallback has no ladder: do not report the builder's ladder as used up while the fallback may still run
		// or is uncertain without a finalized loop.
		if (esc.phase !== "failed" && !(esc.phase === "uncertain" && readFinalization(dir, runId, loop, loop.reviewer))) {
			return undefined;
		}
	}

	if (!builderEntry?.model_ladder?.length) return undefined;
	const ev = readSafeLadderEvidence({
		manifest,
		rootEntry: builderEntry,
		ladder: builderEntry.model_ladder,
		loop,
		startAttempt: 1,
	});
	if (!ev) return undefined;
	return {
		nodeId: builderEntry.node_id,
		rootInstanceId: builderEntry.instance_id,
		ladder: builderEntry.model_ladder,
		evidence: ev,
		isFallback: false,
	};
}

/**
 * Describe why a single-model persona fallback failed to start or reported failure after a ladder builder.
 * Strictly read-only (no symlinks). Returns `undefined` when no fallback failure note applies.
 */
export function readFallbackFailureNote(params: {
	manifest: BootstrapManifest;
	loop: ReviewLoop;
	fallbackStartupFailed?: boolean;
	finalizationExhaustedReason?: string;
}): string | undefined {
	const { manifest, loop, fallbackStartupFailed, finalizationExhaustedReason } = params;
	if (!loop.fallback?.instance_id || loop.fallback.model_ladder?.length) return undefined;
	const dir = manifest.session_dir;
	const esc = readEscalation(dir, manifest.task_id, loop);
	if (!esc) return undefined;
	if (fallbackStartupFailed) {
		return `fallback ${esc.fallback_persona} failed to start (${finalizationExhaustedReason ?? esc.error ?? "startup failed"})`;
	}
	if (esc.phase === "failed") {
		return `fallback ${esc.fallback_persona} failed (${esc.error ?? finalizationExhaustedReason ?? "failed"})`;
	}
	if (esc.phase === "completed" || esc.phase === "admitted" || esc.phase === "uncertain") {
		const fbKey = attemptKey(manifest.review_plan, esc.fallback_instance_id, esc.fallback_attempt);
		const builderEntry = manifest.pane_manifest.find(item => item.instance_id === loop.target);
		const fbEntry: AgentLaunch | undefined = builderEntry
			? {
				...builderEntry,
				instance_id: esc.fallback_instance_id,
				persona_name: esc.fallback_persona,
				attempt_id: fbKey,
			}
			: undefined;
		const resFile = resultPath(dir, fbKey);
		const dispFile = dispositionPath(dir, fbKey);
		if (fbEntry && pathEntryExists(resFile)) {
			try {
				const expected = { ...expectationFor(manifest, fbEntry), attempt_id: fbKey };
				const comp = parseCompletion(readRegularJsonNoSymlink(resFile, `fallback result (${fbKey})`), expected);
				if (comp.result.status === "failure") {
					return `fallback ${esc.fallback_persona} reported failure (${comp.result.summary})`;
				}
			} catch {
				return `fallback ${esc.fallback_persona} result unreadable`;
			}
		} else if (fbEntry && pathEntryExists(dispFile)) {
			try {
				const expected = { ...expectationFor(manifest, fbEntry), attempt_id: fbKey };
				const disp = parseDisposition(readRegularJsonNoSymlink(dispFile, `fallback disposition (${fbKey})`), expected);
				if (disp.state !== "cancelled") {
					return `fallback ${esc.fallback_persona} ended ${disp.state}${disp.reason ? ` (${disp.reason})` : ""}`;
				}
			} catch {
				return `fallback ${esc.fallback_persona} disposition unreadable`;
			}
		} else if (esc.phase === "uncertain") {
			return `fallback ${esc.fallback_persona} ended uncertain${esc.error ? ` (${esc.error})` : ""}`;
		}
	}
	return undefined;
}
