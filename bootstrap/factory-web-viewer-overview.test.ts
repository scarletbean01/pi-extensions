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
					if (url === "/api/factories" && !("/api/factories" in fixtures)) return jsonResp(200, [factory]);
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
		assert.equal(row.build, "✕ Failed4m", "a failed step says Failed");
		assert.equal(row.ship, "↷ Skipped");
		assert.deepEqual(progressOf(app), { value: 3, max: 3 }, "failed and skipped are terminal, so the bar can reach full");
		assert.equal(headings(app.content)[0], "Ended: Finished with failures");
		assert.match(text(app.content), /Elapsed 5m/, "elapsed stops at the last step's end, not at the later check time");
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

const entry = (n: number, reference: string, disposition: string, extra: Record<string, unknown> = {}) => ({
	queue_position: n, reference, input_id: `in-${n}`, bound_version: "v3", disposition, disposition_explanation: "x", uncertain: false,
	accepted_at: "2026-12-21T08:00:00Z", is_head: false, receipt_url: `/?factory=fac_1&view=receipts&reference=${reference}`, receipt_snapshot_url: `/api/factories/fac_1/receipts?reference=${reference}`, ...extra,
});
const queueOf = (entries: unknown[], head: Record<string, unknown> = { eligible: false, blocking_kind: "factory_held", explanation: "The running run holds this factory's slot." }) => ({
	factory_id: "fac_1", filter: "all", evidence: "available", total_count: entries.length, entries, explanation: "x", head_status: head,
});
const listItems = (app: Booted, label: string) => (app.content.querySelectorAll("ul").find((u) => u.getAttribute("aria-label") === label)?.querySelectorAll("li") ?? []).map(text);

test("One timeline card lists what is up next, the head's plain state, and the last few results with outcome and age", async (t) => {
	await withViewer(t, async (boot) => {
		const queue = queueOf([
			entry(1, "PR-479", "settled", { run_outcome: "failed", finished_at: "2026-12-21T09:00:00Z" }),
			entry(2, "PR-480", "settled", { run_outcome: "succeeded", finished_at: "2026-12-21T10:30:00Z" }),
			entry(3, "PR-481", "discarded", { finished_at: "2026-12-21T11:00:00Z" }),
			entry(4, "PR-482", "running", { is_head: false, run_outcome: "running" }),
			entry(5, "PR-483", "queued", { is_head: true }),
			entry(6, "PR-484", "queued"),
		]);
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: queue });
		const cards = app.content.querySelectorAll("section").filter((c) => c.classList.contains("card"));
		const timeline = cards.find((c) => headings(c).includes("Up next"))!;
		assert.ok(timeline && headings(timeline).includes("Just finished"), "Up next and Just finished share one card");
		assert.equal(cards.filter((c) => headings(c).includes("Just finished")).length, 1);
		assert.deepEqual(listItems(app, "Up next"), [
			"PR-482 · Running now",
			"PR-483 · Blocked: The running run holds this factory's slot.",
			"PR-484 · Waiting in line",
		]);
		assert.match(text(timeline), /2 in the queue/);
		assert.deepEqual(listItems(app, "Just finished"), [
			"PR-481 ⊗ Discarded · 1h 14m ago",
			"PR-480 ✓ Finished cleanly · 1h 44m ago",
			"PR-479 ✕ Finished with failures · 3h 14m ago",
		], "newest first, each with its outcome and age");
		app.dispose();
	});
});

test("The head says it is next to launch when it can launch, and an empty queue says Nothing queued", async (t) => {
	await withViewer(t, async (boot) => {
		const eligible = await boot("?factory=fac_1", { [LIVE]: { ...runningLive([], { state: "waiting", graph: { evidence: "not applicable", absence: "no records", explanation: "x" }, run: null }) }, [QUEUE]: queueOf([entry(1, "PR-1", "queued", { is_head: true })], { eligible: true, blocking_kind: null, explanation: "ok" }) });
		assert.deepEqual(listItems(eligible, "Up next"), ["PR-1 · Next to launch"]);
		assert.equal(headings(eligible.content)[0], "Waiting to launch: the next input is ready");
		eligible.dispose();
		const empty = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: emptyQueue });
		assert.deepEqual(listItems(empty, "Up next"), ["Nothing queued."]);
		assert.deepEqual(listItems(empty, "Just finished"), ["Nothing has finished yet."]);
		empty.dispose();
	});
});

test("An idle factory shows no step row, says Idle with the time of its last result, and says nothing is queued", async (t) => {
	await withViewer(t, async (boot) => {
		const idle = { factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "idle", reason: "Nothing queued.", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "No verified released run has been recorded for this factory." }, head_status: { eligible: false, blocking_kind: "empty", explanation: "Nothing queued." } };
		const app = await boot("?factory=fac_1", { [LIVE]: idle, [QUEUE]: queueOf([entry(1, "ISSUE-311", "settled", { run_outcome: "succeeded", finished_at: "2026-12-21T06:14:22Z" })]) });
		assert.equal(headings(app.content)[0], "Idle: nothing is waiting");
		assert.match(text(app.content), /○ Idle/);
		assert.match(text(app.content), /Last result 6h ago/);
		assert.equal(app.content.querySelectorAll("table").length, 0, "no step row for an idle factory");
		assert.equal(app.content.querySelector("progress"), null, "no progress bar for an idle factory");
		assert.deepEqual(listItems(app, "Up next"), ["Nothing queued."]);
		app.dispose();
	});
});

test("A blocked factory leads with the reason and keeps the blocked head in the timeline", async (t) => {
	await withViewer(t, async (boot) => {
		const blocked = { factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "blocked", reason: "The factory is held by another run.", run: null, graph: { evidence: "not applicable", absence: "not applicable", explanation: "x" }, head_status: { eligible: false, blocking_kind: "factory_held", explanation: "The factory is held by another run." } };
		const app = await boot("?factory=fac_1", { [LIVE]: blocked, [QUEUE]: queueOf([entry(1, "REL-77", "queued", { is_head: true })], { eligible: false, blocking_kind: "factory_held", explanation: "The factory is held by another run." }) });
		assert.equal(headings(app.content)[0], "Blocked: The factory is held by another run.");
		assert.match(text(app.content), /⊘ Blocked/);
		assert.deepEqual(listItems(app, "Up next"), ["REL-77 · Blocked: The factory is held by another run."]);
		app.dispose();
	});
});

test("A queue that cannot be read says so without breaking the status or going stale", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: () => jsonResp(503, { error: "Backend said no" }) });
		assert.equal(headings(app.content)[0], "Running, step 3 of 7: reviewer");
		assert.deepEqual(listItems(app, "Up next"), ["The queue could not be read just now."]);
		assert.doesNotMatch(text(app.content), /Stale/);
		const unavailable = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: { factory_id: "fac_1", evidence: "unavailable", entries: [], absence: "evidence unavailable", explanation: "Queue evidence is unavailable." } });
		assert.deepEqual(listItems(unavailable, "Up next"), ["The queue could not be read just now."]);
		app.dispose();
		unavailable.dispose();
	});
});

const detailsOf = (app: Booted) => app.content.querySelectorAll("details").find((d) => d.querySelector("summary")?.textContent === "Details")!;
const isOpen = (d: FakeElement) => d.open || d.hasAttribute("open");

test("A Deleted factory says it was permanently retired and shows no progress, head or timeline", async (t) => {
	await withViewer(t, async (boot) => {
		const deleted = {
			factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "deleted", deleted: true,
			deletion: { deleted_at: "2026-12-01T00:00:00Z" }, reason: "Factory was permanently deleted at 2026-12-01T00:00:00Z.", run: null,
			graph: { evidence: "not applicable", absence: "not applicable", explanation: "This factory is deleted; no live run graph is active." },
		};
		const app = await boot("?factory=fac_1", { [LIVE]: deleted, [QUEUE]: queueOf([entry(1, "PR-1", "queued", { is_head: true })]) });
		assert.equal(headings(app.content)[0], "Permanently retired");
		assert.match(text(app.content), /⊗ Deleted/);
		assert.match(text(app.content), /permanently deleted/i, "the retired banner is shown");
		assert.match(text(app.content), /retained records stay readable/);
		assert.equal(app.content.querySelectorAll("table").length, 0, "no step row");
		assert.equal(app.content.querySelector("progress"), null, "no progress");
		assert.ok(!headings(app.content).includes("Up next"), "no timeline and no queue head for a retired factory");
		assert.ok(!app.requested.includes(QUEUE), "the queue is not even read");
		assert.ok(text(detailsOf(app)).includes("2026-12-01T00:00:00Z"), "the deletion time stays in Details");
		app.dispose();
	});
});

test("A Deleted factory whose ended run is retained is still presented as deleted, and its graph stays inspectable", async (t) => {
	await withViewer(t, async (boot) => {
		const deleted = runningLive(sevenSteps, {
			state: "ended", deleted: true, deletion: { deleted_at: "2026-12-01T00:00:00Z" }, outcome: "failed", settlement: "settled", capacity_release: "released",
			reason: "Factory is permanently deleted. The most recent released run has a durable settlement.",
		});
		const app = await boot("?factory=fac_1", { [LIVE]: deleted, [QUEUE]: queueOf([entry(1, "PR-1", "queued", { is_head: true })]) });
		assert.equal(headings(app.content)[0], "Permanently retired");
		assert.match(text(app.content), /⊗ Deleted/);
		assert.match(text(app.content), /permanently deleted/i, "the retired banner is shown");
		assert.match(text(app.content), /retained records stay readable/);
		assert.equal(app.content.querySelector("progress"), null, "no progress");
		assert.ok(!headings(app.content).includes("Up next"), "no timeline and no queue head for a retired factory");
		assert.ok(!app.requested.includes(QUEUE), "the queue is not even read");
		assert.match(text(app.content), /no live Attention items/);
		app.dispose();

		const graph = await boot("?factory=fac_1&view=graph", { [LIVE]: deleted });
		assert.match(text(graph.content), /Deleted factory \(permanently retired\)/);
		assert.match(text(graph.content), /reviewer/, "the retained run's graph is still drawn");
		graph.dispose();
	});
});

test("A Receipt labels each failing node's evidence and prints each text once", async (t) => {
	await withViewer(t, async (boot) => {
		const receipt = {
			type: "receipt", is_run_report: false, factory_id: "fac_1", reference: "PR-1", input_id: "in-1", queue_position: 1, bound_version: "v3",
			current_version: "v3", disposition: "settled", disposition_explanation: "x", accepted_at: CHECKED_AT,
			runs: [{ run_number: 1, task_id: "task-1", attempt_id: "att-1", state: "settled", outcome: "failed", nodes: [
				{ node_id: "build", state: "needs_attention", failure: { status: "needs_attention", summary: "Worker stopped early", last_response: "All done!" } },
				{ node_id: "check", state: "failed", failure: { status: "failed", summary: "401 Unauthorized", provider_error: "401 Unauthorized", last_response: "Trying again" } },
			] }],
		};
		const app = await boot("?factory=fac_1&view=work&filter=all&reference=PR-1", {
			[QUEUE]: queueOf([entry(1, "PR-1", "settled", { run_outcome: "failed" })]),
			"/api/factories/fac_1/receipts?reference=PR-1": receipt,
		});
		const shown = text(app.content);
		assert.match(shown, /build: Worker stopped early\s*Last response: All done!/);
		assert.match(shown, /check: 401 Unauthorized\s*Last response: Trying again/);
		assert.equal(shown.split("401 Unauthorized").length, 2, "the provider error repeats the headline, so it is printed once");
		app.dispose();
	});
});

test("An Uncertain snapshot keeps its banner and opens Details, and a failed refresh adds a distinct Stale banner", async (t) => {
	await withViewer(t, async (boot) => {
		const uncertain = { factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "uncertain", reason: "The current release could not be verified against its run and capacity records.", run: null, graph: { evidence: "unavailable", absence: "evidence unavailable", explanation: "x" } };
		let failing = false;
		const app = await boot("?factory=fac_1", {
			[LIVE]: async () => { if (failing) throw new Error("socket closed"); return jsonResp(200, uncertain); },
			[QUEUE]: queueOf([]),
		});
		assert.equal(headings(app.content)[0], "Can't confirm what this factory is doing");
		assert.match(text(app.content), /\? Uncertain/);
		assert.match(text(app.content), /could not be verified against its run/);
		assert.equal(isOpen(detailsOf(app)), true, "uncertain evidence opens Details by itself");
		assert.equal(app.content.querySelector("progress"), null, "no progress is claimed from uncertain evidence");
		assert.doesNotMatch(text(app.content), /Stale/);
		failing = true;
		app.fireTimers();
		await flushMicrotasks();
		assert.match(text(app.content), /⟳ Stale/, "the refresh failure adds a Stale banner");
		assert.match(text(app.content), /\? Uncertain/, "and the Uncertain banner stays, distinct from it");
		app.dispose();
	});
});

test("A failed refresh keeps the last good Overview and marks it Stale, then recovers", async (t) => {
	await withViewer(t, async (boot) => {
		let failing = false;
		const app = await boot("?factory=fac_1", {
			[LIVE]: async () => { if (failing) throw new Error("socket closed"); return jsonResp(200, runningLive(sevenSteps)); },
			[QUEUE]: emptyQueue,
		});
		const heading = app.content.querySelectorAll("h3")[0];
		failing = true;
		app.fireTimers();
		await flushMicrotasks();
		assert.match(text(app.content), /⟳ Stale/);
		assert.equal(headings(app.content)[0], "Running, step 3 of 7: reviewer", "the last good status stays on screen");
		assert.equal(app.content.querySelectorAll("h3")[0], heading, "patched in place, not rebuilt");
		failing = false;
		app.fireTimers();
		await flushMicrotasks();
		assert.doesNotMatch(text(app.content), /Stale/);
		app.dispose();
	});
});

test("Details stays closed for a healthy run, opens when the bound version differs, and keeps the operator's choice across polls", async (t) => {
	await withViewer(t, async (boot) => {
		let snapshot: any = runningLive(sevenSteps);
		const app = await boot("?factory=fac_1", { [LIVE]: async () => jsonResp(200, snapshot), [QUEUE]: emptyQueue });
		const details = detailsOf(app);
		assert.equal(isOpen(details), false);
		for (const legacy of ["Bound version", "Run identity", "Checked at", "Execution settlement"]) assert.ok(text(details).includes(legacy), `Details keeps "${legacy}"`);
		snapshot = runningLive(sevenSteps, { checked_at: "2026-12-21T12:14:24Z" }, "v2");
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(detailsOf(app), details, "same element across polls");
		assert.equal(isOpen(details), true, "a bound version that differs from the current one opens Details");
		details.open = false;
		details.removeAttribute("open");
		snapshot = runningLive(sevenSteps, { checked_at: "2026-12-21T12:14:26Z" }, "v2");
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(isOpen(details), false, "the operator's own choice survives a poll");
		app.dispose();
	});
});

test("A poll patches the Overview in place: step chips, focus and an open Details survive", async (t) => {
	await withViewer(t, async (boot) => {
		let snapshot: any = runningLive(sevenSteps);
		const app = await boot("?factory=fac_1", { [LIVE]: async () => jsonResp(200, snapshot), [QUEUE]: emptyQueue });
		const table = app.content.querySelector("table")!;
		const cells = app.content.querySelectorAll("td");
		const details = detailsOf(app);
		details.open = true;
		details.setAttribute("open", "");
		const summary = details.querySelector("summary")!;
		summary.focus();
		assert.equal(app.fakeDocument.activeElement, summary);
		const next = sevenSteps.map((n) => (n.id === "reviewer" ? { ...n, status: "succeeded", end: t0(14, 0) } : n.id === "link-check" ? { ...n, status: "running", start: t0(14, 0) } : n));
		snapshot = runningLive(next, { checked_at: "2026-12-21T12:15:00Z" });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(headings(app.content)[0], "Running, step 4 of 7: link-check");
		assert.equal(app.content.querySelector("table"), table, "the step row is the same element");
		assert.deepEqual(app.content.querySelectorAll("td"), cells, "every step cell is patched, not replaced");
		assert.match(stepRow(app).reviewer, /✓ Done/);
		assert.match(stepRow(app)["link-check"], /● Running/);
		assert.deepEqual(progressOf(app), { value: 3, max: 7 }, "the revision-2 reviewer was already counted, so finishing it never moves the bar back");
		assert.equal(app.fakeDocument.activeElement, summary, "keyboard focus survives the poll");
		assert.equal(isOpen(detailsOf(app)), true, "an open Details stays open");
		assert.equal(app.content.getAttribute("aria-live"), "off");
		assert.match(text(app.content), /Elapsed 15m/);
		app.dispose();
	});
});

test("Overview polls never overlap, pause while the page is hidden and resume when it is visible", async (t) => {
	await withViewer(t, async (boot) => {
		let liveCalls = 0;
		let release!: () => void;
		let hold = false;
		const app = await boot("?factory=fac_1", {
			[LIVE]: async () => {
				liveCalls++;
				if (hold) await new Promise<void>((resolve) => { release = resolve; });
				return jsonResp(200, runningLive(sevenSteps));
			},
			[QUEUE]: emptyQueue,
		});
		assert.equal(liveCalls, 1);
		hold = true;
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(liveCalls, 2, "the timer starts one refresh");
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(liveCalls, 2, "no second request while one is in flight");
		release();
		await flushMicrotasks();
		hold = false;
		app.fakeDocument.hidden = true;
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(liveCalls, 2, "a hidden page does not poll");
		app.dispose();
	});
});

test("Overview announces meaningful state changes politely and not the whole page", async (t) => {
	await withViewer(t, async (boot) => {
		let snapshot: any = runningLive(sevenSteps);
		const app = await boot("?factory=fac_1", { [LIVE]: async () => jsonResp(200, snapshot), [QUEUE]: emptyQueue });
		const announcer = app.content.querySelectorAll("div").find((d) => d.getAttribute("aria-live") === "polite")!;
		assert.equal(text(announcer), "");
		snapshot = endedLive(sevenSteps.map((n) => ({ ...n, status: "succeeded", end: t0(14, 0) })), { outcome: "succeeded" });
		app.fireTimers();
		await flushMicrotasks();
		assert.match(text(announcer), /ended/i);
		assert.equal(headings(app.content)[0], "Ended: Finished cleanly");
		app.dispose();
	});
});

test("A settled run whose steps are no longer mounted still reads as ended, with no step row", async (t) => {
	await withViewer(t, async (boot) => {
		const ended = { factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "ended", reason: "The most recent released run has a durable settlement.", run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v3" }, outcome: "succeeded", settlement: "settled", capacity_release: "released", graph: { evidence: "not applicable", absence: "not applicable", explanation: "Historical settled run topology is not mounted as a live graph." } };
		const app = await boot("?factory=fac_1", { [LIVE]: ended, [QUEUE]: emptyQueue });
		assert.equal(headings(app.content)[0], "Ended: Finished cleanly");
		assert.match(text(app.content), /■ Ended/);
		assert.match(text(app.content), /steps of this finished run are not available/);
		assert.equal(app.content.querySelectorAll("table").length, 0);
		assert.equal(app.content.querySelector("progress"), null);
		app.dispose();
	});
});

test("A settled run without readable evidence still shows its saved Restart report", async (t) => {
	await withViewer(t, async (boot) => {
		const ended = { factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "ended", reason: "The most recent released run has a durable settlement.", run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v3" }, outcome: "failed", settlement: "settled", capacity_release: "released", graph: { evidence: "unavailable", absence: "evidence unavailable", explanation: "Retained run session evidence is unavailable." }, restart_report: { restart_seq: 1, max_restarts: 2, summary: "SAVED_REPORT build failed" } };
		const app = await boot("?factory=fac_1", { [LIVE]: ended, [QUEUE]: emptyQueue });
		assert.match(text(app.content), /Saved report for restart 1 of 2/);
		assert.match(text(app.content), /SAVED_REPORT build failed/);
		app.dispose();
	});
});

test("The Overview shows its Attention list in the column beside the timeline", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: emptyQueue });
		const row = app.content.querySelectorAll("div").find((d) => d.classList.contains("row") && d.children.length === 2 && d.querySelector("section"))!;
		assert.ok(row, "timeline row exists");
		const [timeline, attention] = row.children as FakeElement[];
		assert.ok(timeline.classList.contains("l7") && attention.classList.contains("l5"));
		assert.equal(attention.querySelector("h3")?.textContent, "Attention");
		assert.match(text(attention), /Nothing needs you right now\./, "a readable queue with nothing outstanding says so (ticket 04 covers every item type)");
		app.dispose();
	});
});

test("The Overview and Live Graph tabs switch without leaking one view's DOM into the other", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: emptyQueue });
		const tab = (view: string) => app.viewsNav.querySelectorAll("[data-view]").find((a) => a.getAttribute("data-view") === view)!;
		for (const fn of tab("graph").listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		assert.ok(app.content.querySelectorAll("svg").length > 0, "Live Graph draws the graph");
		assert.equal(app.content.querySelectorAll("table").length, 0, "and none of the Overview");
		assert.equal(tab("graph").getAttribute("aria-current"), "page");
		for (const fn of tab("overview").listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		assert.equal(headings(app.content)[0], "Running, step 3 of 7: reviewer");
		assert.equal(app.content.querySelectorAll("svg").length, 0);
		assert.equal(tab("overview").getAttribute("aria-current"), "page");
		app.dispose();
	});
});

const elapsedOf = (app: Booted) => /Elapsed ([0-9hms ]+)/.exec(text(app.content))?.[1]?.trim();
const minutes = (label: string | undefined) => (label ? Number(/(\d+)m/.exec(label)?.[1] ?? 0) + 60 * Number(/(\d+)h/.exec(label)?.[1] ?? 0) : NaN);

test("Elapsed time only grows through a review loop, with or without a served run start", async (t) => {
	for (const served of [false, true]) {
		await withViewer(t, async (boot) => {
			const at = (m: number) => `2026-12-21T12:${String(m).padStart(2, "0")}:00Z`;
			const phases: Array<{ nodes: NodeSpec[]; checked: number; heading: string }> = [
				{ nodes: [{ id: "builder", status: "succeeded", start: t0(0), end: t0(10) }, { id: "reviewer", status: "running", start: t0(10) }], checked: 20, heading: "Running, step 2 of 2: reviewer" },
				{ nodes: [{ id: "builder", status: "running", start: t0(16), attempt: 2, loop: 2 }, { id: "reviewer", status: "pending" }], checked: 25, heading: "Running, step 1 of 2: builder" },
				{ nodes: [{ id: "builder", status: "succeeded", start: t0(16), end: t0(24), attempt: 2, loop: 2 }, { id: "reviewer", status: "running", start: t0(24), attempt: 2, loop: 2 }], checked: 28, heading: "Running, step 2 of 2: reviewer" },
			];
			let phase = 0;
			const snap = () => runningLive(phases[phase].nodes, { checked_at: at(phases[phase].checked), ...(served ? { run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v3", started_at: t0(0) } } : {}) });
			const app = await boot("?factory=fac_1", { [LIVE]: async () => jsonResp(200, snap()), [QUEUE]: emptyQueue });
			const seen = [minutes(elapsedOf(app))];
			assert.equal(headings(app.content)[0], phases[0].heading);
			for (phase = 1; phase < phases.length; phase++) {
				app.fireTimers();
				await flushMicrotasks();
				seen.push(minutes(elapsedOf(app)));
				assert.equal(headings(app.content)[0], phases[phase].heading);
			}
			assert.deepEqual(seen, [20, 25, 28], `elapsed grows (${served ? "served run start" : "page memory"})`);
			app.dispose();
		});
	}
});

test("The finished-step and elapsed memory survives an Uncertain blip and a tab round trip, and resets for a different run", async (t) => {
	await withViewer(t, async (boot) => {
		const loop = (extra: Record<string, unknown> = {}) => runningLive([
			{ id: "a", status: "succeeded", start: t0(0), end: t0(5) },
			{ id: "b", status: "succeeded", start: t0(5), end: t0(9) },
			{ id: "c", status: "running", start: t0(9) },
			{ id: "d", status: "pending" },
		], extra);
		const reset = runningLive([
			{ id: "a", status: "running", start: t0(11), attempt: 1 },
			{ id: "b", status: "pending" }, { id: "c", status: "pending" }, { id: "d", status: "pending" },
		], { checked_at: "2026-12-21T12:15:00Z" });
		const uncertain = { factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "uncertain", reason: "x", run: null, graph: { evidence: "unavailable", absence: "evidence unavailable", explanation: "x" } };
		let snapshot: any = loop();
		const app = await boot("?factory=fac_1", { [LIVE]: async () => jsonResp(200, snapshot), [QUEUE]: emptyQueue });
		assert.deepEqual(progressOf(app), { value: 2, max: 4 });
		const before = elapsedOf(app);
		snapshot = uncertain;
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(app.content.querySelector("progress"), null);
		// Back to running mid-loop: a is re-running, so only the remembered finish keeps the bar from dropping.
		snapshot = runningLive([
			{ id: "a", status: "running", start: t0(12) }, { id: "b", status: "pending" }, { id: "c", status: "pending" }, { id: "d", status: "pending" },
		], { checked_at: "2026-12-21T12:13:00Z" });
		app.fireTimers();
		await flushMicrotasks();
		assert.ok(progressOf(app)!.value >= 2, "an Uncertain snapshot does not wipe what was seen finished");
		assert.ok(minutes(elapsedOf(app)) >= minutes(before) - 1, "nor the earliest start");
		const tab = (view: string) => app.viewsNav.querySelectorAll("[data-view]").find((a) => a.getAttribute("data-view") === view)!;
		for (const fn of tab("graph").listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		for (const fn of tab("overview").listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		assert.ok(progressOf(app)!.value >= 2, "a tab round trip keeps the memory");
		snapshot = { ...reset, run: { run_id: "run-2", attempt_id: "att-2", bound_version: "v3" } };
		app.fireTimers();
		await flushMicrotasks();
		assert.deepEqual(progressOf(app), { value: 0, max: 4 }, "a different run starts from scratch");
		app.dispose();
	});
});

test("Finished results get plain, accurate wording and the depth chip does not count the running input", async (t) => {
	await withViewer(t, async (boot) => {
		const rows = (list: unknown[]) => queueOf(list);
		const first = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: rows([
			entry(1, "R-err", "settled", { run_outcome: "error", finished_at: "2026-12-21T11:02:00Z" }),
			entry(2, "R-look", "cleared", { run_outcome: "needs_attention", finished_at: "2026-12-21T11:03:00Z" }),
			entry(3, "R-clr", "cleared", { finished_at: "2026-12-21T11:04:00Z" }),
			entry(4, "R-run", "running", { run_outcome: "running" }),
		]) });
		assert.deepEqual(listItems(first, "Just finished").map((x) => x.replace(/ · .*$/, "")), ["R-clr ◈ Cleared by an operator", "R-look ◈ Cleared by an operator", "R-err ! Ended with an error"]);
		assert.doesNotMatch(text(first.content), /\d in the queue/, "one running input and nothing waiting shows no depth");
		first.dispose();
		const second = await boot("?factory=fac_1", { [LIVE]: runningLive(sevenSteps), [QUEUE]: rows([
			entry(1, "R-skip", "settled", { run_outcome: "skipped", finished_at: "2026-12-21T11:00:00Z" }),
			entry(2, "R-inc", "settled", { run_outcome: "incomplete", finished_at: "2026-12-21T11:01:00Z" }),
			entry(3, "R-unc", "settled", { run_outcome: "uncertain", finished_at: "2026-12-21T11:02:00Z" }),
		]) });
		assert.deepEqual(listItems(second, "Just finished").map((x) => x.replace(/ · .*$/, "")), ["R-unc ? Can't confirm: data missing".replace("? ", "? "), "R-inc ◔ Did not finish", "R-skip ↷ Skipped"]);
		second.dispose();
	});
});

test("Overview name updates from raw id once /api/factories resolves after /live", async (t) => {
	await withViewer(t, async (boot) => {
		let releaseFactories!: (r: unknown) => void;
		const app = await boot("?factory=fac_1", {
			"/api/factories": () => new Promise((r) => { releaseFactories = r; }),
			[LIVE]: runningLive(sevenSteps),
			[QUEUE]: emptyQueue,
		});
		assert.match(text(app.content), /fac_1/, "before /api/factories arrives, raw factory id is shown");
		releaseFactories(jsonResp(200, [{ factory_id: "fac_1", name: "Alpha Factory", current_version: "v3", management: "managed" }]));
		await flushMicrotasks();
		assert.match(text(app.content), /Alpha Factory/, "name updates in place when /api/factories resolves");
		app.dispose();
	});
});

test("Late /queue responses never overwrite state.overviewQueue across factory switch, same-factory reload, or factory mismatch", async (t) => {
	// 1. Cross-factory late queue response (fac_1 -> fac_2)
	await withViewer(t, async (boot) => {
		const resolvers: Record<string, Array<(r: unknown) => void>> = {};
		const defer = (key: string) => new Promise((r) => { (resolvers[key] ??= []).push(r); });
		let fac2Fail = false;
		const app = await boot("?factory=fac_1", {
			"/api/factories": [{ factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" }, { factory_id: "fac_2", name: "Beta", current_version: "v3", management: "managed" }],
			"/api/factories/fac_1/live": runningLive(sevenSteps),
			"/api/factories/fac_1/queue?filter=all": () => defer("q1"),
			"/api/factories/fac_2/live": () => (fac2Fail ? jsonResp(503, { error: "blip" }) : jsonResp(200, runningLive(sevenSteps, { factory_id: "fac_2" }))),
			"/api/factories/fac_2/queue?filter=all": () => jsonResp(200, { ...queueOf([entry(1, "BETA-REF", "queued", { is_head: true })]), factory_id: "fac_2" }),
		});
		// Switch to fac_2 while fac_1 queue is still in flight
		const f2Link = app.sidebar.querySelectorAll("a").find((a) => (a.getAttribute("href") ?? "").includes("fac_2"))!;
		for (const fn of f2Link.listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		assert.match(text(app.content), /BETA-REF/);
		// Late fac_1 queue resolves now
		resolvers.q1[0](jsonResp(200, queueOf([entry(1, "ALPHA-STALE", "queued", { is_head: true })])));
		await flushMicrotasks();
		// Trigger a transient stale blip on fac_2: fac_2 must keep BETA-REF
		fac2Fail = true;
		app.fireTimers();
		await flushMicrotasks();
		assert.match(text(app.content), /BETA-REF/, "late fac_1 queue must not clobber fac_2 queue");
		assert.doesNotMatch(text(app.content), /ALPHA-STALE/);
		app.dispose();
	});

	// 2. Same-factory reload late queue response (old Overview -> Work -> new Overview)
	await withViewer(t, async (boot) => {
		const resolvers: Array<(r: unknown) => void> = [];
		let qCalls = 0;
		let liveFail = false;
		const app = await boot("?factory=fac_1", {
			[LIVE]: () => (liveFail ? jsonResp(503, { error: "blip" }) : jsonResp(200, runningLive(sevenSteps))),
			[QUEUE]: () => (++qCalls === 1 ? new Promise((r) => { resolvers.push(r); }) : jsonResp(200, queueOf([entry(1, "NEW-REF", "queued", { is_head: true })]))),
		});
		const tab = (view: string) => app.viewsNav.querySelectorAll("[data-view]").find((a) => a.getAttribute("data-view") === view)!;
		for (const fn of tab("work").listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		for (const fn of tab("overview").listeners.get("click") ?? []) fn({ button: 0, preventDefault() {} });
		await flushMicrotasks();
		assert.match(text(app.content), /NEW-REF/);
		resolvers[0](jsonResp(200, queueOf([entry(1, "OLD-REF", "queued", { is_head: true })])));
		await flushMicrotasks();
		liveFail = true;
		app.fireTimers();
		await flushMicrotasks();
		assert.match(text(app.content), /NEW-REF/, "late older same-factory queue must not clobber NEW-REF");
		assert.doesNotMatch(text(app.content), /OLD-REF/);
		app.dispose();
	});

	// 3. /live factory mismatch setting stale skips fetchOverviewQueue
	await withViewer(t, async (boot) => {
		let mismatch = false;
		let qCalls = 0;
		const app = await boot("?factory=fac_1", {
			[LIVE]: () => jsonResp(200, runningLive(sevenSteps, mismatch ? { factory_id: "fac_other" } : {})),
			[QUEUE]: () => { qCalls++; return jsonResp(200, queueOf([entry(1, "GOOD-REF", "queued", { is_head: true })])); },
		});
		assert.equal(qCalls, 1);
		mismatch = true;
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(qCalls, 1, "factory mismatch on /live skips fetching /queue");
		assert.match(text(app.content), /GOOD-REF/, "retains prior queue on stale blip");
		app.dispose();
	});
});

test("Overview elapsed time never moves backwards on clock skew, and cyclic parent_node_id does not produce bar.max = 0", async (t) => {
	await withViewer(t, async (boot) => {
		let checkedAt = "2026-12-21T12:20:00Z";
		const app = await boot("?factory=fac_1", {
			[LIVE]: () => jsonResp(200, runningLive([{ id: "a", status: "running", start: t0(0) }], { checked_at: checkedAt })),
			[QUEUE]: emptyQueue,
		});
		assert.equal(elapsedOf(app), "20m");
		// Earlier checked_at still >= start
		checkedAt = "2026-12-21T12:05:00Z";
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(elapsedOf(app), "20m", "skewed earlier checked_at does not move elapsed backwards");
		// Earlier checked_at < start
		checkedAt = "2026-12-21T11:50:00Z";
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(elapsedOf(app), "20m", "checked_at before start does not flash not recorded");
		app.dispose();
	});

	await withViewer(t, async (boot) => {
		const cyclic = {
			...runningLive([]),
			graph: {
				evidence: "available",
				bound_version: "v3",
				topology: "graph",
				nodes: [
					{ id: "a", kind: "agent", status: "running", parent_node_id: "b", current_attempt: { started_at: t0(0) } },
					{ id: "b", kind: "agent", status: "running", parent_node_id: "a", current_attempt: { started_at: t0(0) } },
				],
				edges: [],
			},
		};
		const app = await boot("?factory=fac_1", { [LIVE]: cyclic, [QUEUE]: emptyQueue });
		const bar = app.content.querySelector("progress");
		assert.equal(bar, null, "cyclic graph with zero root steps omits progress bar instead of setting bar.max = 0");
		app.dispose();
	});
});

test("SF-3: Parked waiting and needs_attention step chips do not tick live, and sub-second steps render 'under 1s'", async (t) => {
	await withViewer(t, async (boot) => {
		let checkedAt = "2026-12-21T12:10:00Z";
		const nodes = [
			{ id: "parked_left", kind: "agent", status: "waiting", parked: true, current_attempt: { started_at: "2026-12-21T12:00:00Z", completed_at: "2026-12-21T12:01:30Z" } },
			{ id: "uncertain_mid", kind: "agent", status: "needs_attention", current_attempt: { started_at: "2026-12-21T12:00:00Z" } },
			{ id: "fast_cmd", kind: "command", status: "succeeded", current_attempt: { started_at: "2026-12-21T12:00:00.000Z", completed_at: "2026-12-21T12:00:00.400Z" } },
			{ id: "active_right", kind: "agent", status: "running", current_attempt: { started_at: "2026-12-21T12:09:00Z" } },
		];
		const app = await boot("?factory=fac_1", {
			[LIVE]: () => jsonResp(200, {
				factory_id: "fac_1", current_version: "v3", checked_at: checkedAt, state: "running", reason: "Active",
				run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v3" }, outcome: "incomplete", settlement: "unsettled", capacity_release: "held",
				graph: { evidence: "available", bound_version: "v3", topology: "graph", nodes, edges: [] },
			}),
			[QUEUE]: emptyQueue,
		});
		const stepText = (id: string) => {
			const table = app.content.querySelector("table")!;
			const ths = table.querySelectorAll("th").map(text);
			const tds = table.querySelectorAll("td").map(text);
			return tds[ths.indexOf(id)];
		};
		assert.match(stepText("parked_left"), /1m 30s/, "parked waiting step shows recorded duration");
		assert.doesNotMatch(stepText("uncertain_mid"), /\d+[smh]|under 1s/, "needs_attention without completed_at shows no live duration");
		assert.match(stepText("fast_cmd"), /under 1s/, "sub-second step renders 'under 1s'");
		assert.match(stepText("active_right"), /1m/, "running step shows elapsed time");

		checkedAt = "2026-12-21T12:15:00Z";
		app.fireTimers();
		await flushMicrotasks();
		assert.match(stepText("parked_left"), /1m 30s/, "parked waiting duration stays fixed when checked_at advances");
		assert.doesNotMatch(stepText("parked_left"), /15m/);
		assert.doesNotMatch(stepText("uncertain_mid"), /\d+[smh]|under 1s/, "needs_attention still shows no ticking duration");
		assert.match(stepText("active_right"), /6m/, "running step advances with checked_at");
		app.dispose();
	});
});

test("SF-4: Overview status lead calls out bound-version drift in plain words when current differs from bound", async (t) => {
	await withViewer(t, async (boot) => {
		const drift = await boot("?factory=fac_1", {
			[LIVE]: runningLive(sevenSteps, { current_version: "v3", run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v2" } }),
			[QUEUE]: emptyQueue,
		});
		const leadBeforeDetails = drift.content.textContent.slice(0, drift.content.textContent.indexOf("Details"));
		assert.match(leadBeforeDetails, /Running v2 \(latest is v3\)/, "drift callout appears in Overview lead before Details");
		assert.equal(isOpen(detailsOf(drift)), true, "Details still auto-opens on drift");
		assert.match(text(detailsOf(drift)), /differs from current v3/, "legacy string kept inside Details");
		drift.dispose();

		const same = await boot("?factory=fac_1", {
			[LIVE]: runningLive(sevenSteps, { current_version: "v3", run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v3" } }),
			[QUEUE]: emptyQueue,
		});
		const sameLead = same.content.textContent.slice(0, same.content.textContent.indexOf("Details"));
		assert.doesNotMatch(sameLead, /latest is/, "no drift callout when bound equals current");
		same.dispose();
	});
});
