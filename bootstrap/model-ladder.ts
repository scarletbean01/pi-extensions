/**
 * Pure model-ladder decision rules (single source of truth for workers, launcher,
 * status, recovery, and reports). Zero filesystem, Host, or runtime side effects.
 */
import type { ModelFailureCause } from "./model-failure.ts";
import type { ResolvedModelRung } from "./model-utils.ts";
import type { CompletionUsageState } from "./usage.ts";

export type LadderAttemptOutcome =
	| "successful"
	| "unsuccessful"
	| "rejected"
	| "unreachable"
	| "stopped_for_attention"
	| "not_counted";

export interface LadderAttemptRecord {
	/** 1-based node attempt number. */
	attempt: number;
	instance_id: string;
	attempt_id: string;
	model: string;
	thinking?: string;
	/** 0-based rung index in the resolved ladder. */
	rung_index: number;
	/** 1-based try number within the rung. */
	try_in_rung: number;
	outcome: LadderAttemptOutcome;
	reason?: string;
	status?: "success" | "partial" | "failure";
	model_failure_cause?: ModelFailureCause;
	/** Review attempt number that judged this builder attempt (when in a review loop). */
	review_attempt?: number;
	/** Token usage recorded for this attempt (absent when no result was recorded). */
	usage?: CompletionUsageState;
}

export interface LadderOutcomeInput {
	has_result?: boolean;
	status?: "success" | "partial" | "failure";
	error?: string;
	model_failure_cause?: ModelFailureCause;
	cancelled?: boolean;
	waiting_for_human?: boolean;
	write_scope_blocked?: boolean;
	stop_unproven?: boolean;
	interrupted?: boolean;
	rejected?: boolean;
}

export type LadderNextStep =
	| { action: "continue_in_session"; reason: string }
	| {
		action: "fresh_same_rung";
		rung_index: number;
		try_in_rung: number;
		next_attempt: number;
		model: string;
		thinking?: string;
		reason: string;
	}
	| {
		action: "next_rung";
		rung_index: number;
		try_in_rung: number;
		next_attempt: number;
		model: string;
		thinking?: string;
		reason: string;
	}
	| { action: "persona_fallback"; reason: string }
	| {
		action: "finished";
		final_outcome: "success" | "partial" | "failure" | "exhausted";
		reason: string;
		capped_by?: string;
		last_partial_stands?: boolean;
		/** Instance ID of the attempt whose result stands (when earlier than the last attempt). */
		standing_instance_id?: string;
		/** Attempt ID of the attempt whose result stands (when earlier than the last attempt). */
		standing_attempt_id?: string;
		ended_unreachable?: boolean;
		unreachable_models?: string[];
	}
	| { action: "needs_attention"; reason: string };

export interface LadderContext {
	ladder: readonly ResolvedModelRung[];
	attempts: readonly LadderAttemptRecord[];
	/** Remaining run-wide attempt budget (0 means no further attempt may start). */
	remaining_run_budget?: number;
	/** Human-readable cap name when `remaining_run_budget === 0`. */
	cap_label?: string;
	/** Whether the enclosing loop declares a persona fallback. */
	has_persona_fallback?: boolean;
	/** Whether the node is being revised inside an active review loop. */
	in_review_loop?: boolean;
	/** Currently active/committed successor not yet recorded in `attempts` (keeps status accurate on the last attempt). */
	active_attempt?: {
		attempt: number;
		model: string;
		thinking?: string;
		rung_index: number;
		try_in_rung: number;
	};
}

export interface LadderSummary {
	current_rung_index: number;
	total_rungs: number;
	current_try_in_rung: number;
	rung_tries_allowed: number;
	current_model: string;
	current_thinking?: string;
	skipped_rungs: number[];
	used_tries_by_rung: number[];
	total_tries_allowed: number;
	total_tries_used: number;
	next_step: LadderNextStep;
}

export interface SkippedLadderRung {
	/** 1-based rung number. */
	rung: number;
	model: string;
	cause?: ModelFailureCause;
}

/** Return unique rungs skipped as unreachable, ordered by rung number. */
export function skippedLadderRungs(attempts: readonly LadderAttemptRecord[] | undefined): SkippedLadderRung[] {
	if (!attempts?.length) return [];
	const byRung = new Map<number, SkippedLadderRung>();
	for (const att of attempts) {
		if (att.outcome !== "unreachable") continue;
		const rung = att.rung_index + 1;
		const existing = byRung.get(rung);
		if (!existing) {
			byRung.set(rung, {
				rung,
				model: att.model,
				...(att.model_failure_cause ? { cause: att.model_failure_cause } : {}),
			});
		} else if (!existing.cause && att.model_failure_cause) {
			existing.cause = att.model_failure_cause;
		}
	}
	return [...byRung.values()].sort((a, b) => a.rung - b.rung);
}

/** Total number of tries declared across all rungs of a ladder. */
export function totalLadderTries(ladder: readonly ResolvedModelRung[]): number {
	return ladder.reduce((sum, rung) => sum + rung.tries, 0);
}

/** Remaining tries available across non-skipped rungs after `attempts`. */
export function remainingLadderTries(
	ladder: readonly ResolvedModelRung[],
	attempts: readonly LadderAttemptRecord[],
): number {
	const { usedByRung, skipped } = advanceStats(ladder, attempts);
	let remaining = 0;
	for (let i = 0; i < ladder.length; i++) {
		if (skipped.has(i)) continue;
		const rung = ladder[i]!;
		remaining += Math.max(0, rung.tries - (usedByRung[i] ?? 0));
	}
	return remaining;
}

/**
 * Classify one attempt outcome according to the ladder spec:
 * - Blocked write scope, unproven stop, or interrupted launch stop for attention.
 * - Cancellation and waiting for a person never use up a try.
 * - Unreachable model marks its rung skipped for the rest of the ladder.
 * - `partial` counts as an unsuccessful try; `success` finishes (unless rejected in a loop).
 * - Failure, crash, timeout, missing result, or unclear evidence count as unsuccessful.
 */
export function classifyAttemptOutcome(input: LadderOutcomeInput): LadderAttemptOutcome {
	if (input.stop_unproven || input.interrupted || input.write_scope_blocked) {
		return "stopped_for_attention";
	}
	if (input.cancelled || input.waiting_for_human) {
		return "not_counted";
	}
	if (input.model_failure_cause !== undefined) {
		return "unreachable";
	}
	if (input.has_result && input.status === "success") {
		return input.rejected ? "rejected" : "successful";
	}
	if (input.has_result && input.status === "partial") {
		return "unsuccessful";
	}
	return "unsuccessful";
}

function advanceStats(ladder: readonly ResolvedModelRung[], attempts: readonly LadderAttemptRecord[]) {
	const usedByRung = ladder.map(() => 0);
	const skipped = new Set<number>();
	let stoppedReason: string | undefined;
	for (const att of attempts) {
		if (att.outcome === "stopped_for_attention") {
			stoppedReason ??= att.reason ?? `Attempt ${att.attempt} (${att.model}) stopped for attention`;
			continue;
		}
		if (att.rung_index < 0 || att.rung_index >= ladder.length) continue;
		if (att.outcome === "unreachable") {
			skipped.add(att.rung_index);
		} else if (att.outcome === "unsuccessful" || att.outcome === "rejected") {
			usedByRung[att.rung_index] = (usedByRung[att.rung_index] ?? 0) + 1;
		}
	}
	return { usedByRung, skipped, stoppedReason };
}

function findNextAvailableRung(
	ladder: readonly ResolvedModelRung[],
	usedByRung: readonly number[],
	skipped: ReadonlySet<number>,
): { rung_index: number; try_in_rung: number; rung: ResolvedModelRung } | undefined {
	for (let i = 0; i < ladder.length; i++) {
		if (skipped.has(i)) continue;
		const rung = ladder[i]!;
		const used = usedByRung[i] ?? 0;
		if (used < rung.tries) {
			return { rung_index: i, try_in_rung: used + 1, rung };
		}
	}
	return undefined;
}

function describeFailureReason(att: LadderAttemptRecord): string {
	if (att.outcome === "unreachable") {
		return att.reason ?? `${att.model} was unreachable`;
	}
	if (att.status === "partial") {
		return att.reason ? `partial result: ${att.reason}` : "partial result";
	}
	if (att.outcome === "rejected") {
		return att.reason ? `rejected: ${att.reason}` : "rejected by review";
	}
	return att.reason ?? "attempt failed";
}

/**
 * Pure state machine deciding what a ladder node does next and why.
 * Every consumer (worker, launcher, status, recovery, reports) delegates here.
 */
export function decideLadderStep(ctx: LadderContext): LadderNextStep {
	const { ladder, attempts, remaining_run_budget, cap_label, has_persona_fallback, in_review_loop } = ctx;
	if (ladder.length === 0) {
		return { action: "needs_attention", reason: "Model ladder is empty" };
	}

	const { usedByRung, skipped, stoppedReason } = advanceStats(ladder, attempts);
	if (stoppedReason !== undefined) {
		return { action: "needs_attention", reason: stoppedReason };
	}

	if (attempts.length === 0) {
		const first = ladder[0]!;
		return {
			action: "fresh_same_rung",
			rung_index: 0,
			try_in_rung: 1,
			next_attempt: 1,
			model: first.model,
			...(first.thinking !== undefined ? { thinking: first.thinking } : {}),
			reason: `Initial attempt on ${first.model} (try 1/${first.tries}, rung 1/${ladder.length})`,
		};
	}

	const last = attempts[attempts.length - 1]!;
	if (last.outcome === "successful") {
		return {
			action: "finished",
			final_outcome: "success",
			reason: last.reason ?? `Succeeded on ${last.model} (attempt ${last.attempt})`,
		};
	}
	if (last.outcome === "not_counted") {
		return {
			action: "needs_attention",
			reason: last.reason ?? `Attempt ${last.attempt} (${last.model}) did not count and cannot auto-advance`,
		};
	}

	const skippedIndices = [...skipped].sort((a, b) => a - b);
	const unreachableModels = skippedIndices.map(i => ladder[i]!.model);
	const skippedNote = unreachableModels.length > 0
		? ` (skipped as unreachable: ${unreachableModels.join(", ")})`
		: "";
	let lastCountedTry: LadderAttemptRecord | undefined;
	for (let i = attempts.length - 1; i >= 0; i--) {
		const att = attempts[i]!;
		if (att.outcome !== "unreachable" && att.outcome !== "not_counted") {
			lastCountedTry = att;
			break;
		}
	}
	if (
		in_review_loop &&
		last.outcome === "unreachable" &&
		lastCountedTry?.status === "partial" &&
		lastCountedTry.review_attempt !== undefined &&
		lastCountedTry.outcome === "successful"
	) {
		return {
			action: "finished",
			final_outcome: "success",
			standing_instance_id: lastCountedTry.instance_id,
			standing_attempt_id: lastCountedTry.attempt_id,
			...(unreachableModels.length > 0 ? { unreachable_models: unreachableModels } : {}),
			reason: lastCountedTry.reason ?? `Approved on ${lastCountedTry.model} (attempt ${lastCountedTry.attempt})${skippedNote}`,
		};
	}
	const nextSlot = findNextAvailableRung(ladder, usedByRung, skipped);
	if (nextSlot) {
		// In a review loop, a rejection with tries remaining on the same rung continues in session.
		if (
			in_review_loop &&
			last.outcome === "rejected" &&
			nextSlot.rung_index === last.rung_index
		) {
			return {
				action: "continue_in_session",
				reason: `Continuing in session on ${nextSlot.rung.model} (try ${nextSlot.try_in_rung}/${nextSlot.rung.tries}, rung ${nextSlot.rung_index + 1}/${ladder.length}): ${describeFailureReason(last)}`,
			};
		}

		if (remaining_run_budget !== undefined && remaining_run_budget <= 0) {
			const cap = cap_label ?? "max_total_attempts";
			const lastPartial = last.status === "partial";
			return {
				action: "finished",
				final_outcome: lastPartial ? "partial" : "exhausted",
				capped_by: cap,
				...(lastPartial ? { last_partial_stands: true } : {}),
				...(unreachableModels.length > 0 ? { unreachable_models: unreachableModels } : {}),
				reason: `Ladder cut short by ${cap} after attempt ${last.attempt} (${last.model}): ${describeFailureReason(last)}`,
			};
		}

		const nextAttempt = last.attempt + 1;
		const lastWasUnreachable = last.outcome === "unreachable";
		if (!lastWasUnreachable && nextSlot.rung_index === last.rung_index) {
			return {
				action: "fresh_same_rung",
				rung_index: nextSlot.rung_index,
				try_in_rung: nextSlot.try_in_rung,
				next_attempt: nextAttempt,
				model: nextSlot.rung.model,
				...(nextSlot.rung.thinking !== undefined ? { thinking: nextSlot.rung.thinking } : {}),
				reason: `Retrying on ${nextSlot.rung.model} (try ${nextSlot.try_in_rung}/${nextSlot.rung.tries}, rung ${nextSlot.rung_index + 1}/${ladder.length}) after attempt ${last.attempt}: ${describeFailureReason(last)}`,
			};
		}

		const escalationCause = lastWasUnreachable
			? `rung ${last.rung_index + 1} (${last.model}) skipped as unreachable (model unavailable)`
			: `rung ${last.rung_index + 1} (${last.model}) exhausted after ${usedByRung[last.rung_index] ?? 0}/${ladder[last.rung_index]?.tries ?? 0} tries`;
		return {
			action: "next_rung",
			rung_index: nextSlot.rung_index,
			try_in_rung: nextSlot.try_in_rung,
			next_attempt: nextAttempt,
			model: nextSlot.rung.model,
			...(nextSlot.rung.thinking !== undefined ? { thinking: nextSlot.rung.thinking } : {}),
			reason: `Escalating to ${nextSlot.rung.model} (try ${nextSlot.try_in_rung}/${nextSlot.rung.tries}, rung ${nextSlot.rung_index + 1}/${ladder.length}) because ${escalationCause}: ${describeFailureReason(last)}`,
		};
	}

	// All rungs exhausted or skipped.
	const allSkipped = skipped.size === ladder.length;
	const endedUnreachable = allSkipped || last.outcome === "unreachable";
	if (has_persona_fallback) {
		return {
			action: "persona_fallback",
			reason: allSkipped
				? `All ${ladder.length} ladder rung(s) skipped as unreachable (${unreachableModels.join(", ")}); handing off to persona fallback`
				: `Model ladder exhausted after ${attempts.length} attempt(s)${skippedNote}; handing off to persona fallback: ${describeFailureReason(last)}`,
		};
	}
	if (last.status === "partial" && last.outcome !== "rejected") {
		return {
			action: "finished",
			final_outcome: "partial",
			last_partial_stands: true,
			...(unreachableModels.length > 0 ? { unreachable_models: unreachableModels } : {}),
			reason: `Model ladder exhausted on last try with partial result on ${last.model} (attempt ${last.attempt})${skippedNote}; partial result stands: ${describeFailureReason(last)}`,
		};
	}
	if (endedUnreachable) {
		if (lastCountedTry?.status === "partial" && lastCountedTry.outcome !== "rejected") {
			return {
				action: "finished",
				final_outcome: "partial",
				last_partial_stands: true,
				standing_instance_id: lastCountedTry.instance_id,
				standing_attempt_id: lastCountedTry.attempt_id,
				ended_unreachable: true,
				...(unreachableModels.length > 0 ? { unreachable_models: unreachableModels } : {}),
				reason: `Model ladder ended after ${attempts.length} attempt(s) across ${ladder.length} rung(s); remaining model(s) unreachable (${unreachableModels.join(", ")}); last try partial result on ${lastCountedTry.model} (attempt ${lastCountedTry.attempt}) stands: ${describeFailureReason(lastCountedTry)}`,
			};
		}
		if (lastCountedTry?.status === "partial" && lastCountedTry.outcome === "rejected" && lastCountedTry.review_attempt !== undefined) {
			return {
				action: "finished",
				final_outcome: "failure",
				standing_instance_id: lastCountedTry.instance_id,
				standing_attempt_id: lastCountedTry.attempt_id,
				ended_unreachable: true,
				...(unreachableModels.length > 0 ? { unreachable_models: unreachableModels } : {}),
				reason: `Model ladder ended after ${attempts.length} attempt(s) across ${ladder.length} rung(s); remaining model(s) unreachable (${unreachableModels.join(", ")}): ${describeFailureReason(lastCountedTry)}`,
			};
		}
	}
	return {
		action: "finished",
		final_outcome: "failure",
		...(endedUnreachable ? { ended_unreachable: true } : {}),
		...(unreachableModels.length > 0 ? { unreachable_models: unreachableModels } : {}),
		reason: allSkipped
			? `All ${ladder.length} ladder rung(s) skipped as unreachable (${unreachableModels.join(", ")}): ${describeFailureReason(last)}`
			: endedUnreachable
				? `Model ladder ended after ${attempts.length} attempt(s) across ${ladder.length} rung(s); remaining model(s) unreachable (${unreachableModels.join(", ")}): ${describeFailureReason(last)}`
				: `Model ladder exhausted after ${attempts.length} attempt(s) across ${ladder.length} rung(s)${skippedNote}: ${describeFailureReason(last)}`,
	};
}

/**
 * Determine which rung and try-within-rung a new (next) attempt belongs to,
 * given the ladder and the already-recorded attempts before it.
 */
export function slotForNextAttempt(
	ladder: readonly ResolvedModelRung[],
	priorAttempts: readonly LadderAttemptRecord[],
): { rung_index: number; try_in_rung: number; rung: ResolvedModelRung } | undefined {
	const { usedByRung, skipped } = advanceStats(ladder, priorAttempts);
	return findNextAvailableRung(ladder, usedByRung, skipped);
}

/** Summarize the current ladder state for status, widgets, and reports. */
export function summarizeLadder(ctx: LadderContext): LadderSummary {
	const { usedByRung, skipped } = advanceStats(ctx.ladder, ctx.attempts);
	const next_step = decideLadderStep(ctx);
	const total_tries_allowed = totalLadderTries(ctx.ladder);
	const total_tries_used = usedByRung.reduce((sum, n) => sum + n, 0);
	const last = ctx.attempts.length ? ctx.attempts[ctx.attempts.length - 1]! : undefined;
	const active = ctx.active_attempt;
	const activeRungIndex = active
		? active.rung_index
		: next_step.action === "fresh_same_rung" || next_step.action === "next_rung"
			? next_step.rung_index
			: last?.rung_index ?? 0;
	const activeRung = ctx.ladder[activeRungIndex] ?? ctx.ladder[0]!;
	const activeTry = active
		? active.try_in_rung
		: next_step.action === "fresh_same_rung" || next_step.action === "next_rung"
			? next_step.try_in_rung
			: last?.try_in_rung ?? 1;
	const currentModel = active?.model ?? activeRung.model;
	const currentThinking = active ? active.thinking : activeRung.thinking;
	return {
		current_rung_index: activeRungIndex,
		total_rungs: ctx.ladder.length,
		current_try_in_rung: activeTry,
		rung_tries_allowed: activeRung.tries,
		current_model: currentModel,
		...(currentThinking !== undefined ? { current_thinking: currentThinking } : {}),
		skipped_rungs: [...skipped].sort((a, b) => a - b),
		used_tries_by_rung: usedByRung,
		total_tries_allowed,
		total_tries_used,
		next_step,
	};
}

export const SHARED_CHECKOUT_REWRITE_NOTE = "Some checkout changes may belong to other nodes; leave changes outside your own assignment and declared write paths alone.";

/**
 * Format earlier attempt reports for a fresh successor agent prompt,
 * explicitly stating that earlier changes remain in the checkout and may be rewritten.
 */
export function formatLadderAttemptHistory(
	attempts: readonly LadderAttemptRecord[],
	options: { sharedCheckout?: boolean } = {},
): string {
	if (attempts.length === 0) return "";
	const lines = attempts.map(att => {
		const outcomeLabel = att.outcome === "unreachable"
			? `unavailable — skipped as unreachable${att.model_failure_cause ? ` (${att.model_failure_cause})` : ""}`
			: att.status ?? att.outcome;
		const reasonText = att.reason ? ` — ${att.reason}` : "";
		return `- Attempt ${att.attempt} (${att.model}, rung ${att.rung_index + 1}, try ${att.try_in_rung}): ${outcomeLabel}${reasonText}`;
	});
	return [
		"Earlier attempts on this node:",
		...lines,
		"Earlier changes remain in the checkout and may be rewritten.",
		...(options.sharedCheckout ? [SHARED_CHECKOUT_REWRITE_NOTE] : []),
	].join("\n");
}

export interface ReportLadderAttempt {
	attempt: number;
	instance_id?: string;
	attempt_id?: string;
	fallback_persona?: string;
	model: string;
	thinking?: string;
	/** 1-based rung number. */
	rung: number;
	total_rungs: number;
	try_in_rung: number;
	rung_tries: number;
	outcome: LadderAttemptOutcome;
	status?: "success" | "partial" | "failure";
	model_failure_cause?: ModelFailureCause;
	reason?: string;
	/** Why the ladder moved on after this attempt, derived via `decideLadderStep`. */
	next_reason?: string;
	usage?: CompletionUsageState;
}

export interface ReportLadderUsageByModel {
	model: string;
	input: number;
	cache_read: number;
	cache_write: number;
	output: number;
	attempts: number;
}

export interface ReportLadderHistory {
	version: 1;
	attempts: ReportLadderAttempt[];
	skipped_rungs: SkippedLadderRung[];
	usage_by_model: ReportLadderUsageByModel[];
	usage_unavailable_count: number;
	usage_unavailable_by_reason: Partial<Record<"pre_ledger_version" | "usage_not_recorded", number>>;
}

/**
 * Build the report-facing ladder attempt history, skipped rungs, and per-model token usage.
 * Uses `decideLadderStep` to derive each attempt's reason for moving on (single-derivation rule).
 */
export function buildLadderReportHistory(
	ladder: readonly ResolvedModelRung[],
	attempts: readonly LadderAttemptRecord[],
	options: { in_review_loop?: boolean; has_persona_fallback?: boolean } = {},
): ReportLadderHistory {
	const totalRungs = ladder.length;
	const reportAttempts: ReportLadderAttempt[] = [];
	const usageByModel = new Map<string, ReportLadderUsageByModel>();
	let usageUnavailableCount = 0;
	const usageUnavailableByReason: Partial<Record<"pre_ledger_version" | "usage_not_recorded", number>> = {};

	for (let i = 0; i < attempts.length; i++) {
		const att = attempts[i]!;
		const rung = ladder[att.rung_index];
		let nextReason: string | undefined;
		if (i < attempts.length - 1 || options.has_persona_fallback) {
			const step = decideLadderStep({
				ladder,
				attempts: attempts.slice(0, i + 1),
				in_review_loop: options.in_review_loop,
				has_persona_fallback: options.has_persona_fallback,
			});
			if (i < attempts.length - 1 || step.action === "persona_fallback") {
				nextReason = step.reason;
			}
		}
		if (att.usage) {
			if (att.usage.status === "recorded") {
				const u = att.usage.usage;
				const existing = usageByModel.get(u.model);
				if (existing) {
					existing.input += u.input;
					existing.cache_read += u.cache_read;
					existing.cache_write += u.cache_write;
					existing.output += u.output;
					existing.attempts += 1;
				} else {
					usageByModel.set(u.model, {
						model: u.model,
						input: u.input,
						cache_read: u.cache_read,
						cache_write: u.cache_write,
						output: u.output,
						attempts: 1,
					});
				}
			} else if (att.usage.status === "unavailable") {
				usageUnavailableCount += 1;
				usageUnavailableByReason[att.usage.reason] = (usageUnavailableByReason[att.usage.reason] ?? 0) + 1;
			}
		}
		reportAttempts.push({
			attempt: att.attempt,
			instance_id: att.instance_id,
			attempt_id: att.attempt_id,
			model: att.model,
			...(att.thinking !== undefined ? { thinking: att.thinking } : {}),
			rung: att.rung_index + 1,
			total_rungs: totalRungs,
			try_in_rung: att.try_in_rung,
			rung_tries: rung?.tries ?? att.try_in_rung,
			outcome: att.outcome,
			...(att.status ? { status: att.status } : {}),
			...(att.model_failure_cause ? { model_failure_cause: att.model_failure_cause } : {}),
			...(att.reason ? { reason: att.reason } : {}),
			...(nextReason ? { next_reason: nextReason } : {}),
			...(att.usage ? { usage: att.usage } : {}),
		});
	}

	return {
		version: 1,
		attempts: reportAttempts,
		skipped_rungs: skippedLadderRungs(attempts),
		usage_by_model: [...usageByModel.values()].sort((a, b) => a.model.localeCompare(b.model)),
		usage_unavailable_count: usageUnavailableCount,
		usage_unavailable_by_reason: usageUnavailableByReason,
	};
}

/**
 * Append persona fallback attempts (from either a fallback ladder or a single-model fallback)
 * onto a builder's `ReportLadderHistory`, merging skipped rungs and per-model token usage.
 */
export function appendFallbackToLadderHistory(
	base: ReportLadderHistory,
	fbLadder: readonly ResolvedModelRung[],
	fbAttempts: readonly LadderAttemptRecord[],
	fallbackPersona: string,
): ReportLadderHistory {
	if (fbAttempts.length === 0) return base;
	const fbHistory = buildLadderReportHistory(fbLadder, fbAttempts, { in_review_loop: true, has_persona_fallback: false });
	const usageByModel = new Map<string, ReportLadderUsageByModel>();
	for (const entry of [...base.usage_by_model, ...fbHistory.usage_by_model]) {
		const existing = usageByModel.get(entry.model);
		if (existing) {
			existing.input += entry.input;
			existing.cache_read += entry.cache_read;
			existing.cache_write += entry.cache_write;
			existing.output += entry.output;
			existing.attempts += entry.attempts;
		} else {
			usageByModel.set(entry.model, { ...entry });
		}
	}
	const unavailByReason: Partial<Record<"pre_ledger_version" | "usage_not_recorded", number>> = {
		...base.usage_unavailable_by_reason,
	};
	for (const [reason, count] of Object.entries(fbHistory.usage_unavailable_by_reason) as Array<["pre_ledger_version" | "usage_not_recorded", number]>) {
		unavailByReason[reason] = (unavailByReason[reason] ?? 0) + count;
	}
	return {
		version: 1,
		attempts: [
			...base.attempts,
			...fbHistory.attempts.map(att => ({ ...att, fallback_persona: fallbackPersona })),
		],
		skipped_rungs: [...base.skipped_rungs, ...fbHistory.skipped_rungs],
		usage_by_model: [...usageByModel.values()].sort((a, b) => a.model.localeCompare(b.model)),
		usage_unavailable_count: base.usage_unavailable_count + fbHistory.usage_unavailable_count,
		usage_unavailable_by_reason: unavailByReason,
	};
}

/**
 * Whether a finalized ladder record represents a used-up ladder that must raise an exhaustion
 * request and block automatic factory Restart.
 *
 * - A ladder cut short by a run-wide cap (`capped_by`) is always treated as used up.
 * - A ladder that ended because every rung, or the last remaining one, was unreachable
 *   (`ended_unreachable` without `capped_by`) is NOT used up: Restart applies as normal.
 * - A ladder used up with an uncapped standing `partial` is treated as used up when the run
 *   ended `failed` or `blocked` (e.g., blocking a dependent that requires success).
 */
export function isLadderExhaustionFinal(
	final: {
		final_outcome: string;
		ended_unreachable?: boolean;
		capped_by?: string;
	},
	options?: { runFailedOrBlocked?: boolean },
): boolean {
	if (final.final_outcome === "success" || final.final_outcome === "cancelled" || final.final_outcome === "blocked") {
		return false;
	}
	if (final.capped_by) return true;
	if (final.ended_unreachable) return false;
	if (final.final_outcome === "partial") return options?.runFailedOrBlocked === true;
	return final.final_outcome === "failure" || final.final_outcome === "exhausted";
}

/**
 * Whether a finalization `exhausted.reason` text is one produced by `decideLadderStep`
 * or `ladder-runner.ts` for a model ladder.
 */
export function isLadderExhaustionReason(reason: string): boolean {
	return reason.startsWith("Model ladder exhausted")
		|| reason.startsWith("Model ladder cut short by ")
		|| reason.startsWith("Ladder cut short by ")
		|| reason.startsWith("Model ladder ended after ")
		|| /^All \d+ ladder rung\(s\) skipped as unreachable\b/.test(reason);
}

function truncateText(text: string, maxLen: number): string {
	const cleaned = text.replace(/\0/g, "").replace(/\s+/g, " ").trim();
	if (cleaned.length <= maxLen) return cleaned;
	return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

/** Summarize what each rung of a ladder tried, in rung order (bounded, deterministic). */
export function formatLadderRungSummary(
	ladder: readonly ResolvedModelRung[],
	attempts: readonly LadderAttemptRecord[],
): string {
	if (ladder.length === 0) return "";
	const { usedByRung, skipped } = advanceStats(ladder, attempts);
	const parts: string[] = [];
	for (let i = 0; i < ladder.length; i++) {
		const rung = ladder[i]!;
		const used = usedByRung[i] ?? 0;
		const tryWord = rung.tries === 1 ? "try" : "tries";
		const rungAttempts = attempts.filter(att => att.rung_index === i);
		const modelLabel = rung.thinking ? `${rung.model}:${rung.thinking}` : rung.model;
		if (skipped.has(i)) {
			const cause = rungAttempts.find(att => att.outcome === "unreachable" && att.model_failure_cause)?.model_failure_cause;
			const causeNote = cause ? `, ${cause}` : "";
			parts.push(`rung ${i + 1}/${ladder.length} ${modelLabel}: skipped as unreachable (${used}/${rung.tries} ${tryWord}${causeNote})`);
			continue;
		}
		if (used === 0) {
			parts.push(`rung ${i + 1}/${ladder.length} ${modelLabel}: 0/${rung.tries} ${tryWord} (not run)`);
			continue;
		}
		let failed = 0;
		let rejected = 0;
		let partial = 0;
		let stopped = 0;
		for (const att of rungAttempts) {
			if (att.outcome === "rejected") rejected++;
			else if (att.outcome === "stopped_for_attention") stopped++;
			else if (att.outcome === "unsuccessful") {
				if (att.status === "partial") partial++;
				else failed++;
			}
		}
		const details: string[] = [];
		if (failed > 0) details.push(`${failed} failed`);
		if (rejected > 0) details.push(`${rejected} rejected`);
		if (partial > 0) details.push(`${partial} partial`);
		if (stopped > 0) details.push(`${stopped} stopped`);
		parts.push(`rung ${i + 1}/${ladder.length} ${modelLabel}: ${used}/${rung.tries} ${tryWord}${details.length ? ` (${details.join(", ")})` : ""}`);
	}
	return parts.join("; ");
}

/** Build the operator-facing copy for a used-up model ladder exhaustion request (bounded for SQLite request storage). */
export function buildLadderExhaustionCopy(params: {
	runId: string;
	nodeId: string;
	rootInstanceId: string;
	ladder: readonly ResolvedModelRung[];
	attempts: readonly LadderAttemptRecord[];
	final: {
		final_outcome: string;
		reason: string;
		capped_by?: string;
		unreachable_models?: string[];
	};
	reviewKey?: string;
	onExhausted: "needs_attention" | "failed";
	fallbackNote?: string;
}): {
	question: string;
	reason: string;
	evidence: string[];
	exhaustion: { blocked_by: "loop_limit" | "run_budget"; on_exhausted: "needs_attention" | "failed" };
} {
	const { runId, nodeId, rootInstanceId, ladder, attempts, final, reviewKey, onExhausted, fallbackNote } = params;
	const rungSummary = formatLadderRungSummary(ladder, attempts);
	const question = truncateText(
		`Node ${nodeId} used up its model ladder. What should happen next?`,
		500,
	);
	const reasonParts = [
		rungSummary ? `Node ${nodeId}: ${rungSummary}` : `Node ${nodeId} used up its model ladder`,
		final.capped_by ? `cut short by ${final.capped_by}` : undefined,
		final.reason ? truncateText(final.reason, 400) : undefined,
		fallbackNote ? truncateText(fallbackNote, 400) : undefined,
		`plan on_exhausted: ${onExhausted}.`,
	].filter((p): p is string => Boolean(p));
	const reason = truncateText(reasonParts.join("; "), 1900);
	const evidence: string[] = [
		truncateText(
			`Run ${runId}, node ${nodeId} (${rootInstanceId}), ladder ${final.final_outcome}${reviewKey ? `, finalized review ${reviewKey}` : ""}`,
			490,
		),
	];
	if (rungSummary) evidence.push(truncateText(`Rungs: ${rungSummary}`, 490));
	if (final.capped_by) evidence.push(truncateText(`Cut short by ${final.capped_by}`, 490));
	if (final.unreachable_models?.length) {
		evidence.push(truncateText(`Skipped unreachable model(s): ${final.unreachable_models.join(", ")}`, 490));
	}
	if (fallbackNote) evidence.push(truncateText(fallbackNote, 490));
	return {
		question,
		reason,
		evidence,
		exhaustion: {
			blocked_by: final.capped_by ? "run_budget" : "loop_limit",
			on_exhausted: onExhausted,
		},
	};
}
