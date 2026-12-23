import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pinFileHost } from "./test-support/host-pin.ts";
pinFileHost(test);
import { fileURLToPath } from "node:url";
import { upstreamIndexPath, type UpstreamIndex } from "./contracts.ts";
import { factoryOperations } from "../factory/operations.ts";
import { BootstrapService } from "./lifecycle.ts";
import { formatFactoryMetricsReport, projectFactoryMetrics, type FactoryMetricsProjection } from "../factory/telemetry.ts";
import { atomicJson, completionRecord, readJson, readyPath, resultPath, TOKEN_LEDGER_VERSION, type BootstrapManifest, type WorkerConfig } from "./session-store.ts";
import { steeringDirPath, steeringNotePath } from "./steering.ts";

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
	assert.equal(projection.metrics.blocked_head_time.sample_unit, "holds");
	assert.equal(projection.metrics.blocked_head_time.by_kind.factory_held.sample_unit, "holds");
	assert.deepEqual(projection.metrics.blocked_head_time.by_kind.factory_held.value, {
		unit: "ms",
		mean_ms: 30_000,
		min_ms: 30_000,
		max_ms: 30_000,
		total_ms: 30_000,
	});
	assert.equal(projection.metrics.blocked_head_time.by_kind.checkout_held.sample_unit, "holds");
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
	assert.match(report, /Queue wait: mean 20\.0s \(min 10\.0s, max 30\.0s, total 1\.0m, n=3 inputs, unavailable=2 \[discarded: 1, not_released: 1\]\)/);
	assert.match(report, /Cycle time: mean 1\.5m \(min 1\.0m, max 2\.0m, total 3\.0m, n=2 inputs, unavailable=3 \[discarded: 1, not_settled: 2\]\)/);
	assert.match(report, /Blocked head \(checkout_held\):/);
	assert.match(report, /Blocked head \(factory_held\):/);
	assert.match(report, /Exhaustion rate: 50\.0% \(1\/2 runs, unavailable=3 \[not_released: 1, superseded: 1, uncertain: 1\]\)/);
	assert.match(report, /Operator clearance rate: 50\.0% \(1\/2 runs, unavailable=3 \[not_settled: 2, superseded: 1\]\)/);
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
			const nested = snapshotDirDigests(full);
			if (Object.keys(nested).length === 0) {
				out[`${entry.name}/`] = "<empty-dir>";
			} else {
				for (const [k, v] of Object.entries(nested)) {
					out[`${entry.name}/${k}`] = v;
				}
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
	assert.match(humanReport, /Queue wait: mean .+ n=2 inputs, unavailable=1 \[not_released: 1\]/);
	assert.match(humanReport, /Cycle time: mean .+ n=1 input, unavailable=2 \[not_settled: 2\]/);
	assert.match(humanReport, /Blocked head \(factory_held\):/);
	assert.match(humanReport, /Exhaustion rate: 0\.0% \(0\/2 runs, unavailable=0\)/);
	assert.match(humanReport, /Operator clearance rate: 0\.0% \(0\/1 run, unavailable=1 \[not_settled: 1\]\)/);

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

function writePreparedRun(params: {
	checkout: string;
	taskId: string;
	token?: string;
	manifestOverrides?: Partial<BootstrapManifest>;
	paneManifest: BootstrapManifest["pane_manifest"];
	reviewPlan?: BootstrapManifest["review_plan"];
	entries: UpstreamIndex["entries"];
	results?: Array<{ file: string; payload: unknown }>;
	steeringNotes?: Array<{ note_id: string; seq: number; node_id: string; instance_id: string; text: string }>;
}): string {
	const sessionDir = join(params.checkout, ".pi", "agent-sessions", params.taskId);
	mkdirSync(sessionDir, { recursive: true });
	const nowIso = "2026-12-13T11:00:00.000Z";
	const token = params.token ?? `tok-${params.taskId}`;
	const manifest: BootstrapManifest = {
		version: params.reviewPlan ? 7 : 2,
		task_id: params.taskId,
		token,
		topology: params.reviewPlan ? "graph" : "team",
		project_cwd: params.checkout,
		session_dir: sessionDir,
		created_at: nowIso,
		status: "applied",
		phase: "released",
		host_backend: "herdr",
		workspace_id: "ws-1",
		pane_manifest: params.paneManifest,
		...(params.reviewPlan ? { review_plan: params.reviewPlan } : {}),
		...params.manifestOverrides,
	};
	atomicJson(join(sessionDir, "manifest.json"), manifest, true);
	const index: UpstreamIndex = {
		version: 2,
		run_id: params.taskId,
		updated_at: nowIso,
		entries: params.entries,
	};
	atomicJson(upstreamIndexPath(sessionDir), index, true);
	for (const r of params.results ?? []) {
		atomicJson(join(sessionDir, r.file), r.payload, true);
	}
	if (params.steeringNotes?.length) {
		mkdirSync(steeringDirPath(sessionDir), { recursive: true });
		for (const note of params.steeringNotes) {
			atomicJson(steeringNotePath(sessionDir, note.note_id), {
				version: 1,
				note_id: note.note_id,
				seq: note.seq,
				task_id: params.taskId,
				run_token: token,
				node_id: note.node_id,
				instance_id: note.instance_id,
				created_at: nowIso,
				author: "human",
				text: note.text,
			}, true);
		}
	}
	return sessionDir;
}

test("run-evidence metrics match prepared upstream-index, result files, steering notes and direction requests", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-ev-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "repo");
	mkdirSync(checkout, { recursive: true });

	const paneManifest: BootstrapManifest["pane_manifest"] = [
		{ instance_id: "build", node_id: "build", persona_name: "builder", kind: "agent", attempt_id: "build.1", depends_on: [] },
		{ instance_id: "check", node_id: "check", persona_name: "command", kind: "command", command: "npm", args: ["run", "lint"], working_directory: checkout, attempt_id: "check.1", depends_on: ["build"] },
		{ instance_id: "review", node_id: "review", persona_name: "reviewer", kind: "agent", attempt_id: "review.1", depends_on: ["check"] },
	] as BootstrapManifest["pane_manifest"];
	const reviewPlan: BootstrapManifest["review_plan"] = {
		max_total_attempts: 8,
		max_total_attempts_source: "built-in",
		node_count: 3,
		loops: [{
			reviewer: "review",
			target: "build",
			members: ["build", "check", "review"],
			field: "verdict",
			approve: "approve",
			reject: "reject",
			max_revisions: 2,
			on_exhausted: "needs_attention",
		}],
	};

	// Run 1 (v1): first-pass approved, 0 rollbacks, 1 passing verification + 1 passing command, 1 steering note.
	const dir1 = writePreparedRun({
		checkout,
		taskId: "run-ev-1",
		paneManifest,
		reviewPlan,
		entries: [
			{
				node_id: "build",
				instance_id: "build",
				persona_name: "builder",
				attempt_id: "build.1",
				status: "success",
				summary: "built",
				completed_at: "2026-12-13T11:01:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-1", "build.result.json"),
				result_hash: "h1",
				verification: [{
					check_id: "unit-tests",
					result: "pass",
					attempt_id: "build.1",
					completed_at: "2026-12-13T11:01:00.000Z",
					scope_kind: "declared",
					applicability: "current",
				}],
			},
			{
				kind: "command",
				node_id: "check",
				instance_id: "check",
				persona_name: "command",
				attempt_id: "check.1",
				status: "success",
				summary: "lint ok",
				completed_at: "2026-12-13T11:02:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-1", "check.result.json"),
				result_hash: "h2",
			},
			{
				node_id: "review",
				instance_id: "review",
				persona_name: "reviewer",
				attempt_id: "review.1",
				status: "success",
				summary: "approved",
				completed_at: "2026-12-13T11:03:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-1", "review.result.json"),
				result_hash: "h3",
				verification: [],
			},
		],
		results: [
			{
				file: "check.result.json",
				payload: {
					version: 7,
					review_plan: reviewPlan,
					identity: { run_id: "run-ev-1", instance_id: "check", node_id: "check", attempt_id: "check.1", persona_name: "command" },
					result: {
						agent_name: "command",
						node_id: "check",
						status: "success",
						summary: "lint ok",
						detail: "",
						command_evidence: {
							version: 1,
							command: "npm",
							args: ["run", "lint"],
							working_directory: checkout,
							exit_code: 0,
							signal: null,
							started_at: "2026-12-13T11:01:50.000Z",
							finished_at: "2026-12-13T11:02:00.000Z",
							duration_ms: 10000,
							stdout_bytes: 0,
							stderr_bytes: 0,
						},
					},
					delivery: "sent",
					completed_at: "2026-12-13T11:02:00.000Z",
				},
			},
			{
				file: "review.result.json",
				payload: {
					version: 7,
					review_plan: reviewPlan,
					identity: { run_id: "run-ev-1", instance_id: "review", node_id: "review", attempt_id: "review.1", persona_name: "reviewer" },
					result: {
						agent_name: "reviewer",
						node_id: "review",
						status: "success",
						summary: "approved",
						detail: "",
						outputs: { verdict: "approve" },
					},
					delivery: "sent",
					completed_at: "2026-12-13T11:03:00.000Z",
				},
			},
		],
		steeringNotes: [
			{ note_id: "note-1", seq: 1, node_id: "build", instance_id: "build", text: "Keep change minimal" },
		],
	});
	assert.ok(dir1);

	// Run 2 (v2): rejected on attempt 1, rolled back, approved on attempt 2 (1 build rollback + 1 review rollback = 2 rollbacks).
	// 1 failing verification + 1 failing command; 0 steering notes, 1 direction request.
	writePreparedRun({
		checkout,
		taskId: "run-ev-2",
		paneManifest: [
			{ instance_id: "build", node_id: "build", persona_name: "builder", kind: "agent", attempt_id: "build.2", depends_on: [] },
			{ instance_id: "check", node_id: "check", persona_name: "command", kind: "command", command: "npm", args: ["run", "lint"], working_directory: checkout, attempt_id: "check.1", depends_on: ["build"] },
			{ instance_id: "review", node_id: "review", persona_name: "reviewer", kind: "agent", attempt_id: "review.2", depends_on: ["check"] },
		] as BootstrapManifest["pane_manifest"],
		reviewPlan,
		entries: [
			{
				node_id: "build",
				instance_id: "build",
				persona_name: "builder",
				attempt_id: "build.1",
				status: "success",
				summary: "built 1",
				completed_at: "2026-12-13T11:10:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-2", "build.result.json"),
				result_hash: "h21",
				verification: [{
					check_id: "typecheck",
					result: "fail",
					attempt_id: "build.1",
					completed_at: "2026-12-13T11:10:00.000Z",
					scope_kind: "declared",
					applicability: "current",
				}],
			},
			{
				node_id: "review",
				instance_id: "review",
				persona_name: "reviewer",
				attempt_id: "review.1",
				status: "success",
				summary: "rejected",
				completed_at: "2026-12-13T11:11:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-2", "review.result.json"),
				result_hash: "h22",
				verification: [],
			},
			{
				node_id: "build",
				instance_id: "build",
				persona_name: "builder",
				attempt_id: "build.2",
				status: "success",
				summary: "built 2",
				completed_at: "2026-12-13T11:12:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-2", "build.a2.result.json"),
				result_hash: "h23",
				verification: [],
			},
			{
				kind: "command",
				node_id: "check",
				instance_id: "check",
				persona_name: "command",
				attempt_id: "check.1",
				status: "failure",
				summary: "lint failed",
				completed_at: "2026-12-13T11:13:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-2", "check.result.json"),
				result_hash: "h24",
			},
			{
				node_id: "review",
				instance_id: "review",
				persona_name: "reviewer",
				attempt_id: "review.2",
				status: "success",
				summary: "approved",
				completed_at: "2026-12-13T11:14:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-2", "review.a2.result.json"),
				result_hash: "h25",
				verification: [],
			},
		],
		results: [
			{
				file: "review.result.json",
				payload: {
					version: 7,
					review_plan: reviewPlan,
					identity: { run_id: "run-ev-2", instance_id: "review", node_id: "review", attempt_id: "review.1", persona_name: "reviewer" },
					result: {
						agent_name: "reviewer",
						node_id: "review",
						status: "success",
						summary: "rejected",
						detail: "",
						outputs: { verdict: "reject" },
					},
					delivery: "sent",
					completed_at: "2026-12-13T11:11:00.000Z",
				},
			},
			{
				file: "review.a2.result.json",
				payload: {
					version: 7,
					review_plan: reviewPlan,
					identity: { run_id: "run-ev-2", instance_id: "review", node_id: "review", attempt_id: "review.2", persona_name: "reviewer" },
					result: {
						agent_name: "reviewer",
						node_id: "review",
						status: "success",
						summary: "approved",
						detail: "",
						outputs: { verdict: "approve" },
					},
					delivery: "sent",
					completed_at: "2026-12-13T11:14:00.000Z",
				},
			},
			{
				file: "check.result.json",
				payload: {
					version: 7,
					review_plan: reviewPlan,
					identity: { run_id: "run-ev-2", instance_id: "check", node_id: "check", attempt_id: "check.1", persona_name: "command" },
					result: {
						agent_name: "command",
						node_id: "check",
						status: "failure",
						summary: "lint failed",
						detail: "",
						command_evidence: {
							version: 1,
							command: "npm",
							args: ["run", "lint"],
							working_directory: checkout,
							exit_code: 1,
							signal: null,
							started_at: "2026-12-13T11:12:50.000Z",
							finished_at: "2026-12-13T11:13:00.000Z",
							duration_ms: 10000,
							stdout_bytes: 0,
							stderr_bytes: 12,
						},
					},
					delivery: "sent",
					completed_at: "2026-12-13T11:13:00.000Z",
				},
			},
		],
	});

	// Run 3 (v2): clean run with no steering and no direction request (proves human_intervention_rate < 100%).
	writePreparedRun({
		checkout,
		taskId: "run-ev-3",
		paneManifest,
		reviewPlan,
		entries: [
			{
				node_id: "review",
				instance_id: "review",
				persona_name: "reviewer",
				attempt_id: "review.1",
				status: "success",
				summary: "approved",
				completed_at: "2026-12-13T11:20:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-ev-3", "review.result.json"),
				result_hash: "h31",
				verification: [],
			},
		],
		results: [
			{
				file: "review.result.json",
				payload: {
					version: 7,
					review_plan: reviewPlan,
					identity: { run_id: "run-ev-3", instance_id: "review", node_id: "review", attempt_id: "review.1", persona_name: "reviewer" },
					result: {
						agent_name: "reviewer",
						node_id: "review",
						status: "success",
						summary: "approved",
						detail: "",
						outputs: { verdict: "approve" },
					},
					delivery: "sent",
					completed_at: "2026-12-13T11:20:00.000Z",
				},
			},
		],
	});

	// Snapshot session dir digests BEFORE projecting the full fixture set to prove zero writes.
	const beforeSnap = snapshotDirDigests(checkout);
	const fullSource = {
		factory: { factory_id: "fac_ev", name: "evidence-factory" },
		queue: [
			{ input_id: "in_1", accepted_at: "2026-12-13T11:00:00.000Z", disposition: "settled" },
			{ input_id: "in_2", accepted_at: "2026-12-13T11:09:00.000Z", disposition: "settled" },
			{ input_id: "in_3", accepted_at: "2026-12-13T11:19:00.000Z", disposition: "settled" },
		],
		attempts: [
			{
				attempt_id: "att_1",
				input_id: "in_1",
				task_id: "run-ev-1",
				canonical_checkout: checkout,
				bound_version: "v1",
				state: "settled",
				release_authorized: true,
				release_authorized_at: "2026-12-13T11:00:10.000Z",
				created_at: "2026-12-13T11:00:05.000Z",
				updated_at: "2026-12-13T11:03:00.000Z",
				settlement: { settled_at: "2026-12-13T11:03:00.000Z" },
			},
			{
				attempt_id: "att_2",
				input_id: "in_2",
				task_id: "run-ev-2",
				canonical_checkout: checkout,
				bound_version: "v2",
				state: "settled",
				release_authorized: true,
				release_authorized_at: "2026-12-13T11:09:10.000Z",
				created_at: "2026-12-13T11:09:05.000Z",
				updated_at: "2026-12-13T11:14:00.000Z",
				settlement: { settled_at: "2026-12-13T11:14:00.000Z" },
			},
			{
				attempt_id: "att_3",
				input_id: "in_3",
				task_id: "run-ev-3",
				canonical_checkout: checkout,
				bound_version: "v2",
				state: "settled",
				release_authorized: true,
				release_authorized_at: "2026-12-13T11:19:10.000Z",
				created_at: "2026-12-13T11:19:05.000Z",
				updated_at: "2026-12-13T11:20:00.000Z",
				settlement: { settled_at: "2026-12-13T11:20:00.000Z" },
			},
		],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
		requests: [
			{ request_id: "dir_1", attempt_id: "att_2", reconciliation: "resolved" },
		],
	};
	const projection = projectFactoryMetrics(fullSource, { now: "2026-12-13T12:00:00.000Z" });
	assert.deepEqual(snapshotDirDigests(checkout), beforeSnap, "evidence projection must not write to session directories or create empty dirs");

	// All 4 run-evidence metrics carry tier: "run_evidence".
	for (const key of ["first_pass_approval_rate", "rollbacks_per_bound_version", "check_and_command_failure_rate", "human_intervention_rate"] as const) {
		assert.equal(projection.metrics[key].tier, "run_evidence");
		assert.equal(projection.metrics[key].available, true);
	}

	// First-pass approval: att_1 approved on attempt 1, att_2 rejected then approved, att_3 approved on attempt 1 -> 2/3.
	assert.equal(projection.metrics.first_pass_approval_rate.numerator, 2);
	assert.equal(projection.metrics.first_pass_approval_rate.denominator, 3);
	assert.equal(projection.metrics.first_pass_approval_rate.unavailable_count, 0);

	// Rollbacks per bound version: v1 has 0/1 = 0, v2 has 2/2 = 1.0, overall 2/3.
	assert.equal(projection.metrics.rollbacks_per_bound_version.total_rollbacks, 2);
	assert.equal(projection.metrics.rollbacks_per_bound_version.sample_size, 3);
	assert.equal(projection.metrics.rollbacks_per_bound_version.by_version.v1?.value, 0);
	assert.equal(projection.metrics.rollbacks_per_bound_version.by_version.v1?.total_rollbacks, 0);
	assert.equal(projection.metrics.rollbacks_per_bound_version.by_version.v1?.sample_size, 1);
	assert.equal(projection.metrics.rollbacks_per_bound_version.by_version.v2?.value, 1);
	assert.equal(projection.metrics.rollbacks_per_bound_version.by_version.v2?.total_rollbacks, 2);
	assert.equal(projection.metrics.rollbacks_per_bound_version.by_version.v2?.sample_size, 2);

	// Check & command failure rate: 4 total (unit-tests pass, check.1 ok, typecheck fail, check.1 fail) -> 2/4 = 0.5.
	assert.equal(projection.metrics.check_and_command_failure_rate.numerator, 2);
	assert.equal(projection.metrics.check_and_command_failure_rate.denominator, 4);
	assert.equal(projection.metrics.check_and_command_failure_rate.value, 0.5);

	// Human intervention rate: att_1 (1 steering note), att_2 (1 direction request), att_3 (none) -> 2/3.
	assert.equal(projection.metrics.human_intervention_rate.numerator, 2);
	assert.equal(projection.metrics.human_intervention_rate.denominator, 3);
	assert.equal(projection.metrics.human_intervention_rate.steering_note_count, 1);
	assert.equal(projection.metrics.human_intervention_rate.direction_request_count, 1);

	const report = formatFactoryMetricsReport(projection);
	assert.match(report, /First-pass approval rate: 66\.7% \(2\/3 runs, unavailable=0\)/);
	assert.match(report, /Rollbacks per bound version: mean 0\.67 \(total 2, n=3 runs, unavailable=0\)/);
	assert.match(report, /  v1: 0\.00 rollbacks\/run \(total 0, n=1 run, unavailable=0\)/);
	assert.match(report, /  v2: 1\.00 rollbacks\/run \(total 2, n=2 runs, unavailable=0\)/);
	assert.match(report, /Check and command failure rate: 50\.0% \(2\/4 checks, unavailable=0\)/);
	assert.match(report, /Human intervention rate: 66\.7% \(2\/3 runs, steering=1, direction=1, unavailable=0\)/);
});

test("run-evidence metrics bucket removed sessions, uncertain runs, and damaged files without throwing", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-unavail-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "repo");
	mkdirSync(checkout, { recursive: true });

	const paneManifest: BootstrapManifest["pane_manifest"] = [
		{ instance_id: "build", node_id: "build", persona_name: "builder", kind: "agent", attempt_id: "build.1", depends_on: [] },
	] as BootstrapManifest["pane_manifest"];

	// Corrupt upstream-index.json run.
	const corruptIdxDir = join(checkout, ".pi", "agent-sessions", "run-corrupt-idx");
	mkdirSync(corruptIdxDir, { recursive: true });
	atomicJson(join(corruptIdxDir, "manifest.json"), {
		version: 2,
		task_id: "run-corrupt-idx",
		token: "tok-ci",
		topology: "team",
		project_cwd: checkout,
		session_dir: corruptIdxDir,
		created_at: "2026-12-13T11:00:00.000Z",
		status: "applied",
		phase: "released",
		host_backend: "herdr",
		workspace_id: "ws-1",
		pane_manifest: paneManifest,
	} satisfies BootstrapManifest, true);
	writeFileSync(upstreamIndexPath(corruptIdxDir), "{not valid json", "utf8");

	// Corrupt steering directory run.
	const corruptSteerDir = writePreparedRun({
		checkout,
		taskId: "run-corrupt-steer",
		paneManifest,
		entries: [
			{
				node_id: "build",
				instance_id: "build",
				persona_name: "builder",
				attempt_id: "build.1",
				status: "success",
				summary: "ok",
				completed_at: "2026-12-13T11:00:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-corrupt-steer", "build.result.json"),
				result_hash: "h-cs",
			},
		],
	});
	mkdirSync(steeringDirPath(corruptSteerDir), { recursive: true });
	writeFileSync(steeringNotePath(corruptSteerDir, "bad-note"), "{corrupt", "utf8");

	// Removed session dir run (directory does not exist on disk).
	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_unavail_ev", name: "unavail-ev-factory" },
			queue: [],
			attempts: [
				{
					attempt_id: "att_removed",
					input_id: "in_removed",
					task_id: "run-removed",
					canonical_checkout: checkout,
					bound_version: "v1",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T11:00:00.000Z",
					created_at: "2026-12-13T11:00:00.000Z",
					updated_at: "2026-12-13T11:01:00.000Z",
					run: { session_dir_removed: true },
				},
				{
					attempt_id: "att_uncertain",
					input_id: "in_uncertain",
					task_id: "run-corrupt-steer", // even with a valid dir on disk, uncertainty MUST win
					canonical_checkout: checkout,
					bound_version: "v1",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T11:00:00.000Z",
					created_at: "2026-12-13T11:00:00.000Z",
					updated_at: "2026-12-13T11:01:00.000Z",
					uncertainty: ["settlement_unverified"],
				},
				{
					attempt_id: "att_corrupt_idx",
					input_id: "in_corrupt_idx",
					task_id: "run-corrupt-idx",
					canonical_checkout: checkout,
					bound_version: "v1",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T11:00:00.000Z",
					created_at: "2026-12-13T11:00:00.000Z",
					updated_at: "2026-12-13T11:01:00.000Z",
				},
				{
					attempt_id: "att_corrupt_steer",
					input_id: "in_corrupt_steer",
					task_id: "run-corrupt-steer",
					canonical_checkout: checkout,
					bound_version: "v1",
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T11:00:00.000Z",
					created_at: "2026-12-13T11:00:00.000Z",
					updated_at: "2026-12-13T11:01:00.000Z",
				},
			],
			capacity: {},
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
		},
		{ now: "2026-12-13T12:00:00.000Z" },
	);

	// Removed session dir and uncertain run are counted in unavailable buckets for all evidence metrics.
	assert.deepEqual(projection.metrics.first_pass_approval_rate.unavailable_by_reason, {
		session_dir_removed: 1,
		uncertain: 1,
		corrupt_upstream_index: 1,
	});
	assert.equal(projection.metrics.first_pass_approval_rate.numerator, 1);
	assert.equal(projection.metrics.first_pass_approval_rate.denominator, 1);

	assert.deepEqual(projection.metrics.rollbacks_per_bound_version.unavailable_by_reason, {
		session_dir_removed: 1,
		uncertain: 1,
		corrupt_upstream_index: 1,
	});
	assert.equal(projection.metrics.rollbacks_per_bound_version.sample_size, 1);

	assert.deepEqual(projection.metrics.human_intervention_rate.unavailable_by_reason, {
		session_dir_removed: 1,
		uncertain: 1,
		corrupt_steering_evidence: 1,
	});
	assert.equal(projection.metrics.human_intervention_rate.numerator, 0);
	assert.equal(projection.metrics.human_intervention_rate.denominator, 1);
	assert.equal(projection.metrics.human_intervention_rate.value, 0);

	// All-unavailable check metric reports evidence unavailable with null value and no number in human report.
	assert.equal(projection.metrics.check_and_command_failure_rate.status, "evidence_unavailable");
	assert.equal(projection.metrics.check_and_command_failure_rate.available, false);
	assert.equal(projection.metrics.check_and_command_failure_rate.value, null);
	const report = formatFactoryMetricsReport(projection);
	assert.match(report, /Check and command failure rate: evidence unavailable/);
});

test("B1: malformed upstream-index verification shapes never throw or produce phantom checks", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-b1-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "repo");
	mkdirSync(checkout, { recursive: true });
	const paneManifest: BootstrapManifest["pane_manifest"] = [
		{ instance_id: "build", node_id: "build", persona_name: "builder", kind: "agent", attempt_id: "build.1", depends_on: [] },
	] as BootstrapManifest["pane_manifest"];

	const cases: Array<{ id: string; verification: unknown }> = [
		{ id: "run-b1-obj", verification: { result: "fail" } },
		{ id: "run-b1-null", verification: [null] },
		{ id: "run-b1-str", verification: "fail" },
	];
	for (const c of cases) {
		writePreparedRun({
			checkout,
			taskId: c.id,
			paneManifest,
			entries: [
				{
					node_id: "build",
					instance_id: "build",
					persona_name: "builder",
					attempt_id: "build.1",
					status: "success",
					summary: "ok",
					completed_at: "2026-12-13T11:00:00.000Z",
					result_path: join(checkout, ".pi", "agent-sessions", c.id, "build.result.json"),
					result_hash: "h-b1",
					verification: c.verification as UpstreamIndex["entries"][number]["verification"],
				},
			],
		});
	}

	const projection = projectFactoryMetrics({
		factory: { factory_id: "fac_b1", name: "b1-factory" },
		queue: [],
		attempts: cases.map((c, idx) => ({
			attempt_id: `att_b1_${idx}`,
			input_id: `in_b1_${idx}`,
			task_id: c.id,
			canonical_checkout: checkout,
			bound_version: "v1",
			state: "settled",
			release_authorized: true,
			release_authorized_at: "2026-12-13T11:00:00.000Z",
			created_at: "2026-12-13T11:00:00.000Z",
			updated_at: "2026-12-13T11:01:00.000Z",
		})),
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
		requests: [],
	});

	assert.equal(projection.metrics.check_and_command_failure_rate.status, "evidence_unavailable");
	assert.equal(projection.metrics.check_and_command_failure_rate.denominator, 0);
	assert.deepEqual(projection.metrics.check_and_command_failure_rate.unavailable_by_reason, { corrupt_upstream_index: 3 });
	assert.deepEqual(projection.metrics.first_pass_approval_rate.unavailable_by_reason, { corrupt_upstream_index: 3 });
	assert.deepEqual(projection.metrics.rollbacks_per_bound_version.unavailable_by_reason, { corrupt_upstream_index: 3 });
});

test("S1 & S2: in-flight attempts report not_settled and missing agent result file is never dropped", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-s1s2-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "repo");
	mkdirSync(checkout, { recursive: true });
	const paneManifest: BootstrapManifest["pane_manifest"] = [
		{ instance_id: "build", node_id: "build", persona_name: "builder", kind: "agent", attempt_id: "build.1", depends_on: [] },
		{ instance_id: "lint", node_id: "lint", persona_name: "linter", kind: "agent", attempt_id: "lint.1", depends_on: ["build"] },
	] as BootstrapManifest["pane_manifest"];

	// Partial in-flight run (1 of 2 nodes done, state: "released").
	writePreparedRun({
		checkout,
		taskId: "run-inflight-partial",
		paneManifest,
		entries: [
			{
				node_id: "build",
				instance_id: "build",
				persona_name: "builder",
				attempt_id: "build.1",
				status: "success",
				summary: "done",
				completed_at: "2026-12-13T11:00:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-inflight-partial", "build.result.json"),
				result_hash: "h-ip",
				verification: [],
			},
		],
	});

	// Just-launched in-flight run (no upstream-index.json yet).
	const launchDir = join(checkout, ".pi", "agent-sessions", "run-inflight-new");
	mkdirSync(launchDir, { recursive: true });
	atomicJson(join(launchDir, "manifest.json"), {
		version: 2,
		task_id: "run-inflight-new",
		token: "tok-new",
		topology: "team",
		project_cwd: checkout,
		session_dir: launchDir,
		created_at: "2026-12-13T11:00:00.000Z",
		status: "applied",
		phase: "released",
		host_backend: "herdr",
		workspace_id: "ws-1",
		pane_manifest: paneManifest,
	} satisfies BootstrapManifest, true);

	// Settled run with an agent entry lacking verification AND missing result file (S2).
	writePreparedRun({
		checkout,
		taskId: "run-s2-missing-res",
		paneManifest: [paneManifest[0]],
		entries: [
			{
				node_id: "build",
				instance_id: "build",
				persona_name: "builder",
				attempt_id: "build.1",
				status: "success",
				summary: "done",
				completed_at: "2026-12-13T11:00:00.000Z",
				result_path: join(checkout, ".pi", "agent-sessions", "run-s2-missing-res", "build.result.json"),
				result_hash: "h-s2",
			},
		],
	});

	const projection = projectFactoryMetrics({
		factory: { factory_id: "fac_s1s2", name: "s1s2-factory" },
		queue: [],
		attempts: [
			{
				attempt_id: "att_partial",
				input_id: "in_partial",
				task_id: "run-inflight-partial",
				canonical_checkout: checkout,
				bound_version: "v1",
				state: "released",
				release_authorized: true,
				release_authorized_at: "2026-12-13T11:00:00.000Z",
				created_at: "2026-12-13T11:00:00.000Z",
				updated_at: "2026-12-13T11:01:00.000Z",
			},
			{
				attempt_id: "att_new",
				input_id: "in_new",
				task_id: "run-inflight-new",
				canonical_checkout: checkout,
				bound_version: "v1",
				state: "released",
				release_authorized: true,
				release_authorized_at: "2026-12-13T11:00:00.000Z",
				created_at: "2026-12-13T11:00:00.000Z",
				updated_at: "2026-12-13T11:01:00.000Z",
			},
			{
				attempt_id: "att_s2",
				input_id: "in_s2",
				task_id: "run-s2-missing-res",
				canonical_checkout: checkout,
				bound_version: "v1",
				state: "settled",
				release_authorized: true,
				release_authorized_at: "2026-12-13T11:00:00.000Z",
				created_at: "2026-12-13T11:00:00.000Z",
				updated_at: "2026-12-13T11:01:00.000Z",
			},
		],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
		requests: [],
	});

	// S1: both in-flight runs report not_settled (never clean, never missing_upstream_index).
	assert.deepEqual(projection.metrics.first_pass_approval_rate.unavailable_by_reason, { not_settled: 2 });
	assert.equal(projection.metrics.first_pass_approval_rate.denominator, 1);
	assert.deepEqual(projection.metrics.rollbacks_per_bound_version.unavailable_by_reason, { not_settled: 2 });
	// S2: run-s2-missing-res is counted as 1 unavailable run under missing_result_file, not silently dropped.
	assert.deepEqual(projection.metrics.check_and_command_failure_rate.unavailable_by_reason, {
		not_settled: 2,
		missing_result_file: 1,
	});
	assert.equal(projection.metrics.check_and_command_failure_rate.status, "evidence_unavailable");
});

test("isolated unavailability paths kill M1/M2/M3/M8/M10/M11/M15/M16 and N4", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-mutants-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "repo");
	mkdirSync(checkout, { recursive: true });
	const paneManifest: BootstrapManifest["pane_manifest"] = [
		{ instance_id: "build", node_id: "build", persona_name: "builder", kind: "agent", attempt_id: "build.1", depends_on: [] },
		{ instance_id: "review", node_id: "review", persona_name: "reviewer", kind: "agent", attempt_id: "review.1", depends_on: ["build"] },
	] as BootstrapManifest["pane_manifest"];
	const reviewPlan: BootstrapManifest["review_plan"] = {
		max_total_attempts: 6,
		max_total_attempts_source: "built-in",
		node_count: 2,
		loops: [{
			reviewer: "review",
			target: "build",
			members: ["build", "review"],
			field: "verdict",
			approve: "approve",
			reject: "reject",
			max_revisions: 2,
			on_exhausted: "needs_attention",
		}],
	};
	const makeAttempt = (id: string, taskId: string, extra?: Record<string, unknown>) => ({
		attempt_id: id,
		input_id: `in_${id}`,
		task_id: taskId,
		canonical_checkout: checkout,
		bound_version: "v1",
		state: "settled",
		release_authorized: true,
		release_authorized_at: "2026-12-13T11:00:00.000Z",
		created_at: "2026-12-13T11:00:00.000Z",
		updated_at: "2026-12-13T11:01:00.000Z",
		...extra,
	});
	const base = (attempts: ReturnType<typeof makeAttempt>[], extra?: { requests?: Array<{ request_id: string; attempt_id?: string; reconciliation?: string }>; steering_runs?: Array<{ task_id: string; attempt_id: string; steering: { available: true; total_notes: number; displayed_notes: number; truncated: false; pending_count: 0; consumed_count: 0; cancelled_count: 0; unconsumed_count: 0; nodes: []; notes: [] } | { available: false; unavailable_reason: "session_dir_removed" } }> }) =>
		projectFactoryMetrics({
			factory: { factory_id: "fac_m", name: "mutant-factory" },
			queue: [],
			attempts,
			capacity: {},
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: extra?.requests ?? [],
			...(extra?.steering_runs ? { steering_runs: extra.steering_runs } : {}),
		});

	// M1: attempt.run.session_dir_removed=true WITH valid dir on disk.
	writePreparedRun({ checkout, taskId: "run-m1", paneManifest: [paneManifest[0]], entries: [] });
	const m1 = base([makeAttempt("att_m1", "run-m1", { run: { session_dir_removed: true } })]);
	assert.deepEqual(m1.metrics.first_pass_approval_rate.unavailable_by_reason, { session_dir_removed: 1 });
	assert.deepEqual(m1.metrics.human_intervention_rate.unavailable_by_reason, { session_dir_removed: 1 });

	// M2 + S5: manifest.session_dir_removed=true WITH dir on disk and attempt flag unset.
	writePreparedRun({ checkout, taskId: "run-m2", paneManifest: [paneManifest[0]], manifestOverrides: { session_dir_removed: true }, entries: [] });
	const m2 = base([makeAttempt("att_m2", "run-m2")]);
	assert.deepEqual(m2.metrics.first_pass_approval_rate.unavailable_by_reason, { session_dir_removed: 1 });
	assert.deepEqual(m2.metrics.rollbacks_per_bound_version.unavailable_by_reason, { session_dir_removed: 1 });
	assert.deepEqual(m2.metrics.check_and_command_failure_rate.unavailable_by_reason, { session_dir_removed: 1 });
	assert.deepEqual(m2.metrics.human_intervention_rate.unavailable_by_reason, { session_dir_removed: 1 });

	// M3: missing session dir on disk with NO flags set.
	const m3 = base([makeAttempt("att_m3", "run-m3-absent")]);
	assert.deepEqual(m3.metrics.first_pass_approval_rate.unavailable_by_reason, { session_dir_removed: 1 });
	assert.deepEqual(m3.metrics.human_intervention_rate.unavailable_by_reason, { session_dir_removed: 1 });

	// M8: projected steering_runs is honoured even when no steering dir exists on disk.
	writePreparedRun({ checkout, taskId: "run-m8", paneManifest: [paneManifest[0]], entries: [] });
	const m8 = base([makeAttempt("att_m8", "run-m8")], {
		steering_runs: [{
			task_id: "run-m8",
			attempt_id: "att_m8",
			steering: { available: true, total_notes: 2, displayed_notes: 0, truncated: false, pending_count: 0, consumed_count: 0, cancelled_count: 0, unconsumed_count: 0, nodes: [], notes: [] },
		}],
	});
	assert.equal(m8.metrics.human_intervention_rate.numerator, 1);
	assert.equal(m8.metrics.human_intervention_rate.denominator, 1);
	assert.equal(m8.metrics.human_intervention_rate.steering_note_count, 2);

	// M10: uncertain direction request buckets human_intervention_rate as uncertain.
	const m10 = base([makeAttempt("att_m10", "run-m8")], {
		requests: [{ request_id: "req_u", attempt_id: "att_m10", reconciliation: "uncertain" }],
	});
	assert.deepEqual(m10.metrics.human_intervention_rate.unavailable_by_reason, { uncertain: 1 });

	// M15: existing session dir with missing manifest.json reports missing_manifest (NOT session_dir_removed).
	mkdirSync(join(checkout, ".pi", "agent-sessions", "run-m15"), { recursive: true });
	const m15 = base([makeAttempt("att_m15", "run-m15")]);
	assert.deepEqual(m15.metrics.first_pass_approval_rate.unavailable_by_reason, { missing_manifest: 1 });

	// M11: missing reviewer attempt-1 result file reports missing_result_file.
	writePreparedRun({
		checkout,
		taskId: "run-m11",
		manifestOverrides: { version: 6 },
		paneManifest,
		reviewPlan,
		entries: [{
			node_id: "review",
			instance_id: "review",
			persona_name: "reviewer",
			attempt_id: "review.1",
			status: "success",
			summary: "ok",
			completed_at: "2026-12-13T11:00:00.000Z",
			result_path: join(checkout, ".pi", "agent-sessions", "run-m11", "review.result.json"),
			result_hash: "h-m11",
			verification: [],
		}],
	});
	const m11 = base([makeAttempt("att_m11", "run-m11")]);
	assert.deepEqual(m11.metrics.first_pass_approval_rate.unavailable_by_reason, { missing_result_file: 1 });

	// M16: corrupt reviewer attempt-1 result file reports corrupt_result_file.
	const m16Dir = writePreparedRun({
		checkout,
		taskId: "run-m16",
		manifestOverrides: { version: 6 },
		paneManifest,
		reviewPlan,
		entries: [{
			node_id: "review",
			instance_id: "review",
			persona_name: "reviewer",
			attempt_id: "review.1",
			status: "success",
			summary: "ok",
			completed_at: "2026-12-13T11:00:00.000Z",
			result_path: join(checkout, ".pi", "agent-sessions", "run-m16", "review.result.json"),
			result_hash: "h-m16",
			verification: [],
		}],
	});
	writeFileSync(join(m16Dir, "review.result.json"), "{broken", "utf8");
	const m16 = base([makeAttempt("att_m16", "run-m16")]);
	assert.deepEqual(m16.metrics.first_pass_approval_rate.unavailable_by_reason, { corrupt_result_file: 1 });

	// N4: garbage reviewer attempt_id suffix reports corrupt_upstream_index (not silently "not first-pass approved").
	writePreparedRun({
		checkout,
		taskId: "run-n4",
		manifestOverrides: { version: 6 },
		paneManifest,
		reviewPlan,
		entries: [{
			node_id: "review",
			instance_id: "review",
			persona_name: "reviewer",
			attempt_id: "review.bad",
			status: "success",
			summary: "ok",
			completed_at: "2026-12-13T11:00:00.000Z",
			result_path: join(checkout, ".pi", "agent-sessions", "run-n4", "review.result.json"),
			result_hash: "h-n4",
			verification: [],
		}],
	});
	const n4 = base([makeAttempt("att_n4", "run-n4")]);
	assert.deepEqual(n4.metrics.first_pass_approval_rate.unavailable_by_reason, { corrupt_upstream_index: 1 });
});

test("restarted inputs count once for input metrics, per run for run metrics, exclude non-final restarts from cycle_time, and label denominator units", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-metrics-restart-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "repo");
	mkdirSync(checkout, { recursive: true });
	const paneManifest = [{ instance_id: "build", node_id: "build", persona_name: "builder", kind: "agent", attempt_id: "build.1", depends_on: [] }] as BootstrapManifest["pane_manifest"];
	// Run 1 (failed) — 100 input / 20 output tokens, failure so not first-pass approved.
	writePreparedRun({
		checkout,
		taskId: "run-r1-fail",
		paneManifest,
		entries: [{
			node_id: "build",
			instance_id: "build",
			persona_name: "builder",
			attempt_id: "build.1",
			status: "failure",
			summary: "failed attempt 1",
			completed_at: "2026-12-13T10:02:00.000Z",
			result_path: join(checkout, ".pi", "agent-sessions", "run-r1-fail", "build.result.json"),
			result_hash: "h-r1",
			verification: [{
				check_id: "unit",
				result: "fail",
				attempt_id: "build.1",
				completed_at: "2026-12-13T10:01:50.000Z",
				scope_kind: "declared",
				applicability: "current",
			}],
		}],
		results: [{
			file: "build.result.json",
			payload: {
				version: TOKEN_LEDGER_VERSION,
				identity: { run_id: "run-r1-fail", instance_id: "build", node_id: "build", attempt_id: "build.1", persona_name: "builder" },
				result: { agent_name: "builder", node_id: "build", status: "failure", summary: "failed attempt 1", detail: "boom" },
				delivery: "sent",
				completed_at: "2026-12-13T10:02:00.000Z",
				usage: { model: "anthropic/test", input: 100, cache_read: 10, cache_write: 5, output: 20 },
			},
		}],
	});
	// Run 2 (succeeded) — 200 input / 40 output tokens, approved first pass.
	writePreparedRun({
		checkout,
		taskId: "run-r1-ok",
		paneManifest,
		entries: [{
			node_id: "build",
			instance_id: "build",
			persona_name: "builder",
			attempt_id: "build.1",
			status: "success",
			summary: "succeeded attempt 2",
			completed_at: "2026-12-13T10:06:00.000Z",
			result_path: join(checkout, ".pi", "agent-sessions", "run-r1-ok", "build.result.json"),
			result_hash: "h-r2",
			verification: [{
				check_id: "unit",
				result: "pass",
				attempt_id: "build.1",
				completed_at: "2026-12-13T10:05:50.000Z",
				scope_kind: "declared",
				applicability: "current",
			}],
		}],
		results: [{
			file: "build.result.json",
			payload: {
				version: TOKEN_LEDGER_VERSION,
				identity: { run_id: "run-r1-ok", instance_id: "build", node_id: "build", attempt_id: "build.1", persona_name: "builder" },
				result: { agent_name: "builder", node_id: "build", status: "success", summary: "succeeded attempt 2", detail: "ok" },
				delivery: "sent",
				completed_at: "2026-12-13T10:06:00.000Z",
				usage: { model: "anthropic/test", input: 200, cache_read: 20, cache_write: 10, output: 40 },
			},
		}],
	});

	const nonRelease = {
		attempt_id: "att_nr",
		input_id: "in_final",
		task_id: "run-nr",
		canonical_checkout: checkout,
		bound_version: "v1",
		state: "proven_not_released",
		release_authorized: false,
		release_authorized_at: null,
		created_at: "2026-12-13T10:00:05.000Z",
		updated_at: "2026-12-13T10:00:10.000Z",
	};
	const run1 = {
		attempt_id: "att_r1",
		input_id: "in_final",
		task_id: "run-r1-fail",
		canonical_checkout: checkout,
		bound_version: "v1",
		state: "settled",
		release_authorized: true,
		release_authorized_at: "2026-12-13T10:00:30.000Z", // +30s from accepted_at
		created_at: "2026-12-13T10:00:20.000Z",
		updated_at: "2026-12-13T10:02:00.000Z",
		settlement: { settled_at: "2026-12-13T10:02:00.000Z" }, // +2m
	};
	const run2 = {
		attempt_id: "att_r2",
		input_id: "in_final",
		task_id: "run-r1-ok",
		canonical_checkout: checkout,
		bound_version: "v1",
		state: "settled",
		release_authorized: true,
		release_authorized_at: "2026-12-13T10:03:00.000Z",
		created_at: "2026-12-13T10:02:30.000Z",
		updated_at: "2026-12-13T10:06:00.000Z",
		settlement: { settled_at: "2026-12-13T10:06:00.000Z" }, // +6m final
	};

	// Stage 1: Run 1 settled with a pending restart -> NOT final; cycle_time, cycle_time_series, and outcomes exclude it.
	const pendingRestartProj = projectFactoryMetrics({
		factory: { factory_id: "fac_rst", name: "restart-fac" },
		queue: [{ input_id: "in_final", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled", has_pending_restart: true }],
		attempts: [nonRelease, run1],
		capacity: {},
		head_status: { eligible: true },
		requests: [],
		outcomes: [],
	});
	assert.equal(pendingRestartProj.metrics.cycle_time.available, false);
	assert.deepEqual(pendingRestartProj.metrics.cycle_time.unavailable_by_reason, { not_settled: 1 });
	assert.deepEqual(pendingRestartProj.cycle_time_series, []);
	assert.equal(pendingRestartProj.outcomes.settled_count, 0);

	// Stage 2: Restart launched and currently running (with earlier settled Run 1) -> STILL not final.
	const runningRestartProj = projectFactoryMetrics({
		factory: { factory_id: "fac_rst", name: "restart-fac" },
		queue: [{ input_id: "in_final", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "running" }],
		attempts: [
			nonRelease,
			run1,
			{ ...run2, state: "released", settlement: undefined },
		],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "factory_held" },
		requests: [],
		outcomes: [],
	});
	assert.equal(runningRestartProj.metrics.cycle_time.available, false);
	assert.deepEqual(runningRestartProj.metrics.cycle_time.unavailable_by_reason, { not_settled: 1 });
	assert.deepEqual(runningRestartProj.cycle_time_series, []);
	assert.equal(runningRestartProj.outcomes.settled_count, 0);

	// Stage 3: Finally settled after Run 2 -> input metrics count once to final settlement; run metrics count both runs.
	const finalProj = projectFactoryMetrics({
		factory: { factory_id: "fac_rst", name: "restart-fac" },
		queue: [{ input_id: "in_final", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" }],
		attempts: [nonRelease, run1, run2],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
		requests: [],
		outcomes: [{
			input_id: "in_final",
			history_count: 1,
			current: {
				outcome_id: "out_1",
				factory_id: "fac_rst",
				input_id: "in_final",
				outcome: "merged",
				note: "passed on restart",
				recorded_at: "2026-12-13T10:07:00.000Z",
				recorded_by: "human:test",
				seq: 1,
				record_digest: "d1",
			},
			history: [],
		}],
	});

	// Input-level metrics: count once.
	assert.equal(finalProj.metrics.queue_wait.sample_unit, "inputs");
	assert.equal(finalProj.metrics.queue_wait.sample_size, 1);
	assert.equal(finalProj.metrics.queue_wait.value?.mean_ms, 30_000, "accepted_at -> earliest released attempt");
	assert.equal(finalProj.metrics.cycle_time.sample_unit, "inputs");
	assert.equal(finalProj.metrics.cycle_time.sample_size, 1);
	assert.equal(finalProj.metrics.cycle_time.value?.mean_ms, 360_000, "accepted_at -> final settlement (Run 2)");
	assert.deepEqual(finalProj.cycle_time_series, [{
		input_id: "in_final",
		settled_at: "2026-12-13T10:06:00.000Z",
		duration_ms: 360_000,
	}]);
	assert.equal(finalProj.outcomes.settled_count, 1);
	assert.equal(finalProj.outcomes.with_outcome_count, 1);

	// Hold-level metric unit.
	assert.equal(finalProj.metrics.blocked_head_time.sample_unit, "holds");

	// Run-level metrics: count Run 1 and Run 2 individually (excluding superseded non-release).
	assert.equal(finalProj.metrics.exhaustion_rate.sample_unit, "runs");
	assert.equal(finalProj.metrics.exhaustion_rate.denominator, 2);
	assert.equal(finalProj.metrics.operator_clearance_rate.sample_unit, "runs");
	assert.equal(finalProj.metrics.operator_clearance_rate.denominator, 2);
	assert.equal(finalProj.metrics.first_pass_approval_rate.sample_unit, "runs");
	assert.equal(finalProj.metrics.first_pass_approval_rate.numerator, 1);
	assert.equal(finalProj.metrics.first_pass_approval_rate.denominator, 2);
	assert.equal(finalProj.metrics.rollbacks_per_bound_version.sample_unit, "runs");
	assert.equal(finalProj.metrics.rollbacks_per_bound_version.run_count, 2);
	assert.equal(finalProj.metrics.rollbacks_per_bound_version.by_version.v1.sample_unit, "runs");
	assert.equal(finalProj.metrics.human_intervention_rate.sample_unit, "runs");
	assert.equal(finalProj.metrics.human_intervention_rate.denominator, 2);

	// Check-level metric unit: 2 checks across the 2 runs (1 fail, 1 pass).
	assert.equal(finalProj.metrics.check_and_command_failure_rate.sample_unit, "checks");
	assert.equal(finalProj.metrics.check_and_command_failure_rate.numerator, 1);
	assert.equal(finalProj.metrics.check_and_command_failure_rate.denominator, 2);

	// Token ledger sums both terminal runs (2 node completions), skips superseded.
	assert.equal(finalProj.token_ledger.recorded_attempts, 2);
	assert.deepEqual(finalProj.token_ledger.totals, { input: 300, cache_read: 30, cache_write: 15, output: 60 });
	assert.equal(finalProj.token_ledger.runs_without_evidence_count, 0);

	// CLI human report states each denominator unit.
	const report = formatFactoryMetricsReport(finalProj);
	assert.match(report, /Queue wait: .*n=1 input,/);
	assert.match(report, /Cycle time: .*n=1 input,/);
	assert.match(report, /Exhaustion rate: 0\.0% \(0\/2 runs,/);
	assert.match(report, /Operator clearance rate: 0\.0% \(0\/2 runs,/);
	assert.match(report, /First-pass approval rate: 50\.0% \(1\/2 runs,/);
	assert.match(report, /Rollbacks per bound version: mean 0\.00 \(total 0, n=2 runs,/);
	assert.match(report, /Check and command failure rate: 50\.0% \(1\/2 checks,/);
	assert.match(report, /Human intervention rate: 0\.0% \(0\/2 runs,/);
	assert.match(report, /Token ledger: .*recorded=2 node completions,/);
});

test("blocked_head_time counts active foreign checkout hold overlapping a pending restart", () => {
	// Scenario A: settled failed run with pending restart blocked by another factory's checkout hold.
	const proj = projectFactoryMetrics({
		factory: { factory_id: "fac_h", name: "fac-h" },
		queue: [{
			input_id: "in_rst",
			accepted_at: "2026-12-13T10:00:00.000Z",
			disposition: "settled",
			has_pending_restart: true,
		}],
		attempts: [{
			attempt_id: "att_1",
			input_id: "in_rst",
			bound_version: "v1",
			task_id: "task-1",
			state: "settled",
			release_authorized: true,
			release_authorized_at: "2026-12-13T10:00:30.000Z",
			created_at: "2026-12-13T10:00:25.000Z",
			updated_at: "2026-12-13T10:02:00.000Z",
			settlement: {
				settled_at: "2026-12-13T10:02:00.000Z",
				released_holds: { factory_held_at: "2026-12-13T10:00:25.000Z" },
			},
		}],
		capacity: {
			blocking_hold: {
				scope: "checkout",
				factory_id: "fac_other",
				input_id: "in_other",
				held_at: "2026-12-13T10:03:00.000Z",
				state: "active",
			},
		},
		head_status: { eligible: false, blocking_kind: "checkout_held" },
		requests: [],
	}, { now: "2026-12-13T10:05:00.000Z" });

	assert.equal(proj.metrics.blocked_head_time.available, true);
	assert.equal(proj.metrics.blocked_head_time.sample_unit, "holds");
	assert.equal(proj.metrics.blocked_head_time.sample_size, 1);
	assert.equal(proj.metrics.blocked_head_time.value?.total_ms, 120_000, "foreign hold 10:03 -> 10:05 overlaps pending restart");
	assert.equal(proj.metrics.blocked_head_time.by_kind.checkout_held?.available, true);
	assert.equal(proj.metrics.blocked_head_time.by_kind.checkout_held?.sample_unit, "holds");
	assert.equal(proj.metrics.blocked_head_time.by_kind.checkout_held?.value?.total_ms, 120_000);
	assert.equal(proj.metrics.blocked_head_time.by_kind.factory_held, undefined, "own earlier hold must not block its own pending restart");

	// Scenario B: pending launch_not_released restart after an earlier settled run, with foreign hold starting before settled_at.
	const projPreRelease = projectFactoryMetrics({
		factory: { factory_id: "fac_h", name: "fac-h" },
		queue: [{
			input_id: "in_rst",
			accepted_at: "2026-12-13T10:00:00.000Z",
			disposition: "failed_before_release",
			has_pending_restart: true,
		}],
		attempts: [
			{
				attempt_id: "att_1",
				input_id: "in_rst",
				bound_version: "v1",
				task_id: "task-1",
				state: "settled",
				release_authorized: true,
				release_authorized_at: "2026-12-13T10:00:30.000Z",
				created_at: "2026-12-13T10:00:25.000Z",
				updated_at: "2026-12-13T10:02:00.000Z",
				settlement: { settled_at: "2026-12-13T10:02:00.000Z" },
			},
			{
				attempt_id: "att_2",
				input_id: "in_rst",
				bound_version: "v1",
				task_id: "task-2",
				state: "proven_not_released",
				release_authorized: false,
				created_at: "2026-12-13T10:02:30.000Z",
				updated_at: "2026-12-13T10:02:40.000Z",
			},
		],
		capacity: {
			blocking_hold: {
				scope: "checkout",
				factory_id: "fac_other",
				input_id: "in_other",
				held_at: "2026-12-13T10:01:00.000Z",
				state: "active",
			},
		},
		head_status: { eligible: false, blocking_kind: "checkout_held" },
		requests: [],
	}, { now: "2026-12-13T10:05:00.000Z" });

	assert.equal(projPreRelease.metrics.blocked_head_time.available, true);
	assert.equal(projPreRelease.metrics.blocked_head_time.by_kind.checkout_held?.sample_unit, "holds");
	assert.equal(projPreRelease.metrics.blocked_head_time.by_kind.checkout_held?.value?.total_ms, 180_000, "clips foreign hold to latest terminal 10:02 -> 10:05");
});
