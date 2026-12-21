import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, Script } from "node:vm";
import { projectFactoryMetrics } from "../factory/telemetry.ts";
import type { Inspection } from "../factory/operations.ts";
import { queueSnapshot } from "../factory/viewer/queue.ts";
import { startViewer } from "../factory/viewer/server.ts";
import { pickSummaryCard, summarizeFactories, type CardRunner } from "../factory/viewer/summary.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SAFE_JS_PATH = join(ROOT, "factory", "viewer", "assets", "safe.js");
const APP_JS_PATH = join(ROOT, "factory", "viewer", "assets", "app.js");

function loadSafe(): any {
	const source = readFileSync(SAFE_JS_PATH, "utf8");
	const context = createContext(Object.create(null));
	new Script(source, { filename: "safe.js" }).runInContext(context, { timeout: 1000 });
	return (context as any).FactoryViewerSafe;
}

function minimalInspection(factoryId: string): Inspection {
	return {
		factory: {
			factory_id: factoryId,
			name: `factory-${factoryId}`,
			management: "managed",
			current_version: "v1",
		},
		versions: [],
		queue: [],
		attempts: [],
		head_status: { eligible: false, blocking_kind: "empty", explanation: "Queue is empty." },
		capacity: { factory_slot: "free", checkout_slot: "free" },
		uncertainty: [],
		attention: [],
	} as unknown as Inspection;
}

function stubCreateReader(
	factoryIds: string[],
	onRead: (id: string, count: number) => void,
) {
	let readCount = 0;
	return () => ({
		statePath: "/nonexistent/factories.sqlite",
		coordinationPath: "/nonexistent/coordination.sqlite",
		indexRoot: "/nonexistent/index",
		blockedPaths: ["/nonexistent"],
		bootstrap: {} as any,
		preflight: {} as any,
		op: (arg: any) => {
			if (arg?.action === "list") {
				return factoryIds.map(factory_id => ({
					factory_id,
					name: `factory-${factory_id}`,
					current_version: "v1",
					management: "managed",
				}));
			}
			throw new Error(`Unexpected op action: ${arg?.action}`);
		},
		inspectLive: (factoryId: string) => {
			readCount += 1;
			onRead(factoryId, readCount);
			return { inspection: minimalInspection(factoryId), releases: [] };
		},
	});
}

function spinMs(ms: number) {
	const end = performance.now() + ms;
	while (performance.now() < end) {
		// Force synchronous time to pass between yields so the HTTP server processes socket closes on the poll phase.
	}
}

test("SF-1(a): single client disconnect aborts remaining GET /api/factories inspections", { timeout: 30000 }, async () => {
	const ids = Array.from({ length: 64 }, (_, i) => `f-${i}`);
	let reads = 0;
	let reqA: http.ClientRequest | undefined;
	const viewer = await startViewer(
		{ statePath: "/nonexistent/factories.sqlite" },
		{
			createReader: stubCreateReader(ids, (_id, count) => {
				reads = count;
				if (count === 2 && reqA) {
					reqA.destroy();
				}
				if (count >= 2 && count <= 8) {
					spinMs(5);
				}
			}) as any,
		},
	);
	try {
		await new Promise<void>(resolve => {
			reqA = http.get(`${viewer.url}/api/factories`, res => {
				res.resume();
				res.on("end", resolve);
				res.on("error", () => resolve());
			});
			reqA.on("error", () => resolve());
			reqA.on("close", () => setTimeout(resolve, 150));
		});
		assert.ok(reads > 0, "at least one read started");
		assert.ok(reads < ids.length, `expected abort before all ${ids.length} reads, got ${reads}`);
	} finally {
		await viewer.close();
	}
});

test("SF-1(b): post-setImmediate budget overshoot stops before calling next read(factoryId)", { timeout: 30000 }, async () => {
	let clock = 0;
	let readCalls = 0;
	const originalSetImmediate = globalThis.setImmediate;
	globalThis.setImmediate = ((fn: (...args: any[]) => void, ...args: any[]) => {
		return originalSetImmediate(() => {
			// Simulate event-loop stall while parked at setImmediate past budgetMs.
			clock = 3000;
			fn(...args);
		});
	}) as typeof setImmediate;
	try {
		const out = await summarizeFactories(
			["f-0", "f-1"],
			id => {
				readCalls += 1;
				return { inspection: minimalInspection(id), releases: [] };
			},
			[],
			{ budgetMs: 2000, now: () => clock },
		);
		assert.equal(readCalls, 0, "must not execute read() after waking past budget");
		assert.equal(out.get("f-0")?.evidence, "unavailable");
		assert.equal(out.get("f-1")?.evidence, "unavailable");
	} finally {
		globalThis.setImmediate = originalSetImmediate;
	}
});

test("SF-1(c): concurrent GET /api/factories requests coalesce to a single summary pass", { timeout: 30000 }, async () => {
	const ids = Array.from({ length: 10 }, (_, i) => `coal-${i}`);
	let reads = 0;
	const viewer = await startViewer(
		{ statePath: "/nonexistent/factories.sqlite" },
		{
			createReader: stubCreateReader(ids, (_id, count) => {
				reads = count;
			}) as any,
		},
	);
	try {
		const responses = await Promise.all(
			Array.from({ length: 8 }, async () => {
				const res = await fetch(`${viewer.url}/api/factories`);
				assert.equal(res.status, 200);
				return res.json() as Promise<{ factories: Array<{ factory_id: string; summary: { evidence: string } }> }>;
			}),
		);
		assert.equal(reads, ids.length, `expected 1 summary pass (${ids.length} reads), got ${reads}`);
		for (const body of responses) {
			assert.equal(body.factories.length, ids.length);
			for (const entry of body.factories) {
				assert.equal(entry.summary.evidence, "available");
			}
		}
	} finally {
		await viewer.close();
	}
});

test("SF-1(d): client A disconnecting while client B stays connected does NOT abort client B", { timeout: 30000 }, async () => {
	const ids = Array.from({ length: 16 }, (_, i) => `shared-${i}`);
	let reads = 0;
	let reqA: http.ClientRequest | undefined;
	const viewer = await startViewer(
		{ statePath: "/nonexistent/factories.sqlite" },
		{
			createReader: stubCreateReader(ids, (_id, count) => {
				reads = count;
				if (count === 2 && reqA) {
					reqA.destroy();
				}
				if (count === 2) {
					spinMs(10);
				}
			}) as any,
		},
	);
	try {
		const promiseA = new Promise<void>(resolve => {
			reqA = http.get(`${viewer.url}/api/factories`, res => {
				res.resume();
				res.on("end", resolve);
				res.on("error", () => resolve());
			});
			reqA.on("error", () => resolve());
		});
		const promiseB = new Promise<{ status: number; body: any }>((resolve, reject) => {
			const reqB = http.get(`${viewer.url}/api/factories`, res => {
				let data = "";
				res.setEncoding("utf8");
				res.on("data", chunk => { data += chunk; });
				res.on("end", () => {
					try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }); }
					catch (err) { reject(err); }
				});
			});
			reqB.on("error", reject);
		});
		await Promise.all([promiseA, promiseB]);
		const resultB = await promiseB;
		assert.equal(resultB.status, 200);
		assert.equal(resultB.body.factories.length, ids.length);
		assert.equal(reads, ids.length, "shared pass must finish all factories for client B");
		for (const entry of resultB.body.factories) {
			assert.equal(entry.summary.evidence, "available");
		}
	} finally {
		await viewer.close();
	}
});

test("SF-2: splitQueueEntries, summarizeFactoryCard, telemetry cycle_time_series, and app statsCycleSeries preserve ordering and tie-breaking", () => {
	const safe = loadSafe();
	const entries = [
		{ input_id: "i-run", queue_position: 1, disposition: "running" },
		{ input_id: "i-q2", queue_position: 3, disposition: "queued" },
		{ input_id: "i-q1", queue_position: 2, disposition: "blocked" },
		{ input_id: "i-d1", queue_position: 4, disposition: "settled", finished_at: "2026-01-01T00:00:02.000Z" },
		{ input_id: "i-d2", queue_position: 6, disposition: "settled", finished_at: "2026-01-01T00:00:02.000Z" },
		{ input_id: "i-d3", queue_position: 5, disposition: "cleared", accepted_at: "2026-01-01T00:00:03.000Z" },
		{ input_id: "i-d4", queue_position: 7, disposition: "discarded", finished_at: "2026-01-01T00:00:01.000Z" },
	];
	const split = safe.splitQueueEntries(entries);
	assert.deepEqual(split.open.map((e: any) => e.input_id), ["i-run", "i-q1", "i-q2"]);
	// Newest first; same timestamp breaks ties by higher queue_position first.
	assert.deepEqual(split.done.map((e: any) => e.input_id), ["i-d3", "i-d2", "i-d1", "i-d4"]);
	assert.equal(safe.countWaitingInputs(entries), 2);
	assert.equal(safe.countWaitingInputs(split.open), 2);
	const card = safe.summarizeFactoryCard({ state: "running" }, { evidence: "available", entries, attention: { items: [] } });
	assert.equal(card.queue_depth, 2);

	// Telemetry cycle_time_series ordering & input_id tie-breaking.
	const metrics = projectFactoryMetrics({
		factory: { factory_id: "f-m", name: "m", management: "managed", current_version: "v1" },
		versions: [],
		queue: [
			{ input_id: "in-b", reference: "r-b", queue_position: 1, bound_version: "v1", accepted_at: "2026-01-01T00:00:00.000Z", disposition: "settled" },
			{ input_id: "in-a", reference: "r-a", queue_position: 2, bound_version: "v1", accepted_at: "2026-01-01T00:00:00.000Z", disposition: "settled" },
			{ input_id: "in-c", reference: "r-c", queue_position: 3, bound_version: "v1", accepted_at: "2026-01-01T00:00:00.000Z", disposition: "settled" },
		],
		attempts: [
			{ attempt_id: "a-b", input_id: "in-b", state: "settled", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:10.000Z", release_authorized: true, release_authorized_at: "2026-01-01T00:00:01.000Z", settlement: { settled_at: "2026-01-01T00:00:10.000Z", outcome: "succeeded", capacity_release: "released", execution_settlement: { state: "settled" }, released_holds: [] } },
			{ attempt_id: "a-a", input_id: "in-a", state: "settled", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:10.000Z", release_authorized: true, release_authorized_at: "2026-01-01T00:00:01.000Z", settlement: { settled_at: "2026-01-01T00:00:10.000Z", outcome: "succeeded", capacity_release: "released", execution_settlement: { state: "settled" }, released_holds: [] } },
			{ attempt_id: "a-c", input_id: "in-c", state: "settled", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:05.000Z", release_authorized: true, release_authorized_at: "2026-01-01T00:00:01.000Z", settlement: { settled_at: "2026-01-01T00:00:05.000Z", outcome: "succeeded", capacity_release: "released", execution_settlement: { state: "settled" }, released_holds: [] } },
		],
		capacity: { factory_slot: "free", checkout_slot: "free" },
		head_status: { eligible: false, blocking_kind: "empty", explanation: "" },
		coordination: { available: true, factory_slot: { held: false }, checkout_slot: { held: false } },
		uncertainty: [],
		attention: [],
	} as any);
	assert.deepEqual(metrics.cycle_time_series.map(p => p.input_id), ["in-c", "in-a", "in-b"]);

	// App statsCycleSeries ordering, tie-breaking, and non-negative duration guard.
	const appSource = readFileSync(APP_JS_PATH, "utf8");
	const fnMatch = /function statsCycleSeries\(data\)\s*\{[\s\S]*?\n\}/.exec(appSource);
	assert.ok(fnMatch, "statsCycleSeries function found in app.js");
	const ctx = createContext({ statsHasCount: (v: unknown) => typeof v === "number" && Number.isFinite(v) });
	new Script(fnMatch[0], { filename: "statsCycleSeries.js" }).runInContext(ctx);
	const sorted = (ctx as any).statsCycleSeries({
		cycle_time_series: [
			{ input_id: "b", settled_at: "2026-01-01T00:00:10.000Z", duration_ms: 10 },
			{ input_id: "a", settled_at: "2026-01-01T00:00:10.000Z", duration_ms: 10 },
			{ input_id: "neg", settled_at: "2026-01-01T00:00:01.000Z", duration_ms: -5 },
			{ input_id: "c", settled_at: "2026-01-01T00:00:05.000Z", duration_ms: 0 },
		],
	});
	assert.deepEqual(Array.from(sorted.map((p: any) => p.input_id)), ["c", "a", "b"]);
});

test("Nit 1: pickSummaryCard allowlists keys, loadRunner retries next request, and runner errors isolate cleanly", async () => {
	const picked = pickSummaryCard(
		{
			state: "running",
			queue_depth: 2,
			attention_count: 1,
			extra_secret: "MUST_NOT_LEAK",
			progress: {
				total: 3,
				finished: 1,
				extra_progress: "DROP",
				active: [{ number: 2, id: "step-2", state_key: "running", extra_step: "DROP" }],
			},
		},
		[],
	);
	assert.deepEqual(Object.keys(picked).sort(), ["attention_count", "evidence", "progress", "queue_depth", "state"]);
	assert.deepEqual(Object.keys(picked.progress!).sort(), ["active", "finished", "total"]);
	assert.deepEqual(Object.keys(picked.progress!.active[0]!).sort(), ["id", "number", "state_key"]);

	// Real cross-realm VM result from safe.js must be rebuilt with host prototypes (including progress.active).
	const safe = loadSafe();
	const rawVmCard = safe.summarizeFactoryCard(
		{
			state: "running",
			checked_at: "2026-01-01T00:00:10.000Z",
			graph: {
				evidence: "available",
				nodes: [{ id: "step-a", status: "running", current_attempt: { started_at: "2026-01-01T00:00:00.000Z" } }],
				edges: [],
			},
		},
		{ evidence: "available", entries: [], attention: { items: [] } },
	);
	assert.equal(rawVmCard.progress.active instanceof Array, false, "sanity: raw VM array is cross-realm");
	const pickedVm = pickSummaryCard(rawVmCard, []);
	assert.equal(Object.getPrototypeOf(pickedVm), Object.prototype);
	assert.equal(Object.getPrototypeOf(pickedVm.progress), Object.prototype);
	assert.equal(Array.isArray(pickedVm.progress!.active), true);
	assert.equal(pickedVm.progress!.active instanceof Array, true);
	assert.equal(Object.getPrototypeOf(pickedVm.progress!.active), Array.prototype);
	assert.equal(Object.getPrototypeOf(pickedVm.progress!.active[0]), Object.prototype);
	assert.deepEqual(pickedVm.progress!.active, [{ number: 1, id: "step-a", state_key: "running" }]);

	// Non-finite numbers (NaN / Infinity) are rejected or coerced cleanly.
	assert.throws(() => pickSummaryCard({ state: "idle", queue_depth: Number.NaN, attention_count: 0 }, []));
	assert.throws(() => pickSummaryCard({ state: "idle", queue_depth: 0, attention_count: Number.POSITIVE_INFINITY }, []));
	const pickedBadProgress = pickSummaryCard(
		{ state: "running", queue_depth: 0, attention_count: 0, progress: { total: Number.POSITIVE_INFINITY, finished: 0, active: [] } },
		[],
	);
	assert.equal("progress" in pickedBadProgress, false);
	const pickedBadActiveNum = pickSummaryCard(
		{ state: "running", queue_depth: 0, attention_count: 0, progress: { total: 1, finished: 0, active: [{ number: Number.NaN, id: "s", state_key: "running" }] } },
		[],
	);
	assert.equal(pickedBadActiveNum.progress!.active[0]!.number, 0);

	// Load failure: loadRunner is attempted once per summarizeFactories call, not once per factory.
	let loadAttempts = 0;
	let readCalls = 0;
	const first = await summarizeFactories(
		["a", "b", "c"],
		id => {
			readCalls += 1;
			return { inspection: minimalInspection(id), releases: [] };
		},
		[],
		{},
		undefined,
		() => {
			loadAttempts += 1;
			throw new Error("EMFILE");
		},
	);
	assert.equal(loadAttempts, 1, "must not retry safe.js load for each factory in the same pass");
	assert.equal(readCalls, 0, "must not inspect factories when safe.js failed to load");
	for (const id of ["a", "b", "c"]) assert.equal(first.get(id)?.evidence, "unavailable");

	// Next request retries cleanly and isolates per-factory errors.
	const goodRunner: CardRunner = {
		summarize: (_live, queue: any) => {
			if (queue?.factory_id === "bad") throw new Error("unexpected vm failure");
			return { state: "idle", queue_depth: 0, attention_count: 0 };
		},
	};
	const second = await summarizeFactories(
		["bad", "good"],
		id => ({ inspection: minimalInspection(id), releases: [] }),
		[],
		{},
		undefined,
		() => {
			loadAttempts += 1;
			return goodRunner;
		},
	);
	assert.equal(loadAttempts, 2, "next summarizeFactories call retries loading");
	assert.equal(second.get("bad")?.evidence, "unavailable");
	assert.equal(second.get("good")?.evidence, "available");
});

test("Nit 2: summary.reason preserves surrogate pairs and scrubs blocked paths", () => {
	const safe = loadSafe();
	const emojiAtBoundary = `${"a".repeat(255)}😀`;
	const emojiOverBoundary = `${"a".repeat(255)}😀b`;
	const card1 = safe.summarizeFactoryCard({ state: "blocked", reason: emojiAtBoundary }, { evidence: "available", entries: [], attention: { items: [] } });
	const card2 = safe.summarizeFactoryCard({ state: "blocked", reason: emojiOverBoundary }, { evidence: "available", entries: [], attention: { items: [] } });
	assert.equal(card1.reason.isWellFormed(), true);
	assert.equal(card2.reason.isWellFormed(), true);
	assert.equal(card1.reason, emojiAtBoundary);
	assert.equal(card2.reason, emojiAtBoundary);

	const pickedEmoji = pickSummaryCard({ state: "blocked", queue_depth: 0, attention_count: 1, reason: card1.reason }, []);
	assert.equal(pickedEmoji.reason?.isWellFormed(), true);
	assert.equal(pickedEmoji.reason, emojiAtBoundary);

	const pickedPath = pickSummaryCard(
		{ state: "blocked", queue_depth: 0, attention_count: 1, reason: "Blocked at /home/alice/secret/repo" },
		["/home/alice/secret"],
	);
	assert.equal(pickedPath.reason?.includes("/home/alice"), false);
	assert.equal(pickedPath.reason?.includes("[redacted-path]"), true);
});

test("Nit 3: queueSnapshot boundedRunOutcome normalizes cleared attempts with clearance observations", () => {
	const inspection = {
		...minimalInspection("f-clear"),
		queue: [
			{
				input_id: "in-clear",
				reference: "ref-clear",
				queue_position: 1,
				bound_version: "v1",
				accepted_at: "2026-01-01T00:00:00.000Z",
				disposition: "cleared",
				attempt: {
					attempt_id: "att-clear",
					state: "cleared",
					bound_version: "v1",
					task_id: "t-1",
					request_id: "r-1",
					release_authorized: true,
					release_authorized_at: "2026-01-01T00:00:01.000Z",
					created_at: "2026-01-01T00:00:00.000Z",
					updated_at: "2026-01-01T00:00:05.000Z",
					clearance: {
						cleared_at: "2026-01-01T00:00:05.000Z",
						released_holds: [],
						observations: {
							outcome: "failed",
							execution_settlement: { state: "unsettled" },
						},
					},
				},
			},
		],
	} as unknown as Inspection;
	const snapshot = queueSnapshot(inspection, "f-clear", "all");
	assert.equal(snapshot.entries[0]?.run_outcome, "failed");
});

test("Nit 5: summarizeRunProgress handles a 5,000-deep linear parent_node_id chain without stack overflow", () => {
	const safe = loadSafe();
	const depth = 5000;
	const nodes = Array.from({ length: depth }, (_, i) => ({
		id: `n-${i}`,
		status: i === depth - 1 ? "running" : "succeeded",
		...(i > 0 ? { parent_node_id: `n-${i - 1}` } : {}),
		current_attempt: {},
	}));
	const progress = safe.summarizeRunProgress({
		state: "running",
		checked_at: "2026-01-01T00:00:10.000Z",
		graph: { evidence: "available", nodes, edges: [] },
	});
	assert.ok(progress);
	assert.equal(progress.total, 1);
	assert.equal(progress.finished, 0);
	assert.deepEqual({ finished: progress.steps[0].subtree.finished, total: progress.steps[0].subtree.total }, { finished: depth - 1, total: depth });
});

test("Nit 6: ATTENTION_TIERS uses a null prototype", () => {
	const appSource = readFileSync(APP_JS_PATH, "utf8");
	const match = /const ATTENTION_TIERS = (Object\.freeze\([\s\S]*?\));/.exec(appSource);
	assert.ok(match, "ATTENTION_TIERS declaration found in app.js");
	const ctx = createContext({ T: { attention_tier_person: "p", attention_tier_failure: "f", attention_tier_notice: "n" } });
	const tiers = new Script(`(${match[1]})`, { filename: "attentionTiers.js" }).runInContext(ctx);
	assert.equal(Object.getPrototypeOf(tiers), null);
	assert.equal(tiers.toString, undefined);
	assert.equal(tiers.constructor, undefined);
	assert.equal(tiers.person.symbol, "⚑");
});
