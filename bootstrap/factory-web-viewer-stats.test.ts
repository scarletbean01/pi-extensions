import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import { bootShellApp, collectAllElements, flushMicrotasks, jsonResp, type FakeElement } from "./factory-web-viewer-dom-harness.ts";

/* Ticket 06 (viewer-operator-ux): the Stats tab (tiles, charts, Evidence), driven through the served assets in the DOM harness. */

function emptyViewerDb(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "fwv-stats-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	return { root, statePath, coordinationPath };
}

const factory = { factory_id: "fac_1", name: "Alpha", current_version: "v3", management: "managed" };
const METRICS = "/api/factories/fac_1/metrics";
const text = (el: FakeElement) => el.textContent.replace(/\s+/g, " ").trim();
const tag = (el: FakeElement) => el.tagName.toLowerCase();

async function boot(t: test.TestContext, payload: unknown, search = "?factory=fac_1&view=stats", options?: { afterSafe?: (context: any) => void }) {
	const { root, statePath, coordinationPath } = emptyViewerDb(t);
	let app!: ReturnType<typeof bootShellApp>;
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then((r) => r.text()),
				fetch(`${viewer.url}/app.js`).then((r) => r.text()),
			]);
			app = bootShellApp(viewer.url, safeCode, appCode, search, async (url) => {
				if (url === "/api/factories") return jsonResp(200, [factory]);
				if (url === METRICS) return jsonResp(200, payload);
				return jsonResp(200, {});
			}, options);
			await flushMicrotasks();
		},
	);
	return app;
}

const duration = (mean: number, n: number, sample_unit = "inputs") => ({ id: "cycle_time", label: "Cycle time", available: true, value: { unit: "ms", mean_ms: mean, min_ms: 1000, max_ms: 90000, total_ms: mean * n }, sample_size: n, sample_unit, unavailable_count: 0, unavailable_by_reason: {} });
const rate = (id: string, v: number, num: number, den: number, sample_unit = "runs") => ({ id, label: id, available: true, value: v, numerator: num, denominator: den, sample_size: den, sample_unit, unavailable_count: 0, unavailable_by_reason: {} });
const noSample = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: id, available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, sample_unit: "runs", unavailable_count: 0, unavailable_by_reason: {}, ...extra });

const healthy = (extra: Record<string, unknown> = {}) => ({
	report_only: true, schema_version: 1, factory_id: "fac_1", factory_name: "Alpha", generated_at: "2026-12-21T12:00:00.000Z", speed_and_cost_withheld: false,
	outcomes: { available: true, settled_count: 5, cleared_count: 1, with_outcome_count: 4, unrecorded_count: 1, coverage_label: "5 settled, 4 with outcome", by_kind: { merged: 2, reverted: 1, abandoned: 1, "escaped-defect": 0 }, records: [{ input_id: "in_1", current: { input_id: "in_1", seq: 1, outcome: "merged", recorded_at: "2026-12-20T00:00:00.000Z" }, history_count: 1 }] },
	token_ledger: { available: true, totals: { input: 1200, cache_read: 300, cache_write: 100, output: 450 }, recorded_attempts: 7, usage_unavailable_count: 0, usage_unavailable_by_reason: {}, runs_without_evidence_count: 0, runs_without_evidence_by_reason: {}, command_nodes_skipped: 0, models: ["m1"] },
	cycle_time_series: [
		{ input_id: "in_1", settled_at: "2026-12-18T10:00:00.000Z", duration_ms: 30000 },
		{ input_id: "in_2", settled_at: "2026-12-19T10:00:00.000Z", duration_ms: 90000 },
		{ input_id: "in_3", settled_at: "2026-12-21T09:00:00.000Z", duration_ms: 45000 },
	],
	metrics: {
		queue_wait: duration(1000, 3),
		cycle_time: duration(60000, 3),
		blocked_head_time: { ...noSample("blocked_head_time"), by_kind: {} },
		exhaustion_rate: rate("exhaustion_rate", 0, 0, 5),
		operator_clearance_rate: rate("operator_clearance_rate", 0.2, 1, 5),
		first_pass_approval_rate: rate("first_pass_approval_rate", 0.75, 3, 4),
		rollbacks_per_bound_version: { ...noSample("rollbacks_per_bound_version"), by_version: {} },
		check_and_command_failure_rate: noSample("check_and_command_failure_rate"),
		human_intervention_rate: noSample("human_intervention_rate"),
	},
	...extra,
});

const noData = () => healthy({
	outcomes: { available: true, settled_count: 0, cleared_count: 0, with_outcome_count: 0, unrecorded_count: 0, coverage_label: "0 settled, 0 with outcome", by_kind: { merged: 0, reverted: 0, abandoned: 0, "escaped-defect": 0 }, records: [] },
	token_ledger: { available: false, usage_unavailable_count: 0, usage_unavailable_by_reason: {} },
	cycle_time_series: [],
	metrics: { cycle_time: noSample("cycle_time"), first_pass_approval_rate: noSample("first_pass_approval_rate") },
});

const tiles = (app: ReturnType<typeof bootShellApp>) => app.content.querySelectorAll("section").filter((s) => s.classList.contains("card") && !s.classList.contains("metrics-summary-card"));
const tileNamed = (app: ReturnType<typeof bootShellApp>, name: string) => tiles(app).find((s) => text(s.querySelector("h3")!) === name)!;
const charts = (app: ReturnType<typeof bootShellApp>) => app.content.querySelectorAll("svg");
const evidence = (app: ReturnType<typeof bootShellApp>) => app.content.querySelectorAll("details").find((d) => d.querySelector("h3") && text(d.querySelector("h3")!) === "Evidence")!;

test("Stats leads with four tiles, each a value with its denominator", async (t) => {
	const app = await boot(t, healthy());
	const headings = app.content.querySelectorAll("h3").map(text);
	for (const name of ["Inputs settled", "First-pass approval", "Typical cycle time", "Outcomes recorded"]) assert.ok(headings.includes(name), `tile "${name}"`);
	assert.match(text(tileNamed(app, "Inputs settled")), /5.*1 of 5 inputs cleared by an operator/);
	assert.match(text(tileNamed(app, "First-pass approval")), /75\.0%.*3 of 4 runs/);
	assert.match(text(tileNamed(app, "Typical cycle time")), /1\.0m.*3 inputs/);
	assert.match(text(tileNamed(app, "Outcomes recorded")), /4 of 5 settled inputs.*5 settled, 4 with outcome/);
	app.dispose();
});

test("A tile with no usable sample says No data yet and never shows a zero", async (t) => {
	const app = await boot(t, noData());
	for (const name of ["Inputs settled", "First-pass approval", "Typical cycle time", "Outcomes recorded"]) {
		const tile = text(tileNamed(app, name));
		assert.match(tile, /No data yet/, `${name}: ${tile}`);
		assert.doesNotMatch(tile, /(^|[^\d.])0(\.0)?(%| ms| s)?($|[^\d])/, `${name} shows no zero: ${tile}`);
	}
	app.dispose();
});

test("A tile whose evidence is counted unavailable says it cannot be confirmed, not zero", async (t) => {
	const app = await boot(t, healthy({
		outcomes: { available: false, error: "Outcome store unreadable", settled_count: 0, cleared_count: 0, with_outcome_count: null, unrecorded_count: null, coverage_label: "0 settled, outcome evidence unavailable", by_kind: {}, records: [] },
		metrics: { cycle_time: noSample("cycle_time", { sample_unit: "inputs", unavailable_count: 2, unavailable_by_reason: { not_settled: 2 } }), first_pass_approval_rate: noSample("first_pass_approval_rate", { unavailable_count: 1, unavailable_by_reason: { session_dir_removed: 1 } }) },
	}));
	assert.match(text(tileNamed(app, "Inputs settled")), /No data yet/, "the settled count does not depend on the outcome store");
	for (const name of ["First-pass approval", "Typical cycle time", "Outcomes recorded"]) assert.match(text(tileNamed(app, name)), /Can't confirm/, name);
	assert.equal(evidence(app).hasAttribute("open"), true, "evidence-unavailable states open Evidence");
	app.dispose();
});

test("Three charts are inline SVG with a visible heading, a text alternative and no colour-only meaning", async (t) => {
	const app = await boot(t, healthy());
	const svgs = charts(app);
	assert.equal(svgs.length, 3);
	const headings = app.content.querySelectorAll("h3").map(text);
	for (const title of ["Cycle time per input", "Outcomes", "Token split"]) assert.ok(headings.includes(title), `heading "${title}"`);
	for (const svg of svgs) {
		assert.equal(svg.getAttribute("role"), "img");
		assert.ok((svg.getAttribute("aria-label") ?? "").length > 10, "aria-label text alternative");
		assert.deepEqual(svg.children.map(tag).slice(0, 2), ["title", "desc"]);
		assert.match(svg.getAttribute("viewBox") ?? "", /^0 0 320 \d+$/);
		assert.equal(svg.getAttribute("width"), "100%", "scales with its container, no fixed pixel width");
		assert.equal(svg.hasAttribute("style"), false);
	}
	assert.match(svgs[0].getAttribute("aria-label")!, /3 inputs settled from 2026-12-18 to 2026-12-21\. Latest 45\.0s, shortest 30\.0s, longest 1\.5m\./);
	// Cycle chart: one marker per input, joined by a line.
	assert.equal(svgs[0].querySelectorAll("circle").length, 3);
	assert.equal(svgs[0].querySelectorAll("path").length, 1);
	// Outcomes and tokens: every bar is directly labelled by name and value in the SVG and again in an adjacent text list.
	for (const [i, name, value] of [[1, "Merged", "2"], [1, "Escaped defect", "0"], [1, "Unrecorded", "1"], [2, "Input", "1200"], [2, "Cache", "400"], [2, "Output", "450"]] as const) {
		const labels = svgs[i].querySelectorAll("text").map(text);
		assert.ok(labels.includes(name) && labels.includes(value), `${name} labelled in chart ${i}`);
		assert.ok(text(svgs[i].parentNode as FakeElement).includes(`${name}: ${value}`), `${name} listed beside chart ${i}`);
	}
	// Colours are presentation attributes only; no element carries a style attribute anywhere in the view.
	assert.deepEqual(collectAllElements(app.content).filter((e) => e.hasAttribute("style")).map(tag), []);
	for (const rect of svgs[1].querySelectorAll("rect").concat(svgs[2].querySelectorAll("rect"))) assert.match(rect.getAttribute("fill")!, /^#[0-9a-f]{6}$/);
	// One series over nominal categories: every bar takes the same slot-1 hue; the neutral grey marks Unrecorded only.
	assert.deepEqual([...new Set(svgs[2].querySelectorAll("rect").map((r) => r.getAttribute("fill")))], ["#257de0"]);
	assert.deepEqual(svgs[1].querySelectorAll("rect").map((r) => r.getAttribute("fill")), ["#257de0", "#257de0", "#257de0", "#757575"]);
	app.dispose();
});

test("A chart with no data shows an explicit empty state, never an empty axis", async (t) => {
	const app = await boot(t, noData());
	assert.equal(charts(app).length, 0, "no empty axes");
	const cards = ["Cycle time per input", "Outcomes", "Token split"].map((title) => app.content.querySelectorAll("section").find((s) => s.querySelector("h3") && text(s.querySelector("h3")!) === title)!);
	for (const card of cards) assert.match(text(card), /No data yet/);
	app.dispose();
});

test("Withheld speed and token figures are explained plainly in the tiles and charts", async (t) => {
	const app = await boot(t, healthy({ speed_and_cost_withheld: true, speed_and_cost_withheld_reason: "No quality metric available alongside speed and cost", token_ledger: undefined, cycle_time_series: undefined }));
	assert.match(text(tileNamed(app, "Typical cycle time")), /Withheld/);
	assert.equal(charts(app).length, 1, "only the outcomes chart is drawn");
	const content = text(app.content);
	assert.ok((content.match(/Speed and cost figures are withheld until a quality metric is available\./g) ?? []).length >= 3, "explained in the lead, the cycle chart and the token chart");
	assert.doesNotMatch(text(tileNamed(app, "Typical cycle time")), /No data yet|\b0\b/);
	app.dispose();
});

test("Evidence is one collapsed native disclosure holding every table, the CLI note and a data table per chart", async (t) => {
	const app = await boot(t, healthy());
	const details = evidence(app);
	assert.equal(tag(details), "details");
	assert.equal(details.hasAttribute("open"), false, "collapsed when nothing is unavailable");
	assert.equal(app.content.querySelectorAll("details").length, 1, "one Evidence section");
	const body = text(details);
	for (const legacy of ["Matches /factory metrics --json.", "Store-only speed metrics", "Quality metrics (store-only and run-evidence)", "Token and cache ledger", "Outcome records (separate from settlement)", "Recorded post-settlement outcomes"]) {
		assert.ok(body.includes(legacy), `Evidence keeps "${legacy}"`);
	}
	assert.ok(details.querySelector(".metrics-summary-card"), "the old tables live in Evidence");
	for (const caption of ["Data: cycle time per input", "Data: outcomes", "Data: token split"]) assert.ok(body.includes(caption), caption);
	assert.ok(body.includes("in_2") && body.includes("2026-12-19T10:00:00.000Z"), "the cycle data table lists each input");
	assert.match(body, /n=3 inputs/, "Evidence duration table names inputs");
	assert.match(body, /3\/4 runs/, "Evidence rate table names runs");
	assert.match(text(app.content), /Outcomes of 5 settled inputs\./, "outcomes chart summary names inputs");
	assert.match(text(app.content), /Tokens from 7 recorded node completions\./, "token chart summary names node completions");
	// Nothing outside Evidence holds a table.
	assert.equal(app.content.querySelectorAll("table").filter((tb) => {
		for (let n = tb.parentNode as FakeElement | null; n; n = n.parentNode as FakeElement | null) if (n === details) return false;
		return true;
	}).length, 0);
	app.dispose();
});

test("Evidence lists the unavailable reasons and opens itself for counted unavailable evidence", async (t) => {
	const payload = healthy();
	(payload.metrics as any).first_pass_approval_rate = noSample("first_pass_approval_rate", { unavailable_count: 2, unavailable_by_reason: { session_dir_removed: 2 } });
	const app = await boot(t, payload);
	const details = evidence(app);
	assert.equal(details.hasAttribute("open"), true);
	assert.ok(text(details).includes("session_dir_removed: 2"));
	app.dispose();
});

test("Unavailable metrics evidence still shows its banner and no tiles or charts", async (t) => {
	const app = await boot(t, { factory_id: "fac_1", evidence: "unavailable", explanation: "Gone" });
	assert.equal(charts(app).length, 0);
	assert.match(text(app.content), /Gone/);
	app.dispose();
});

test("Large token totals get compact on-chart labels that stay inside the viewBox, with exact figures kept in the list and Evidence", async (t) => {
	const app = await boot(t, healthy({ token_ledger: { available: true, totals: { input: 12345678, cache_read: 123456789, cache_write: 1000000, output: 999999999 }, recorded_attempts: 7, usage_unavailable_count: 0, usage_unavailable_by_reason: {}, runs_without_evidence_count: 0, runs_without_evidence_by_reason: {}, command_nodes_skipped: 0, models: [] } }));
	const svg = charts(app)[2];
	const labels = svg.querySelectorAll("text").map(text);
	for (const compact of ["12.3M", "124.5M", "1.0B"]) assert.ok(labels.includes(compact), `${compact} in ${labels.join(",")}`);
	assert.equal(labels.some((l) => /^\d{7,}$/.test(l)), false, "no raw 7+ digit label on the chart");
	const widest = 6.7;
	for (const tx of svg.querySelectorAll("text")) {
		if (tx.getAttribute("text-anchor") === "end") continue;
		assert.ok(Number(tx.getAttribute("x")) + text(tx).length * widest <= 320, `label "${text(tx)}" fits the 320 viewBox`);
	}
	assert.ok(text(svg.parentNode as FakeElement).includes("Cache: 124456789"), "exact total in the text list");
	assert.ok(text(evidence(app)).includes("124456789"), "exact total in the Evidence table");
	app.dispose();
});

test("Chart empty states agree with the tiles: counted unavailable evidence says it cannot be confirmed", async (t) => {
	const app = await boot(t, healthy({
		cycle_time_series: [],
		token_ledger: { available: false, usage_unavailable_count: 2, usage_unavailable_by_reason: { pre_ledger_version: 2 }, runs_without_evidence_count: 0, runs_without_evidence_by_reason: {} },
		metrics: { cycle_time: noSample("cycle_time", { unavailable_count: 1, unavailable_by_reason: { not_settled: 1 } }), first_pass_approval_rate: noSample("first_pass_approval_rate") },
	}));
	const card = (title: string) => app.content.querySelectorAll("section").find((s) => s.querySelector("h3") && text(s.querySelector("h3")!) === title)!;
	assert.match(text(tileNamed(app, "Typical cycle time")), /Can't confirm/);
	assert.match(text(card("Cycle time per input")), /Can't confirm this chart/);
	assert.match(text(card("Token split")), /Can't confirm this chart/);
	assert.doesNotMatch(text(card("Token split")), /No data yet/);
	app.dispose();
});

test("The page draws and lists only the latest 100 cycle-time points and says so", async (t) => {
	const series = Array.from({ length: 250 }, (_, i) => ({ input_id: `in_${i}`, settled_at: new Date(Date.UTC(2026, 0, 1) + i * 3600_000).toISOString(), duration_ms: 1000 + i }));
	const app = await boot(t, healthy({ cycle_time_series: series }));
	const svg = charts(app)[0];
	assert.equal(svg.querySelectorAll("circle").length, 100);
	assert.match(svg.getAttribute("aria-label")!, /Showing the latest 100 of 250 inputs\./);
	const body = text(evidence(app));
	assert.ok(body.includes("Showing the latest 100 of 250 inputs."));
	assert.ok(body.includes("in_249") && body.includes("in_150") && !body.includes("in_149 "), "the table lists the latest 100 only");
	assert.equal(evidence(app).querySelectorAll("table").find((tb) => text(tb).includes("Data: cycle time per input"))!.querySelectorAll("tr").length, 101, "header plus 100 rows");
	assert.match(text(tileNamed(app, "Typical cycle time")), /1\.0m.*3 inputs/, "the tile keeps the payload's own figure");
	app.dispose();
});

test("A single settled input draws its date under the point, and Inputs settled with no settled inputs says No data yet even when outcomes are unreadable", async (t) => {
	const one = await boot(t, healthy({ cycle_time_series: [{ input_id: "in_1", settled_at: "2026-12-18T10:00:00.000Z", duration_ms: 60000 }] }));
	const svg = charts(one)[0];
	const point = Number(svg.querySelectorAll("circle")[0].getAttribute("cx"));
	const dateLabel = svg.querySelectorAll("text").find((x) => text(x) === "2026-12-18")!;
	assert.equal(Number(dateLabel.getAttribute("x")), point);
	one.dispose();
	const app = await boot(t, healthy({ outcomes: { available: false, error: "x", settled_count: 0, cleared_count: 0, with_outcome_count: null, unrecorded_count: null, coverage_label: "0 settled, outcome evidence unavailable", by_kind: {}, records: [] } }));
	assert.match(text(tileNamed(app, "Inputs settled")), /No data yet/);
	assert.match(text(tileNamed(app, "Outcomes recorded")), /Can't confirm/);
	app.dispose();
});

test("An unsorted series is ordered by settlement time (ties by input id) before the latest points are kept, and compact labels round non-integers", async (t) => {
	const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T10:00:00.000Z`;
	const app = await boot(t, healthy({
		cycle_time_series: [
			{ input_id: "in_b", settled_at: day(20), duration_ms: 2000 },
			{ input_id: "in_a", settled_at: day(20), duration_ms: 3000 },
			{ input_id: "in_c", settled_at: day(18), duration_ms: 1000 },
		],
		token_ledger: { available: true, totals: { input: 1234.5678, cache_read: 0, cache_write: 0, output: 99999.95 }, recorded_attempts: 1, usage_unavailable_count: 0, usage_unavailable_by_reason: {} },
	}));
	assert.match(charts(app)[0].getAttribute("aria-label")!, /settled from 2026-12-18 to 2026-12-20\. Latest 2\.0s/, "ordered, last tie-break by input id");
	const rows = evidence(app).querySelectorAll("table").find((tb) => text(tb).includes("Data: cycle time per input"))!.querySelectorAll("tr").slice(1).map((r) => text(r).slice(0, 4));
	assert.deepEqual(rows, ["in_c", "in_a", "in_b"]);
	const labels = charts(app)[2].querySelectorAll("text").map(text);
	assert.ok(labels.includes("1235") && labels.includes("100.0K"), labels.join(","));
	app.dispose();
});

test("Negative cycle-time durations and negative outcome/token counts are rejected cleanly without corrupt SVG geometry", async (t) => {
	const day = (d: number) => `2026-12-${String(d).padStart(2, "0")}T10:00:00.000Z`;
	const mixed = await boot(t, healthy({
		cycle_time_series: [
			{ input_id: "in_neg", settled_at: day(18), duration_ms: -60000 },
			{ input_id: "in_ok", settled_at: day(19), duration_ms: 30000 },
		],
		outcomes: {
			available: true,
			settled_count: 2,
			with_outcome_count: 1,
			unrecorded_count: -5,
			coverage_label: "2 settled, 1 with outcome",
			by_kind: { merged: -3, reverted: 1 },
			records: [],
		},
		token_ledger: {
			available: true,
			totals: { input: -10, cache_read: 0, cache_write: 0, output: 100 },
			recorded_attempts: 1,
			usage_unavailable_count: 0,
			usage_unavailable_by_reason: {},
		},
	}));
	const cycleSvg = charts(mixed)[0];
	const circles = cycleSvg.querySelectorAll("circle");
	assert.equal(circles.length, 1, "negative duration point is excluded");
	const cy = Number(circles[0].getAttribute("cy"));
	assert.ok(cy >= 0 && cy <= 190, `cy=${cy} stays within SVG viewBox`);
	assert.doesNotMatch(cycleSvg.getAttribute("aria-label")!, /(?:^|[^\d])-\d+/);
	const outcomesText = text(mixed.content.querySelectorAll("section").find((s) => s.querySelector("h3") && text(s.querySelector("h3")!) === "Outcomes")!);
	assert.doesNotMatch(outcomesText, /-\d+/, "negative outcome counts are clamped to 0");
	const tokenCard = text(mixed.content.querySelectorAll("section").find((s) => s.querySelector("h3") && text(s.querySelector("h3")!) === "Token split")!);
	assert.doesNotMatch(tokenCard, /-\d+/, "negative token totals are not drawn");
	mixed.dispose();
});

test("Stats headings follow a valid hierarchy without h4 -> h3 inversions or h2 -> h4 skips", async (t) => {
	const app = await boot(t, healthy());
	const headings = collectAllElements(app.content)
		.filter((e) => /^H[1-6]$/.test(e.tagName))
		.map((e) => ({ level: Number(e.tagName[1]), text: text(e) }));
	assert.equal(headings[0].level, 3, "first heading under h2 Stats is h3");
	const evIdx = headings.findIndex((h) => h.text === "Evidence");
	assert.ok(evIdx >= 0);
	assert.equal(headings[evIdx].level, 3, "Evidence disclosure uses h3");
	const sumIdx = headings.findIndex((h) => h.text.startsWith("Metrics summary:"));
	assert.equal(headings[sumIdx].level, 4, "Metrics summary uses h4 inside h3 Evidence");
	let prev = 2;
	for (const h of headings) {
		assert.ok(h.level <= prev + 1, `heading skip h${prev} -> h${h.level} ("${h.text}")`);
		prev = h.level;
	}
	app.dispose();
});

test("SF-2 & Nit 1: Evidence summary reads Evidence and auto-opens when only token_ledger is unavailable", async (t) => {
	const healthyApp = await boot(t, healthy());
	const healthySummary = evidence(healthyApp).querySelector("summary")!;
	assert.equal(text(healthySummary), "Evidence", "collapsed summary visibly reads Evidence");
	assert.equal(healthySummary.getAttribute("aria-label"), "Evidence");
	assert.equal(evidence(healthyApp).hasAttribute("open"), false, "healthy factory keeps Evidence collapsed");
	healthyApp.dispose();

	const ledgerUnavail = await boot(t, healthy({
		token_ledger: { available: false, status: "evidence_unavailable", totals: null, recorded_attempts: 0, usage_unavailable_count: 2, usage_unavailable_by_reason: { pre_ledger_version: 2 }, runs_without_evidence_count: 0, runs_without_evidence_by_reason: {}, command_nodes_skipped: 0, models: [] },
	}));
	assert.equal(evidence(ledgerUnavail).hasAttribute("open"), true, "usage_unavailable_count > 0 opens Evidence even when metrics/outcomes are available");
	assert.match(text(ledgerUnavail.content), /Can't confirm this chart/);
	ledgerUnavail.dispose();

	const runsMissing = await boot(t, healthy({
		token_ledger: { available: false, status: "evidence_unavailable", totals: null, recorded_attempts: 0, usage_unavailable_count: 0, usage_unavailable_by_reason: {}, runs_without_evidence_count: 1, runs_without_evidence_by_reason: { session_dir_removed: 1 }, command_nodes_skipped: 0, models: [] },
	}));
	assert.equal(evidence(runsMissing).hasAttribute("open"), true, "runs_without_evidence_count > 0 opens Evidence");
	runsMissing.dispose();

	const withheld = await boot(t, healthy({
		speed_and_cost_withheld: true,
		speed_and_cost_withheld_reason: "No quality metric",
		token_ledger: { available: false, status: "evidence_unavailable", totals: null, recorded_attempts: 0, usage_unavailable_count: 2, usage_unavailable_by_reason: { pre_ledger_version: 2 }, runs_without_evidence_count: 0, runs_without_evidence_by_reason: {}, command_nodes_skipped: 0, models: [] },
	}));
	assert.equal(evidence(withheld).hasAttribute("open"), false, "withheld speed/cost does not auto-open Evidence for token_ledger alone");
	withheld.dispose();
});

test("Evidence renders hold and rollback units, Recorded node completions label, and Settled inputs hint", async (t) => {
	let metricOutcomesHint = "";
	const app = await boot(t, healthy({
		metrics: {
			...healthy().metrics,
			blocked_head_time: {
				...duration(15_000, 2, "holds"),
				id: "blocked_head_time",
				label: "Blocked-head time",
				by_kind: {
					checkout_held: {
						...duration(15_000, 2, "holds"),
						id: "blocked_head_time.checkout_held",
						label: "Blocked head (checkout_held)",
						kind: "checkout_held",
					},
				},
			},
			rollbacks_per_bound_version: {
				id: "rollbacks_per_bound_version",
				label: "Rollbacks per bound version",
				available: true,
				status: "available",
				value: 1.5,
				total_rollbacks: 3,
				run_count: 2,
				sample_size: 2,
				sample_unit: "runs",
				unavailable_count: 0,
				unavailable_by_reason: {},
				by_version: {
					v3: {
						id: "rollbacks_per_bound_version.v3",
						label: "Rollbacks (v3)",
						available: true,
						status: "available",
						value: 1.5,
						total_rollbacks: 3,
						run_count: 2,
						sample_size: 2,
						sample_unit: "runs",
						unavailable_count: 0,
						unavailable_by_reason: {},
					},
				},
			},
		},
	}), "?factory=fac_1&view=stats", {
		afterSafe(context) {
			metricOutcomesHint = context.FactoryViewerSafe.LABELS.metricOutcomes.hint;
		},
	});
	const body = text(evidence(app));
	assert.match(body, /n=2 holds/, "Evidence duration table names holds");
	assert.match(body, /total 3, n=2 runs/, "Evidence rollback row names runs");
	assert.ok(body.includes("Recorded node completions"), "Evidence token ledger labels node completions");
	assert.ok(!body.includes("Recorded attempts"), "Evidence token ledger drops Recorded attempts label");
	assert.match(metricOutcomesHint, /^Settled inputs/, `metricOutcomes hint should say Settled inputs, got: ${metricOutcomesHint}`);
	app.dispose();
});
