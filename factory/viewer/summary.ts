import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import type { Inspection, ReleasedFactoryRun } from "../operations.ts";
import { liveSnapshot } from "./live.ts";
import { queueSnapshot } from "./queue.ts";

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

export interface SummaryBounds {
	maxFactories?: number;
	budgetMs?: number;
	now?: () => number;
}

interface CardApi { summarizeFactoryCard(live: unknown, queue: unknown): Omit<FactorySummaryAvailable, "evidence"> | null }

let cardApi: CardApi | undefined;
function pageCardApi(): CardApi {
	if (cardApi) return cardApi;
	const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "assets", "safe.js"), "utf8");
	const context = createContext({ URLSearchParams });
	runInContext(source, context, { filename: "safe.js", timeout: 1000 });
	cardApi = (context as { FactoryViewerSafe: CardApi }).FactoryViewerSafe;
	return cardApi;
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
): FactorySummaryAvailable {
	const live = liveSnapshot(inspection, releases, blockedPaths);
	const queue = queueSnapshot(inspection, factoryId, "all", blockedPaths);
	const card = pageCardApi().summarizeFactoryCard(live, queue);
	if (!card) throw new Error("Factory summary could not be counted");
	// Rebuild as plain host objects: the page code runs in its own context and the response must hold only the fields listed here.
	return JSON.parse(JSON.stringify({ evidence: "available", ...card })) as FactorySummaryAvailable;
}

/** Summaries for the active factories, one at a time: a failing, skipped or slow-budgeted factory never blocks or fails the others. */
export async function summarizeFactories(
	factoryIds: readonly string[],
	read: (factoryId: string) => { inspection: Inspection; releases: ReleasedFactoryRun[] },
	blockedPaths: readonly string[],
	bounds: SummaryBounds = {},
): Promise<Map<string, FactorySummary>> {
	const maxFactories = bounds.maxFactories ?? SUMMARY_MAX_FACTORIES;
	const budgetMs = bounds.budgetMs ?? SUMMARY_BUDGET_MS;
	const now = bounds.now ?? Date.now;
	const started = now();
	const out = new Map<string, FactorySummary>();
	let index = 0;
	for (const factoryId of factoryIds) {
		if (index >= maxFactories || now() - started > budgetMs) {
			out.set(factoryId, unavailableSummary("This factory's summary was not read because the list is large or slow."));
			index += 1;
			continue;
		}
		index += 1;
		await new Promise<void>(resolve => setImmediate(resolve));
		try {
			const { inspection, releases } = read(factoryId);
			out.set(factoryId, factorySummary(inspection, releases, factoryId, blockedPaths));
		} catch {
			out.set(factoryId, unavailableSummary("This factory's summary could not be read."));
		}
	}
	return out;
}
