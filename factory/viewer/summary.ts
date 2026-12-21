import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, Script } from "node:vm";
import type { Inspection, ReleasedFactoryRun } from "../operations.ts";
import { liveSnapshot } from "./live.ts";
import { queueSnapshot } from "./queue.ts";
import { sanitizeOperatorText } from "./sanitize.ts";

/* The per-factory `summary` on GET /api/factories. It is not a second definition of "state", "queue depth" or "attention count":
   it runs the served page's own `summarizeFactoryCard` (in assets/safe.js, the code the Overview uses) over the same live snapshot
   and queue read the Overview polls, so the cards, the sidebar dots and the Overview cannot drift apart. */

export interface FactorySummaryAvailable {
	evidence: "available";
	state: string;
	queue_depth: number;
	attention_count: number;
	reason?: string;
	outcome?: string;
	settlement?: string;
	progress?: { total: number; finished: number; active: Array<{ number: number; id: string; state_key: string }> };
}
export interface FactorySummaryUnavailable {
	evidence: "unavailable";
	absence: "evidence unavailable";
	explanation: string;
}
export type FactorySummary = FactorySummaryAvailable | FactorySummaryUnavailable;

/* Cost bounds. Each summary is one read-only inspection plus a live and queue projection, so a list of many factories is bounded twice:
   at most this many factories are summarised per request, and the whole pass stops once the time budget is spent. Factories past either
   bound answer "evidence unavailable" and never delay the list. The viewer reads synchronously, so a single factory that is itself slow
   cannot be interrupted; the pass yields to the event loop between factories so other requests are served. */
export const SUMMARY_MAX_FACTORIES = 64;
export const SUMMARY_BUDGET_MS = 2000;
const SUMMARY_VM_TIMEOUT_MS = 1000;
const CARD_REASON_LIMIT = 256;

export interface SummaryBounds {
	maxFactories?: number;
	budgetMs?: number;
	now?: () => number;
}

interface CardApi { summarizeFactoryCard(live: unknown, queue: unknown): Omit<FactorySummaryAvailable, "evidence"> | null }

export interface CardRunner {
	summarize(live: unknown, queue: unknown): Omit<FactorySummaryAvailable, "evidence"> | null;
}

const CALL_SCRIPT = new Script("__card_api.summarizeFactoryCard(__card_live, __card_queue)", { filename: "summary-call.js" });

let cachedRunner: CardRunner | undefined;
function pageCardRunner(): CardRunner {
	if (cachedRunner) return cachedRunner;
	const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "assets", "safe.js"), "utf8");
	const context = createContext(Object.create(null)) as Record<string, unknown>;
	new Script(source, { filename: "safe.js" }).runInContext(context, { timeout: SUMMARY_VM_TIMEOUT_MS });
	const api = (context as { FactoryViewerSafe?: CardApi }).FactoryViewerSafe;
	if (!api || typeof api.summarizeFactoryCard !== "function") {
		throw new Error("FactoryViewerSafe.summarizeFactoryCard is unavailable");
	}
	context.__card_api = api;
	cachedRunner = {
		summarize(live, queue) {
			context.__card_live = live;
			context.__card_queue = queue;
			try {
				return CALL_SCRIPT.runInContext(context, { timeout: SUMMARY_VM_TIMEOUT_MS }) as Omit<FactorySummaryAvailable, "evidence"> | null;
			} finally {
				delete context.__card_live;
				delete context.__card_queue;
			}
		},
	};
	return cachedRunner;
}

/** Rebuild a summary card as plain host objects containing only the explicitly allowlisted fields. */
export function pickSummaryCard(
	card: Record<string, unknown>,
	blockedPaths: readonly string[],
): FactorySummaryAvailable {
	if (typeof card.state !== "string" || !Number.isFinite(card.queue_depth) || !Number.isFinite(card.attention_count)) {
		throw new Error("Factory summary returned invalid required fields");
	}
	const out: FactorySummaryAvailable = {
		evidence: "available",
		state: card.state,
		queue_depth: card.queue_depth as number,
		attention_count: card.attention_count as number,
	};
	if (typeof card.reason === "string" && card.reason) {
		const sanitized = sanitizeOperatorText(card.reason, CARD_REASON_LIMIT, blockedPaths);
		if (sanitized) out.reason = sanitized;
	}
	if (typeof card.outcome === "string" && card.outcome.length <= 32) {
		out.outcome = card.outcome;
	}
	if (typeof card.settlement === "string" && card.settlement.length <= 32) {
		out.settlement = card.settlement;
	}
	if (card.progress && typeof card.progress === "object") {
		const rawProgress = card.progress as Record<string, unknown>;
		if (Number.isFinite(rawProgress.total) && Number.isFinite(rawProgress.finished) && Array.isArray(rawProgress.active)) {
			const active: Array<{ number: number; id: string; state_key: string }> = [];
			for (let i = 0; i < rawProgress.active.length; i += 1) {
				const st = rawProgress.active[i];
				if (!st || typeof st !== "object") continue;
				const row = st as Record<string, unknown>;
				active.push({
					number: Number.isFinite(row.number) ? (row.number as number) : 0,
					id: typeof row.id === "string" ? row.id : "",
					state_key: typeof row.state_key === "string" ? row.state_key : "unknown",
				});
			}
			out.progress = {
				total: rawProgress.total as number,
				finished: rawProgress.finished as number,
				active,
			};
		}
	}
	return out;
}

export function unavailableSummary(explanation: string): FactorySummaryUnavailable {
	return { evidence: "unavailable", absence: "evidence unavailable", explanation };
}

/** Summary of one active factory, from the same inspection the live and queue reads use. Throws when it cannot be counted. */
export function factorySummary(
	inspection: Inspection,
	releases: ReleasedFactoryRun[],
	factoryId: string,
	blockedPaths: readonly string[],
	runner: CardRunner = pageCardRunner(),
): FactorySummaryAvailable {
	const live = liveSnapshot(inspection, releases, blockedPaths);
	const queue = queueSnapshot(inspection, factoryId, "all", blockedPaths);
	const card = runner.summarize(live, queue);
	if (!card || typeof card !== "object") throw new Error("Factory summary could not be counted");
	return pickSummaryCard(card as Record<string, unknown>, blockedPaths);
}

/** Summaries for the active factories, one at a time: a failing, skipped, cancelled or slow-budgeted factory never blocks or fails the others. */
export async function summarizeFactories(
	factoryIds: readonly string[],
	read: (factoryId: string) => { inspection: Inspection; releases: ReleasedFactoryRun[] },
	blockedPaths: readonly string[],
	bounds: SummaryBounds = {},
	signal?: AbortSignal,
	loadRunner: () => CardRunner = pageCardRunner,
): Promise<Map<string, FactorySummary>> {
	const maxFactories = bounds.maxFactories ?? SUMMARY_MAX_FACTORIES;
	const budgetMs = bounds.budgetMs ?? SUMMARY_BUDGET_MS;
	const now = bounds.now ?? Date.now;
	const started = now();
	const out = new Map<string, FactorySummary>();
	let runner: CardRunner | undefined;
	let runnerFailed = false;
	let index = 0;
	for (const factoryId of factoryIds) {
		if (signal?.aborted) {
			out.set(factoryId, unavailableSummary("This factory's summary was cancelled."));
			index += 1;
			continue;
		}
		if (index >= maxFactories || (index > 0 && now() - started > budgetMs)) {
			out.set(factoryId, unavailableSummary("This factory's summary was not read because the list is large or slow."));
			index += 1;
			continue;
		}
		if (runnerFailed) {
			out.set(factoryId, unavailableSummary("This factory's summary could not be read."));
			index += 1;
			continue;
		}
		index += 1;
		await new Promise<void>(resolve => setImmediate(resolve));
		if (signal?.aborted) {
			out.set(factoryId, unavailableSummary("This factory's summary was cancelled."));
			continue;
		}
		if (now() - started > budgetMs) {
			out.set(factoryId, unavailableSummary("This factory's summary was not read because the list is large or slow."));
			continue;
		}
		try {
			if (!runner) runner = loadRunner();
		} catch {
			runnerFailed = true;
			out.set(factoryId, unavailableSummary("This factory's summary could not be read."));
			continue;
		}
		try {
			const { inspection, releases } = read(factoryId);
			out.set(factoryId, factorySummary(inspection, releases, factoryId, blockedPaths, runner));
		} catch {
			out.set(factoryId, unavailableSummary("This factory's summary could not be read."));
		}
	}
	return out;
}
