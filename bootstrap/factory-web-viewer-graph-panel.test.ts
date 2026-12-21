import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import { bootShellApp, collectAllElements, flushMicrotasks, jsonResp, type FakeElement } from "./factory-web-viewer-dom-harness.ts";

/* Ticket 07 (viewer-operator-ux): the Graph tab's answer-first node panel, node durations and status legend,
   driven through the served assets in the DOM harness. */

function emptyViewerDb(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "fwv-graph-panel-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	return { root, statePath, coordinationPath };
}

const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" };
const LIVE = "/api/factories/fac_1/live";
const OUTPUT = (node: string) => `/api/factories/fac_1/output?node=${node}`;
const CHECKED_AT = "2026-12-21T12:14:22Z";
const t0 = (m: number, s = 0) => `2026-12-21T12:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}Z`;

type Booted = ReturnType<typeof bootShellApp> & { requested: string[] };
type Boot = (search: string, fixtures: Record<string, unknown>, options?: { narrow?: boolean; afterSafe?: (context: any) => void }) => Promise<Booted>;

async function withViewer(t: test.TestContext, body: (boot: Boot, assets: { safeCode: string; appCode: string; cssCode: string }) => Promise<void>) {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode, cssCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
				fetch(`${viewer.url}/style.css`).then((r) => r.text()),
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
			await body(boot, { safeCode, appCode, cssCode });
		},
	);
}

const text = (el: FakeElement) => el.textContent.replace(/\s+/g, " ").trim();
const tag = (el: FakeElement) => el.tagName.toLowerCase();

/* ---------- Slice (d, pure): node duration, one-line summary ---------- */

test("Node durations: recorded start and end, running elapsed that never runs backwards, nothing misleading otherwise", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=graph", { [LIVE]: { factory_id: "fac_1", state: "idle", run: null, graph: { evidence: "not applicable", absence: "no records", explanation: "None" } } });
		const S = app.context.FactoryViewerSafe;
		const node = (status: string, att: Record<string, unknown> = {}) => ({ id: "n", status, current_attempt: { attempt_id: "n.1", ...att } });
		const ms = (n: unknown, checked: string | undefined = CHECKED_AT, prior?: Map<string, number>) => S.summarizeNodeDuration(n, checked, prior)?.ms ?? null;

		assert.equal(ms(node("succeeded", { started_at: t0(0), completed_at: t0(2, 10) })), 130_000, "recorded start and end");
		assert.equal(ms(node("running", { started_at: t0(11, 35) })), 167_000, "running elapsed up to the snapshot's own check time");
		assert.equal(S.summarizeNodeDuration(node("running", { started_at: t0(11, 35) }), CHECKED_AT).running, true);
		assert.equal(S.summarizeNodeDuration(node("succeeded", { started_at: t0(0), completed_at: t0(1) }), CHECKED_AT).running, false);

		// Nothing recorded, or contradictory, is nothing: never zero, NaN or negative.
		assert.equal(S.summarizeNodeDuration(node("pending"), CHECKED_AT), null, "no start");
		assert.equal(S.summarizeNodeDuration({ id: "n", status: "pending" }, CHECKED_AT), null, "no attempt at all");
		assert.equal(S.summarizeNodeDuration(node("succeeded", { completed_at: t0(2) }), CHECKED_AT), null, "end without a start");
		assert.equal(S.summarizeNodeDuration(node("failed", { started_at: t0(2) }), CHECKED_AT), null, "finished without a recorded end");
		assert.equal(S.summarizeNodeDuration(node("succeeded", { started_at: t0(5), completed_at: t0(2) }), CHECKED_AT), null, "end before start");
		assert.equal(S.summarizeNodeDuration(node("succeeded", { started_at: "garbage", completed_at: t0(2) }), CHECKED_AT), null, "unparseable start");
		assert.equal(S.summarizeNodeDuration(node("running", { started_at: t0(11, 35) }), undefined), null, "running without a snapshot time");
		assert.equal(S.summarizeNodeDuration(node("running", { started_at: t0(11, 35) }), "garbage"), null, "running with an unparseable snapshot time");
		assert.equal(S.summarizeNodeDuration(node("running", { started_at: t0(30) }), CHECKED_AT), null, "a snapshot older than the start is not a negative elapsed time");

		// A clock that does not advance keeps the value; one that steps back never lowers it; one that jumps forward is followed.
		const prior = new Map<string, number>();
		const running = node("running", { started_at: t0(11, 35) });
		assert.equal(ms(running, t0(14, 22), prior), 167_000);
		assert.equal(ms(running, t0(14, 22), prior), 167_000, "same check time, same value");
		assert.equal(ms(running, t0(12, 0), prior), 167_000, "an earlier check time never runs backwards");
		assert.equal(ms(running, t0(14, 30), prior), 175_000, "time moving on is followed");
		assert.equal(ms(running, "2026-12-21T15:14:22Z", prior), 10_967_000, "a forward jump is followed");
		// A re-run (new attempt, new start) starts again from its own start.
		assert.equal(ms(node("running", { attempt_id: "n.2", started_at: t0(14, 20) }), t0(14, 30), prior), 10_000);

		// Words: whole seconds, never a bare zero for a recorded sub-second run.
		assert.equal(S.formatNodeDuration(130_000), "2m 10s");
		assert.equal(S.formatNodeDuration(400), "under 1s");
		assert.equal(S.formatNodeDuration(0), "under 1s");
		assert.equal(S.formatNodeDuration(null), null);
		assert.equal(S.formatNodeDuration(-5), null);
		assert.equal(S.formatNodeDuration(Number.NaN), null);

		// One-line summary of an Attempt output.
		assert.equal(S.oneLineSummary("  First line  \nSecond line"), "First line");
		assert.equal(S.oneLineSummary("\n\n  Real  first\tline"), "Real first line");
		assert.equal(S.oneLineSummary(""), null);
		assert.equal(S.oneLineSummary("   \n  "), null);
		assert.equal(S.oneLineSummary(undefined), null);
		assert.equal(S.oneLineSummary(42), null);
		const long = S.oneLineSummary("x".repeat(500));
		assert.equal(Array.from(long).length, 141, "capped at 140 characters plus an ellipsis");
		assert.ok(long.endsWith("…"));
		app.dispose();
	});
});

/* ---------- fixtures ---------- */

const agentAttempt = (extra: Record<string, unknown> = {}) => ({
	attempt_id: "left.1", attempt_number: 1, max_attempts: 2, instance_id: "inst-7", process_state: "idle", resource_state: "open",
	started_at: t0(0), updated_at: t0(2, 10), completed_at: t0(2, 10), status: "succeeded", result_status: "success",
	summary: "Wrote the release notes\nand checked them twice", ...extra,
});
const commandAttempt = (extra: Record<string, unknown> = {}) => ({
	attempt_id: "run-tests.1", attempt_number: 1, max_attempts: 1, instance_id: "inst-9", process_state: "idle", resource_state: "open",
	started_at: t0(3), completed_at: t0(3, 4), status: "failed", summary: "Tests failed",
	command: { exit_code: 7, signal: "SIGTERM", duration_ms: 4000 },
	causes: [{ node_id: "left", state: "failed", reason: "Upstream broke", check: { name: "lint", evidence: "recorded" } }],
	...extra,
});
const cfg = (id: string) => ({ href: `/?factory=fac_1&view=definition&version=v3&node=${id}`, node_id: id, version: "v3" });
const graphNode = (id: string, kind: string, status: string, attempt?: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
	id, kind, status, ...(attempt ? { current_attempt: attempt } : {}), configuration_link: cfg(id), ...extra,
});
const liveOf = (nodes: unknown[], extra: Record<string, unknown> = {}) => ({
	factory_id: "fac_1", current_version: "v3", checked_at: CHECKED_AT, state: "running", reason: "The run has a verified factory release.",
	run: { run_id: "run-1", attempt_id: "att-1", bound_version: "v3" }, outcome: "incomplete", settlement: "unsettled", capacity_release: "held",
	graph: { evidence: "available", bound_version: "v3", topology: "graph", nodes, edges: [] },
	...extra,
});
const outputOf = (node: string, attempt: Record<string, unknown>) => ({
	factory_id: "fac_1", node_id: node, run_id: "run-1", bound_version: "v3", evidence: "available",
	latest_attempt: { evidence: "available", status_text: "Done", ...attempt },
});
const agentOutput = outputOf("left", {
	attempt_id: "left.1", attempt_number: 1, max_attempts: 2, status: "succeeded", summary: "Wrote the release notes\nand checked them twice",
	detail: "Full detail of the work",
	delegate: { harness: "claude", cli_version: "2.1", permission_posture: "bypass", unbounded_external_effects: true, session_id: "sess-1", usage: { model: "opus-x" } },
});
const commandOutput = outputOf("run-tests", {
	attempt_id: "run-tests.1", attempt_number: 1, max_attempts: 1, status: "failed", summary: "Tests failed", detail: "3 tests failed",
	command: { exit_code: 7, signal: "SIGTERM", duration_ms: 4000, stdout_bytes: 12, stderr_bytes: 5, stdout_excerpt: "stdout words", stderr_excerpt: "stderr words" },
});
const noResultOutput = { factory_id: "fac_1", node_id: "later", evidence: "not applicable", absence: "no records", explanation: "Nothing has run yet.", attempts: [] };

const baseNodes = () => [
	graphNode("left", "agent", "succeeded", agentAttempt()),
	graphNode("run-tests", "command", "failed", commandAttempt()),
	graphNode("later", "agent", "pending"),
];
const baseFixtures = () => ({ [LIVE]: liveOf(baseNodes()), [OUTPUT("left")]: agentOutput, [OUTPUT("run-tests")]: commandOutput, [OUTPUT("later")]: noResultOutput });

const nodeG = (app: Booted, id: string) => app.content.querySelectorAll("g").find((g) => g.getAttribute("data-node-id") === id)!;
const select = async (app: Booted, id: string) => {
	for (const fn of nodeG(app, id).listeners.get("click") ?? []) fn({});
	await flushMicrotasks();
};
const panelOf = (app: Booted) => app.content.querySelectorAll("section").find((s) => s.querySelectorAll("h3").some((h) => text(h) === "Selected node"))!;
const panelBody = (app: Booted) => panelOf(app).children[0] as FakeElement;
const nodeDetails = (app: Booted) => (panelBody(app).children as FakeElement[]).find((c) => tag(c) === "details")!;

/* ---------- Slice (b): answer-first order ---------- */

for (const [name, nodeId, expect] of [
	["an agent node", "left", { status: "✓ Succeeded", summary: "Wrote the release notes", duration: "2m 10s", model: "opus-x via claude", output: "Full detail of the work" }],
	["a command node", "run-tests", { status: "✕ Failed", summary: "Tests failed", duration: "4s", model: "Not used (this node runs a command)", output: "3 tests failed" }],
	["a node with no result", "later", { status: "◦ Pending", summary: "No summary recorded.", duration: "Not recorded", model: "Not recorded", output: "Nothing has run yet." }],
] as const) {
	test(`The node panel is answer-first for ${name}: status, summary, duration, model, Attempt output, then Details`, async (t) => {
		await withViewer(t, async (boot) => {
			const app = await boot("?factory=fac_1&view=graph", baseFixtures());
			await select(app, nodeId);
			const kids = panelBody(app).children as FakeElement[];
			const at = (pred: (c: FakeElement) => boolean, what: string) => {
				const i = kids.findIndex(pred);
				assert.ok(i >= 0, `${name}: ${what} is in the panel (${kids.map((k) => `${tag(k)}:${text(k).slice(0, 30)}`).join(" | ")})`);
				return i;
			};
			const iHeading = at((c) => tag(c) === "h3" && text(c) === "Selected node", "the heading");
			const iStatus = at((c) => text(c).includes(expect.status) && text(c).includes(nodeId), "the status");
			const iSummary = at((c) => tag(c) === "p" && text(c) === expect.summary, "the one-line summary");
			const iLead = at((c) => tag(c) === "dl" && text(c).includes("Duration") && text(c).includes("Model or harness"), "the duration and model rows");
			const iOutput = at((c) => tag(c) === "section" && c.querySelectorAll("h4").some((h) => text(h) === "Attempt output"), "the Attempt output");
			const iDetails = at((c) => tag(c) === "details" && text(c.children[0] as FakeElement) === "Details", "the Details disclosure");
			assert.deepEqual([iHeading, iStatus, iSummary, iLead, iOutput, iDetails], [0, 1, 2, 3, 4, 5], `${name}: panel order`);
			assert.equal(kids.length, 6, `${name}: nothing else sits outside Details`);

			const lead = kids[iLead];
			const rows = lead.querySelectorAll("dt").map(text);
			assert.deepEqual(rows, ["Duration", "Model or harness"], "duration comes before model or harness");
			const values = lead.querySelectorAll("dd").map(text);
			assert.deepEqual(values, [expect.duration, expect.model]);
			assert.ok(text(kids[iOutput]).includes(expect.output), `${name}: full Attempt output shows ${expect.output}`);
			assert.equal(nodeDetails(app).hasAttribute("open"), nodeId === "later" ? false : false, "Details is closed when nothing is wrong");
			app.dispose();
		});
	});
}
