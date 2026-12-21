import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { EXECUTION_STATES } from "./outcomes.ts";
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
		// Clock skew: a snapshot time that is not after the start keeps the value already shown (never vanishes), and shows nothing if none was shown.
		assert.equal(ms(running, t0(5), prior), 10_967_000, "skewed snapshot keeps the last good value");
		assert.equal(ms(running, undefined, prior), 10_967_000, "a missing snapshot time keeps it too");
		assert.equal(S.summarizeNodeDuration(running, t0(5), new Map()), null, "nothing was shown, so nothing is invented");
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
			assert.equal(nodeDetails(app).hasAttribute("open"), false, "Details is closed when nothing is wrong");
			app.dispose();
		});
	});
}

/* ---------- Slice (c): everything but the answer sits under one Details ---------- */

const joinNode = () => graphNode("merge", "agent", "succeeded", agentAttempt({ attempt_id: "merge.1" }), { join: { policy: "all_success", sources: ["left", "run-tests"] }, reason: "Both inputs finished." });
const joinOutput = outputOf("merge", { attempt_id: "merge.1", attempt_number: 1, max_attempts: 2, status: "succeeded", summary: "Merged", detail: "Merged detail", delegate: agentOutput.latest_attempt.delegate });

test("Causes, exit code, signal, policies and lineage ids appear only under Details", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=graph", {
			...baseFixtures(),
			[LIVE]: liveOf([...baseNodes(), joinNode()]),
			[OUTPUT("merge")]: joinOutput,
		});
		const { T } = app.context.FactoryViewerSafe;
		const textOutsideDetails = (node: FakeElement): string => {
			// Only the two evidence disclosures count as "under Details"; an attempt's own (answer) disclosure does not hide anything.
			const label = tag(node) === "details" ? ((node.children[0] as FakeElement).getAttribute("aria-label") ?? "") : "";
			if (label.startsWith(`Details: ${T.node_evidence}`) || label.startsWith(`Details: ${T.attempt_evidence}`)) return "";
			return (node.children as any[]).map((c) => (c instanceof Object && "children" in c ? textOutsideDetails(c as FakeElement) : (c.textContent ?? ""))).join(" ");
		};
		const inspect = async (nodeId: string, evidenceLabels: string[], values: string[]) => {
			await select(app, nodeId);
			const outside = textOutsideDetails(panelBody(app)).replace(/\s+/g, " ");
			const inside = (panelBody(app).querySelectorAll("details") as FakeElement[]).map(text).join(" | ");
			for (const label of evidenceLabels) {
				assert.ok(inside.includes(label), `${nodeId}: Details holds "${label}"`);
				assert.ok(!outside.includes(label), `${nodeId}: "${label}" stays out of the answer (${outside})`);
			}
			for (const value of values) {
				assert.ok(inside.includes(value), `${nodeId}: Details holds ${value}`);
				assert.ok(!outside.includes(value), `${nodeId}: ${value} stays out of the answer (${outside})`);
			}
		};
		// The fetched report's own facts (exit code, signal, posture, session) must also be out of the attempt body itself.
		for (const [nodeId, values] of [["run-tests", ["Exit code", "Signal", "7", "SIGTERM"]], ["merge", ["Permission posture", "bypass", "sess-1", "CLI version"]]] as const) {
			await select(app, nodeId);
			const rest = textOutsideDetails(panelBody(app)).replace(/\s+/g, " ");
			for (const v of values) assert.ok(!rest.includes(v), `${nodeId}: "${v}" from the fetched output is not beside the answer (${rest})`);
		}
		await inspect("run-tests", [T.exit_code, T.signal, T.node_blocker_failure_causes, T.attempt_id, T.instance_id, T.process_state, T.resource_state, T.view_configuration_for_in("run-tests", "v3")], ["7", "SIGTERM", "Upstream broke", "run-tests.1", "inst-9"]);
		await inspect("merge", [T.join_policy, T.permission_posture, T.cli_version, T.session_id, T.attempt_id], ["all_success", "bypass", "merge.1"]);
		await inspect("left", [T.attempt_id, T.permission_posture], ["left.1", "inst-7"]);

		// What stays beside the answer: the unbounded-effects warning pill is not hidden under Details.
		await select(app, "merge");
		const outputSection = (panelBody(app).children as FakeElement[]).find((c) => tag(c) === "section")!;
		assert.ok(text(outputSection).includes(T.unbounded_external_effects), "the bypass warning stays visible beside the output");
		// The command streams stay in the full output, in front of Details.
		await select(app, "run-tests");
		const cmdOutput = (panelBody(app).children as FakeElement[]).find((c) => tag(c) === "section")!;
		assert.ok(text(cmdOutput).includes("stdout words") && text(cmdOutput).includes("stderr words"));
		app.dispose();
	});
});

test("The node Details disclosure keeps its open state across a poll, and a Details the operator closed stays closed", async (t) => {
	await withViewer(t, async (boot) => {
		let snapshot: any = liveOf(baseNodes());
		const app = await boot("?factory=fac_1&view=graph", { ...baseFixtures(), [LIVE]: async () => jsonResp(200, snapshot) });
		await select(app, "run-tests");
		const details = nodeDetails(app);
		assert.equal(details.hasAttribute("open"), false, "healthy node: closed by default");
		details.open = true;
		details.setAttribute("open", "");
		const timestamps = (details.querySelectorAll("details") as FakeElement[]).find((d) => text(d.children[0] as FakeElement).includes("Optional attempt timestamps"))!;
		timestamps.open = true;
		timestamps.setAttribute("open", "");
		const outputsBefore = app.requested.filter((u) => u.includes("/output")).length;

		snapshot = liveOf(baseNodes(), { checked_at: "2026-12-21T12:14:24Z" });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(nodeDetails(app), details, "the same Details element after a poll");
		assert.equal(details.hasAttribute("open"), true, "open stays open");
		assert.equal(timestamps.hasAttribute("open"), true, "the nested timestamps disclosure stays open too");
		assert.equal(app.requested.filter((u) => u.includes("/output")).length, outputsBefore, "a poll that changes nothing about the node does not re-read its Attempt output");

		details.open = false;
		details.removeAttribute("open");
		snapshot = liveOf(baseNodes(), { checked_at: "2026-12-21T12:14:26Z" });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(details.hasAttribute("open"), false, "closed stays closed");
		app.dispose();
	});
});

test("Details opens by itself for unverified identity, unavailable Attempt output evidence, or a bound version that differs from the current one", async (t) => {
	await withViewer(t, async (boot) => {
		// Unverified attempt identity.
		const unverified = graphNode("left", "agent", "running", { ...agentAttempt({ completed_at: undefined, status: "running" }), attempt_id: { absence: "evidence unavailable", explanation: "Identity unverified." } });
		let app = await boot("?factory=fac_1&view=graph", { [LIVE]: liveOf([unverified]), [OUTPUT("left")]: noResultOutput });
		await select(app, "left");
		assert.equal(nodeDetails(app).hasAttribute("open"), true, "unverified attempt identity opens Details");
		app.dispose();

		// A damaged attempt in the fetched output opens Details once the output arrives (not before).
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => { release = resolve; });
		app = await boot("?factory=fac_1&view=graph", {
			[LIVE]: liveOf(baseNodes()),
			[OUTPUT("left")]: async () => { await gate; return jsonResp(200, outputOf("left", { attempt_id: "left.1", attempt_number: 1, max_attempts: 2, status: "failed", evidence: "unavailable", absence: "evidence unavailable", explanation: "Result record is damaged.", causes: { items: [{ node_id: "up", state: "failed", reason: "Upstream broke" }], total_count: 1, omitted_count: 0 } })); },
		});
		await select(app, "left");
		assert.equal(nodeDetails(app).hasAttribute("open"), false, "nothing is wrong yet");
		release();
		await flushMicrotasks();
		assert.equal(nodeDetails(app).hasAttribute("open"), true, "unavailable output evidence opens the node Details");
		const attemptDetails = (nodeDetails(app).parentNode as FakeElement).querySelectorAll("details").find((d) => text(d.children[0] as FakeElement) === "Details" && d !== nodeDetails(app));
		assert.ok(attemptDetails && attemptDetails.hasAttribute("open"), "and the attempt's own evidence Details");
		app.dispose();

		// A bound version that differs from the current version.
		app = await boot("?factory=fac_1&view=graph", { [LIVE]: liveOf(baseNodes(), { current_version: "v4" }), [OUTPUT("left")]: agentOutput });
		await select(app, "left");
		assert.equal(nodeDetails(app).hasAttribute("open"), true, "bound version mismatch opens Details");
		app.dispose();

		// Healthy: closed, including the attempt evidence Details.
		app = await boot("?factory=fac_1&view=graph", { ...baseFixtures() });
		await select(app, "left");
		assert.equal(nodeDetails(app).hasAttribute("open"), false);
		const nested = (panelBody(app).children as FakeElement[]).find((c) => tag(c) === "section")!.querySelectorAll("details").filter((d) => text(d.children[0] as FakeElement) === "Details");
		assert.ok(nested.length >= 1 && nested.every((d) => !d.hasAttribute("open")), "attempt evidence Details closed for a healthy attempt");
		app.dispose();
	});
});

/* ---------- Slice (d): node durations on the graph, ticking in place ---------- */

const metaLine = (app: Booted, id: string) => nodeG(app, id).querySelectorAll("text").find((x) => x.getAttribute("class") === "node-meta-line")!;
const durationNodes = () => [
	graphNode("done", "agent", "succeeded", { attempt_id: "done.1", attempt_number: 1, max_attempts: 1, started_at: t0(0), completed_at: t0(2, 10), status: "succeeded" }),
	graphNode("busy", "agent", "running", { attempt_id: "busy.1", attempt_number: 1, max_attempts: 1, started_at: t0(11, 35), status: "running" }),
	graphNode("fast", "command", "succeeded", { attempt_id: "fast.1", attempt_number: 1, max_attempts: 1, started_at: t0(5), completed_at: t0(5), status: "succeeded" }),
	graphNode("unborn", "agent", "pending"),
	graphNode("noend", "agent", "failed", { attempt_id: "noend.1", attempt_number: 1, max_attempts: 1, started_at: t0(3), status: "failed" }),
	graphNode("nostart", "agent", "succeeded", { attempt_id: "nostart.1", attempt_number: 1, max_attempts: 1, completed_at: t0(3), status: "succeeded" }),
	graphNode("backwards", "agent", "succeeded", { attempt_id: "backwards.1", attempt_number: 1, max_attempts: 1, started_at: t0(9), completed_at: t0(4), status: "succeeded" }),
	graphNode("looped", "agent", "running", { attempt_id: "looped.2", attempt_number: 2, max_attempts: 3, started_at: t0(13, 0), status: "running", loop: { attempt: 2, max_attempts: 3, parked: false, finalized: false } }),
];

test("Each graph node shows how long it ran; nodes with nothing recorded show nothing misleading", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=graph", { [LIVE]: liveOf(durationNodes()) });
		const metas = Object.fromEntries(durationNodes().map((n) => [n.id, text(metaLine(app, n.id))]));
		assert.deepEqual(metas, {
			done: "agent · 2m 10s",
			busy: "agent · 2m 47s",
			fast: "command · under 1s",
			unborn: "agent",
			noend: "agent",
			nostart: "agent",
			backwards: "agent",
			looped: "agent · attempt 2/3 · 1m 22s",
		});
		for (const [id, line] of Object.entries(metas)) assert.doesNotMatch(line, /NaN|undefined|null|Infinity|-\d|(^|\s)0s/, `${id}: ${line}`);
		assert.match(nodeG(app, "done").getAttribute("aria-label")!, /Duration 2m 10s/, "the accessible name carries the duration");
		assert.doesNotMatch(nodeG(app, "unborn").getAttribute("aria-label")!, /Duration/);
		app.dispose();
	});
});

test("A running node's elapsed time ticks in place and never runs backwards, whatever the clock does", async (t) => {
	await withViewer(t, async (boot) => {
		let snapshot: any = liveOf(durationNodes());
		const app = await boot("?factory=fac_1&view=graph", { [LIVE]: async () => jsonResp(200, snapshot), [OUTPUT("busy")]: outputOf("busy", { attempt_id: "busy.1", attempt_number: 1, status: "running", evidence: "not applicable", absence: "not applicable", explanation: "Recorded when the attempt finishes." }) });
		const g = nodeG(app, "busy");
		const meta = metaLine(app, "busy");
		await select(app, "busy");
		const durationDd = (panelBody(app).children as FakeElement[]).find((c) => tag(c) === "dl")!.querySelectorAll("dd")[0];
		assert.equal(text(durationDd), "2m 47s so far");
		const nodeCount = collectAllElements(app.content).length;
		const outputReads = () => app.requested.filter((u) => u.includes("/output")).length;
		const reads = outputReads();

		const tick = async (checkedAt: string) => {
			snapshot = liveOf(durationNodes(), { checked_at: checkedAt });
			app.fireTimers();
			await flushMicrotasks();
		};
		await tick("2026-12-21T12:14:30Z");
		assert.equal(text(metaLine(app, "busy")), "agent · 2m 55s", "time moves on");
		assert.equal(metaLine(app, "busy"), meta, "the text element is patched in place");
		assert.equal(nodeG(app, "busy"), g, "the node element is not rebuilt");
		assert.equal(text(durationDd), "2m 55s so far", "the panel's duration ticks too");
		assert.equal(panelBody(app).querySelectorAll("dd")[0], durationDd, "the panel row is patched in place");
		assert.equal(collectAllElements(app.content).length, nodeCount, "no elements were added or removed");

		await tick("2026-12-21T12:14:30Z");
		assert.equal(text(metaLine(app, "busy")), "agent · 2m 55s", "a clock that does not advance keeps the value");
		await tick("2026-12-21T12:12:00Z");
		assert.equal(text(metaLine(app, "busy")), "agent · 2m 55s", "a clock that steps back never lowers it");
		assert.equal(text(durationDd), "2m 55s so far");
		await tick("2026-12-21T13:14:22Z");
		assert.equal(text(metaLine(app, "busy")), "agent · 1h 2m", "a clock that jumps forward is followed");
		await tick("2026-12-21T12:30:00Z");
		assert.equal(text(metaLine(app, "busy")), "agent · 1h 2m", "and a later step back still never lowers it");

		// The node finishes: its recorded start and end give the final duration.
		const finished = durationNodes().map((n) => n.id === "busy" ? graphNode("busy", "agent", "succeeded", { attempt_id: "busy.1", attempt_number: 1, max_attempts: 1, started_at: t0(11, 35), completed_at: t0(13, 5), status: "succeeded" }) : n);
		snapshot = liveOf(finished, { checked_at: "2026-12-21T13:20:00Z" });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(text(metaLine(app, "busy")), "agent · 1m 30s");
		assert.equal(text(durationDd), "1m 30s", "a finished node no longer says 'so far'");
		assert.ok(outputReads() >= reads, "(a finished node reads its output once, as before)");
		app.dispose();
	});
});

test("Elapsed-time ticks do not add requests: Attempt output is read on selection and on completion only", async (t) => {
	await withViewer(t, async (boot) => {
		let snapshot: any = liveOf(durationNodes());
		const app = await boot("?factory=fac_1&view=graph", { [LIVE]: async () => jsonResp(200, snapshot), [OUTPUT("busy")]: outputOf("busy", { attempt_id: "busy.1", attempt_number: 1, status: "running", evidence: "not applicable", absence: "not applicable", explanation: "Recorded when the attempt finishes." }) });
		await select(app, "busy");
		const outputs = () => app.requested.filter((u) => u.includes("/output")).length;
		assert.equal(outputs(), 1, "one read on selection");
		for (const sec of ["26", "28", "30", "32"]) {
			snapshot = liveOf(durationNodes(), { checked_at: `2026-12-21T12:14:${sec}Z` });
			app.fireTimers();
			await flushMicrotasks();
		}
		assert.equal(outputs(), 1, "ticking the elapsed time never re-reads the Attempt output");
		assert.equal(app.requested.filter((u) => u.includes("/live")).length, 5, "one live read per tick and nothing else was polled");
		app.dispose();
	});
});

/* ---------- Slice (e): the node status key ---------- */

const luminance = (hex: string) => {
	const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
};
/* The colours the graph really paints with: style.css rules for `.graph-node.status-<key> rect.node-box`, over the plain node rule. */
const nodeColours = (css: string, key: string) => {
	const rule = (selector: string) => {
		for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
			if (m[1].split(",").map((s) => s.trim()).includes(selector)) return m[2];
		}
		return "";
	};
	const pick = (body: string, prop: string) => new RegExp(`(?:^|[;\\s])${prop}:\\s*(#[0-9a-fA-F]{6})`).exec(body)?.[1];
	const plain = rule(".graph-node rect.node-box");
	const specific = rule(`.graph-node.status-${key} rect.node-box`);
	return { fill: pick(specific, "fill") ?? pick(plain, "fill")!, stroke: pick(specific, "stroke") ?? pick(plain, "stroke")!, dashed: /stroke-dasharray/.test(specific) };
};

test("The legend lists every node status with its colour and its symbol and word, and the colours pass contrast", async (t) => {
	await withViewer(t, async (boot, assets) => {
		const app = await boot("?factory=fac_1&view=graph", { [LIVE]: liveOf(baseNodes()) });
		const S = app.context.FactoryViewerSafe;
		const key = app.content.querySelectorAll("h4").find((h) => text(h) === "Node status key")!;
		assert.ok(key, "the key has a real heading");
		const section = key.parentNode as FakeElement;
		const items = section.querySelectorAll("li");
		// Every status a node can have (outcomes.ts EXECUTION_STATES) is listed once.
		const statuses = [...EXECUTION_STATES];
		assert.equal(items.length, statuses.length, "the key has exactly one entry per status the server can report");
		for (const status of statuses) {
			const meta = S.resolveStatusMeta(status);
			const item = items.find((li) => text(li) === `${meta.symbol} ${meta.label}`);
			assert.ok(item, `${status} is listed with its symbol and word (${items.map(text).join(" | ")})`);
			const swatch = item!.querySelectorAll("g")[0];
			assert.ok(swatch.getAttribute("class")!.split(" ").includes(`status-${status}`), `${status}: the swatch is drawn with the node's own status class`);
			assert.equal(item!.querySelectorAll("svg")[0].getAttribute("aria-hidden"), "true", "the swatch is decoration; the symbol and word carry the meaning");
		}
		assert.equal(new Set(items.map(text)).size, statuses.length, "every symbol-and-word pair is distinct");

		// Colours: node text on its fill, and outline against both the graph background and the white card.
		const css = assets.cssCode;
		const page = "#fafafa";
		const card = "#ffffff";
		const nodeText = /\.graph-node text\s*\{[^}]*fill:\s*(#[0-9a-f]{6})/i.exec(css)![1];
		const metaText = /\.node-meta-line\s*\{[^}]*fill:\s*(#[0-9a-f]{6})/i.exec(css)![1];
		const legendText = "#424242"; // .grey-text.text-darken-3 in the vendored Materialize
		assert.ok(contrast(legendText, card) >= 4.5, "legend note text on the card");
		const ratios: Record<string, string> = {};
		for (const status of statuses) {
			const { fill, stroke } = nodeColours(css, status);
			assert.ok(fill && stroke, `${status}: colours read from style.css`);
			const row = { text: contrast(nodeText, fill), meta: contrast(metaText, fill), outlineOnPage: contrast(stroke, page), outlineOnCard: contrast(stroke, card), outlineOnFill: contrast(stroke, fill) };
			assert.ok(row.text >= 4.5 && row.meta >= 4.5, `${status}: text on node fill ${JSON.stringify(row)}`);
			assert.ok(row.outlineOnPage >= 3 && row.outlineOnCard >= 3 && row.outlineOnFill >= 3, `${status}: outline is a 3:1 non-text boundary ${JSON.stringify(row)}`);
			ratios[status] = `${row.text.toFixed(2)} / ${Math.min(row.outlineOnPage, row.outlineOnCard, row.outlineOnFill).toFixed(2)}`;
		}
		t.diagnostic(`node text / weakest outline contrast per status: ${JSON.stringify(ratios)}`);

		// Colour is never the only cue: statuses that share an outline colour differ by symbol, word or dash.
		const byLook = new Map<string, string[]>();
		for (const status of statuses) {
			const c = nodeColours(css, status);
			const look = `${c.fill}|${c.stroke}|${c.dashed}`;
			byLook.set(look, [...(byLook.get(look) ?? []), status]);
		}
		for (const group of byLook.values()) {
			const words = new Set(group.map((s) => S.resolveStatusMeta(s).label));
			assert.equal(words.size, group.length, `statuses that look alike (${group.join(", ")}) differ in their word`);
		}
		app.dispose();
	});
});

test("No dark mode exists for the viewer: the legend has no colour scheme to check", async (t) => {
	await withViewer(t, async (_boot, assets) => {
		assert.doesNotMatch(assets.cssCode, /prefers-color-scheme/, "the viewer has no dark mode, so dark contrast does not apply");
	});
});

/* ---------- Continuity: open disclosures and keyboard focus survive a poll that rebuilds an attempt body ---------- */

test("An open attempt Details and the focus on its summary survive a poll that re-reads the Attempt output", async (t) => {
	await withViewer(t, async (boot) => {
		let live: any = liveOf(baseNodes());
		let output: any = agentOutput;
		const app = await boot("?factory=fac_1&view=graph", { ...baseFixtures(), [LIVE]: async () => jsonResp(200, live), [OUTPUT("left")]: async () => jsonResp(200, output) });
		await select(app, "left");
		const attemptEvidence = () => (panelBody(app).children as FakeElement[]).find((c) => tag(c) === "section")!.querySelectorAll("details").find((d) => text(d.children[0] as FakeElement) === "Details")!;
		const summaryBefore = attemptEvidence().children[0] as FakeElement;
		attemptEvidence().open = true;
		attemptEvidence().setAttribute("open", "");
		summaryBefore.focus();
		assert.equal(app.fakeDocument.activeElement, summaryBefore);
		const svg = app.content.querySelectorAll("svg")[0];
		const nodeBefore = nodeG(app, "left");
		const panelBefore = panelOf(app);
		const detailsBefore = nodeDetails(app);
		const reads = app.requested.filter((u) => u.includes("/output")).length;

		// The attempt's completion time moves: the output is re-read once and the attempt body is rebuilt with new content.
		live = liveOf([graphNode("left", "agent", "succeeded", agentAttempt({ completed_at: t0(2, 20) })), ...baseNodes().slice(1)], { checked_at: "2026-12-21T12:14:24Z" });
		output = outputOf("left", { ...agentOutput.latest_attempt, summary: "A different summary", delegate: { ...agentOutput.latest_attempt.delegate, session_id: "sess-2" } });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(app.requested.filter((u) => u.includes("/output")).length, reads + 1, "one re-read, no more");
		assert.ok(text(panelBody(app)).includes("sess-2"), "the attempt body was rebuilt with the new report");
		assert.equal(attemptEvidence().hasAttribute("open"), true, "the open attempt Details stays open");
		assert.equal(app.fakeDocument.activeElement, attemptEvidence().children[0], "keyboard focus returns to the attempt Details summary");
		assert.equal(app.content.querySelectorAll("svg")[0], svg, "the graph is not rebuilt");
		assert.equal(nodeG(app, "left"), nodeBefore, "the node is not rebuilt");
		assert.equal(panelOf(app), panelBefore, "the panel is not rebuilt");
		assert.equal(nodeDetails(app), detailsBefore, "the node Details is not rebuilt");
		app.dispose();
	});
});

/* ---------- Review round 1 ---------- */

test("The elapsed-time row stays out of the polite live region, and a running node's name carries no ticking time", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=graph", { [LIVE]: liveOf(durationNodes()), [OUTPUT("busy")]: outputOf("busy", { attempt_id: "busy.1", attempt_number: 1, status: "running", evidence: "not applicable", absence: "not applicable", explanation: "Recorded when the attempt finishes." }) });
		await select(app, "busy");
		const panel = panelOf(app);
		assert.equal(panel.getAttribute("aria-live"), "polite");
		const durationDd = panelBody(app).querySelectorAll("dd")[0];
		let n: any = durationDd;
		let live = "";
		while (n && n !== panel) { const v = n.getAttribute?.("aria-live"); if (v) { live = v; break; } n = n.parentNode; }
		assert.equal(live, "off", "the nearest live region around the duration row is off");
		assert.doesNotMatch(nodeG(app, "busy").getAttribute("aria-label")!, /Duration/, "a running node's accessible name has no ticking time");
		assert.match(nodeG(app, "done").getAttribute("aria-label")!, /Duration 2m 10s/, "a finished node's name keeps its fixed duration");
		app.dispose();
	});
});

test("An Uncertain (needs_attention) node opens its Details when the trouble first appears and the operator's choice then survives polls", async (t) => {
	await withViewer(t, async (boot) => {
		const mk = (status: string, extra: Record<string, unknown> = {}) => liveOf([graphNode("left", "agent", status, agentAttempt({ status, completed_at: undefined })), ...baseNodes().slice(1)], extra);
		let snapshot: any = mk("running");
		const app = await boot("?factory=fac_1&view=graph", { ...baseFixtures(), [LIVE]: async () => jsonResp(200, snapshot) });
		await select(app, "left");
		const details = nodeDetails(app);
		assert.equal(details.hasAttribute("open"), false, "running: closed");
		snapshot = mk("needs_attention", { checked_at: "2026-12-21T12:14:24Z" });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(nodeDetails(app), details);
		assert.equal(details.hasAttribute("open"), true, "needs_attention opens Details by itself");
		details.open = false;
		details.removeAttribute("open");
		snapshot = mk("needs_attention", { checked_at: "2026-12-21T12:14:26Z" });
		app.fireTimers();
		await flushMicrotasks();
		assert.equal(details.hasAttribute("open"), false, "a Details the operator closed stays closed while the trouble persists");
		app.dispose();
	});
});

test("Model or harness says 'not loaded yet' before the output arrives, 'could not be read' after a failed read, and 'not recorded' only for a loaded report without one", async (t) => {
	await withViewer(t, async (boot) => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const app = await boot("?factory=fac_1&view=graph", { ...baseFixtures(), [OUTPUT("left")]: async () => { await gate; return jsonResp(200, outputOf("left", { attempt_id: "left.1", attempt_number: 1, status: "succeeded", summary: "x" })); }, [OUTPUT("later")]: () => jsonResp(503, { error: "no" }) });
		const model = () => panelBody(app).querySelectorAll("dd")[1];
		await select(app, "left");
		assert.equal(text(model()), "Not loaded yet");
		release();
		await flushMicrotasks();
		assert.equal(text(model()), "Not recorded", "loaded, and the report names no model");
		await select(app, "later");
		assert.equal(text(model()), "Could not be read", "a failed read is not 'not recorded'");
		app.dispose();
	});
});

test("HTTP 200 unavailable /output with empty attempts reports Could not be read and opens Node evidence Details", async (t) => {
	await withViewer(t, async (boot) => {
		const app = await boot("?factory=fac_1&view=graph", {
			[LIVE]: liveOf(baseNodes()),
			[OUTPUT("left")]: { factory_id: "fac_1", node_id: "left", evidence: "unavailable", absence: "evidence unavailable", explanation: "Missing output file.", attempts: [] },
		});
		await select(app, "left");
		const dds = panelBody(app).querySelectorAll("dd").map(text);
		assert.equal(dds[1], "Could not be read", "model/harness must report Could not be read, not Not recorded");
		assert.equal(nodeDetails(app).hasAttribute("open"), true, "Node evidence Details opens automatically");
		app.dispose();
	});
});

test("Graph nodeDetails opts out of the polite live region, headings never invert or skip, and next-run keeps the announcer mounted", async (t) => {
	await withViewer(t, async (boot) => {
		let runId = "run-1";
		const app = await boot("?factory=fac_1&view=graph", {
			[LIVE]: () => jsonResp(200, liveOf(baseNodes(), { run: { run_id: runId, attempt_id: `att-${runId}`, bound_version: "v3" } })),
			[OUTPUT("left")]: agentOutput,
		});
		await select(app, "left");
		assert.equal(nodeDetails(app).getAttribute("aria-live"), "off", "nodeDetails opts out of detailPanel polite live region");
		const announcerBefore = collectAllElements(app.content).find((e) => e.classList.contains("sr-only") && e.getAttribute("aria-live") === "polite")!;
		assert.ok(announcerBefore);

		// Check heading outline on Graph: no skip > +1 and no aria-level=5 -> h4 inversion inside Attempt evidence.
		const headingLevels = (root: FakeElement) => collectAllElements(root)
			.map((el) => {
				if (/^H[1-6]$/.test(el.tagName)) return { el, level: Number(el.tagName[1]), text: text(el) };
				if (el.getAttribute("role") === "heading" && el.getAttribute("aria-level")) return { el, level: Number(el.getAttribute("aria-level")), text: text(el) };
				return null;
			})
			.filter((x): x is { el: FakeElement; level: number; text: string } => x !== null);
		const outline = headingLevels(app.content);
		let prev = 2; // #view-heading is h2
		for (const h of outline) {
			assert.ok(h.level <= prev + 1, `heading skip h${prev} -> h${h.level} ("${h.text}")`);
			prev = h.level;
		}
		const attemptEv = panelBody(app).querySelectorAll("details").find((d) => d.querySelector("summary")?.getAttribute("aria-label")?.startsWith("Details: Attempt evidence"))!;
		assert.ok(attemptEv.querySelector("h6"), "Attempt evidence uses h6 under aria-level=5 attempt summary");
		assert.equal(attemptEv.querySelector("h4"), null, "Attempt evidence must not use h4 inside aria-level=5");

		// Trigger next-run: announcer node is preserved in place and populated cleanly.
		runId = "run-2";
		app.fireTimers();
		await flushMicrotasks();
		const announcerAfter = collectAllElements(app.content).find((e) => e.classList.contains("sr-only") && e.getAttribute("aria-live") === "polite")!;
		assert.equal(announcerAfter, announcerBefore, "next-run keeps the same announcer node mounted");
		assert.match(text(announcerAfter), /Switched to run run-2/);
		app.dispose();
	});
});

test("SF-1: Standard Pi agent node displays node.model from /live without a synthetic delegate object, and delegate node prefers /output harness/model", async (t) => {
	await withViewer(t, async (boot) => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const nodes = [
			graphNode("pi_worker", "agent", "succeeded", agentAttempt({ attempt_id: "pi_worker.1" }), { model: "anthropic/claude-sonnet-4" }),
			graphNode("del_worker", "delegate", "succeeded", agentAttempt({ attempt_id: "del_worker.1" })),
			graphNode("pi_fail", "agent", "failed", agentAttempt({ attempt_id: "pi_fail.1" }), { model: "openai/gpt-5" }),
		];
		const app = await boot("?factory=fac_1&view=graph", {
			[LIVE]: liveOf(nodes),
			[OUTPUT("pi_worker")]: async () => {
				await gate;
				return jsonResp(200, outputOf("pi_worker", { attempt_id: "pi_worker.1", attempt_number: 1, max_attempts: 1, status: "succeeded", summary: "Done", detail: "Pi work detail" }));
			},
			[OUTPUT("del_worker")]: outputOf("del_worker", {
				attempt_id: "del_worker.1", attempt_number: 1, max_attempts: 1, status: "succeeded", summary: "Delegated", detail: "Delegate work detail",
				delegate: { harness: "claude", cli_version: "2.1", permission_posture: "scoped", usage: { model: "opus-x" } },
			}),
			[OUTPUT("pi_fail")]: () => jsonResp(503, { error: "down" }),
		});
		const modelText = () => text(panelBody(app).querySelectorAll("dd")[1]);
		await select(app, "pi_worker");
		assert.equal(modelText(), "anthropic/claude-sonnet-4", "agent node shows node.model immediately before /output resolves");
		release();
		await flushMicrotasks();
		assert.equal(modelText(), "anthropic/claude-sonnet-4", "agent node keeps node.model after /output loads without delegate");
		await select(app, "pi_fail");
		assert.equal(modelText(), "openai/gpt-5", "agent node keeps node.model even when /output fails");
		await select(app, "del_worker");
		assert.equal(modelText(), "opus-x via claude", "delegate node uses delegate.usage.model and harness from /output");
		app.dispose();
	});
});

test("Nit 2: Non-bypass delegate leaves no empty Delegate heading in Attempt output, while bypass keeps its warning pill", async (t) => {
	await withViewer(t, async (boot) => {
		const nodes = [
			graphNode("scoped_del", "delegate", "succeeded", agentAttempt({ attempt_id: "scoped_del.1" })),
			graphNode("bypass_del", "delegate", "succeeded", agentAttempt({ attempt_id: "bypass_del.1" })),
		];
		const app = await boot("?factory=fac_1&view=graph", {
			[LIVE]: liveOf(nodes),
			[OUTPUT("scoped_del")]: outputOf("scoped_del", {
				attempt_id: "scoped_del.1", attempt_number: 1, max_attempts: 1, status: "succeeded", summary: "Scoped done", detail: "Scoped detail",
				delegate: { harness: "claude", cli_version: "2.1", permission_posture: "scoped", usage: { model: "opus-s" } },
			}),
			[OUTPUT("bypass_del")]: outputOf("bypass_del", {
				attempt_id: "bypass_del.1", attempt_number: 1, max_attempts: 1, status: "succeeded", summary: "Bypass done", detail: "Bypass detail",
				delegate: { harness: "claude", cli_version: "2.1", permission_posture: "bypass", unbounded_external_effects: true, usage: { model: "opus-b" } },
			}),
		});
		await select(app, "scoped_del");
		const scopedOut = panelBody(app).querySelectorAll("section").find((s) => s.querySelectorAll("h4").some((h) => text(h) === "Attempt output"))!;
		assert.equal(scopedOut.querySelectorAll("h6").some((h) => text(h).startsWith("Delegate")), false, "no empty Delegate heading for non-bypass delegate");
		assert.ok(text(scopedOut).includes("opus-s") || text(scopedOut).includes("claude"), "delegate metadata moved into Attempt evidence Details");
		await select(app, "bypass_del");
		const bypassOut = panelBody(app).querySelectorAll("section").find((s) => s.querySelectorAll("h4").some((h) => text(h) === "Attempt output"))!;
		assert.equal(bypassOut.querySelectorAll("h6").some((h) => text(h).includes("Unbounded external effects")), true, "bypass delegate keeps warning pill heading");
		app.dispose();
	});
});
