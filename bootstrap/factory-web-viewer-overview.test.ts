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

void collectAllElements;
