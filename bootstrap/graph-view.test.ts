import test from "node:test";
import assert from "node:assert/strict";
import { renderGraph, renderGraphWithLines, type GraphTheme } from "./graph-view.ts";

const ANSI_COLOR: Record<string, string> = {
	dim: "2",
	accent: "36",
	success: "32",
	warning: "33",
	error: "31",
};

const fakeTheme: GraphTheme = {
	fg: (color, text) => `\x1b[${ANSI_COLOR[color] ?? "37"}m${text}\x1b[0m`,
};

test("renderGraph snapshot: chain in plan mode without status colours", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "chain",
			nodes: [
				{ id: "plan", inboundEdges: [] },
				{ id: "build", inboundEdges: ["plan"] },
				{ id: "check", inboundEdges: ["build"] },
			],
		},
		80,
		fakeTheme,
	);

	assert.equal(
		output,
		[
			"plan · chain · 3 nodes",
			"◌ plan ──▶ ◌ build ──▶ ◌ check",
		].join("\n"),
	);
});

test("renderGraph snapshot: team in plan mode without status colours", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "team",
			nodes: [
				{ id: "scout-a", inboundEdges: [] },
				{ id: "scout-b", inboundEdges: [] },
				{ id: "reviewer", inboundEdges: [] },
			],
		},
		80,
		fakeTheme,
	);

	assert.equal(
		output,
		[
			"plan · team · 3 nodes",
			"◌ scout-a",
			"◌ scout-b",
			"◌ reviewer",
		].join("\n"),
	);
});

test("renderGraph snapshot: narrow-width vertical fallback with truncated labels", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "chain",
			nodes: [
				{ id: "architecture-planner", inboundEdges: [] },
				{ id: "implementation-builder", inboundEdges: ["architecture-planner"] },
				{ id: "verification-reviewer", inboundEdges: ["implementation-builder"] },
			],
		},
		22,
	);

	assert.equal(
		output,
		[
			"plan · chain · 3 nodes",
			"◌ architecture-planner",
			"↓",
			"◌ implementation-buil…",
			"↓",
			"◌ verification-review…",
		].join("\n"),
	);
});

test("renderGraph vertical fallback places parallel nodes side by side and truncates", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "graph",
			nodes: [
				{ id: "scout-alpha", inboundEdges: [] },
				{ id: "scout-bravo", inboundEdges: [] },
				{ id: "integrator-final", inboundEdges: ["scout-alpha", "scout-bravo"] },
			],
		},
		24,
	);

	assert.equal(
		output,
		[
			"plan · graph · 3 nodes",
			"◌ scout-al…  ◌ scout-br…",
			"↓",
			"◌ integrator-final",
		].join("\n"),
	);
});

test("renderGraph applies height cap with +N more", () => {
	const nodes = Array.from({ length: 10 }, (_, i) => ({
		id: `worker-${i + 1}`,
		inboundEdges: [],
	}));
	const output = renderGraph(
		{
			mode: "plan",
			topology: "team",
			maxHeight: 5,
			nodes,
		},
		80,
	);

	assert.equal(
		output,
		[
			"plan · team · 10 nodes",
			"◌ worker-1",
			"◌ worker-2",
			"◌ worker-3",
			"+7 more",
		].join("\n"),
	);
});

test("renderGraph live mode renders status glyphs, colours, elapsed time, loops, and footer", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-3f9a",
			topology: "chain",
			outcome: "running",
			elapsedMs: 134_000,
			pendingCount: 1,
			errorCount: 0,
			nodes: [
				{ id: "build", inboundEdges: [], state: "succeeded", loop: { attempt: 2, maxAttempts: 3, lastVerdict: "reject" } },
				{ id: "review", inboundEdges: ["build"], state: "running", elapsedMs: 15_000, edgeStates: { build: "fired" } },
			],
		},
		80,
		fakeTheme,
	);

	assert.equal(
		output,
		[
			"\x1b[36m●\x1b[0m run r-3f9a · chain · 2 nodes · running · 02:14",
			"\x1b[32m✓\x1b[0m build \x1b[32m──▶\x1b[0m \x1b[36m●\x1b[0m review 00:15",
			"\x1b[2m↺ 2/3 (reject)\x1b[0m",
			"1 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph layout is deterministic and orders parallel lanes via barycenter", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "graph",
			nodes: [
				{ id: "a", inboundEdges: [] },
				{ id: "b", inboundEdges: ["a"] },
				{ id: "c", inboundEdges: ["a"] },
				{ id: "d", inboundEdges: ["b", "c"] },
			],
		},
		80,
	);

	assert.equal(
		output,
		[
			"plan · graph · 4 nodes",
			"◌ a ──┬──▶ ◌ b ──┬──▶ ◌ d",
			"      └──▶ ◌ c ──┘",
		].join("\n"),
	);
});

test("renderGraph snapshot: skip-level edge draws a->c bypass", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "graph",
			nodes: [
				{ id: "a", inboundEdges: [] },
				{ id: "b", inboundEdges: ["a"] },
				{ id: "c", inboundEdges: ["b", "a"] },
			],
		},
		80,
	);

	assert.equal(
		output,
		[
			"plan · graph · 3 nodes",
			"◌ a ──┬──▶ ◌ b ──┬──▶ ◌ c",
			"      └──────────┘",
		].join("\n"),
	);
});

test("renderGraph snapshot: parallel chains with a join (a->c, b->d, c,d->e)", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "graph",
			nodes: [
				{ id: "a", inboundEdges: [] },
				{ id: "b", inboundEdges: [] },
				{ id: "c", inboundEdges: ["a"] },
				{ id: "d", inboundEdges: ["b"] },
				{ id: "e", inboundEdges: ["c", "d"] },
			],
		},
		80,
	);

	assert.equal(
		output,
		[
			"plan · graph · 5 nodes",
			"◌ a ──▶ ◌ c ──┬──▶ ◌ e",
			"◌ b ──▶ ◌ d ──┘",
		].join("\n"),
	);
});

test("renderGraph snapshot: asymmetric bipartite a->c, a->d, b->d draws only real edges", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "graph",
			nodes: [
				{ id: "a", inboundEdges: [] },
				{ id: "b", inboundEdges: [] },
				{ id: "c", inboundEdges: ["a"] },
				{ id: "d", inboundEdges: ["a", "b"] },
			],
		},
		80,
	);

	assert.equal(
		output,
		[
			"plan · graph · 4 nodes",
			"◌ a ──┬──────▶ ◌ c",
			"      └───┐",
			"◌ b ──────┴──▶ ◌ d",
		].join("\n"),
	);
});

test("renderGraph snapshot: vertical fallback with explicit edge annotations plus height cap counts hidden nodes", () => {
	const output = renderGraph(
		{
			mode: "plan",
			topology: "graph",
			maxHeight: 4,
			nodes: [
				{ id: "a", inboundEdges: [] },
				{ id: "b", inboundEdges: [] },
				{ id: "c", inboundEdges: ["a"] },
				{ id: "d", inboundEdges: ["a", "b"] },
				{ id: "e", inboundEdges: ["c", "d"] },
			],
		},
		18,
	);

	assert.equal(
		output,
		[
			"plan · graph · 5 …",
			"◌ a  ◌ b",
			"↓ a→c,d · b→d",
			"+3 more",
		].join("\n"),
	);
});

test("renderGraph snapshot: maxHeight 1 yields valid header-only output within cap", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-1",
			topology: "chain",
			outcome: "running",
			pendingCount: 2,
			errorCount: 1,
			maxHeight: 1,
			nodes: [
				{ id: "a", inboundEdges: [], state: "running" },
				{ id: "b", inboundEdges: ["a"], state: "pending" },
			],
		},
		80,
	);

	assert.equal(output, "● run r-1 · chain · 2 nodes · running");
});

test("renderGraph snapshot: live mode footer survives truncation and +N more counts hidden nodes", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-9",
			topology: "team",
			outcome: "running",
			elapsedMs: 65_000,
			pendingCount: 3,
			errorCount: 1,
			maxHeight: 5,
			nodes: [
				{ id: "n1", inboundEdges: [], state: "succeeded" },
				{ id: "n2", inboundEdges: [], state: "running", elapsedMs: 12_000 },
				{ id: "n3", inboundEdges: [], state: "pending" },
				{ id: "n4", inboundEdges: [], state: "pending" },
				{ id: "n5", inboundEdges: [], state: "failed" },
			],
		},
		80,
		fakeTheme,
	);

	assert.equal(
		output,
		[
			"\x1b[36m●\x1b[0m run r-9 · team · 5 nodes · running · 01:05",
			"\x1b[32m✓\x1b[0m n1",
			"\x1b[36m●\x1b[0m n2 00:12",
			"+3 more",
			"3 pending · \x1b[31m1 error\x1b[0m · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph snapshot: live diamond shows per-edge fired/pending/dead states on fan-out and waiting/blocked join", () => {
	const waitingJoin = renderGraph(
		{
			mode: "live",
			runId: "r-dia1",
			topology: "graph",
			outcome: "running",
			elapsedMs: 42_000,
			pendingCount: 2,
			errorCount: 0,
			nodes: [
				{ id: "root", inboundEdges: [], state: "succeeded" },
				{ id: "left", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
				{ id: "right", inboundEdges: ["root"], state: "running", elapsedMs: 10_000, edgeStates: { root: "fired" } },
				{ id: "merge", inboundEdges: ["left", "right"], state: "waiting", edgeStates: { left: "fired", right: "pending" } },
			],
		},
		100,
		fakeTheme,
	);

	assert.equal(
		waitingJoin,
		[
			"\x1b[36m●\x1b[0m run r-dia1 · graph · 4 nodes · running · 00:42",
			"\x1b[32m✓\x1b[0m root \x1b[32m──\x1b[0m┬\x1b[32m──▶\x1b[0m \x1b[32m✓\x1b[0m left        \x1b[32m──\x1b[0m┬\x1b[2m╌╌▶\x1b[0m \x1b[2m◌\x1b[0m merge",
			"         └\x1b[32m──▶\x1b[0m \x1b[36m●\x1b[0m right 00:10 \x1b[2m╌╌\x1b[0m┘",
			"2 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);

	const blockedJoin = renderGraph(
		{
			mode: "live",
			runId: "r-dia2",
			topology: "graph",
			outcome: "failed",
			elapsedMs: 45_000,
			pendingCount: 0,
			errorCount: 1,
			nodes: [
				{ id: "root", inboundEdges: [], state: "succeeded" },
				{ id: "left", inboundEdges: ["root"], state: "failed", edgeStates: { root: "fired" } },
				{ id: "right", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
				{ id: "merge", inboundEdges: ["left", "right"], state: "blocked", edgeStates: { left: "dead", right: "fired" } },
			],
		},
		100,
		fakeTheme,
	);

	assert.equal(
		blockedJoin,
		[
			"\x1b[31m✗\x1b[0m run r-dia2 · graph · 4 nodes · failed · 00:45",
			"\x1b[32m✓\x1b[0m root \x1b[32m──\x1b[0m┬\x1b[32m──▶\x1b[0m \x1b[31m✗\x1b[0m left  \x1b[31m─✗\x1b[0m┬\x1b[31m─✗▶\x1b[0m \x1b[33m⊘\x1b[0m merge",
			"         └\x1b[32m──▶\x1b[0m \x1b[32m✓\x1b[0m right \x1b[32m──\x1b[0m┘",
			"0 pending · \x1b[31m1 error\x1b[0m · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph snapshot: live parallel chains with a join show which branch the join waits on", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-par",
			topology: "graph",
			outcome: "running",
			elapsedMs: 30_000,
			pendingCount: 2,
			errorCount: 0,
			nodes: [
				{ id: "a", inboundEdges: [], state: "succeeded" },
				{ id: "b", inboundEdges: [], state: "succeeded" },
				{ id: "c", inboundEdges: ["a"], state: "succeeded", edgeStates: { a: "fired" } },
				{ id: "d", inboundEdges: ["b"], state: "running", elapsedMs: 5_000, edgeStates: { b: "fired" } },
				{ id: "e", inboundEdges: ["c", "d"], state: "waiting", edgeStates: { c: "fired", d: "pending" } },
			],
		},
		100,
		fakeTheme,
	);

	assert.equal(
		output,
		[
			"\x1b[36m●\x1b[0m run r-par · graph · 5 nodes · running · 00:30",
			"\x1b[32m✓\x1b[0m a \x1b[32m──▶\x1b[0m \x1b[32m✓\x1b[0m c       \x1b[32m──\x1b[0m┬\x1b[2m╌╌▶\x1b[0m \x1b[2m◌\x1b[0m e",
			"\x1b[32m✓\x1b[0m b \x1b[32m──▶\x1b[0m \x1b[36m●\x1b[0m d 00:05 \x1b[2m╌╌\x1b[0m┘",
			"2 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph snapshot: live skip-level edge shows fired bypass and dead direct edge", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-skip",
			topology: "graph",
			outcome: "failed",
			elapsedMs: 12_000,
			pendingCount: 0,
			errorCount: 1,
			nodes: [
				{ id: "a", inboundEdges: [], state: "succeeded" },
				{ id: "b", inboundEdges: ["a"], state: "failed", edgeStates: { a: "fired" } },
				{ id: "c", inboundEdges: ["b", "a"], state: "blocked", edgeStates: { b: "dead", a: "fired" } },
			],
		},
		100,
		fakeTheme,
	);

	assert.equal(
		output,
		[
			"\x1b[31m✗\x1b[0m run r-skip · graph · 3 nodes · failed · 00:12",
			"\x1b[32m✓\x1b[0m a \x1b[32m──\x1b[0m┬\x1b[32m──▶\x1b[0m \x1b[31m✗\x1b[0m b \x1b[31m─✗\x1b[0m┬\x1b[31m─✗▶\x1b[0m \x1b[33m⊘\x1b[0m c",
			"      \x1b[32m└──────────┘\x1b[0m",
			"0 pending · \x1b[31m1 error\x1b[0m · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph distinguishes blocked, skipped, and cancelled nodes without colour", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-glyphs",
			topology: "team",
			outcome: "cancelled",
			pendingCount: 0,
			errorCount: 0,
			nodes: [
				{ id: "n-blocked", inboundEdges: [], state: "blocked" },
				{ id: "n-skipped", inboundEdges: [], state: "skipped" },
				{ id: "n-cancelled", inboundEdges: [], state: "cancelled" },
			],
		},
		80,
	);

	assert.equal(
		output,
		[
			"⊗ run r-glyphs · team · 3 nodes · cancelled",
			"⊘ n-blocked",
			"↷ n-skipped",
			"⊗ n-cancelled",
			"0 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph snapshot: live mode without theme still renders fired, pending, and dead edge glyphs", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-notheme",
			topology: "graph",
			outcome: "blocked",
			pendingCount: 1,
			errorCount: 1,
			nodes: [
				{ id: "root", inboundEdges: [], state: "succeeded" },
				{ id: "left", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
				{ id: "right", inboundEdges: ["root"], state: "failed", edgeStates: { root: "fired" } },
				{ id: "extra", inboundEdges: ["root"], state: "pending", edgeStates: { root: "pending" } },
				{ id: "merge", inboundEdges: ["left", "right"], state: "blocked", edgeStates: { left: "fired", right: "dead" } },
			],
		},
		100,
	);

	assert.doesNotMatch(output, /\x1b\[/);
	assert.equal(
		output,
		[
			"⊘ run r-notheme · graph · 5 nodes · blocked",
			"✓ root ──┬──▶ ✓ left  ──┬─✗▶ ⊘ merge",
			"         ├──▶ ✗ right ─✗┘",
			"         └╌╌▶ ◌ extra",
			"1 pending · 1 error · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph snapshot: vertical fallback in live mode tags each listed edge with its state", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-narrow",
			topology: "graph",
			outcome: "running",
			pendingCount: 2,
			errorCount: 0,
			nodes: [
				{ id: "left", inboundEdges: [], state: "succeeded" },
				{ id: "right", inboundEdges: [], state: "running" },
				{ id: "merge", inboundEdges: ["left", "right"], state: "pending", edgeStates: { left: "fired", right: "pending" } },
			],
		},
		20,
	);

	assert.equal(
		output,
		[
			"● run r-narrow · gr…",
			"✓ left  ● right",
			"↓ left→merge✓",
			"  right→merge…",
			"◌ merge",
			"2 pending · 0 error…",
		].join("\n"),
	);
});

test("renderGraph snapshot: wide 3-arm fan-out in live mode", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-fan3",
			topology: "graph",
			outcome: "running",
			pendingCount: 2,
			errorCount: 0,
			nodes: [
				{ id: "root", inboundEdges: [], state: "succeeded" },
				{ id: "arm1", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
				{ id: "arm2", inboundEdges: ["root"], state: "running", edgeStates: { root: "fired" } },
				{ id: "arm3", inboundEdges: ["root"], state: "pending", edgeStates: { root: "pending" } },
			],
		},
		100,
	);

	assert.equal(
		output,
		[
			"● run r-fan3 · graph · 4 nodes · running",
			"✓ root ──┬──▶ ✓ arm1",
			"         ├──▶ ● arm2",
			"         └╌╌▶ ◌ arm3",
			"2 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);
});

test("renderGraph snapshot: 3-way fan-in join in live mode", () => {
	const output = renderGraph(
		{
			mode: "live",
			runId: "r-join3",
			topology: "graph",
			outcome: "blocked",
			pendingCount: 1,
			errorCount: 1,
			nodes: [
				{ id: "a", inboundEdges: [], state: "succeeded" },
				{ id: "b", inboundEdges: [], state: "failed" },
				{ id: "c", inboundEdges: [], state: "running" },
				{ id: "join", inboundEdges: ["a", "b", "c"], state: "blocked", edgeStates: { a: "fired", b: "dead", c: "pending" } },
			],
		},
		100,
	);

	assert.equal(
		output,
		[
			"⊘ run r-join3 · graph · 4 nodes · blocked",
			"✓ a ──┬─✗▶ ⊘ join",
			"✗ b ─✗┤",
			"● c ╌╌┘",
			"1 pending · 1 error · bootstrap_status",
		].join("\n"),
	);
});

test("widget marks a defensive cycle edge and draws the remaining edges", () => {
	const view = renderGraph({ topology: "graph", nodes: [
		{ id: "a", inboundEdges: ["b"] },
		{ id: "b", inboundEdges: ["a"] },
		{ id: "c", inboundEdges: ["a"] },
	] }, 80);
	assert.match(view, /cycle edge: a→b/);
	assert.match(view, /◌ b.*▶.*◌ a.*▶.*◌ c/);
});

test("widget measures wide labels and truncates whole emoji and combining characters", () => {
	const wide = renderGraph({ topology: "graph", nodes: [
		{ id: "a", label: "界", inboundEdges: [] },
		{ id: "b", label: "abc", inboundEdges: [] },
		{ id: "c", label: "🙂", inboundEdges: ["a"] },
		{ id: "d", label: "xyz", inboundEdges: ["b"] },
	] }, 80);
	assert.equal(wide.split("\n")[1].indexOf("▶") + 1, wide.split("\n")[2].indexOf("▶"));
	const narrow = renderGraph({ mode: "live", topology: "graph", runId: "界👩‍💻abc", nodes: [
		{ id: "a", label: "界👩‍💻x", inboundEdges: [] },
		{ id: "b", label: "e\u0301yz", inboundEdges: ["a"] },
	] }, 6);
	assert.deepEqual(narrow.split("\n"), ["● run…", "◌ 界…", "↓", "◌ e\u0301yz"]);
});

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (text: string): string => text.replace(ANSI_RE, "");

const wideCharRegex = /[\p{Emoji_Presentation}\uFE0F\u20E3]/u;
function charDisplayWidth(ch: string): number {
	if (wideCharRegex.test(ch)) return 2;
	const base = ch.match(/[^\p{Mark}\p{Default_Ignorable_Code_Point}\p{Control}]/u)?.[0];
	if (!base) return 0;
	const code = base.codePointAt(0)!;
	return code >= 0x1100 && (
		code <= 0x115f || code === 0x2329 || code === 0x232a ||
		(code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
		(code >= 0xa960 && code <= 0xa97c) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe10 && code <= 0xfe19) ||
		(code >= 0xfe30 && code <= 0xfe6f) ||
		(code >= 0xff01 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x16fe0 && code <= 0x18dff) ||
		(code >= 0x1aff0 && code <= 0x1b2ff) ||
		(code >= 0x1f200 && code <= 0x1f251) ||
		(code >= 0x20000 && code <= 0x3fffd)
	) ? 2 : 1;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function visibleWidth(text: string): number {
	let w = 0;
	for (const { segment } of graphemes.segment(stripAnsi(text))) w += charDisplayWidth(segment);
	return w;
}

function toDisplayCells(line: string): string[] {
	const cells: string[] = [];
	for (const { segment } of graphemes.segment(stripAnsi(line))) {
		const w = charDisplayWidth(segment);
		if (w === 0) continue;
		cells.push(segment);
		for (let i = 1; i < w; i++) cells.push("");
	}
	return cells;
}

function assertConnectorIntegrity(plainOutput: string, label: string): void {
	const lines = plainOutput.split("\n");
	const bodyLines = lines.slice(1).filter(l =>
		!/^\+\d+ more$/.test(l) &&
		!l.startsWith("cycle edge:") &&
		!/^\d+ pending · /.test(l),
	);
	const grid = bodyLines.map(toDisplayCells);
	const upChars = new Set(["│", "┴", "┘", "└", "├", "┤", "┼"]);
	const downChars = new Set(["│", "┬", "┌", "┐", "├", "┤", "┼"]);
	const leftChars = new Set(["─", "╌", "✗", "▶", "┴", "┬", "┘", "┐", "┤", "┼"]);
	const rightChars = new Set(["─", "╌", "✗", "┴", "┬", "└", "┌", "├", "┼"]);
	const boxGlyphs = new Set(["│", "┌", "┐", "└", "┘", "├", "┤", "┬", "┴", "┼"]);

	for (let r = 0; r < grid.length; r++) {
		for (let c = 0; c < grid[r].length; c++) {
			const ch = grid[r][c];
			if (!boxGlyphs.has(ch)) continue;
			if (upChars.has(ch)) {
				const above = grid[r - 1]?.[c];
				assert.ok(above && downChars.has(above), `${label}: '${ch}' at (${r},${c}) disconnected above (found ${JSON.stringify(above)})\n${plainOutput}`);
			}
			if (downChars.has(ch)) {
				const below = grid[r + 1]?.[c];
				assert.ok(below && upChars.has(below), `${label}: '${ch}' at (${r},${c}) disconnected below (found ${JSON.stringify(below)})\n${plainOutput}`);
			}
			if (leftChars.has(ch)) {
				const left = grid[r]?.[c - 1];
				assert.ok(left && rightChars.has(left), `${label}: '${ch}' at (${r},${c}) disconnected left (found ${JSON.stringify(left)})\n${plainOutput}`);
			}
			if (rightChars.has(ch)) {
				const right = grid[r]?.[c + 1];
				assert.ok(right && leftChars.has(right), `${label}: '${ch}' at (${r},${c}) disconnected right (found ${JSON.stringify(right)})\n${plainOutput}`);
			}
		}
	}
}

function assertBalancedAnsi(output: string, label: string): void {
	for (const [idx, line] of output.split("\n").entries()) {
		let open = false;
		for (const match of line.matchAll(ANSI_RE)) {
			const seq = match[0];
			if (seq === "\x1b[0m" || seq === "\x1b[m") {
				open = false;
			} else {
				open = true;
			}
		}
		assert.equal(open, false, `${label}: line ${idx} has unclosed ANSI escape sequence: ${JSON.stringify(line)}`);
	}
}

const sampleA: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-loops",
	topology: "graph",
	outcome: "running",
	elapsedMs: 134_000,
	pendingCount: 3,
	errorCount: 0,
	nodes: [
		{ id: "scout-a", inboundEdges: [], state: "succeeded" },
		{ id: "scout-b", inboundEdges: [], state: "succeeded" },
		{ id: "build-a", inboundEdges: ["scout-a"], state: "running", elapsedMs: 45_000, edgeStates: { "scout-a": "fired" }, loop: { attempt: 2, maxAttempts: 4 } },
		{ id: "build-b", inboundEdges: ["scout-b"], state: "parked", edgeStates: { "scout-b": "fired" }, loop: { attempt: 1, maxAttempts: 4 } },
		{ id: "review-a", inboundEdges: ["build-a"], state: "parked", edgeStates: { "build-a": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
		{ id: "review-b", inboundEdges: ["build-b"], state: "succeeded", edgeStates: { "build-b": "fired" }, loop: { attempt: 1, maxAttempts: 4, lastVerdict: "approve" } },
		{ id: "merge", inboundEdges: ["review-a", "review-b"], state: "waiting", edgeStates: { "review-a": "pending", "review-b": "fired" } },
		{ id: "next", inboundEdges: ["merge"], state: "pending", edgeStates: { merge: "pending" } },
	],
};

const sampleB: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-hbug-loop-trunk",
	topology: "graph",
	outcome: "running",
	elapsedMs: 20_000,
	pendingCount: 2,
	errorCount: 0,
	nodes: [
		{ id: "root", inboundEdges: [], state: "succeeded", loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
		{ id: "left", inboundEdges: ["root"], state: "running", elapsedMs: 10_000, edgeStates: { root: "fired" }, loop: { attempt: 2, maxAttempts: 3, lastVerdict: "changes_requested" } },
		{ id: "right", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
		{ id: "merge", inboundEdges: ["left", "right"], state: "waiting", edgeStates: { left: "pending", right: "fired" } },
	],
};

const sampleC: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-hbug-upskew",
	topology: "graph",
	outcome: "running",
	elapsedMs: 10_000,
	pendingCount: 2,
	errorCount: 0,
	nodes: [
		{ id: "a", inboundEdges: [], state: "succeeded", loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
		{ id: "b", inboundEdges: [], state: "succeeded" },
		{ id: "c", inboundEdges: ["a", "b"], state: "running", elapsedMs: 5_000, edgeStates: { a: "fired", b: "fired" } },
		{ id: "d", inboundEdges: ["b"], state: "waiting", edgeStates: { b: "pending" } },
	],
};

const sampleSkipLoop: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-hbug-skip-loop",
	topology: "graph",
	outcome: "running",
	elapsedMs: 15_000,
	pendingCount: 1,
	errorCount: 0,
	nodes: [
		{ id: "a", inboundEdges: [], state: "succeeded", loop: { attempt: 2, maxAttempts: 3, lastVerdict: "reject" } },
		{ id: "b", inboundEdges: ["a"], state: "running", elapsedMs: 5_000, edgeStates: { a: "fired" } },
		{ id: "c", inboundEdges: ["b", "a"], state: "waiting", edgeStates: { b: "pending", a: "fired" } },
	],
};

const sampleE: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-conv18",
	topology: "graph",
	outcome: "running",
	elapsedMs: 412_000,
	pendingCount: 9,
	errorCount: 1,
	nodes: [
		{ id: "intake", inboundEdges: [], state: "succeeded" },
		{ id: "scout-fe", inboundEdges: ["intake"], state: "succeeded", edgeStates: { intake: "fired" } },
		{ id: "scout-be", inboundEdges: ["intake"], state: "succeeded", edgeStates: { intake: "fired" } },
		{ id: "scout-db", inboundEdges: ["intake"], state: "succeeded", edgeStates: { intake: "fired" } },
		{ id: "contract", inboundEdges: ["scout-fe", "scout-be"], state: "succeeded", edgeStates: { "scout-fe": "fired", "scout-be": "fired" } },
		{ id: "schema", inboundEdges: ["scout-be", "scout-db"], state: "succeeded", edgeStates: { "scout-be": "fired", "scout-db": "fired" } },
		{ id: "impl-fe", inboundEdges: ["contract", "scout-fe"], state: "running", elapsedMs: 55_000, edgeStates: { contract: "fired", "scout-fe": "fired" }, loop: { attempt: 2, maxAttempts: 4 } },
		{ id: "impl-be", inboundEdges: ["contract", "schema"], state: "parked", edgeStates: { contract: "fired", schema: "fired" }, loop: { attempt: 1, maxAttempts: 4 } },
		{ id: "migrate-db", inboundEdges: ["schema"], state: "failed", edgeStates: { schema: "fired" } },
		{ id: "rev-fe", inboundEdges: ["impl-fe"], state: "parked", edgeStates: { "impl-fe": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
		{ id: "rev-be", inboundEdges: ["impl-be", "contract"], state: "running", elapsedMs: 22_000, edgeStates: { "impl-be": "fired", contract: "fired" }, loop: { attempt: 1, maxAttempts: 4 } },
		{ id: "e2e-test", inboundEdges: ["rev-fe", "rev-be", "migrate-db"], state: "blocked", edgeStates: { "rev-fe": "pending", "rev-be": "pending", "migrate-db": "dead" } },
		{ id: "security", inboundEdges: ["rev-be", "schema"], state: "waiting", edgeStates: { "rev-be": "pending", schema: "fired" } },
		{ id: "perf-bench", inboundEdges: ["rev-fe", "rev-be"], state: "waiting", edgeStates: { "rev-fe": "pending", "rev-be": "pending" } },
		{ id: "stage-env", inboundEdges: ["e2e-test", "security", "perf-bench"], state: "blocked", edgeStates: { "e2e-test": "dead", security: "pending", "perf-bench": "pending" } },
		{ id: "smoke-check", inboundEdges: ["stage-env", "intake"], state: "pending", edgeStates: { "stage-env": "dead", intake: "fired" } },
		{ id: "release-notes", inboundEdges: ["stage-env", "contract"], state: "pending", edgeStates: { "stage-env": "dead", contract: "fired" } },
		{ id: "deploy-prod", inboundEdges: ["smoke-check", "release-notes"], state: "pending", edgeStates: { "smoke-check": "pending", "release-notes": "pending" } },
	],
};

const sampleF: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-drop12",
	topology: "graph",
	outcome: "running",
	elapsedMs: 50_000,
	pendingCount: 10,
	errorCount: 0,
	nodes: [
		{ id: "root", inboundEdges: [], state: "succeeded" },
		...Array.from({ length: 12 }, (_, i) => ({
			id: `svc-${i + 1}`,
			inboundEdges: ["root"],
			state: (i % 3 === 0 ? "running" : i % 3 === 1 ? "succeeded" : "waiting") as "running" | "succeeded" | "waiting",
			...(i % 3 === 0 ? { elapsedMs: (i + 1) * 7_000 } : {}),
			...(i === 5 ? { loop: { attempt: 2, maxAttempts: 4, lastVerdict: "reject" } } : {}),
			edgeStates: { root: "fired" as const },
		})),
		{ id: "sink", inboundEdges: Array.from({ length: 12 }, (_, i) => `svc-${i + 1}`), state: "waiting" },
		{ id: "after", inboundEdges: ["sink", "root"], state: "pending" },
	],
};

const sampleG: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-cycles",
	topology: "graph",
	outcome: "running",
	elapsedMs: 90_000,
	pendingCount: 5,
	errorCount: 0,
	nodes: [
		{ id: "start", inboundEdges: [], state: "succeeded" },
		{ id: "build-a", inboundEdges: ["start", "review-a"], state: "running", elapsedMs: 12_000, loop: { attempt: 2, maxAttempts: 3 } },
		{ id: "review-a", inboundEdges: ["build-a"], state: "parked", loop: { attempt: 2, maxAttempts: 3, lastVerdict: "reject" } },
		{ id: "build-b", inboundEdges: ["start", "review-b"], state: "parked", loop: { attempt: 1, maxAttempts: 3 } },
		{ id: "review-b", inboundEdges: ["build-b"], state: "running", elapsedMs: 8_000, loop: { attempt: 1, maxAttempts: 3 } },
		{ id: "cross-c", inboundEdges: ["build-a", "build-b"], state: "waiting" },
		{ id: "join-1", inboundEdges: ["review-a", "cross-c"], state: "pending" },
		{ id: "join-2", inboundEdges: ["review-b", "cross-c"], state: "pending" },
		{ id: "verify-1", inboundEdges: ["join-1", "join-2"], state: "pending" },
		{ id: "verify-2", inboundEdges: ["join-2", "start"], state: "pending" },
		{ id: "gate", inboundEdges: ["verify-1", "verify-2"], state: "pending" },
		{ id: "ship", inboundEdges: ["gate"], state: "pending" },
	],
};

test("horizontal mode preserves connector continuity across loop annotations (Samples A, B, C, skip+loop, §9)", () => {
	const specSection9Plan: Parameters<typeof renderGraph>[0] = {
		mode: "plan",
		topology: "graph",
		nodes: [
			{ id: "scout-a", inboundEdges: [] },
			{ id: "scout-b", inboundEdges: [] },
			{ id: "build-a", inboundEdges: ["scout-a"], loop: { attempt: 1, maxAttempts: 4 } },
			{ id: "build-b", inboundEdges: ["scout-b"], loop: { attempt: 1, maxAttempts: 3 } },
			{ id: "review-a", inboundEdges: ["build-a"], loop: { attempt: 1, maxAttempts: 4 } },
			{ id: "review-b", inboundEdges: ["build-b"], loop: { attempt: 1, maxAttempts: 3 } },
			{ id: "merge", inboundEdges: ["review-a", "review-b"] },
		],
	};

	for (const [name, model] of [
		["Sample A", sampleA],
		["Sample B", sampleB],
		["Sample C", sampleC],
		["Skip+Loop", sampleSkipLoop],
		["Spec §9 plan", specSection9Plan],
	] as const) {
		for (const width of [100, 160]) {
			const rendered = renderGraph(model, width, fakeTheme);
			const plain = stripAnsi(rendered);
			assert.match(plain, /▶/, `${name} at w=${width} should render horizontally`);
			assert.doesNotMatch(plain, /^↓/m, `${name} at w=${width} should not fall back to vertical`);
			for (const line of plain.split("\n")) {
				assert.ok(visibleWidth(line) <= width, `${name} at w=${width} exceeded width: ${line}`);
			}
			assertConnectorIntegrity(plain, `${name} w=${width}`);
			assertBalancedAnsi(rendered, `${name} w=${width}`);
		}
	}
});

test("up_skew draws a connected └───┐ glyph pair connecting ┬ above to ┴ below", () => {
	const plainPlan = renderGraph(
		{
			mode: "plan",
			topology: "graph",
			nodes: [
				{ id: "a", inboundEdges: [] },
				{ id: "b", inboundEdges: [] },
				{ id: "c", inboundEdges: ["a", "b"] },
				{ id: "d", inboundEdges: ["b"] },
			],
		},
		80,
	);
	assert.doesNotMatch(plainPlan, /┌[─╌✗]*┘/);
	assert.match(plainPlan, /└───┐/);
	assertConnectorIntegrity(plainPlan, "up_skew plan");

	const liveDead = stripAnsi(renderGraph(
		{
			mode: "live",
			runId: "r-upskew-dead",
			topology: "graph",
			outcome: "blocked",
			nodes: [
				{ id: "a", inboundEdges: [], state: "succeeded" },
				{ id: "b", inboundEdges: [], state: "failed" },
				{ id: "c", inboundEdges: ["a", "b"], state: "blocked", edgeStates: { a: "fired", b: "dead" } },
				{ id: "d", inboundEdges: ["b"], state: "blocked", edgeStates: { b: "dead" } },
			],
		},
		80,
		fakeTheme,
	));
	assert.doesNotMatch(liveDead, /┌[─╌✗]*┘/);
	assert.match(liveDead, /└─✗─┐/);
	assertConnectorIntegrity(liveDead, "up_skew live dead");
});

test("vertical mode at width 60 wraps without dropping nodes, preserves ANSI color, and attaches loop badges to their own node", () => {
	const outF = renderGraph(sampleF, 60, fakeTheme);
	const plainF = stripAnsi(outF);
	assertBalancedAnsi(outF, "Sample F w=60");
	for (const line of plainF.split("\n")) {
		assert.ok(visibleWidth(line) <= 60, `Sample F line exceeded width 60: ${line}`);
	}
	for (let i = 1; i <= 12; i++) {
		assert.match(plainF, new RegExp(`\\bsvc-${i}\\b`), `Sample F missing svc-${i}`);
	}
	// ANSI color survives on every line that contains a node glyph
	for (const line of outF.split("\n").slice(1, -1)) {
		if (/[◌●✓◐✗⊘↷⊗!⏸]/.test(stripAnsi(line))) {
			assert.match(line, /\x1b\[/, `ANSI color was stripped on node line: ${stripAnsi(line)}`);
		}
	}
	// Loop badge for svc-6 appears on the same line as svc-6, not on a separate unattributed line
	const svc6Line = plainF.split("\n").find(l => !l.startsWith("↓") && !l.startsWith("  ") && /\bsvc-6\b/.test(l));
	assert.ok(svc6Line, "svc-6 line must exist");
	assert.match(svc6Line, /svc-6.*↺ 2\/4 \(reject\)/);

	const outE = renderGraph(sampleE, 60, fakeTheme);
	const plainE = stripAnsi(outE);
	assertBalancedAnsi(outE, "Sample E w=60");
	for (const line of plainE.split("\n")) {
		assert.ok(visibleWidth(line) <= 60, `Sample E line exceeded width 60: ${line}`);
	}
	const implFeLine = plainE.split("\n").find(l => !l.startsWith("↓") && !l.startsWith("  ") && /\bimpl-fe\b/.test(l));
	assert.ok(implFeLine);
	assert.match(implFeLine, /impl-fe.*↺ 2\/4/);
	const implBeLine = plainE.split("\n").find(l => !l.startsWith("↓") && !l.startsWith("  ") && /\bimpl-be\b/.test(l));
	assert.ok(implBeLine);
	assert.match(implBeLine, /impl-be.*↺ 1\/4/);
	const migrateLine = plainE.split("\n").find(l => !l.startsWith("↓") && !l.startsWith("  ") && /\bmigrate-db\b/.test(l));
	assert.ok(migrateLine);
	assert.doesNotMatch(migrateLine, /migrate-db\s+↺/);
});

test("defensive cycle cut breaks feedback edge and preserves build-before-review order (Sample G)", () => {
	for (const width of [60, 100, 160]) {
		const rendered = renderGraph(sampleG, width, fakeTheme);
		const plain = stripAnsi(rendered);
		assert.match(plain, /cycle edge: review-a→build-a/);
		assert.match(plain, /cycle edge: review-b→build-b/);
		assert.doesNotMatch(plain, /cycle edge: build-a→review-a/);
		assert.doesNotMatch(plain, /cycle edge: build-b→review-b/);
		const lines = plain.split("\n");
		const buildALineIdx = lines.findIndex(l => /\bbuild-a\b/.test(l) && !l.startsWith("cycle edge:") && !l.startsWith("↓"));
		const reviewALineIdx = lines.findIndex(l => /\breview-a\b/.test(l) && !l.startsWith("cycle edge:") && !l.startsWith("↓"));
		assert.ok(buildALineIdx >= 0 && reviewALineIdx >= 0);
		assert.ok(buildALineIdx < reviewALineIdx, `build-a must precede review-a at w=${width}\n${plain}`);
	}
});

const loopProbeVertical: Parameters<typeof renderGraph>[0] = {
	mode: "live",
	runId: "r-vprobe",
	topology: "graph",
	outcome: "running",
	elapsedMs: 30_000,
	pendingCount: 4,
	errorCount: 0,
	nodes: [
		{ id: "r1", inboundEdges: [], state: "succeeded" },
		{ id: "r2", inboundEdges: [], state: "succeeded" },
		{ id: "worker-0", inboundEdges: ["r1", "r2"], state: "running", loop: { attempt: 2, maxAttempts: 4 }, edgeStates: { r1: "fired", r2: "fired" } },
		{ id: "worker-1", inboundEdges: ["r1", "r2"], state: "running", loop: { attempt: 2, maxAttempts: 4 }, edgeStates: { r1: "fired", r2: "fired" } },
		{ id: "worker-2", inboundEdges: ["r1", "r2"], state: "running", loop: { attempt: 2, maxAttempts: 4 }, edgeStates: { r1: "fired", r2: "fired" } },
		{ id: "worker-3", inboundEdges: ["r1", "r2"], state: "running", loop: { attempt: 2, maxAttempts: 4 }, edgeStates: { r1: "fired", r2: "fired" } },
	],
};

test("vertical mode wraps instead of squeezing labels or dropping loop badges (widths 50, 54, 60)", () => {
	for (const width of [50, 54, 60]) {
		const out = renderGraph(loopProbeVertical, width, fakeTheme);
		const plain = stripAnsi(out);
		assertBalancedAnsi(out, `loopProbeVertical w=${width}`);
		for (const line of plain.split("\n")) {
			assert.ok(visibleWidth(line) <= width, `w=${width} exceeded width: ${line}`);
		}
		for (let i = 0; i < 4; i++) {
			const nodeLine = plain.split("\n").find(l => !l.startsWith("↓") && !l.startsWith("  ") && new RegExp(`\\bworker-${i}\\b`).test(l));
			assert.ok(nodeLine, `w=${width} missing full distinguishable label worker-${i}:\n${plain}`);
			assert.match(nodeLine, new RegExp(`worker-${i}\\s+↺ 2/4`), `w=${width} missing loop badge next to worker-${i}:\n${nodeLine}`);
		}
	}
});

test("tight horizontal layouts drop verdict text before falling back to vertical", () => {
	const scenario12DecisionOnly: Parameters<typeof renderGraph>[0] = {
		mode: "live",
		runId: "r-snap-dec",
		topology: "graph",
		outcome: "running",
		elapsedMs: 88_000,
		pendingCount: 4,
		errorCount: 0,
		nodes: [
			{ id: "scout-a", inboundEdges: [], state: "succeeded" },
			{ id: "scout-b", inboundEdges: [], state: "succeeded" },
			{ id: "build-a", inboundEdges: ["scout-a"], state: "running", elapsedMs: 45_000, edgeStates: { "scout-a": "fired" }, loop: { attempt: 2, maxAttempts: 4 } },
			{ id: "build-b", inboundEdges: ["scout-b"], state: "succeeded", edgeStates: { "scout-b": "fired" } },
			{ id: "test-a", inboundEdges: ["build-a"], state: "parked", edgeStates: { "build-a": "pending" }, loop: { attempt: 2, maxAttempts: 4 } },
			{ id: "test-b", inboundEdges: ["build-b"], state: "succeeded", edgeStates: { "build-b": "fired" } },
			{ id: "review-a", inboundEdges: ["test-a"], state: "parked", edgeStates: { "test-a": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
			{ id: "review-b", inboundEdges: ["test-b"], state: "succeeded", edgeStates: { "test-b": "fired" } },
			{ id: "merge", inboundEdges: ["review-a", "review-b"], state: "waiting", edgeStates: { "review-a": "pending", "review-b": "fired" } },
		],
	};

	for (const width of [80, 100, 160]) {
		const plain = stripAnsi(renderGraph(scenario12DecisionOnly, width, fakeTheme));
		assert.match(plain, /▶/, `scenario12DecisionOnly at w=${width} must stay horizontal\n${plain}`);
		assert.doesNotMatch(plain, /^↓/m, `scenario12DecisionOnly at w=${width} must not fall back to vertical\n${plain}`);
		assert.match(plain, /↺ 2\/4/, `scenario12DecisionOnly at w=${width} must keep loop badge`);
		assertConnectorIntegrity(plain, `scenario12DecisionOnly w=${width}`);
		for (const line of plain.split("\n")) assert.ok(visibleWidth(line) <= width);
	}

	const scenario12AllVerdicts: Parameters<typeof renderGraph>[0] = {
		...scenario12DecisionOnly,
		nodes: scenario12DecisionOnly.nodes.map(n =>
			n.loop ? { ...n, loop: { ...n.loop, lastVerdict: "changes_requested" } } : n,
		),
	};
	const plain100 = stripAnsi(renderGraph(scenario12AllVerdicts, 100, fakeTheme));
	assert.match(plain100, /▶/, `scenario12AllVerdicts at w=100 must stay horizontal by dropping verdicts\n${plain100}`);
	assert.doesNotMatch(plain100, /^↓/m);
	assert.match(plain100, /↺ 2\/4/);
	assertConnectorIntegrity(plain100, "scenario12AllVerdicts w=100");

	const rootFanoutLoop: Parameters<typeof renderGraph>[0] = {
		mode: "live",
		runId: "r-fan-loop",
		topology: "graph",
		outcome: "running",
		pendingCount: 2,
		errorCount: 0,
		nodes: [
			{ id: "root", inboundEdges: [], state: "succeeded", loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
			{ id: "left", inboundEdges: ["root"], state: "running", elapsedMs: 10_000, edgeStates: { root: "fired" } },
			{ id: "right", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
		],
	};
	for (const width of [40, 60]) {
		const plain = stripAnsi(renderGraph(rootFanoutLoop, width, fakeTheme));
		assert.match(plain, /▶/, `rootFanoutLoop at w=${width} must stay horizontal\n${plain}`);
		assert.doesNotMatch(plain, /^↓/m);
		assert.match(plain, /↺ 2\/4/);
		assertConnectorIntegrity(plain, `rootFanoutLoop w=${width}`);
		for (const line of plain.split("\n")) assert.ok(visibleWidth(line) <= width);
	}
});

test("clean horizontal loop chains keep byte-identical column spacing when gaps have no trunk", () => {
	const fourNodeLoopChain = renderGraph(
		{
			mode: "live",
			runId: "r-chain4",
			topology: "chain",
			outcome: "running",
			elapsedMs: 60_000,
			pendingCount: 2,
			errorCount: 0,
			nodes: [
				{ id: "build", inboundEdges: [], state: "succeeded", loop: { attempt: 2, maxAttempts: 4 } },
				{ id: "review", inboundEdges: ["build"], state: "succeeded", edgeStates: { build: "fired" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "approve" } },
				{ id: "fix", inboundEdges: ["review"], state: "waiting", edgeStates: { review: "pending" }, loop: { attempt: 1, maxAttempts: 4 } },
				{ id: "audit", inboundEdges: ["fix"], state: "pending", edgeStates: { fix: "pending" }, loop: { attempt: 1, maxAttempts: 4 } },
			],
		},
		100,
	);
	assert.equal(
		fourNodeLoopChain,
		[
			"● run r-chain4 · chain · 4 nodes · running · 01:00",
			"✓ build ──▶ ✓ review    ╌╌▶ ◌ fix ╌╌▶ ◌ audit",
			"↺ 2/4       ↺ 2/4 (approve) ↺ 1/4     ↺ 1/4",
			"2 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);

	const chainLoopVerdict = renderGraph(
		{
			mode: "live",
			runId: "r-chain2v",
			topology: "chain",
			outcome: "running",
			elapsedMs: 15_000,
			pendingCount: 1,
			errorCount: 0,
			nodes: [
				{ id: "build", inboundEdges: [], state: "parked", loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
				{ id: "review", inboundEdges: ["build"], state: "running", elapsedMs: 5_000, edgeStates: { build: "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
			],
		},
		100,
	);
	assert.equal(
		chainLoopVerdict,
		[
			"● run r-chain2v · chain · 2 nodes · running · 00:15",
			"⏸ build               ╌╌▶ ● review 00:05",
			"↺ 2/4 (changes_requested) ↺ 2/4 (changes_requested)",
			"1 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);
});

test("vertical mode declines ambiguous label truncation for distinct states and wraps instead (2-5 nodes)", () => {
	const states = ["running", "succeeded", "waiting", "parked", "failed"] as const;
	const makeProbe = (count: number): Parameters<typeof renderGraph>[0] => ({
		mode: "live",
		runId: `r-ambig-${count}`,
		topology: "graph",
		outcome: "running",
		pendingCount: count,
		errorCount: 0,
		nodes: [
			{ id: "r1", inboundEdges: [], state: "succeeded" },
			{ id: "r2", inboundEdges: [], state: "succeeded" },
			...Array.from({ length: count }, (_, i) => ({
				id: `svc-long-name-${i}`,
				inboundEdges: ["r1", "r2"],
				state: states[i % states.length],
				edgeStates: { r1: "fired" as const, r2: "fired" as const },
			})),
		],
	});

	// Specific reviewer probe: 4 nodes svc-long-name-0..3 in different states at w=60
	const out60 = renderGraph(makeProbe(4), 60, fakeTheme);
	const plain60 = stripAnsi(out60);
	assertBalancedAnsi(out60, "svc-long-name-0..3 w=60");
	for (let i = 0; i < 4; i++) {
		assert.match(plain60, new RegExp(`\\bsvc-long-name-${i}\\b`), `w=60 must not truncate svc-long-name-${i}:\n${plain60}`);
	}

	// Sweep 2-5 nodes with shared 9+ char prefix across widths 30..70
	for (const count of [2, 3, 4, 5]) {
		const model = makeProbe(count);
		for (const width of [30, 40, 50, 60, 70]) {
			const out = renderGraph(model, width, fakeTheme);
			const plain = stripAnsi(out);
			for (const line of plain.split("\n")) {
				assert.ok(visibleWidth(line) <= width, `count=${count} w=${width} exceeded width: ${line}`);
			}
			for (let i = 0; i < count; i++) {
				assert.match(plain, new RegExp(`\\bsvc-long-name-${i}\\b`), `count=${count} w=${width} lost distinguishable svc-long-name-${i}:\n${plain}`);
			}
		}
	}
});

test("property test: deterministic fixture and generated graphs never drop nodes, exceed width, or break ANSI", () => {
	function mulberry32(seed: number) {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const rand = mulberry32(0x5eed1234);
	const states = ["pending", "waiting", "running", "succeeded", "partial", "failed", "blocked", "parked"] as const;
	const edgeStates = ["fired", "pending", "dead"] as const;

	const generated: Array<{ name: string; model: Parameters<typeof renderGraph>[0] }> = [];
	for (let g = 0; g < 40; g++) {
		const n = 1 + Math.floor(rand() * 20);
		const nodes: Parameters<typeof renderGraph>[0]["nodes"] = [];
		for (let i = 0; i < n; i++) {
			const id = g % 4 === 1 ? `worker-shared-${i}` : `n${i}-${g % 3 === 0 ? "worker-node" : "svc"}`;
			const inboundEdges: string[] = [];
			for (let j = 0; j < i; j++) {
				if (rand() < (i === 0 ? 0 : 0.35)) inboundEdges.push(nodes[j].id);
			}
			const state = states[Math.floor(rand() * states.length)];
			const hasLoop = rand() < 0.25;
			const es: Record<string, "fired" | "pending" | "dead"> = {};
			for (const src of inboundEdges) es[src] = edgeStates[Math.floor(rand() * edgeStates.length)];
			nodes.push({
				id,
				inboundEdges,
				state,
				...(state === "running" ? { elapsedMs: Math.floor(rand() * 180_000) } : {}),
				...(hasLoop ? { loop: { attempt: 1 + Math.floor(rand() * 3), maxAttempts: 4, ...(rand() < 0.5 ? { lastVerdict: "changes_requested" } : {}) } } : {}),
				...(inboundEdges.length > 0 ? { edgeStates: es } : {}),
			});
		}
		// Inject a feedback cycle edge on a subset of generated graphs
		if (g % 5 === 0 && nodes.length >= 3) {
			nodes[1].inboundEdges.push(nodes[2].id);
		}
		generated.push({
			name: `gen-${g}`,
			model: {
				mode: g % 4 === 0 ? "plan" : "live",
				runId: `r-gen-${g}`,
				topology: "graph",
				outcome: "running",
				elapsedMs: 42_000,
				pendingCount: Math.floor(n / 2),
				errorCount: g % 3 === 0 ? 1 : 0,
				maxHeight: g % 6 === 0 ? 10 : 24,
				nodes,
			},
		});
	}

	const fixtures: Array<{ name: string; model: Parameters<typeof renderGraph>[0] }> = [
		{ name: "Sample A", model: sampleA },
		{ name: "Sample B", model: sampleB },
		{ name: "Sample C", model: sampleC },
		{ name: "Sample E", model: sampleE },
		{ name: "Sample F", model: sampleF },
		{ name: "Sample G", model: sampleG },
		{ name: "Skip+Loop", model: sampleSkipLoop },
		{ name: "LoopProbeVertical", model: loopProbeVertical },
		{
			name: "SharedPrefixProbe",
			model: {
				mode: "live",
				runId: "r-prefix4",
				topology: "graph",
				outcome: "running",
				pendingCount: 4,
				errorCount: 0,
				nodes: [
					{ id: "r1", inboundEdges: [], state: "succeeded" },
					{ id: "r2", inboundEdges: [], state: "succeeded" },
					{ id: "svc-long-name-0", inboundEdges: ["r1", "r2"], state: "running", edgeStates: { r1: "fired", r2: "fired" } },
					{ id: "svc-long-name-1", inboundEdges: ["r1", "r2"], state: "succeeded", edgeStates: { r1: "fired", r2: "fired" } },
					{ id: "svc-long-name-2", inboundEdges: ["r1", "r2"], state: "waiting", edgeStates: { r1: "fired", r2: "fired" } },
					{ id: "svc-long-name-3", inboundEdges: ["r1", "r2"], state: "parked", edgeStates: { r1: "fired", r2: "fired" } },
				],
			},
		},
	];

	for (const { name, model } of [...fixtures, ...generated]) {
		const widths = name === "LoopProbeVertical" ? [50, 54, 60] : [60, 100, 160];
		const nodeById = new Map(model.nodes.map(n => [n.id, n]));
		for (const width of widths) {
			const detailed1 = renderGraphWithLines(model, width, fakeTheme);
			const out1 = renderGraph(model, width, fakeTheme);
			const out2 = renderGraph(model, width, fakeTheme);
			assert.equal(out1, detailed1.output, `${name} w=${width} renderGraph must match renderGraphWithLines`);
			assert.equal(out1, out2, `${name} w=${width} must be deterministic`);
			assertBalancedAnsi(out1, `${name} w=${width}`);

			const plain = stripAnsi(out1);
			const lines = plain.split("\n");
			const maxHeight = model.maxHeight ?? 24;
			assert.ok(lines.length <= maxHeight, `${name} w=${width} exceeded maxHeight ${maxHeight}: ${lines.length}`);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `${name} w=${width} line width ${visibleWidth(line)} > ${width}: ${line}`);
			}

			const isHorizontal = plain.includes("▶");
			// nodeIds list only actually drawn nodes, and drawn + hidden === total
			const seenNodeIds = new Set<string>();
			for (let idx = 0; idx < detailed1.keptBody.length; idx++) {
				const bodyLine = detailed1.keptBody[idx];
				const plainBodyLine = stripAnsi(bodyLine.text);
				const lineTruncatedStems = new Set<string>();
				for (const id of bodyLine.nodeIds) {
					assert.ok(!seenNodeIds.has(id), `${name} w=${width}: duplicate nodeId ${id}`);
					seenNodeIds.add(id);
					const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					const exactRe = new RegExp(`(?:^|\\s)[◌●✓◐✗⊘↷⊗!⏸] ${escaped}(?:$|\\s)`);
					if (!exactRe.test(plainBodyLine)) {
						// Truncated node on a tight compact row must keep >= 6-char stem + "…" and unique stems
						const tokens = [...plainBodyLine.matchAll(/(?:^|\s)[◌●✓◐✗⊘↷⊗!⏸] ([^\s…]+…)/g)].map(m => m[1]);
						const matched = tokens.find(tok => {
							const stem = tok.slice(0, -1);
							return stem.length >= Math.min(id.length, 6) && id.startsWith(stem);
						});
						assert.ok(matched, `${name} w=${width}: nodeId ${id} missing or ambiguously truncated on line: ${plainBodyLine}`);
						const stem = matched.slice(0, -1);
						assert.ok(!lineTruncatedStems.has(stem), `${name} w=${width}: duplicate truncated stem ${JSON.stringify(stem)} on line: ${plainBodyLine}`);
						lineTruncatedStems.add(stem);
					}
					const node = nodeById.get(id)!;
					if (node.loop) {
						const badge = `↺ ${node.loop.attempt}/${node.loop.maxAttempts}`;
						if (isHorizontal) {
							const annPlain = stripAnsi(detailed1.keptBody[idx + 1]?.text ?? "");
							assert.ok(annPlain.includes(badge), `${name} w=${width}: horizontal loop badge ${badge} missing below ${id}\n${plain}`);
						} else {
							assert.ok(plainBodyLine.includes(badge), `${name} w=${width}: vertical loop badge ${badge} missing on ${id}'s line: ${plainBodyLine}`);
						}
					}
				}
			}
			const moreMatch = lines.find(l => /^\+(\d+) more$/.test(l))?.match(/^\+(\d+) more$/);
			const moreCount = moreMatch ? Number(moreMatch[1]) : 0;
			assert.equal(moreCount, detailed1.hiddenNodes, `${name} w=${width}: +N more must equal hiddenNodes`);
			assert.equal(seenNodeIds.size + moreCount, model.nodes.length, `${name} w=${width}: drawn (${seenNodeIds.size}) + more (${moreCount}) !== ${model.nodes.length}\n${plain}`);

			// ANSI color survives on every live node line
			if (model.mode !== "plan") {
				for (const bodyLine of detailed1.keptBody) {
					if (bodyLine.nodeIds.length > 0) {
						assert.match(bodyLine.text, /\x1b\[/, `${name} w=${width}: ANSI stripped on node line ${stripAnsi(bodyLine.text)}`);
					}
				}
			}

			if (isHorizontal) {
				assertConnectorIntegrity(plain, `${name} w=${width}`);
			}
		}
	}
});

test("horizontal height cap preserves the last drawn node's loop badge row", () => {
	const model: Parameters<typeof renderGraph>[0] = {
		mode: "live",
		runId: "r-loop12",
		topology: "graph",
		outcome: "running",
		pendingCount: 12,
		errorCount: 0,
		nodes: [
			{ id: "root", inboundEdges: [], state: "succeeded" },
			...Array.from({ length: 12 }, (_, i) => ({
				id: `n${i}`,
				inboundEdges: ["root"],
				state: "running" as const,
				edgeStates: { root: "fired" as const },
				loop: { attempt: 1, maxAttempts: 4 },
			})),
		],
	};

	const detailed = renderGraphWithLines(model, 40, fakeTheme);
	const plain = stripAnsi(detailed.output);
	assert.match(plain, /▶/, `expected horizontal layout at w=40\n${plain}`);
	assert.match(plain, /\+\d+ more/, `expected height cap at default maxHeight=24\n${plain}`);

	for (let idx = 0; idx < detailed.keptBody.length; idx++) {
		const line = detailed.keptBody[idx];
		if (line.nodeIds.some(id => id !== "root")) {
			const annPlain = stripAnsi(detailed.keptBody[idx + 1]?.text ?? "");
			assert.match(annPlain, /↺ 1\/4/, `loop badge row missing below ${line.nodeIds.join(",")}\n${plain}`);
		}
	}
});

test("vertical edge-annotation lines wrap long edge lists instead of silently cutting targets", () => {
	const out = renderGraph(sampleF, 50, fakeTheme);
	const plain = stripAnsi(out);
	assert.match(plain, /^↓/m, `expected vertical layout for Sample F at w=50\n${plain}`);
	for (const line of plain.split("\n")) {
		assert.ok(visibleWidth(line) <= 50, `line exceeded width 50: ${line}`);
	}
	assertBalancedAnsi(out, "Sample F vertical edge list w=50");
	for (let i = 1; i <= 12; i++) {
		assert.match(plain, new RegExp(`root→.*svc-${i}\\b|\\bsvc-${i}✓`, "s"), `edge root->svc-${i} was silently cut from edge annotation\n${plain}`);
	}
	const arrowLines = plain.split("\n").filter(l => l.startsWith("↓") || /^  /.test(l));
	const joinedArrows = arrowLines.join(" ");
	for (let i = 1; i <= 12; i++) {
		assert.match(joinedArrows, new RegExp(`\\bsvc-${i}✓`), `target svc-${i}✓ missing from ↓ edge lines:\n${arrowLines.join("\n")}`);
	}
});
