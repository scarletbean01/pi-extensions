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
import { handoffClaimPath } from "./handoff.ts";
import { readModelFailureCause, type ModelFailureCause } from "./model-failure.ts";
import {
	classifyAttemptOutcome, decideLadderStep, slotForNextAttempt, totalLadderTries,
	type LadderAttemptRecord, type LadderNextStep,
} from "./model-ladder.ts";
import type { ResolvedModelRung } from "./model-utils.ts";
import { ownershipPath } from "./ownership.ts";
import { reviewBudgetSummary, type ReviewPlan } from "./review-loop.ts";
import {
	atomicJson, dispositionPath, errorMessage, inboundEdgesOf, isRecord, parseCompletion, parseDisposition,
	parseWorkerConfig, parseWorkerReady, pathEntryExists, processAlive, publishExclusive,
	readJson, readRegularJsonNoSymlink, readyPath, resultPath,
	type AgentLaunch, type BootstrapManifest, type CompletionExpectation, type WorkerConfig,
} from "./session-store.ts";
import {
	interruptedSuccessionReason, isLaunchOwnerAlive, readNodeSuccessions, successionOutcomeKey,
	successionRootInstances, successorInstanceForAttempt, type BoundSuccessionSpec, type SuccessionRecord,
} from "./succession-store.ts";
import {
	LADDER_FINAL_VERSION, ladderFinalPath, readLadderFinal, readRootWorkerConfigSafe,
	resolveLadderNodeSpeaker, type LadderFinalRecord, type LadderNodeSpeaker,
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
			version: version ?? rootCfg.version,
			runLockHeld: isLaunchOwnerAlive(sessionDir, rootInstanceId),
		});
		if (collected.has_stopped_for_attention || collected.root_blocked || collected.cancelled) return false;
		// Defer only while waiting for the dispatcher to start or finalize an attempt.
		if (!collected.pending) return true;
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

/**
 * Reconstruct a ladder node's durable attempt history from root attempt 1
 * plus its node-failure succession chain.
 */
export function collectLadderAttempts(params: {
	sessionDir: string;
	runId: string;
	nodeId: string;
	personaName: string;
	rootInstanceId: string;
	ladder: readonly ResolvedModelRung[];
	hasReviewPlan: boolean;
	version?: number;
	runLockHeld?: boolean;
}): LadderCollectedState {
	const { sessionDir, runId, nodeId, personaName, rootInstanceId, ladder, hasReviewPlan, version, runLockHeld = false } = params;
	const rootKey = hasReviewPlan ? `${rootInstanceId}.1` : rootInstanceId;
	const finalRecord = readLadderFinal(sessionDir, runId, rootInstanceId);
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

		if (succRec) {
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
				const writeScopeBlocked = comp.handoff_suppression === "write_scope";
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
				if (!succRec && (disp.state === "blocked" || disp.state === "skipped")) {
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

		const errInfo = readErrorFileInfo(errFile) ?? (bareErrFile ? readErrorFileInfo(bareErrFile) : undefined);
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

		if (succRec?.phase === "failed") {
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

	const rootAttemptId = `${rootInstanceId}.1`;
	const rootStatus = pushAttempt(1, rootInstanceId, rootAttemptId, rootKey, ladder[0]?.model, ladder[0]?.thinking);
	let chain: SuccessionRecord[] = [];
	try {
		chain = readNodeSuccessions(sessionDir, runId, rootInstanceId);
	} catch (error) {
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

	let latestDone = rootStatus.done;
	let waitingHuman = rootStatus.waitingHuman;
	let cancelled = rootStatus.operatorCancelled;
	for (const rec of chain) {
		const succKey = successionOutcomeKey(rec, hasReviewPlan);
		const attemptNum = rec.sequence + 1;
		const status = pushAttempt(attemptNum, rec.successor_instance_id, rec.successor_attempt_id, succKey, rec.successor_model, undefined, rec);
		latestDone = status.done;
		waitingHuman = status.waitingHuman;
		cancelled = cancelled || status.operatorCancelled;
	}

	const hasStopped = attempts.some(att => att.outcome === "stopped_for_attention");
	const everAdmitted = chain.length > 0 || rootWasAdmitted(sessionDir, rootInstanceId, rootKey);

	return {
		attempts,
		pending: !latestDone,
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
	const collected = collectLadderAttempts({
		sessionDir: cfg.session_dir,
		runId: cfg.task_id,
		nodeId: cfg.node_id,
		personaName: cfg.persona_name,
		rootInstanceId,
		ladder: cfg.model_ladder,
		hasReviewPlan,
		version: cfg.version,
		runLockHeld: true,
	});
	// Ensure the just-completed attempt is represented even if its file wasn't flushed to the expected slot yet.
	const existing = collected.attempts.find(a => a.instance_id === cfg.instance_id);
	if (!existing) {
		const slot = slotForNextAttempt(cfg.model_ladder, collected.attempts) ?? {
			rung_index: Math.max(0, cfg.model_ladder.length - 1),
			try_in_rung: cfg.model_ladder[Math.max(0, cfg.model_ladder.length - 1)]?.tries ?? 1,
			rung: cfg.model_ladder[Math.max(0, cfg.model_ladder.length - 1)]!,
		};
		collected.attempts.push({
			attempt: (cfg.succession?.sequence ?? 0) + 1,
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
	const { remaining, cap_label } = workerRunAttemptBudgetInfo(cfg);
	return decideLadderStep({
		ladder: cfg.model_ladder,
		attempts: collected.attempts,
		remaining_run_budget: remaining,
		cap_label,
	});
}

/** Whether a manifest entry's ladder still has work to advance (commit next succession or finalize). */
export function ladderEntryNeedsAdvance(manifest: BootstrapManifest, entry: AgentLaunch): boolean {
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
			version: manifest.version,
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
		const { remaining, cap_label } = runAttemptBudgetInfo(manifest);
		const step = decideLadderStep({
			ladder: entry.model_ladder,
			attempts: collected.attempts,
			remaining_run_budget: remaining,
			cap_label,
		});
		return step.action !== "needs_attention";
	} catch {
		return false;
	}
}

export function needsAnyLadderAdvance(manifest: BootstrapManifest): boolean {
	if (manifest.session_dir_removed || manifest.status !== "applied") return false;
	return manifest.pane_manifest.some(entry => ladderEntryNeedsAdvance(manifest, entry));
}

/** Compute the expected successor instance ID for the next ladder attempt. */
export const nextLadderSuccessorInstanceId = (rootInstanceId: string, nextAttempt: number): string =>
	successorInstanceForAttempt(rootInstanceId, nextAttempt);

export { totalLadderTries };
