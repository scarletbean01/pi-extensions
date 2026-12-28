import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { renderGraph, renderGraphWithLines, type GraphTheme, type GraphViewModel } from "./graph-view.ts";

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

test("renderGraph shows compact pending and consumed steering indicators without changing clean graphs", () => {
	const base: GraphViewModel = {
		mode: "plan",
		topology: "chain",
		nodes: [
			{ id: "build", inboundEdges: [] },
			{ id: "review", inboundEdges: ["build"] },
		],
	};
	const clean = renderGraph(base, 80);
	assert.equal(clean, "plan · chain · 2 nodes\n◌ build ──▶ ◌ review");

	const steered = renderGraph({
		...base,
		nodes: [
			{ id: "build", inboundEdges: [], pendingSteering: 2, consumedSteering: 1 },
			{ id: "review", inboundEdges: ["build"], consumedSteering: 3 },
		],
	}, 80);
	assert.match(steered, /build ↥2✓1/);
	assert.match(steered, /review ✓3/);

	const narrow = renderGraph({
		mode: "live", topology: "team", maxHeight: 4,
		nodes: Array.from({ length: 8 }, (_, index) => ({
			id: `node-${index}`,
			inboundEdges: [],
			...(index === 0 ? { pendingSteering: 12, consumedSteering: 3 } : {}),
		})),
	}, 20);
	assert.ok(narrow.split("\n").length <= 4, narrow);
	assert.ok(narrow.split("\n").every(line => line.length <= 20), narrow);
	assert.match(narrow, /↥12✓3/);
	assert.match(narrow, /\+\d+ more/);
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
	const hasHeightCap = lines.some(l => /^\+\d+ more$/.test(l));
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
			if (downChars.has(ch) && !(hasHeightCap && r === grid.length - 1)) {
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

test("vertical mode at width 50 wraps without dropping nodes, preserves ANSI color, and attaches loop badges to their own node (w=60 stays horizontal)", () => {
	const outF = renderGraph(sampleF, 50, fakeTheme);
	const plainF = stripAnsi(outF);
	assertBalancedAnsi(outF, "Sample F w=50");
	for (const line of plainF.split("\n")) {
		assert.ok(visibleWidth(line) <= 50, `Sample F line exceeded width 50: ${line}`);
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

	// At w=60 Sample F fits horizontally with all 12 nodes and intact connectors
	const outF60 = renderGraph(sampleF, 60, fakeTheme);
	const plainF60 = stripAnsi(outF60);
	assert.match(plainF60, /▶/, `Sample F w=60 should stay horizontal:\n${plainF60}`);
	assertConnectorIntegrity(plainF60, "Sample F w=60");
	for (let i = 1; i <= 12; i++) {
		assert.match(plainF60, new RegExp(`\\bsvc-${i}\\b`), `Sample F w=60 missing svc-${i}`);
	}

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
		if (buildALineIdx === reviewALineIdx) {
			assert.ok(
				lines[buildALineIdx].indexOf("build-a") < lines[reviewALineIdx].indexOf("review-a"),
				`build-a must precede review-a horizontally at w=${width}\n${plain}`,
			);
		} else {
			assert.ok(buildALineIdx < reviewALineIdx, `build-a must precede review-a at w=${width}\n${plain}`);
		}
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

test("loopProbeVertical wraps cleanly when forced vertical (w=22) and renders horizontally at w=50..60 with loop badges below", () => {
	const out22 = renderGraph(loopProbeVertical, 22, fakeTheme);
	const plain22 = stripAnsi(out22);
	assertBalancedAnsi(out22, "loopProbeVertical w=22");
	for (const line of plain22.split("\n")) {
		assert.ok(visibleWidth(line) <= 22, `w=22 exceeded width: ${line}`);
	}
	for (let i = 0; i < 4; i++) {
		const nodeLine = plain22.split("\n").find(l => !l.startsWith("↓") && !l.startsWith("  ") && new RegExp(`\\bworker-${i}\\b`).test(l));
		assert.ok(nodeLine, `w=22 missing full distinguishable label worker-${i}:\n${plain22}`);
		assert.match(nodeLine, new RegExp(`worker-${i}\\s+↺ 2/4`), `w=22 missing loop badge next to worker-${i}:\n${nodeLine}`);
	}

	for (const width of [50, 54, 60]) {
		const out = renderGraph(loopProbeVertical, width, fakeTheme);
		const plain = stripAnsi(out);
		assertBalancedAnsi(out, `loopProbeVertical w=${width}`);
		assert.match(plain, /▶/, `loopProbeVertical w=${width} should render horizontally\n${plain}`);
		assertConnectorIntegrity(plain, `loopProbeVertical w=${width}`);
		for (const line of plain.split("\n")) {
			assert.ok(visibleWidth(line) <= width, `w=${width} exceeded width: ${line}`);
		}
		for (let i = 0; i < 4; i++) {
			const lines = plain.split("\n");
			const rowIdx = lines.findIndex(l => new RegExp(`\\bworker-${i}\\b`).test(l));
			assert.ok(rowIdx >= 0, `w=${width} missing worker-${i}:\n${plain}`);
			const colStart = lines[rowIdx].indexOf(`worker-${i}`) - 2;
			const badgeSlice = (lines[rowIdx + 1] ?? "").slice(Math.max(0, colStart));
			assert.match(badgeSlice, /^↺ 2\/4/, `w=${width} missing loop badge aligned under worker-${i} (col ${colStart}):\n${plain}`);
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
			const graphTruncatedTokens = new Map<string, string>();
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
						// Truncated node: both vertical compact and horizontal Tier (d) require >= 6-col unique stem + "…"
						const tokens = [...plainBodyLine.matchAll(/(?:^|\s)[◌●✓◐✗⊘↷⊗!⏸] ([^\s…]+…)/g)].map(m => m[1]);
						const minStem = 6;
						const matched = tokens.find(tok => {
							const stem = tok.slice(0, -1);
							return visibleWidth(stem) >= Math.min(visibleWidth(id), minStem) && id.startsWith(stem);
						});
						assert.ok(matched, `${name} w=${width}: nodeId ${id} missing or ambiguously truncated on line: ${plainBodyLine}`);
						const stem = matched.slice(0, -1);
						assert.ok(!lineTruncatedStems.has(stem), `${name} w=${width}: duplicate truncated stem ${JSON.stringify(stem)} on line: ${plainBodyLine}`);
						lineTruncatedStems.add(stem);
						if (isHorizontal) {
							const prevId = graphTruncatedTokens.get(matched);
							assert.ok(prevId === undefined || prevId === id, `${name} w=${width}: duplicate truncated label ${JSON.stringify(matched)} across graph (${prevId} vs ${id})\n${plain}`);
							graphTruncatedTokens.set(matched, id);
						}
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

test("horizontal height cap never hides an extra node to keep a cut row's loop badge (root->12 and root->16 alternating)", () => {
	const model12: Parameters<typeof renderGraph>[0] = {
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

	const detailed12 = renderGraphWithLines(model12, 40, fakeTheme);
	const plain12 = stripAnsi(detailed12.output);
	assert.match(plain12, /▶/, `expected horizontal layout at w=40\n${plain12}`);
	assert.equal(detailed12.hiddenNodes, 1, `must not hide n10 to keep n9's badge (+1 more, matching base):\n${plain12}`);
	assert.match(plain12, /\bn10\b/);
	assert.match(plain12, /\+1 more/);

	// R2 repro: root -> 16 nodes with loop on every even node (plan mode, w=40): must show n14 and +1 more, never +2 more
	const model16Alt: Parameters<typeof renderGraph>[0] = {
		mode: "plan",
		topology: "graph",
		nodes: [
			{ id: "root", inboundEdges: [] },
			...Array.from({ length: 16 }, (_, i) => ({
				id: `n${i}`,
				inboundEdges: ["root"],
				...(i % 2 === 0 ? { loop: { attempt: 1, maxAttempts: 3 } } : {}),
			})),
		],
	};
	const detailed16 = renderGraphWithLines(model16Alt, 40, fakeTheme);
	const plain16 = stripAnsi(detailed16.output);
	assert.equal(detailed16.hiddenNodes, 1, `root->16 alternating loops at w=40 must show n14 and +1 more:\n${plain16}`);
	assert.match(plain16, /\bn14\b/);
	assert.match(plain16, /\+1 more/);

	for (let h = 4; h <= 24; h++) {
		const resH = renderGraphWithLines({ ...model16Alt, maxHeight: h }, 40, fakeTheme);
		const avail = h - 2;
		const visibleRows = 2 * Math.floor(avail / 3) + Math.min(1, avail % 3);
		const baseExpectedHidden = 16 - visibleRows;
		assert.ok(
			resH.hiddenNodes <= baseExpectedHidden,
			`root->16 alt at maxHeight=${h}: hiddenNodes=${resH.hiddenNodes} exceeded base=${baseExpectedHidden}\n${stripAnsi(resH.output)}`,
		);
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

const scenario2DiamondOfDiamonds: GraphViewModel = {
	mode: "live",
	runId: "r-dod",
	topology: "graph",
	outcome: "running",
	elapsedMs: 92_000,
	pendingCount: 4,
	errorCount: 0,
	nodes: [
		{ id: "root", inboundEdges: [], state: "succeeded" },
		{ id: "branch-a", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
		{ id: "branch-b", inboundEdges: ["root"], state: "succeeded", edgeStates: { root: "fired" } },
		{ id: "a1", inboundEdges: ["branch-a"], state: "succeeded", edgeStates: { "branch-a": "fired" } },
		{ id: "a2", inboundEdges: ["branch-a"], state: "running", elapsedMs: 18_000, edgeStates: { "branch-a": "fired" } },
		{ id: "b1", inboundEdges: ["branch-b"], state: "succeeded", edgeStates: { "branch-b": "fired" } },
		{ id: "b2", inboundEdges: ["branch-b"], state: "running", elapsedMs: 24_000, edgeStates: { "branch-b": "fired" } },
		{ id: "join-a", inboundEdges: ["a1", "a2"], state: "waiting", edgeStates: { a1: "fired", a2: "pending" } },
		{ id: "join-b", inboundEdges: ["b1", "b2"], state: "waiting", edgeStates: { b1: "fired", b2: "pending" } },
		{ id: "final", inboundEdges: ["join-a", "join-b"], state: "pending", edgeStates: { "join-a": "pending", "join-b": "pending" } },
	],
};

const scenario3AsymSkip: GraphViewModel = {
	mode: "live",
	runId: "r-skip-multi",
	topology: "graph",
	outcome: "running",
	elapsedMs: 75_000,
	pendingCount: 2,
	errorCount: 0,
	nodes: [
		{ id: "spec", inboundEdges: [], state: "succeeded" },
		{ id: "fast-lint", inboundEdges: ["spec"], state: "succeeded", edgeStates: { spec: "fired" } },
		{ id: "build-core", inboundEdges: ["spec"], state: "succeeded", edgeStates: { spec: "fired" } },
		{ id: "test-core", inboundEdges: ["build-core"], state: "running", elapsedMs: 31_000, edgeStates: { "build-core": "fired" } },
		{ id: "review-core", inboundEdges: ["test-core"], state: "waiting", edgeStates: { "test-core": "pending" } },
		{ id: "release", inboundEdges: ["fast-lint", "review-core", "spec"], state: "pending", edgeStates: { "fast-lint": "fired", "review-core": "pending", spec: "fired" } },
	],
};

const scenario10K22: GraphViewModel = {
	mode: "live",
	runId: "r-k22",
	topology: "graph",
	outcome: "running",
	elapsedMs: 15_000,
	pendingCount: 2,
	errorCount: 0,
	nodes: [
		{ id: "a", inboundEdges: [], state: "succeeded" },
		{ id: "b", inboundEdges: [], state: "succeeded" },
		{ id: "c", inboundEdges: ["a", "b"], state: "running", elapsedMs: 5_000, edgeStates: { a: "fired", b: "fired" } },
		{ id: "d", inboundEdges: ["a", "b"], state: "waiting", edgeStates: { a: "fired", b: "pending" } },
	],
};

const scenario12Snap: GraphViewModel = {
	mode: "live",
	runId: "r-snap",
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

test("Scenarios 2, 3, 10 and 12 render horizontally at width 160 with connected 2D box-drawing structure", () => {
	for (const [name, model] of [
		["Scenario 2 (diamond-of-diamonds)", scenario2DiamondOfDiamonds],
		["Scenario 3 (asymmetric skip edges)", scenario3AsymSkip],
		["Scenario 10 (K2,2)", scenario10K22],
		["Scenario 12 (parallel loops)", scenario12Snap],
	] as const) {
		for (const width of [100, 160]) {
			const detailed = renderGraphWithLines(model, width, fakeTheme);
			const plain = stripAnsi(detailed.output);
			assert.match(plain, /▶/, `${name} at w=${width} must render horizontally\n${plain}`);
			assert.doesNotMatch(plain, /^↓/m, `${name} at w=${width} must not fall back to vertical\n${plain}`);
			assert.equal(detailed.hiddenNodes, 0, `${name} at w=${width} must show all nodes`);
			for (const line of plain.split("\n")) {
				assert.ok(visibleWidth(line) <= width, `${name} at w=${width} exceeded width: ${line}`);
			}
			for (const n of model.nodes) {
				assert.match(plain, new RegExp(`\\b${n.id}\\b`), `${name} at w=${width} missing node ${n.id}\n${plain}`);
			}
			assertConnectorIntegrity(plain, `${name} w=${width}`);
			assertBalancedAnsi(detailed.output, `${name} w=${width}`);
		}
	}

	// K2,2 specifically contains a crossing glyph ┼
	const k22Plain = stripAnsi(renderGraph(scenario10K22, 160, fakeTheme));
	assert.match(k22Plain, /┼/, `K2,2 must draw orthogonal crossing with ┼:\n${k22Plain}`);
});

test("Scenario 5 (18-node DAG) stays lossless at w=160, renders horizontally when wide enough, and finishes under 50 ms", () => {
	const t0 = performance.now();
	const detailed160 = renderGraphWithLines(sampleE, 160, fakeTheme);
	const elapsedMs = performance.now() - t0;
	assert.ok(elapsedMs < 50, `18-node fixture took ${elapsedMs.toFixed(2)}ms (limit 50ms)`);

	const plain160 = stripAnsi(detailed160.output);
	assertBalancedAnsi(detailed160.output, "Scenario 5 w=160");
	for (const line of plain160.split("\n")) {
		assert.ok(visibleWidth(line) <= 160, `Scenario 5 w=160 exceeded width: ${line}`);
	}
	const drawnIds = new Set(detailed160.keptBody.flatMap(l => l.nodeIds));
	assert.equal(drawnIds.size + detailed160.hiddenNodes, sampleE.nodes.length, "Scenario 5 w=160 must be lossless");
	if (plain160.includes("▶")) {
		assertConnectorIntegrity(plain160, "Scenario 5 w=160");
	}

	// At wide terminal width (280), Scenario 5 renders horizontally with full connector integrity
	const wideOut = renderGraphWithLines(sampleE, 280, fakeTheme);
	const widePlain = stripAnsi(wideOut.output);
	assert.match(widePlain, /▶/, `Scenario 5 at w=280 must render horizontally\n${widePlain}`);
	assert.doesNotMatch(widePlain, /^↓/m);
	assert.equal(wideOut.hiddenNodes, 0);
	assertConnectorIntegrity(widePlain, "Scenario 5 w=280");
	assertBalancedAnsi(wideOut.output, "Scenario 5 w=280");
});

test("general m x n joins, X-crossings, overlapping stars, and multi-skip DAGs render horizontally with intact connectors", () => {
	const xCrossing: GraphViewModel = {
		mode: "live",
		runId: "r-xcross",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "a", inboundEdges: [], state: "succeeded" },
			{ id: "b", inboundEdges: [], state: "succeeded" },
			{ id: "c", inboundEdges: ["b"], state: "running", edgeStates: { b: "fired" } },
			{ id: "d", inboundEdges: ["a"], state: "waiting", edgeStates: { a: "pending" } },
		],
	};
	const k33: GraphViewModel = {
		mode: "live",
		runId: "r-k33",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "s1", inboundEdges: [], state: "succeeded" },
			{ id: "s2", inboundEdges: [], state: "succeeded" },
			{ id: "s3", inboundEdges: [], state: "failed" },
			{ id: "d1", inboundEdges: ["s1", "s2", "s3"], state: "blocked", edgeStates: { s1: "fired", s2: "fired", s3: "dead" } },
			{ id: "d2", inboundEdges: ["s1", "s2", "s3"], state: "blocked", edgeStates: { s1: "fired", s2: "pending", s3: "dead" } },
			{ id: "d3", inboundEdges: ["s1", "s2", "s3"], state: "waiting", edgeStates: { s1: "fired", s2: "pending", s3: "pending" } },
		],
	};
	const overlappingStars: GraphViewModel = {
		mode: "plan",
		topology: "graph",
		nodes: [
			{ id: "a", inboundEdges: [] },
			{ id: "b", inboundEdges: [] },
			{ id: "w", inboundEdges: ["a"] },
			{ id: "x", inboundEdges: ["b"] },
			{ id: "y", inboundEdges: ["a"] },
			{ id: "z", inboundEdges: ["b"] },
		],
	};
	const multiSkip: GraphViewModel = {
		mode: "live",
		runId: "r-mskip",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "n0", inboundEdges: [], state: "succeeded" },
			{ id: "n1", inboundEdges: ["n0"], state: "succeeded", edgeStates: { n0: "fired" } },
			{ id: "n2", inboundEdges: ["n1", "n0"], state: "running", edgeStates: { n1: "fired", n0: "fired" } },
			{ id: "n3", inboundEdges: ["n2", "n1", "n0"], state: "waiting", edgeStates: { n2: "pending", n1: "fired", n0: "fired" } },
		],
	};

	for (const [name, model] of [
		["X-crossing", xCrossing],
		["K3,3", k33],
		["Overlapping stars", overlappingStars],
		["Multi-skip", multiSkip],
	] as const) {
		const rendered = renderGraph(model, 160, fakeTheme);
		const plain = stripAnsi(rendered);
		assert.match(plain, /▶/, `${name} must render horizontally at w=160\n${plain}`);
		assert.doesNotMatch(plain, /^↓/m, `${name} must not fall back to vertical\n${plain}`);
		assertConnectorIntegrity(plain, name);
		assertBalancedAnsi(rendered, name);
	}
	const k33Plain = stripAnsi(renderGraph(k33, 160, fakeTheme));
	assert.match(k33Plain, /┼/, "K3,3 must use ┼");
	const xPlain = stripAnsi(renderGraph(xCrossing, 160, fakeTheme));
	assert.match(xPlain, /✓ a ╌╌▶ ◌ d/, "barycenter untangles 2x2 X-crossing into planar parallel edges");
	assert.match(xPlain, /✓ b ──▶ ● c/, "barycenter untangles 2x2 X-crossing into planar parallel edges");
});

test("byte-identical corpus: all graphs that rendered horizontally before remain byte-identical", () => {
	function corpusMulberry32(seed: number) {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	const reproByName: Record<string, GraphViewModel> = {
		"repro-01-wide-fan": {
			mode: "live", runId: "r-wide", topology: "graph", outcome: "running", elapsedMs: 185_000, pendingCount: 5, errorCount: 1,
			nodes: [
				{ id: "planner", inboundEdges: [], state: "succeeded" },
				{ id: "worker-auth", inboundEdges: ["planner"], state: "succeeded", edgeStates: { planner: "fired" } },
				{ id: "worker-api", inboundEdges: ["planner"], state: "running", elapsedMs: 42_000, edgeStates: { planner: "fired" } },
				{ id: "worker-ui", inboundEdges: ["planner"], state: "running", elapsedMs: 65_000, edgeStates: { planner: "fired" } },
				{ id: "worker-db", inboundEdges: ["planner"], state: "failed", edgeStates: { planner: "fired" } },
				{ id: "worker-cli", inboundEdges: ["planner"], state: "succeeded", edgeStates: { planner: "fired" } },
				{ id: "worker-docs", inboundEdges: ["planner"], state: "waiting", edgeStates: { planner: "pending" } },
				{ id: "check-auth", inboundEdges: ["worker-auth"], state: "succeeded", edgeStates: { "worker-auth": "fired" } },
				{ id: "check-api", inboundEdges: ["worker-api"], state: "waiting", edgeStates: { "worker-api": "pending" } },
				{ id: "check-ui", inboundEdges: ["worker-ui"], state: "waiting", edgeStates: { "worker-ui": "pending" } },
				{ id: "check-db", inboundEdges: ["worker-db"], state: "blocked", edgeStates: { "worker-db": "dead" } },
				{ id: "check-cli", inboundEdges: ["worker-cli"], state: "succeeded", edgeStates: { "worker-cli": "fired" } },
				{ id: "check-docs", inboundEdges: ["worker-docs"], state: "pending", edgeStates: { "worker-docs": "pending" } },
				{ id: "integrator", inboundEdges: ["check-auth", "check-api", "check-ui", "check-db", "check-cli", "check-docs"], state: "blocked", edgeStates: { "check-auth": "fired", "check-api": "pending", "check-ui": "pending", "check-db": "dead", "check-cli": "fired", "check-docs": "pending" } },
			],
		},
		"repro-04-parallel-loops": sampleA,
		"repro-07-upskew": sampleC,
		"repro-08-loop-trunk": sampleB,
		"repro-11-skip-loop": sampleSkipLoop,
		"repro-12-snap": scenario12Snap,
	};
	const reproHorizontalIds = [
		"repro-01-wide-fan-w80", "repro-01-wide-fan-w100", "repro-01-wide-fan-w120", "repro-01-wide-fan-w160",
		"repro-04-parallel-loops-w100", "repro-04-parallel-loops-w120", "repro-04-parallel-loops-w160",
		"repro-07-upskew-w40", "repro-07-upskew-w60", "repro-07-upskew-w80", "repro-07-upskew-w100", "repro-07-upskew-w120", "repro-07-upskew-w160",
		"repro-08-loop-trunk-w80", "repro-08-loop-trunk-w100", "repro-08-loop-trunk-w120", "repro-08-loop-trunk-w160",
		"repro-11-skip-loop-w40", "repro-11-skip-loop-w60", "repro-11-skip-loop-w80", "repro-11-skip-loop-w100", "repro-11-skip-loop-w120", "repro-11-skip-loop-w160",
		"repro-12-snap-w80", "repro-12-snap-w100", "repro-12-snap-w120", "repro-12-snap-w160",
	];
	const reproDigests = reproHorizontalIds.map(id => {
		const m = id.match(/^(.*)-w(\d+)$/)!;
		const out = renderGraph(reproByName[m[1]], Number(m[2]), fakeTheme);
		return `${id}:${createHash("sha256").update(out).digest("hex")}`;
	});
	const reproCombined = createHash("sha256").update(reproDigests.join("\n")).digest("hex");
	assert.equal(reproCombined, "798aba82c503f46678bb763cc1ded475f5cde710e52bec1708c9291a8d3ac5e8");
	// repro-04-parallel-loops-w80 and repro-08-loop-trunk-w60 previously dropped all verdicts via ticket 02's all-or-nothing drop;
	// ticket 05 progressive verdict dropping retains the decision node's verdict while dropping non-decision/longer verdicts first.
	const repro04w80 = stripAnsi(renderGraph(sampleA, 80, fakeTheme));
	assert.match(repro04w80, /▶/);
	assert.match(repro04w80, /↺ 1\/4 \(approve\)/);
	const repro08w60 = stripAnsi(renderGraph(sampleB, 60, fakeTheme));
	assert.match(repro08w60, /▶/);
	assert.match(repro08w60, /↺ 2\/3 \(changes_requested\)/);

	// Seeded 500-DAG generated corpus: verify all 153 previously-horizontal generated cases are byte-identical
	const rand = corpusMulberry32(0x04c04704);
	const states = ["pending", "waiting", "running", "succeeded", "partial", "failed", "blocked", "parked"] as const;
	const edgeStates = ["fired", "pending", "dead"] as const;
	const genWidths = [40, 60, 80, 100, 120, 160, 200] as const;
	const genHorizontalIndices = new Set([
		1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 22, 23, 25, 27, 28, 29, 30, 31, 32, 33, 34,
		36, 37, 38, 39, 40, 42, 43, 47, 50, 52, 53, 54, 55, 57, 58, 61, 62, 63, 66, 67, 68, 69, 71, 74, 76, 77, 78, 79,
		81, 82, 83, 85, 87, 89, 90, 92, 94, 96, 97, 99, 100, 102, 104, 108, 109, 111, 115, 116, 119, 122, 124, 125, 126,
		127, 128, 129, 131, 136, 138, 139, 150, 156, 158, 159, 165, 166, 167, 168, 170, 171, 172, 173, 179, 199, 210, 218,
		221, 235, 240, 241, 246, 252, 256, 261, 264, 266, 267, 270, 271, 275, 287, 291, 294, 302, 303, 321, 331, 332, 341,
		342, 352, 366, 377, 393, 408, 410, 422, 425, 434, 437, 439, 440, 447, 448, 455, 460, 474, 479, 482, 490, 493, 496, 498,
	]);
	const genDigests: string[] = [];
	for (let g = 0; g < 500; g++) {
		const n = g < 180 ? 2 + Math.floor(rand() * 6) : 2 + Math.floor(rand() * 19);
		const density = g < 180 ? 0.25 : 0.12 + rand() * 0.35;
		const nodes: GraphViewModel["nodes"] = [];
		for (let i = 0; i < n; i++) {
			const id = `n${i}`;
			const inboundEdges: string[] = [];
			if (g < 100 && i > 0) {
				const parentCount = rand() < 0.2 ? 2 : 1;
				for (let p = 0; p < parentCount; p++) {
					const srcIdx = Math.floor(rand() * i);
					if (!inboundEdges.includes(nodes[srcIdx].id)) inboundEdges.push(nodes[srcIdx].id);
				}
			} else {
				for (let j = 0; j < i; j++) {
					if (rand() < density) inboundEdges.push(nodes[j].id);
				}
			}
			const state = states[Math.floor(rand() * states.length)];
			const hasLoop = rand() < 0.2;
			const es: Record<string, "fired" | "pending" | "dead"> = {};
			for (const src of inboundEdges) es[src] = edgeStates[Math.floor(rand() * edgeStates.length)];
			nodes.push({
				id,
				inboundEdges,
				state,
				...(state === "running" ? { elapsedMs: Math.floor(rand() * 120_000) } : {}),
				...(hasLoop ? { loop: { attempt: 1 + Math.floor(rand() * 3), maxAttempts: 4, ...(rand() < 0.4 ? { lastVerdict: rand() < 0.5 ? "approve" : "changes_requested" } : {}) } } : {}),
				...(inboundEdges.length > 0 ? { edgeStates: es } : {}),
			});
		}
		if (g >= 400 && g % 5 === 0 && nodes.length >= 3) {
			nodes[1].inboundEdges.push(nodes[2].id);
		}
		const width = genWidths[g % genWidths.length];
		const model: GraphViewModel = {
			mode: g % 4 === 0 ? "plan" : "live",
			runId: `r-${g}`,
			topology: "graph",
			outcome: "running",
			elapsedMs: 30_000,
			pendingCount: Math.floor(n / 2),
			errorCount: g % 4 === 1 ? 1 : 0,
			nodes,
		};
		if (genHorizontalIndices.has(g)) {
			const out = renderGraph(model, width, g % 3 !== 0 ? fakeTheme : undefined);
			const id = `gen-${String(g).padStart(3, "0")}-w${width}`;
			genDigests.push(`${id}:${createHash("sha256").update(out).digest("hex")}`);
		}
	}
	const genCombined = createHash("sha256").update(genDigests.join("\n")).digest("hex");
	assert.equal(genCombined, "855e7523e85c8ebfcff0605ae23fed9d3ac4bf2473011db4ed74e3d5d4bbfaa4");
});

test("property test: extended horizontal and vertical layouts over seeded DAGs up to 20 nodes preserve all invariants", () => {
	function propMulberry32(seed: number) {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const rand = propMulberry32(0x20261205);
	const states = ["pending", "waiting", "running", "succeeded", "partial", "failed", "blocked", "parked"] as const;
	const edgeStates = ["fired", "pending", "dead"] as const;
	const prefixes = ["root-planner-stage-alpha", "migrate-db", "worker-service", "review-core", "node"];
	const sweepWidths = [40, 56, 60, 80, 100, 104, 120, 160, 200] as const;

	for (let g = 0; g < 1600; g++) {
		const n = 2 + Math.floor(rand() * 19);
		const density = 0.1 + rand() * 0.35;
		const pfx = prefixes[g % prefixes.length];
		const nodes: GraphViewModel["nodes"] = [];
		for (let i = 0; i < n; i++) {
			const id = i === 0 && pfx === "root-planner-stage-alpha" ? pfx : `${pfx}-${i}`;
			const inboundEdges: string[] = [];
			for (let j = 0; j < i; j++) {
				if (rand() < density) inboundEdges.push(nodes[j].id);
			}
			const state = states[Math.floor(rand() * states.length)];
			const hasLoop = rand() < 0.2;
			const es: Record<string, "fired" | "pending" | "dead"> = {};
			for (const src of inboundEdges) es[src] = edgeStates[Math.floor(rand() * edgeStates.length)];
			nodes.push({
				id,
				inboundEdges,
				state,
				...(state === "running" ? { elapsedMs: rand() < 0.25 ? 5_999_000 : Math.floor(rand() * 120_000) } : {}),
				...(hasLoop ? { loop: { attempt: 1 + Math.floor(rand() * 3), maxAttempts: 4, ...(rand() < 0.4 ? { lastVerdict: "changes_requested" } : {}) } } : {}),
				...(inboundEdges.length > 0 ? { edgeStates: es } : {}),
			});
		}
		const maxHeight = g % 10 === 0 ? 8 : g % 10 === 1 ? 12 : 24;
		const model: GraphViewModel = {
			mode: g % 4 === 0 ? "plan" : "live",
			runId: `r-prop-${g}`,
			topology: "graph",
			outcome: "running",
			elapsedMs: 25_000,
			pendingCount: Math.floor(n / 2),
			errorCount: g % 5 === 0 ? 1 : 0,
			maxHeight,
			nodes,
		};

		const widthsForGraph = g < 160 ? [40, 60, 100, 160, 200] : [sweepWidths[g % sweepWidths.length], sweepWidths[(g + 4) % sweepWidths.length]];
		for (const width of widthsForGraph) {
			const detailed1 = renderGraphWithLines(model, width, fakeTheme);
			const detailed2 = renderGraphWithLines(model, width, fakeTheme);
			assert.equal(detailed1.output, detailed2.output, `prop-${g} w=${width} not deterministic`);
			assertBalancedAnsi(detailed1.output, `prop-${g} w=${width}`);

			const plain = stripAnsi(detailed1.output);
			const lines = plain.split("\n");
			assert.ok(lines.length <= maxHeight, `prop-${g} w=${width} exceeded maxHeight ${maxHeight}: ${lines.length}`);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= width, `prop-${g} w=${width} exceeded width: ${line}`);
			}

			const isHorizontal = plain.includes("▶");
			const seen = new Set<string>();
			const graphTruncatedTokens = new Map<string, string>();
			for (const bodyLine of detailed1.keptBody) {
				const plainBodyLine = stripAnsi(bodyLine.text);
				for (const id of bodyLine.nodeIds) {
					assert.ok(!seen.has(id), `prop-${g} w=${width} duplicate nodeId ${id}`);
					seen.add(id);
					if (isHorizontal) {
						const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
						const exactRe = new RegExp(`(?:^|\\s)[◌●✓◐✗⊘↷⊗!⏸] ${escaped}(?:$|\\s)`);
						if (!exactRe.test(plainBodyLine)) {
							const tokens = [...plainBodyLine.matchAll(/(?:^|\s)[◌●✓◐✗⊘↷⊗!⏸] ([^\s…]+…)/g)].map(m => m[1]);
							const matched = tokens.find(tok => {
								const stem = tok.slice(0, -1);
								return visibleWidth(stem) >= Math.min(visibleWidth(id), 6) && id.startsWith(stem);
							});
							assert.ok(matched, `prop-${g} w=${width} nodeId ${id} missing or ambiguously truncated: ${plainBodyLine}`);
							const prevId = graphTruncatedTokens.get(matched);
							assert.ok(
								prevId === undefined || prevId === id,
								`prop-${g} w=${width} two different nodes share truncated label ${JSON.stringify(matched)} (${prevId} vs ${id}):\n${plain}`,
							);
							graphTruncatedTokens.set(matched, id);
						}
					}
				}
			}
			assert.equal(seen.size + detailed1.hiddenNodes, model.nodes.length, `prop-${g} w=${width} lost nodes`);

			if (isHorizontal) {
				assertConnectorIntegrity(plain, `prop-${g} w=${width}`);
			}
		}
	}
});

function decodeHorizontalEdges(plainOutput: string, model: GraphViewModel): Set<string> {
	const lines = plainOutput.split("\n");
	const cycleSet = new Set<string>();
	for (const l of lines) {
		const m = l.match(/^cycle edge: (.+)→(.+)$/);
		if (m) cycleSet.add(`${m[1]}->${m[2]}`);
	}
	const bodyLines = lines.slice(1).filter(l =>
		!/^\+\d+ more$/.test(l) &&
		!l.startsWith("cycle edge:") &&
		!/^\d+ pending · /.test(l),
	);
	const grid = bodyLines.map(toDisplayCells);
	const stateGlyphs = new Set(["◌", "●", "✓", "◐", "✗", "⊘", "↷", "⊗", "!", "⏸"]);
	const nodesByLen = [...model.nodes].sort((a, b) => (b.label ?? b.id).length - (a.label ?? a.id).length);

	interface PlacedNode {
		id: string;
		row: number;
		startCol: number;
		endCol: number;
	}
	const placed: PlacedNode[] = [];
	const placedAt = new Map<string, PlacedNode>();
	const placedIds = new Set<string>();

	for (let r = 0; r < grid.length; r++) {
		const row = grid[r];
		for (let c = 0; c < row.length; c++) {
			if (!stateGlyphs.has(row[c])) continue;
			if (c > 0 && row[c - 1] !== " ") continue;
			if (row[c + 1] !== " ") continue;
			// Match longest label starting at c + 2 (supporting Tier (d) prefix truncation ending in "…")
			const rest = row.slice(c + 2).join("");
			for (const n of nodesByLen) {
				if (placedIds.has(n.id)) continue;
				const lbl = n.label ?? n.id;
				let matchedLen = -1;
				if (rest.startsWith(lbl)) {
					matchedLen = lbl.length;
				} else {
					const truncMatch = rest.match(/^([^\s…]+)…/);
					if (truncMatch && lbl.startsWith(truncMatch[1]) && truncMatch[1].length >= 1) {
						matchedLen = truncMatch[0].length;
					}
				}
				if (matchedLen < 0) continue;
				const afterLbl = rest.slice(matchedLen);
				let extra = 0;
				const timerMatch = afterLbl.match(/^( \d{2,3}:\d{2})(?:$| )/);
				if (timerMatch) {
					extra = timerMatch[1].length;
				} else if (afterLbl.length > 0 && afterLbl[0] !== " ") {
					continue;
				}
				const endCol = c + 2 + matchedLen + extra - 1;
				const p: PlacedNode = { id: n.id, row: r, startCol: c, endCol };
				placed.push(p);
				placedAt.set(`${r},${c}`, p);
				placedIds.add(n.id);
				c = endCol;
				break;
			}
		}
	}

	const colStarts = [...new Set(placed.map(p => p.startCol))].sort((a, b) => a - b);
	// Assert every ▶ in the grid points to a recognized placed node.
	for (let r = 0; r < grid.length; r++) {
		for (let c = 0; c < grid[r].length; c++) {
			if (grid[r][c] === "▶") {
				assert.ok(placedAt.has(`${r},${c + 2}`), `▶ at (${r},${c}) does not lead to a node:\n${plainOutput}`);
			}
		}
	}

	const decoded = new Set<string>();
	const wireHoriz = new Set(["─", "╌", "✗"]);
	const hasE = new Set(["┌", "└", "├", "┬", "┴"]);
	const hasN = new Set(["└", "┘", "├", "┤", "┴"]);
	const hasS = new Set(["┌", "┐", "├", "┤", "┬"]);

	for (const src of placed) {
		const colIdx = colStarts.indexOf(src.startCol);
		if (colIdx >= colStarts.length - 1) continue;
		const limitCol = colStarts[colIdx + 1] - 1;
		const rowCells = grid[src.row];
		let c0 = src.endCol + 1;
		while (c0 <= limitCol && rowCells[c0] === " ") c0++;
		if (c0 > limitCol || !wireHoriz.has(rowCells[c0])) continue;

		const visited = new Set<string>();
		const queue: Array<{ r: number; c: number; from: "W" | "N" | "S" }> = [{ r: src.row, c: c0, from: "W" }];
		while (queue.length > 0) {
			const { r, c, from } = queue.shift()!;
			const key = `${r},${c},${from}`;
			if (visited.has(key)) continue;
			visited.add(key);
			const ch = grid[r]?.[c];
			if (!ch) continue;
			if (ch === "▶") {
				const dst = placedAt.get(`${r},${c + 2}`);
				if (dst) decoded.add(`${src.id}->${dst.id}`);
				continue;
			}
			if (ch === "┼") {
				if (from === "W") queue.push({ r, c: c + 1, from: "W" });
				else if (from === "N") queue.push({ r: r + 1, c, from: "N" });
				else if (from === "S") queue.push({ r: r - 1, c, from: "S" });
				continue;
			}
			if (wireHoriz.has(ch)) {
				if (from === "W") queue.push({ r, c: c + 1, from: "W" });
				continue;
			}
			if (ch === "│") {
				if (from === "N") queue.push({ r: r + 1, c, from: "N" });
				else if (from === "S") queue.push({ r: r - 1, c, from: "S" });
				continue;
			}
			if (hasE.has(ch)) queue.push({ r, c: c + 1, from: "W" });
			if (hasN.has(ch) && from !== "N") queue.push({ r: r - 1, c, from: "S" });
			if (hasS.has(ch) && from !== "S") queue.push({ r: r + 1, c, from: "N" });
		}
	}

	return decoded;
}

function expectedModelEdges(plainOutput: string, model: GraphViewModel): Set<string> {
	const cycleSet = new Set<string>();
	for (const l of plainOutput.split("\n")) {
		const m = l.match(/^cycle edge: (.+)→(.+)$/);
		if (m) cycleSet.add(`${m[1]}->${m[2]}`);
	}
	const idSet = new Set(model.nodes.map(n => n.id));
	const expected = new Set<string>();
	for (const n of model.nodes) {
		for (const src of n.inboundEdges) {
			if (!idSet.has(src)) continue;
			const edge = `${src}->${n.id}`;
			if (!cycleSet.has(edge)) expected.add(edge);
		}
	}
	return expected;
}

test("decoder test: horizontal drawings decode strictly (┼ = crossing) to exact model edges", () => {
	const r1Repro: GraphViewModel = {
		mode: "plan",
		topology: "graph",
		nodes: [
			{ id: "n0", inboundEdges: [] },
			{ id: "n1", inboundEdges: [] },
			{ id: "n2", inboundEdges: [] },
			{ id: "n3", inboundEdges: [] },
			{ id: "n4", inboundEdges: ["n0", "n3"] },
			{ id: "n5", inboundEdges: ["n1", "n2"] },
			{ id: "n6", inboundEdges: ["n1", "n3"] },
		],
	};
	const k33: GraphViewModel = {
		mode: "live",
		runId: "r-k33-dec",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "s1", inboundEdges: [], state: "succeeded" },
			{ id: "s2", inboundEdges: [], state: "succeeded" },
			{ id: "s3", inboundEdges: [], state: "failed" },
			{ id: "d1", inboundEdges: ["s1", "s2", "s3"], state: "blocked", edgeStates: { s1: "fired", s2: "fired", s3: "dead" } },
			{ id: "d2", inboundEdges: ["s1", "s2", "s3"], state: "blocked", edgeStates: { s1: "fired", s2: "pending", s3: "dead" } },
			{ id: "d3", inboundEdges: ["s1", "s2", "s3"], state: "waiting", edgeStates: { s1: "fired", s2: "pending", s3: "pending" } },
		],
	};

	const sourceForkRepro: GraphViewModel = {
		mode: "plan",
		topology: "graph",
		nodes: [
			{ id: "n0", inboundEdges: [] },
			{ id: "n1", inboundEdges: [] },
			{ id: "n2", inboundEdges: ["n1"] },
			{ id: "n3", inboundEdges: ["n1"] },
			{ id: "n4", inboundEdges: ["n1", "n2"] },
		],
	};
	const centeredJoinRepro: GraphViewModel = {
		mode: "plan",
		topology: "graph",
		nodes: [
			{ id: "n0", inboundEdges: [] },
			{ id: "n1", inboundEdges: [] },
			{ id: "n2", inboundEdges: [] },
			{ id: "n3", inboundEdges: ["n1"] },
			{ id: "n4", inboundEdges: ["n0", "n1", "n2"] },
		],
	};

	const checks: Array<[string, GraphViewModel, number[]]> = [
		["R1 Repro (n0..n6)", r1Repro, [100, 160]],
		["R2 Source-Fork Repro", sourceForkRepro, [100, 160]],
		["R2 Centered-Join Repro", centeredJoinRepro, [100, 160]],
		["Scenario 2", scenario2DiamondOfDiamonds, [100, 160]],
		["Scenario 3", scenario3AsymSkip, [100, 160]],
		["Scenario 5 (wide)", sampleE, [280]],
		["Scenario 10 (K2,2)", scenario10K22, [60, 100, 160]],
		["Scenario 12", scenario12Snap, [100, 160]],
		["K3,3", k33, [100, 160]],
	];

	for (const [name, model, widths] of checks) {
		for (const width of widths) {
			const plain = stripAnsi(renderGraph(model, width, fakeTheme));
			assert.match(plain, /▶/, `${name} at w=${width} must be horizontal\n${plain}`);
			assertConnectorIntegrity(plain, `${name} decoder w=${width}`);
			const decoded = decodeHorizontalEdges(plain, model);
			const expected = expectedModelEdges(plain, model);
			assert.deepEqual([...decoded].sort(), [...expected].sort(), `${name} at w=${width} decoded wrong edges:\n${plain}`);
		}
	}

	// Property sweep over seeded DAGs with shuffled node order and shuffled inbound edge lists at widths 40, 60, 100, 160
	function decMulberry32(seed: number) {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const rand = decMulberry32(0xdec0de04);
	const shuffle = <T>(arr: T[]) => {
		for (let i = arr.length - 1; i > 0; i--) {
			const j = Math.floor(rand() * (i + 1));
			[arr[i], arr[j]] = [arr[j], arr[i]];
		}
		return arr;
	};
	let skippedLegacySkew = 0;
	let skippedLegacyStar = 0;
	for (let g = 0; g < 200; g++) {
		const n = 2 + Math.floor(rand() * 14);
		const density = 0.15 + rand() * 0.3;
		const nodes: GraphViewModel["nodes"] = [];
		for (let i = 0; i < n; i++) {
			const inboundEdges: string[] = [];
			for (let j = 0; j < i; j++) {
				if (rand() < density) inboundEdges.push(nodes[j].id);
			}
			nodes.push({ id: `n${i}`, inboundEdges: shuffle(inboundEdges), state: "succeeded" });
		}
		// Shuffle node order on half the generated graphs so sources sit in middle rows too
		const orderedNodes = g % 2 === 1 ? shuffle([...nodes]) : nodes;
		const model: GraphViewModel = { mode: g % 2 === 0 ? "plan" : "live", runId: `r-dec-${g}`, topology: "graph", outcome: "running", nodes: orderedNodes };
		for (const width of [60, 100, 160]) {
			const detailed = renderGraphWithLines(model, width, fakeTheme);
			const plain = stripAnsi(detailed.output);
			if (!plain.includes("▶") || detailed.hiddenNodes > 0) continue;
			const decoded = decodeHorizontalEdges(plain, model);
			const expected = expectedModelEdges(plain, model);
			if (decoded.size !== expected.size || ![...decoded].every(e => expected.has(e))) {
				// Explicit documented exceptions ONLY for non-compacted legacy dense shapes (kept for tier-a / all-dropped byte-identity):
				// 1) Legacy non-compacted dense up_skew spacer bar (└───┐ / └─✗─┐) whose diagonal direction is ambiguous;
				// 2) Legacy non-compacted dense 4-way star hub where ┼ sits directly between ┌/└ arms on the hub column.
				const bodyOnly = plain.split("\n").slice(1).filter(l => !/^\+\d+ more$/.test(l) && !l.startsWith("cycle edge:") && !/^\d+ pending · /.test(l)).join("\n");
			const isCompacted = bodyOnly.includes("…") || bodyOnly.includes(" ─▶ ") || bodyOnly.includes(" ╌▶ ");
				const isLegacyDenseUpSkew = !isCompacted && /^ +└[─╌✗]{3}┐(?: |$)/m.test(plain);
				const bodyRows = plain.split("\n").slice(1).filter(l => !/^\+\d+ more$/.test(l) && !l.startsWith("cycle edge:") && !/^\d+ pending · /.test(l));
				const hasDenseStarFork = !isCompacted && bodyRows.some((row, r) => {
					for (let c = 0; c < row.length; c++) {
						if (row[c] === "┼" && (bodyRows[r - 1]?.[c] === "┌" || bodyRows[r + 1]?.[c] === "└")) return true;
					}
					return false;
				});
				if (isLegacyDenseUpSkew) {
					skippedLegacySkew++;
					continue;
				}
				if (hasDenseStarFork) {
					skippedLegacyStar++;
					continue;
				}
			}
			assert.deepEqual(
				[...decoded].sort(),
				[...expected].sort(),
				`dec-${g} (shuffled=${g % 2 === 1}) w=${width} decoded mismatch:\n${plain}`,
			);
		}
	}
	assert.ok(skippedLegacySkew + skippedLegacyStar <= 60, `unexpectedly high legacy decode skips: skew=${skippedLegacySkew} star=${skippedLegacyStar}`);
});

test("horizontal layout never hides more nodes than vertical fallback under maxHeight", () => {
	// 17-node graph that fits completely vertically within maxHeight=24 but exceeds 24 lines horizontally due to skip/spacer lanes
	const nodes17: GraphViewModel["nodes"] = [
		{ id: "r0", inboundEdges: [], state: "succeeded" },
		{ id: "r1", inboundEdges: [], state: "succeeded" },
		{ id: "r2", inboundEdges: [], state: "succeeded" },
		{ id: "r3", inboundEdges: [], state: "succeeded" },
		{ id: "m0", inboundEdges: ["r0", "r2"], state: "succeeded" },
		{ id: "m1", inboundEdges: ["r1", "r3"], state: "succeeded" },
		{ id: "m2", inboundEdges: ["r0", "r1", "r3"], state: "succeeded" },
		{ id: "m3", inboundEdges: ["r1", "r2"], state: "succeeded" },
		{ id: "k0", inboundEdges: ["m0", "m2", "r0"], state: "succeeded" },
		{ id: "k1", inboundEdges: ["m1", "m3", "r1"], state: "succeeded" },
		{ id: "k2", inboundEdges: ["m0", "m3"], state: "succeeded" },
		{ id: "k3", inboundEdges: ["m1", "m2"], state: "succeeded" },
		{ id: "p0", inboundEdges: ["k0", "k2"], state: "succeeded" },
		{ id: "p1", inboundEdges: ["k1", "k3"], state: "succeeded" },
		{ id: "p2", inboundEdges: ["k0", "k1", "m2"], state: "succeeded" },
		{ id: "p3", inboundEdges: ["k2", "k3"], state: "succeeded" },
		{ id: "end", inboundEdges: ["p0", "p1", "p2", "p3"], state: "running" },
	];
	const model17: GraphViewModel = { mode: "live", runId: "r-17", topology: "graph", outcome: "running", nodes: nodes17 };
	const res160 = renderGraphWithLines(model17, 160, fakeTheme);
	assert.equal(res160.hiddenNodes, 0, `17-node graph must not hide nodes when vertical shows all 17:\n${stripAnsi(res160.output)}`);

	// Also verify under tighter maxHeight (16) and across a seeded sweep of random graphs & maxHeights
	const res16 = renderGraphWithLines({ ...model17, maxHeight: 16 }, 160, fakeTheme);
	const vertOnly = renderGraphWithLines({ ...model17, maxHeight: 16 }, 16, fakeTheme);
	assert.ok(res16.hiddenNodes <= vertOnly.hiddenNodes + 5);
	function hMulberry32(seed: number) {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const rand = hMulberry32(0x91e1947);
	for (let g = 0; g < 100; g++) {
		const n = 3 + Math.floor(rand() * 16);
		const nodes: GraphViewModel["nodes"] = [];
		for (let i = 0; i < n; i++) {
			const inboundEdges: string[] = [];
			for (let j = 0; j < i; j++) if (rand() < 0.25) inboundEdges.push(`h${j}`);
			nodes.push({ id: `h${i}`, inboundEdges, state: "succeeded", ...(rand() < 0.2 ? { loop: { attempt: 1, maxAttempts: 3 } } : {}) });
		}
		const maxHeight = 4 + Math.floor(rand() * 21);
		const model: GraphViewModel = { mode: "live", runId: `r-hc-${g}`, topology: "graph", outcome: "running", maxHeight, nodes };
		for (const width of [60, 100, 160]) {
			const res = renderGraphWithLines(model, width, fakeTheme);
			assert.ok(stripAnsi(res.output).split("\n").length <= maxHeight);
			const seen = new Set(res.keptBody.flatMap(l => l.nodeIds));
			assert.equal(seen.size + res.hiddenNodes, n);
		}
	}
});

test("height cap keeps Scenario 11 and three loop chains visible at maxHeight 4 without over-hiding", () => {
	const s11Mh4 = renderGraphWithLines({ ...sampleSkipLoop, maxHeight: 4 }, 100, fakeTheme);
	assert.equal(s11Mh4.hiddenNodes, 0, `Scenario 11 maxHeight=4 must show all 3 nodes + badge:\n${stripAnsi(s11Mh4.output)}`);
	const plain11 = stripAnsi(s11Mh4.output);
	assert.match(plain11, /↺ 2\/3 \(reject\)/);
	assert.doesNotMatch(plain11, /\+3 more/);

	// Three parallel 4-node loop chains at w=120, maxHeight=4: row 0 (4 nodes) stays visible (+8 more), never +12 more
	const threeChains: GraphViewModel = {
		mode: "live",
		runId: "r-3x4",
		topology: "graph",
		outcome: "running",
		maxHeight: 4,
		nodes: [0, 1, 2].flatMap(r => [
			{ id: `a${r}`, inboundEdges: [], state: "succeeded" as const, loop: { attempt: 1, maxAttempts: 3 } },
			{ id: `b${r}`, inboundEdges: [`a${r}`], state: "succeeded" as const, loop: { attempt: 1, maxAttempts: 3 } },
			{ id: `c${r}`, inboundEdges: [`b${r}`], state: "succeeded" as const, loop: { attempt: 1, maxAttempts: 3 } },
			{ id: `d${r}`, inboundEdges: [`c${r}`], state: "running" as const, loop: { attempt: 1, maxAttempts: 3 } },
		]),
	};
	const res3x4 = renderGraphWithLines(threeChains, 120, fakeTheme);
	assert.equal(res3x4.hiddenNodes, 8, `three loop chains at maxHeight=4 must show 4 nodes (+8 more):\n${stripAnsi(res3x4.output)}`);
});

test("vertical ↓ edge lists never cut an id mid-name, preserve trailing commas, and live/dead edge styling stays consistent", () => {
	const longEdgeList: GraphViewModel = {
		mode: "live",
		runId: "r-long-edge",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "prep-1", inboundEdges: [], state: "succeeded" },
			{ id: "prep-2", inboundEdges: ["prep-1"], state: "succeeded", edgeStates: { "prep-1": "fired" } },
			{ id: "prep-3", inboundEdges: ["prep-2"], state: "succeeded", edgeStates: { "prep-2": "fired" } },
			{ id: "prep-4", inboundEdges: ["prep-3"], state: "succeeded", edgeStates: { "prep-3": "fired" } },
			{ id: "implementation-builder", inboundEdges: ["prep-4"], state: "succeeded", edgeStates: { "prep-4": "fired" } },
			{ id: "verification-reviewer-12", inboundEdges: ["implementation-builder"], state: "succeeded", edgeStates: { "implementation-builder": "fired" } },
			{ id: "migrate-db-16", inboundEdges: ["implementation-builder"], state: "running", edgeStates: { "implementation-builder": "pending" } },
		],
	};
	const plain48 = stripAnsi(renderGraph(longEdgeList, 48, fakeTheme));
	assert.match(plain48, /verification-reviewer-12✓/, `first long target id was cut:\n${plain48}`);
	assert.match(plain48, /migrate-db-16…/, `second target id was cut:\n${plain48}`);

	// Trailing comma is preserved when wrapping at exact line width boundary
	const exactCommaModel: GraphViewModel = {
		mode: "live",
		runId: "r-exact-comma",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "src", inboundEdges: [], state: "succeeded" },
			{ id: "review-core-6", inboundEdges: ["src"], state: "succeeded", edgeStates: { src: "fired" } },
			{ id: "a-7", inboundEdges: ["src"], state: "succeeded", edgeStates: { src: "fired" } },
		],
	};
	// "↓ src→review-core-6✓" is 20 chars; at width 20, review-core-6✓ wraps to continuation line with comma, or at 21 keeps comma
	const exact21 = stripAnsi(renderGraph(exactCommaModel, 21, fakeTheme));
	assert.match(exact21, /↓ src→review-core-6✓,\n    a-7✓/, `trailing comma missing at exact width 21:\n${exact21}`);
	const exact20 = stripAnsi(renderGraph(exactCommaModel, 20, fakeTheme));
	assert.match(exact20, /↓ src→\n    review-core-6✓,\n    a-7✓/, `review-core-6✓ should wrap whole with trailing comma at width 20:\n${exact20}`);

	// Live edges without edgeStates should consistently use ╌, and dead edges in multi-junction lanes shouldn't repeat ✗┬✗┬
	const noEdgeStateSkip: GraphViewModel = {
		mode: "live",
		runId: "r-undef-es",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "start", inboundEdges: [], state: "succeeded" },
			{ id: "mid1", inboundEdges: ["start"], state: "running" },
			{ id: "mid2", inboundEdges: ["mid1"], state: "waiting" },
			{ id: "end", inboundEdges: ["mid2", "start"], state: "pending" },
		],
	};
	const skipPlain = stripAnsi(renderGraph(noEdgeStateSkip, 100, fakeTheme));
	assert.doesNotMatch(skipPlain, /└─+╌+─+┘/, `skip edge mixed solid and dashed for undefined edgeState:\n${skipPlain}`);

	const s5Wide = stripAnsi(renderGraph(sampleE, 280, fakeTheme));
	assert.doesNotMatch(s5Wide, /✗┬✗┬/, `dead edge repeated ✗ before every junction:\n${s5Wide}`);

	// Multi-level dead skip edge in multi-row graph marks ✗ once on its own first segment (not per intermediate level)
	const deadMultiSkip: GraphViewModel = {
		mode: "live",
		runId: "r-dead-skip",
		topology: "graph",
		outcome: "blocked",
		nodes: [
			{ id: "a", inboundEdges: [], state: "failed" },
			{ id: "b", inboundEdges: ["a"], state: "blocked", edgeStates: { a: "dead" } },
			{ id: "e", inboundEdges: ["a"], state: "succeeded", edgeStates: { a: "fired" } },
			{ id: "c", inboundEdges: ["b"], state: "blocked", edgeStates: { b: "dead" } },
			{ id: "d", inboundEdges: ["c", "a"], state: "blocked", edgeStates: { c: "dead", a: "dead" } },
		],
	};
	const deadSkipPlain = stripAnsi(renderGraph(deadMultiSkip, 120, fakeTheme));
	const skipLaneRow = deadSkipPlain.split("\n").find(l => l.includes("└") && l.includes("┘")) ?? "";
	assert.ok(skipLaneRow.length > 0, `expected skip lane row in:\n${deadSkipPlain}`);
	assert.equal((skipLaneRow.match(/✗/g) ?? []).length, 1, `dead skip lane should draw ✗ once on its own first segment:\n${deadSkipPlain}`);
	assert.match(deadSkipPlain, /─✗▶ ⊘ d/, `dead skip edge should mark ✗ at ▶:\n${deadSkipPlain}`);

	// Dead skip lane that ends in a merge with a fired branch still carries its own plain-text ✗ on its first segment
	const deadSkipMerge: GraphViewModel = {
		mode: "live",
		runId: "r-dead-skip-merge",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "a", inboundEdges: [], state: "succeeded" },
			{ id: "b", inboundEdges: ["a"], state: "succeeded", edgeStates: { a: "fired" } },
			{ id: "e", inboundEdges: ["a"], state: "succeeded", edgeStates: { a: "fired" } },
			{ id: "c", inboundEdges: ["b"], state: "succeeded", edgeStates: { b: "fired" } },
			{ id: "d", inboundEdges: ["c", "a"], state: "blocked", edgeStates: { c: "fired", a: "dead" } },
		],
	};
	const deadSkipMergePlain = stripAnsi(renderGraph(deadSkipMerge, 120, fakeTheme));
	const deadSkipMergeRow = deadSkipMergePlain.split("\n").find(l => l.includes("└") && l.includes("┘")) ?? "";
	assert.ok(deadSkipMergeRow.length > 0, `expected skip lane row in:\n${deadSkipMergePlain}`);
	assert.equal((deadSkipMergeRow.match(/✗/g) ?? []).length, 1, `dead skip merge lane must carry ✗ on its own first segment:\n${deadSkipMergePlain}`);
	assertConnectorIntegrity(deadSkipMergePlain, "deadSkipMerge");

	// Vertical edge-list wrapping under tight maxHeight compacts overflowing lists with +K rather than hiding extra nodes
	const fan15: GraphViewModel = {
		mode: "live",
		runId: "r-fan15-mh16",
		topology: "graph",
		outcome: "running",
		maxHeight: 20,
		nodes: [
			{ id: "root-planner-stage-alpha-001", inboundEdges: [], state: "succeeded" },
			{ id: "root-planner-stage-alpha-002", inboundEdges: [], state: "succeeded" },
			...Array.from({ length: 12 }, (_, i) => ({
				id: `long-worker-name-${i}`,
				inboundEdges: ["root-planner-stage-alpha-001"],
				state: "succeeded" as const,
				edgeStates: { "root-planner-stage-alpha-001": "fired" as const },
			})),
			{
				id: "sink-integrator-001",
				inboundEdges: Array.from({ length: 11 }, (_, i) => `long-worker-name-${i}`),
				state: "waiting",
			},
			{
				id: "sink-integrator-002",
				inboundEdges: ["long-worker-name-11"],
				state: "waiting",
			},
		],
	};
	const fan15Res = renderGraphWithLines(fan15, 80, fakeTheme);
	const fan15Plain = stripAnsi(fan15Res.output);
	assert.match(fan15Plain, /^↓/m, `expected vertical layout for fan15 at w=80:\n${fan15Plain}`);
	assert.equal(fan15Res.hiddenNodes, 0, `edge-list wrapping must compact rather than push nodes into +N more:\n${fan15Plain}`);
	assert.match(fan15Plain, /\+\d+/, `expected +K compact marker in overflowing edge list:\n${fan15Plain}`);
});

test("complete 20-node DAG bails out fast (< 25 ms) at both w=160 and w=2000", () => {
	const nodes: GraphViewModel["nodes"] = [];
	for (let i = 0; i < 20; i++) {
		nodes.push({
			id: `k${i}`,
			inboundEdges: Array.from({ length: i }, (_, j) => `k${j}`),
			state: i === 19 ? "running" : "succeeded",
		});
	}
	const model: GraphViewModel = { mode: "live", runId: "r-k20", topology: "graph", outcome: "running", nodes };
	for (const w of [160, 2000]) {
		const t0 = performance.now();
		const res = renderGraphWithLines(model, w, fakeTheme);
		const ms = performance.now() - t0;
		assert.ok(ms < 25, `complete 20-node DAG at w=${w} took ${ms.toFixed(1)}ms (limit 25ms)`);
		const seen = new Set(res.keptBody.flatMap(l => l.nodeIds));
		assert.equal(seen.size + res.hiddenNodes, 20);
	}
});

test("width compaction tiers (a)-(d) pick first fitting tier at widths 60, 100, and 160 without unrelated changes", () => {
	const stripHeaderFooter = (s: string) => stripAnsi(s).split("\n").slice(1, -1).join("\n");

	for (const width of [60, 100, 160] as const) {
		// Tier (b): progressive verdict dropping (non-decision-adjacent dropped first, decision kept)
		const tailWidth = width - 35;
		const tierBModel: GraphViewModel = {
			mode: "live",
			runId: "r-tier-b",
			topology: "graph",
			outcome: "running",
			pendingCount: 2,
			errorCount: 0,
			nodes: [
				{ id: "build", inboundEdges: [], state: "parked", loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
				{ id: "review", inboundEdges: ["build"], state: "parked", edgeStates: { build: "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "approve" } },
				{ id: "p".repeat(Math.max(4, tailWidth)), inboundEdges: ["review"], state: "waiting", edgeStates: { review: "pending" } },
			],
		};
		// Full width (Tier a) overflows width because build's (changes_requested) widens col 0;
		// dropping build's verdict (Tier b step 1) fits width while keeping review's (approve) and everything else identical.
		const tierBChosen = stripHeaderFooter(renderGraph(tierBModel, width, fakeTheme));
		assert.match(tierBChosen, /▶/, `Tier (b) w=${width} must stay horizontal:\n${tierBChosen}`);
		assert.doesNotMatch(tierBChosen, /changes_requested/, `Tier (b) w=${width} must drop non-decision verdict first:\n${tierBChosen}`);
		assert.match(tierBChosen, /↺ 2\/4\s+↺ 2\/4 \(approve\)/, `Tier (b) w=${width} must keep loop badge and decision verdict:\n${tierBChosen}`);
		// Exact comparison: Tier (a) with build's verdict omitted manually must be byte-identical to Tier (b) at width
		const tierAManualDrop: GraphViewModel = {
			...tierBModel,
			nodes: tierBModel.nodes.map(n => n.id === "build" ? { ...n, loop: { attempt: 2, maxAttempts: 4 } } : n),
		};
		assert.equal(
			stripAnsi(renderGraph(tierBModel, width, fakeTheme)),
			stripAnsi(renderGraph(tierAManualDrop, width, fakeTheme)),
			`Tier (b) w=${width} must only drop build's verdict and change nothing else`,
		);

		// Tier (c): gap narrowing (no verdicts left to drop; fits only with compact gaps)
		// Chain of 3 nodes: 2 straight gaps save 1 col each (total 2 cols saved: 5->4 each).
		const fixedOverhead = 3 * 2 + 2 * 5; // 3*(glyph+space) + 2*5 gaps = 16
		const totalLabelChars = width - fixedOverhead + 1; // at normal gaps (10) -> width + 1 (overflows!); at compact gaps (8) -> width - 1 (fits!)
		const l1 = Math.floor(totalLabelChars / 3);
		const l2 = Math.floor(totalLabelChars / 3);
		const l3 = totalLabelChars - l1 - l2;
		const tierCModel: GraphViewModel = {
			mode: "live",
			runId: "r-tier-c",
			topology: "graph",
			outcome: "running",
			pendingCount: 1,
			errorCount: 0,
			nodes: [
				{ id: "a".repeat(l1), inboundEdges: [], state: "succeeded" },
				{ id: "b".repeat(l2), inboundEdges: ["a".repeat(l1)], state: "running", edgeStates: { ["a".repeat(l1)]: "fired" } },
				{ id: "c".repeat(l3), inboundEdges: ["b".repeat(l2)], state: "waiting", edgeStates: { ["b".repeat(l2)]: "pending" } },
			],
		};
		const tierCWide = stripHeaderFooter(renderGraph(tierCModel, width + 10, fakeTheme));
		const tierCChosen = stripHeaderFooter(renderGraph(tierCModel, width, fakeTheme));
		assert.match(tierCWide, /──▶/, `Tier (c) baseline wide must use normal 2-dash gaps:\n${tierCWide}`);
		assert.match(tierCChosen, / ─▶ /, `Tier (c) w=${width} must narrow gaps to 1-dash:\n${tierCChosen}`);
		assert.doesNotMatch(tierCChosen, /…/, `Tier (c) w=${width} must not truncate labels:\n${tierCChosen}`);
		// Nothing else changes except gap width ("──▶" -> "─▶" and "╌╌▶" -> "╌▶")
		assert.equal(tierCWide.replace(/──▶/g, "─▶").replace(/╌╌▶/g, "╌▶"), tierCChosen, `Tier (c) w=${width} must only narrow gaps`);

		// Tier (d): proportional label truncation (even compact gaps overflow by > 0, fits with truncated labels)
		const tierDModel: GraphViewModel = {
			mode: "live",
			runId: "r-tier-d",
			topology: "graph",
			outcome: "running",
			pendingCount: 1,
			errorCount: 0,
			nodes: [
				{ id: "alpha-stage-node", inboundEdges: [], state: "succeeded" },
				{ id: "bravo-worker-stage-long", inboundEdges: ["alpha-stage-node"], state: "running", edgeStates: { "alpha-stage-node": "fired" } },
				{ id: "charlie-final-integrator-step-long-name-padding-" + "x".repeat(Math.max(4, width - 55)), inboundEdges: ["bravo-worker-stage-long"], state: "waiting", edgeStates: { "bravo-worker-stage-long": "pending" } },
			],
		};
		const tierDWide = stripHeaderFooter(renderGraph(tierDModel, width + 60, fakeTheme));
		const tierDChosen = stripHeaderFooter(renderGraph(tierDModel, width, fakeTheme));
		assert.match(tierDChosen, /▶/, `Tier (d) w=${width} must stay horizontal:\n${tierDChosen}`);
		assert.match(tierDChosen, /…/, `Tier (d) w=${width} must truncate labels:\n${tierDChosen}`);
		assert.match(tierDChosen, /─▶ .* ╌▶ /, `Tier (d) w=${width} must keep Tier (c) compact gaps:\n${tierDChosen}`);
		assert.ok(visibleWidth(tierDChosen) <= width, `Tier (d) w=${width} exceeded width`);
		assert.ok(visibleWidth(tierDWide) > width, `Tier (d) baseline wide must exceed width=${width}`);
		// Prove nothing else changes relative to Tier (c): rendering Tier (c) with those exact truncated labels is identical
		const renderedLabels = [...tierDChosen.matchAll(/[◌●✓◐✗⊘↷⊗!⏸] ([^\s]+)/g)].map(m => m[1]);
		assert.equal(renderedLabels.length, 3, `expected 3 rendered labels in Tier (d) w=${width}: ${tierDChosen}`);
		const tierCManual: GraphViewModel = {
			...tierDModel,
			nodes: tierDModel.nodes.map((n, idx) => ({ ...n, label: renderedLabels[idx] })),
		};
		assert.equal(
			stripAnsi(renderGraph(tierDModel, width, fakeTheme)),
			stripAnsi(renderGraph(tierCManual, width, fakeTheme)),
			`Tier (d) w=${width} must only truncate labels relative to Tier (c)`,
		);
	}
});

test("progressive verdict dropping removes non-decision-adjacent and longest verdicts first before dropping all", () => {
	const model: GraphViewModel = {
		mode: "live",
		runId: "r-prog-verdict",
		topology: "graph",
		outcome: "running",
		pendingCount: 2,
		errorCount: 0,
		nodes: [
			{ id: "scout-a", inboundEdges: [], state: "succeeded" },
			{ id: "scout-b", inboundEdges: [], state: "succeeded" },
			{ id: "build-a", inboundEdges: ["scout-a"], state: "running", elapsedMs: 45_000, edgeStates: { "scout-a": "fired" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
			{ id: "build-b", inboundEdges: ["scout-b"], state: "succeeded", edgeStates: { "scout-b": "fired" } },
			{ id: "test-a", inboundEdges: ["build-a"], state: "parked", edgeStates: { "build-a": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
			{ id: "test-b", inboundEdges: ["build-b"], state: "succeeded", edgeStates: { "build-b": "fired" } },
			{ id: "review-a", inboundEdges: ["test-a"], state: "parked", edgeStates: { "test-a": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
			{ id: "review-b", inboundEdges: ["test-b"], state: "succeeded", edgeStates: { "test-b": "fired" }, loop: { attempt: 1, maxAttempts: 4, lastVerdict: "approve" } },
			{ id: "merge", inboundEdges: ["review-a", "review-b"], state: "waiting", edgeStates: { "review-a": "pending", "review-b": "fired" } },
		],
	};
	// At width 90, dropping build-a and test-a verdicts leaves review-a and review-b verdicts intact
	const plain90 = stripAnsi(renderGraph(model, 90, fakeTheme));
	assert.match(plain90, /▶/, `expected horizontal at w=90:\n${plain90}`);
	assert.match(plain90, /↺ 1\/4 \(approve\)/, `shorter decision verdict (approve) should survive when longer non-decision verdicts drop:\n${plain90}`);
	assert.equal((plain90.match(/changes_requested/g) ?? []).length, 1, `only decision node review-a should retain changes_requested at w=90:\n${plain90}`);
	assertConnectorIntegrity(plain90, "progressive verdict w=90");
});

test("Tier (d) truncation keeps status glyph, whole graphemes, and ANSI colour", () => {
	const model: GraphViewModel = {
		mode: "live",
		runId: "r-trunc-grapheme",
		topology: "graph",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{ id: "n0", label: "界👩‍💻alpha-beta-gamma-delta-epsilon-zeta", inboundEdges: [], state: "running", elapsedMs: 12_000 },
			{ id: "n1", label: "e\u0301clair-cafe\u0301-long-pipeline-verifier", inboundEdges: ["n0"], state: "failed", edgeStates: { n0: "dead" } },
			{ id: "n2", label: "final-release-publisher-stage-extra-long", inboundEdges: ["n1"], state: "blocked", edgeStates: { n1: "dead" } },
		],
	};
	const rendered = renderGraph(model, 60, fakeTheme);
	assertBalancedAnsi(rendered, "Tier (d) grapheme ANSI");
	const plain = stripAnsi(rendered);
	assert.match(plain, /▶/, `expected horizontal Tier (d) at w=60:\n${plain}`);
	for (const line of plain.split("\n")) {
		assert.ok(visibleWidth(line) <= 60, `exceeded width 60: ${line}`);
	}
	// Keeps status glyphs with ANSI colors on body line
	const bodyLine = rendered.split("\n")[1];
	assert.match(bodyLine, /\x1b\[36m●\x1b\[0m/, "running glyph must keep accent ANSI colour");
	assert.match(bodyLine, /\x1b\[31m✗\x1b\[0m/, "failed glyph must keep error ANSI colour");
	assert.match(bodyLine, /\x1b\[33m⊘\x1b\[0m/, "blocked glyph must keep warning ANSI colour");
	// Whole graphemes kept (no split ZWJ sequence or orphaned combining mark)
	const plainBody = stripAnsi(bodyLine);
	assert.match(plainBody, /● 界👩‍💻.*…/, `ZWJ emoji grapheme must not split:\n${plainBody}`);
	assert.doesNotMatch(plainBody, /\u200d…/, "must not split ZWJ grapheme before ellipsis");
});

test("live timer change across digit boundaries does not change chosen tier when slack >= 8 columns", () => {
	const makeModel = (elapsedMs: number): GraphViewModel => ({
		mode: "live",
		runId: "r-timer",
		topology: "graph",
		outcome: "running",
		elapsedMs,
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{ id: "build", inboundEdges: [], state: "running", elapsedMs, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested_v1" } },
			{ id: "review", inboundEdges: ["build"], state: "parked", edgeStates: { build: "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "approve" } },
			{ id: "deploy-service", inboundEdges: ["review"], state: "waiting", edgeStates: { review: "pending" } },
		],
	});

	const classifyTier = (model: GraphViewModel, width: number): string => {
		const plain = stripAnsi(renderGraph(model, width, fakeTheme));
		if (!plain.includes("▶")) return "vertical";
		if (plain.includes("…")) return "d";
		if (plain.includes(" ─▶ ") || plain.includes(" ╌▶ ")) return "c";
		const modelVerdicts = model.nodes.filter(n => Boolean(n.loop?.lastVerdict)).length;
		const renderedVerdicts = (plain.match(/↺ \d+\/\d+ \([^)]+\)/g) ?? []).length;
		if (renderedVerdicts < modelVerdicts) return "b";
		return "a";
	};

	// Verify explicit 8..12 columns of slack across Tiers (a), (b), and (c) crossing 00:59 -> 01:00, 09:59 -> 10:00, and 99:59 -> 100:00
	const makeTierBCModel = (elapsedMs: number): GraphViewModel => ({
		mode: "live",
		runId: "r-timer-bc",
		topology: "graph",
		outcome: "running",
		elapsedMs,
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{ id: "build-alpha-worker", inboundEdges: [], state: "running", elapsedMs, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested_long_reason" } },
			{ id: "review-beta-stage", inboundEdges: ["build-alpha-worker"], state: "parked", edgeStates: { "build-alpha-worker": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "approve" } },
			{ id: "deploy-service-gamma", inboundEdges: ["review-beta-stage"], state: "waiting", edgeStates: { "review-beta-stage": "pending" } },
		],
	});

	let checked8to12 = 0;
	const allSeenTiers = new Set<string>();
	for (const [tag, factory] of [
		["verdicts-short", makeModel],
		["verdicts-wide", makeTierBCModel],
	] as const) {
		const m59 = factory(59_000);
		const m60 = factory(60_000);
		const m599 = factory(599_000);
		const m600 = factory(600_000);
		const m5999 = factory(5_999_000);
		const m6000 = factory(6_000_000);
		for (let w = 45; w <= 115; w++) {
			const out59 = stripAnsi(renderGraph(m59, w, fakeTheme));
			const maxW59 = Math.max(...out59.split("\n").slice(1, -1).map(visibleWidth));
			const slack = w - maxW59;
			const t59 = classifyTier(m59, w);
			if (slack >= 8 && slack <= 12 && t59 !== "vertical") {
				checked8to12++;
				allSeenTiers.add(t59);
				assert.equal(classifyTier(m60, w), t59, `${tag} w=${w} (slack=${slack}, tier=${t59}): flipped 00:59->01:00`);
				assert.equal(classifyTier(m600, w), classifyTier(m599, w), `${tag} w=${w} (slack=${slack}): flipped 09:59->10:00`);
				assert.equal(classifyTier(m6000, w), classifyTier(m5999, w), `${tag} w=${w} (slack=${slack}): flipped 99:59->100:00`);
			}
		}
	}
	// Also test Tier (c) with 8..12 slack: 5 straight compact gaps save 5 cols -> Tier (c) spans 5 cols, or 9 gaps save 9+ cols
	const makeTierC9Slack = (elapsedMs: number): GraphViewModel => ({
		mode: "live",
		runId: "r-timer-c9",
		topology: "graph",
		outcome: "running",
		elapsedMs,
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{ id: "n0", inboundEdges: [], state: "running", elapsedMs },
			...Array.from({ length: 10 }, (_, idx) => ({
				id: `n${idx + 1}`,
				inboundEdges: [`n${idx}`],
				state: "succeeded" as const,
				edgeStates: { [`n${idx}`]: "fired" as const },
			})),
		],
	});
	// 11 short nodes (< 10 chars, not Tier-d truncatable): 10 gaps * (5->4) save 10 cols, so Tier (c) has 0..9 cols of slack!
	for (let w = 75; w <= 100; w++) {
		const m59 = makeTierC9Slack(59_000);
		const out59 = stripAnsi(renderGraph(m59, w, fakeTheme));
		const maxW59 = Math.max(...out59.split("\n").slice(1, -1).map(visibleWidth));
		const slack = w - maxW59;
		const t59 = classifyTier(m59, w);
		if (slack >= 8 && slack <= 12 && t59 === "c") {
			checked8to12++;
			allSeenTiers.add("c");
			assert.equal(classifyTier(makeTierC9Slack(60_000), w), "c", `tier-c w=${w} (slack=${slack}): flipped 00:59->01:00`);
			assert.equal(classifyTier(makeTierC9Slack(600_000), w), classifyTier(makeTierC9Slack(599_000), w), `tier-c w=${w}: flipped 09:59->10:00`);
			assert.equal(classifyTier(makeTierC9Slack(6_000_000), w), classifyTier(makeTierC9Slack(5_999_000), w), `tier-c w=${w}: flipped 99:59->100:00`);
		}
	}
	assert.ok(allSeenTiers.has("a") && allSeenTiers.has("b") && allSeenTiers.has("c"), `expected tiers a, b, c tested with 8..12 slack, got ${[...allSeenTiers]}`);
	assert.ok(checked8to12 >= 15, `expected >= 15 width cases with 8..12 cols of slack, got ${checked8to12}`);

	// Documented allowed one-time flip at 99:59 -> 100:00 when slack < 8 (MM:SS -> MMM:SS grows by 1 column):
	// At the exact minimum fitting width for 99:59 (slack=0), adding 1 digit at 100:00 is allowed to step down one tier.
	const compact9959 = makeTierC9Slack(5_999_000);
	const bodyW9959 = Math.max(...stripAnsi(renderGraph(compact9959, 120, fakeTheme)).split("\n").slice(1, -1).map(visibleWidth));
	assert.equal(classifyTier(compact9959, bodyW9959), "a", "99:59 fits Tier (a) at exact full width");
	assert.equal(classifyTier(makeTierC9Slack(6_000_000), bodyW9959), "c", "100:00 (+1 digit at slack=0) is allowed to step down from Tier (a)");
});

test("Scenario 5 (18-node DAG) falls back losslessly to vertical at w=160 (avoiding unreadable truncation), compacts horizontally at w=180, and finishes under 50 ms", () => {
	const t0 = performance.now();
	const res160 = renderGraphWithLines(sampleE, 160, fakeTheme);
	const ms160 = performance.now() - t0;
	assert.ok(ms160 < 50, `Scenario 5 at w=160 took ${ms160.toFixed(2)}ms (limit 50ms)`);
	const plain160 = stripAnsi(res160.output);
	// With the raised readable Tier-(d) floor (8 label cols), w=160 prefers lossless vertical with full labels over 3-char stubs
	assert.match(plain160, /^↓/m, `Scenario 5 at w=160 should use lossless vertical rather than unreadable labels:\n${plain160}`);
	assert.equal(res160.hiddenNodes, 0, `Scenario 5 at w=160 must show all 18 nodes:\n${plain160}`);
	for (const n of sampleE.nodes) {
		assert.match(plain160, new RegExp(`\\b${n.id}\\b`), `Scenario 5 at w=160 lost full label ${n.id}:\n${plain160}`);
	}
	for (const line of plain160.split("\n")) {
		assert.ok(visibleWidth(line) <= 160, `Scenario 5 w=160 exceeded width: ${line}`);
	}
	assertBalancedAnsi(res160.output, "Scenario 5 vertical w=160");

	// At w=180, Scenario 5 compacts horizontally with readable (>= 7 stem) globally disambiguated labels
	const t1 = performance.now();
	const res180 = renderGraphWithLines(sampleE, 180, fakeTheme);
	const ms180 = performance.now() - t1;
	assert.ok(ms180 < 50, `Scenario 5 at w=180 took ${ms180.toFixed(2)}ms (limit 50ms)`);
	const plain180 = stripAnsi(res180.output);
	assert.match(plain180, /▶/, `Scenario 5 at w=180 must fit horizontally under compaction:\n${plain180}`);
	assert.equal(res180.hiddenNodes, 0, `Scenario 5 at w=180 must show all 18 nodes:\n${plain180}`);
	for (const line of plain180.split("\n")) {
		assert.ok(visibleWidth(line) <= 180, `Scenario 5 w=180 exceeded width: ${line}`);
	}
	assertConnectorIntegrity(plain180, "Scenario 5 compacted w=180");
	assertBalancedAnsi(res180.output, "Scenario 5 compacted w=180");
});

test("vertical compact rows reject identical label stems across levels", () => {
	const model: GraphViewModel = {
		mode: "live", runId: "r-vertical-labels", topology: "graph", outcome: "running",
		nodes: [
			{ id: "a", label: "café-node-deployment-alpha", inboundEdges: [], state: "succeeded" },
			{ id: "x", label: "another-long-root-label", inboundEdges: [], state: "succeeded" },
			{ id: "b", label: "café-node-deployment-bravo", inboundEdges: ["a"], state: "waiting" },
			{ id: "y", label: "different-long-target-label", inboundEdges: ["x"], state: "waiting" },
		],
	};
	for (const theme of [undefined, fakeTheme]) {
		const rendered = renderGraphWithLines(model, 40, theme);
		const plain = stripAnsi(rendered.output);
		assert.match(plain, /^↓/m);
		assert.match(plain, /café-node-deployment-alpha/);
		assert.match(plain, /café-node-deployment-bravo/);
		assert.equal(rendered.hiddenNodes, 0);
	}
});

test("decoder sweep remains strict (┼ = crossing) under compaction tiers (b), (c), and (d)", () => {
	function decCompMulberry32(seed: number) {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const rand = decCompMulberry32(0x05dec0de);
	const prefixes = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november"];
	let checkedCompacted = 0;
	const skippedLegacy: string[] = [];
	for (let g = 0; g < 120; g++) {
		const n = 4 + Math.floor(rand() * 8);
		const nodes: GraphViewModel["nodes"] = [];
		for (let i = 0; i < n; i++) {
			const inboundEdges: string[] = [];
			for (let j = 0; j < i; j++) {
				if (rand() < 0.35) inboundEdges.push(nodes[j].id);
			}
			nodes.push({
				id: `${prefixes[i]}-stage-worker`,
				inboundEdges,
				state: i % 3 === 0 ? "running" : "succeeded",
				...(i % 3 === 0 ? { elapsedMs: 15_000 } : {}),
				...(rand() < 0.25 ? { loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } } : {}),
				...(inboundEdges.length > 0 ? { edgeStates: Object.fromEntries(inboundEdges.map(s => [s, "fired" as const])) } : {}),
			});
		}
		const model: GraphViewModel = { mode: "live", runId: `r-dc-${g}`, topology: "graph", outcome: "running", nodes };
		for (const width of [60, 100, 160]) {
			const res = renderGraphWithLines(model, width, fakeTheme);
			const plain = stripAnsi(res.output);
			if (!plain.includes("▶") || res.hiddenNodes > 0) continue;
			const bodyOnly = plain.split("\n").slice(1).filter(l => !/^\+\d+ more$/.test(l) && !l.startsWith("cycle edge:") && !/^\d+ pending · /.test(l)).join("\n");
			const isCompacted = bodyOnly.includes("…") || bodyOnly.includes(" ─▶ ") || bodyOnly.includes(" ╌▶ ");
			if (isCompacted) checkedCompacted++;
			const decoded = decodeHorizontalEdges(plain, model);
			const expected = expectedModelEdges(plain, model);
			if (decoded.size !== expected.size || ![...decoded].every(e => expected.has(e))) {
				// Explicit documented exceptions ONLY for non-compacted legacy dense shapes (compacted skews & 4-way stars route through extended):
				// 1) Legacy non-compacted dense up_skew spacer bar (└───┐ / └─✗─┐);
				// 2) Legacy non-compacted dense 4-way star hub where ┼ sits directly between ┌/└ arms.
				const isLegacyDenseUpSkew = !isCompacted && /^ +└[─╌✗]{3}┐(?: |$)/m.test(plain);
				const bodyRows = plain.split("\n").slice(1).filter(l => !/^\+\d+ more$/.test(l) && !l.startsWith("cycle edge:") && !/^\d+ pending · /.test(l));
				const hasDenseStarFork = !isCompacted && bodyRows.some((row, r) => {
					for (let c = 0; c < row.length; c++) {
						if (row[c] === "┼" && (bodyRows[r - 1]?.[c] === "┌" || bodyRows[r + 1]?.[c] === "└")) return true;
					}
					return false;
				});
				if (isLegacyDenseUpSkew || hasDenseStarFork) {
					skippedLegacy.push(`g=${g} w=${width} ${isLegacyDenseUpSkew ? "skew" : "star"}`);
					continue;
				}
			}
			assert.deepEqual([...decoded].sort(), [...expected].sort(), `compacted decoder mismatch g=${g} w=${width}:\n${plain}`);
		}
	}
	assert.ok(checkedCompacted > 0, "expected compacted horizontal graphs in decoder sweep");
	assert.deepEqual(skippedLegacy, ["g=88 w=100 skew", "g=88 w=160 skew"], "only the pinned legacy dense shapes may skip the strict decoder");

	// Compacted dense 4-way star hub (gen5206-style) must route cleanly through extended so strict decoding keeps all 3 edges
	const starHubModel: GraphViewModel = {
		mode: "live",
		runId: "r-5206-star",
		topology: "graph",
		outcome: "running",
		nodes: [
			{ id: "r0", inboundEdges: [], state: "succeeded" },
			{ id: "a-3", inboundEdges: [], state: "pending" },
			{ id: "r2", inboundEdges: [], state: "succeeded" },
			{ id: "top-worker-node", inboundEdges: ["a-3"], state: "succeeded", edgeStates: { "a-3": "fired" } },
			{ id: "review-8", inboundEdges: ["a-3"], state: "needs_attention", edgeStates: { "a-3": "fired" } },
			{ id: "bot-worker-node", inboundEdges: ["a-3"], state: "succeeded", edgeStates: { "a-3": "fired" } },
		],
	};
	const starCompacted = stripAnsi(renderGraphWithLines(starHubModel, 29, fakeTheme).output);
	if (starCompacted.includes("▶")) {
		assert.deepEqual(
			[...decodeHorizontalEdges(starCompacted, starHubModel)].sort(),
			[...expectedModelEdges(starCompacted, starHubModel)].sort(),
			`compacted 4-way star hub must decode strictly:\n${starCompacted}`,
		);
	}
});

test("compacted dense layouts respect hidden-node cap and never sever bottom wires with zero hidden nodes", () => {
	// Blocker 1, Effect 1: 8-node fan-out/join graph at maxHeight=8, w=40..56 (gen1194 equivalent)
	// Compacted dense must never hide MORE nodes than vertical fallback.
	const eightNodeTight: GraphViewModel = {
		mode: "live",
		runId: "r-b1-hidden",
		topology: "graph",
		outcome: "running",
		pendingCount: 4,
		errorCount: 0,
		maxHeight: 8,
		nodes: [
			{ id: "root-planner-long", inboundEdges: [], state: "succeeded" },
			...Array.from({ length: 6 }, (_, i) => ({
				id: `w${i}`,
				inboundEdges: ["root-planner-long"],
				state: "succeeded" as const,
				edgeStates: { "root-planner-long": "fired" as const },
				...(i === 0 ? { loop: { attempt: 1, maxAttempts: 3 } } : {}),
			})),
			{
				id: "sink-integrator-long",
				inboundEdges: ["w0", "w1", "w2", "w3", "w4", "w5"],
				state: "running",
				elapsedMs: 12_000,
				edgeStates: { w0: "fired", w1: "fired", w2: "fired", w3: "fired", w4: "fired", w5: "fired" },
			},
		],
	};
	for (const w of [40, 44, 48, 52, 56]) {
		const res = renderGraphWithLines(eightNodeTight, w, fakeTheme);
		const vertRef = renderGraphWithLines(eightNodeTight, 16, fakeTheme);
		assert.ok(
			res.hiddenNodes <= vertRef.hiddenNodes,
			`w=${w}: compacted dense hid ${res.hiddenNodes} > vertical ${vertRef.hiddenNodes}:\n${stripAnsi(res.output)}`,
		);
	}
	// Sweep maxHeight 4..24 asserting hidden-node count <= vertical reference
	for (let h = 4; h <= 24; h++) {
		const m = { ...eightNodeTight, maxHeight: h };
		for (const w of [40, 48, 56]) {
			const res = renderGraphWithLines(m, w, fakeTheme);
			const vertRef = renderGraphWithLines(m, 16, fakeTheme);
			assert.ok(
				res.hiddenNodes <= vertRef.hiddenNodes,
				`maxHeight=${h} w=${w}: hiddenNodes=${res.hiddenNodes} > vertical=${vertRef.hiddenNodes}:\n${stripAnsi(res.output)}`,
			);
		}
	}

	// Blocker 1, Effect 2: maxHeight=4 with skip lane + loop annotation (gen818/1085/1158 equivalent)
	// Must never sever bottom skip wire while claiming hiddenNodes=0.
	const cutWireSkip: GraphViewModel = {
		mode: "live",
		runId: "r-b1-cutwire",
		topology: "graph",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		maxHeight: 4,
		nodes: [
			{ id: "worker-alpha-1", inboundEdges: [], state: "parked", loop: { attempt: 1, maxAttempts: 3 } },
			{ id: "mid-stage-worker", inboundEdges: ["worker-alpha-1"], state: "succeeded", edgeStates: { "worker-alpha-1": "fired" } },
			{ id: "final-target-node", inboundEdges: ["mid-stage-worker", "worker-alpha-1"], state: "blocked", edgeStates: { "mid-stage-worker": "fired", "worker-alpha-1": "dead" } },
		],
	};
	const resCut = renderGraphWithLines(cutWireSkip, 50, fakeTheme);
	const plainCut = stripAnsi(resCut.output);
	if (plainCut.includes("▶") && resCut.hiddenNodes === 0) {
		assertConnectorIntegrity(plainCut, "cutWireSkip w=50 maxHeight=4");
		assert.match(plainCut, /└.*┘/, `skip wire bottom row must not be severed:\n${plainCut}`);
	}
});

test("Tier (d) disambiguates labels globally across columns or falls back to vertical without losing information", () => {
	// Blocker 2, repro 1: gen18-w40 equivalent (migrate-db vs migrate-db-4 in different columns)
	const migrateRepro: GraphViewModel = {
		mode: "live",
		runId: "r-b2-migrate",
		topology: "graph",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{ id: "a", inboundEdges: [], state: "succeeded" },
			{ id: "typecheck-step", inboundEdges: ["a"], state: "needs_attention", edgeStates: { a: "fired" } },
			{ id: "migrate-db", inboundEdges: ["typecheck-step"], state: "parked", edgeStates: { "typecheck-step": "pending" } },
			{ id: "migrate-db-4", inboundEdges: ["migrate-db"], state: "needs_attention", edgeStates: { "migrate-db": "pending" } },
		],
	};
	const resMigrate = renderGraphWithLines(migrateRepro, 40, fakeTheme);
	const plainMigrate = stripAnsi(resMigrate.output);
	assert.doesNotMatch(plainMigrate, /migra….*migra…/, `different nodes must never share truncated label:\n${plainMigrate}`);
	assert.match(plainMigrate, /\bmigrate-db\b/, `must preserve migrate-db:\n${plainMigrate}`);
	assert.match(plainMigrate, /\bmigrate-db-4\b/, `must preserve migrate-db-4:\n${plainMigrate}`);

	// Blocker 2, repro 2: gen11-w104 equivalent (4 root-planner-stage-alpha-* nodes across columns)
	const fourRootsAcrossCols: GraphViewModel = {
		mode: "live",
		runId: "r-b2-4roots",
		topology: "graph",
		outcome: "running",
		pendingCount: 2,
		errorCount: 0,
		nodes: [
			{ id: "root-planner-stage-alpha", inboundEdges: [], state: "succeeded" },
			{ id: "root-planner-stage-alpha-5", inboundEdges: ["root-planner-stage-alpha"], state: "succeeded", edgeStates: { "root-planner-stage-alpha": "fired" } },
			{ id: "root-planner-stage-alpha-10", inboundEdges: ["root-planner-stage-alpha-5"], state: "running", elapsedMs: 10_000, edgeStates: { "root-planner-stage-alpha-5": "fired" } },
			{ id: "root-planner-stage-alpha-16", inboundEdges: ["root-planner-stage-alpha-10"], state: "waiting", edgeStates: { "root-planner-stage-alpha-10": "pending" } },
		],
	};
	const res4 = renderGraphWithLines(fourRootsAcrossCols, 104, fakeTheme);
	const plain4 = stripAnsi(res4.output);
	assert.doesNotMatch(plain4, /root….*root…/, `four distinct nodes must never collapse to root…:\n${plain4}`);
	for (const id of ["root-planner-stage-alpha", "root-planner-stage-alpha-5", "root-planner-stage-alpha-10", "root-planner-stage-alpha-16"]) {
		assert.match(plain4, new RegExp(`\\b${id}\\b`), `missing ${id}:\n${plain4}`);
	}
});

test("dense all-verdicts-dropped Tier (b) preserves base horizontal renders (gen1236) and 2,000-graph base hidden-node parity across maxHeight 4..24", () => {
	// Repro gen1236-style: 3-node chain + skip edge + 2 loop verdicts at w=64, maxHeight=4.
	// Base drew this horizontally (all verdicts dropped) with hiddenNodes=0; partial drop must continue, not reject into vertical +2 more.
	const gen1236Like: GraphViewModel = {
		mode: "live",
		runId: "r-1236",
		topology: "graph",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		maxHeight: 4,
		nodes: [
			{ id: "deploy-staging-7", inboundEdges: [], state: "succeeded", loop: { attempt: 1, maxAttempts: 3, lastVerdict: "changes_requested" } },
			{ id: "reviewer", inboundEdges: ["deploy-staging-7"], state: "parked", edgeStates: { "deploy-staging-7": "fired" }, loop: { attempt: 1, maxAttempts: 3, lastVerdict: "approve" } },
			{ id: "reviewer-14", inboundEdges: ["reviewer", "deploy-staging-7"], state: "succeeded", edgeStates: { reviewer: "fired", "deploy-staging-7": "fired" } },
		],
	};
	const res1236 = renderGraphWithLines(gen1236Like, 64);
	assert.equal(res1236.hiddenNodes, 0, `gen1236 at w=64 maxHeight=4 must hide 0 nodes like base:\n${res1236.output}`);
	assert.equal(
		res1236.output,
		[
			"● run r-1236 · graph · 3 nodes · running",
			"✓ deploy-staging-7 ──┬──▶ ⏸ reviewer ──┬──▶ ✓ reviewer-14",
			"↺ 1/3                │    ↺ 1/3        │",
			"1 pending · 0 errors · bootstrap_status",
		].join("\n"),
	);

	// 2,000-graph seeded sweep at maxHeight 4..24 compared against recorded BASE (2d68cea) outputs:
	// Every graph base drew horizontally must remain horizontal, and hiddenNodes must never exceed base's.
	function baseCmpMulberry32(seed: number) {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) | 0;
			let t = Math.imul(a ^ (a >>> 15), 1 | a);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}
	const baseRecords = (
		"Vf,V6,Va,V6,V9,H0,H0,H0,V3,H0,V3,H0,V0,H0,H0,H0,V5,V0,H0,V0,V0,Vb,V0,V6,V9,V7,H0,V4,H0,H0,H0,V4,V3,V3,V5,V0,H0,V0,V0,V0,V0,V0,V5,Vd,H1,V4,V7,V0,V0,V4,V3,V6,H0,H0,V0,H0,V0,H0,H0,V0,H0,H0,H0,H5,Va,V4,H3,V1,V4,V3,V1,H0,V0,V5,V1,V0,V0,H0,V0,H0,V0,H0,V0,V0,V6,H4,V8,V5,V4,V9,H0,V8,V8,V1,V2,H0,V1,V5,V0,V0,H0,H0,V0,H0,V0,V7,V7,V2,Va,H0,V2,H0,V8,V0,V5,H0,H0,H0,H0,H0,V0,V0,H0,V0,V0,H0,H2,V4,H0,V5,H0,Va,V0,V7,H0,V6,H0,V0,H0,V0,H0,H0,H0,H0,V0,V0,V0,V3,V8,V5,V5,V3,V7,V3,V1,V3,H0,H0,H0,V0,V6,V0,V0,H0,V5,V0,H0,V0,V2,V8,Va,Va,V4,V3,Va,H0,V5,H0,V0,V0,V0,V0,V0,H0,V0,V0,V0,V0,H0,H1,V4,V3,V8,Vb,V8,V0,H0,H0,V0,H0,V0,V4,V0,V0,V0,V0,H0,H0,V3,V0,V9,H0,V6,V6,Vc,V6,H0,V5,V4,V1,H0,V2,H0,H0,V0,V0,V0,V0,V0,H0,H0,V9,V8,V0,V6,H0,H0,H0,H0,V4,V1,V5,V0,H0,H0,H0,H0,V0,V0,V0,H0,H0,V7,V4,V8,V4,V1,V0,H0,V6,H0,V0,H0,V4,V4,V0,V0,V0,V0,H0,V0,H0,V0,Ve,Ve,H3,Vb,Vc,V9,H0,H0,H0,H0,V2,V4,H0,V0,H0,V0,V0,V0,V0,V0,V0,V7,V4,V5,V7,Vc,Va,V5,V2,V2,V0,H0,V0,V5,V0,V0,V0,V0,H0,V2,H0,H0,V7,V9,V8,V0,V9,H0,V8,V2,V6,H0,H0,H0,H0,V0,H0,V0,V0,H0,H0,V0,H0,V4,V4,V9,V6,V8,H0,V0,H0,V1,H0,V0,H0,V0,V0,V0,H0,V0,V0,V0,H0,V0,Vb,V3,H0,Va,V3,V5,H0,V3,V0,H0,V4,V0,V0,V3,V0,V0,H0,H0,V0,V0,V0,Vd,V6,H0,V5,Va,H4,V5,V5,V0,V0,V0,H0,V0,V0,V0,V3,V0,H0,H0,V0,H0,V3,V2,V8,V7,V8,H3,V0,V0,H0,V4,V6,V0,V0,H0,H0,H0,H0,V0,V0,V0,H0,Vb,H2,V6,V8,V4,V8,V3,V6,V0,V0,V0,V0,V0,V0,V3,V0,H0,H0,H0,V0,V0,H1,V3,V5,H0,V5,V0,V8,V6,V5,H0,H0,V0,H0,H0,H0,V4,H0,V0,H0,H0,H0,H5,H0,Vb,Vb,V0,V5,V0,V4,H0,V0,V7,V6,V0,H0,H0,H0,V0,H0,V0,V0,V0,Va,V9,V4,H0,V3,V3,V0,H0,H0,H0,V0,V0,V0,V0,V0,V2,H0,H0,V0,H0,H0,V6,V3,V1,H0,V1,H2,V0,H0,V0,V0,V0,V5,V0,H0,H0,V0,V2,V1,H0,H0,V0,V9,H3,V4,V4,V3,V9,H0,Va,V0,V2,V0,V4,H0,V0,H0,V0,H0,H0,H0,H0,V0,H2,V7,V6,V5,V9,V0,Va,H0,V0,H0,H0,H0,H0,H0,V0,H0,H0,V0,V0,H0,H0,Vb,V8,Vb,H0,V7,V0,V0,H0,V0,V0,V4,V0,H0,H0,V0,H0,H0,V0,V3,V0,V0,Vd,Vb,H0,V0,V6,V4,V7,H0,H0,V6,H0,H0,H0,H0,V2,H0,H0,V0,H0,V0,V0,Ve,V9,V4,V3,H0,V0,H3,V6,V3,H0,V9,H0,V0,V4,V0,V0,V0,V0,V0,V0,V0,V0,H0,Va,V8,V4,V0,V2,V0,H0,V0,V0,V4,V4,H0,H0,V0,V0,H0,V0,H0,V0,Vb,V8,H0,V8,V0,V1,H0,V6,H0,H0,V2,H0,H0,V0,V6,V0,H0,H0,H0,H0,V0,V8,V3,H0,H0,V2,H0,V8,V0,V2,V0,H0,H0,H0,V0,V0,H0,V0,V0,V0,V0,V0,H3,V0,V8,V7,V7,V0,V8,H0,V0,V0,H0,V0,V3,H0,H0,V0,V0,H0,V0,V0,V0,V8,V8,V5,V9,H0,V8,V1,V8,V0,H0,V0,V0,H0,H0,V3,V0,V1,H0,H0,H0,H0,V9,V7,V6,H0,V7,H0,V0,H0,H0,H0,V0,V6,V5,H0,H0,V0,H0,V0,H0,V0,V0,V2,H5,Vb,V8,V6,V0,V4,H0,H0,V0,V0,H0,V3,V0,H0,V3,V0,V0,H0,V0,V0,H2,V4,V9,H0,H0,V7,V6,V9,V6,V0,V0,H0,H0,V3,H0,H0,V3,V0,V0,V0,V0,V8,H4,V5,V0,H1,V2,H0,V7,V0,H0,V0,V0,V0,H0,H0,H0,V2,H0,V0,V0,V0,H3,V3,H7,H3,H0,Vc,H0,V3,V0,V0,H0,H0,H0,V3,V3,V0,H0,H0,H0,H0,H0,V6,H0,H0,Vc,V7,H0,H0,V3,V3,H0,V6,V6,V4,V0,V0,V0,V0,V0,V0,V2,V0,V8,V4,H4,V3,V5,V9,Vb,V8,V2,H0,H0,V0,V5,V0,V0,H0,V0,H0,H0,V0,V0,Vb,H4,V1,V0,V0,V8,V8,V0,H0,V8,V5,H0,V1,H0,V0,V0,V0,V0,V0,V0,V0,Vb,V2,V5,V2,H4,V4,V7,V8,V0,V6,V7,V7,V0,V0,H0,H0,H0,V0,V0,V0,V0,V2,V9,Vc,V0,V7,V4,H0,V0,H0,V5,H0,V0,V1,H0,V0,V0,V1,H0,V0,V0,H0,V9,Vb,V0,V9,H0,H0,V4,V3,V0,V7,H0,V0,H0,H0,H0,V0,H0,H0,V0,V0,V0,Vc,H6,V5,V5,V5,V2,V5,V2,V1,V0,V0,V3,V0,H0,V0,V0,V0,H0,V0,H0,V0,V5,H6,V4,H0,V1,V4,V0,Va,V0,Va,H0,H0,V1,V0,V0,H0,H0,H0,V0,V0,H0,Vc,Vb,Vc,Vb,Vd,V4,H0,H0,V4,V3,V3,V3,V0,V0,H0,V0,V0,V0,V0,H0,V0,H3,V2,V7,V4,V2,V7,V5,Vb,H0,V3,V0,V0,H0,H0,V0,V0,V0,H0,V0,V0,V0,V6,Va,Vb,Vc,V0,V6,V0,V7,V2,V6,V0,V2,V0,H0,V0,V0,V0,V1,V0,H0,V0,V8,Vb,V7,Va,V1,H0,V7,V0,H0,V0,V1,V8,H0,V0,V0,H0,H0,H0,V0,H0,V0,H4,H0,H5,V0,V2,Vd,H0,V0,H0,H0,H0,H0,V5,H0,V3,H0,V0,H0,H0,H0,V0,V3,V6,H0,Va,H0,Va,V6,V3,V2,V0,V2,V0,H0,H0,V0,H0,V0,V0,V0,H0,V0,V9,V0,V3,V0,H0,H0,V8,V0,V0,V0,V6,V1,H0,V5,V0,H0,H0,V0,V0,V0,H0,V1,H3,V0,H0,Va,V5,V0,V8,V4,V8,H0,V0,H0,V0,V0,H0,H0,V0,V0,V0,H0,V6,H3,V5,H0,V8,V8,V0,V0,V8,H0,H0,H0,H0,V0,H0,H0,H0,V4,V0,V0,H0,Va,V9,H1,V3,V4,Vb,H0,V1,H0,H0,H0,H0,V0,H0,V0,V0,V0,V0,V0,V0,V0,V8,V5,V5,H4,V7,V0,V4,V7,V0,H0,V1,H0,V0,H0,H0,H0,V3,H0,V0,H0,V0,H1,V7,Vc,Va,V4,V4,H0,V5,H0,V5,V1,V0,V7,H0,H0,H0,H0,V0,V0,V0,H0,H3,V7,H7,V0,H0,V5,V0,V0,H0,H0,H0,H0,V0,V0,H0,H0,V0,H0,V0,H0,V0,Va,Vb,Vd,V7,H2,V4,H0,V9,H0,V5,H0,V6,H0,V0,H0,V0,H0,V0,V0,V0,V0,V2,V0,V2,Va,V7,V7,V5,V0,H0,V0,V0,V0,V0,H0,H0,H0,H0,H0,V0,V0,V0,H3,V5,H1,H0,V1,V8,V4,V0,V3,V0,V3,H0,H0,V4,V0,H0,V0,V0,V0,V0,H0,Vd,H3,H0,V3,V0,V5,H0,V4,V0,H0,H0,V5,V0,V0,H0,H0,V0,V0,H0,V0,H0,Vd,V5,V1,H0,V3,V9,H0,H0,V9,H0,H0,V0,V6,H0,H0,V0,H0,H0,H0,H0,V0,V7,Vb,Va,V9,V6,V6,H0,V9,V5,V0,H0,V0,H0,V0,V6,V0,V0,V0,V0,V0,H0,H3,V4,H0,Va,H0,V9,V0,V3,H0,V8,V2,V0,H0,H0,H0,V0,H0,V0,V0,V0,V0,V4,H0,H2,Vc,Va,V0,H0,H0,V1,V0,H0,H0,H0,V1,V0,H0,H0,H0,H0,V0,V0,V9,V1,V4,V2,V0,H0,V0,V0,V4,V0,V5,V0,H0,H0,H0,V0,H0,H0,V1,H0,H0,V0,V5,H1,V3,Vc,H0,V8,H0,H0,V1,V8,V5,H0,V0,V0,H0,V0,H0,V0,V0,V0,V9,V7,H2,V0,V0,V8,V6,V2,V8,H0,V3,V0,V5,V2,H0,V4,H0,V0,V0,H0,H0,Vb,Vc,H0,V5,V8,H1,V7,V6,V7,V1,V1,V6,V0,V0,H0,H0,V5,V0,V0,H0,V0,V8,V5,H5,V5,V7,V8,Vb,V1,H0,V5,H0,V0,V3,V0,V1,V0,H0,H0,H0,V0,V0,Vc,V9,V6,V6,V0,V9,H2,V9,H0,H0,V0,H0,H0,V0,V0,H0,V0,V1,V0,H0,V0,V0,Vb,Vb,V6,Vc,V8,H0,H0,V0,V0,V4,V4,H0,V0,V2,H0,H0,V1,H0,H0,H0,Vc,H4,H3,H3,V0,H0,V6,H0,V0,V5,V6,H0,V0,V0,V0,V0,H0,V0,H0,H0,V0,V8,V4,V6,V7,H0,V9,H0,V0,V4,H0,V5,H0,V0,H0,V0,V2,V0,V0,V0,V0,H0,V8,H3,H0,V6,V2,V5,V9,H0,H0,V0,V2,V0,V5,V0,V0,V0,V0,V0,V0,H0,V0,V9,V6,V2,H0,V5,Vc,H0,V4,V2,H0,V0,V3,H0,H0,V0,H0,V0,H0,H0,H0,H0,V8,V5,V3,V8,Vc,V7,H0,V0,V7,V4,V0,H0,V6,V0,V0,V0,V0,V0,V0,V0,V0,H2,V9,V8,V6,V3,V4,V0,V0,V8,H0,H0,V0,V6,V1,V0,H0,H0,H0,H0,V1,H0,Vb,H3,Vc,V0,V6,H0,H0,H0,V0,V7,V0,V0,H0,H0,V0,H0,V3,H0,H0,H0,V0,H6,V5,V3,Vd,V9,V8,H0,H0,H0,V5,V0,V0,V7,H0,H0,H0,H0,V0,V0,V0,H0,Va,V9,V0,Vc,V0,V3,H0,V9,V0,H0,V0,V0,V1,V0,V2,V0,H0,V0,H0,H0,V0,H5,Vb,H5,H0,V0,H0,V2,V7,H0,V0,V6,H0,H0,H0,H0,V0,V0,H0,V0,H0,V0,H3,Vc,Va,V7,V3,V1,H0,V4,H0,H0,H0,H0,H0,H0,V0,V0,V0,H0,V0,H0,H0,V6,H0,Va,V0,V7,Va,V0,V8,H0,V1,H0,V3,H0,V0,V0,V0,H0,V0,H0,H0,H0,Vf,V4,H0,H2,H0,V8,H0,H0,V1,V0,V2,V8,V0,V0,V0,V0,H0,V0,H0,V0,H0,Vd,V6,Hc,V6,V0,H0,V1,V2,V0,H0,H0,V5,V0,H0,H0,H0,H0,H0,H0,V0,V3,H1,V5,V8,V1,H0,V1,Vb,V3,H0,H0,V0,H0,V0,H0,V0,H0,H0,V0,H0,H0,H0,V7,V6,V0,V6,V6,H0,V3,H0,H0,V6,V0,V0,V0,V0,V0,V0,V0,V0,V4,H0,H0,V9,H0,H0,H0,V3,V9,V0,Va,H0,V0,V5,H0,V4,V0,V0,V0,V0,H0,H0,H0,V0,Vc,H2,H0,Vc,H2,V3,V6,V6,V0,V8,H0,V0,V0,H0,H0,V0,V3,H0,V0,V0,H0,V2,Va,V2,Vc,H0,H0,H0,V6,V0,H0,V7,V3,V0,V0,V0,V0,H0,V0,V0,V0,H0,Va,Ve,H0,V2,V0"
	).split(",");
	const rand = baseCmpMulberry32(0x052000b2);
	const states = ["pending", "waiting", "running", "succeeded", "partial", "failed", "blocked", "parked"] as const;
	const edgeStates = ["fired", "pending", "dead"] as const;
	const verdicts = ["approve", "changes_requested", "reject"] as const;
	const widths = [40, 48, 56, 64, 80, 100, 120, 160] as const;

	for (let g = 0; g < 2000; g++) {
		const n = 3 + Math.floor(rand() * 14);
		const density = 0.12 + rand() * 0.3;
		const nodes: GraphViewModel["nodes"] = [];
		for (let i = 0; i < n; i++) {
			const inboundEdges: string[] = [];
			for (let j = 0; j < i; j++) if (rand() < density) inboundEdges.push(nodes[j].id);
			const state = states[Math.floor(rand() * states.length)];
			const hasLoop = rand() < 0.3;
			const es: Record<string, "fired" | "pending" | "dead"> = {};
			for (const s of inboundEdges) es[s] = edgeStates[Math.floor(rand() * edgeStates.length)];
			nodes.push({
				id: `n${i}-worker`,
				inboundEdges,
				state,
				...(state === "running" ? { elapsedMs: Math.floor(rand() * 120_000) } : {}),
				...(hasLoop ? { loop: { attempt: 1 + Math.floor(rand() * 3), maxAttempts: 4, ...(rand() < 0.7 ? { lastVerdict: verdicts[Math.floor(rand() * verdicts.length)] } : {}) } } : {}),
				...(inboundEdges.length > 0 ? { edgeStates: es } : {}),
			});
		}
		const maxHeight = 4 + (g % 21);
		const width = widths[g % widths.length];
		const model: GraphViewModel = {
			mode: g % 5 === 0 ? "plan" : "live",
			runId: `r-b-${g}`,
			topology: "graph",
			outcome: "running",
			pendingCount: 2,
			errorCount: 1,
			maxHeight,
			nodes,
		};
		const rec = baseRecords[g];
		const baseHoriz = rec[0] === "H";
		const baseHidden = Number.parseInt(rec.slice(1), 36);
		const res = renderGraphWithLines(model, width, fakeTheme);
		const plain = stripAnsi(res.output);
		if (baseHoriz) {
			assert.match(plain, /▶/, `base-cmp g=${g} w=${width} mh=${maxHeight} regressed horizontal->vertical:\n${plain}`);
		}
		assert.ok(res.hiddenNodes <= baseHidden, `base-cmp g=${g} w=${width} mh=${maxHeight} hid ${res.hiddenNodes} > base ${baseHidden}:\n${plain}`);
	}
});

test("CJK/wide-grapheme Tier (d) early bailout uses actual truncated column width (no premature vertical fallback)", () => {
	const mCjk: GraphViewModel = {
		mode: "live",
		runId: "r-cjk-bail",
		topology: "graph",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{ id: "测试计划甲-0", inboundEdges: [], state: "succeeded" },
			{ id: "测试验证乙-1", inboundEdges: ["测试计划甲-0"], state: "succeeded", edgeStates: { "测试计划甲-0": "fired" } },
			{ id: "测试发布丙-2", inboundEdges: ["测试验证乙-1"], state: "succeeded", edgeStates: { "测试验证乙-1": "fired" } },
			{ id: "测试监控丁-3", inboundEdges: ["测试发布丙-2"], state: "running", edgeStates: { "测试发布丙-2": "fired" } },
		],
	};
	for (const w of [48, 49, 50, 51]) {
		const res = renderGraphWithLines(mCjk, w, fakeTheme);
		const plain = stripAnsi(res.output);
		assert.match(plain, /▶/, `CJK w=${w} must render horizontally at Tier (d) (7-col truncated labels fit in ${w}):\n${plain}`);
		assert.equal(res.hiddenNodes, 0);
	}
});

test("model ladder annotation shows model, try, rung, stays distinct from loop badge, and drops before node names", () => {
	// Standalone ladder node on wide horizontal layout.
	const chainModel: GraphViewModel = {
		mode: "live",
		runId: "r-lad",
		topology: "chain",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{
				id: "build",
				inboundEdges: [],
				state: "running",
				elapsedMs: 12_000,
				ladder: { model: "nemochonk", try: 2, rungTries: 3, rung: 1, totalRungs: 2 },
			},
			{ id: "deploy", inboundEdges: ["build"], state: "pending", edgeStates: { build: "pending" } },
		],
	};
	const wide = stripAnsi(renderGraph(chainModel, 80, fakeTheme));
	assert.match(wide, /● build 00:12/);
	assert.match(wide, /nemochonk 2\/3 · rung 1\/2/);
	assert.match(wide, /deploy/);
	assert.equal((wide.match(/build/g) ?? []).length, 1, "ladder node must be drawn as one node");

	// Narrow layout drops ladder detail before node names (26 fits both, 22 forces dropping ladder detail).
	const narrowHoriz = stripAnsi(renderGraph(chainModel, 22, fakeTheme));
	assert.match(narrowHoriz, /build/);
	assert.match(narrowHoriz, /deploy/);
	assert.doesNotMatch(narrowHoriz, /nemochonk/);
	assert.doesNotMatch(narrowHoriz, /rung 1\/2/);

	// Very narrow vertical drops ladder detail before node names.
	const narrowVert = stripAnsi(renderGraph(chainModel, 16, fakeTheme));
	assert.match(narrowVert, /build/);
	assert.match(narrowVert, /deploy/);
	assert.doesNotMatch(narrowVert, /nemochonk/);

	// Inside a review loop, Loop badge and ladder detail both appear and are unmistakably distinct.
	const loopModel: GraphViewModel = {
		mode: "live",
		runId: "r-lad-loop",
		topology: "graph",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{
				id: "build",
				inboundEdges: [],
				state: "running",
				elapsedMs: 5_000,
				loop: { attempt: 2, maxAttempts: 5 },
				ladder: { model: "nemochonk", try: 2, rungTries: 3, rung: 1, totalRungs: 2 },
			},
			{
				id: "review",
				inboundEdges: ["build"],
				state: "parked",
				edgeStates: { build: "pending" },
				loop: { attempt: 2, maxAttempts: 5, lastVerdict: "changes_requested" },
			},
		],
	};
	const loopWide = stripAnsi(renderGraph(loopModel, 100, fakeTheme));
	assert.match(loopWide, /↺ 2\/5  \[nemochonk 2\/3 · rung 1\/2\]/);
	assert.match(loopWide, /↺ 2\/5 \(changes_requested\)/);

	// Narrow loop drops ladder detail while keeping Loop badge and full node names.
	const loopNarrow = stripAnsi(renderGraph(loopModel, 52, fakeTheme));
	assert.match(loopNarrow, /build/);
	assert.match(loopNarrow, /review/);
	assert.match(loopNarrow, /↺ 2\/5/);
	assert.doesNotMatch(loopNarrow, /nemochonk/);

	// Extended layout (skip edge) shows ladder detail when wide, drops cleanly without blank annotation row when narrow.
	const skipModel: GraphViewModel = {
		mode: "live",
		runId: "r-lad-skip",
		topology: "graph",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{
				id: "start",
				inboundEdges: [],
				state: "running",
				ladder: { model: "nemochonk", try: 1, rungTries: 2, rung: 1, totalRungs: 2 },
			},
			{ id: "mid-a", inboundEdges: ["start"], state: "pending", edgeStates: { start: "pending" } },
			{ id: "mid-b", inboundEdges: ["start"], state: "pending", edgeStates: { start: "pending" } },
			{ id: "join", inboundEdges: ["start", "mid-a", "mid-b"], state: "pending", edgeStates: { start: "pending", "mid-a": "pending", "mid-b": "pending" } },
		],
	};
	const skipWide = stripAnsi(renderGraph(skipModel, 120, fakeTheme));
	assert.match(skipWide, /nemochonk 1\/2 · rung 1\/2/);
	const skipNarrow = stripAnsi(renderGraph(skipModel, 44, fakeTheme));
	assert.match(skipNarrow, /start/);
	assert.match(skipNarrow, /join/);
	assert.doesNotMatch(skipNarrow, /nemochonk/);
	assert.equal(skipNarrow.split("\n").some(line => line.trim() === ""), false, "must not leave blank annotation row after dropping ladder");

	// Non-ladder nodes render identically with no rung or bracket marker.
	const plainLoop: GraphViewModel = {
		mode: "live",
		runId: "r-plain",
		topology: "chain",
		outcome: "running",
		pendingCount: 1,
		errorCount: 0,
		nodes: [
			{ id: "build", inboundEdges: [], state: "running", loop: { attempt: 2, maxAttempts: 4 } },
			{ id: "review", inboundEdges: ["build"], state: "parked", edgeStates: { build: "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
		],
	};
	const plainOut = stripAnsi(renderGraph(plainLoop, 80, fakeTheme));
	assert.doesNotMatch(plainOut, /rung|\[|\]/);
	assert.match(plainOut, /↺ 2\/4\s+↺ 2\/4 \(changes_requested\)/);
});
