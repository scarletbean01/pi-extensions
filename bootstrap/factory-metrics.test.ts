import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { factoryOperations } from "../factory/operations.ts";
import { BootstrapService } from "./lifecycle.ts";
import { formatFactoryMetricsReport, projectFactoryMetrics, type FactoryMetricsProjection } from "../factory/telemetry.ts";
import { atomicJson, completionRecord, readJson, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";

const typeboxUrl = `data:text/javascript,${encodeURIComponent('export const Type = new Proxy({}, {get: (_, name) => (...args) => ({kind: name, args})});')}`;
registerHooks({ resolve(specifier, _context, next) {
	return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, _context);
} });
const { default: registerBootstrap } = await import("../bootstrap.ts");

test("empty contributor set reports evidence unavailable with null value and no number in human report", () => {
	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_empty", name: "empty-factory" },
			queue: [],
			attempts: [],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
		},
		{ now: "2026-12-13T12:00:00.000Z" },
	);

	assert.equal(projection.report_only, true);
	assert.equal(projection.schema_version, 1);
	assert.equal(projection.factory_id, "fac_empty");
	assert.equal(projection.factory_name, "empty-factory");
	assert.equal(projection.generated_at, "2026-12-13T12:00:00.000Z");

	for (const key of ["queue_wait", "cycle_time", "blocked_head_time", "exhaustion_rate", "operator_clearance_rate"] as const) {
		const metric = projection.metrics[key];
		assert.equal(metric.tier, "store_only");
		assert.equal(metric.available, false);
		assert.equal(metric.status, "evidence_unavailable");
		assert.equal(metric.value, null);
		assert.equal(metric.sample_size, 0);
		assert.equal(metric.unavailable_count, 0);
		assert.deepEqual(metric.unavailable_by_reason, {});
	}

	assert.deepEqual(projection.metrics.blocked_head_time.by_kind, {});

	const report = formatFactoryMetricsReport(projection);
	for (const line of report.split("\n").slice(1)) {
		if (line.trim() === "") continue;
		assert.match(line, /evidence unavailable/);
		assert.doesNotMatch(line, /\d/);
	}
});

test("store-only metrics match raw timestamps and split blocked-head time by blocking kind", () => {
	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_rollups", name: "rollups-factory" },
			queue: [
				{ input_id: "in_1", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" },
				{ input_id: "in_2", accepted_at: "2026-12-13T10:00:30.000Z", disposition: "cleared" },
				{ input_id: "in_3", accepted_at: "2026-12-13T10:20:00.000Z", disposition: "queued" },
				{ input_id: "in_4", accepted_at: "2026-12-13T10:30:00.000Z", disposition: "running" },
				{ input_id: "in_5", accepted_at: "2026-12-13T10:25:00.000Z", disposition: "discarded" },
			],
			attempts: [
				{
					attempt_id: "att_1",
					input_id: "in_1",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:00:10.000Z", // +10s
					created_at: "2026-12-13T10:00:05.000Z",
					updated_at: "2026-12-13T10:02:00.000Z",
					settlement: {
						settled_at: "2026-12-13T10:01:00.000Z", // +60s cycle time
						released_holds: {
							factory_held_at: "2026-12-13T10:00:05.000Z", // in_2 arrived at 10:00:30 -> 30s overlap
							checkout_held_at: "2026-12-13T10:00:05.000Z", // real shape: both always present, NOT double-counted
						},
					},
				},
				{
					attempt_id: "att_2",
					input_id: "in_2",
					state: "cleared",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:01:00.000Z", // +30s
					created_at: "2026-12-13T10:01:00.000Z",
					updated_at: "2026-12-13T10:15:00.000Z",
					clearance: {
						cleared_at: "2026-12-13T10:02:30.000Z", // +120s cycle time; NO overlapping waiter (in_3 at 10:20)
						released_holds: {
							factory_held_at: "2026-12-13T10:01:00.000Z",
							checkout_held_at: "2026-12-13T10:01:00.000Z",
						},
					},
				},
				{
					attempt_id: "att_4",
					input_id: "in_4",
					state: "released",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:30:20.000Z", // +20s
					created_at: "2026-12-13T10:30:10.000Z",
					updated_at: "2026-12-13T10:31:00.000Z",
				},
				{
					attempt_id: "att_unrel",
					input_id: "in_3",
					state: "reserved",
					release_authorized: false,
					release_authorized_at: null,
					created_at: "2026-12-13T10:20:05.000Z",
					updated_at: "2026-12-13T10:20:05.000Z",
				},
				{
					attempt_id: "att_superseded",
					input_id: "in_3",
					state: "proven_not_released",
					release_authorized: false,
					release_authorized_at: null,
					created_at: "2026-12-13T10:20:01.000Z",
					updated_at: "2026-12-13T10:20:02.000Z",
				},
			],
			capacity: {
				queue_used: 2,
				queue_limit: 10,
				factory_slot: "free",
				checkout_slot: "held",
				blocking_hold: {
					scope: "checkout",
					factory_id: "fac_other",
					held_at: "2026-12-13T10:31:00.000Z", // 60s until 10:32:00 overlapping waiting in_3
				},
			},
			head_status: { eligible: false, blocking_kind: "checkout_held" },
			requests: [
				{ request_id: "exhaust_1", attempt_id: "att_2", exhaustion: { blocked_by: "loop_limit" }, reconciliation: "resolved" },
				{ request_id: "req_uncertain", attempt_id: "att_4", reconciliation: "uncertain" },
			],
		},
		{ now: "2026-12-13T10:32:00.000Z" },
	);

	// Queue wait: 10s, 30s, 20s -> mean 20s, min 10s, max 30s, total 60s; in_3 is not_released, in_5 is discarded
	assert.deepEqual(projection.metrics.queue_wait.value, {
		unit: "ms",
		mean_ms: 20_000,
		min_ms: 10_000,
		max_ms: 30_000,
		total_ms: 60_000,
	});
	assert.equal(projection.metrics.queue_wait.sample_size, 3);
	assert.equal(projection.metrics.queue_wait.unavailable_count, 2);
	assert.deepEqual(projection.metrics.queue_wait.unavailable_by_reason, { not_released: 1, discarded: 1 });

	// Cycle time: 60s, 120s -> mean 90s; in_3 and in_4 are not_settled, in_5 is discarded
	assert.deepEqual(projection.metrics.cycle_time.value, {
		unit: "ms",
		mean_ms: 90_000,
		min_ms: 60_000,
		max_ms: 120_000,
		total_ms: 180_000,
	});
	assert.equal(projection.metrics.cycle_time.sample_size, 2);
	assert.equal(projection.metrics.cycle_time.unavailable_count, 3);
	assert.deepEqual(projection.metrics.cycle_time.unavailable_by_reason, { not_settled: 2, discarded: 1 });

	// Blocked-head time split by kind (only hold intervals overlapping a waiting head, own hold counted ONCE):
	// factory_held: att_1 overlapped in_2 from 10:00:30 to 10:01:00 (30s). att_2 had NO waiting head overlapping!
	// checkout_held: foreign active hold from 10:31:00 to 10:32:00 overlapping waiting in_3 (60s).
	assert.deepEqual(projection.metrics.blocked_head_time.by_kind.factory_held.value, {
		unit: "ms",
		mean_ms: 30_000,
		min_ms: 30_000,
		max_ms: 30_000,
		total_ms: 30_000,
	});
	assert.deepEqual(projection.metrics.blocked_head_time.by_kind.checkout_held.value, {
		unit: "ms",
		mean_ms: 60_000,
		min_ms: 60_000,
		max_ms: 60_000,
		total_ms: 60_000,
	});
	assert.equal(projection.metrics.blocked_head_time.sample_size, 2);
	assert.equal(projection.metrics.blocked_head_time.value?.total_ms, 90_000);

	// Exhaustion rate: att_1 (not exhausted), att_2 (exhausted); att_4 uncertain, att_unrel not_released, att_superseded superseded
	assert.equal(projection.metrics.exhaustion_rate.numerator, 1);
	assert.equal(projection.metrics.exhaustion_rate.denominator, 2);
	assert.equal(projection.metrics.exhaustion_rate.value, 0.5);
	assert.equal(projection.metrics.exhaustion_rate.unavailable_count, 3);
	assert.deepEqual(projection.metrics.exhaustion_rate.unavailable_by_reason, { uncertain: 1, not_released: 1, superseded: 1 });

	// Operator clearance rate: att_2 cleared out of att_1 + att_2 terminal; att_4 and att_unrel not_settled, att_superseded superseded
	assert.equal(projection.metrics.operator_clearance_rate.numerator, 1);
	assert.equal(projection.metrics.operator_clearance_rate.denominator, 2);
	assert.equal(projection.metrics.operator_clearance_rate.value, 0.5);
	assert.equal(projection.metrics.operator_clearance_rate.unavailable_count, 3);
	assert.deepEqual(projection.metrics.operator_clearance_rate.unavailable_by_reason, { not_settled: 2, superseded: 1 });

	const report = formatFactoryMetricsReport(projection);
	assert.match(report, /Queue wait: mean 20\.0s \(min 10\.0s, max 30\.0s, total 1\.0m, n=3, unavailable=2 \[discarded: 1, not_released: 1\]\)/);
	assert.match(report, /Cycle time: mean 1\.5m \(min 1\.0m, max 2\.0m, total 3\.0m, n=2, unavailable=3 \[discarded: 1, not_settled: 2\]\)/);
	assert.match(report, /Blocked head \(checkout_held\):/);
	assert.match(report, /Blocked head \(factory_held\):/);
	assert.match(report, /Exhaustion rate: 50\.0% \(1\/2, unavailable=3 \[not_released: 1, superseded: 1, uncertain: 1\]\)/);
	assert.match(report, /Operator clearance rate: 50\.0% \(1\/2, unavailable=3 \[not_settled: 2, superseded: 1\]\)/);
});

test("single input settling with nothing queued reports blocked_head_time as evidence unavailable (no double-count)", () => {
	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_solo", name: "solo-factory" },
			queue: [
				{ input_id: "in_solo", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" },
			],
			attempts: [
				{
					attempt_id: "att_solo",
					input_id: "in_solo",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:00:00.100Z",
					created_at: "2026-12-13T10:00:00.050Z",
					updated_at: "2026-12-13T10:00:00.161Z",
					settlement: {
						settled_at: "2026-12-13T10:00:00.161Z",
						released_holds: {
							factory_held_at: "2026-12-13T10:00:00.100Z",
							checkout_held_at: "2026-12-13T10:00:00.100Z",
						},
					},
				},
			],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
		},
		{ now: "2026-12-13T10:05:00.000Z" },
	);

	assert.equal(projection.metrics.blocked_head_time.available, false);
	assert.equal(projection.metrics.blocked_head_time.status, "evidence_unavailable");
	assert.equal(projection.metrics.blocked_head_time.value, null);
	assert.equal(projection.metrics.blocked_head_time.sample_size, 0);
	assert.deepEqual(projection.metrics.blocked_head_time.by_kind, {});
});

test("overlapping waiters merge against one hold (kills B2d) and discarded waiters do not block (kills B2f)", () => {
	// E1: hold [0s, 60s], waiter w1 [10s, 70s], waiter w2 [20s, 130s] -> merged overlap is [10s, 60s] = 50s (not 50s + 40s = 90s).
	const merged = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_merge", name: "merge-factory" },
			queue: [
				{ input_id: "in_hold", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" },
				{ input_id: "in_w1", accepted_at: "2026-12-13T10:00:10.000Z", disposition: "settled" },
				{ input_id: "in_w2", accepted_at: "2026-12-13T10:00:20.000Z", disposition: "settled" },
			],
			attempts: [
				{
					attempt_id: "att_hold",
					input_id: "in_hold",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:00:00.000Z",
					created_at: "2026-12-13T10:00:00.000Z",
					updated_at: "2026-12-13T10:01:00.000Z",
					settlement: {
						settled_at: "2026-12-13T10:01:00.000Z",
						released_holds: {
							factory_held_at: "2026-12-13T10:00:00.000Z",
							checkout_held_at: "2026-12-13T10:00:00.000Z",
						},
					},
				},
				{
					attempt_id: "att_w1",
					input_id: "in_w1",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:01:10.000Z",
					created_at: "2026-12-13T10:01:05.000Z",
					updated_at: "2026-12-13T10:01:20.000Z",
					settlement: { settled_at: "2026-12-13T10:01:20.000Z" },
				},
				{
					attempt_id: "att_w2",
					input_id: "in_w2",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:02:10.000Z",
					created_at: "2026-12-13T10:02:05.000Z",
					updated_at: "2026-12-13T10:02:20.000Z",
					settlement: { settled_at: "2026-12-13T10:02:20.000Z" },
				},
			],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
		},
		{ now: "2026-12-13T10:05:00.000Z" },
	);
	assert.equal(merged.metrics.blocked_head_time.by_kind.factory_held?.value?.total_ms, 50_000);
	assert.equal(merged.metrics.blocked_head_time.sample_size, 1);

	// E3: only overlapping waiter is discarded -> no blocked-head sample.
	const discardedOnly = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_disc", name: "disc-factory" },
			queue: [
				{ input_id: "in_hold", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" },
				{ input_id: "in_disc", accepted_at: "2026-12-13T10:00:10.000Z", disposition: "discarded" },
			],
			attempts: [
				{
					attempt_id: "att_hold",
					input_id: "in_hold",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:00:00.000Z",
					created_at: "2026-12-13T10:00:00.000Z",
					updated_at: "2026-12-13T10:01:00.000Z",
					settlement: {
						settled_at: "2026-12-13T10:01:00.000Z",
						released_holds: {
							factory_held_at: "2026-12-13T10:00:00.000Z",
							checkout_held_at: "2026-12-13T10:00:00.000Z",
						},
					},
				},
			],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
		},
		{ now: "2026-12-13T10:05:00.000Z" },
	);
	assert.equal(discardedOnly.metrics.blocked_head_time.available, false);
	assert.equal(discardedOnly.metrics.blocked_head_time.value, null);
	assert.equal(discardedOnly.metrics.blocked_head_time.sample_size, 0);
	assert.deepEqual(discardedOnly.metrics.blocked_head_time.by_kind, {});
});

test("contradictory own checkout hold and unparsable release timestamp degrade safely", () => {
	// E8: own factory_id with scope: "checkout" -> uncertain, not checkout_held.
	const contradictory = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_self", name: "self-factory" },
			queue: [
				{ input_id: "in_wait", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "queued" },
			],
			attempts: [],
			capacity: {
				queue_used: 1,
				queue_limit: 10,
				factory_slot: "free",
				checkout_slot: "held",
				blocking_hold: {
					scope: "checkout",
					factory_id: "fac_self",
					held_at: "2026-12-13T10:00:10.000Z",
				},
			},
			head_status: { eligible: false, blocking_kind: "checkout_held" },
			requests: [],
		},
		{ now: "2026-12-13T10:01:00.000Z" },
	);
	assert.equal(contradictory.metrics.blocked_head_time.by_kind.checkout_held, undefined);
	assert.equal(contradictory.metrics.blocked_head_time.by_kind.uncertain?.status, "evidence_unavailable");
	assert.deepEqual(contradictory.metrics.blocked_head_time.by_kind.uncertain?.unavailable_by_reason, { uncertain: 1 });

	// E9: released attempt with unparsable release_authorized_at does NOT remain waiting until now.
	const unparsable = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_bad_rel", name: "bad-rel-factory" },
			queue: [
				{ input_id: "in_bad_rel", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "running" },
				{ input_id: "in_later", accepted_at: "2026-12-13T10:10:00.000Z", disposition: "settled" },
			],
			attempts: [
				{
					attempt_id: "att_bad_rel",
					input_id: "in_bad_rel",
					state: "released",
					release_authorized: true,
					release_authorized_at: "not-a-timestamp",
					created_at: "2026-12-13T10:00:05.000Z",
					updated_at: "2026-12-13T10:00:05.000Z",
				},
				{
					attempt_id: "att_later",
					input_id: "in_later",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:10:00.000Z",
					created_at: "2026-12-13T10:10:00.000Z",
					updated_at: "2026-12-13T10:11:00.000Z",
					settlement: {
						settled_at: "2026-12-13T10:11:00.000Z",
						released_holds: {
							factory_held_at: "2026-12-13T10:10:00.000Z",
							checkout_held_at: "2026-12-13T10:10:00.000Z",
						},
					},
				},
			],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
		},
		{ now: "2026-12-13T10:20:00.000Z" },
	);
	assert.equal(unparsable.metrics.queue_wait.unavailable_by_reason.invalid_timestamp, 1);
	assert.equal(unparsable.metrics.blocked_head_time.available, false);
	assert.equal(unparsable.metrics.blocked_head_time.value, null);
	assert.equal(unparsable.metrics.blocked_head_time.sample_size, 0);
});

test("typed unavailability rejects updated_at fallback, tracks uncertain terminals and unknown head blockers", () => {
	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_unavail", name: "unavail-factory" },
			queue: [
				{ input_id: "in_missing", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "running" },
				{ input_id: "in_invalid", accepted_at: "not-a-date", disposition: "running" },
				{ input_id: "in_neg", accepted_at: "2026-12-13T10:05:00.000Z", disposition: "settled" },
				{ input_id: "in_no_term_ts", accepted_at: "2026-12-13T10:06:00.000Z", disposition: "settled" },
				{ input_id: "in_uncertain_term", accepted_at: "2026-12-13T10:07:00.000Z", disposition: "settled" },
			],
			attempts: [
				{
					attempt_id: "att_missing",
					input_id: "in_missing",
					state: "released",
					release_authorized: true,
					release_authorized_at: null,
					created_at: "2026-12-13T10:00:05.000Z",
					updated_at: "2026-12-13T10:00:05.000Z",
					uncertainty: ["manifest_missing"],
				},
				{
					attempt_id: "att_invalid",
					input_id: "in_invalid",
					state: "released",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:01:00.000Z",
					created_at: "2026-12-13T10:00:05.000Z",
					updated_at: "2026-12-13T10:01:00.000Z",
				},
				{
					attempt_id: "att_neg",
					input_id: "in_neg",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:04:00.000Z",
					created_at: "2026-12-13T10:04:00.000Z",
					updated_at: "2026-12-13T10:04:30.000Z",
					settlement: { settled_at: "2026-12-13T10:04:30.000Z" },
				},
				{
					attempt_id: "att_no_term_ts",
					input_id: "in_no_term_ts",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:06:10.000Z",
					created_at: "2026-12-13T10:06:05.000Z",
					updated_at: "2026-12-13T10:07:00.000Z",
					settlement: {
						released_holds: {
							factory_held_at: "2026-12-13T10:06:05.000Z",
							checkout_held_at: "2026-12-13T10:06:05.000Z",
						},
					},
				},
				{
					attempt_id: "att_uncertain_term",
					input_id: "in_uncertain_term",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:07:10.000Z",
					created_at: "2026-12-13T10:07:05.000Z",
					updated_at: "2026-12-13T10:08:00.000Z",
					uncertainty: ["settlement_record_unreadable"],
					settlement: {
						settled_at: "2026-12-13T10:08:00.000Z",
						released_holds: {
							factory_held_at: "2026-12-13T10:07:05.000Z",
							checkout_held_at: "2026-12-13T10:07:05.000Z",
						},
					},
				},
			],
			capacity: { queue_used: 2, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "novel_future_blocker" },
			request_evidence_error: "corrupt request log",
		},
		{ now: "2026-12-13T12:00:00.000Z" },
	);

	assert.equal(projection.metrics.queue_wait.available, true);
	assert.equal(projection.metrics.queue_wait.sample_size, 2);
	assert.deepEqual(projection.metrics.queue_wait.unavailable_by_reason, {
		missing_timestamp: 1,
		invalid_timestamp: 1,
		negative_duration: 1,
	});

	// S1: updated_at is NOT used as a fallback; uncertain terminal attempt is counted as uncertain.
	assert.equal(projection.metrics.cycle_time.status, "evidence_unavailable");
	assert.equal(projection.metrics.cycle_time.value, null);
	assert.deepEqual(projection.metrics.cycle_time.unavailable_by_reason, {
		not_settled: 2,
		negative_duration: 1,
		missing_timestamp: 1,
		uncertain: 1,
	});

	assert.equal(projection.metrics.exhaustion_rate.status, "evidence_unavailable");
	assert.equal(projection.metrics.exhaustion_rate.value, null);
	assert.deepEqual(projection.metrics.exhaustion_rate.unavailable_by_reason, {
		evidence_unavailable: 5,
	});

	// N5: unknown blocking_kind lands in uncertain instead of being dropped; S1 flags missing settled_at and uncertain hold.
	assert.equal(projection.metrics.blocked_head_time.by_kind.uncertain.status, "evidence_unavailable");
	assert.equal(projection.metrics.blocked_head_time.by_kind.uncertain.value, null);
	assert.deepEqual(projection.metrics.blocked_head_time.by_kind.uncertain.unavailable_by_reason, {
		uncertain: 1,
	});
	assert.deepEqual(projection.metrics.blocked_head_time.by_kind.factory_held.unavailable_by_reason, {
		missing_timestamp: 1,
		uncertain: 1,
	});

	assert.equal(projection.metrics.operator_clearance_rate.numerator, 0);
	assert.equal(projection.metrics.operator_clearance_rate.denominator, 2);
	assert.deepEqual(projection.metrics.operator_clearance_rate.unavailable_by_reason, {
		uncertain: 2,
		not_settled: 1,
	});
});

function snapshotDirDigests(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			for (const [k, v] of Object.entries(snapshotDirDigests(full))) {
				out[`${entry.name}/${k}`] = v;
			}
		} else if (entry.isFile()) {
			out[entry.name] = createHash("sha256").update(readFileSync(full)).digest("hex");
		}
	}
	return out;
}

test("/factory metrics prints report and --json from one shared projection without writes or repair status calls", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-"));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const agentDir = join(root, "agent");
	const stateDir = join(root, "state");
	for (const dir of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), home, bin, agentDir, stateDir]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(cwd, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\ntools: read\nthinking: medium\n---\nReview carefully.\n");
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	for (const name of ["pi", "herdr"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [cwd]: true }));

	const saved = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	};
	process.env.HOME = home;
	process.env.PATH = bin;
	process.env.PI_BOOTSTRAP_STATE_DIR = stateDir;
	delete process.env.PI_FACTORY_STATE_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "dispatcher";
	t.after(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete (process.env as Record<string, string | undefined>)[k];
			else (process.env as Record<string, string | undefined>)[k] = v;
		}
		rmSync(root, { recursive: true, force: true });
	});

	const tabs = new Map<string, string>();
	const configs = new Map<string, WorkerConfig>();
	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const tools = new Map<string, unknown>();
	const notifications: Array<[string, string]> = [];
	const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();

	const piMock = {
		sendMessage: () => {},
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => commands.set(name, command),
		on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => hooks.set(name, handler),
		registerFlag: () => {},
		getFlag: () => undefined,
		exec: async (_command: string, args: string[]) => {
			const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ result }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "w" } });
			if (args[0] === "tab" && args[1] === "create") {
				const id = `t-${tabs.size + 1}`;
				const label = args[args.indexOf("--label") + 1];
				tabs.set(id, label);
				const tab = { tab_id: id, pane_id: id, terminal_id: id, label, cwd };
				return ok({ tab, root_pane: tab });
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "w" }], tabs: [], panes: [] });
			if (args[0] === "tab" && args[1] === "close") return ok({});
			const [taskId, instance] = (tabs.get(args[2]) ?? "").split(":");
			const dir = join(cwd, ".pi", "agent-sessions", taskId);
			const config = readJson<WorkerConfig>(join(dir, `${instance}.config.json`));
			configs.set(taskId, config);
			const ready = { task_id: taskId, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: instance, endpoint: "/unused", model: "openai/gpt-5" };
			const registry = join(config.coms_dir, "projects", config.coms_project, "agents");
			mkdirSync(registry, { recursive: true });
			atomicJson(join(registry, `${instance}.json`), ready);
			atomicJson(readyPath(dir, instance), ready);
			return ok({});
		},
	};
	registerBootstrap(piMock as unknown as Parameters<typeof registerBootstrap>[0]);

	const cmd = commands.get("factory");
	assert.ok(cmd, "factory command must be registered");

	const makeCtx = (editor?: (title: string, initial?: string) => Promise<string | undefined>) => ({
		cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		model: { provider: "openai", id: "gpt-5" },
		sessionManager: {
			getSessionId: () => "sess-metrics",
			getSessionFile: () => join(stateDir, "sess-metrics.jsonl"),
		},
		ui: {
			notify: (msg: string, level: string) => notifications.push([msg, level]),
			confirm: async () => true,
			editor: editor ?? (async () => undefined),
			select: async () => undefined,
			setWidget: () => {},
			setStatus: () => {},
			setTheme: () => ({ success: true }),
		},
	});
	const ctx = makeCtx();
	await hooks.get("session_start")?.({}, ctx);

	const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
	const draft = {
		topology: "graph",
		task: "Review a change",
		project_cwd: cwd,
		agents: [{ node_id: "review", persona: "reviewer", sub_task: "Review changes" }],
	};
	const publishCtx = makeCtx(async () => JSON.stringify({ name: "metrics-pipe", draft }));
	await cmd.handler("publish", publishCtx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);

	// Unmanaged factory: metrics reports evidence unavailable with no numbers and performs zero writes.
	const unmanagedSnap = snapshotDirDigests(stateDir);
	await cmd.handler("metrics metrics-pipe", ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	const unmanagedReport = notifications.at(-1)![0];
	assert.match(unmanagedReport, /Queue wait: evidence unavailable/);
	assert.match(unmanagedReport, /Operator clearance rate: evidence unavailable/);
	assert.deepEqual(snapshotDirDigests(stateDir), unmanagedSnap, "read-only metrics must not mutate store");

	// Resume, submit, launch, settle one input, and submit one queued input.
	await cmd.handler("resume metrics-pipe", ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);

	const submitCtx1 = makeCtx(async () => "First settled input");
	await cmd.handler("submit metrics-pipe ref-1", submitCtx1);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	await cmd.handler("launch metrics-pipe", ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	const launch1 = JSON.parse(notifications.at(-1)![0]) as { task_id: string };
	const w1 = configs.get(launch1.task_id)!;
	atomicJson(
		resultPath(w1.session_dir, w1.instance_id),
		completionRecord(w1, { agent_name: "reviewer", status: "success", summary: "Done", detail: "" }, "none", new Date().toISOString()),
	);
	await cmd.handler("settle metrics-pipe", ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);

	// Submit and launch an ACTIVE RELEASED (unsettled) attempt — this is what exercises inspection's status path!
	const submitCtx2 = makeCtx(async () => "Second active input");
	await cmd.handler("submit metrics-pipe ref-2", submitCtx2);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	await cmd.handler("launch metrics-pipe", ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);

	// Submit a third queued input so the active hold overlaps a waiting head.
	const submitCtx3 = makeCtx(async () => "Third queued input");
	await cmd.handler("submit metrics-pipe ref-3", submitCtx3);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);

	// Snapshot BEFORE calling metrics (both human and --json), and spy on BootstrapService.prototype.status (kills M9).
	const beforeSnap = snapshotDirDigests(stateDir);
	const origStatus = BootstrapService.prototype.status;
	let nonPassiveStatusCalls = 0;
	BootstrapService.prototype.status = function (this: BootstrapService, taskId: string, statusCwd?: string) {
		nonPassiveStatusCalls += 1;
		return origStatus.call(this, taskId, statusCwd);
	};
	let humanReport = "";
	let jsonOutput!: FactoryMetricsProjection;
	try {
		await cmd.handler("metrics metrics-pipe", ctx);
		assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
		humanReport = notifications.at(-1)![0];

		await cmd.handler("metrics metrics-pipe --json", ctx);
		assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
		jsonOutput = JSON.parse(notifications.at(-1)![0]) as FactoryMetricsProjection;
	} finally {
		BootstrapService.prototype.status = origStatus;
	}

	assert.equal(nonPassiveStatusCalls, 0, "/factory metrics with an active released attempt must not call non-passive BootstrapService.status()");
	assert.deepEqual(snapshotDirDigests(stateDir), beforeSnap, "/factory metrics must not write to the store");

	// JSON and human report agree.
	assert.equal(jsonOutput.report_only, true);
	assert.equal(jsonOutput.factory_name, "metrics-pipe");
	assert.equal(jsonOutput.metrics.queue_wait.sample_size, 2);
	assert.equal(jsonOutput.metrics.queue_wait.unavailable_by_reason.not_released, 1);
	assert.equal(jsonOutput.metrics.cycle_time.sample_size, 1);
	assert.equal(jsonOutput.metrics.cycle_time.unavailable_by_reason.not_settled, 2);
	assert.equal(jsonOutput.metrics.blocked_head_time.by_kind.factory_held?.available, true);
	assert.equal(jsonOutput.metrics.blocked_head_time.by_kind.checkout_held, undefined);
	assert.equal(jsonOutput.metrics.exhaustion_rate.numerator, 0);
	assert.equal(jsonOutput.metrics.exhaustion_rate.denominator, 2);
	assert.equal(jsonOutput.metrics.operator_clearance_rate.numerator, 0);
	assert.equal(jsonOutput.metrics.operator_clearance_rate.denominator, 1);
	assert.match(humanReport, /Queue wait: mean .+ n=2, unavailable=1 \[not_released: 1\]/);
	assert.match(humanReport, /Cycle time: mean .+ n=1, unavailable=2 \[not_settled: 2\]/);
	assert.match(humanReport, /Blocked head \(factory_held\):/);
	assert.match(humanReport, /Exhaustion rate: 0\.0% \(0\/2, unavailable=0\)/);
	assert.match(humanReport, /Operator clearance rate: 0\.0% \(0\/1, unavailable=1 \[not_settled: 1\]\)/);

	// Usage validation.
	await cmd.handler("metrics metrics-pipe --bad-flag", ctx);
	assert.equal(notifications.at(-1)?.[1], "error");
	assert.match(notifications.at(-1)![0], /Usage: \/factory metrics <factory> \[--json\]/);

	// Verify direct factoryOperations + projectFactoryMetrics agrees with the CLI JSON output.
	const storePath = join(stateDir, "factories.sqlite");
	let passiveStatusCalls = 0;
	const ops = factoryOperations(storePath, {
		prepareDefinition: () => { throw new Error("unexpected prepareDefinition"); },
		status: () => { passiveStatusCalls += 1; throw new Error("passive observation placeholder"); },
	});
	const inspection = ops({ action: "inspect", factory_id: jsonOutput.factory_id });
	const direct = projectFactoryMetrics(inspection);
	assert.equal(passiveStatusCalls, 1, "active released attempt should trigger the passive status callback once");
	assert.equal(direct.metrics.queue_wait.sample_size, jsonOutput.metrics.queue_wait.sample_size);
	assert.equal(direct.metrics.operator_clearance_rate.denominator, jsonOutput.metrics.operator_clearance_rate.denominator);
	assert.ok(repoRoot.length > 0);
});

test("tab completion offers metrics and deleted factories for read-only /factory metrics (kills M13)", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-del-"));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const agentDir = join(root, "agent");
	const stateDir = join(root, "state");
	for (const dir of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), home, bin, agentDir, stateDir]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(cwd, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\ntools: read\nthinking: medium\n---\nReview carefully.\n");
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	for (const name of ["pi", "herdr"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [cwd]: true }));

	const saved = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	};
	process.env.HOME = home;
	process.env.PATH = bin;
	process.env.PI_BOOTSTRAP_STATE_DIR = stateDir;
	delete process.env.PI_FACTORY_STATE_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "dispatcher";
	t.after(() => {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete (process.env as Record<string, string | undefined>)[k];
			else (process.env as Record<string, string | undefined>)[k] = v;
		}
		rmSync(root, { recursive: true, force: true });
	});

	const commands = new Map<string, {
		handler(args: string, ctx: unknown): Promise<void>;
		getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
	}>();
	const notifications: Array<[string, string]> = [];
	const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();

	const piMock = {
		sendMessage: () => {},
		registerTool: () => {},
		registerCommand: (name: string, command: {
			handler(args: string, ctx: unknown): Promise<void>;
			getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string; description?: string }> | null;
		}) => commands.set(name, command),
		on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => hooks.set(name, handler),
		registerFlag: () => {},
		getFlag: () => undefined,
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
	};
	registerBootstrap(piMock as unknown as Parameters<typeof registerBootstrap>[0]);

	const cmd = commands.get("factory");
	assert.ok(cmd && cmd.getArgumentCompletions);

	const makeCtx = (overrides?: { editor?: (title: string, initial?: string) => Promise<string | undefined>; input?: (title: string, placeholder?: string) => Promise<string | undefined> }) => ({
		cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		model: { provider: "openai", id: "gpt-5" },
		sessionManager: {
			getSessionId: () => "sess-del-metrics",
			getSessionFile: () => join(stateDir, "sess-del-metrics.jsonl"),
		},
		ui: {
			notify: (msg: string, level: string) => notifications.push([msg, level]),
			confirm: async () => true,
			editor: overrides?.editor ?? (async () => undefined),
			input: overrides?.input ?? (async () => "retired-metrics"),
			select: async () => undefined,
			setWidget: () => {},
			setStatus: () => {},
			setTheme: () => ({ success: true }),
		},
	});
	const ctx = makeCtx();
	await hooks.get("session_start")?.({}, ctx);

	// Subcommand completion includes metrics.
	const subMatches = cmd.getArgumentCompletions!("met");
	assert.ok(subMatches?.some(item => item.value === "metrics"), "Expected metrics in subcommand completions");

	// Publish, resume, and delete a factory.
	const draft = {
		topology: "graph",
		task: "Review a change",
		project_cwd: cwd,
		agents: [{ node_id: "review", persona: "reviewer", sub_task: "Review changes" }],
	};
	await cmd.handler("publish", makeCtx({ editor: async () => JSON.stringify({ name: "retired-metrics", draft }) }));
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	await cmd.handler("resume retired-metrics", ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	await cmd.handler("delete retired-metrics", makeCtx({ input: async () => "retired-metrics" }));
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);

	// Read-only tab completion offers deleted factories for /factory metrics.
	const targetMatches = cmd.getArgumentCompletions!("metrics ");
	assert.ok(
		targetMatches?.some(item => item.value === "metrics retired-metrics"),
		`Expected deleted factory in /factory metrics completions, got: ${JSON.stringify(targetMatches)}`,
	);

	// Reading /factory metrics on a deleted factory succeeds with zero writes.
	const beforeSnap = snapshotDirDigests(stateDir);
	await cmd.handler("metrics retired-metrics --json", ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	const parsed = JSON.parse(notifications.at(-1)![0]) as FactoryMetricsProjection;
	assert.equal(parsed.deleted, true);
	assert.equal(parsed.factory_name, "retired-metrics");
	assert.deepEqual(snapshotDirDigests(stateDir), beforeSnap);
});
