import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { createViewerReader, startViewer } from "../factory/viewer/server.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { atomicJson, completionRecord, readJson, resultPath, type WorkerConfig } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

/* Ticket 08 (viewer-operator-ux), seam 1: the additive `summary` on GET /api/factories, from seeded fixtures through the HTTP API. */

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };
const FINISHED = new Set(["settled", "cleared", "discarded"]);

async function getJson(base: string, path: string, sentinels: readonly string[] = []) {
	const res = await fetch(`${base}${path}`);
	const text = await res.text();
	assert.equal(res.status, 200, `${path} -> ${res.status}: ${text}`);
	for (const sentinel of sentinels) assert.equal(text.includes(sentinel), false, `${path} leaked ${JSON.stringify(sentinel)}`);
	return JSON.parse(text) as any;
}

/* The page's own pure code, loaded the way the browser loads it: the Overview's Attention count comes from here. */
async function pageSafe(base: string): Promise<any> {
	const source = await (await fetch(`${base}/safe.js`)).text();
	const context = createContext({ URLSearchParams });
	runInContext(source, context);
	return (context as any).FactoryViewerSafe;
}

/** What the Overview and Work tab of one factory say, read through their own endpoints and counted independently of the summary. */
async function overviewReads(base: string, safe: any, factoryId: string) {
	const live = await getJson(base, `/api/factories/${factoryId}/live`);
	const queue = await getJson(base, `/api/factories/${factoryId}/queue?filter=all`);
	return {
		live,
		queue,
		state: live.state as string,
		depth: queue.entries.filter((e: any) => !FINISHED.has(e.disposition) && e.disposition !== "running").length as number,
		attention: safe.summarizeAttentionItems(live, queue).total as number,
	};
}

async function assertAgreement(base: string, safe: any, label: string, expectedStates: Record<string, string>) {
	const list = await getJson(base, "/api/factories");
	for (const [factoryId, state] of Object.entries(expectedStates)) {
		const entry = list.factories.find((f: any) => f.factory_id === factoryId);
		assert.ok(entry, `${label}: ${factoryId} is listed`);
		assert.equal(entry.summary.evidence, "available", `${label}: ${factoryId} summary available`);
		const reads = await overviewReads(base, safe, factoryId);
		assert.equal(reads.state, state, `${label}: ${factoryId} Overview state`);
		assert.equal(entry.summary.state, reads.state, `${label}: ${factoryId} state agrees with the Overview`);
		assert.equal(entry.summary.queue_depth, reads.depth, `${label}: ${factoryId} queue depth agrees with the Work tab`);
		assert.equal(entry.summary.attention_count, reads.attention, `${label}: ${factoryId} attention count agrees with the Overview`);
		if (state === "blocked") assert.equal(entry.summary.reason, String(reads.live.reason).slice(0, 256), `${label}: ${factoryId} blocked reason`);
		else assert.equal("reason" in entry.summary, false, `${label}: only a blocked factory carries a reason`);
		if (state === "ended") {
			assert.equal(entry.summary.outcome, reads.live.outcome);
			assert.equal(entry.summary.settlement, reads.live.settlement);
		}
		if (state === "running") {
			assert.equal(entry.summary.progress.total, reads.live.graph.nodes.length);
			assert.equal(entry.summary.progress.finished, 0, "nothing has finished yet");
			assert.deepEqual(entry.summary.progress.active, [], "a step that has not started is not active");
		} else {
			assert.equal("progress" in entry.summary, false);
		}
	}
	return list;
}

test("factories list summary agrees with the Overview and Work tab for idle, waiting, running, blocked and ended factories", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const sentinels = ["PRIVATE_", f.root, f.cwd, f.home, statePath, coordinationPath];
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "PRIVATE_SUMMARY_PROMPT",
		agents: [{ node_id: "build", persona: "builder", sub_task: "PRIVATE_SUMMARY_SUB" }],
	};
	const main = ops({ action: "publish", name: "sum-main", draft, sessionModel });
	const peer = ops({ action: "publish", name: "sum-peer", draft, sessionModel });
	const loose = ops({ action: "publish", name: "sum-unmanaged", draft, sessionModel });
	const authMain = createManagerAuthority({ pi_session_id: "sess-sum-main" });
	const authPeer = createManagerAuthority({ pi_session_id: "sess-sum-peer" });
	ops({ action: "resume", factory_id: main.factory_id, authority: authMain });
	const view = (run: (base: string, safe: any) => Promise<void>) => verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: viewerEnv, home: f.home } },
		async viewer => run(viewer.url, await pageSafe(viewer.url)),
	);

	// Idle: a managed factory with nothing queued, and an unmanaged one.
	await view(async (base, safe) => {
		const list = await assertAgreement(base, safe, "idle", { [main.factory_id]: "idle", [loose.factory_id]: "idle" });
		for (const entry of list.factories) {
			assert.equal(entry.summary.queue_depth, 0);
			assert.deepEqual(Object.keys(entry.summary).sort(), ["attention_count", "evidence", "queue_depth", "state"]);
		}
	});

	// Waiting: an input is eligible and ready to launch.
	ops({ action: "submit", factory_id: main.factory_id, authority: authMain, reference: "sum-ref-1", brief: "PRIVATE_SUMMARY_BRIEF_1" });
	await view(async (base, safe) => {
		const list = await assertAgreement(base, safe, "waiting", { [main.factory_id]: "waiting" });
		assert.equal(list.factories.find((e: any) => e.factory_id === main.factory_id).summary.queue_depth, 1);
	});

	// Running with one more input waiting behind it; a peer sharing the checkout is blocked with its own queued input.
	const run = await ops({ action: "launch", factory_id: main.factory_id, authority: authMain });
	ops({ action: "submit", factory_id: main.factory_id, authority: authMain, reference: "sum-ref-2", brief: "PRIVATE_SUMMARY_BRIEF_2" });
	ops({ action: "resume", factory_id: peer.factory_id, authority: authPeer });
	ops({ action: "submit", factory_id: peer.factory_id, authority: authPeer, reference: "sum-peer-1", brief: "PRIVATE_SUMMARY_PEER" });
	await view(async (base, safe) => {
		const list = await assertAgreement(base, safe, "running and blocked", {
			[main.factory_id]: "running",
			[peer.factory_id]: "blocked",
			[loose.factory_id]: "blocked",
		});
		const running = list.factories.find((e: any) => e.factory_id === main.factory_id).summary;
		assert.equal(running.queue_depth, 1, "the running input is not counted as waiting");
		const blocked = list.factories.find((e: any) => e.factory_id === peer.factory_id).summary;
		assert.ok(blocked.attention_count >= 1, "a blocked head is an Attention item");
		assert.match(blocked.reason, /checkout slot/i);
		assert.equal(JSON.stringify(list).includes(run.task_id), false, "no run identifier beyond node ids");
	});

	// Ended: the node failed; the run is not yet settled and still holds capacity.
	const entry = run.manifest.pane_manifest[0]!;
	const config = readJson<WorkerConfig>(join(run.manifest.session_dir, `${entry.instance_id}.config.json`));
	atomicJson(
		resultPath(run.manifest.session_dir, entry.instance_id),
		completionRecord(config, { agent_name: entry.persona_name, node_id: "build", status: "failure", summary: "Build failed", detail: "PRIVATE_FAIL_DETAIL" }, "not_required", "2026-01-01T00:00:01.000Z"),
	);
	revokeManagerAuthority(authMain);
	revokeManagerAuthority(authPeer);
	await view(async (base, safe) => {
		const list = await assertAgreement(base, safe, "ended", { [main.factory_id]: "ended" });
		const ended = list.factories.find((e: any) => e.factory_id === main.factory_id).summary;
		assert.equal(ended.outcome, "failed");
		assert.equal(ended.settlement, "unsettled");
		// Every existing field is unchanged and the whole body stays inside the privacy projection.
		const text = JSON.stringify(list);
		for (const sentinel of sentinels) assert.equal(text.includes(sentinel), false, `list leaked ${sentinel}`);
		assert.deepEqual(
			Object.keys(list.factories[0]).sort(),
			["current_version", "factory_id", "management", "name", "summary"],
		);
		assert.deepEqual(Object.keys(list).sort(), ["damaged", "deleted", "factories"]);
		for (const entryOfList of list.factories) await getJson(base, `/api/factories/${entryOfList.factory_id}/live`, sentinels);
	});
});

test("factories list summary: Uncertain evidence agrees with the Overview, deleted and damaged entries carry no summary, and the body stays private", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "PRIVATE_UNCERTAIN_PROMPT",
		agents: [{ node_id: "build", persona: "builder", sub_task: "PRIVATE_UNCERTAIN_SUB" }],
	};
	const secretSessionFile = join(f.root, "PRIVATE_SESSION_FILE.jsonl");
	const uncertain = ops({ action: "publish", name: "sum-uncertain", draft, sessionModel });
	const retired = ops({ action: "publish", name: "sum-retired", draft, sessionModel });
	const damaged = ops({ action: "publish", name: "sum-damaged", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-sum-unc", pi_session_file: secretSessionFile });
	ops({ action: "resume", factory_id: uncertain.factory_id, authority: auth });
	ops({ action: "submit", factory_id: uncertain.factory_id, authority: auth, reference: "unc-ref", brief: "PRIVATE_UNCERTAIN_BRIEF" });
	await ops({ action: "launch", factory_id: uncertain.factory_id, authority: auth });
	for (const factory of [retired, damaged]) {
		ops({ action: "resume", factory_id: factory.factory_id, authority: auth });
	}
	// Retire two factories; then damage one deletion record.
	await ops({ action: "delete", factory_id: retired.factory_id, authority: auth, confirm: async () => true });
	await ops({ action: "delete", factory_id: damaged.factory_id, authority: auth, confirm: async () => true });
	revokeManagerAuthority(auth);
	{
		const raw = new DatabaseSync(statePath);
		try {
			raw.prepare("UPDATE factory_deletions SET record_digest = ? WHERE factory_id = ?").run("0".repeat(64), damaged.factory_id);
			raw.close();
		} catch (error) { raw.close(); throw error; }
		const coord = new DatabaseSync(coordinationPath);
		try { coord.prepare("DELETE FROM checkout_holds WHERE factory_id = ?").run(uncertain.factory_id); } finally { coord.close(); }
	}
	const sentinels = ["PRIVATE_", f.root, f.cwd, f.home, statePath, coordinationPath, secretSessionFile];
	await verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: viewerEnv, home: f.home } },
		async viewer => {
			const safe = await pageSafe(viewer.url);
			const list = await assertAgreement(viewer.url, safe, "uncertain", { [uncertain.factory_id]: "uncertain" });
			const summary = list.factories.find((e: any) => e.factory_id === uncertain.factory_id).summary;
			assert.ok(summary.attention_count >= 1, "Uncertain evidence is an Attention notice, as on the Overview");
			assert.equal(JSON.stringify(list).includes("PRIVATE_"), false);
			// Deleted entries keep their section, unchanged and with no summary; a damaged entry stays "evidence unavailable" with none.
			assert.equal(list.deleted.length, 1);
			assert.equal(list.deleted[0].factory_id, retired.factory_id);
			assert.equal("summary" in list.deleted[0], false);
			assert.equal(list.damaged.length, 1);
			assert.equal(list.damaged[0].factory_id, damaged.factory_id);
			assert.equal(list.damaged[0].evidence, "unavailable");
			assert.equal("summary" in list.damaged[0], false);
			const text = JSON.stringify(list);
			for (const sentinel of sentinels) assert.equal(text.includes(sentinel), false, `list leaked ${sentinel}`);
		},
	);
});

test("factories list summary fails soft per factory: an unreadable factory, a skipped factory and a spent budget never block or fail the list", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = { project_cwd: f.cwd, topology: "graph", task: "PRIVATE_SOFT", agents: [{ node_id: "build", persona: "builder", sub_task: "PRIVATE_SOFT_SUB" }] };
	const names = ["soft-a", "soft-b", "soft-c", "soft-d"];
	const ids = names.map(name => ops({ action: "publish", name, draft, sessionModel }).factory_id);
	const options = { statePath, coordinationPath, env: viewerEnv, home: f.home };
	const measure = async (deps: Parameters<typeof startViewer>[1], body: (list: any) => void) => {
		await verifyReadOnlyViewer(
			{ stateDirs: f.root, viewerOptions: options, start: o => startViewer(o, deps) },
			async viewer => {
				const started = Date.now();
				const list = await getJson(viewer.url, "/api/factories", ["PRIVATE_", f.root, f.cwd, f.home]);
				body(list);
				t.diagnostic(`list of ${list.factories.length} factories answered in ${Date.now() - started} ms`);
			},
		);
	};
	// One factory throws while being read: only that one is "evidence unavailable".
	await measure(
		{ createReader: o => { const reader = createViewerReader(o); return { ...reader, inspectLive: (id: string) => { if (id === ids[1]) throw new Error(`boom ${f.root}`); return reader.inspectLive(id); } }; } },
		list => {
			const byId = new Map(list.factories.map((e: any) => [e.factory_id, e]));
			assert.equal((byId.get(ids[1]) as any).summary.evidence, "unavailable");
			assert.equal((byId.get(ids[1]) as any).summary.absence, "evidence unavailable");
			assert.equal("state" in (byId.get(ids[1]) as any).summary, false, "no invented summary");
			for (const id of [ids[0], ids[2], ids[3]]) assert.equal((byId.get(id) as any).summary.evidence, "available");
			assert.equal(list.factories.length, 4);
		},
	);
	// Only the first factories are read when there are more than the cap.
	await measure({ summaryBounds: { maxFactories: 2 } }, list => {
		assert.deepEqual(list.factories.map((e: any) => e.summary.evidence), ["available", "available", "unavailable", "unavailable"]);
	});
	// A spent time budget stops further reads; the factories already summarised keep theirs.
	let clock = 0;
	await measure({ summaryBounds: { budgetMs: 10, now: () => (clock += 6) } }, list => {
		const kinds = list.factories.map((e: any) => e.summary.evidence);
		assert.equal(kinds[0], "available");
		assert.equal(kinds.includes("unavailable"), true);
		assert.equal(list.factories.length, 4);
	});
	rmSync(join(f.root, "never"), { recursive: true, force: true });
});
