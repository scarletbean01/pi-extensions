import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import { bootShellApp, collectAllElements, flushMicrotasks, jsonResp, type FakeElement } from "./factory-web-viewer-dom-harness.ts";

/* Ticket 03 (viewer-operator-ux): the Overview tab, driven through the served assets in the DOM harness. */

function emptyViewerDb(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "fwv-overview-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	return { root, statePath, coordinationPath };
}

const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" };
const CHECKED_AT = "2026-12-21T12:14:22Z";

type NodeSpec = { id: string; status: string; start?: string; end?: string; attempt?: number; loop?: number; human?: boolean; parent?: string };
const node = (n: NodeSpec) => ({
	id: n.id,
	kind: "agent",
	status: n.status,
	...(n.parent ? { parent_node_id: n.parent } : {}),
	current_attempt: {
		attempt_id: `${n.id}.${n.attempt ?? 1}`,
		attempt_number: n.attempt ?? 1,
		max_attempts: 3,
		status: n.status,
		...(n.start ? { started_at: n.start } : {}),
		...(n.end ? { completed_at: n.end } : {}),
		...(n.human ? { waiting_for_human_since: n.start } : {}),
		...(n.loop ? { loop: { attempt: n.loop, max_attempts: 3, parked: false, finalized: false } } : {}),
	},
});
const t0 = (m: number, s = 0) => `2026-12-21T12:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}Z`;
const runningLive = (nodes: NodeSpec[], extra: Record<string, unknown> = {}, bound = "v3") => ({
	factory_id: "fac_1",
	current_version: "v3",
	checked_at: CHECKED_AT,
	state: "running",
	reason: "The run has a verified factory release.",
	run: { run_id: "run-1", attempt_id: "att-1", bound_version: bound },
	outcome: "incomplete",
	settlement: "unsettled",
	capacity_release: "held",
	graph: { evidence: "available", bound_version: bound, topology: "graph", nodes: nodes.map(node), edges: [] },
	...extra,
});
const sevenSteps: NodeSpec[] = [
	{ id: "planner", status: "succeeded", start: t0(0), end: t0(2, 10) },
	{ id: "writer", status: "succeeded", start: t0(2, 10), end: t0(10, 12) },
	{ id: "reviewer", status: "running", start: t0(11, 35), attempt: 2, loop: 2 },
	{ id: "link-check", status: "pending" },
	{ id: "style-lint", status: "pending" },
	{ id: "publisher", status: "pending" },
	{ id: "notifier", status: "pending" },
];

async function withViewer(t: test.TestContext, body: (boot: Boot) => Promise<void>) {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);
			const boot: Boot = async (search, fixtures, options = {}) => {
				const requested: string[] = [];
				const app = bootShellApp(viewer.url, safeCode, appCode, search, async (url, init) => {
					requested.push(url);
					if (url === "/api/factories") return jsonResp(200, [factory]);
					const fixture = fixtures[url];
					if (typeof fixture === "function") return (fixture as (init?: { signal?: AbortSignal }) => any)(init);
					return jsonResp(200, fixture ?? {});
				}, options);
				await flushMicrotasks();
				return Object.assign(app, { requested });
			};
			await body(boot);
		},
	);
}
type Booted = ReturnType<typeof bootShellApp> & { requested: string[] };
type Boot = (search: string, fixtures: Record<string, unknown>, options?: { narrow?: boolean; afterSafe?: (context: any) => void }) => Promise<Booted>;

const LIVE = "/api/factories/fac_1/live";
const QUEUE = "/api/factories/fac_1/queue?filter=all";
const emptyQueue = { factory_id: "fac_1", filter: "all", evidence: "available", total_count: 0, entries: [], absence: "no records", explanation: "No factory inputs have been admitted.", head_status: { eligible: false, blocking_kind: "empty", explanation: "Nothing is queued." } };

const text = (el: FakeElement) => el.textContent.replace(/\s+/g, " ").trim();
const headings = (el: FakeElement) => el.querySelectorAll("h3, h4").map(text);

test("Overview is the default for a selected factory and leads with a plain status line", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: emptyQueue });
		const overviewTab = app.tabsList.querySelectorAll("a").find((a) => a.getAttribute("data-view") === "overview")!;
		assert.equal(overviewTab.getAttribute("aria-current"), "page", "Overview is the current tab");
		assert.equal(overviewTab.getAttribute("href"), "/?factory=fac_1&view=overview");
		assert.ok(app.requested.includes(LIVE), "the Overview reads the live snapshot");
		assert.ok(app.requested.includes(QUEUE), "the Overview reads the queue for its timeline");
		assert.ok(!app.requested.some((u) => u.includes("/output")), "the Overview asks for no Attempt output");

		const lead = headings(app.content)[0];
		assert.equal(lead, "Running, step 3 of 7: reviewer");
		assert.match(text(app.content), /● Running/, "state shown with symbol and word");
		assert.equal(app.content.getAttribute("aria-live"), "off", "polling does not re-announce the whole page");
		app.dispose();
	});
});

test("An explicit ?view=live still opens the Live Graph and the old tabs keep working", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=live", { [LIVE]: runningLive(sevenSteps) });
		assert.ok(app.requested.includes(LIVE));
		assert.ok(!app.requested.includes(QUEUE), "the Live Graph does not read the queue");
		assert.ok(app.content.querySelectorAll("svg").length > 0, "the Live Graph still draws the run graph");
		app.dispose();
	});
});

const stepRow = (app: Booted) => {
	const names = app.content.querySelectorAll("th").map(text);
	const cells = app.content.querySelectorAll("td").map(text);
	return Object.fromEntries(names.map((n, i) => [n, cells[i]]));
};
const progressOf = (app: Booted) => {
	const bar = app.content.querySelector("progress") as any;
	return bar ? { value: bar.value, max: bar.max } : null;
};
const endedLive = (nodes: NodeSpec[], extra: Record<string, unknown> = {}) => runningLive(nodes, { state: "ended", outcome: "failed", settlement: "settled", capacity_release: "released", reason: "All nodes have recorded terminal outcomes.", ...extra });

test("Step chips show state symbol and word, duration and a revision chip, with progress and elapsed time beneath", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: emptyQueue });
		const row = stepRow(app);
		assert.deepEqual(Object.keys(row), ["planner", "writer", "reviewer", "link-check", "style-lint", "publisher", "notifier"]);
		assert.equal(row.planner, "✓ Done2m 10s");
		assert.equal(row.reviewer, "● Running revision 22m 47s", "a re-run step shows a revision chip and its running time");
		assert.equal(row.notifier, "◦ Not started");
		assert.deepEqual(progressOf(app), { value: 3, max: 7 }, "the revision-2 reviewer already finished once, so it counts");
		assert.match(text(app.content), /3 of 7 steps finished · Elapsed 14m 22s/);
		const scroller = app.content.querySelectorAll("div").find((d) => d.classList.contains("table-wrap"));
		assert.ok(scroller && scroller.querySelector("table"), "the step row scrolls inside its own box");
		app.dispose();
	});
});

test("Skipped and failed steps count as finished, the bar reaches full, and an ended run is never shown as active", async (t) => {
	await withViewer(t, async (boot) => {
		const nodes: NodeSpec[] = [
			{ id: "plan", status: "succeeded", start: t0(0), end: t0(1) },
			{ id: "build", status: "failed", start: t0(1), end: t0(5) },
			{ id: "ship", status: "skipped" },
		];
		const app = await boot("?factory=fac_1", { [LIVE]: endedLive(nodes), [QUEUE]: emptyQueue });
		const row = stepRow(app);
		assert.equal(row.build, "✕ Failed4m 0s", "a failed step says Failed");
		assert.equal(row.ship, "↷ Skipped");
		assert.deepEqual(progressOf(app), { value: 3, max: 3 }, "failed and skipped are terminal, so the bar can reach full");
		assert.equal(headings(app.content)[0], "Ended: Finished with failures");
		assert.match(text(app.content), /Elapsed 5m 0s/, "elapsed stops at the last step's end, not at the later check time");
		assert.doesNotMatch(text(app.content), /● Running/, "an ended run shows nothing running");
		app.dispose();
	});
});

test("Progress never moves backwards when a review loop sends the run back", async (t) => {
	await withViewer(t, async (boot) => {
		let snapshot: any = runningLive([
			{ id: "writer", status: "succeeded", start: t0(0), end: t0(4) },
			{ id: "reviewer", status: "succeeded", start: t0(4), end: t0(6) },
			{ id: "publisher", status: "running", start: t0(6) },
			{ id: "notifier", status: "pending" },
		]);
		const app = await boot("?factory=fac_1", { [LIVE]: async () => jsonResp(200, snapshot), [QUEUE]: emptyQueue });
		assert.deepEqual(progressOf(app), { value: 2, max: 4 });
		const bar = app.content.querySelector("progress");
		// The reviewer rejects: the writer runs again as revision 2 and everything after it is reset.
		snapshot = runningLive([
			{ id: "writer", status: "running", start: t0(7), attempt: 2, loop: 2 },
			{ id: "reviewer", status: "pending" },
			{ id: "publisher", status: "pending" },
			{ id: "notifier", status: "pending" },
		], { checked_at: "2026-12-21T12:08:00Z" });
		app.fireTimers();
		await flushMicrotasks();
		const after = progressOf(app)!;
		assert.ok(after.value >= 2, `the bar stays at ${after.value}, never below 2`);
		assert.equal(after.max, 4);
		assert.equal(app.content.querySelector("progress"), bar, "the bar is patched in place");
		assert.match(stepRow(app).writer, /revision 2/);
		assert.equal(headings(app.content)[0], "Running, step 1 of 4: writer");
		app.dispose();
	});
});

test("A re-run never fills the bar while work is still running", async (t) => {
	await withViewer(t, async (boot) => {
		const nodes: NodeSpec[] = [
			{ id: "a", status: "running", start: t0(0), attempt: 2, loop: 2 },
			{ id: "b", status: "pending", attempt: 2, loop: 2 },
		];
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(nodes), [QUEUE]: emptyQueue });
		assert.deepEqual(progressOf(app), { value: 1, max: 2 });
		app.dispose();
	});
});

test("Child expansions roll up into their parent's subtree instead of adding steps", async (t) => {
	await withViewer(t, async (boot) => {
		const nodes: NodeSpec[] = [
			{ id: "plan", status: "succeeded", start: t0(0), end: t0(1) },
			{ id: "build", status: "succeeded", start: t0(1), end: t0(3) },
			{ id: "build.a", status: "succeeded", start: t0(3), end: t0(4), parent: "build" },
			{ id: "build.b", status: "running", start: t0(3), parent: "build" },
			{ id: "ship", status: "pending" },
		];
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(nodes), [QUEUE]: emptyQueue });
		const row = stepRow(app);
		assert.deepEqual(Object.keys(row), ["plan", "build", "ship"], "children are not steps of the bound graph");
		assert.match(row.build, /● Running/, "a parent with unfinished children is not shown as done");
		assert.match(row.build, /2 of 3 steps in this subtree finished/);
		assert.deepEqual(progressOf(app), { value: 1, max: 3 });
		assert.equal(headings(app.content)[0], "Running, step 2 of 3: build");
		app.dispose();
	});
});

test("Elapsed time runs to the check time while running and falls back when nothing was recorded", async (t) => {
	await withViewer(t, async (boot) => {
		const running = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: emptyQueue });
		assert.match(text(running.content), /Elapsed 14m 22s/);
		running.dispose();
		const unstarted = await boot("?factory=fac_1", { [LIVE]: runningLive([{ id: "a", status: "pending" }, { id: "b", status: "pending" }]), [QUEUE]: emptyQueue });
		assert.match(text(unstarted.content), /Elapsed time was not recorded/);
		unstarted.dispose();
	});
});
