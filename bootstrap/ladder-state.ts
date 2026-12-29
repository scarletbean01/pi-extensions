/**
 * Durable state helpers for model-ladder execution:
 * - Pre-bound rung specs (`<root>.ladder-specs.json`), captured at launch with no live substitution.
 * - Final ladder settlement marker (`<root>.ladder-final.json`), used by ownership, checkout
 *   observation, dependent admission, status, and reports.
 * - One unified speaker resolver (`resolveLadderNodeSpeaker`) used by every reader of a
 *   predecessor's result, session, progress, and handoff offer.
 * - Attempt history reconstruction calling the pure `bootstrap/model-ladder.ts` rules.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cancelPath, humanWaitStartedAt, readCancelRecordSafe, runCancelPath, type ProgressSnapshot } from "./cancellation.ts";
import { sha256Text } from "./contracts.ts";
import { handoffClaimPath, handoffOfferPath } from "./handoff.ts";
import { readModelFailureCause, type ModelFailureCause } from "./model-failure.ts";
import {
	classifyAttemptOutcome, decideLadderStep, remainingLadderTries, slotForNextAttempt, totalLadderTries,
	type LadderAttemptRecord, type LadderNextStep,
} from "./model-ladder.ts";
import type { ResolvedModelRung } from "./model-utils.ts";
import { ownershipPath, ownershipRecord, parseOwnershipRecord } from "./ownership.ts";
import { attemptNumber, fallbackAttemptNumber, fallbackMaxReviewAttempt, readEscalation, readFinalization, reviewBudgetSummary, reviewLoopFor, reviewVerdict, type ReviewLoop, type ReviewPlan } from "./review-loop.ts";
import { explicitReviewForBuilder, reviewAttemptForBuilder, reviewedBuilderAttempt } from "./review-pairing.ts";
import { parseStructuredFindings } from "./structured-review.ts";
import {
	atomicJson, dependencyPolicyOf, dispositionPath, errorMessage, inboundEdgesOf, isRecord, parseCompletion, parseDisposition,
	parseWorkerConfig, parseWorkerReady, pathEntryExists, processAlive, publishExclusive, readCompletionUsage,
	readJson, readRegularJsonNoSymlink, readyPath, resultPath,
	type AgentLaunch, type BootstrapManifest, type CompletionExpectation, type WorkerConfig,
} from "./session-store.ts";
import {
	interruptedSuccessionReason, isLaunchOwnerAlive, readNodeSuccessions,
	successionRootInstances, successorInstanceForAttempt, type BoundSuccessionSpec, type SuccessionRecord,
} from "./succession-store.ts";
import {
	LADDER_FINAL_VERSION, ladderFinalPath, readLadderFinal, readRootWorkerConfigSafe,
	resolveLadderAttemptRecord, resolveLadderNodeSpeaker, type LadderFinalRecord, type LadderNodeSpeaker,
} from "./ladder-speaker.ts";

export {
	LADDER_FINAL_VERSION, ladderFinalPath, readLadderFinal, readRootWorkerConfigSafe,
	resolveLadderNodeSpeaker, type LadderFinalRecord, type LadderNodeSpeaker,
};

export const LADDER_SPECS_VERSION = 1;
export const LADDER_COMMIT_ERROR_VERSION = 1;

export interface LadderCommitErrorRecord {
	version: typeof LADDER_COMMIT_ERROR_VERSION;
	run_id: string;
	node_id: string;
	root_instance_id: string;
	after_attempt: number;
	error: string;
	/** True when the error cannot clear on retry (e.g., damaged/mismatched specs); false/omitted for transient I/O errors. */
	permanent?: boolean;
	recorded_at: string;
}

/** Dedicated error type for ladder commit failures that cannot clear on retry (missing, damaged, non-regular, symlinked, or mismatched specs/root config). */
export class PermanentLadderCommitError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "PermanentLadderCommitError";
	}
}

/**
 * Errors are transient by default so lock timeouts, ENOSPC, EDQUOT, EACCES, and other passing failures retry.
 * Only PermanentLadderCommitError (or SyntaxError / missing specs or root config ENOENT) is permanent.
 */
export function isPermanentLadderCommitError(error: unknown): boolean {
	if (error instanceof PermanentLadderCommitError || error instanceof SyntaxError) return true;
	const msg = errorMessage(error);
	if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT") {
		return /ladder-specs\.json|\.config\.json|bound ladder specs|root worker config/i.test(msg);
	}
	return false;
}

export const ladderCommitErrorPath = (sessionDir: string, rootInstanceId: string): string =>
	join(sessionDir, `${rootInstanceId}.ladder-commit-error.json`);

export function writeLadderCommitError(sessionDir: string, record: LadderCommitErrorRecord): void {
	atomicJson(ladderCommitErrorPath(sessionDir, record.root_instance_id), record);
}

export function clearLadderCommitError(sessionDir: string, rootInstanceId: string): void {
	try { rmSync(ladderCommitErrorPath(sessionDir, rootInstanceId), { force: true }); } catch { /* best effort */ }
}

export function readLadderCommitError(sessionDir: string, runId: string, rootInstanceId: string): LadderCommitErrorRecord | undefined {
	const path = ladderCommitErrorPath(sessionDir, rootInstanceId);
	if (!pathEntryExists(path)) return undefined;
	let parsed: LadderCommitErrorRecord;
	try {
		const raw = readRegularJsonNoSymlink<unknown>(path, "ladder commit error record");
		if (!isRecord(raw) || raw.version !== LADDER_COMMIT_ERROR_VERSION ||
			raw.run_id !== runId || raw.root_instance_id !== rootInstanceId ||
			typeof raw.node_id !== "string" || !raw.node_id ||
			typeof raw.after_attempt !== "number" || !Number.isSafeInteger(raw.after_attempt) || raw.after_attempt < 1 ||
			typeof raw.error !== "string" || !raw.error ||
			typeof raw.recorded_at !== "string" || !raw.recorded_at) {
			parsed = {
				version: LADDER_COMMIT_ERROR_VERSION,
				run_id: runId,
				node_id: rootInstanceId,
				root_instance_id: rootInstanceId,
				after_attempt: 1,
				error: `Unreadable ladder commit error record for ${rootInstanceId}`,
				permanent: true,
				recorded_at: new Date().toISOString(),
			};
		} else {
			parsed = raw as unknown as LadderCommitErrorRecord;
		}
	} catch (error) {
		parsed = {
			version: LADDER_COMMIT_ERROR_VERSION,
			run_id: runId,
			node_id: rootInstanceId,
			root_instance_id: rootInstanceId,
			after_attempt: 1,
			error: `Unreadable ladder commit error record for ${rootInstanceId}: ${errorMessage(error)}`,
			permanent: true,
			recorded_at: new Date().toISOString(),
		};
	}
	// Once a succession record exists for the attempt this error failed to commit, the error is stale.
	try {
		const chain = readNodeSuccessions(sessionDir, runId, rootInstanceId);
		if (chain.some(r => r.sequence >= parsed.after_attempt)) return undefined;
	} catch { /* corrupt chain surfaced separately */ }
	return parsed;
}

export interface BoundLadderSpecs {
	version: typeof LADDER_SPECS_VERSION;
	run_id: string;
	token: string;
	node_id: string;
	root_instance_id: string;
	persona_name: string;
	persona_file: string;
	persona_source?: string;
	persona_content_sha256: string;
	system_prompt: string;
	system_prompt_sha256: string;
	rungs: ResolvedModelRung[];
	tools: string[];
	extensions: string[];
	allowed_skills?: string[];
	inherit_extensions: boolean;
	inherit_mcp: boolean;
	inherit_skills: boolean;
	context_files: boolean;
	coms_extension: string;
}

export const ladderSpecsPath = (sessionDir: string, rootInstanceId: string): string =>
	join(sessionDir, `${rootInstanceId}.ladder-specs.json`);

export function readBoundLadderSpecs(sessionDir: string, runId: string, token: string, rootInstanceId: string): BoundLadderSpecs {
	const path = ladderSpecsPath(sessionDir, rootInstanceId);
	let raw: unknown;
	try {
		raw = readRegularJsonNoSymlink<unknown>(path, "bound ladder specs");
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
		const msg = errorMessage(error);
		if (error instanceof SyntaxError || code === "ENOENT" || code === "EISDIR" || code === "ELOOP" ||
			/Refusing (?:symlinked|non-regular file)|Storage path contains a symlink/i.test(msg)) {
			throw new PermanentLadderCommitError(msg, { cause: error });
		}
		throw error;
	}
	if (!isRecord(raw) || raw.version !== LADDER_SPECS_VERSION ||
		raw.run_id !== runId || raw.token !== token || raw.root_instance_id !== rootInstanceId ||
		typeof raw.node_id !== "string" || !raw.node_id ||
		typeof raw.persona_name !== "string" || !raw.persona_name ||
		typeof raw.persona_file !== "string" || !raw.persona_file ||
		typeof raw.persona_content_sha256 !== "string" || !raw.persona_content_sha256 ||
		typeof raw.system_prompt !== "string" ||
		typeof raw.system_prompt_sha256 !== "string" ||
		!Array.isArray(raw.rungs) || raw.rungs.length === 0 ||
		!Array.isArray(raw.tools) || !Array.isArray(raw.extensions) ||
		typeof raw.coms_extension !== "string" || !raw.coms_extension ||
		typeof raw.inherit_extensions !== "boolean" || typeof raw.inherit_mcp !== "boolean" ||
		typeof raw.inherit_skills !== "boolean" || typeof raw.context_files !== "boolean") {
		throw new PermanentLadderCommitError(`Bound ladder specs for ${rootInstanceId} are invalid or mismatched`);
	}
	if (sha256Text(raw.system_prompt) !== raw.system_prompt_sha256) {
		throw new PermanentLadderCommitError(`Bound ladder specs system prompt digest mismatch for ${rootInstanceId}`);
	}
	return raw as unknown as BoundLadderSpecs;
}

export function buildSuccessionSpecFromLadder(params: {
	specs: BoundLadderSpecs;
	sequence: number;
	predecessorInstanceId: string;
	predecessorAttemptId: string;
	successorInstanceId: string;
	successorAttemptId: string;
	model: string;
	thinking?: string;
}): BoundSuccessionSpec {
	const { specs } = params;
	return {
		version: 1,
		run_id: specs.run_id,
		token: specs.token,
		node_id: specs.node_id,
		root_instance_id: specs.root_instance_id,
		sequence: params.sequence,
		predecessor_instance_id: params.predecessorInstanceId,
		predecessor_attempt_id: params.predecessorAttemptId,
		successor_instance_id: params.successorInstanceId,
		successor_attempt_id: params.successorAttemptId,
		persona_name: specs.persona_name,
		persona_file: specs.persona_file,
		...(specs.persona_source !== undefined ? { persona_source: specs.persona_source } : {}),
		persona_content_sha256: specs.persona_content_sha256,
		system_prompt: specs.system_prompt,
		system_prompt_sha256: specs.system_prompt_sha256,
		model: params.model,
		...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
		tools: [...specs.tools],
		extensions: [...specs.extensions],
		...(specs.allowed_skills !== undefined ? { allowed_skills: [...specs.allowed_skills] } : {}),
		inherit_extensions: specs.inherit_extensions,
		inherit_mcp: specs.inherit_mcp,
		inherit_skills: specs.inherit_skills,
		context_files: specs.context_files,
		coms_extension: specs.coms_extension,
	};
}

export function writeLadderFinal(sessionDir: string, record: LadderFinalRecord, durable = false): boolean {
	return publishExclusive(ladderFinalPath(sessionDir, record.root_instance_id), JSON.stringify(record, null, 2) + "\n", durable);
}

/** Check whether `<instance>.cancel.json` represents an operator cancel (NOT a `task_timeout`). */
export function readNodeCancelCause(
	sessionDir: string,
	runId: string,
	nodeId: string,
	personaName: string,
	instanceId: string,
): { operatorCancel: boolean; isTimeout: boolean; reason?: string } {
	const res = readCancelRecordSafe(sessionDir, { run_id: runId, node_id: nodeId, persona_name: personaName, instance_id: instanceId });
	if (res.error) return { operatorCancel: true, isTimeout: false, reason: res.error };
	if (!res.record) return { operatorCancel: false, isTimeout: false };
	if (res.record.cause === "task_timeout") {
		return { operatorCancel: false, isTimeout: true, reason: res.record.reason };
	}
	return { operatorCancel: true, isTimeout: false, reason: res.record.reason };
}

/** Check whether a root config declares a model ladder (used by ownership / checkout observation). */
export function rootConfigHasLadder(sessionDir: string, rootInstanceId: string): ResolvedModelRung[] | undefined {
	const cfg = readRootWorkerConfigSafe(sessionDir, rootInstanceId);
	return cfg?.model_ladder?.length ? cfg.model_ladder : undefined;
}

/** Compatibility alias for `resolveLadderNodeSpeaker` callers. */
export function resolveLadderPredecessorSource(
	sessionDir: string,
	runId: string,
	rootInstanceId: string,
): { state: "not_ladder" } | { state: "waiting" } | { state: "done"; final: LadderFinalRecord } {
	const speaker = resolveLadderNodeSpeaker(sessionDir, runId, rootInstanceId);
	if (speaker.state === "done") return { state: "done", final: speaker.final };
	return { state: speaker.state };
}

/**
 * Shared rule for Findings A, F, round-3 Finding 3, and round-4 Findings 1 & 2:
 * Return true ONLY while this ladder node is waiting for the dispatcher to start or finalize an
 * attempt (never while an attempt is actively running or hung, never once a launching successor
 * has reported ready, and never when stopped_for_attention, root_blocked, cancelled, or finished).
 */
export function ladderCanStillMove(
	sessionDir: string,
	runId: string,
	rootInstanceId: string,
	version?: number,
): boolean {
	const rootCfg = readRootWorkerConfigSafe(sessionDir, rootInstanceId);
	if (!rootCfg?.model_ladder?.length) return false;
	try {
		if (readLadderFinal(sessionDir, runId, rootInstanceId)) return false;
		const commitErr = readLadderCommitError(sessionDir, runId, rootInstanceId);
		if (commitErr?.permanent === true) return false;
		const collected = collectLadderAttempts({
			sessionDir,
			runId,
			nodeId: rootCfg.node_id,
			personaName: rootCfg.persona_name,
			rootInstanceId,
			ladder: rootCfg.model_ladder,
			hasReviewPlan: Boolean(rootCfg.review_plan),
			reviewPlan: rootCfg.review_plan,
			version: version ?? rootCfg.version,
			runLockHeld: isLaunchOwnerAlive(sessionDir, rootInstanceId),
		});
		if (collected.has_stopped_for_attention || collected.root_blocked || collected.cancelled) return false;
		// Defer only while waiting for the dispatcher to start or finalize an attempt.
		if (!collected.pending) {
			const loop = reviewLoopFor(rootCfg.review_plan, rootInstanceId);
			const last = collected.attempts.at(-1);
			if (loop?.member_ladders?.includes(rootInstanceId) && last?.outcome === "successful") return false;
			return true;
		}
		const latest = collected.latest_succession;
		if (latest && (latest.phase === "committed" || latest.phase === "fencing_original" || latest.phase === "launching")) {
			// Finding 2: once the launching successor reports ready, apply the normal wait limit from readiness.
			if (latest.phase === "launching" && existsSync(readyPath(sessionDir, latest.successor_instance_id))) {
				return false;
			}
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

/** Whether the immediate in-loop successor can review/use a standing partial result. */
export function loopAllowsStandingPartial(cfg: WorkerConfig, loop: ReviewLoop): boolean {
	const root = cfg.succession?.root_instance_id ?? cfg.instance_id;
	if (loop.reviewer === root) return false;
	const outbound = cfg.outbound_edges ?? (cfg.successor ? [cfg.successor] : []);
	return outbound.some(dest => {
		const next = loop.members.includes(dest) && readRootWorkerConfigSafe(cfg.session_dir, dest);
		return next ? dependencyPolicyOf(next, true) === "allow_partial" : false;
	});
}

export interface LadderCollectedState {
	attempts: LadderAttemptRecord[];
	/** True when the latest attempt is still running or awaiting human/launch settlement. */
	pending: boolean;
	/** True when the latest attempt records a durable human-wait marker (never uses up a try). */
	waiting_for_human: boolean;
	/** True when an operator cancel (NOT a task timeout) stopped the ladder from advancing. */
	cancelled: boolean;
	/** True when the root attempt was blocked/skipped by upstream dependencies before admission. */
	root_blocked: boolean;
	/** Reason from the root's blocked/skipped disposition, when `root_blocked` is true. */
	root_blocked_reason?: string;
	/** True when any recorded attempt stopped for attention (must never auto-release on cancel). */
	has_stopped_for_attention: boolean;
	/** True when root attempt 1 was durably admitted (or has a result/succession history after admission). */
	root_ever_admitted: boolean;
	/** Latest recorded succession (if any). */
	latest_succession?: SuccessionRecord;
	/** Existing final record (if already finalized). */
	final_record?: LadderFinalRecord;
	/** Root instance key (depends on review_plan). */
	root_key: string;
}

function readErrorFileInfo(path: string): { error: string; cause?: ModelFailureCause } | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const raw = readJson<{ error?: unknown; model_failure_cause?: unknown }>(path);
		return {
			error: typeof raw.error === "string" && raw.error ? raw.error : "Worker failed without recording a result",
			cause: readModelFailureCause(raw.model_failure_cause),
		};
	} catch {
		return { error: "Unreadable worker error record" };
	}
}

function workerReadyExited(sessionDir: string, instanceId: string): boolean {
	const rdyFile = readyPath(sessionDir, instanceId);
	if (!existsSync(rdyFile)) return false;
	try {
		return !processAlive(parseWorkerReady(readJson<unknown>(rdyFile)));
	} catch {
		return true;
	}
}

function progressShowsHumanWait(sessionDir: string, instanceId: string): boolean {
	const pFile = join(sessionDir, `${instanceId}.progress.json`);
	if (!existsSync(pFile)) return false;
	try {
		const p = readJson<ProgressSnapshot>(pFile);
		return humanWaitStartedAt(p) !== undefined;
	} catch {
		return false;
	}
}

function rootWasAdmitted(sessionDir: string, rootInstanceId: string, rootKey: string): boolean {
	// Finding 3: decide whether the root started from its own start evidence, NOT ownership.
	// Workers with write_paths acquire ownership at session_start while still waiting on upstream.
	if (existsSync(resultPath(sessionDir, rootKey))) return true;
	const pFile = join(sessionDir, `${rootInstanceId}.progress.json`);
	if (existsSync(pFile)) {
		try {
			const p = readJson<ProgressSnapshot>(pFile);
			if (p.started_at !== undefined || p.first_admitted_at !== undefined) return true;
		} catch { /* ignore */ }
	}
	if (existsSync(handoffClaimPath(sessionDir, rootKey))) return true;
	const rootCfg = readRootWorkerConfigSafe(sessionDir, rootInstanceId);
	if (rootCfg) {
		for (const src of inboundEdgesOf(rootCfg)) {
			if (existsSync(handoffClaimPath(sessionDir, rootKey, src))) return true;
		}
	}
	return false;
}

function parseRootExpectation(params: {
	runId: string;
	nodeId: string;
	personaName: string;
	instanceId: string;
	attemptId: string;
	version?: number;
}): CompletionExpectation {
	return {
		run_id: params.runId,
		node_id: params.nodeId,
		persona_name: params.personaName,
		instance_id: params.instanceId,
		attempt_id: params.attemptId,
		kind: "agent",
		...(params.version !== undefined ? { version: params.version } : {}),
	};
}

/** Check whether an attempt number in a review loop has any durable start/outcome artifact for `instanceId`. */
function hasAttemptArtifact(sessionDir: string, instanceId: string, attemptNum: number, reviewerId?: string): boolean {
	const key = `${instanceId}.${attemptNum}`;
	return existsSync(resultPath(sessionDir, key))
		|| existsSync(dispositionPath(sessionDir, key))
		|| existsSync(join(sessionDir, `${key}.error.json`))
		|| (reviewerId !== undefined && existsSync(handoffClaimPath(sessionDir, key, reviewerId)));
}

/** Return the latest in-session attempt number on `instanceId` that has a claimed feedback handoff from `source` without a result or disposition yet. */
export function activeClaimedRevisionAttempt(
	sessionDir: string,
	source: string | ((attempt: number) => string | undefined),
	instanceId: string,
	afterAttempt: number,
	maxExtra = 20,
): number | undefined {
	const sourceOf = typeof source === "function" ? source : () => source;
	let active: number | undefined;
	for (let n = afterAttempt + 1; n <= afterAttempt + maxExtra; n++) {
		const key = `${instanceId}.${n}`;
		if (existsSync(resultPath(sessionDir, key)) || existsSync(dispositionPath(sessionDir, key))) {
			active = undefined;
			continue;
		}
		const src = sourceOf(n);
		if (src !== undefined && existsSync(handoffClaimPath(sessionDir, key, src))) {
			active = n;
			continue;
		}
		break;
	}
	return active;
}

/** Read the completed review verdict for a builder attempt, if one exists and succeeded. */
export function readBuilderReviewOutcome(
	sessionDir: string,
	runId: string,
	loop: ReviewLoop,
	builderRootInstance: string,
	builderAttempt: number,
	version?: number,
):
	| { state: "none" }
	| { state: "approved"; review_attempt: number; reason: string }
	| { state: "rejected"; review_attempt: number; reason: string }
	| { state: "reviewer_ended_without_verdict"; review_attempt: number } {
	let reviewNum: number | undefined;
	try {
		reviewNum = explicitReviewForBuilder(sessionDir, runId, loop, { instance: builderRootInstance, attempt: builderAttempt });
	} catch {
		return { state: "none" };
	}
	if (reviewNum === undefined && builderRootInstance === loop.target && loop.builder_ladder_tries === undefined) {
		try {
			reviewNum = reviewAttemptForBuilder(sessionDir, runId, loop, { instance: builderRootInstance, attempt: builderAttempt });
		} catch {
			return { state: "none" };
		}
	}
	if (reviewNum === undefined) return { state: "none" };
	const review = resolveLadderAttemptRecord(sessionDir, runId, loop.reviewer, reviewNum, true);
	const revKey = review.key;
	const revResFile = resultPath(sessionDir, revKey);
	if (existsSync(revResFile)) {
		try {
			const revComp = parseCompletion(readJson<unknown>(revResFile), {
				run_id: runId,
				instance_id: review.instance_id,
				attempt_id: revKey,
				...(version !== undefined ? { version } : {}),
			});
			if (revComp.result.status !== "success") {
				return { state: "reviewer_ended_without_verdict", review_attempt: reviewNum };
			}
			const verdict = reviewVerdict(loop, revComp.result);
			if (verdict === "approve") {
				return { state: "approved", review_attempt: reviewNum, reason: revComp.result.summary };
			}
			if (verdict === "reject") {
				let blockerNote = "";
				if (loop.structured_review && isRecord(revComp.result.outputs) && revComp.result.outputs.findings !== undefined) {
					try {
						const findings = parseStructuredFindings(revComp.result.outputs.findings);
						const blockers = findings.filter(f => f.severity === "blocker").length;
						if (blockers > 0) blockerNote = ` (${blockers} blocker${blockers === 1 ? "" : "s"})`;
					} catch { /* keep summary only */ }
				}
				return {
					state: "rejected",
					review_attempt: reviewNum,
					reason: `${revComp.result.summary}${blockerNote}`,
				};
			}
		} catch {
			return { state: "reviewer_ended_without_verdict", review_attempt: reviewNum };
		}
	}
	if (existsSync(dispositionPath(sessionDir, revKey))) {
		return { state: "reviewer_ended_without_verdict", review_attempt: reviewNum };
	}
	const finalized = readFinalization(sessionDir, runId, loop, loop.reviewer);
	if (finalized && attemptNumber(finalized.attempt_id) === reviewNum) {
		return { state: "reviewer_ended_without_verdict", review_attempt: reviewNum };
	}
	return { state: "none" };
}

/**
 * Reconstruct a ladder node's durable attempt history from root attempt 1
 * plus any in-session continuations (after review rejections) and node-failure/ladder succession chain.
 */
export function collectLadderAttempts(params: {
	sessionDir: string;
	runId: string;
	nodeId: string;
	personaName: string;
	rootInstanceId: string;
	ladder: readonly ResolvedModelRung[];
	hasReviewPlan: boolean;
	reviewPlan?: ReviewPlan;
	version?: number;
	runLockHeld?: boolean;
	/** Optional starting attempt number for a persona-fallback ladder root (defaults to 1). */
	startAttempt?: number;
}): LadderCollectedState {
	const { sessionDir, runId, nodeId, personaName, rootInstanceId, ladder, hasReviewPlan, reviewPlan, version, runLockHeld = false, startAttempt: initialAttempt = 1 } = params;
	const rootKey = hasReviewPlan ? `${rootInstanceId}.${initialAttempt}` : rootInstanceId;
	const finalRecord = readLadderFinal(sessionDir, runId, rootInstanceId);
	const resolvedLoop = reviewPlan ? reviewLoopFor(reviewPlan, rootInstanceId) : undefined;
	const isFallbackRoot = Boolean(resolvedLoop?.fallback?.instance_id === rootInstanceId);
	const builderLoop = resolvedLoop && (resolvedLoop.target === rootInstanceId || isFallbackRoot) ? resolvedLoop : undefined;
	const attempts: LadderAttemptRecord[] = [];
	const runCancelled = existsSync(runCancelPath(sessionDir));
	let rootBlocked = false;
	let rootBlockedReason: string | undefined;

	const pushAttempt = (
		attemptNum: number,
		instanceId: string,
		attemptId: string,
		key: string,
		fallbackModel: string | undefined,
		fallbackThinking: string | undefined,
		succRec?: SuccessionRecord,
		isSegmentHead = false,
	): { done: boolean; waitingHuman: boolean; operatorCancelled: boolean } => {
		const slot = slotForNextAttempt(ladder, attempts) ?? {
			rung_index: Math.max(0, ladder.length - 1),
			try_in_rung: ladder[Math.max(0, ladder.length - 1)]?.tries ?? 1,
			rung: ladder[Math.max(0, ladder.length - 1)]!,
		};
		const model = fallbackModel ?? slot.rung.model;
		const thinking = fallbackThinking ?? slot.rung.thinking;
		const expected = parseRootExpectation({ runId, nodeId, personaName, instanceId, attemptId, version });
		const resFile = resultPath(sessionDir, key);
		const dispFile = dispositionPath(sessionDir, key);
		const errFile = join(sessionDir, `${key}.error.json`);
		const bareErrFile = errFile !== join(sessionDir, `${instanceId}.error.json`)
			? join(sessionDir, `${instanceId}.error.json`)
			: undefined;
		const selfCancel = readNodeCancelCause(sessionDir, runId, nodeId, personaName, instanceId);
		const rootCancel = instanceId === rootInstanceId
			? selfCancel
			: readNodeCancelCause(sessionDir, runId, nodeId, personaName, rootInstanceId);
		const operatorCancelled = runCancelled || selfCancel.operatorCancel || rootCancel.operatorCancel;

		if (succRec && isSegmentHead) {
			if (succRec.phase === "uncertain") {
				attempts.push({
					attempt: attemptNum,
					instance_id: instanceId,
					attempt_id: attemptId,
					model,
					...(thinking !== undefined ? { thinking } : {}),
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					outcome: "stopped_for_attention",
					reason: succRec.error ?? `Succession ${instanceId} is uncertain`,
				});
				return { done: true, waitingHuman: false, operatorCancelled: false };
			}
			const interrupted = interruptedSuccessionReason(sessionDir, instanceId, succRec.phase, runLockHeld, false);
			if (interrupted) {
				attempts.push({
					attempt: attemptNum,
					instance_id: instanceId,
					attempt_id: attemptId,
					model,
					...(thinking !== undefined ? { thinking } : {}),
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					outcome: "stopped_for_attention",
					reason: interrupted,
				});
				return { done: true, waitingHuman: false, operatorCancelled: false };
			}
		}

		if (existsSync(resFile)) {
			try {
				const comp = parseCompletion(readJson<unknown>(resFile), expected);
				const usage = readCompletionUsage(comp, "agent");
				const writeScopeBlocked = comp.handoff_suppression === "write_scope";
				// In a review loop, a successful builder attempt — or a last-try partial when the next member allows partial —
				// waits for the reviewer's verdict so a rejected partial is never recorded as a standing partial.
				const lastTryPartialAllowsReview = (() => {
					if (!builderLoop || comp.result.status !== "partial" || writeScopeBlocked) return false;
					const nextAllows = builderLoop.members.some(memberId => {
						if (memberId === rootInstanceId) return false;
						const mCfg = readRootWorkerConfigSafe(sessionDir, memberId);
						return mCfg ? dependencyPolicyOf(mCfg, true) === "allow_partial" : false;
					});
					if (!nextAllows) return false;
					const tentative: LadderAttemptRecord = {
						attempt: attemptNum,
						instance_id: instanceId,
						attempt_id: attemptId,
						model: comp.usage?.model ?? model,
						...(thinking !== undefined ? { thinking } : {}),
						rung_index: slot.rung_index,
						try_in_rung: slot.try_in_rung,
						outcome: "unsuccessful",
						status: "partial",
						reason: comp.result.summary,
					};
					return remainingLadderTries(ladder, [...attempts, tentative]) === 0;
				})();
				if (builderLoop && (comp.result.status === "success" || lastTryPartialAllowsReview) && !writeScopeBlocked) {
					const revOutcome = readBuilderReviewOutcome(sessionDir, runId, builderLoop, rootInstanceId, attemptNum, version);
					if (revOutcome.state === "none") {
						let loopFinalized = false;
						try {
							loopFinalized = Boolean(readFinalization(sessionDir, runId, builderLoop, builderLoop.reviewer));
						} catch {
							loopFinalized = false;
						}
						attempts.push({
							attempt: attemptNum,
							instance_id: instanceId,
							attempt_id: attemptId,
							model: comp.usage?.model ?? model,
							...(thinking !== undefined ? { thinking } : {}),
							rung_index: slot.rung_index,
							try_in_rung: slot.try_in_rung,
							outcome: comp.result.status === "partial" ? "unsuccessful" : "successful",
							status: comp.result.status,
							reason: comp.result.summary,
							usage,
						});
						return { done: loopFinalized, waitingHuman: false, operatorCancelled: false };
					}
					if (revOutcome.state === "reviewer_ended_without_verdict") {
						let loopFinalized = false;
						try {
							loopFinalized = Boolean(readFinalization(sessionDir, runId, builderLoop, builderLoop.reviewer));
						} catch {
							loopFinalized = false;
						}
						attempts.push({
							attempt: attemptNum,
							instance_id: instanceId,
							attempt_id: attemptId,
							model: comp.usage?.model ?? model,
							...(thinking !== undefined ? { thinking } : {}),
							rung_index: slot.rung_index,
							try_in_rung: slot.try_in_rung,
							outcome: comp.result.status === "partial" ? "unsuccessful" : "successful",
							status: comp.result.status,
							reason: comp.result.summary,
							review_attempt: revOutcome.review_attempt,
							usage,
						});
						return { done: loopFinalized, waitingHuman: false, operatorCancelled: false };
					}
					if (revOutcome.state === "rejected") {
						attempts.push({
							attempt: attemptNum,
							instance_id: instanceId,
							attempt_id: attemptId,
							model: comp.usage?.model ?? model,
							...(thinking !== undefined ? { thinking } : {}),
							rung_index: slot.rung_index,
							try_in_rung: slot.try_in_rung,
							outcome: "rejected",
							status: comp.result.status,
							reason: revOutcome.reason,
							review_attempt: revOutcome.review_attempt,
							usage,
						});
						return { done: true, waitingHuman: false, operatorCancelled: operatorCancelled };
					}
					// Approved!
					attempts.push({
						attempt: attemptNum,
						instance_id: instanceId,
						attempt_id: attemptId,
						model: comp.usage?.model ?? model,
						...(thinking !== undefined ? { thinking } : {}),
						rung_index: slot.rung_index,
						try_in_rung: slot.try_in_rung,
						outcome: "successful",
						status: comp.result.status,
						reason: revOutcome.reason,
						review_attempt: revOutcome.review_attempt,
						usage,
					});
					return { done: true, waitingHuman: false, operatorCancelled: false };
				}
				const outcome = classifyAttemptOutcome({
					has_result: true,
					status: comp.result.status,
					write_scope_blocked: writeScopeBlocked,
					error: comp.result.summary,
				});
				attempts.push({
					attempt: attemptNum,
					instance_id: instanceId,
					attempt_id: attemptId,
					model: comp.usage?.model ?? model,
					...(thinking !== undefined ? { thinking } : {}),
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					outcome,
					status: comp.result.status,
					reason: comp.result.summary,
					usage,
				});
				return { done: true, waitingHuman: false, operatorCancelled: operatorCancelled && comp.result.status !== "success" };
			} catch (error) {
				attempts.push({
					attempt: attemptNum,
					instance_id: instanceId,
					attempt_id: attemptId,
					model,
					...(thinking !== undefined ? { thinking } : {}),
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					outcome: "stopped_for_attention",
					reason: `Unusable result record for ${attemptId}: ${errorMessage(error)}`,
				});
				return { done: true, waitingHuman: false, operatorCancelled: false };
			}
		}

		if (existsSync(dispFile)) {
			try {
				const disp = parseDisposition(readJson<unknown>(dispFile), expected);
				// Task deadline writes a cancel record with `cause: "task_timeout"` — it uses up a try!
				if (disp.state === "cancelled" && selfCancel.isTimeout) {
					attempts.push({
						attempt: attemptNum,
						instance_id: instanceId,
						attempt_id: attemptId,
						model,
						...(thinking !== undefined ? { thinking } : {}),
						rung_index: slot.rung_index,
						try_in_rung: slot.try_in_rung,
						outcome: "unsuccessful",
						reason: disp.reason,
					});
					return { done: true, waitingHuman: false, operatorCancelled: false };
				}
				// Root blocked/skipped by upstream dependencies never executed — finalize as blocked, launch nothing!
				if ((!succRec && attemptNum === 1 || resolvedLoop?.member_ladders?.includes(rootInstanceId)) && (disp.state === "blocked" || disp.state === "skipped")) {
					rootBlocked = true;
					rootBlockedReason = disp.reason;
					attempts.push({
						attempt: attemptNum,
						instance_id: instanceId,
						attempt_id: attemptId,
						model,
						...(thinking !== undefined ? { thinking } : {}),
						rung_index: slot.rung_index,
						try_in_rung: slot.try_in_rung,
						outcome: "not_counted",
						reason: disp.reason,
					});
					return { done: true, waitingHuman: false, operatorCancelled: false };
				}
				const outcome = classifyAttemptOutcome({
					cancelled: disp.state === "cancelled",
					interrupted: disp.state === "needs_attention",
					error: disp.reason,
				});
				attempts.push({
					attempt: attemptNum,
					instance_id: instanceId,
					attempt_id: attemptId,
					model,
					...(thinking !== undefined ? { thinking } : {}),
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					outcome,
					reason: disp.reason,
				});
				return { done: true, waitingHuman: false, operatorCancelled: disp.state === "cancelled" };
			} catch (error) {
				attempts.push({
					attempt: attemptNum,
					instance_id: instanceId,
					attempt_id: attemptId,
					model,
					...(thinking !== undefined ? { thinking } : {}),
					rung_index: slot.rung_index,
					try_in_rung: slot.try_in_rung,
					outcome: "stopped_for_attention",
					reason: `Unusable disposition record for ${attemptId}: ${errorMessage(error)}`,
				});
				return { done: true, waitingHuman: false, operatorCancelled: false };
			}
		}

		const errInfo = readErrorFileInfo(errFile) ?? (isSegmentHead && bareErrFile ? readErrorFileInfo(bareErrFile) : undefined);
		if (errInfo) {
			const outcome = classifyAttemptOutcome({
				has_result: false,
				...(errInfo.cause ? { model_failure_cause: errInfo.cause } : {}),
				error: errInfo.error,
			});
			attempts.push({
				attempt: attemptNum,
				instance_id: instanceId,
				attempt_id: attemptId,
				model,
				...(thinking !== undefined ? { thinking } : {}),
				rung_index: slot.rung_index,
				try_in_rung: slot.try_in_rung,
				outcome,
				...(errInfo.cause ? { model_failure_cause: errInfo.cause } : {}),
				reason: errInfo.error,
			});
			return { done: true, waitingHuman: false, operatorCancelled };
		}

		if (succRec?.phase === "failed" && isSegmentHead) {
			const outcome = classifyAttemptOutcome({ cancelled: operatorCancelled, error: succRec.error });
			attempts.push({
				attempt: attemptNum,
				instance_id: instanceId,
				attempt_id: attemptId,
				model,
				...(thinking !== undefined ? { thinking } : {}),
				rung_index: slot.rung_index,
				try_in_rung: slot.try_in_rung,
				outcome,
				reason: succRec.error ?? "Successor failed before recording an outcome",
			});
			return { done: true, waitingHuman: false, operatorCancelled };
		}

		if (progressShowsHumanWait(sessionDir, instanceId)) {
			return { done: false, waitingHuman: true, operatorCancelled: false };
		}

		if (workerReadyExited(sessionDir, instanceId)) {
			const outcome = classifyAttemptOutcome({
				cancelled: operatorCancelled && !selfCancel.isTimeout,
				has_result: false,
			});
			attempts.push({
				attempt: attemptNum,
				instance_id: instanceId,
				attempt_id: attemptId,
				model,
				...(thinking !== undefined ? { thinking } : {}),
				rung_index: slot.rung_index,
				try_in_rung: slot.try_in_rung,
				outcome,
				reason: selfCancel.isTimeout
					? (selfCancel.reason ?? "Task duration deadline exceeded")
					: operatorCancelled
						? "Cancelled before recording a result"
						: "Worker exited without recording a result",
			});
			return { done: true, waitingHuman: false, operatorCancelled: operatorCancelled && !selfCancel.isTimeout };
		}

		return { done: false, waitingHuman: false, operatorCancelled };
	};

	let chain: SuccessionRecord[] = [];
	try {
		chain = readNodeSuccessions(sessionDir, runId, rootInstanceId);
	} catch (error) {
		const rootAttemptId = `${rootInstanceId}.1`;
		pushAttempt(1, rootInstanceId, rootAttemptId, rootKey, ladder[0]?.model, ladder[0]?.thinking, undefined, true);
		attempts.push({
			attempt: 2,
			instance_id: rootInstanceId,
			attempt_id: rootAttemptId,
			model: ladder[0]?.model ?? "unknown",
			rung_index: 0,
			try_in_rung: 1,
			outcome: "stopped_for_attention",
			reason: `Corrupt succession chain for ${rootInstanceId}: ${errorMessage(error)}`,
		});
		return {
			attempts,
			pending: false,
			waiting_for_human: false,
			cancelled: false,
			root_blocked: false,
			has_stopped_for_attention: true,
			root_ever_admitted: rootWasAdmitted(sessionDir, rootInstanceId, rootKey),
			final_record: finalRecord,
			root_key: rootKey,
		};
	}

	const walkSegment = (
		instanceId: string,
		startAttempt: number,
		endAttempt: number | undefined,
		fallbackModel: string | undefined,
		fallbackThinking: string | undefined,
		succRec?: SuccessionRecord,
	): { done: boolean; waitingHuman: boolean; operatorCancelled: boolean } => {
		let last = { done: false, waitingHuman: false, operatorCancelled: false };
		const reviewerEsc = !builderLoop && resolvedLoop?.reviewer === rootInstanceId && resolvedLoop.fallback?.instance_id
			? (() => { try { return readEscalation(sessionDir, runId, resolvedLoop); } catch { return undefined; } })()
			: undefined;
		const maxScan = endAttempt ?? (builderLoop ? startAttempt + totalLadderTries(ladder) + 2
			: resolvedLoop ? Math.max(
				resolvedLoop.max_revisions + (resolvedLoop.fallback ? 2 : 1),
				resolvedLoop.reviewer === rootInstanceId && resolvedLoop.fallback?.instance_id
					? fallbackMaxReviewAttempt(resolvedLoop, reviewerEsc)
					: 0,
			) : startAttempt);
		const rootConfig = readRootWorkerConfigSafe(sessionDir, rootInstanceId);
		const defaultSource = builderLoop?.reviewer ?? (rootConfig && inboundEdgesOf(rootConfig)[0]);
		const sourceForAttempt = (n: number): string | undefined =>
			!builderLoop && resolvedLoop?.reviewer === rootInstanceId && resolvedLoop.fallback?.instance_id &&
			n >= (reviewerEsc?.fallback_attempt ?? fallbackAttemptNumber(resolvedLoop)) &&
			n <= fallbackMaxReviewAttempt(resolvedLoop, reviewerEsc)
				? resolvedLoop.fallback.instance_id
				: defaultSource;
		for (let n = startAttempt; n <= maxScan; n++) {
			const revisionSource = sourceForAttempt(n);
			const missedRevision = !builderLoop && revisionSource && workerReadyExited(sessionDir, instanceId) &&
				existsSync(handoffOfferPath(sessionDir, `${instanceId}.${n}`, revisionSource));
			if (n > startAttempt && endAttempt === undefined && !missedRevision && !hasAttemptArtifact(sessionDir, instanceId, n, revisionSource)) {
				break;
			}
			const attemptId = hasReviewPlan ? `${instanceId}.${n}` : (succRec ? succRec.successor_attempt_id : `${instanceId}.1`);
			const key = hasReviewPlan ? attemptId : instanceId;
			const status = pushAttempt(n, instanceId, attemptId, key, fallbackModel, fallbackThinking, succRec, n === startAttempt);
			last = status;
			if (!status.done && endAttempt === undefined) break;
		}
		return last;
	};

	const rootEnd = chain.length > 0 ? attemptNumber(chain[0]!.predecessor_attempt_id) : undefined;
	let latestStatus = walkSegment(rootInstanceId, initialAttempt, rootEnd, ladder[0]?.model, ladder[0]?.thinking);
	let waitingHuman = latestStatus.waitingHuman;
	let cancelled = latestStatus.operatorCancelled;
	for (let i = 0; i < chain.length; i++) {
		const rec = chain[i]!;
		const startAttempt = hasReviewPlan ? attemptNumber(rec.successor_attempt_id) : rec.sequence + 1;
		const endAttempt = i + 1 < chain.length ? attemptNumber(chain[i + 1]!.predecessor_attempt_id) : undefined;
		latestStatus = walkSegment(rec.successor_instance_id, startAttempt, endAttempt, rec.successor_model, undefined, rec);
		waitingHuman = latestStatus.waitingHuman;
		cancelled = cancelled || latestStatus.operatorCancelled;
	}

	const hasStopped = attempts.some(att => att.outcome === "stopped_for_attention");
	const everAdmitted = chain.length > 0 || rootWasAdmitted(sessionDir, rootInstanceId, rootKey);

	// Finding 4: if all remaining rungs became unreachable after a builder's partial attempt and the next loop member
	// allows partial, check whether the reviewer has now judged that standing partial attempt.
	if (builderLoop && attempts.length > 0 && remainingLadderTries(ladder, attempts) === 0) {
		let lastCounted: LadderAttemptRecord | undefined;
		for (let i = attempts.length - 1; i >= 0; i--) {
			const att = attempts[i]!;
			if (att.outcome !== "unreachable" && att.outcome !== "not_counted") {
				lastCounted = att;
				break;
			}
		}
		if (lastCounted && lastCounted.status === "partial" && lastCounted.outcome === "unsuccessful" && lastCounted !== attempts.at(-1)) {
			const nextAllows = builderLoop.members.some(memberId => {
				if (memberId === rootInstanceId) return false;
				const mCfg = readRootWorkerConfigSafe(sessionDir, memberId);
				return mCfg ? dependencyPolicyOf(mCfg, true) === "allow_partial" : false;
			});
			if (nextAllows) {
				const revOutcome = readBuilderReviewOutcome(sessionDir, runId, builderLoop, rootInstanceId, lastCounted.attempt, version);
				if (revOutcome.state === "rejected") {
					lastCounted.outcome = "rejected";
					lastCounted.reason = revOutcome.reason;
					lastCounted.review_attempt = revOutcome.review_attempt;
				} else if (revOutcome.state === "approved") {
					lastCounted.outcome = "successful";
					lastCounted.reason = revOutcome.reason;
					lastCounted.review_attempt = revOutcome.review_attempt;
				}
			}
		}
	}

	return {
		attempts,
		pending: !latestStatus.done,
		waiting_for_human: waitingHuman,
		cancelled,
		root_blocked: rootBlocked,
		...(rootBlockedReason !== undefined ? { root_blocked_reason: rootBlockedReason } : {}),
		has_stopped_for_attention: hasStopped,
		root_ever_admitted: everAdmitted,
		latest_succession: chain.length ? chain[chain.length - 1] : undefined,
		final_record: finalRecord,
		root_key: rootKey,
	};
}

/**
 * Shared run-wide attempt count across loop reservations, protected/committed fallback capacity,
 * and node-failure successions.
 */
export function countRunBudgetUsed(
	sessionDir: string,
	runId: string,
	nodeCount: number,
	reviewPlan?: ReviewPlan,
): number {
	if (reviewPlan) {
		const summary = reviewBudgetSummary(sessionDir, runId, reviewPlan);
		return summary.reserved_attempts + summary.protected_fallback_attempts;
	}
	let total = nodeCount;
	for (const rootId of successionRootInstances(sessionDir)) {
		try {
			total += readNodeSuccessions(sessionDir, runId, rootId).length;
		} catch {
			// Corrupt chain handled separately by per-node checks.
		}
	}
	return total;
}

/** Count total attempts started/committed across all nodes of a run (for `max_total_attempts`). */
export function countRunAttemptsUsed(manifest: BootstrapManifest): number {
	return countRunBudgetUsed(manifest.session_dir, manifest.task_id, manifest.pane_manifest.length, manifest.review_plan);
}

/** Compute the remaining run-wide attempt budget and human-readable cap label for a manifest. */
export function runAttemptBudgetInfo(manifest: BootstrapManifest): { remaining?: number; cap_label?: string } {
	const budget = manifest.review_plan?.max_total_attempts ?? manifest.ladder_budget?.max_total_attempts;
	if (budget === undefined) return {};
	const source = manifest.review_plan?.max_total_attempts_source ?? manifest.ladder_budget?.max_total_attempts_source ?? "built-in";
	const used = countRunAttemptsUsed(manifest);
	return {
		remaining: Math.max(0, budget - used),
		cap_label: `max_total_attempts (${budget} from ${source})`,
	};
}

/** Compute the remaining run-wide attempt budget from a worker config. */
export function workerRunAttemptBudgetInfo(cfg: WorkerConfig): { remaining?: number; cap_label?: string } {
	const budget = cfg.review_plan?.max_total_attempts ?? cfg.ladder_budget?.max_total_attempts;
	if (budget === undefined) return {};
	const source = cfg.review_plan?.max_total_attempts_source ?? cfg.ladder_budget?.max_total_attempts_source ?? "built-in";
	const nodeCount = cfg.review_plan?.node_count ?? (cfg.roster?.length || 1);
	const used = countRunBudgetUsed(cfg.session_dir, cfg.task_id, nodeCount, cfg.review_plan);
	return {
		remaining: Math.max(0, budget - used),
		cap_label: `max_total_attempts (${budget} from ${source})`,
	};
}

/** Evaluate whether a ladder worker's just-completed status retains ownership/checkout holds for another try. */
export function workerLadderNextStep(cfg: WorkerConfig, completedResult: { status: "success" | "partial" | "failure"; summary: string; writeScopeBlocked?: boolean }): LadderNextStep | undefined {
	if (!cfg.model_ladder?.length) return undefined;
	const rootInstanceId = cfg.succession?.root_instance_id ?? cfg.instance_id;
	const hasReviewPlan = Boolean(cfg.review_plan);
	const loop = cfg.review_plan ? reviewLoopFor(cfg.review_plan, rootInstanceId) : undefined;
	const isFallbackRoot = Boolean(loop?.fallback?.instance_id === rootInstanceId);
	const isLoopBuilder = Boolean(loop && (loop.target === rootInstanceId || isFallbackRoot));
	const fbEsc = isFallbackRoot && loop ? readEscalation(cfg.session_dir, cfg.task_id, loop) : undefined;
	const collected = collectLadderAttempts({
		sessionDir: cfg.session_dir,
		runId: cfg.task_id,
		nodeId: cfg.node_id,
		personaName: cfg.persona_name,
		rootInstanceId,
		ladder: cfg.model_ladder,
		hasReviewPlan,
		reviewPlan: cfg.review_plan,
		version: cfg.version,
		runLockHeld: true,
		...(fbEsc ? { startAttempt: fbEsc.fallback_attempt } : {}),
	});
	// Ensure the just-completed attempt is represented even if its file wasn't flushed to the expected slot yet.
	const attemptNum = hasReviewPlan && cfg.attempt_id ? attemptNumber(cfg.attempt_id) : (cfg.succession?.sequence ?? 0) + 1;
	const existing = collected.attempts.find(a => a.instance_id === cfg.instance_id && a.attempt === attemptNum);
	if (!existing) {
		const slot = slotForNextAttempt(cfg.model_ladder, collected.attempts) ?? {
			rung_index: Math.max(0, cfg.model_ladder.length - 1),
			try_in_rung: cfg.model_ladder[Math.max(0, cfg.model_ladder.length - 1)]?.tries ?? 1,
			rung: cfg.model_ladder[Math.max(0, cfg.model_ladder.length - 1)]!,
		};
		collected.attempts.push({
			attempt: attemptNum,
			instance_id: cfg.instance_id,
			attempt_id: cfg.attempt_id ?? cfg.instance_id,
			model: cfg.expected_model ?? slot.rung.model,
			rung_index: slot.rung_index,
			try_in_rung: slot.try_in_rung,
			outcome: classifyAttemptOutcome({
				has_result: true,
				status: completedResult.status,
				write_scope_blocked: completedResult.writeScopeBlocked,
				error: completedResult.summary,
			}),
			status: completedResult.status,
			reason: completedResult.summary,
		});
	}
	const { remaining, cap_label } = isFallbackRoot && cfg.review_plan
		? (() => {
			const budget = cfg.review_plan.max_total_attempts;
			const source = cfg.review_plan.max_total_attempts_source ?? "built-in";
			const summary = reviewBudgetSummary(cfg.session_dir, cfg.task_id, cfg.review_plan);
			return {
				remaining: Math.max(0, budget - summary.reserved_attempts),
				cap_label: `max_total_attempts (${budget} from ${source})`,
			};
		})()
		: workerRunAttemptBudgetInfo(cfg);
	return decideLadderStep({
		ladder: cfg.model_ladder,
		attempts: collected.attempts,
		remaining_run_budget: remaining,
		cap_label,
		has_persona_fallback: Boolean(loop?.target === rootInstanceId && loop.fallback?.instance_id),
		in_review_loop: isLoopBuilder,
	});
}

/**
 * Shared reviewer-side ladder evaluation after a review verdict rejects the builder (or fallback).
 * Used by BOTH agent reviewers (`bootstrap/worker.ts`) and command reviewers (`bootstrap/node-runner.ts`).
 */
export function evaluateBuilderRejectionStep(params: {
	sessionDir: string;
	runId: string;
	reviewPlan: ReviewPlan;
	loop: ReviewLoop;
	reviewAttempt: number;
	rejectionSummary: string;
	version?: number;
	/** Optional target root override when reviewing a persona-fallback ladder. */
	targetRootOverride?: string;
}): {
	isLadderBuilder: boolean;
	step?: LadderNextStep;
	remainingTries?: number;
	collected?: LadderCollectedState;
	builderCfg?: WorkerConfig;
	targetRoot?: string;
} {
	const { sessionDir, runId, reviewPlan, loop, reviewAttempt, rejectionSummary, version, targetRootOverride } = params;
	const targetRoot = targetRootOverride ?? loop.target;
	const isFallbackTarget = loop.fallback?.instance_id === targetRoot;
	const builderCfg = readRootWorkerConfigSafe(sessionDir, targetRoot);
	if (!builderCfg?.model_ladder?.length) return { isLadderBuilder: false, targetRoot };
	const fbEsc = isFallbackTarget ? readEscalation(sessionDir, runId, loop) : undefined;
	const collected = collectLadderAttempts({
		sessionDir,
		runId,
		nodeId: builderCfg.node_id,
		personaName: builderCfg.persona_name,
		rootInstanceId: targetRoot,
		ladder: builderCfg.model_ladder,
		hasReviewPlan: true,
		reviewPlan,
		version: version ?? builderCfg.version,
		runLockHeld: true,
		...(fbEsc ? { startAttempt: fbEsc.fallback_attempt } : {}),
	});
	// Ensure the just-saved rejection is represented as "rejected" on the paired builder attempt.
	const paired = reviewedBuilderAttempt(sessionDir, runId, loop, reviewAttempt);
	if (paired && paired.instance === targetRoot) {
		const idx = collected.attempts.findIndex(a => a.attempt === paired.attempt);
		if (idx >= 0) {
			collected.attempts[idx] = {
				...collected.attempts[idx]!,
				outcome: "rejected",
				reason: rejectionSummary,
				review_attempt: reviewAttempt,
			};
		}
	}
	const step = decideLadderStep({
		ladder: builderCfg.model_ladder,
		attempts: collected.attempts,
		has_persona_fallback: !isFallbackTarget && Boolean(loop.fallback?.instance_id),
		in_review_loop: true,
	});
	const remainingTries = remainingLadderTries(builderCfg.model_ladder, collected.attempts);
	return { isLadderBuilder: true, step, remainingTries, collected, builderCfg, targetRoot };
}

/** Finalize a ladder builder's (or fallback's) `<root>.ladder-final.json` on review approval or exhaustion (idempotent exclusive write). */
export function writeBuilderLadderFinalFromReview(params: {
	sessionDir: string;
	runId: string;
	reviewPlan: ReviewPlan;
	loop: ReviewLoop;
	finalOutcome: "success" | "failure" | "exhausted";
	reason: string;
	version?: number;
	targetRootOverride?: string;
	cappedBy?: string;
}): boolean {
	const { sessionDir, runId, reviewPlan, loop, finalOutcome, reason, version, targetRootOverride, cappedBy } = params;
	const targetRoot = targetRootOverride ?? loop.target;
	const isFallbackTarget = loop.fallback?.instance_id === targetRoot;
	const builderCfg = readRootWorkerConfigSafe(sessionDir, targetRoot);
	if (!builderCfg?.model_ladder?.length) return false;
	if (existsSync(ladderFinalPath(sessionDir, targetRoot))) return false;
	const fbEsc = isFallbackTarget ? readEscalation(sessionDir, runId, loop) : undefined;
	const collected = collectLadderAttempts({
		sessionDir,
		runId,
		nodeId: builderCfg.node_id,
		personaName: builderCfg.persona_name,
		rootInstanceId: targetRoot,
		ladder: builderCfg.model_ladder,
		hasReviewPlan: true,
		reviewPlan,
		version: version ?? builderCfg.version,
		runLockHeld: true,
		...(fbEsc ? { startAttempt: fbEsc.fallback_attempt } : {}),
	});
	const last = collected.attempts.at(-1);
	if (!last) return false;
	let finalAtt = last;
	if (finalAtt.outcome === "unreachable") {
		for (let i = collected.attempts.length - 1; i >= 0; i--) {
			const att = collected.attempts[i]!;
			if (att.outcome !== "unreachable" && att.outcome !== "not_counted") {
				finalAtt = att;
				break;
			}
		}
	}
	const endedUnreachable = finalOutcome !== "success" && last.outcome === "unreachable";
	const unreachableModels = endedUnreachable
		? [...new Set(collected.attempts.filter(att => att.outcome === "unreachable").map(att => att.model))]
		: [];
	const wrote = writeLadderFinal(sessionDir, {
		version: 1,
		run_id: runId,
		node_id: builderCfg.node_id,
		root_instance_id: targetRoot,
		final_outcome: finalOutcome,
		last_attempt: finalAtt.attempt,
		last_instance_id: finalAtt.instance_id,
		last_attempt_id: finalAtt.attempt_id,
		last_key: finalAtt.attempt_id,
		last_model: finalAtt.model,
		last_rung_index: finalAtt.rung_index,
		last_try_in_rung: finalAtt.try_in_rung,
		...(cappedBy ? { capped_by: cappedBy } : {}),
		...(endedUnreachable ? { ended_unreachable: true } : {}),
		...(unreachableModels.length ? { unreachable_models: unreachableModels } : {}),
		reason,
		finalized_at: new Date().toISOString(),
	});
	// Release retained ownership records on the builder root and all successors once the loop is finalized.
	if (readFinalization(sessionDir, runId, loop, loop.reviewer)) {
		const releaseOne = (instId: string, attId: string) => {
			const ownFile = ownershipPath(sessionDir, instId);
			if (!existsSync(ownFile)) return;
			try {
				const existing = parseOwnershipRecord(readJson<unknown>(ownFile), {
					run_id: runId,
					instance_id: instId,
					node_id: builderCfg.node_id,
					persona_name: builderCfg.persona_name,
					attempt_id: attId,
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
			} catch (error) {
				if (/identity mismatch/i.test(errorMessage(error))) throw error;
				/* leave unreadable ownership untouched so it fails closed */
			}
		};
		releaseOne(targetRoot, `${targetRoot}.1`);
		for (const att of collected.attempts) {
			if (att.instance_id !== targetRoot) releaseOne(att.instance_id, `${att.instance_id}.1`);
		}
	}
	return wrote;
}

/**
 * Format all saved review reports and findings for a fresh agent in a review loop.
 * Never includes the reviewer's internal metadata beyond findings/verdict/summary.
 */
export function loadLoopReviewHistory(
	sessionDir: string,
	runId: string,
	loop: ReviewLoop,
	version?: number,
): string {
	const esc = loop.fallback?.instance_id ? (() => { try { return readEscalation(sessionDir, runId, loop); } catch { return undefined; } })() : undefined;
	const maxRev = fallbackMaxReviewAttempt(loop, esc);
	const sections: string[] = [];
	for (let r = 1; r <= maxRev; r++) {
		const review = resolveLadderAttemptRecord(sessionDir, runId, loop.reviewer, r, true);
		const revKey = review.key;
		const resFile = resultPath(sessionDir, revKey);
		if (!existsSync(resFile)) continue;
		try {
			const comp = parseCompletion(readJson<unknown>(resFile), {
				run_id: runId,
				instance_id: review.instance_id,
				attempt_id: revKey,
				...(version !== undefined ? { version } : {}),
			});
			if (comp.result.status !== "success") continue;
			const verdict = comp.result.outputs?.[loop.field];
			const paired = reviewedBuilderAttempt(sessionDir, runId, loop, r);
			const pairedNote = paired ? ` (judging builder attempt ${paired.attempt})` : "";
			const lines = [
				`- Review ${revKey}${pairedNote}: ${loop.field}=${JSON.stringify(verdict ?? "unknown")} — ${comp.result.summary}`,
			];
			if (comp.result.detail && comp.result.detail !== comp.result.summary) {
				lines.push(`  Detail: ${comp.result.detail}`);
			}
			if (loop.structured_review && isRecord(comp.result.outputs) && comp.result.outputs.findings !== undefined) {
				const findings = parseStructuredFindings(comp.result.outputs.findings);
				if (findings.length > 0) {
					lines.push("  Findings:");
					for (const f of findings) {
						const loc = f.file ? ` (${f.file}${f.line !== undefined ? `:${f.line}` : ""})` : "";
						lines.push(`    - [${f.severity}] ${f.summary}${loc}`);
						if (f.requirement) lines.push(`      requirement: ${f.requirement}`);
						if (f.evidence) lines.push(`      evidence: ${f.evidence}`);
						if (f.resolution) lines.push(`      resolution: ${f.resolution}`);
					}
				}
			}
			sections.push(lines.join("\n"));
		} catch {
			// Skip unreadable review records rather than blocking the prompt.
		}
	}
	if (sections.length === 0) return "";
	return ["Saved review reports and findings:", ...sections].join("\n");
}

/**
 * Return true when a parked builder agent rejected with tries remaining on its rung
 * is closed or has exited before claiming the revision offer, so the dispatcher must
 * replace it with a fresh same-rung succession covered by the reserved revision.
 */
export function isParkedBuilderUnavailable(
	manifest: BootstrapManifest,
	loop: ReviewLoop,
	last: LadderAttemptRecord,
): boolean {
	if (last.outcome !== "rejected") return false;
	const nextKey = `${last.instance_id}.${last.attempt + 1}`;
	if (existsSync(handoffClaimPath(manifest.session_dir, nextKey, loop.reviewer))) return false;
	if (last.instance_id === loop.target) {
		const rootEntry = manifest.pane_manifest.find(e => e.instance_id === loop.target);
		if (rootEntry?.status === "closed") return true;
	}
	return workerReadyExited(manifest.session_dir, last.instance_id);
}

/** Whether a manifest entry's ladder still has work to advance (commit next succession or finalize). */
export function ladderEntryNeedsAdvance(
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	options?: { startAttempt?: number },
): boolean {
	if (!entry.model_ladder?.length) return false;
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
			...(options?.startAttempt !== undefined ? { startAttempt: options.startAttempt } : {}),
		});
		if (collected.pending || collected.waiting_for_human || collected.attempts.length === 0) return false;
		// Never auto-advance or cancel-release when any attempt stopped for attention (Finding 10).
		if (collected.has_stopped_for_attention) return false;
		// Root blocked by upstream dependencies must finalize as blocked without starting a successor (Finding 5).
		if (collected.root_blocked) return true;
		// Settled operator cancel must ALWAYS finalize and release holds — even after a commit error!
		const rootCancel = readNodeCancelCause(manifest.session_dir, manifest.task_id, entry.node_id, entry.persona_name, entry.instance_id);
		if (collected.cancelled || rootCancel.operatorCancel || existsSync(runCancelPath(manifest.session_dir))) return true;
		// Permanent commit errors stop retrying until cancelled or repaired (e.g., damaged ladder-specs.json fixed);
		// transient commit errors always retry.
		const commitErr = readLadderCommitError(manifest.session_dir, manifest.task_id, entry.instance_id);
		if (commitErr?.permanent === true) {
			try {
				readBoundLadderSpecs(manifest.session_dir, manifest.task_id, manifest.token, entry.instance_id);
				const rootCfg = readRootWorkerConfigSafe(manifest.session_dir, entry.instance_id);
				if (!rootCfg?.retain_hold_on_failure) return false;
				// Specs and root config read cleanly now — allow advanceModelLadders to retry and clear the error.
			} catch {
				return false;
			}
		}
		const last = collected.attempts[collected.attempts.length - 1]!;
		const loop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, entry.instance_id) : undefined;
		const isFallbackRoot = Boolean(loop?.fallback?.instance_id === entry.instance_id);
		const isLoopBuilder = Boolean(loop && (loop.target === entry.instance_id || isFallbackRoot));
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
			ladder: entry.model_ladder,
			attempts: collected.attempts,
			remaining_run_budget: last.outcome === "rejected" ? undefined : remaining,
			cap_label,
			has_persona_fallback: !isFallbackRoot && isLoopBuilder && Boolean(loop?.fallback?.instance_id),
			in_review_loop: isLoopBuilder,
		});
		if (step.action === "continue_in_session") {
			if (!loop) return false;
			if (readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer)) return true;
			return isParkedBuilderUnavailable(manifest, loop, last);
		}
		return step.action !== "needs_attention";
	} catch {
		return false;
	}
}

export function needsAnyLadderAdvance(manifest: BootstrapManifest): boolean {
	if (manifest.session_dir_removed || manifest.status !== "applied") return false;
	if (manifest.pane_manifest.some(entry => ladderEntryNeedsAdvance(manifest, entry))) return true;
	if (manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (!loop.fallback?.instance_id || !loop.fallback.model_ladder?.length) continue;
			try {
				const esc = readEscalation(manifest.session_dir, manifest.task_id, loop);
				if (!esc) continue;
				const targetEntry = manifest.pane_manifest.find(e => e.instance_id === loop.target);
				if (!targetEntry) continue;
				const fbEntry: AgentLaunch = {
					...targetEntry,
					instance_id: loop.fallback.instance_id,
					persona_name: loop.fallback.persona,
					attempt_id: `${loop.fallback.instance_id}.${esc.fallback_attempt}`,
					model_ladder: loop.fallback.model_ladder,
				};
				if (ladderEntryNeedsAdvance(manifest, fbEntry, { startAttempt: esc.fallback_attempt })) return true;
			} catch { /* ignore unreadable escalation */ }
		}
	}
	return false;
}

/** Compute the expected successor instance ID for the next ladder attempt. */
export const nextLadderSuccessorInstanceId = (rootInstanceId: string, nextAttempt: number): string =>
	successorInstanceForAttempt(rootInstanceId, nextAttempt);

export { totalLadderTries };
