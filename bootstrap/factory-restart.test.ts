import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, Script } from "node:vm";
import {
	buildInputRow,
	buildRestartRow,
	FACTORY_STORAGE_VERSION,
	MISSING_RESTART_TABLE_ERROR,
	type StoredRestart,
} from "./factory-records.ts";
import { inspectFactoryReleaseState } from "./factory-evidence.ts";
import { readJson, type BootstrapManifest } from "./session-store.ts";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority, type ClearanceDecision } from "../factory/operations.ts";
import { createFactoryQueueScheduler } from "../factory/scheduler.ts";
import { queueSnapshot } from "../factory/viewer/queue.ts";
import { notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

function loadSafeApi() {
	const source = readFileSync(new URL("../factory/viewer/assets/safe.js", import.meta.url), "utf8");
	const ctx = createContext(Object.create(null)) as Record<string, unknown>;
	new Script(source, { filename: "safe.js" }).runInContext(ctx, { timeout: 1000 });
	return (ctx as { FactoryViewerSafe: { splitQueueEntries(entries: unknown[]): { open: any[]; done: any[] }; countWaitingInputs(entries: unknown[]): number } }).FactoryViewerSafe;
}

const MODEL = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

function restartFixture(
	t: test.TestContext,
	options: {
		personas?: string[];
		draft?: Record<string, unknown>;
		atLaunchCommit?: (phase: string) => void;
	} = {},
) {
	const personas = options.personas ?? ["builder"];
	const f = serviceFixture(t, personas);
	const dbPath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "coord.sqlite");
	const open = (overrides?: { atLaunchCommit?: (phase: string) => void }) =>
		factoryOperations(dbPath, f.service, {
			coordinationPath,
			...(overrides?.atLaunchCommit ?? options.atLaunchCommit ? { atLaunchCommit: (overrides?.atLaunchCommit ?? options.atLaunchCommit) as any } : {}),
		});
	const draft = options.draft ?? {
		topology: "chain",
		task: "Restart fixture",
		project_cwd: f.cwd,
		agents: [{ name: "builder", sub_task: "Build the requested change" }],
	};
	const publish = (name = "restart-fac", overrideDraft: Record<string, unknown> = draft) =>
		open()({ action: "publish", name, draft: overrideDraft, sessionModel: MODEL });
	const makeAuthority = (sessionId = "manager-1") =>
		createManagerAuthority({ pi_session_id: sessionId, pi_session_file: join(f.root, `${sessionId}.jsonl`) });
	const runWorkers = async (
		taskId: string,
		outcomes: Record<string, { status: "success" | "partial" | "failure"; summary?: string; detail?: string; extra?: Record<string, unknown> }>,
	) => {
		const dir = join(f.cwd, ".pi", "agent-sessions", taskId);
		const manifest = readJson<BootstrapManifest>(join(dir, "manifest.json"));
		for (const entry of manifest.pane_manifest) {
			const spec = outcomes[entry.node_id];
			if (!spec) continue;
			const worker = workerFromConfig(t, join(dir, `${entry.instance_id}.config.json`), {
				model: { provider: MODEL.provider, id: MODEL.id },
			});
			await worker.start();
			await worker.beforeStart();
			await worker.complete({
				status: spec.status,
				summary: spec.summary ?? `${entry.node_id} ${spec.status}`,
				detail: spec.detail ?? `Completed ${entry.node_id} as ${spec.status}`,
				...(spec.extra ?? {}),
			});
		}
	};
	const readRestartRows = (factoryId: string): StoredRestart[] => {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const ver = Number(db.prepare("PRAGMA user_version").get()?.user_version);
			if (ver < FACTORY_STORAGE_VERSION) return [];
			return db.prepare("SELECT * FROM factory_restarts WHERE factory_id = ? ORDER BY input_id ASC, restart_seq ASC").all(factoryId) as unknown as StoredRestart[];
		} finally {
			db.close();
		}
	};
	return { ...f, dbPath, coordinationPath, open, publish, makeAuthority, runWorkers, readRestartRows, draft };
}

test("restart setting validation, default limit, absent-means-off digest preservation, and per-input version binding", async t => {
	const f = restartFixture(t);
	const facOff = f.publish("fac-off", f.draft);
	const facFalse = f.publish("fac-false", { ...f.draft, restart: false });
	const facTrue = f.publish("fac-true", { ...f.draft, restart: true });
	const facEmptyObj = f.publish("fac-empty", { ...f.draft, restart: {} });
	const facTwo = f.publish("fac-two", { ...f.draft, restart: { max_restarts: 2 } });
	const facThree = f.publish("fac-three", { ...f.draft, restart: { max_restarts: 3 } });

	const vOff = f.open()({ action: "inspect", factory_id: facOff.factory_id }).versions[0]!;
	const vFalse = f.open()({ action: "inspect", factory_id: facFalse.factory_id }).versions[0]!;
	const vTrue = f.open()({ action: "inspect", factory_id: facTrue.factory_id }).versions[0]!;
	const vEmptyObj = f.open()({ action: "inspect", factory_id: facEmptyObj.factory_id }).versions[0]!;
	const vTwo = f.open()({ action: "inspect", factory_id: facTwo.factory_id }).versions[0]!;
	const vThree = f.open()({ action: "inspect", factory_id: facThree.factory_id }).versions[0]!;

	assert.equal(f.open()({ action: "inspect", factory_id: facOff.factory_id }).definition?.restart, undefined);
	assert.equal(vOff.digest, vFalse.digest, "explicit restart: false matches omitted restart digest");
	assert.deepEqual(f.open()({ action: "inspect", factory_id: facTrue.factory_id }).definition?.restart, { max_restarts: 1 });
	assert.deepEqual(f.open()({ action: "inspect", factory_id: facEmptyObj.factory_id }).definition?.restart, { max_restarts: 1 });
	assert.equal(vTrue.digest, vEmptyObj.digest, "restart: true and restart: {} both default to limit 1");
	assert.notEqual(vOff.digest, vTrue.digest, "turning restart on changes the version digest");
	assert.notEqual(vTrue.digest, vTwo.digest, "limit 1 vs 2 changes the version digest");
	assert.notEqual(vTwo.digest, vThree.digest, "limit 2 vs 3 changes the version digest");

	// Out-of-range and malformed values rejected at publish and update with message naming 1 to 3
	for (const bad of [
		{ max_restarts: 0 },
		{ max_restarts: 4 },
		{ max_restarts: -1 },
		{ max_restarts: 1.5 },
		{ max_restarts: "2" },
	]) {
		assert.throws(
			() => f.publish(`bad-${Math.random().toString(36).slice(2, 8)}`, { ...f.draft, restart: bad }),
			/1 to 3/,
			`publish must reject ${JSON.stringify(bad)} with range`,
		);
		assert.throws(
			() => f.open()({ action: "update", factory_id: facOff.factory_id, draft: { ...f.draft, restart: bad }, sessionModel: MODEL }),
			/1 to 3/,
			`update must reject ${JSON.stringify(bad)} with range`,
		);
	}
	assert.throws(() => f.publish("bad-null", { ...f.draft, restart: null }), /cannot be null/i);
	assert.throws(() => f.publish("bad-extra", { ...f.draft, restart: { max_restarts: 1, extra: true } }), /unknown setting/i);

	// Per-input version binding: v1 has restart off, v2 has restart limit 2
	const auth = f.makeAuthority();
	f.open()({ action: "resume", factory_id: facOff.factory_id, authority: auth });
	const first = f.open()({ action: "submit", factory_id: facOff.factory_id, reference: "in-v1", brief: "Bound to v1", authority: auth });
	assert.equal(first.bound_version, "v1");
	f.open()({ action: "update", factory_id: facOff.factory_id, draft: { ...f.draft, restart: { max_restarts: 2 } }, sessionModel: MODEL, authority: auth });
	const second = f.open()({ action: "submit", factory_id: facOff.factory_id, reference: "in-v2", brief: "Bound to v2", authority: auth });
	assert.equal(second.bound_version, "v2");

	const launched: string[] = [];
	const scheduler = createFactoryQueueScheduler({
		factory: f.open(),
		factoryId: facOff.factory_id,
		authority: auth,
		onLaunch: r => { launched.push(`${r.input_id}:${r.bound_version}:${r.task_id}`); },
	});

	await scheduler.advance();
	assert.equal(launched.length, 1);
	const task1 = launched[0]!.split(":")[2]!;
	await f.runWorkers(task1, { builder: { status: "failure" } });
	await scheduler.advance(); // settles in-v1 (bound to v1, restart off) -> immediately launches in-v2!
	assert.equal(f.readRestartRows(facOff.factory_id).length, 0, "v1 input never restarts after factory updated to v2");
	assert.equal(launched.length, 2);
	assert.equal(launched[1]!.split(":")[0], second.input_id);
	assert.equal(launched[1]!.split(":")[1], "v2");

	const task2 = launched[1]!.split(":")[2]!;
	await f.runWorkers(task2, { builder: { status: "failure" } });
	await scheduler.advance(); // settles in-v2 (bound to v2, restart on) -> restarts in-v2!
	assert.equal(f.readRestartRows(facOff.factory_id).length, 1);
	assert.equal(launched.length, 3);
	assert.equal(launched[2]!.split(":")[0], second.input_id);
	assert.equal(launched[2]!.split(":")[1], "v2");
	assert.notEqual(launched[2]!.split(":")[2], task2);
});

test("partial node feeding a require-success node settles blocked, restarts ahead of queued inputs with brief unchanged, and leaves checkout intact", async t => {
	const draft = {
		topology: "graph",
		restart: true,
		task: "Blocked restart",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build step" },
			{ node_id: "verify", persona: "checker", depends_on: ["build"], dependency_policy: "require_success", sub_task: "Check step" },
		],
	};
	const f = restartFixture(t, { personas: ["builder", "checker"], draft: { ...draft, project_cwd: "" } });
	const fac = f.publish("blocked-fac", { ...draft, project_cwd: f.cwd });
	const auth = f.makeAuthority();
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });

	const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Original brief stays verbatim", authority: auth });
	const second = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-2", brief: "Second queued brief", authority: auth });

	// Place an uncommitted file representing checkout state from the run
	const checkoutMarker = join(f.cwd, "work-in-progress.txt");
	writeFileSync(checkoutMarker, "keep me intact\n");

	const launches: Array<{ input_id: string; attempt_id: string; request_id: string; task_id: string; bound_version: string; brief?: string }> = [];
	const scheduler = createFactoryQueueScheduler({
		factory: f.open(),
		factoryId: fac.factory_id,
		authority: auth,
		onLaunch: r => {
			launches.push({
				input_id: r.input_id,
				attempt_id: r.attempt_id,
				request_id: r.request_id,
				task_id: r.task_id,
				bound_version: r.bound_version,
				brief: r.manifest.submitted_brief,
			});
		},
	});

	await scheduler.advance();
	assert.equal(launches.length, 1);
	assert.equal(launches[0]!.input_id, first.input_id);

	// Partial on build feeds require_success on verify -> verify starts, sees partial upstream, blocks -> run settles as blocked
	{
		const dir = join(f.cwd, ".pi", "agent-sessions", launches[0]!.task_id);
		const manifest = readJson<BootstrapManifest>(join(dir, "manifest.json"));
		const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const verifyEntry = manifest.pane_manifest.find(e => e.node_id === "verify")!;
		const buildWorker = workerFromConfig(t, join(dir, `${buildEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
		const verifyWorker = workerFromConfig(t, join(dir, `${verifyEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
		await buildWorker.start();
		await verifyWorker.start();
		await buildWorker.beforeStart();
		await buildWorker.complete({ status: "partial", summary: "Partial build", detail: "Non-mandatory item left" });
		await verifyWorker.beforeStart(notification(buildWorker, verifyWorker));
		await verifyWorker.deliverFollowUps();
	}

	// Settle directly first so we can observe the durable pending-restart state between settlement and launch
	const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	assert.equal(settled.settled, true, `${settled.reason} | ${JSON.stringify(settled.settlement)}`);
	assert.equal(settled.settlement?.outcome, "blocked");
	assert.equal(settled.restart_pending?.trigger, "run_blocked");
	assert.equal(settled.restart_pending?.restart_seq, 1);
	assert.equal(settled.restart_pending?.max_restarts, 1);

	// Pending restart is durably recorded, input is not final, occupies queue capacity, blocks deletion & outcome recording
	const midView = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(midView.uncertainty.length, 0, midView.uncertainty.join("; "));
	assert.equal(midView.head_status.eligible, true, midView.head_status.reason);
	assert.equal(midView.head_status.input_id, first.input_id, "pending restart stays ahead of queued input #2");
	assert.equal(midView.capacity.queue_used, 2, "settled input with pending restart still occupies its queue slot");
	assert.equal(midView.queue.find(q => q.input_id === first.input_id)?.has_pending_restart, true);
	assert.equal(midView.queue.find(q => q.input_id === first.input_id)?.disposition, "settled");
	assert.equal(f.open()({ action: "receipt", factory_id: fac.factory_id, reference: "in-1" }).has_pending_restart, true);

	// Viewer queue snapshot projects is_final: false and safe.js treats it as open/waiting
	const qSnap = queueSnapshot(midView, fac.factory_id, "all");
	const row1 = qSnap.entries.find(e => e.input_id === first.input_id)!;
	assert.equal(row1.disposition, "settled");
	assert.equal(row1.is_final, false);
	assert.equal(row1.finished_at, undefined);
	assert.equal(queueSnapshot(midView, fac.factory_id, "open").entries.some(e => e.input_id === first.input_id), true);
	const safe = loadSafeApi();
	const split = safe.splitQueueEntries(qSnap.entries);
	assert.ok(split.open.some((e: any) => e.input_id === first.input_id));
	assert.ok(!split.done.some((e: any) => e.input_id === first.input_id));
	assert.equal(safe.countWaitingInputs(qSnap.entries), 2);

	// Outcome recording refused while restart is pending
	assert.throws(
		() => f.open()({ action: "record_outcome", factory_id: fac.factory_id, input_id: first.input_id, outcome: "abandoned", caller: "human" }),
		/restart is pending/i,
	);

	// Deletion refused while restart is pending
	await assert.rejects(
		() => f.open()({ action: "delete", factory_id: fac.factory_id, authority: auth, confirm: async () => true }),
		/pending restart/i,
	);

	// Advance scheduler -> restarts input #1 ahead of input #2 with new identities and original brief unchanged
	await scheduler.advance();
	assert.equal(launches.length, 2);
	assert.equal(launches[1]!.input_id, first.input_id);
	assert.equal(launches[1]!.bound_version, first.bound_version);
	assert.notEqual(launches[1]!.attempt_id, launches[0]!.attempt_id);
	assert.notEqual(launches[1]!.request_id, launches[0]!.request_id);
	assert.notEqual(launches[1]!.task_id, launches[0]!.task_id);
	assert.equal(readFileSync(checkoutMarker, "utf8"), "keep me intact\n", "checkout left untouched");
	assert.equal(f.open()({ action: "receipt", factory_id: fac.factory_id, reference: "in-1" }).brief, "Original brief stays verbatim");
	assert.equal(f.open()({ action: "receipt", factory_id: fac.factory_id, reference: "in-1" }).queue_position, 1);

	// Zero uncertainty while restarted run is in flight, and earlier settled attempt remains valid release evidence
	const runningView = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(runningView.uncertainty.length, 0, runningView.uncertainty.join("; "));
	const firstSessionDir = join(f.cwd, ".pi", "agent-sessions", launches[0]!.task_id);
	const firstManifest = readJson<BootstrapManifest>(join(firstSessionDir, "manifest.json"));
	const firstRelease = inspectFactoryReleaseState({
		taskId: launches[0]!.task_id,
		token: firstManifest.token,
		sessionDir: firstSessionDir,
		primaryMeta: firstManifest.factory_managed!,
	});
	assert.equal(firstRelease.kind, "released", firstRelease.reason);

	const restartRows = f.readRestartRows(fac.factory_id);
	assert.equal(restartRows.length, 1);
	assert.equal(restartRows[0]!.state, "launched");
	assert.equal(restartRows[0]!.from_attempt_id, launches[0]!.attempt_id);
	assert.equal(restartRows[0]!.launched_attempt_id, launches[1]!.attempt_id);

	// Restarted run succeeds -> input #1 is finally settled, input #2 launches next
	{
		const dir = join(f.cwd, ".pi", "agent-sessions", launches[1]!.task_id);
		const manifest = readJson<BootstrapManifest>(join(dir, "manifest.json"));
		const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const verifyEntry = manifest.pane_manifest.find(e => e.node_id === "verify")!;
		const buildWorker = workerFromConfig(t, join(dir, `${buildEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
		const verifyWorker = workerFromConfig(t, join(dir, `${verifyEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
		await buildWorker.start();
		await verifyWorker.start();
		await buildWorker.beforeStart();
		await buildWorker.complete({ status: "success", summary: "Build ok", detail: "Done" });
		await verifyWorker.beforeStart(notification(buildWorker, verifyWorker));
		await verifyWorker.deliverFollowUps();
		await verifyWorker.complete({ status: "success", summary: "Verify ok", detail: "Done" });
	}
	await scheduler.advance();
	assert.equal(launches.length, 3);
	assert.equal(launches[2]!.input_id, second.input_id);
	const finalView = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(finalView.uncertainty.length, 0, finalView.uncertainty.join("; "));
	assert.equal(queueSnapshot(finalView, fac.factory_id, "all").entries.find(e => e.input_id === first.input_id)?.is_final, true);
});

test("failed run exhausts limit of 2 after 3 total attempts, then input settles and queue moves on", async t => {
	const f = restartFixture(t, {
		draft: { topology: "chain", restart: { max_restarts: 2 }, task: "Limit 2", project_cwd: "" },
	});
	const fac = f.publish("limit-2", {
		topology: "chain",
		restart: { max_restarts: 2 },
		task: "Limit 2",
		project_cwd: f.cwd,
		agents: [{ name: "builder", sub_task: "Build" }],
	});
	const auth = f.makeAuthority();
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Flaky work", authority: auth });
	const second = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-2", brief: "Next work", authority: auth });

	const launches: Array<{ input_id: string; task_id: string }> = [];
	const scheduler = createFactoryQueueScheduler({
		factory: f.open(),
		factoryId: fac.factory_id,
		authority: auth,
		onLaunch: r => { launches.push({ input_id: r.input_id, task_id: r.task_id }); },
	});

	for (let runNum = 1; runNum <= 3; runNum++) {
		await scheduler.advance();
		assert.equal(launches[runNum - 1]!.input_id, first.input_id);
		await f.runWorkers(launches[runNum - 1]!.task_id, { builder: { status: "failure", summary: `Fail ${runNum}` } });
	}
	await scheduler.advance(); // settles run 3 (limit 2 used up) -> launches second!
	assert.equal(launches.length, 4);
	assert.equal(launches[3]!.input_id, second.input_id);

	const rows = f.readRestartRows(fac.factory_id);
	assert.equal(rows.length, 2);
	assert.deepEqual(rows.map(r => [r.restart_seq, r.max_restarts, r.trigger, r.state]), [
		[1, 2, "run_failed", "launched"],
		[2, 2, "run_failed", "launched"],
	]);
	const view = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(view.uncertainty.length, 0, view.uncertainty.join("; "));
	assert.equal(view.queue.find(q => q.input_id === first.input_id)?.has_pending_restart, undefined);
	assert.equal(view.capacity.queue_used, 0, "input #1 is finally settled and input #2 is now running");
});

test("exclusions: succeeded, partial, cancelled, needs_attention, exhaustion request, uncertainty, clearance, and deleted factory never restart", async t => {
	// 1. succeeded
	{
		const f = restartFixture(t);
		const fac = f.publish("ex-succeeded", { ...f.draft, restart: { max_restarts: 2 } });
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
		const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		await f.runWorkers(run.task_id, { builder: { status: "success" } });
		const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
		assert.equal(settled.settled, true);
		assert.equal(settled.restart_pending, undefined);
		assert.equal(f.readRestartRows(fac.factory_id).length, 0);
	}

	// 2. partial (single node, no downstream require_success)
	{
		const f = restartFixture(t);
		const fac = f.publish("ex-partial", { ...f.draft, restart: { max_restarts: 2 } });
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
		const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		await f.runWorkers(run.task_id, { builder: { status: "partial" } });
		const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
		assert.equal(settled.settled, true);
		assert.equal(settled.settlement?.outcome, "partial");
		assert.equal(settled.restart_pending, undefined);
		assert.equal(f.readRestartRows(fac.factory_id).length, 0);
	}

	// 3. cancelled (cancellation intent on the run, even if worker finishes as failure)
	{
		const f = restartFixture(t);
		const fac = f.publish("ex-cancelled", { ...f.draft, restart: { max_restarts: 2 } });
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
		const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		const dir = join(f.cwd, ".pi", "agent-sessions", run.task_id);
		const manifest = readJson<BootstrapManifest>(join(dir, "manifest.json"));
		const bEntry = manifest.pane_manifest[0]!;
		const bWorker = workerFromConfig(t, join(dir, `${bEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
		await bWorker.start();
		await bWorker.beforeStart();
		await f.open()({
			action: "cancel_run",
			factory_id: fac.factory_id,
			input_id: run.input_id,
			attempt_id: run.attempt_id,
			task_id: run.task_id,
			authority: auth,
			confirm: async () => true,
		});
		await bWorker.complete({ status: "failure", summary: "Failed after cancel", detail: "cancelled" });
		const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
		assert.equal(settled.settled, true);
		assert.equal(settled.settlement?.cancellation.intent, "requested");
		assert.equal(settled.restart_pending, undefined);
		assert.equal(f.readRestartRows(fac.factory_id).length, 0);
	}

	// 4. needs_attention (via decision node exhausting max_revisions -> also tests exhaustion request)
	{
		const f = restartFixture(t, { personas: ["builder", "reviewer"] });
		const fac = f.publish("ex-exhaust", {
			topology: "graph",
			restart: { max_restarts: 2 },
			task: "Exhaust",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					sub_task: "Review",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "failed" },
				},
			],
		});
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
		const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		const dir = join(f.cwd, ".pi", "agent-sessions", run.task_id);
		const manifest = readJson<BootstrapManifest>(join(dir, "manifest.json"));
		const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const bWorker = workerFromConfig(t, join(dir, `${bEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
		const rWorker = workerFromConfig(t, join(dir, `${rEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
		const admit = async (sender: typeof bWorker, receiver: typeof bWorker) => {
			await receiver.beforeStart(notification(sender, receiver));
			await receiver.deliverFollowUps();
		};
		await bWorker.start();
		await rWorker.start();
		await bWorker.beforeStart();
		assert.ok(!(await bWorker.complete({ status: "success", summary: "Draft 1", detail: "d1" })).isError);
		await admit(bWorker, rWorker);
		const r1 = await rWorker.complete({ status: "success", summary: "Reject 1", detail: "r1", outputs: { verdict: "reject" } });
		assert.ok(!r1.isError, JSON.stringify(r1));
		await admit(rWorker, bWorker);
		const d2 = await bWorker.complete({ status: "success", summary: "Draft 2", detail: "d2" });
		assert.ok(!d2.isError, JSON.stringify(d2));
		await admit(bWorker, rWorker);
		const r2 = await rWorker.complete({ status: "success", summary: "Reject 2", detail: "r2", outputs: { verdict: "reject" } });
		assert.ok(!r2.isError, JSON.stringify(r2));
		const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.settlement?.outcome, "failed");
		assert.equal(settled.restart_pending, undefined, "exhausted review loop ending failed must never restart");
		assert.equal(f.readRestartRows(fac.factory_id).length, 0);
	}

	// 5. needs_attention outcome (direct)
	{
		const f = restartFixture(t);
		const fac = f.publish("ex-attention", { ...f.draft, restart: { max_restarts: 2 } });
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
		const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		await f.runWorkers(run.task_id, { builder: { status: "success" } });
		// Wrap settlementObservations to simulate needs_attention terminal outcome
		const attnOps = factoryOperations(f.dbPath, {
			...f.service,
			settlementObservations: (taskId: string, cwd: string) => ({
				...f.service.settlementObservations(taskId, cwd),
				outcome: "needs_attention",
				attention: ["run outcome is needs_attention"],
			}),
		}, { coordinationPath: f.coordinationPath });
		const settled = await attnOps({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
		assert.equal(settled.settled, true);
		assert.equal(settled.settlement?.outcome, "needs_attention");
		assert.equal(settled.restart_pending, undefined);
		assert.equal(f.readRestartRows(fac.factory_id).length, 0);
	}

	// 6. uncertainty & operator clearance
	{
		const f = restartFixture(t);
		const fac = f.publish("ex-clear", { ...f.draft, restart: { max_restarts: 2 } });
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
		const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		await f.runWorkers(run.task_id, { builder: { status: "failure" } });
		// Corrupt input disposition to simulate contradiction -> uncertainty
		const db = new DatabaseSync(f.dbPath);
		const row = db.prepare("SELECT * FROM factory_inputs WHERE input_id = ?").get(run.input_id) as any;
		const bad = buildInputRow({ ...row, disposition: "blocked" });
		db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(bad.disposition, bad.record_digest, row.input_id);
		db.close();
		const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
		assert.equal(settled.settled, false);
		assert.equal(f.readRestartRows(fac.factory_id).length, 0);

		const decision: ClearanceDecision = { reason: "Verified exited", evidence: "No process alive", acknowledged_unknown_effects: true };
		const cleared = await f.open()({
			action: "clear_hold",
			factory_id: fac.factory_id,
			input_id: run.input_id,
			attempt_id: run.attempt_id,
			task_id: run.task_id,
			authority: auth,
			confirm: async () => decision,
		});
		assert.equal(cleared.cleared, true);
		assert.equal(f.readRestartRows(fac.factory_id).length, 0, "operator clearance never restarts");
	}

	// 7. deleted factory never launches or restarts
	{
		const f = restartFixture(t);
		const fac = f.publish("ex-deleted", { ...f.draft, restart: { max_restarts: 2 } });
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		const deleted = await f.open()({ action: "delete", factory_id: fac.factory_id, authority: auth, confirm: async () => true });
		assert.equal(deleted.deleted, true);
		const scheduler = createFactoryQueueScheduler({ factory: f.open(), factoryId: fac.factory_id, authority: auth });
		await scheduler.advance();
		assert.equal(f.readRestartRows(fac.factory_id).length, 0);
	}
});

test("stopped factory launches no restart; pending restart launches after resume", async t => {
	const f = restartFixture(t);
	const fac = f.publish("stop-restart", { ...f.draft, restart: true });
	const auth = f.makeAuthority();
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
	f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-2", brief: "Next", authority: auth });

	const launches: Array<{ input_id: string; task_id: string }> = [];
	const scheduler = createFactoryQueueScheduler({
		factory: f.open(),
		factoryId: fac.factory_id,
		authority: auth,
		onLaunch: r => { launches.push({ input_id: r.input_id, task_id: r.task_id }); },
	});

	await scheduler.advance();
	assert.equal(launches.length, 1);
	f.open()({ action: "stop", factory_id: fac.factory_id, authority: auth });
	await f.runWorkers(launches[0]!.task_id, { builder: { status: "failure" } });

	// Settle while stopped records pending restart, but scheduler does not launch while stopped
	await scheduler.advance();
	assert.equal(f.readRestartRows(fac.factory_id).length, 1);
	assert.equal(f.readRestartRows(fac.factory_id)[0]!.state, "pending");
	assert.equal(launches.length, 1, "stopped factory launches no restart");

	await scheduler.advance();
	assert.equal(launches.length, 1, "repeated advance while stopped still launches no restart");

	// Explicit resume unblocks the pending restart ahead of input #2
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
	await scheduler.advance();
	assert.equal(launches.length, 2);
	assert.equal(launches[1]!.input_id, first.input_id);
});

test("repeated and concurrent scheduler advances and takeover produce exactly one restart per failed run", async t => {
	const f = restartFixture(t);
	const fac = f.publish("once-restart", { ...f.draft, restart: true });
	const auth1 = createManagerAuthority({ pi_session_id: "mgr-1", pi_session_file: join(f.root, "mgr-1.jsonl"), pid: 999999999 });
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth1 });
	const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth1 });
	const run1 = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth1 });
	await f.runWorkers(run1.task_id, { builder: { status: "failure" } });

	// Settle under manager 1 -> pending restart created
	const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth1 });
	assert.equal(settled.restart_pending?.restart_seq, 1);

	// Duplicate settlement cannot create a second restart
	const settledAgain = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth1 });
	assert.equal(settledAgain.settled, false);
	assert.equal(f.readRestartRows(fac.factory_id).length, 1);

	// Takeover between settlement and launch (old manager revoked)
	const oldIncarnation = (new DatabaseSync(f.dbPath, { readOnly: true }).prepare("SELECT incarnation_id FROM factory_managers WHERE factory_id = ?").get(fac.factory_id) as { incarnation_id: string }).incarnation_id;
	revokeManagerAuthority(auth1);
	const auth2 = f.makeAuthority("mgr-2");
	f.open()({
		action: "takeover",
		factory_id: fac.factory_id,
		authority: auth2,
		confirmed_manager_incarnation_id: oldIncarnation,
	});

	// Pending restart survives takeover
	const afterTakeover = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(afterTakeover.head_status.eligible, true);
	assert.equal(afterTakeover.head_status.input_id, first.input_id);

	// Concurrent direct launches + scheduler advances race on the same pending restart -> exactly one succeeds
	const results = await Promise.allSettled([
		f.open()({ action: "launch", factory_id: fac.factory_id, input_id: first.input_id, authority: auth2 }),
		f.open()({ action: "launch", factory_id: fac.factory_id, input_id: first.input_id, authority: auth2 }),
	]);
	const succeeded = results.filter(r => r.status === "fulfilled");
	assert.equal(succeeded.length, 1, "concurrent launches must claim the pending restart exactly once");
	const restartRows = f.readRestartRows(fac.factory_id);
	assert.equal(restartRows.length, 1);
	assert.equal(restartRows[0]!.state, "launched");

	// Repeated advances while running do nothing extra
	const scheduler = createFactoryQueueScheduler({ factory: f.open(), factoryId: fac.factory_id, authority: auth2 });
	await Promise.all([scheduler.advance(), scheduler.advance()]);
	assert.equal(f.open()({ action: "inspect", factory_id: fac.factory_id }).attempts.length, 2);
});

test("storage upgrades v14 -> v15 on explicit write only; read-only commands do not migrate; missing table & v16 fail closed", async t => {
	const f = restartFixture(t);
	const fac = f.publish("migrate-fac", { ...f.draft, restart: true });
	const auth = f.makeAuthority();
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
	f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });

	// Downgrade the fresh v15 store to simulate an existing v14 store
	const db = new DatabaseSync(f.dbPath);
	db.exec("DROP TABLE factory_restarts; PRAGMA user_version = 14;");
	db.close();

	const beforeBytes = readFileSync(f.dbPath);
	// Read-only commands succeed without migrating
	assert.equal(f.open()({ action: "list" }).length, 1);
	const view = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(view.factory.factory_id, fac.factory_id);
	assert.equal(f.open()({ action: "receipt", factory_id: fac.factory_id, reference: "in-1" }).reference, "in-1");
	assert.equal(queueSnapshot(view, fac.factory_id, "all").entries.length, 1);
	assert.deepEqual(readFileSync(f.dbPath), beforeBytes, "read-only commands must not migrate v14 store");

	// Explicit write migrates v14 -> v15 inside the transaction
	const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const check = new DatabaseSync(f.dbPath, { readOnly: true });
	assert.equal(Number(check.prepare("PRAGMA user_version").get()?.user_version), FACTORY_STORAGE_VERSION);
	assert.ok(check.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'factory_restarts'").get());
	check.close();

	// Settling failed run creates pending restart on migrated v15 store
	await f.runWorkers(run.task_id, { builder: { status: "failure" } });
	const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	assert.equal(settled.restart_pending?.restart_seq, 1);

	// Missing factory_restarts on v15 fails closed
	const corrupt = new DatabaseSync(f.dbPath);
	corrupt.exec("DROP TABLE factory_restarts;");
	corrupt.close();
	assert.throws(() => f.open()({ action: "inspect", factory_id: fac.factory_id }), new RegExp(MISSING_RESTART_TABLE_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

	// Unsupported future version 16 fails closed
	const future = new DatabaseSync(f.dbPath);
	future.exec("PRAGMA user_version = 16;");
	future.close();
	assert.throws(() => f.open()({ action: "inspect", factory_id: fac.factory_id }), /unsupported.*16/i);
});

test("superseded proven_not_released attempt followed by settled run and automatic restart stays valid with zero uncertainty", async t => {
	const f = restartFixture(t);
	const fac = f.publish("superseded-restart", { ...f.draft, restart: true });
	const auth = createManagerAuthority({ pi_session_id: "mgr-first", pi_session_file: join(f.root, "mgr-1.jsonl"), pid: 999999998 });
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });

	// Launch #1 fails before release (real release_before_commit failure + takeover proof)
	const failingOps = f.open({
		atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("fake pre-release failure"); },
	});
	await assert.rejects(() => failingOps({ action: "launch", factory_id: fac.factory_id, authority: auth }), /fake pre-release failure/);
	const deadInc = (new DatabaseSync(f.dbPath, { readOnly: true }).prepare("SELECT incarnation_id FROM factory_managers WHERE factory_id = ?").get(fac.factory_id) as { incarnation_id: string }).incarnation_id;
	revokeManagerAuthority(auth);
	const auth2 = f.makeAuthority("mgr-second");
	f.open()({ action: "takeover", factory_id: fac.factory_id, authority: auth2, confirmed_manager_incarnation_id: deadInc });
	const viewAfterFail = f.open()({ action: "inspect", factory_id: fac.factory_id });
	const failedAttempt = viewAfterFail.attempts[0]!;
	assert.equal(failedAttempt.state, "proven_not_released");

	// Manual retry succeeds -> releases att-2
	const run2 = await f.open()({
		action: "retry_launch",
		factory_id: fac.factory_id,
		input_id: first.input_id,
		previous_attempt_id: failedAttempt.attempt_id,
		confirmed: true,
		authority: auth2,
	});
	// att-2 fails after release -> settles -> auto restart launches att-3
	await f.runWorkers(run2.task_id, { builder: { status: "failure" } });
	const scheduler = createFactoryQueueScheduler({ factory: f.open(), factoryId: fac.factory_id, authority: auth2 });
	await scheduler.advance();
	const viewRestarting = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(viewRestarting.attempts.length, 3);
	assert.equal(viewRestarting.uncertainty.length, 0, viewRestarting.uncertainty.join("; "));
	const att3 = viewRestarting.attempts[2]!;
	assert.equal(att3.state, "released");

	// Finish att-3 as success and settle -> all 3 attempts consistent, zero uncertainty
	await f.runWorkers(att3.task_id, { builder: { status: "success" } });
	await scheduler.advance();
	const viewFinal = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(viewFinal.uncertainty.length, 0, viewFinal.uncertainty.join("; "));
	assert.equal(viewFinal.queue[0]!.disposition, "settled");
	assert.equal(viewFinal.queue[0]!.has_pending_restart, undefined);
});

test("pending restart is atomic with settlement, unique per failed attempt, and fails closed when exhaustion check throws", async t => {
	const f = restartFixture(t, { personas: ["builder", "reviewer"] });
	const fac = f.publish("atomic-fac", { ...f.draft, restart: true });
	const auth = f.makeAuthority();
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth });
	f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-2", brief: "Queued next", authority: auth });
	const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
	await f.runWorkers(run.task_id, { builder: { status: "failure" } });

	let sawBeforeCommit = false;
	let sawAfterCommit = false;
	const atomicOps = f.open({
		atLaunchCommit: phase => {
			if (phase === "settle_before_commit") {
				// Separate read-only connection must see neither settlement nor pending restart before COMMIT.
				const ro = new DatabaseSync(f.dbPath, { readOnly: true });
				try {
					const disp = (ro.prepare("SELECT disposition FROM factory_inputs WHERE input_id = ?").get(first.input_id) as { disposition: string }).disposition;
					const cnt = Number((ro.prepare("SELECT COUNT(*) AS n FROM factory_restarts").get() as { n: number }).n);
					assert.equal(disp, "running", "input is still running before settlement commit");
					assert.equal(cnt, 0, "pending restart is not visible before settlement commit");
					sawBeforeCommit = true;
				} finally {
					ro.close();
				}
			} else if (phase === "settle_after_commit") {
				const ro = new DatabaseSync(f.dbPath, { readOnly: true });
				try {
					const disp = (ro.prepare("SELECT disposition FROM factory_inputs WHERE input_id = ?").get(first.input_id) as { disposition: string }).disposition;
					const cnt = Number((ro.prepare("SELECT COUNT(*) AS n FROM factory_restarts").get() as { n: number }).n);
					assert.equal(disp, "settled", "input is settled immediately after commit");
					assert.equal(cnt, 1, "pending restart is visible immediately after commit");
					sawAfterCommit = true;
				} finally {
					ro.close();
				}
			}
		},
	});
	const settled = await atomicOps({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	assert.equal(settled.settled, true);
	assert.equal(sawBeforeCommit, true);
	assert.equal(sawAfterCommit, true);

	// Database constraint refuses a second restart row for the same from_attempt_id.
	const existing = f.readRestartRows(fac.factory_id)[0]!;
	const dup = buildRestartRow({
		...existing,
		restart_id: "rst-dup",
		restart_seq: 2,
		max_restarts: 2,
	});
	const db = new DatabaseSync(f.dbPath);
	try {
		assert.throws(
			() => db.prepare(
				`INSERT INTO factory_restarts (
					restart_id, factory_id, input_id, from_attempt_id, restart_seq, max_restarts,
					trigger, reason, state, launched_attempt_id, created_at, updated_at, record_digest
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).run(
				dup.restart_id, dup.factory_id, dup.input_id, dup.from_attempt_id, dup.restart_seq, dup.max_restarts,
				dup.trigger, dup.reason, dup.state, dup.launched_attempt_id, dup.created_at, dup.updated_at, dup.record_digest,
			),
			/UNIQUE constraint failed/i,
		);
	} finally {
		db.close();
	}

	// Failing exhaustion check on a decision-bearing run fails closed (does not restart).
	const f2 = restartFixture(t, { personas: ["builder", "reviewer"] });
	const auth2 = f2.makeAuthority();
	const facDec = f2.publish("exhaust-throw", {
		topology: "graph",
		restart: true,
		task: "Decision fail-closed",
		project_cwd: f2.cwd,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "failed" },
			},
		],
	});
	f2.open()({ action: "resume", factory_id: facDec.factory_id, authority: auth2 });
	f2.open()({ action: "submit", factory_id: facDec.factory_id, reference: "d-1", brief: "Work", authority: auth2 });
	const decRun = await f2.open()({ action: "launch", factory_id: facDec.factory_id, authority: auth2 });
	const dir = join(f2.cwd, ".pi", "agent-sessions", decRun.task_id);
	const manifest = readJson<BootstrapManifest>(join(dir, "manifest.json"));
	const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const bWorker = workerFromConfig(t, join(dir, `${bEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
	const rWorker = workerFromConfig(t, join(dir, `${rEntry.instance_id}.config.json`), { model: { provider: MODEL.provider, id: MODEL.id } });
	await bWorker.start();
	await rWorker.start();
	await bWorker.beforeStart();
	await bWorker.complete({ status: "success", summary: "Draft 1", detail: "d1" });
	await rWorker.beforeStart(notification(bWorker, rWorker));
	await rWorker.deliverFollowUps();
	await rWorker.complete({ status: "failure", summary: "Review crashed", detail: "boom" });
	const throwExhaustService = new Proxy(f2.service, {
		get(target, prop, receiver) {
			if (prop === "directionExhaustions") return () => { throw new Error("exhaustion evidence unreadable"); };
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const failClosedOps = factoryOperations(f2.dbPath, throwExhaustService, { coordinationPath: f2.coordinationPath });
	const decSettled = await failClosedOps({ action: "settle_run", factory_id: facDec.factory_id, authority: auth2 });
	assert.equal(decSettled.settled, true, decSettled.reason);
	assert.equal(decSettled.restart_pending, undefined, "unreadable exhaustion check must fail closed and not restart");
	assert.equal(f2.readRestartRows(facDec.factory_id).length, 0);
});

for (const retriedOutcome of ["success", "failure"] as const) {
	test(`restart whose launch fails before release can be manually retried and settles cleanly (retried=${retriedOutcome})`, async t => {
		const f = restartFixture(t);
		const fac = f.publish(`retry-after-restart-${retriedOutcome}`, {
			...f.draft,
			restart: { max_restarts: 2 },
		});
		const auth1 = createManagerAuthority({ pi_session_id: "mgr-1", pi_session_file: join(f.root, "mgr-1.jsonl"), pid: 999999997 });
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth1 });
		const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Work", authority: auth1 });
		const second = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-2", brief: "Next queued", authority: auth1 });

		// A: run fails and settles with pending restart (1/2)
		const runA = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth1 });
		await f.runWorkers(runA.task_id, { builder: { status: "failure", summary: "Run A failed" } });
		const settleA = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth1 });
		assert.equal(settleA.settled, true, settleA.reason);
		assert.equal(settleA.restart_pending?.restart_seq, 1);

		// B: restart launch fails before release -> takeover proves non-release
		const failingRestartOps = f.open({
			atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("restart pre-release failure"); },
		});
		await assert.rejects(
			() => failingRestartOps({ action: "launch", factory_id: fac.factory_id, input_id: first.input_id, authority: auth1 }),
			/restart pre-release failure/,
		);
		const deadInc = (new DatabaseSync(f.dbPath, { readOnly: true }).prepare("SELECT incarnation_id FROM factory_managers WHERE factory_id = ?").get(fac.factory_id) as { incarnation_id: string }).incarnation_id;
		revokeManagerAuthority(auth1);
		const auth2 = f.makeAuthority("mgr-2");
		f.open()({ action: "takeover", factory_id: fac.factory_id, authority: auth2, confirmed_manager_incarnation_id: deadInc });
		const afterTakeover = f.open()({ action: "inspect", factory_id: fac.factory_id });
		const attemptB = afterTakeover.attempts.find(a => a.attempt_id !== runA.attempt_id)!;
		assert.equal(attemptB.state, "proven_not_released");
		assert.deepEqual(afterTakeover.uncertainty, []);

		// C: manual retry succeeds despite earlier settled attempt A
		const runC = await f.open()({
			action: "retry_launch",
			factory_id: fac.factory_id,
			input_id: first.input_id,
			previous_attempt_id: attemptB.attempt_id,
			confirmed: true,
			authority: auth2,
		});
		assert.notEqual(runC.attempt_id, runA.attempt_id);
		assert.notEqual(runC.attempt_id, attemptB.attempt_id);

		await f.runWorkers(runC.task_id, { builder: { status: retriedOutcome, summary: `Run C ${retriedOutcome}` } });
		const launches: Array<{ input_id: string; task_id: string }> = [];
		const scheduler = createFactoryQueueScheduler({
			factory: f.open(),
			factoryId: fac.factory_id,
			authority: auth2,
			onLaunch: r => { launches.push({ input_id: r.input_id, task_id: r.task_id }); },
		});
		await scheduler.advance();

		const coordDb = new DatabaseSync(f.coordinationPath, { readOnly: true });
		try {
			const remaining = coordDb.prepare("SELECT attempt_id FROM managed_runs").all() as Array<{ attempt_id: string }>;
			assert.equal(remaining.some(r => r.attempt_id === attemptB.attempt_id), false, "superseded proven_not_released attempt B managed_run must be retired");
		} finally {
			coordDb.close();
		}

		const afterC = f.open()({ action: "inspect", factory_id: fac.factory_id });
		assert.deepEqual(afterC.uncertainty, [], afterC.uncertainty.join("; "));

		if (retriedOutcome === "success") {
			assert.equal(launches.length, 1);
			assert.equal(launches[0]!.input_id, second.input_id, "next queued input launches immediately after retried run succeeds");
		} else {
			// Limit is 2, manual retry did not consume restart allowance -> restart 2/2 (D) launches ahead of second!
			assert.equal(launches.length, 1);
			assert.equal(launches[0]!.input_id, first.input_id, "further restart 2/2 launches ahead of queued input #2");
			const rows = f.readRestartRows(fac.factory_id);
			assert.deepEqual(rows.map(r => [r.restart_seq, r.max_restarts, r.state]), [
				[1, 2, "launched"],
				[2, 2, "launched"],
			]);
			await f.runWorkers(launches[0]!.task_id, { builder: { status: "success", summary: "Run D succeeded" } });
			await scheduler.advance();
			assert.equal(launches.length, 2);
			assert.equal(launches[1]!.input_id, second.input_id, "next queued input launches after restart D succeeds");
			assert.deepEqual(f.open()({ action: "inspect", factory_id: fac.factory_id }).uncertainty, []);
		}
	});
}

test("damaged current-version record does not stop a failed or blocked run from settling", async t => {
	for (const v1Restart of [false, true] as const) {
		const f = restartFixture(t);
		const fac = f.publish(`damaged-current-${v1Restart}`, { ...f.draft, ...(v1Restart ? { restart: true } : {}) });
		const auth = f.makeAuthority();
		f.open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		const first = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Bound to v1", authority: auth });
		const run = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		assert.equal(run.bound_version, "v1");

		// Publish v2 and then corrupt v2's definition row
		f.open()({ action: "update", factory_id: fac.factory_id, draft: { ...f.draft, task: "v2 task", restart: true }, sessionModel: MODEL, authority: auth });
		const db = new DatabaseSync(f.dbPath);
		try {
			db.prepare("UPDATE factory_versions SET definition = ? WHERE factory_id = ? AND version = 'v2'").run("{corrupt", fac.factory_id);
		} finally {
			db.close();
		}

		await f.runWorkers(run.task_id, { builder: { status: "failure", summary: "Failed on v1" } });
		const settled = await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
		assert.equal(settled.settled, true, `settlement must succeed even when current v2 is damaged (${settled.reason})`);
		assert.equal(settled.settlement?.capacity_release, "released");
		assert.equal(first.bound_version, "v1");
		if (v1Restart) {
			assert.equal(settled.restart_pending?.restart_seq, 1, "intact bound v1 with restart on still records pending restart");
		} else {
			assert.equal(settled.restart_pending, undefined, "intact bound v1 with restart off records no restart");
		}
	}
});

test("scoped hold check: restart link on input #1 does not relax hold checking on unrelated input #2", async t => {
	const f = restartFixture(t);
	const fac = f.publish("scoped-hold", { ...f.draft, restart: true });
	const authA = createManagerAuthority({ pi_session_id: "mgr-a", pi_session_file: join(f.root, "mgr-a.jsonl"), pid: 999999995 });
	f.open()({ action: "resume", factory_id: fac.factory_id, authority: authA });
	f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-1", brief: "Restarted input", authority: authA });
	const in2 = f.open()({ action: "submit", factory_id: fac.factory_id, reference: "in-2", brief: "Unrelated input", authority: authA });
	const sched = createFactoryQueueScheduler({ factory: f.open(), factoryId: fac.factory_id, authority: authA });
	const r1 = await f.open()({ action: "launch", factory_id: fac.factory_id, authority: authA });
	await f.runWorkers(r1.task_id, { builder: { status: "failure" } });
	await sched.advance(); // settles r1, launches restart r1b
	const r1b = f.open()({ action: "inspect", factory_id: fac.factory_id }).attempts.at(-1)!;
	await f.runWorkers(r1b.task_id, { builder: { status: "success" } });
	await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: authA });

	// Input #2 fails before release -> takeover -> manual retry -> succeeds & settles (leaving a non-restart proven_not_released sibling)
	const failOps = f.open({
		atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("in2 pre-release fail"); },
	});
	await assert.rejects(() => failOps({ action: "launch", factory_id: fac.factory_id, authority: authA }), /in2 pre-release fail/);
	const deadInc = (new DatabaseSync(f.dbPath, { readOnly: true }).prepare("SELECT incarnation_id FROM factory_managers WHERE factory_id = ?").get(fac.factory_id) as { incarnation_id: string }).incarnation_id;
	revokeManagerAuthority(authA);
	const authB = f.makeAuthority("mgr-b");
	f.open()({ action: "takeover", factory_id: fac.factory_id, authority: authB, confirmed_manager_incarnation_id: deadInc });
	const pnr2 = f.open()({ action: "inspect", factory_id: fac.factory_id }).attempts.find(a => a.input_id === in2.input_id)!;
	assert.equal(pnr2.state, "proven_not_released");
	const r2 = await f.open()({
		action: "retry_launch",
		factory_id: fac.factory_id,
		input_id: in2.input_id,
		previous_attempt_id: pnr2.attempt_id,
		confirmed: true,
		authority: authB,
	});
	await f.runWorkers(r2.task_id, { builder: { status: "success" } });
	await f.open()({ action: "settle_run", factory_id: fac.factory_id, authority: authB });

	// Inject a stale factory_holds row referencing input #2's settled attempt r2 while input #1 has a launched restart link.
	// Inspect must still treat pnr2 as non-superseded (not relaxed by input #1's restart link) and report uncertainty.
	const nowIso = new Date().toISOString();
	const db = new DatabaseSync(f.dbPath);
	try {
		const { buildFactoryHoldRow } = await import("./factory-records.ts");
		const h = buildFactoryHoldRow({
			factory_id: fac.factory_id,
			attempt_id: r2.attempt_id,
			input_id: in2.input_id,
			request_id: r2.request_id,
			task_id: r2.task_id,
			state: "released",
			held_at: nowIso,
			updated_at: nowIso,
		});
		db.prepare(
			"INSERT INTO factory_holds (factory_id, attempt_id, input_id, request_id, task_id, state, held_at, updated_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(h.factory_id, h.attempt_id, h.input_id, h.request_id, h.task_id, h.state, h.held_at, h.updated_at, h.record_digest);
	} finally {
		db.close();
	}
	const after = f.open()({ action: "inspect", factory_id: fac.factory_id });
	assert.ok(
		after.uncertainty.some(msg => msg.includes(pnr2.attempt_id) && msg.includes("disposition is \"settled\"")),
		`expected pnr2 input-level hold check to stay strict (got: ${after.uncertainty.join("; ")})`,
	);
});

for (const chain of ["P-A-B-C", "A-B-C-D-E", "max-limit-3-mixed"] as const) {
	test(`mixed non-release and settled-restart chain recovers via retry and settles cleanly (${chain})`, async t => {
		const maxRestarts = chain === "P-A-B-C" ? 1 : chain === "A-B-C-D-E" ? 2 : 3;
		const f = restartFixture(t);
		const fac = f.publish(`mixed-${chain}`, { ...f.draft, restart: { max_restarts: maxRestarts } });
		let auth = createManagerAuthority({ pi_session_id: "m0", pi_session_file: join(f.root, "m0.jsonl"), pid: 999999990 });
		let mgrSeq = 0;
		const id = fac.factory_id;
		f.open()({ action: "resume", factory_id: id, authority: auth });
		const first = f.open()({ action: "submit", factory_id: id, reference: "in-1", brief: "Mixed chain work", authority: auth });
		const second = f.open()({ action: "submit", factory_id: id, reference: "in-2", brief: "Next queued", authority: auth });

		const failLaunch = async (useInputId = false) => {
			const bad = f.open({ atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("pre-release fail"); } });
			await assert.rejects(
				() => bad({ action: "launch", factory_id: id, ...(useInputId ? { input_id: first.input_id } : {}), authority: auth }),
				/pre-release fail/,
			);
			const db = new DatabaseSync(f.dbPath, { readOnly: true });
			const inc = (db.prepare("SELECT incarnation_id FROM factory_managers WHERE factory_id = ?").get(id) as { incarnation_id: string }).incarnation_id;
			db.close();
			revokeManagerAuthority(auth);
			auth = createManagerAuthority({ pi_session_id: `m${++mgrSeq}`, pi_session_file: join(f.root, `m${mgrSeq}.jsonl`), pid: 999999990 + mgrSeq });
			f.open()({ action: "takeover", factory_id: id, authority: auth, confirmed_manager_incarnation_id: inc });
			const view = f.open()({ action: "inspect", factory_id: id });
			assert.deepEqual(view.uncertainty, [], `unexpected uncertainty after takeover: ${view.uncertainty.join("; ")}`);
			return view.attempts.at(-1)!.attempt_id;
		};
		const retry = async (previousAttemptId: string) => {
			return f.open()({
				action: "retry_launch",
				factory_id: id,
				input_id: first.input_id,
				previous_attempt_id: previousAttemptId,
				confirmed: true,
				authority: auth,
			});
		};
		const finishRun = async (taskId: string, status: "failure" | "success") => {
			await f.runWorkers(taskId, { builder: { status, summary: `worker ${status}` } });
			const settled = await f.open()({ action: "settle_run", factory_id: id, authority: auth });
			assert.equal(settled.settled, true, settled.reason);
			const view = f.open()({ action: "inspect", factory_id: id });
			assert.deepEqual(view.uncertainty, [], `unexpected uncertainty after settle(${status}): ${view.uncertainty.join("; ")}`);
			return settled;
		};

		if (chain === "P-A-B-C") {
			// P -> retry A failed (rst 1/1) -> restart B not released -> retry C succeeds -> input #2 launches
			const p = await failLaunch();
			const a = await retry(p);
			const sA = await finishRun(a.task_id, "failure");
			assert.equal(sA.restart_pending?.restart_seq, 1);
			await failLaunch(true).then(async b => {
				const c = await retry(b);
				const sC = await finishRun(c.task_id, "success");
				assert.equal(sC.restart_pending, undefined);
			});
		} else if (chain === "A-B-C-D-E") {
			// A failed (rst 1/2) -> restart B not released -> retry C failed (rst 2/2) -> restart D not released -> retry E succeeds -> input #2 launches
			const a = await f.open()({ action: "launch", factory_id: id, authority: auth });
			assert.equal((await finishRun(a.task_id, "failure")).restart_pending?.restart_seq, 1);
			const b = await failLaunch(true);
			const c = await retry(b);
			assert.equal((await finishRun(c.task_id, "failure")).restart_pending?.restart_seq, 2);
			const d = await failLaunch(true);
			const e = await retry(d);
			assert.equal((await finishRun(e.task_id, "success")).restart_pending, undefined);
		} else {
			// Max limit 3 mixed chain:
			// P1 -> P2 -> retry S1 (rst 1/3) -> P3 -> retry S2 (rst 2/3) -> P4 -> P5 -> retry S3 (rst 3/3) -> P6 -> retry S4 (success)
			const p1 = await failLaunch();
			const badRetry = f.open({ atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("retry pre-release fail"); } });
			await assert.rejects(
				() => badRetry({ action: "retry_launch", factory_id: id, input_id: first.input_id, previous_attempt_id: p1, confirmed: true, authority: auth }),
				/retry pre-release fail/,
			);
			const db = new DatabaseSync(f.dbPath, { readOnly: true });
			const inc = (db.prepare("SELECT incarnation_id FROM factory_managers WHERE factory_id = ?").get(id) as { incarnation_id: string }).incarnation_id;
			db.close();
			revokeManagerAuthority(auth);
			auth = createManagerAuthority({ pi_session_id: `m${++mgrSeq}`, pi_session_file: join(f.root, `m${mgrSeq}.jsonl`), pid: 999999990 + mgrSeq });
			f.open()({ action: "takeover", factory_id: id, authority: auth, confirmed_manager_incarnation_id: inc });
			const p2Real = f.open()({ action: "inspect", factory_id: id }).attempts.at(-1)!.attempt_id;
			assert.notEqual(p2Real, p1);

			const s1 = await retry(p2Real);
			assert.equal((await finishRun(s1.task_id, "failure")).restart_pending?.restart_seq, 1);

			const p3 = await failLaunch(true);
			const s2 = await retry(p3);
			assert.equal((await finishRun(s2.task_id, "failure")).restart_pending?.restart_seq, 2);

			const p4 = await failLaunch(true);
			const badRetry2 = f.open({ atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("retry pre-release fail 2"); } });
			await assert.rejects(
				() => badRetry2({ action: "retry_launch", factory_id: id, input_id: first.input_id, previous_attempt_id: p4, confirmed: true, authority: auth }),
				/retry pre-release fail 2/,
			);
			const db2 = new DatabaseSync(f.dbPath, { readOnly: true });
			const inc2 = (db2.prepare("SELECT incarnation_id FROM factory_managers WHERE factory_id = ?").get(id) as { incarnation_id: string }).incarnation_id;
			db2.close();
			revokeManagerAuthority(auth);
			auth = createManagerAuthority({ pi_session_id: `m${++mgrSeq}`, pi_session_file: join(f.root, `m${mgrSeq}.jsonl`), pid: 999999990 + mgrSeq });
			f.open()({ action: "takeover", factory_id: id, authority: auth, confirmed_manager_incarnation_id: inc2 });
			const p5 = f.open()({ action: "inspect", factory_id: id }).attempts.at(-1)!.attempt_id;

			const s3 = await retry(p5);
			assert.equal((await finishRun(s3.task_id, "failure")).restart_pending?.restart_seq, 3);

			const p6 = await failLaunch(true);
			const s4 = await retry(p6);
			assert.equal((await finishRun(s4.task_id, "success")).restart_pending, undefined);
		}

		// No orphaned managed_runs remain and the next queued input launches cleanly.
		const coordDb = new DatabaseSync(f.coordinationPath, { readOnly: true });
		try {
			assert.equal((coordDb.prepare("SELECT COUNT(*) AS n FROM managed_runs").get() as { n: number }).n, 0, "all managed_runs must be retired after final settlement");
		} finally {
			coordDb.close();
		}
		const launched: string[] = [];
		const sched = createFactoryQueueScheduler({
			factory: f.open(),
			factoryId: id,
			authority: auth,
			onLaunch: r => { launched.push(r.input_id); },
		});
		await sched.advance();
		assert.deepEqual(launched, [second.input_id], "next queued input must launch after mixed chain settles");
		assert.deepEqual(f.open()({ action: "inspect", factory_id: id }).uncertainty, []);
	});
}
