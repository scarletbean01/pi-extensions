/**
 * Shared leaf resolver answering "which instance and attempt speaks for this node?"
 * Free of imports from `contracts.ts`, `handoff.ts`, `node-admission.ts`, or `ladder-state.ts`
 * so every reader in `bootstrap/` can share one source of truth without import cycles.
 */
import { join } from "node:path";
import {
	isRecord, parseWorkerConfig, pathEntryExists, readRegularJsonNoSymlink,
	type WorkerConfig,
} from "./session-store.ts";
import { readNodeSuccessions, type SuccessionRecord } from "./succession-store.ts";

export const LADDER_FINAL_VERSION = 1;

export interface LadderFinalRecord {
	version: typeof LADDER_FINAL_VERSION;
	run_id: string;
	node_id: string;
	root_instance_id: string;
	final_outcome: "success" | "partial" | "failure" | "exhausted" | "cancelled" | "blocked";
	last_attempt: number;
	last_instance_id: string;
	last_attempt_id: string;
	last_key: string;
	last_model: string;
	last_rung_index: number;
	last_try_in_rung: number;
	last_partial_stands?: boolean;
	capped_by?: string;
	/** True when the ladder ended because every rung, or the last remaining rung, was skipped as unreachable. */
	ended_unreachable?: boolean;
	/** Models whose rungs were skipped as unreachable, ordered by rung index. */
	unreachable_models?: string[];
	reason: string;
	finalized_at: string;
}

export const ladderFinalPath = (sessionDir: string, rootInstanceId: string): string =>
	join(sessionDir, `${rootInstanceId}.ladder-final.json`);

/** Read `<root>.config.json` when present (used for ladder checks, dependencies, and upstream prompt recovery). */
export function readRootWorkerConfigSafe(sessionDir: string, rootInstanceId: string): WorkerConfig | undefined {
	try {
		const cfgPath = join(sessionDir, `${rootInstanceId}.config.json`);
		if (!pathEntryExists(cfgPath)) return undefined;
		return parseWorkerConfig(readRegularJsonNoSymlink<unknown>(cfgPath, "root worker config"));
	} catch {
		return undefined;
	}
}

export function readLadderFinal(sessionDir: string, runId: string, rootInstanceId: string): LadderFinalRecord | undefined {
	const path = ladderFinalPath(sessionDir, rootInstanceId);
	if (!pathEntryExists(path)) return undefined;
	const raw = readRegularJsonNoSymlink<unknown>(path, "ladder final record");
	if (!isRecord(raw) || raw.version !== LADDER_FINAL_VERSION ||
		raw.run_id !== runId || raw.root_instance_id !== rootInstanceId ||
		typeof raw.node_id !== "string" || !raw.node_id ||
		!["success", "partial", "failure", "exhausted", "cancelled", "blocked"].includes(raw.final_outcome as string) ||
		typeof raw.last_attempt !== "number" || !Number.isSafeInteger(raw.last_attempt) || raw.last_attempt < 1 ||
		typeof raw.last_instance_id !== "string" || !raw.last_instance_id ||
		typeof raw.last_attempt_id !== "string" || !raw.last_attempt_id ||
		typeof raw.last_key !== "string" || !raw.last_key ||
		typeof raw.last_model !== "string" || !raw.last_model ||
		typeof raw.reason !== "string" || typeof raw.finalized_at !== "string" ||
		(raw.ended_unreachable !== undefined && typeof raw.ended_unreachable !== "boolean") ||
		(raw.unreachable_models !== undefined && (!Array.isArray(raw.unreachable_models) || !raw.unreachable_models.every(m => typeof m === "string" && m.length > 0)))) {
		throw new Error(`Invalid ladder final record for ${rootInstanceId}`);
	}
	return raw as unknown as LadderFinalRecord;
}

export type LadderNodeSpeaker =
	| { state: "not_ladder" }
	| { state: "waiting"; active_instance_id: string; active_attempt_id?: string; chain: SuccessionRecord[] }
	| { state: "done"; final: LadderFinalRecord; chain: SuccessionRecord[] };

/**
 * Single unified helper answering "which instance and attempt speaks for this node?"
 * Used across admission, joins, command/delegate runners, `bootstrap_read_input`, progress
 * tracking, automatic cleanup, handoff inspection, and successor prompts.
 */
export function resolveLadderNodeSpeaker(
	sessionDir: string,
	runId: string,
	rootInstanceId: string,
): LadderNodeSpeaker {
	const rootCfg = readRootWorkerConfigSafe(sessionDir, rootInstanceId);
	if (!rootCfg?.model_ladder?.length) return { state: "not_ladder" };
	let chain: SuccessionRecord[] = [];
	try {
		chain = readNodeSuccessions(sessionDir, runId, rootInstanceId);
	} catch {
		return { state: "waiting", active_instance_id: rootInstanceId, chain: [] };
	}
	try {
		const final = readLadderFinal(sessionDir, runId, rootInstanceId);
		if (final) return { state: "done", final, chain };
	} catch {
		return {
			state: "waiting",
			active_instance_id: chain.at(-1)?.successor_instance_id ?? rootInstanceId,
			active_attempt_id: chain.at(-1)?.successor_attempt_id,
			chain,
		};
	}
	const latest = chain.at(-1);
	return {
		state: "waiting",
		active_instance_id: latest?.successor_instance_id ?? rootInstanceId,
		active_attempt_id: latest?.successor_attempt_id,
		chain,
	};
}

const attemptNumOf = (id?: string): number => Number(id?.split(".").at(-1) ?? 1);

/** Return the root instance ID if `instanceId` is a ladder succession instance of some root in `sessionDir`, else `instanceId`. */
export function resolveLadderRootInstance(
	sessionDir: string,
	runId: string,
	instanceId: string,
): string {
	// Fast path: if `<instanceId>` has no `-s<N>` suffix, it cannot be a succession instance.
	const m = /^(.*)-s[1-9]\d*$/.exec(instanceId);
	if (!m) return instanceId;
	const candidateRoot = m[1]!;
	try {
		const chain = readNodeSuccessions(sessionDir, runId, candidateRoot);
		if (chain.some(rec => rec.successor_instance_id === instanceId)) return candidateRoot;
	} catch { /* ignore unreadable chain */ }
	return instanceId;
}

/**
 * Resolve a builder root instance + 1-based attempt number to the actual instance/attempt/result key
 * that ran (or runs) that attempt, accounting for node-failure/ladder succession segments.
 * For non-ladder runs (no succession chain), returns `<root>.<attempt>` (or `<root>` without a review plan).
 */
export function resolveBuilderAttemptRecord(
	sessionDir: string,
	runId: string,
	builderRootInstance: string,
	attempt: number,
	hasReviewPlan: boolean,
): { instance_id: string; attempt_id: string; key: string } {
	if (!hasReviewPlan) {
		return { instance_id: builderRootInstance, attempt_id: builderRootInstance, key: builderRootInstance };
	}
	if (attempt <= 1) {
		const id = `${builderRootInstance}.${attempt}`;
		return { instance_id: builderRootInstance, attempt_id: id, key: id };
	}
	let chain: SuccessionRecord[] = [];
	try {
		chain = readNodeSuccessions(sessionDir, runId, builderRootInstance);
	} catch {
		const id = `${builderRootInstance}.${attempt}`;
		return { instance_id: builderRootInstance, attempt_id: id, key: id };
	}
	if (chain.length === 0) {
		const id = `${builderRootInstance}.${attempt}`;
		return { instance_id: builderRootInstance, attempt_id: id, key: id };
	}
	let instanceId = builderRootInstance;
	for (let i = 0; i < chain.length; i++) {
		const rec = chain[i]!;
		const prevEnd = attemptNumOf(rec.predecessor_attempt_id);
		if (attempt <= prevEnd) {
			const id = `${instanceId}.${attempt}`;
			return { instance_id: instanceId, attempt_id: id, key: id };
		}
		instanceId = rec.successor_instance_id;
	}
	const id = `${instanceId}.${attempt}`;
	return { instance_id: instanceId, attempt_id: id, key: id };
}

/** Return the active (latest) instance ID in a builder's succession chain (or the root instance itself). */
export function activeBuilderSpeakerInstance(
	sessionDir: string,
	runId: string,
	builderRootInstance: string,
): string {
	try {
		const chain = readNodeSuccessions(sessionDir, runId, builderRootInstance);
		return chain.at(-1)?.successor_instance_id ?? builderRootInstance;
	} catch {
		return builderRootInstance;
	}
}
