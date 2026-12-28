import type { DecisionPlan, PlannedDecision, PlannedFallback } from "./decisions.ts";
import { totalLadderTries } from "./model-ladder.ts";
import type { ResolvedModelRung } from "./model-utils.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export type { PlannedFallback };

export interface ReviewLoop extends PlannedDecision {
	reviewer: string;
	target: string;
	members: string[];
	/** Non-builder roots with ladders; their replacement attempts retain the loop iteration number. */
	member_ladders?: string[];
}

export interface ReviewPlan {
	max_total_attempts: number;
	max_total_attempts_source: DecisionPlan["max_total_attempts_source"];
	node_count: number;
	loops: ReviewLoop[];
}

export const ESCALATION_ACTIVE_PHASES = [
	"committed",
	"fencing_original",
	"launching",
	"admitted",
	"completed",
	"failed",
	"uncertain",
] as const;
export type EscalationPhase = typeof ESCALATION_ACTIVE_PHASES[number];
/** Whether the escalation has reached a terminal outcome (it completed or failed to start). `uncertain` is not settled: it fails closed and holds ownership. */
export const escalationSettled = (phase: EscalationPhase): boolean => phase === "completed" || phase === "failed";

export const attemptNumber = (id?: string): number => Number(id?.split(".").at(-1) ?? 1);
export const attemptKey = (plan: ReviewPlan | undefined, instance: string, attempt = 1): string =>
	plan ? `${instance}.${attempt}` : instance;

export const fallbackAttemptNumber = (loop: Pick<ReviewLoop, "max_revisions">): number =>
	loop.max_revisions + 2;

export const fallbackTriesOf = (fallback?: Pick<PlannedFallback, "model_ladder">): number =>
	fallback ? (fallback.model_ladder?.length ? totalLadderTries(fallback.model_ladder) : 1) : 0;

export const lastFallbackAttemptNumber = (loop: Pick<ReviewLoop, "max_revisions" | "fallback">): number =>
	loop.max_revisions + 1 + fallbackTriesOf(loop.fallback);

export const fallbackInstanceForTarget = (targetInstance: string): string => `${targetInstance}-fallback`;

export const isFallbackInstance = (
	loop: ReviewLoop | undefined,
	instance: string,
): loop is ReviewLoop & { fallback: PlannedFallback & { instance_id: string } } =>
	loop?.fallback?.instance_id === instance;

export const reviewLoopFor = (plan: ReviewPlan | undefined, instance: string) =>
	plan?.loops.find(loop => loop.members.includes(instance) || isFallbackInstance(loop, instance));

function validStringList(value: unknown): boolean {
	return Array.isArray(value) && value.every(item => typeof item === "string" && item.length > 0);
}

function validModelLadder(value: unknown): value is ResolvedModelRung[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > 5) return false;
	let total = 0;
	for (const rung of value) {
		if (!isRecord(rung) || typeof rung.model !== "string" || rung.model.length === 0 ||
			typeof rung.tries !== "number" || !Number.isInteger(rung.tries) || rung.tries < 1 || rung.tries > 10 ||
			(rung.thinking !== undefined && (typeof rung.thinking !== "string" || rung.thinking.length === 0))) {
			return false;
		}
		total += rung.tries;
	}
	return total <= 10;
}

function validFallback(loop: Record<string, unknown>, instance: (value: unknown) => boolean, ids: Set<string>): boolean {
	const fb = loop.fallback;
	if (!isRecord(fb) || loop.structured_review !== true || !Array.isArray(loop.members) || loop.members.length !== 2) return false;
	if (typeof fb.persona !== "string" || fb.persona.length === 0) return false;
	if (!instance(fb.instance_id) || ids.has(fb.instance_id as string)) return false;
	ids.add(fb.instance_id as string);
	for (const key of ["persona_file", "persona_source", "persona_content_sha256", "model", "thinking", "system_prompt_sha256"] as const) {
		if (fb[key] !== undefined && (typeof fb[key] !== "string" || (fb[key] as string).length === 0)) return false;
	}
	for (const key of ["tools", "extensions", "allowed_skills"] as const) {
		if (fb[key] !== undefined && !validStringList(fb[key])) return false;
	}
	for (const key of ["inherit_extensions", "inherit_mcp", "inherit_skills", "context_files"] as const) {
		if (fb[key] !== undefined && typeof fb[key] !== "boolean") return false;
	}
	if (fb.model_ladder !== undefined && !validModelLadder(fb.model_ladder)) return false;
	return true;
}

export function parseReviewPlan(raw: unknown): ReviewPlan {
	if (!isRecord(raw) || !Number.isSafeInteger(raw.max_total_attempts) || Number(raw.max_total_attempts) < 1 ||
		!["request", "project", "global", "built-in"].includes(String(raw.max_total_attempts_source)) ||
		!Number.isSafeInteger(raw.node_count) || Number(raw.node_count) < 1 || !Array.isArray(raw.loops) || !raw.loops.length) {
		throw new Error("Invalid persisted review plan");
	}
	const instance = (value: unknown) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) && !value.includes("..");
	const ids = new Set<string>();
	let fallbackCount = 0;
	for (const loop of raw.loops) {
		if (!isRecord(loop)) throw new Error("Invalid persisted review loop");
		const hasBuilderLadder = loop.builder_ladder_tries !== undefined;
		const validBuilderLadder = !hasBuilderLadder || (
			typeof loop.builder_ladder_tries === "number" &&
			Number.isInteger(loop.builder_ladder_tries) &&
			loop.builder_ladder_tries >= 1 &&
			loop.builder_ladder_tries <= 10 &&
			Number(loop.max_revisions) === loop.builder_ladder_tries - 1
		);
		const validMaxRevisions = Number.isInteger(loop.max_revisions) &&
			Number(loop.max_revisions) >= (hasBuilderLadder ? 0 : 1) &&
			Number(loop.max_revisions) <= 10;
		if (!instance(loop.reviewer) || !instance(loop.target) || !Array.isArray(loop.members) ||
			!loop.members.includes(loop.reviewer) || !loop.members.includes(loop.target) ||
			!loop.members.every(id => instance(id) && !ids.has(id) && ids.add(id)) ||
			!validBuilderLadder || !validMaxRevisions ||
			(loop.member_ladders !== undefined && (!Array.isArray(loop.member_ladders) || loop.member_ladders.length === 0 ||
				new Set(loop.member_ladders).size !== loop.member_ladders.length ||
				!loop.member_ladders.every(id => id !== loop.target && (loop.members as unknown[]).includes(id)))) ||
			![loop.field, loop.approve, loop.reject].every(value => typeof value === "string" && value.length > 0) ||
			loop.approve === loop.reject || !["needs_attention", "failed"].includes(String(loop.on_exhausted)) ||
			(loop.reject_exit_codes !== undefined && (
				!Array.isArray(loop.reject_exit_codes) || loop.reject_exit_codes.length === 0 ||
				!loop.reject_exit_codes.every(c => typeof c === "number" && Number.isInteger(c) && c >= 1 && c <= 255) ||
				new Set(loop.reject_exit_codes).size !== loop.reject_exit_codes.length
			)) ||
			(loop.structured_review !== undefined && typeof loop.structured_review !== "boolean") ||
			(loop.structured_review === true && (loop.field === "findings" || loop.reject_exit_codes !== undefined)) ||
			(loop.fallback !== undefined && !validFallback(loop, instance, ids))) {
			throw new Error("Invalid persisted review loop");
		}
		if (loop.fallback !== undefined) {
			fallbackCount += 1;
			if (fallbackCount > 1) throw new Error("Invalid persisted review loop");
		}
	}
	return raw as unknown as ReviewPlan;
}
