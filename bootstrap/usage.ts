/**
 * Shared usage-event parsing and per-attempt token ledger helpers.
 * Single source of truth imported by both `subagent-widget.ts` and `bootstrap/worker.ts`.
 * No currency cost, price tables, or money figures are stored or computed here.
 */

import { DELEGATE_VERSION } from "./delegate-evidence.ts";

export const COMPLETION_USAGE_VERSION = 10;

export interface CompletionUsage {
	input: number;
	cache_read: number;
	cache_write: number;
	output: number;
	model: string;
}

export type CompletionUsageState =
	| { status: "recorded"; usage: CompletionUsage }
	| { status: "none_by_design"; reason: "command_node" }
	| { status: "unavailable"; reason: "pre_ledger_version" | "usage_not_recorded" };

export interface ParsedMessageUsage {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	model?: string;
}

const USAGE_KEYS = new Set(["input", "cache_read", "cache_write", "output", "model"]);

function isRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function formatMessageModel(message: Record<string, unknown>): string | undefined {
	if (typeof message.model !== "string" || !message.model.trim() || message.model.includes("\0")) return undefined;
	const model = message.model.trim();
	if (typeof message.provider === "string" && message.provider.trim() && !message.provider.includes("\0")) {
		const provider = message.provider.trim();
		return model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
	}
	return model;
}

/**
 * Parse token counts (and assistant model when present) from a Pi `message_end` event.
 * Matches the widget's event contract (`assistant` and `toolResult` messages carrying `usage`).
 */
export function extractMessageUsage(event: unknown): ParsedMessageUsage | undefined {
	if (!isRecordValue(event) || event.type !== "message_end") return undefined;
	const message = event.message;
	if (!isRecordValue(message)) return undefined;
	if (message.role !== "assistant" && message.role !== "toolResult") return undefined;
	const usage = message.usage;
	if (!isRecordValue(usage)) return undefined;
	const input = finiteNonNegative(usage.input);
	const cacheRead = finiteNonNegative(usage.cacheRead);
	const cacheWrite = finiteNonNegative(usage.cacheWrite);
	const output = finiteNonNegative(usage.output);
	if (input === undefined && cacheRead === undefined && cacheWrite === undefined && output === undefined) {
		return undefined;
	}
	const model = message.role === "assistant" ? formatMessageModel(message) : undefined;
	return {
		input: input ?? 0,
		cacheRead: cacheRead ?? 0,
		cacheWrite: cacheWrite ?? 0,
		output: output ?? 0,
		...(model ? { model } : {}),
	};
}

export interface AttemptUsageAccumulator {
	recordEvent(event: unknown): boolean;
	reset(): void;
	snapshot(fallbackModel?: string): CompletionUsage | undefined;
}

/** Accumulate per-attempt token counts from `message_end` events without currency fields. */
export function createAttemptUsageAccumulator(): AttemptUsageAccumulator {
	let hasUsage = false;
	let input = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let output = 0;
	let observedModel: string | undefined;

	return {
		recordEvent(event: unknown): boolean {
			const parsed = extractMessageUsage(event);
			if (!parsed) return false;
			hasUsage = true;
			input += parsed.input;
			cacheRead += parsed.cacheRead;
			cacheWrite += parsed.cacheWrite;
			output += parsed.output;
			if (parsed.model) observedModel = parsed.model;
			return true;
		},
		reset(): void {
			hasUsage = false;
			input = 0;
			cacheRead = 0;
			cacheWrite = 0;
			output = 0;
			observedModel = undefined;
		},
		snapshot(fallbackModel?: string): CompletionUsage | undefined {
			if (!hasUsage) return undefined;
			const model = observedModel ?? (typeof fallbackModel === "string" && fallbackModel.trim() ? fallbackModel.trim() : undefined);
			if (!model) return undefined;
			return {
				input: Math.trunc(input),
				cache_read: Math.trunc(cacheRead),
				cache_write: Math.trunc(cacheWrite),
				output: Math.trunc(output),
				model,
			};
		},
	};
}

/** Validate a persisted `WorkerCompletion.usage` object at the read/write boundary. */
export function parseCompletionUsage(raw: unknown): CompletionUsage {
	if (!isRecordValue(raw)) throw new Error("malformed completion usage");
	for (const key of Object.keys(raw)) {
		if (!USAGE_KEYS.has(key)) {
			throw new Error(`unexpected completion usage field ${JSON.stringify(key)}`);
		}
	}
	for (const field of ["input", "cache_read", "cache_write", "output"] as const) {
		const value = raw[field];
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
			throw new Error(`completion usage.${field} must be a non-negative integer`);
		}
	}
	if (typeof raw.model !== "string" || !raw.model.trim() || raw.model.includes("\0")) {
		throw new Error("completion usage.model must be a non-empty string");
	}
	return {
		input: raw.input as number,
		cache_read: raw.cache_read as number,
		cache_write: raw.cache_write as number,
		output: raw.output as number,
		model: raw.model as string,
	};
}

/**
 * Project completion usage without ever synthesizing zero for missing/legacy data:
 * - Command nodes (`nodeKind === "command"` or `command_evidence` present): `none_by_design`
 * - v10 completion with `usage`: `recorded`
 * - v9 or older non-command completion: `unavailable` (`pre_ledger_version`)
 * - v10 non-command completion without `usage`: `unavailable` (`usage_not_recorded`)
 */
export function readCompletionUsage(
	completion: { version?: number; usage?: CompletionUsage; result: { command_evidence?: unknown } },
	nodeKind?: "agent" | "command" | "delegate",
): CompletionUsageState {
	if (nodeKind === "command" || completion.result.command_evidence !== undefined) {
		return { status: "none_by_design", reason: "command_node" };
	}
	if ((completion.version === COMPLETION_USAGE_VERSION || completion.version === DELEGATE_VERSION) && completion.usage !== undefined) {
		return { status: "recorded", usage: completion.usage };
	}
	if ((completion.version ?? 1) < COMPLETION_USAGE_VERSION) {
		return { status: "unavailable", reason: "pre_ledger_version" };
	}
	return { status: "unavailable", reason: "usage_not_recorded" };
}
