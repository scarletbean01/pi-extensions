/**
 * Read-only telemetry projection seam shared by `/factory inspect` and the web viewer.
 *
 * Architectural boundary:
 * - Reads only verified factory records and passive durable run artifacts (`manifest.json`, `upstream-index.json`).
 * - Never calls `waitForStatus`, repair-capable `status()`, recovery, or cleanup paths.
 * - Never opens writable SQLite connections or alters admission, routing, or settlement.
 * - Missing or damaged evidence is strictly report-only (`node_counts_error` / typed unavailability).
 */
import { join } from "node:path";
import { deriveNodeAttemptCountsFromIndex, readValidatedUpstreamIndex, upstreamIndexPath, type NodeAttemptCount, type UpstreamIndex, type UpstreamIndexEntry, type VerificationSummary } from "../bootstrap/contracts.ts";
import { INPUT_OUTCOME_KINDS, isInputFinal, isInputOutcomeEligible, type InputOutcomeKind, type StoredInputOutcome } from "../bootstrap/factory-records.ts";
import { readSafeLadderEvidence } from "../bootstrap/ladder-exhaustion.ts";
import { resolveLadderAttemptRecord } from "../bootstrap/ladder-speaker.ts";
import { skippedLadderRungs, type LadderAttemptRecord } from "../bootstrap/model-ladder.ts";
import type { ResolvedModelRung } from "../bootstrap/model-utils.ts";
import { attemptKey, attemptNumber, escalationPath, readEscalation, readFinalization, reviewLoopFor, reviewVerdict, type ReviewLoop } from "../bootstrap/review-loop.ts";
import { dispositionPath, errorMessage, expectationFor, isLexicallyContainedPath, parseCompletion, parseManifest, pathEntryExists, readRegularJsonNoSymlink, readyPath, resultPath, type AgentLaunch, type BootstrapManifest, type CompletionExpectation, type WorkerCompletion } from "../bootstrap/session-store.ts";
import { successionRecordPath } from "../bootstrap/succession-store.ts";
import { readSteeringRecords, type SteeringProjection } from "../bootstrap/steering.ts";
import { readCompletionUsage } from "../bootstrap/usage.ts";

export function deriveAttemptNodeCounts(params: {
	taskId: string;
	sessionDir: string;
	manifest?: Pick<BootstrapManifest, "version" | "status" | "session_dir_removed" | "pane_manifest">;
	requirePresent: boolean;
}): { node_counts?: NodeAttemptCount[]; node_counts_error?: string } {
	const { taskId, sessionDir, manifest, requirePresent } = params;
	if (manifest?.version === 1 || manifest?.session_dir_removed) return {};
	let resolvedManifest = manifest;
	if (!resolvedManifest) {
		const mPath = join(sessionDir, "manifest.json");
		try {
			if (!pathEntryExists(mPath)) {
				if (!pathEntryExists(upstreamIndexPath(sessionDir))) return {};
				return { node_counts_error: `upstream-index.json exists for ${taskId} without a readable run manifest` };
			}
			resolvedManifest = parseManifest(readRegularJsonNoSymlink<unknown>(mPath, "run manifest.json"), taskId);
		} catch (error) {
			return { node_counts_error: `Unable to read run manifest for node counts (${taskId}): ${errorMessage(error)}` };
		}
		if (resolvedManifest.version === 1 || resolvedManifest.session_dir_removed) return {};
	}
	try {
		const index = readValidatedUpstreamIndex(sessionDir, taskId, resolvedManifest.pane_manifest);
		if (!index) {
			if (requirePresent && (resolvedManifest.status === "applied" || resolvedManifest.status === "cleaned")) {
				return { node_counts_error: `Missing upstream-index.json for released run ${taskId}` };
			}
			return {};
		}
		return { node_counts: deriveNodeAttemptCountsFromIndex(index, resolvedManifest.pane_manifest) };
	} catch (error) {
		return { node_counts_error: `Unusable upstream-index.json for ${taskId}: ${errorMessage(error)}` };
	}
}

export interface TelemetryAttemptSource {
	attempt_id: string;
	task_id: string;
	canonical_checkout: string;
	release_authorized: boolean;
	state: string;
	manifest?: Pick<BootstrapManifest, "version" | "status" | "session_dir_removed" | "pane_manifest">;
}

export interface TelemetryAttemptProjection {
	attempt_id: string;
	task_id: string;
	node_counts?: NodeAttemptCount[];
	node_counts_error?: string;
}

export interface TelemetryProjection {
	readonly report_only: true;
	readonly status: "reserved";
	readonly attempts: TelemetryAttemptProjection[];
}

/**
 * Reserved read-only projection seam for cross-run telemetry rollups (P2).
 * Accepts already-verified factory attempt metadata and passive manifest summaries,
 * never calling `waitForStatus` or any repair-capable lifecycle path.
 */
export function projectFactoryTelemetry(attempts: readonly TelemetryAttemptSource[]): TelemetryProjection {
	const projected = attempts.map((attempt): TelemetryAttemptProjection => {
		if (!attempt.release_authorized) {
			return { attempt_id: attempt.attempt_id, task_id: attempt.task_id };
		}
		const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
		const counts = deriveAttemptNodeCounts({
			taskId: attempt.task_id,
			sessionDir,
			manifest: attempt.manifest,
			requirePresent: Boolean(attempt.manifest && !attempt.manifest.session_dir_removed && attempt.state !== "cleared"),
		});
		return {
			attempt_id: attempt.attempt_id,
			task_id: attempt.task_id,
			...(counts.node_counts ? { node_counts: counts.node_counts } : {}),
			...(counts.node_counts_error ? { node_counts_error: counts.node_counts_error } : {}),
		};
	});
	return {
		report_only: true,
		status: "reserved",
		attempts: projected,
	};
}

/**
 * Typed unavailability reasons for P2 telemetry metrics.
 * Covers both store-only metrics and run-evidence metrics (session dirs, manifests, upstream index, results, steering).
 */
export type MetricUnavailableReason =
	| "missing_timestamp"
	| "invalid_timestamp"
	| "negative_duration"
	| "not_released"
	| "not_settled"
	| "discarded"
	| "superseded"
	| "evidence_unavailable"
	| "uncertain"
	| "session_dir_removed"
	| "missing_manifest"
	| "corrupt_manifest"
	| "missing_upstream_index"
	| "corrupt_upstream_index"
	| "missing_result_file"
	| "corrupt_result_file"
	| "corrupt_steering_evidence";

export type MetricTier = "store_only" | "run_evidence";

export type MetricSampleUnit = "inputs" | "runs" | "holds" | "checks";

export interface TelemetryMetric<T> {
	readonly id: string;
	readonly label: string;
	readonly tier: MetricTier;
	readonly available: boolean;
	readonly status: "available" | "evidence_unavailable";
	readonly value: T | null;
	readonly sample_size: number;
	readonly sample_unit: MetricSampleUnit;
	readonly unavailable_count: number;
	readonly unavailable_by_reason: Partial<Record<MetricUnavailableReason, number>>;
}

export interface OutcomeCoverage {
	readonly available: boolean;
	readonly settled_count: number;
	readonly with_outcome_count: number | null;
	readonly label: string;
}

export interface FactoryMetricsOutcomeEntry {
	readonly input_id: string;
	readonly current: StoredInputOutcome;
	readonly history_count: number;
	readonly history: readonly StoredInputOutcome[];
}

export interface OutcomeSummary {
	readonly available: boolean;
	readonly error?: string;
	readonly settled_count: number;
	readonly cleared_count: number;
	readonly with_outcome_count: number | null;
	readonly unrecorded_count: number | null;
	readonly coverage_label: string;
	readonly by_kind: Record<InputOutcomeKind, number>;
	readonly records: readonly FactoryMetricsOutcomeEntry[];
}

export type TokenUnavailableReason =
	| "pre_ledger_version"
	| "usage_not_recorded"
	| MetricUnavailableReason;

export interface TokenLedgerSummary {
	readonly tier: "run_evidence";
	readonly available: boolean;
	readonly status: "available" | "evidence_unavailable";
	readonly totals: {
		readonly input: number;
		readonly cache_read: number;
		readonly cache_write: number;
		readonly output: number;
	} | null;
	readonly recorded_attempts: number;
	/** Per node completion count from readable run indexes (e.g. `pre_ledger_version`, `usage_not_recorded`, unreadable result file). */
	readonly usage_unavailable_count: number;
	readonly usage_unavailable_by_reason: Partial<Record<TokenUnavailableReason, number>>;
	/**
	 * Per factory attempt (run) count where the run index could not be read (including mid-loop index corruption).
	 * Excludes `not_released` and `superseded` attempts, which never ran and had no agent usage.
	 */
	readonly runs_without_evidence_count: number;
	readonly runs_without_evidence_by_reason: Partial<Record<MetricUnavailableReason, number>>;
	readonly command_nodes_skipped: number;
	readonly models: readonly string[];
}

export interface ModelLadderModelStats {
	readonly model: string;
	readonly nodes_finished: number;
	readonly nodes_passed_up: number;
	readonly times_unavailable: number;
	readonly persona_fallbacks: number;
}

export interface ModelLadderMetricsSummary {
	readonly tier: "run_evidence";
	readonly available: boolean;
	readonly status: "available" | "evidence_unavailable" | "not_applicable";
	readonly total_nodes_finished: number;
	readonly total_nodes_passed_up: number;
	readonly total_times_unavailable: number;
	readonly total_persona_fallbacks: number;
	readonly by_model: readonly ModelLadderModelStats[];
	readonly unavailable_nodes_count: number;
	readonly unavailable_nodes_by_reason: Partial<Record<MetricUnavailableReason, number>>;
	readonly runs_without_evidence_count: number;
	readonly runs_without_evidence_by_reason: Partial<Record<MetricUnavailableReason, number>>;
}

export interface RateMetric extends TelemetryMetric<number> {
	readonly kind: "rate";
	readonly numerator: number;
	readonly denominator: number;
	readonly outcome_coverage?: OutcomeCoverage;
}

export interface DurationSummary {
	readonly unit: "ms";
	readonly mean_ms: number;
	readonly min_ms: number;
	readonly max_ms: number;
	readonly total_ms: number;
}

export interface DurationMetric extends TelemetryMetric<DurationSummary> {
	readonly kind: "duration";
}

export type BlockedHeadKind =
	| "factory_held"
	| "checkout_held"
	| "stopped"
	| "unmanaged"
	| "preflight"
	| "compatibility"
	| "ceiling"
	| "uncertain";

export interface BlockedHeadBucket extends DurationMetric {
	readonly blocking_kind: BlockedHeadKind;
}

export interface BlockedHeadMetric extends DurationMetric {
	readonly by_kind: Record<string, BlockedHeadBucket>;
}

export interface RollbackVersionBucket extends TelemetryMetric<number> {
	readonly kind: "rollbacks";
	readonly bound_version: string;
	readonly total_rollbacks: number;
	readonly run_count: number;
}

export interface RollbacksByVersionMetric extends TelemetryMetric<number> {
	readonly kind: "rollbacks";
	readonly total_rollbacks: number;
	readonly run_count: number;
	readonly by_version: Record<string, RollbackVersionBucket>;
	readonly outcome_coverage?: OutcomeCoverage;
}

export interface HumanInterventionMetric extends RateMetric {
	readonly steering_note_count: number;
	readonly direction_request_count: number;
}

/** Structural input for read-only store-only metrics (matches `Inspection` without importing storage/operations). */
export interface FactoryMetricsInputSource {
	readonly input_id: string;
	readonly accepted_at: string;
	readonly disposition: string;
	readonly has_pending_restart?: boolean;
}

export interface FactoryMetricsAttemptSource {
	readonly attempt_id: string;
	readonly input_id: string;
	readonly task_id?: string;
	readonly canonical_checkout?: string;
	readonly bound_version?: string;
	readonly state: string;
	readonly release_authorized: boolean;
	readonly release_authorized_at: string | null;
	readonly created_at: string;
	readonly updated_at: string;
	readonly uncertainty?: readonly string[];
	readonly run?: {
		readonly status?: string;
		readonly phase?: string;
		readonly session_dir_removed?: boolean;
	};
	readonly settlement?: {
		readonly settled_at?: string;
		readonly released_holds?: {
			readonly factory_held_at?: string;
			readonly checkout_held_at?: string;
		};
	};
	readonly clearance?: {
		readonly cleared_at?: string;
		readonly released_holds?: {
			readonly factory_held_at?: string;
			readonly checkout_held_at?: string;
		};
	};
}

export interface FactoryMetricsSteeringRunSource {
	readonly task_id: string;
	readonly attempt_id: string;
	readonly steering: SteeringProjection;
}

export interface FactoryMetricsRequestSource {
	readonly request_id: string;
	readonly attempt_id?: string;
	readonly exhaustion?: unknown;
	readonly reconciliation?: string;
}

export interface FactoryMetricsSource {
	readonly factory: {
		readonly factory_id: string;
		readonly name: string;
	};
	readonly deleted?: boolean;
	readonly queue: readonly FactoryMetricsInputSource[];
	readonly attempts: readonly FactoryMetricsAttemptSource[];
	readonly capacity: {
		readonly blocking_hold?: {
			readonly scope: "factory" | "checkout" | "both";
			readonly state?: string;
			readonly factory_id?: string;
			readonly input_id?: string;
			readonly held_at: string;
		};
	};
	readonly head_status: {
		readonly eligible: boolean;
		readonly blocking_kind?: string;
	};
	readonly requests?: readonly FactoryMetricsRequestSource[];
	readonly request_evidence_error?: string;
	readonly steering_runs?: readonly FactoryMetricsSteeringRunSource[];
	readonly outcomes?: readonly FactoryMetricsOutcomeEntry[];
	readonly outcome_evidence_error?: string;
}

export interface CycleTimePoint {
	readonly input_id: string;
	/** Terminal settlement or clearance time of the input's latest terminal attempt. */
	readonly settled_at: string;
	readonly duration_ms: number;
}

export interface FactoryMetricsProjection {
	readonly report_only: true;
	readonly schema_version: 1;
	readonly factory_id: string;
	readonly factory_name: string;
	readonly generated_at: string;
	readonly deleted?: boolean;
	readonly outcomes: OutcomeSummary;
	readonly token_ledger: TokenLedgerSummary;
	readonly model_ladder: ModelLadderMetricsSummary;
	/** One point per input with a usable cycle time (the same samples as `metrics.cycle_time`), oldest settlement first. */
	readonly cycle_time_series: readonly CycleTimePoint[];
	readonly metrics: {
		readonly queue_wait: DurationMetric;
		readonly cycle_time: DurationMetric;
		readonly blocked_head_time: BlockedHeadMetric;
		readonly exhaustion_rate: RateMetric;
		readonly operator_clearance_rate: RateMetric;
		readonly first_pass_approval_rate: RateMetric;
		readonly rollbacks_per_bound_version: RollbacksByVersionMetric;
		readonly check_and_command_failure_rate: RateMetric;
		readonly human_intervention_rate: HumanInterventionMetric;
	};
}

const KNOWN_BLOCKED_HEAD_KINDS = new Set<string>([
	"factory_held",
	"checkout_held",
	"stopped",
	"unmanaged",
	"preflight",
	"compatibility",
	"ceiling",
	"uncertain",
]);

function addUnavailable(
	map: Partial<Record<MetricUnavailableReason, number>>,
	reason: MetricUnavailableReason,
	count = 1,
): void {
	if (count <= 0) return;
	map[reason] = (map[reason] ?? 0) + count;
}

function sumUnavailable(map: Partial<Record<MetricUnavailableReason, number>>): number {
	let total = 0;
	for (const count of Object.values(map)) {
		if (typeof count === "number") total += count;
	}
	return total;
}

function parseTimestampMs(raw: string | null | undefined): { ok: true; ms: number } | { ok: false; reason: "missing_timestamp" | "invalid_timestamp" } {
	if (raw === null || raw === undefined || raw.trim() === "") {
		return { ok: false, reason: "missing_timestamp" };
	}
	const ms = Date.parse(raw);
	if (!Number.isFinite(ms)) {
		return { ok: false, reason: "invalid_timestamp" };
	}
	return { ok: true, ms };
}

function computeDuration(startRaw: string | null | undefined, endRaw: string | null | undefined): { ok: true; ms: number } | { ok: false; reason: MetricUnavailableReason } {
	const start = parseTimestampMs(startRaw);
	if (!start.ok) return start;
	const end = parseTimestampMs(endRaw);
	if (!end.ok) return end;
	if (end.ms < start.ms) return { ok: false, reason: "negative_duration" };
	return { ok: true, ms: end.ms - start.ms };
}

function buildDurationMetric(
	id: string,
	label: string,
	tier: MetricTier,
	sampleUnit: MetricSampleUnit,
	samples: readonly number[],
	unavailableByReason: Partial<Record<MetricUnavailableReason, number>>,
): DurationMetric {
	const unavailableCount = sumUnavailable(unavailableByReason);
	if (samples.length === 0) {
		return {
			id,
			label,
			tier,
			kind: "duration",
			available: false,
			status: "evidence_unavailable",
			value: null,
			sample_size: 0,
			sample_unit: sampleUnit,
			unavailable_count: unavailableCount,
			unavailable_by_reason: unavailableByReason,
		};
	}
	let min = samples[0];
	let max = samples[0];
	let total = 0;
	for (const value of samples) {
		if (value < min) min = value;
		if (value > max) max = value;
		total += value;
	}
	return {
		id,
		label,
		tier,
		kind: "duration",
		available: true,
		status: "available",
		value: {
			unit: "ms",
			mean_ms: total / samples.length,
			min_ms: min,
			max_ms: max,
			total_ms: total,
		},
		sample_size: samples.length,
		sample_unit: sampleUnit,
		unavailable_count: unavailableCount,
		unavailable_by_reason: unavailableByReason,
	};
}

function buildRateMetric(
	id: string,
	label: string,
	tier: MetricTier,
	sampleUnit: MetricSampleUnit,
	numerator: number,
	denominator: number,
	unavailableByReason: Partial<Record<MetricUnavailableReason, number>>,
): RateMetric {
	const unavailableCount = sumUnavailable(unavailableByReason);
	if (denominator === 0) {
		return {
			id,
			label,
			tier,
			kind: "rate",
			available: false,
			status: "evidence_unavailable",
			value: null,
			sample_size: 0,
			sample_unit: sampleUnit,
			numerator: 0,
			denominator: 0,
			unavailable_count: unavailableCount,
			unavailable_by_reason: unavailableByReason,
		};
	}
	return {
		id,
		label,
		tier,
		kind: "rate",
		available: true,
		status: "available",
		value: numerator / denominator,
		sample_size: denominator,
		sample_unit: sampleUnit,
		numerator,
		denominator,
		unavailable_count: unavailableCount,
		unavailable_by_reason: unavailableByReason,
	};
}

function isTerminalAttempt(attempt: FactoryMetricsAttemptSource): boolean {
	return attempt.state === "settled"
		|| attempt.state === "cleared"
		|| attempt.clearance !== undefined;
}

function resolveTerminalTimestamp(attempt: FactoryMetricsAttemptSource): string | null | undefined {
	return attempt.settlement?.settled_at ?? attempt.clearance?.cleared_at;
}

function computeOverlapMs(
	holdStartMs: number,
	holdEndMs: number,
	waitingIntervals: readonly { readonly input_id: string; readonly startMs: number; readonly endMs: number }[],
	holdInputId?: string,
): number {
	const clipped: Array<[number, number]> = [];
	for (const w of waitingIntervals) {
		if (holdInputId !== undefined && w.input_id === holdInputId) continue;
		const start = Math.max(holdStartMs, w.startMs);
		const end = Math.min(holdEndMs, w.endMs);
		if (end > start) clipped.push([start, end]);
	}
	if (clipped.length === 0) return 0;
	clipped.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	let total = 0;
	let [curStart, curEnd] = clipped[0];
	for (let i = 1; i < clipped.length; i++) {
		const [nextStart, nextEnd] = clipped[i];
		if (nextStart <= curEnd) {
			if (nextEnd > curEnd) curEnd = nextEnd;
		} else {
			total += curEnd - curStart;
			curStart = nextStart;
			curEnd = nextEnd;
		}
	}
	total += curEnd - curStart;
	return total;
}

function resolveNowIso(now?: Date | string | number): { iso: string; ms: number } {
	if (now instanceof Date) {
		const ms = now.getTime();
		if (Number.isFinite(ms)) return { iso: now.toISOString(), ms };
	} else if (typeof now === "number") {
		if (Number.isFinite(now)) return { iso: new Date(now).toISOString(), ms: now };
	} else if (typeof now === "string") {
		const ms = Date.parse(now);
		if (Number.isFinite(ms)) return { iso: new Date(ms).toISOString(), ms };
	}
	const fallback = Date.now();
	return { iso: new Date(fallback).toISOString(), ms: fallback };
}

type AttemptRunIndexEvidence =
	| { ok: true; sessionDir: string; manifest: BootstrapManifest; index: UpstreamIndex }
	| { ok: false; reason: MetricUnavailableReason };

function completionExpectationForEntry(manifest: BootstrapManifest, entry: UpstreamIndexEntry): CompletionExpectation {
	const node = manifest.pane_manifest.find(item => item.instance_id === entry.instance_id);
	const kind = entry.kind ?? node?.kind;
	return {
		run_id: manifest.task_id,
		instance_id: entry.instance_id,
		node_id: entry.node_id,
		persona_name: entry.persona_name,
		attempt_id: entry.attempt_id,
		...(kind ? { kind } : {}),
		...(node?.command !== undefined ? { command: node.command } : {}),
		...(node?.args !== undefined ? { args: node.args } : {}),
		...(node?.working_directory !== undefined ? { working_directory: node.working_directory } : {}),
		...(manifest.version !== 1 ? { version: manifest.version } : {}),
	};
}

type ResultRead =
	| { ok: true; completion: WorkerCompletion }
	| { ok: false; reason: "missing_result_file" | "corrupt_result_file" };

const VALID_VERIFICATION_RESULTS = new Set<string>(["pass", "fail", "error"]);

function isValidVerificationSummaryArray(value: unknown): value is readonly VerificationSummary[] {
	if (!Array.isArray(value)) return false;
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return false;
		const rec = item as Record<string, unknown>;
		if (typeof rec.result !== "string" || !VALID_VERIFICATION_RESULTS.has(rec.result)) return false;
	}
	return true;
}

function validateUpstreamIndexEvidenceShapes(index: UpstreamIndex): boolean {
	for (const entry of index.entries) {
		if (entry.kind !== undefined && entry.kind !== "agent" && entry.kind !== "command") {
			return false;
		}
		if (entry.verification !== undefined && !isValidVerificationSummaryArray(entry.verification)) {
			return false;
		}
	}
	return true;
}

function readResultFileSafe(
	sessionDir: string,
	manifest: BootstrapManifest,
	entry: UpstreamIndexEntry,
	cache?: Map<string, ResultRead>,
): ResultRead {
	const cacheKey = `${entry.instance_id}:${entry.attempt_id}:${entry.result_path}`;
	const cached = cache?.get(cacheKey);
	if (cached) return cached;
	let result: ResultRead;
	try {
		if (!isLexicallyContainedPath(sessionDir, entry.result_path)) {
			result = { ok: false, reason: "corrupt_result_file" };
		} else if (!pathEntryExists(entry.result_path)) {
			result = { ok: false, reason: "missing_result_file" };
		} else {
			const raw = readRegularJsonNoSymlink<unknown>(entry.result_path, "result file");
			result = { ok: true, completion: parseCompletion(raw, completionExpectationForEntry(manifest, entry)) };
		}
	} catch {
		result = { ok: false, reason: "corrupt_result_file" };
	}
	cache?.set(cacheKey, result);
	return result;
}

function readAttemptManifestEvidence(
	attempt: FactoryMetricsAttemptSource,
): { ok: true; sessionDir: string; manifest: BootstrapManifest } | { ok: false; reason: MetricUnavailableReason } {
	if (attempt.state === "proven_not_released") {
		return { ok: false, reason: "superseded" };
	}
	if (!attempt.release_authorized) {
		return { ok: false, reason: "not_released" };
	}
	if (attempt.uncertainty?.length) {
		return { ok: false, reason: "uncertain" };
	}
	if (attempt.run?.session_dir_removed) {
		return { ok: false, reason: "session_dir_removed" };
	}
	if (!isTerminalAttempt(attempt)) {
		return { ok: false, reason: "not_settled" };
	}
	if (!attempt.task_id || !attempt.canonical_checkout) {
		return { ok: false, reason: "evidence_unavailable" };
	}
	const sessionDir = join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
	try {
		if (!pathEntryExists(sessionDir)) {
			return { ok: false, reason: "session_dir_removed" };
		}
	} catch {
		return { ok: false, reason: "evidence_unavailable" };
	}
	const manifestFile = join(sessionDir, "manifest.json");
	let manifest: BootstrapManifest;
	try {
		if (!pathEntryExists(manifestFile)) {
			return { ok: false, reason: "missing_manifest" };
		}
		manifest = parseManifest(readRegularJsonNoSymlink<unknown>(manifestFile, "run manifest.json"), attempt.task_id);
	} catch {
		return { ok: false, reason: "corrupt_manifest" };
	}
	if (manifest.session_dir_removed) {
		return { ok: false, reason: "session_dir_removed" };
	}
	if (manifest.version === 1) {
		return { ok: false, reason: "evidence_unavailable" };
	}
	return { ok: true, sessionDir, manifest };
}

function readAttemptRunIndexEvidence(attempt: FactoryMetricsAttemptSource): AttemptRunIndexEvidence {
	const manifestEv = readAttemptManifestEvidence(attempt);
	if (!manifestEv.ok) return manifestEv;
	const { sessionDir, manifest } = manifestEv;
	let index: UpstreamIndex | undefined;
	try {
		index = readValidatedUpstreamIndex(sessionDir, attempt.task_id!, manifest.pane_manifest);
	} catch {
		return { ok: false, reason: "corrupt_upstream_index" };
	}
	if (!index) {
		return { ok: false, reason: "missing_upstream_index" };
	}
	if (!validateUpstreamIndexEvidenceShapes(index)) {
		return { ok: false, reason: "corrupt_upstream_index" };
	}
	return { ok: true, sessionDir, manifest, index };
}

interface MutableModelLadderStats {
	nodes_finished: number;
	nodes_passed_up: number;
	times_unavailable: number;
	persona_fallbacks: number;
}

function getOrCreateModelLadderStats(
	byModel: Map<string, MutableModelLadderStats>,
	model: string,
): MutableModelLadderStats {
	let stats = byModel.get(model);
	if (!stats) {
		stats = { nodes_finished: 0, nodes_passed_up: 0, times_unavailable: 0, persona_fallbacks: 0 };
		byModel.set(model, stats);
	}
	return stats;
}

function tallySingleLadderRun(
	ladder: readonly ResolvedModelRung[],
	attempts: readonly LadderAttemptRecord[],
	finalOutcome: string,
	lastModel: string,
	byModel: Map<string, MutableModelLadderStats>,
	countFinish: boolean,
): void {
	const skipped = new Set(skippedLadderRungs(attempts).map(item => item.rung - 1));
	for (const s of skipped) {
		const model = ladder[s]?.model;
		if (model) getOrCreateModelLadderStats(byModel, model).times_unavailable += 1;
	}
	const highestRungRun = attempts.reduce((max, att) => Math.max(max, att.rung_index), -1);
	for (let i = 0; i < ladder.length; i++) {
		if (skipped.has(i)) continue;
		const ranOnRung = attempts.some(att => att.rung_index === i);
		if (ranOnRung && highestRungRun > i) {
			getOrCreateModelLadderStats(byModel, ladder[i]!.model).nodes_passed_up += 1;
		}
	}
	if (countFinish && finalOutcome === "success" && lastModel) {
		getOrCreateModelLadderStats(byModel, lastModel).nodes_finished += 1;
	}
}

function ladderNodeHasAnyArtifact(manifest: BootstrapManifest, entry: AgentLaunch): boolean {
	if (entry.status !== "planned") return true;
	const dir = manifest.session_dir;
	const hasReviewPlan = Boolean(manifest.review_plan);
	const key1 = hasReviewPlan ? `${entry.instance_id}.1` : entry.instance_id;
	return pathEntryExists(join(dir, `${entry.instance_id}.ladder-final.json`))
		|| pathEntryExists(successionRecordPath(dir, entry.instance_id, 1))
		|| pathEntryExists(readyPath(dir, entry.instance_id))
		|| pathEntryExists(join(dir, `${entry.instance_id}.progress.json`))
		|| pathEntryExists(resultPath(dir, key1))
		|| pathEntryExists(dispositionPath(dir, key1))
		|| pathEntryExists(join(dir, `${key1}.error.json`));
}

function collectRunModelLadderStats(
	manifest: BootstrapManifest,
	byModel: Map<string, MutableModelLadderStats>,
	unavailableNodesByReason: Partial<Record<MetricUnavailableReason, number>>,
): { sawAnyLadderOrFallback: boolean } {
	let sawAny = false;
	const dir = manifest.session_dir;
	const escalatedTargets = new Map<string, { loop: ReviewLoop; esc: NonNullable<ReturnType<typeof readEscalation>> }>();

	if (manifest.review_plan) {
		for (const loop of manifest.review_plan.loops) {
			if (!loop.fallback?.instance_id) continue;
			const escP = escalationPath(dir, loop.reviewer);
			if (!pathEntryExists(escP)) continue;
			sawAny = true;
			try {
				const esc = readEscalation(dir, manifest.task_id, loop);
				if (esc) {
					escalatedTargets.set(loop.target, { loop, esc });
				} else {
					addUnavailable(unavailableNodesByReason, "corrupt_result_file");
				}
			} catch {
				addUnavailable(unavailableNodesByReason, "corrupt_result_file");
			}
		}
	}

	for (const entry of manifest.pane_manifest) {
		if (!entry.model_ladder?.length) continue;
		const loop = manifest.review_plan ? reviewLoopFor(manifest.review_plan, entry.instance_id) : undefined;
		const escalated = escalatedTargets.get(entry.instance_id);
		try {
			const ev = readSafeLadderEvidence({ manifest, rootEntry: entry, ladder: entry.model_ladder, loop });
			if (!ev) {
				if (ladderNodeHasAnyArtifact(manifest, entry)) {
					sawAny = true;
					addUnavailable(unavailableNodesByReason, "missing_result_file");
				}
				continue;
			}
			sawAny = true;
			tallySingleLadderRun(
				entry.model_ladder,
				ev.attempts,
				ev.final.final_outcome,
				ev.final.last_model,
				byModel,
				!escalated,
			);
			if (escalated) {
				const fromModel = ev.final.last_model || entry.expected_model;
				if (fromModel) {
					getOrCreateModelLadderStats(byModel, fromModel).persona_fallbacks += 1;
				}
			}
		} catch {
			sawAny = true;
			addUnavailable(unavailableNodesByReason, "corrupt_result_file");
		}
	}

	// Handle escalated review loops: single-model builder fallback trigger + fallback's own run/ladder.
	for (const [targetId, { loop, esc }] of escalatedTargets) {
		const builderEntry = manifest.pane_manifest.find(item => item.instance_id === targetId);
		if (!builderEntry?.model_ladder?.length) {
			const triggerModel = builderEntry?.expected_model;
			if (triggerModel) {
				getOrCreateModelLadderStats(byModel, triggerModel).persona_fallbacks += 1;
			}
		}
		if (loop.fallback?.model_ladder?.length && builderEntry) {
			const fbEntry: AgentLaunch = {
				...builderEntry,
				instance_id: esc.fallback_instance_id,
				persona_name: esc.fallback_persona,
				attempt_id: `${esc.fallback_instance_id}.${esc.fallback_attempt}`,
				model_ladder: loop.fallback.model_ladder,
			};
			try {
				const fbEv = readSafeLadderEvidence({
					manifest,
					rootEntry: fbEntry,
					ladder: loop.fallback.model_ladder,
					loop,
					startAttempt: esc.fallback_attempt,
				});
				if (!fbEv) {
					if (esc.phase === "launching" || esc.phase === "admitted" || esc.phase === "completed" || esc.phase === "failed" || esc.phase === "uncertain") {
						addUnavailable(unavailableNodesByReason, "missing_result_file");
					}
					continue;
				}
				tallySingleLadderRun(
					loop.fallback.model_ladder,
					fbEv.attempts,
					fbEv.final.final_outcome,
					fbEv.final.last_model,
					byModel,
					true,
				);
			} catch {
				addUnavailable(unavailableNodesByReason, "corrupt_result_file");
			}
		} else if (loop.fallback?.instance_id && builderEntry) {
			const fbKey = attemptKey(manifest.review_plan, esc.fallback_instance_id, esc.fallback_attempt);
			const fbResP = resultPath(dir, fbKey);
			const fbDispP = dispositionPath(dir, fbKey);
			if (pathEntryExists(fbResP)) {
				try {
					const fbEntry: AgentLaunch = {
						...builderEntry,
						instance_id: esc.fallback_instance_id,
						persona_name: esc.fallback_persona,
						attempt_id: fbKey,
					};
					const fbComp = parseCompletion(
						readRegularJsonNoSymlink<unknown>(fbResP, `fallback result (${fbKey})`),
						{ ...expectationFor(manifest, fbEntry), attempt_id: fbKey },
					);
					if (fbComp.result.status === "success") {
						const fin = readFinalization(dir, manifest.task_id, loop, loop.reviewer, manifest.topology, manifest.version);
						let approved = false;
						if (fin) {
							const revEntry = manifest.pane_manifest.find(item => item.instance_id === loop.reviewer);
							const revActor = resolveLadderAttemptRecord(dir, manifest.task_id, loop.reviewer, attemptNumber(fin.attempt_id), true);
							const revResP = resultPath(dir, revActor.key);
							const revDispP = dispositionPath(dir, revActor.key);
							if (revEntry && pathEntryExists(revResP)) {
								const revComp = parseCompletion(
									readRegularJsonNoSymlink<unknown>(revResP, `fallback review result (${revActor.key})`),
									{
										...expectationFor(manifest, {
											...revEntry,
											instance_id: revActor.instance_id,
											attempt_id: revActor.attempt_id,
										}),
										attempt_id: revActor.attempt_id,
									},
								);
								approved = reviewVerdict(loop, revComp.result) === "approve";
							} else if (!revEntry || !pathEntryExists(revDispP)) {
								addUnavailable(unavailableNodesByReason, "missing_result_file");
							}
						}
						if (approved) {
							const fbModel = esc.fallback_model ?? fbComp.usage?.model;
							if (fbModel) {
								getOrCreateModelLadderStats(byModel, fbModel).nodes_finished += 1;
							}
						}
					}
				} catch {
					addUnavailable(unavailableNodesByReason, "corrupt_result_file");
				}
			} else if (!pathEntryExists(fbDispP) && (esc.phase === "completed" || esc.phase === "admitted")) {
				addUnavailable(unavailableNodesByReason, "missing_result_file");
			}
		}
	}

	return { sawAnyLadderOrFallback: sawAny };
}

function parseAttemptNumberSafe(attemptId: string): number | undefined {
	const num = attemptNumber(attemptId);
	return Number.isInteger(num) && num >= 1 ? num : undefined;
}

function evaluateFirstPassApproval(
	ev: Extract<AttemptRunIndexEvidence, { ok: true }>,
	resultCache: Map<string, ResultRead>,
): { ok: true; approved: boolean } | { ok: false; reason: MetricUnavailableReason } {
	const { sessionDir, manifest, index } = ev;
	const loops = manifest.review_plan?.loops ?? [];
	if (loops.length > 0) {
		let allApprovedFirstPass = true;
		for (const loop of loops) {
			const reviewerEntries = index.entries.filter(entry => entry.instance_id === loop.reviewer);
			for (const entry of reviewerEntries) {
				if (parseAttemptNumberSafe(entry.attempt_id) === undefined) {
					return { ok: false, reason: "corrupt_upstream_index" };
				}
			}
			const loopEntries = index.entries.filter(
				entry => entry.instance_id === loop.reviewer || loop.members.includes(entry.instance_id),
			);
			let loopHadRetry = false;
			for (const entry of loopEntries) {
				const num = parseAttemptNumberSafe(entry.attempt_id);
				if (num === undefined) return { ok: false, reason: "corrupt_upstream_index" };
				if (num > 1) loopHadRetry = true;
			}
			reviewerEntries.sort((a, b) => attemptNumber(a.attempt_id) - attemptNumber(b.attempt_id));
			const attempt1 = reviewerEntries.find(entry => attemptNumber(entry.attempt_id) === 1);
			if (!attempt1) {
				if (reviewerEntries.length > 0) {
					allApprovedFirstPass = false;
					continue;
				}
				return { ok: false, reason: "not_settled" };
			}
			const readRes = readResultFileSafe(sessionDir, manifest, attempt1, resultCache);
			if (!readRes.ok) return readRes;
			let verdict: "approve" | "reject" | undefined;
			try {
				verdict = reviewVerdict(loop, readRes.completion.result);
			} catch {
				return { ok: false, reason: "corrupt_result_file" };
			}
			if (verdict !== "approve" || loopHadRetry) {
				allApprovedFirstPass = false;
			}
		}
		return { ok: true, approved: allApprovedFirstPass };
	}
	if (index.entries.length === 0) {
		return { ok: false, reason: "not_settled" };
	}
	const counts = deriveNodeAttemptCountsFromIndex(index, manifest.pane_manifest);
	if (counts.some(node => node.rollbacks > 0)) {
		return { ok: true, approved: false };
	}
	if (index.entries.some(entry => entry.status !== "success")) {
		return { ok: true, approved: false };
	}
	return { ok: true, approved: true };
}

function readAttemptSteeringCount(
	attempt: FactoryMetricsAttemptSource,
	steeringByAttempt: Map<string, SteeringProjection>,
	steeringByTask: Map<string, SteeringProjection>,
	indexEv?: AttemptRunIndexEvidence,
): { ok: true; count: number } | { ok: false; reason: MetricUnavailableReason } {
	if (attempt.run?.session_dir_removed) {
		return { ok: false, reason: "session_dir_removed" };
	}
	if (indexEv && !indexEv.ok && indexEv.reason === "session_dir_removed") {
		return { ok: false, reason: "session_dir_removed" };
	}
	const projected = steeringByAttempt.get(attempt.attempt_id)
		?? (attempt.task_id ? steeringByTask.get(attempt.task_id) : undefined);
	if (projected) {
		if (projected.available) return { ok: true, count: projected.total_notes };
		return {
			ok: false,
			reason: projected.unavailable_reason === "session_dir_removed"
				? "session_dir_removed"
				: "corrupt_steering_evidence",
		};
	}
	if (!attempt.task_id || !attempt.canonical_checkout) {
		return { ok: false, reason: "evidence_unavailable" };
	}
	const sessionDir = indexEv?.ok
		? indexEv.sessionDir
		: join(attempt.canonical_checkout, ".pi", "agent-sessions", attempt.task_id);
	try {
		if (!pathEntryExists(sessionDir)) {
			return { ok: false, reason: "session_dir_removed" };
		}
		let runToken: string | undefined = indexEv?.ok ? indexEv.manifest.token : undefined;
		if (!indexEv?.ok) {
			const manifestFile = join(sessionDir, "manifest.json");
			if (pathEntryExists(manifestFile)) {
				const rawManifest = readRegularJsonNoSymlink<unknown>(manifestFile, "run manifest.json");
				if (rawManifest && typeof rawManifest === "object") {
					const obj = rawManifest as Record<string, unknown>;
					if (obj.session_dir_removed === true) {
						return { ok: false, reason: "session_dir_removed" };
					}
					if (typeof obj.token === "string" && obj.token.length > 0) {
						runToken = obj.token;
					}
				}
			}
		}
		const records = readSteeringRecords(sessionDir, {
			task_id: attempt.task_id,
			...(runToken !== undefined ? { run_token: runToken } : {}),
		});
		return { ok: true, count: records.notes.length };
	} catch {
		return { ok: false, reason: "corrupt_steering_evidence" };
	}
}

function buildRollbackMetric(
	id: string,
	label: string,
	totalRollbacks: number,
	runCount: number,
	unavailableByReason: Partial<Record<MetricUnavailableReason, number>>,
): Omit<RollbackVersionBucket, "bound_version"> {
	const unavailableCount = sumUnavailable(unavailableByReason);
	if (runCount === 0) {
		return {
			id,
			label,
			tier: "run_evidence",
			kind: "rollbacks",
			available: false,
			status: "evidence_unavailable",
			value: null,
			sample_size: 0,
			sample_unit: "runs",
			total_rollbacks: 0,
			run_count: 0,
			unavailable_count: unavailableCount,
			unavailable_by_reason: unavailableByReason,
		};
	}
	return {
		id,
		label,
		tier: "run_evidence",
		kind: "rollbacks",
		available: true,
		status: "available",
		value: totalRollbacks / runCount,
		sample_size: runCount,
		sample_unit: "runs",
		total_rollbacks: totalRollbacks,
		run_count: runCount,
		unavailable_count: unavailableCount,
		unavailable_by_reason: unavailableByReason,
	};
}

/**
 * Pure, read-only projection of store-only factory metrics.
 * Accepts already-verified factory inspection data without opening SQLite or calling any repair-capable status path.
 */
export function projectFactoryMetrics(
	source: FactoryMetricsSource,
	options?: { now?: Date | string | number },
): FactoryMetricsProjection {
	const { iso: generatedAt, ms: generatedAtMs } = resolveNowIso(options?.now);

	const attemptsByInput = new Map<string, FactoryMetricsAttemptSource[]>();
	for (const attempt of source.attempts) {
		const list = attemptsByInput.get(attempt.input_id);
		if (list) list.push(attempt);
		else attemptsByInput.set(attempt.input_id, [attempt]);
	}

	// Attempts arrive in stored attempt order (created_at ASC, rowid ASC), which is clamped monotonic at launch.
	// Select the first released and last terminal attempts by that stored order rather than raw clock timestamps.
	const earliestReleaseMsByInput = new Map<string, number>();
	const inputsWithUnparsableRelease = new Set<string>();
	for (const [inputId, attempts] of attemptsByInput) {
		const firstReleased = attempts.find(a => a.release_authorized);
		if (!firstReleased) continue;
		const parsed = parseTimestampMs(firstReleased.release_authorized_at);
		if (parsed.ok) earliestReleaseMsByInput.set(inputId, parsed.ms);
		else inputsWithUnparsableRelease.add(inputId);
	}

	const findLatestTerminalAttempt = (attempts: readonly FactoryMetricsAttemptSource[]): FactoryMetricsAttemptSource | undefined => {
		for (let i = attempts.length - 1; i >= 0; i--) {
			if (isTerminalAttempt(attempts[i])) return attempts[i];
		}
		return undefined;
	};

	// Waiting intervals for blocked-head overlap calculation (excludes discarded inputs and corrupt release timestamps).
	const waitingIntervals: Array<{ input_id: string; startMs: number; endMs: number }> = [];
	for (const input of source.queue) {
		if (input.disposition === "discarded") continue;
		if (inputsWithUnparsableRelease.has(input.input_id)) continue;
		const start = parseTimestampMs(input.accepted_at);
		if (!start.ok) continue;
		const releaseMs = earliestReleaseMsByInput.get(input.input_id);
		const endMs = releaseMs ?? generatedAtMs;
		if (endMs > start.ms) {
			waitingIntervals.push({ input_id: input.input_id, startMs: start.ms, endMs });
		}
		if (input.has_pending_restart && releaseMs !== undefined) {
			const latestTerminal = findLatestTerminalAttempt(attemptsByInput.get(input.input_id) ?? []);
			const restartStart = latestTerminal ? parseTimestampMs(resolveTerminalTimestamp(latestTerminal)) : undefined;
			if (restartStart?.ok && generatedAtMs > restartStart.ms) {
				waitingIntervals.push({ input_id: input.input_id, startMs: restartStart.ms, endMs: generatedAtMs });
			}
		}
	}

	// 1. Queue wait: input.accepted_at -> first released attempt.release_authorized_at (by stored attempt order)
	const queueWaitSamples: number[] = [];
	const queueWaitUnavailable: Partial<Record<MetricUnavailableReason, number>> = {};
	for (const input of source.queue) {
		const attempts = attemptsByInput.get(input.input_id) ?? [];
		const firstReleased = attempts.find(a => a.release_authorized);
		if (!firstReleased) {
			addUnavailable(queueWaitUnavailable, input.disposition === "discarded" ? "discarded" : "not_released");
			continue;
		}
		const duration = computeDuration(input.accepted_at, firstReleased.release_authorized_at);
		if (duration.ok) queueWaitSamples.push(duration.ms);
		else addUnavailable(queueWaitUnavailable, duration.reason);
	}
	const queueWait = buildDurationMetric(
		"queue_wait",
		"Queue wait",
		"store_only",
		"inputs",
		queueWaitSamples,
		queueWaitUnavailable,
	);

	// 2. Cycle time: input.accepted_at -> final terminal attempt settlement.settled_at / clearance.cleared_at
	const cycleTimeSamples: number[] = [];
	const cycleTimeUnavailable: Partial<Record<MetricUnavailableReason, number>> = {};
	const cycleTimeSeriesWithMs: Array<{ ms: number; point: CycleTimePoint }> = [];
	for (const input of source.queue) {
		if (input.disposition === "discarded") {
			addUnavailable(cycleTimeUnavailable, "discarded");
			continue;
		}
		if (!isInputFinal(input)) {
			addUnavailable(cycleTimeUnavailable, "not_settled");
			continue;
		}
		const latest = findLatestTerminalAttempt(attemptsByInput.get(input.input_id) ?? []);
		if (!latest) {
			addUnavailable(cycleTimeUnavailable, "not_settled");
			continue;
		}
		if (latest.uncertainty?.length) {
			addUnavailable(cycleTimeUnavailable, "uncertain");
			continue;
		}
		const duration = computeDuration(input.accepted_at, resolveTerminalTimestamp(latest));
		if (duration.ok) {
			cycleTimeSamples.push(duration.ms);
			const settledMs = Date.parse(resolveTerminalTimestamp(latest) as string);
			cycleTimeSeriesWithMs.push({
				ms: settledMs,
				point: {
					input_id: input.input_id,
					settled_at: new Date(settledMs).toISOString(),
					duration_ms: duration.ms,
				},
			});
		} else addUnavailable(cycleTimeUnavailable, duration.reason);
	}
	const cycleTimeSeries = cycleTimeSeriesWithMs
		.sort((a, b) => a.ms - b.ms || a.point.input_id.localeCompare(b.point.input_id))
		.map(item => item.point);
	const cycleTime = buildDurationMetric(
		"cycle_time",
		"Cycle time",
		"store_only",
		"inputs",
		cycleTimeSamples,
		cycleTimeUnavailable,
	);

	// 3. Blocked-head time by blocking kind (counts only hold intervals overlapping a waiting head)
	const blockedSamplesAll: number[] = [];
	const blockedUnavailableAll: Partial<Record<MetricUnavailableReason, number>> = {};
	const bucketSamples = new Map<BlockedHeadKind, number[]>();
	const bucketUnavailable = new Map<BlockedHeadKind, Partial<Record<MetricUnavailableReason, number>>>();
	const recordBucketSample = (kind: BlockedHeadKind, ms: number) => {
		blockedSamplesAll.push(ms);
		const arr = bucketSamples.get(kind);
		if (arr) arr.push(ms);
		else bucketSamples.set(kind, [ms]);
	};
	const recordBucketUnavailable = (kind: BlockedHeadKind, reason: MetricUnavailableReason) => {
		addUnavailable(blockedUnavailableAll, reason);
		let map = bucketUnavailable.get(kind);
		if (!map) {
			map = {};
			bucketUnavailable.set(kind, map);
		}
		addUnavailable(map, reason);
	};

	for (const attempt of source.attempts) {
		const holds = attempt.clearance?.released_holds ?? attempt.settlement?.released_holds;
		if (!holds) continue;
		if (attempt.uncertainty?.length) {
			recordBucketUnavailable("factory_held", "uncertain");
			continue;
		}
		const endRaw = attempt.clearance?.cleared_at ?? attempt.settlement?.settled_at;
		const startParsed = parseTimestampMs(holds.factory_held_at);
		if (!startParsed.ok) {
			recordBucketUnavailable("factory_held", startParsed.reason);
			continue;
		}
		const endParsed = parseTimestampMs(endRaw);
		if (!endParsed.ok) {
			recordBucketUnavailable("factory_held", endParsed.reason);
			continue;
		}
		if (endParsed.ms < startParsed.ms) {
			recordBucketUnavailable("factory_held", "negative_duration");
			continue;
		}
		// Own hold is attributed ONCE as factory_held, and only when it overlaps a waiting head.
		const overlapMs = computeOverlapMs(startParsed.ms, endParsed.ms, waitingIntervals, attempt.input_id);
		if (overlapMs > 0) {
			recordBucketSample("factory_held", overlapMs);
		}
	}

	const activeHold = source.capacity.blocking_hold;
	if (activeHold) {
		const isUncertainHold = activeHold.state === "uncertain";
		const isContradictoryOwnCheckout = activeHold.scope === "checkout"
			&& activeHold.factory_id !== undefined
			&& activeHold.factory_id === source.factory.factory_id;
		if (isUncertainHold || isContradictoryOwnCheckout) {
			recordBucketUnavailable("uncertain", "uncertain");
		} else {
			const isForeignHold = activeHold.scope === "checkout"
				|| (activeHold.factory_id !== undefined && activeHold.factory_id !== source.factory.factory_id);
			const activeKind: BlockedHeadKind = isForeignHold ? "checkout_held" : "factory_held";
			const startParsed = parseTimestampMs(activeHold.held_at);
			if (!startParsed.ok) {
				recordBucketUnavailable(activeKind, startParsed.reason);
			} else if (generatedAtMs < startParsed.ms) {
				recordBucketUnavailable(activeKind, "negative_duration");
			} else {
				const overlapMs = computeOverlapMs(
					startParsed.ms,
					generatedAtMs,
					waitingIntervals,
					isForeignHold ? undefined : activeHold.input_id,
				);
				if (overlapMs > 0) {
					recordBucketSample(activeKind, overlapMs);
				}
			}
		}
	}

	const headKind = source.head_status.blocking_kind;
	if (!source.head_status.eligible && headKind && headKind !== "empty") {
		if (KNOWN_BLOCKED_HEAD_KINDS.has(headKind)) {
			const typedKind = headKind as BlockedHeadKind;
			if (!activeHold && !bucketSamples.has(typedKind) && !bucketUnavailable.has(typedKind)) {
				recordBucketUnavailable(typedKind, "missing_timestamp");
			}
		} else {
			recordBucketUnavailable("uncertain", "uncertain");
		}
	}

	const byKind: Record<string, BlockedHeadBucket> = {};
	const allKinds = [...new Set<BlockedHeadKind>([...bucketSamples.keys(), ...bucketUnavailable.keys()])].sort();
	for (const kind of allKinds) {
		const base = buildDurationMetric(
			`blocked_head_time.${kind}`,
			`Blocked head (${kind})`,
			"store_only",
			"holds",
			bucketSamples.get(kind) ?? [],
			bucketUnavailable.get(kind) ?? {},
		);
		byKind[kind] = { ...base, blocking_kind: kind };
	}

	const blockedHeadBase = buildDurationMetric(
		"blocked_head_time",
		"Blocked-head time",
		"store_only",
		"holds",
		blockedSamplesAll,
		blockedUnavailableAll,
	);
	const blockedHeadTime: BlockedHeadMetric = { ...blockedHeadBase, by_kind: byKind };

	// 4. Exhaustion rate (over released attempts; requires requests projection without errors)
	const exhaustionUnavailable: Partial<Record<MetricUnavailableReason, number>> = {};
	let exhaustionNumerator = 0;
	let exhaustionDenominator = 0;
	const hasRequestsProjection = source.requests !== undefined && !source.request_evidence_error;
	const requestsByAttempt = new Map<string, FactoryMetricsRequestSource[]>();
	if (hasRequestsProjection) {
		for (const req of source.requests!) {
			if (!req.attempt_id) continue;
			const arr = requestsByAttempt.get(req.attempt_id);
			if (arr) arr.push(req);
			else requestsByAttempt.set(req.attempt_id, [req]);
		}
	}
	for (const attempt of source.attempts) {
		if (attempt.state === "proven_not_released") {
			addUnavailable(exhaustionUnavailable, "superseded");
			continue;
		}
		if (!attempt.release_authorized) {
			addUnavailable(exhaustionUnavailable, "not_released");
			continue;
		}
		if (!hasRequestsProjection) {
			addUnavailable(exhaustionUnavailable, "evidence_unavailable");
			continue;
		}
		if (attempt.uncertainty?.length) {
			addUnavailable(exhaustionUnavailable, "uncertain");
			continue;
		}
		const reqs = requestsByAttempt.get(attempt.attempt_id) ?? [];
		if (reqs.some(r => r.reconciliation === "uncertain")) {
			addUnavailable(exhaustionUnavailable, "uncertain");
			continue;
		}
		exhaustionDenominator += 1;
		if (reqs.some(r => r.exhaustion !== undefined || r.request_id.startsWith("exhaust_"))) {
			exhaustionNumerator += 1;
		}
	}
	const exhaustionRate = buildRateMetric(
		"exhaustion_rate",
		"Exhaustion rate",
		"store_only",
		"runs",
		exhaustionNumerator,
		exhaustionDenominator,
		exhaustionUnavailable,
	);

	// 5. Operator clearance rate (cleared / terminal attempts)
	const clearanceUnavailable: Partial<Record<MetricUnavailableReason, number>> = {};
	let clearanceNumerator = 0;
	let clearanceDenominator = 0;
	for (const attempt of source.attempts) {
		if (attempt.state === "proven_not_released") {
			addUnavailable(clearanceUnavailable, "superseded");
			continue;
		}
		if (!isTerminalAttempt(attempt)) {
			if (attempt.uncertainty?.length) addUnavailable(clearanceUnavailable, "uncertain");
			else addUnavailable(clearanceUnavailable, "not_settled");
			continue;
		}
		if (attempt.uncertainty?.length) {
			addUnavailable(clearanceUnavailable, "uncertain");
			continue;
		}
		clearanceDenominator += 1;
		if (attempt.state === "cleared" || attempt.clearance !== undefined) {
			clearanceNumerator += 1;
		}
	}
	const operatorClearanceRate = buildRateMetric(
		"operator_clearance_rate",
		"Operator clearance rate",
		"store_only",
		"runs",
		clearanceNumerator,
		clearanceDenominator,
		clearanceUnavailable,
	);

	// --- Run-evidence metrics (read-only over manifest.json, upstream-index.json, result files, steering records) ---
	const firstPassUnavailable: Partial<Record<MetricUnavailableReason, number>> = {};
	let firstPassNumerator = 0;
	let firstPassDenominator = 0;

	const rollbacksUnavailableAll: Partial<Record<MetricUnavailableReason, number>> = {};
	let totalRollbacksAll = 0;
	let rollbackRunsAll = 0;
	const rollbackTotalsByVersion = new Map<string, { rollbacks: number; runs: number }>();
	const rollbackUnavailableByVersion = new Map<string, Partial<Record<MetricUnavailableReason, number>>>();
	const recordRollbackUnavailable = (versionKey: string | undefined, reason: MetricUnavailableReason) => {
		addUnavailable(rollbacksUnavailableAll, reason);
		if (!versionKey) return;
		let map = rollbackUnavailableByVersion.get(versionKey);
		if (!map) {
			map = {};
			rollbackUnavailableByVersion.set(versionKey, map);
		}
		addUnavailable(map, reason);
	};

	const checkUnavailable: Partial<Record<MetricUnavailableReason, number>> = {};
	let checkFailures = 0;
	let checkTotal = 0;

	const steeringByAttempt = new Map<string, SteeringProjection>();
	const steeringByTask = new Map<string, SteeringProjection>();
	for (const s of source.steering_runs ?? []) {
		steeringByAttempt.set(s.attempt_id, s.steering);
		steeringByTask.set(s.task_id, s.steering);
	}
	const humanInterventionUnavailable: Partial<Record<MetricUnavailableReason, number>> = {};
	let humanInterventionRuns = 0;
	let humanInterventionDenominator = 0;
	let totalSteeringNotes = 0;
	let totalDirectionRequests = 0;

	let tokenInput = 0;
	let tokenCacheRead = 0;
	let tokenCacheWrite = 0;
	let tokenOutput = 0;
	let tokenRecordedAttempts = 0;
	let tokenUnavailableCount = 0;
	let tokenCommandNodesSkipped = 0;
	const tokenUnavailableByReason: Partial<Record<TokenUnavailableReason, number>> = {};
	let tokenRunsWithoutEvidenceCount = 0;
	const tokenRunsWithoutEvidenceByReason: Partial<Record<MetricUnavailableReason, number>> = {};
	const tokenModels = new Set<string>();
	const addTokenRunWithoutEvidence = (reason: MetricUnavailableReason) => {
		if (reason === "not_released" || reason === "superseded") return;
		tokenRunsWithoutEvidenceCount += 1;
		tokenRunsWithoutEvidenceByReason[reason] = (tokenRunsWithoutEvidenceByReason[reason] ?? 0) + 1;
	};
	const ladderByModel = new Map<string, MutableModelLadderStats>();
	const ladderUnavailableNodesByReason: Partial<Record<MetricUnavailableReason, number>> = {};
	const ladderRunsWithoutEvidenceByReason: Partial<Record<MetricUnavailableReason, number>> = {};
	let ladderSawAny = false;
	let ladderReadableRunsChecked = 0;
	const addLadderRunWithoutEvidence = (reason: MetricUnavailableReason) => {
		if (reason === "not_released" || reason === "superseded") return;
		ladderRunsWithoutEvidenceByReason[reason] = (ladderRunsWithoutEvidenceByReason[reason] ?? 0) + 1;
	};

	for (const attempt of source.attempts) {
		const versionKey = attempt.bound_version;
		const manifestEv = readAttemptManifestEvidence(attempt);
		if (!manifestEv.ok) {
			addLadderRunWithoutEvidence(manifestEv.reason);
		} else {
			ladderReadableRunsChecked += 1;
			const res = collectRunModelLadderStats(manifestEv.manifest, ladderByModel, ladderUnavailableNodesByReason);
			if (res.sawAnyLadderOrFallback) ladderSawAny = true;
		}
		const indexEv = readAttemptRunIndexEvidence(attempt);
		const resultCache = new Map<string, ResultRead>();

		// Token & cache ledger (per completed node from readCompletionUsage; command nodes skipped, never zeroed).
		// Local accumulators are committed only if the entire run index loop completes without throwing.
		if (!indexEv.ok) {
			addTokenRunWithoutEvidence(indexEv.reason);
		} else {
			let runInput = 0;
			let runCacheRead = 0;
			let runCacheWrite = 0;
			let runOutput = 0;
			let runRecorded = 0;
			let runUnavailableCount = 0;
			let runCommandSkipped = 0;
			const runUnavailableByReason: Partial<Record<TokenUnavailableReason, number>> = {};
			const runModels: string[] = [];
			const addRunTokenUnavailable = (reason: TokenUnavailableReason) => {
				runUnavailableCount += 1;
				runUnavailableByReason[reason] = (runUnavailableByReason[reason] ?? 0) + 1;
			};
			try {
				const kindByInstance = new Map(indexEv.manifest.pane_manifest.map(node => [node.instance_id, node.kind]));
				for (const entry of indexEv.index.entries) {
					const nodeKind: "agent" | "command" = (entry.kind === "command" || kindByInstance.get(entry.instance_id) === "command")
						? "command"
						: "agent";
					const readRes = readResultFileSafe(indexEv.sessionDir, indexEv.manifest, entry, resultCache);
					if (!readRes.ok) {
						addRunTokenUnavailable(readRes.reason);
						continue;
					}
					const usageState = readCompletionUsage(readRes.completion, nodeKind);
					if (usageState.status === "recorded") {
						runRecorded += 1;
						runInput += usageState.usage.input;
						runCacheRead += usageState.usage.cache_read;
						runCacheWrite += usageState.usage.cache_write;
						runOutput += usageState.usage.output;
						runModels.push(usageState.usage.model);
					} else if (usageState.status === "none_by_design") {
						runCommandSkipped += 1;
					} else {
						addRunTokenUnavailable(usageState.reason);
					}
				}
				tokenRecordedAttempts += runRecorded;
				tokenInput += runInput;
				tokenCacheRead += runCacheRead;
				tokenCacheWrite += runCacheWrite;
				tokenOutput += runOutput;
				tokenUnavailableCount += runUnavailableCount;
				tokenCommandNodesSkipped += runCommandSkipped;
				for (const [reason, count] of Object.entries(runUnavailableByReason) as Array<[TokenUnavailableReason, number]>) {
					tokenUnavailableByReason[reason] = (tokenUnavailableByReason[reason] ?? 0) + count;
				}
				for (const model of runModels) tokenModels.add(model);
			} catch {
				addTokenRunWithoutEvidence("corrupt_upstream_index");
			}
		}

		// 6. First-pass approval rate
		if (!indexEv.ok) {
			addUnavailable(firstPassUnavailable, indexEv.reason);
		} else {
			try {
				const fp = evaluateFirstPassApproval(indexEv, resultCache);
				if (!fp.ok) {
					addUnavailable(firstPassUnavailable, fp.reason);
				} else {
					firstPassDenominator += 1;
					if (fp.approved) firstPassNumerator += 1;
				}
			} catch {
				addUnavailable(firstPassUnavailable, "corrupt_upstream_index");
			}
		}

		// 7. Rollbacks per bound version
		if (!indexEv.ok) {
			recordRollbackUnavailable(versionKey, indexEv.reason);
		} else {
			try {
				const counts = deriveNodeAttemptCountsFromIndex(indexEv.index, indexEv.manifest.pane_manifest);
				const rollbacks = counts.reduce((sum, node) => sum + node.rollbacks, 0);
				totalRollbacksAll += rollbacks;
				rollbackRunsAll += 1;
				if (versionKey) {
					const cur = rollbackTotalsByVersion.get(versionKey) ?? { rollbacks: 0, runs: 0 };
					cur.rollbacks += rollbacks;
					cur.runs += 1;
					rollbackTotalsByVersion.set(versionKey, cur);
				}
			} catch {
				recordRollbackUnavailable(versionKey, "corrupt_upstream_index");
			}
		}

		// 8. Deterministic check and command failure rate (unavailability accounted per run)
		if (!indexEv.ok) {
			addUnavailable(checkUnavailable, indexEv.reason);
		} else {
			try {
				const kindByInstance = new Map(indexEv.manifest.pane_manifest.map(node => [node.instance_id, node.kind]));
				let runCheckTotal = 0;
				let runCheckFailures = 0;
				let runUnavailableReason: MetricUnavailableReason | undefined;
				for (const entry of indexEv.index.entries) {
					const isCommand = entry.kind === "command" || kindByInstance.get(entry.instance_id) === "command";
					let verifications: readonly VerificationSummary[] | undefined = entry.verification;
					let completion: WorkerCompletion | undefined;
					if (isCommand || verifications === undefined) {
						const readRes = readResultFileSafe(indexEv.sessionDir, indexEv.manifest, entry, resultCache);
						if (readRes.ok) {
							completion = readRes.completion;
							if (verifications === undefined && completion.result.verification !== undefined) {
								if (!isValidVerificationSummaryArray(completion.result.verification)) {
									runUnavailableReason ??= "corrupt_result_file";
									continue;
								}
								verifications = completion.result.verification;
							}
						} else {
							runUnavailableReason ??= readRes.reason;
							continue;
						}
					}
					if (verifications) {
						for (const v of verifications) {
							runCheckTotal += 1;
							if (v.result === "fail" || v.result === "error") runCheckFailures += 1;
						}
					}
					if (isCommand && completion) {
						runCheckTotal += 1;
						const ce = completion.result.command_evidence;
						const failed = completion.result.status !== "success"
							|| (ce !== undefined && (ce.exit_code !== 0 || Boolean(ce.spawn_error) || Boolean(ce.termination_error)));
						if (failed) runCheckFailures += 1;
					}
				}
				if (runUnavailableReason) {
					addUnavailable(checkUnavailable, runUnavailableReason);
				} else {
					checkTotal += runCheckTotal;
					checkFailures += runCheckFailures;
				}
			} catch {
				addUnavailable(checkUnavailable, "corrupt_upstream_index");
			}
		}

		// 9. Human-intervention rate (Steering notes + Direction requests, read-only)
		if (attempt.state === "proven_not_released") {
			addUnavailable(humanInterventionUnavailable, "superseded");
		} else if (!attempt.release_authorized) {
			addUnavailable(humanInterventionUnavailable, "not_released");
		} else if (attempt.uncertainty?.length) {
			addUnavailable(humanInterventionUnavailable, "uncertain");
		} else {
			const steering = readAttemptSteeringCount(attempt, steeringByAttempt, steeringByTask, indexEv);
			if (!steering.ok) {
				addUnavailable(humanInterventionUnavailable, steering.reason);
			} else if (!hasRequestsProjection) {
				addUnavailable(humanInterventionUnavailable, "evidence_unavailable");
			} else {
				const reqs = requestsByAttempt.get(attempt.attempt_id) ?? [];
				if (reqs.some(r => r.reconciliation === "uncertain")) {
					addUnavailable(humanInterventionUnavailable, "uncertain");
				} else {
					humanInterventionDenominator += 1;
					totalSteeringNotes += steering.count;
					totalDirectionRequests += reqs.length;
					if (steering.count > 0 || reqs.length > 0) {
						humanInterventionRuns += 1;
					}
				}
			}
		}
	}

	const firstPassApprovalRate = buildRateMetric(
		"first_pass_approval_rate",
		"First-pass approval rate",
		"run_evidence",
		"runs",
		firstPassNumerator,
		firstPassDenominator,
		firstPassUnavailable,
	);

	const rollbacksByVersion: Record<string, RollbackVersionBucket> = {};
	const allVersions = [...new Set<string>([...rollbackTotalsByVersion.keys(), ...rollbackUnavailableByVersion.keys()])].sort((a, b) => {
		const ma = /^v(\d+)$/.exec(a);
		const mb = /^v(\d+)$/.exec(b);
		if (ma && mb) return Number(ma[1]) - Number(mb[1]);
		return a.localeCompare(b);
	});
	for (const version of allVersions) {
		const totals = rollbackTotalsByVersion.get(version) ?? { rollbacks: 0, runs: 0 };
		const unavail = rollbackUnavailableByVersion.get(version) ?? {};
		rollbacksByVersion[version] = {
			...buildRollbackMetric(`rollbacks_per_bound_version.${version}`, version, totals.rollbacks, totals.runs, unavail),
			bound_version: version,
		};
	}
	const rollbacksPerBoundVersion: RollbacksByVersionMetric = {
		...buildRollbackMetric(
			"rollbacks_per_bound_version",
			"Rollbacks per bound version",
			totalRollbacksAll,
			rollbackRunsAll,
			rollbacksUnavailableAll,
		),
		by_version: rollbacksByVersion,
	};

	const checkAndCommandFailureRate = buildRateMetric(
		"check_and_command_failure_rate",
		"Check and command failure rate",
		"run_evidence",
		"checks",
		checkFailures,
		checkTotal,
		checkUnavailable,
	);

	const humanInterventionBase = buildRateMetric(
		"human_intervention_rate",
		"Human intervention rate",
		"run_evidence",
		"runs",
		humanInterventionRuns,
		humanInterventionDenominator,
		humanInterventionUnavailable,
	);
	const humanInterventionRate: HumanInterventionMetric = {
		...humanInterventionBase,
		steering_note_count: totalSteeringNotes,
		direction_request_count: totalDirectionRequests,
	};

	// Outcome summary and coverage ("N settled, M with outcome"), kept strictly separate from settlement state.
	const settledInputs = source.queue.filter(isInputOutcomeEligible);
	const clearedCount = source.queue.filter(i => i.disposition === "cleared").length;
	const settledInputIds = new Set(settledInputs.map(i => i.input_id));
	const outcomeEntries = source.outcome_evidence_error ? [] : (source.outcomes ?? []);
	const outcomeByKind: Record<InputOutcomeKind, number> = {
		merged: 0,
		reverted: 0,
		abandoned: 0,
		"escaped-defect": 0,
	};
	let withOutcomeCount = 0;
	const seenOutcomeInputs = new Set<string>();
	const filteredOutcomeEntries: FactoryMetricsOutcomeEntry[] = [];
	for (const entry of outcomeEntries) {
		if (!settledInputIds.has(entry.input_id)) continue;
		if (seenOutcomeInputs.has(entry.input_id)) continue;
		seenOutcomeInputs.add(entry.input_id);
		filteredOutcomeEntries.push(entry);
		withOutcomeCount += 1;
		if (entry.current.outcome in outcomeByKind) {
			outcomeByKind[entry.current.outcome] += 1;
		}
	}
	const settledCount = settledInputs.length;
	const outcomesAvailable = !source.outcome_evidence_error;
	const outcomeCoverage: OutcomeCoverage = outcomesAvailable
		? {
			available: true,
			settled_count: settledCount,
			with_outcome_count: withOutcomeCount,
			label: `${settledCount} settled, ${withOutcomeCount} with outcome`,
		}
		: {
			available: false,
			settled_count: settledCount,
			with_outcome_count: null,
			label: `${settledCount} settled, outcome evidence unavailable`,
		};
	const outcomesSummary: OutcomeSummary = {
		available: outcomesAvailable,
		...(source.outcome_evidence_error ? { error: source.outcome_evidence_error } : {}),
		settled_count: settledCount,
		cleared_count: clearedCount,
		with_outcome_count: outcomesAvailable ? withOutcomeCount : null,
		unrecorded_count: outcomesAvailable ? Math.max(0, settledCount - withOutcomeCount) : null,
		coverage_label: outcomeCoverage.label,
		by_kind: outcomeByKind,
		records: filteredOutcomeEntries,
	};

	const tokenLedger: TokenLedgerSummary = {
		tier: "run_evidence",
		available: tokenRecordedAttempts > 0,
		status: tokenRecordedAttempts > 0 ? "available" : "evidence_unavailable",
		totals: tokenRecordedAttempts > 0
			? {
				input: tokenInput,
				cache_read: tokenCacheRead,
				cache_write: tokenCacheWrite,
				output: tokenOutput,
			}
			: null,
		recorded_attempts: tokenRecordedAttempts,
		usage_unavailable_count: tokenUnavailableCount,
		usage_unavailable_by_reason: tokenUnavailableByReason,
		runs_without_evidence_count: tokenRunsWithoutEvidenceCount,
		runs_without_evidence_by_reason: tokenRunsWithoutEvidenceByReason,
		command_nodes_skipped: tokenCommandNodesSkipped,
		models: [...tokenModels].sort(),
	};

	const modelLadderRows: ModelLadderModelStats[] = [...ladderByModel.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([model, stats]) => ({
			model,
			nodes_finished: stats.nodes_finished,
			nodes_passed_up: stats.nodes_passed_up,
			times_unavailable: stats.times_unavailable,
			persona_fallbacks: stats.persona_fallbacks,
		}));
	const ladderTotalFinished = modelLadderRows.reduce((sum, r) => sum + r.nodes_finished, 0);
	const ladderTotalPassedUp = modelLadderRows.reduce((sum, r) => sum + r.nodes_passed_up, 0);
	const ladderTotalUnavailable = modelLadderRows.reduce((sum, r) => sum + r.times_unavailable, 0);
	const ladderTotalFallbacks = modelLadderRows.reduce((sum, r) => sum + r.persona_fallbacks, 0);
	const ladderUnavailableNodesCount = sumUnavailable(ladderUnavailableNodesByReason);
	const ladderRunsWithoutEvidenceCount = sumUnavailable(ladderRunsWithoutEvidenceByReason);
	const modelLadderAvailable = ladderSawAny && (
		modelLadderRows.length > 0
		|| ladderTotalFinished > 0
		|| ladderTotalPassedUp > 0
		|| ladderTotalUnavailable > 0
		|| ladderTotalFallbacks > 0
	);
	const noLaddersUsed = !ladderSawAny && ladderUnavailableNodesCount === 0 && ladderReadableRunsChecked > 0;
	const modelLadderStatus: ModelLadderMetricsSummary["status"] = modelLadderAvailable
		? "available"
		: noLaddersUsed
			? "not_applicable"
			: "evidence_unavailable";
	const modelLadder: ModelLadderMetricsSummary = {
		tier: "run_evidence",
		available: modelLadderAvailable,
		status: modelLadderStatus,
		total_nodes_finished: ladderTotalFinished,
		total_nodes_passed_up: ladderTotalPassedUp,
		total_times_unavailable: ladderTotalUnavailable,
		total_persona_fallbacks: ladderTotalFallbacks,
		by_model: modelLadderRows,
		unavailable_nodes_count: ladderUnavailableNodesCount,
		unavailable_nodes_by_reason: ladderUnavailableNodesByReason,
		runs_without_evidence_count: ladderRunsWithoutEvidenceCount,
		runs_without_evidence_by_reason: ladderRunsWithoutEvidenceByReason,
	};

	return {
		report_only: true,
		schema_version: 1,
		factory_id: source.factory.factory_id,
		factory_name: source.factory.name,
		generated_at: generatedAt,
		...(source.deleted ? { deleted: true } : {}),
		outcomes: outcomesSummary,
		token_ledger: tokenLedger,
		model_ladder: modelLadder,
		cycle_time_series: cycleTimeSeries,
		metrics: {
			queue_wait: queueWait,
			cycle_time: cycleTime,
			blocked_head_time: blockedHeadTime,
			exhaustion_rate: { ...exhaustionRate, outcome_coverage: outcomeCoverage },
			operator_clearance_rate: { ...operatorClearanceRate, outcome_coverage: outcomeCoverage },
			first_pass_approval_rate: { ...firstPassApprovalRate, outcome_coverage: outcomeCoverage },
			rollbacks_per_bound_version: { ...rollbacksPerBoundVersion, outcome_coverage: outcomeCoverage },
			check_and_command_failure_rate: { ...checkAndCommandFailureRate, outcome_coverage: outcomeCoverage },
			human_intervention_rate: { ...humanInterventionRate, outcome_coverage: outcomeCoverage },
		},
	};
}

function formatDurationMs(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
	return `${(ms / 3_600_000).toFixed(1)}h`;
}

function formatUnavailable(metric: TelemetryMetric<unknown>): string {
	if (metric.unavailable_count === 0) return "";
	const reasons = Object.entries(metric.unavailable_by_reason)
		.filter(([, count]) => typeof count === "number" && count > 0)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([reason, count]) => `${reason}: ${count}`)
		.join(", ");
	return reasons ? `unavailable=${metric.unavailable_count} [${reasons}]` : `unavailable=${metric.unavailable_count}`;
}

function formatMetricUnit(unit: MetricSampleUnit, count: number): string {
	switch (unit) {
		case "inputs": return count === 1 ? "input" : "inputs";
		case "runs": return count === 1 ? "run" : "runs";
		case "holds": return count === 1 ? "hold" : "holds";
		case "checks": return count === 1 ? "check" : "checks";
	}
}

function formatDurationLine(metric: DurationMetric, indent = ""): string {
	const unavail = formatUnavailable(metric);
	if (!metric.available || metric.value === null) {
		return unavail
			? `${indent}${metric.label}: evidence unavailable (${unavail})`
			: `${indent}${metric.label}: evidence unavailable`;
	}
	const { mean_ms, min_ms, max_ms, total_ms } = metric.value;
	const parts = [
		`min ${formatDurationMs(min_ms)}`,
		`max ${formatDurationMs(max_ms)}`,
		`total ${formatDurationMs(total_ms)}`,
		`n=${metric.sample_size} ${formatMetricUnit(metric.sample_unit, metric.sample_size)}`,
		...(unavail ? [unavail] : ["unavailable=0"]),
	];
	return `${indent}${metric.label}: mean ${formatDurationMs(mean_ms)} (${parts.join(", ")})`;
}

function formatCoverageSuffix(coverage: OutcomeCoverage | undefined, showWhenUnavailableZero: boolean): string {
	if (!coverage) return "";
	if (coverage.available && !showWhenUnavailableZero && coverage.settled_count === 0 && coverage.with_outcome_count === 0) return "";
	return ` [${coverage.label}]`;
}

function formatRateLine(metric: RateMetric, showCoverageWhenEmpty: boolean): string {
	const unavail = formatUnavailable(metric);
	if (!metric.available || metric.value === null) {
		const cov = formatCoverageSuffix(metric.outcome_coverage, showCoverageWhenEmpty);
		return unavail
			? `${metric.label}: evidence unavailable (${unavail})${cov}`
			: `${metric.label}: evidence unavailable${cov}`;
	}
	const pct = `${(metric.value * 100).toFixed(1)}%`;
	const tail = unavail || "unavailable=0";
	const cov = formatCoverageSuffix(metric.outcome_coverage, true);
	return `${metric.label}: ${pct} (${metric.numerator}/${metric.denominator} ${formatMetricUnit(metric.sample_unit, metric.denominator)}, ${tail})${cov}`;
}

function formatRollbacksLine(metric: RollbacksByVersionMetric, showCoverageWhenEmpty: boolean): string {
	const unavail = formatUnavailable(metric);
	if (!metric.available || metric.value === null) {
		const cov = formatCoverageSuffix(metric.outcome_coverage, showCoverageWhenEmpty);
		return unavail
			? `${metric.label}: evidence unavailable (${unavail})${cov}`
			: `${metric.label}: evidence unavailable${cov}`;
	}
	const tail = unavail || "unavailable=0";
	const cov = formatCoverageSuffix(metric.outcome_coverage, true);
	return `${metric.label}: mean ${metric.value.toFixed(2)} (total ${metric.total_rollbacks}, n=${metric.run_count} ${formatMetricUnit(metric.sample_unit, metric.run_count)}, ${tail})${cov}`;
}

function formatRollbackVersionLine(bucket: RollbackVersionBucket): string {
	const unavail = formatUnavailable(bucket);
	if (!bucket.available || bucket.value === null) {
		return unavail
			? `  ${bucket.bound_version}: evidence unavailable (${unavail})`
			: `  ${bucket.bound_version}: evidence unavailable`;
	}
	const tail = unavail || "unavailable=0";
	return `  ${bucket.bound_version}: ${bucket.value.toFixed(2)} rollbacks/run (total ${bucket.total_rollbacks}, n=${bucket.run_count} ${formatMetricUnit(bucket.sample_unit, bucket.run_count)}, ${tail})`;
}

function formatHumanInterventionLine(metric: HumanInterventionMetric, showCoverageWhenEmpty: boolean): string {
	const unavail = formatUnavailable(metric);
	if (!metric.available || metric.value === null) {
		const cov = formatCoverageSuffix(metric.outcome_coverage, showCoverageWhenEmpty);
		return unavail
			? `${metric.label}: evidence unavailable (${unavail})${cov}`
			: `${metric.label}: evidence unavailable${cov}`;
	}
	const pct = `${(metric.value * 100).toFixed(1)}%`;
	const tail = unavail || "unavailable=0";
	const cov = formatCoverageSuffix(metric.outcome_coverage, true);
	return `${metric.label}: ${pct} (${metric.numerator}/${metric.denominator} ${formatMetricUnit(metric.sample_unit, metric.denominator)}, steering=${metric.steering_note_count}, direction=${metric.direction_request_count}, ${tail})${cov}`;
}

function formatTokenLedgerReasons(prefix: string, total: number, byReason: Partial<Record<string, number>>): string {
	if (total === 0) return "";
	const reasons = Object.entries(byReason)
		.filter(([, count]) => typeof count === "number" && count > 0)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([reason, count]) => `${reason}: ${count}`)
		.join(", ");
	return reasons ? `${prefix}=${total} [${reasons}]` : `${prefix}=${total}`;
}

function formatTokenLedgerLine(ledger: TokenLedgerSummary): string {
	const unavail = formatTokenLedgerReasons("usage_unavailable", ledger.usage_unavailable_count, ledger.usage_unavailable_by_reason);
	const runsUnavail = formatTokenLedgerReasons("runs_without_evidence", ledger.runs_without_evidence_count, ledger.runs_without_evidence_by_reason);
	if (!ledger.available || ledger.totals === null) {
		const details = [unavail, runsUnavail].filter(Boolean);
		return details.length > 0
			? `Token ledger: evidence unavailable (${details.join(", ")})`
			: "Token ledger: evidence unavailable";
	}
	const { input, cache_read, cache_write, output } = ledger.totals;
	const parts = [
		`input=${input}`,
		`cache_read=${cache_read}`,
		`cache_write=${cache_write}`,
		`output=${output}`,
	];
	const meta = [
		`recorded=${ledger.recorded_attempts} node ${ledger.recorded_attempts === 1 ? "completion" : "completions"}`,
		unavail || "usage_unavailable=0",
		...(runsUnavail ? [runsUnavail] : []),
		...(ledger.command_nodes_skipped > 0 ? [`command_nodes=${ledger.command_nodes_skipped}`] : []),
		...(ledger.models.length > 0 ? [`models=${ledger.models.join(",")}`] : []),
	];
	return `Token ledger: ${parts.join(", ")} (${meta.join(", ")})`;
}

function formatModelLadderSection(summary: ModelLadderMetricsSummary): string[] {
	const nodesUnavail = formatTokenLedgerReasons("unavailable_nodes", summary.unavailable_nodes_count, summary.unavailable_nodes_by_reason);
	const runsUnavail = formatTokenLedgerReasons("runs_without_evidence", summary.runs_without_evidence_count, summary.runs_without_evidence_by_reason);
	if (!summary.available) {
		if (summary.status === "not_applicable") {
			return [runsUnavail
				? `Model ladder metrics: no model ladders used in readable runs (${runsUnavail})`
				: "Model ladder metrics: no model ladders used"];
		}
		const details = [nodesUnavail, runsUnavail].filter(Boolean);
		return details.length > 0
			? [`Model ladder metrics: evidence unavailable (${details.join(", ")})`]
			: ["Model ladder metrics: evidence unavailable"];
	}
	const meta = [
		`finished=${summary.total_nodes_finished}`,
		`passed_up=${summary.total_nodes_passed_up}`,
		`unavailable=${summary.total_times_unavailable}`,
		`persona_fallbacks=${summary.total_persona_fallbacks}`,
		...(nodesUnavail ? [nodesUnavail] : []),
		...(runsUnavail ? [runsUnavail] : []),
	];
	const lines = [`Model ladder metrics: ${meta.join(", ")}`];
	for (const row of summary.by_model) {
		lines.push(`  ${row.model}: finished=${row.nodes_finished}, passed_up=${row.nodes_passed_up}, unavailable=${row.times_unavailable}, persona_fallbacks=${row.persona_fallbacks}`);
	}
	return lines;
}

function formatOutcomesSection(outcomes: OutcomeSummary): string[] {
	if (!outcomes.available) {
		return [`Outcome records: evidence unavailable${outcomes.error ? ` (${outcomes.error})` : ""}`];
	}
	if (outcomes.settled_count === 0 && outcomes.with_outcome_count === 0) {
		return ["Outcome records: evidence unavailable"];
	}
	const kindParts = INPUT_OUTCOME_KINDS
		.filter(kind => outcomes.by_kind[kind] > 0)
		.map(kind => `${kind}=${outcomes.by_kind[kind]}`);
	const tail = [...kindParts, `unrecorded=${outcomes.unrecorded_count}`].join(", ");
	const lines = [
		`Outcome records (separate from settlement): ${outcomes.coverage_label} (${tail})`,
	];
	for (const rec of outcomes.records) {
		const notePart = rec.current.note ? ` — ${rec.current.note}` : "";
		const histPart = rec.history_count > 1 ? ` (seq ${rec.current.seq}, ${rec.history_count} total)` : ` (seq ${rec.current.seq})`;
		lines.push(`  ${rec.input_id}: ${rec.current.outcome}${histPart}${notePart}`);
	}
	return lines;
}

/**
 * Rendering-layer invariant check: speed (`queue_wait`, `cycle_time`, `blocked_head_time`)
 * and cost (`token_ledger`) numbers may only be rendered when quality metrics are available beside them.
 */
export function hasAvailableQualityMetrics(projection: FactoryMetricsProjection): boolean {
	const { metrics } = projection;
	return Boolean(
		(metrics.exhaustion_rate.available && metrics.exhaustion_rate.value !== null)
		|| (metrics.operator_clearance_rate.available && metrics.operator_clearance_rate.value !== null)
		|| (metrics.first_pass_approval_rate.available && metrics.first_pass_approval_rate.value !== null)
		|| (metrics.rollbacks_per_bound_version.available && metrics.rollbacks_per_bound_version.value !== null)
		|| (metrics.check_and_command_failure_rate.available && metrics.check_and_command_failure_rate.value !== null)
		|| (metrics.human_intervention_rate.available && metrics.human_intervention_rate.value !== null),
	);
}

/**
 * Formats a `FactoryMetricsProjection` for `--json` output, enforcing the invariant that speed and
 * cost numbers are never emitted without quality metrics available beside them.
 */
export function formatFactoryMetricsJson(projection: FactoryMetricsProjection): Record<string, unknown> {
	if (hasAvailableQualityMetrics(projection)) {
		return {
			...projection,
			speed_and_cost_withheld: false,
		};
	}
	const { queue_wait: _qw, cycle_time: _ct, blocked_head_time: _bht, ...qualityMetrics } = projection.metrics;
	// `cycle_time_series` is speed evidence: withheld with the speed figures.
	return {
		report_only: projection.report_only,
		schema_version: projection.schema_version,
		factory_id: projection.factory_id,
		factory_name: projection.factory_name,
		generated_at: projection.generated_at,
		...(projection.deleted ? { deleted: projection.deleted } : {}),
		outcomes: projection.outcomes,
		model_ladder: projection.model_ladder,
		speed_and_cost_withheld: true,
		speed_and_cost_withheld_reason: "No quality metric available alongside speed and cost",
		metrics: qualityMetrics,
	};
}

/** Formats a `FactoryMetricsProjection` into a readable plain-text report. */
export function formatFactoryMetricsReport(projection: FactoryMetricsProjection): string {
	const { metrics } = projection;
	const qualityPresent = hasAvailableQualityMetrics(projection);
	const hasAnySpeedOrToken = metrics.queue_wait.available
		|| metrics.cycle_time.available
		|| metrics.blocked_head_time.available
		|| projection.token_ledger.available;
	const showCoverageWhenEmpty = !projection.outcomes.available
		|| projection.outcomes.settled_count > 0
		|| (projection.outcomes.with_outcome_count ?? 0) > 0
		|| qualityPresent;
	const lines = [
		`Factory metrics: ${projection.factory_name} (${projection.factory_id})`,
	];
	if (qualityPresent) {
		lines.push(formatDurationLine(metrics.queue_wait));
		lines.push(formatDurationLine(metrics.cycle_time));
		lines.push(formatDurationLine(metrics.blocked_head_time));
		for (const key of Object.keys(metrics.blocked_head_time.by_kind).sort()) {
			lines.push(formatDurationLine(metrics.blocked_head_time.by_kind[key], "  "));
		}
		lines.push(formatTokenLedgerLine(projection.token_ledger));
	} else if (hasAnySpeedOrToken) {
		lines.push("Speed and token totals: withheld (no quality metric available alongside speed and cost)");
	} else {
		lines.push(formatDurationLine(metrics.queue_wait));
		lines.push(formatDurationLine(metrics.cycle_time));
		lines.push(formatDurationLine(metrics.blocked_head_time));
		lines.push(formatTokenLedgerLine(projection.token_ledger));
	}
	lines.push(formatRateLine(metrics.exhaustion_rate, showCoverageWhenEmpty));
	lines.push(formatRateLine(metrics.operator_clearance_rate, showCoverageWhenEmpty));
	lines.push(formatRateLine(metrics.first_pass_approval_rate, showCoverageWhenEmpty));
	lines.push(formatRollbacksLine(metrics.rollbacks_per_bound_version, showCoverageWhenEmpty));
	for (const version of Object.keys(metrics.rollbacks_per_bound_version.by_version).sort()) {
		lines.push(formatRollbackVersionLine(metrics.rollbacks_per_bound_version.by_version[version]));
	}
	lines.push(formatRateLine(metrics.check_and_command_failure_rate, showCoverageWhenEmpty));
	lines.push(formatHumanInterventionLine(metrics.human_intervention_rate, showCoverageWhenEmpty));
	lines.push(...formatModelLadderSection(projection.model_ladder));
	lines.push(...formatOutcomesSection(projection.outcomes));
	return lines.join("\n");
}
