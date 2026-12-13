/**
 * Read-only viewer adapter for factory telemetry metrics.
 *
 * Delegates directly to the shared projection and JSON renderer in `factory/telemetry.ts`
 * so the viewer endpoint and `/factory metrics --json` can never disagree, including the
 * speed-and-cost withholding invariant (`speed_and_cost_withheld`).
 * Does not compute or re-derive any metric.
 */
import type { Inspection } from "../operations.ts";
import { formatFactoryMetricsJson, projectFactoryMetrics } from "../telemetry.ts";

export function metricsSnapshot(inspection: Inspection): Record<string, unknown> {
	return formatFactoryMetricsJson(projectFactoryMetrics(inspection));
}
