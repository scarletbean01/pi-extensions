/**
 * Read-only viewer adapter for factory telemetry metrics.
 *
 * Delegates directly to the shared projection and JSON renderer in `factory/telemetry.ts`
 * so the viewer endpoint and `/factory metrics --json` can never disagree on metrics, ledger
 * fields, outcome coverage, or the speed-and-cost withholding invariant (`speed_and_cost_withheld`).
 * Applies a viewer-side privacy projection over text fields and outcome actor/digest metadata
 * only, never modifying or re-deriving any metric number.
 */
import type { Inspection } from "../operations.ts";
import { formatFactoryMetricsJson, projectFactoryMetrics, type FactoryMetricsOutcomeEntry, type OutcomeSummary } from "../telemetry.ts";
import { sanitizeOperatorText } from "./sanitize.ts";

const MAX_FACTORY_NAME_CHARS = 128;
const MAX_OUTCOME_ERROR_CHARS = 256;
const MAX_OUTCOME_NOTE_CHARS = 512;

export interface ViewerOutcomeCurrent {
	readonly input_id: string;
	readonly seq: number;
	readonly outcome: string;
	readonly note?: string;
	readonly recorded_at: string;
}

export interface ViewerOutcomeEntry {
	readonly input_id: string;
	readonly current: ViewerOutcomeCurrent;
	readonly history_count: number;
}

function projectViewerOutcomes(outcomes: OutcomeSummary, blockedPaths: readonly string[]): Omit<OutcomeSummary, "records"> & { records: ViewerOutcomeEntry[] } {
	const records = outcomes.records.map((entry: FactoryMetricsOutcomeEntry): ViewerOutcomeEntry => ({
		input_id: entry.input_id,
		current: {
			input_id: entry.current.input_id,
			seq: entry.current.seq,
			outcome: entry.current.outcome,
			...(typeof entry.current.note === "string"
				? { note: sanitizeOperatorText(entry.current.note, MAX_OUTCOME_NOTE_CHARS, blockedPaths) }
				: {}),
			recorded_at: entry.current.recorded_at,
		},
		history_count: entry.history_count,
	}));
	return {
		...outcomes,
		...(typeof outcomes.error === "string"
			? { error: sanitizeOperatorText(outcomes.error, MAX_OUTCOME_ERROR_CHARS, blockedPaths) }
			: {}),
		records,
	};
}

export function metricsSnapshot(
	inspection: Inspection,
	blockedPaths: readonly string[] = [],
): Record<string, unknown> {
	const rendered = formatFactoryMetricsJson(projectFactoryMetrics(inspection));
	const factoryName = typeof rendered.factory_name === "string"
		? sanitizeOperatorText(rendered.factory_name, MAX_FACTORY_NAME_CHARS, blockedPaths)
		: rendered.factory_name;
	const outcomes = rendered.outcomes && typeof rendered.outcomes === "object"
		? projectViewerOutcomes(rendered.outcomes as OutcomeSummary, blockedPaths)
		: rendered.outcomes;
	return {
		...rendered,
		factory_name: factoryName,
		outcomes,
	};
}
