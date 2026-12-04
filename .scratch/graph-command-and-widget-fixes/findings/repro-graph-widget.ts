import { renderGraph, type GraphViewModel, type GraphTheme } from "/home/deplague/.pi/agent/extensions/bootstrap/graph-view.ts";

const WIDTHS = [60, 100, 160] as const;

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (s: string) => s.replace(ANSI_RE, "");

const fakeTheme: GraphTheme = {
	fg: (color, text) => {
		const code: Record<string, string> = { dim: "2", accent: "36", success: "32", warning: "33", error: "31" };
		return `\x1b[${code[color] ?? "37"}m${text}\x1b[0m`;
	},
};

interface Scenario {
	name: string;
	description: string;
	model: GraphViewModel;
}

const scenarios: Scenario[] = [
	{
		name: "1. Wide fan-out / fan-in (1 -> 6 -> 6 -> 1, 14 nodes)",
		description: "Wide parallel fan-out with running timers, joining back to a single integrator.",
		model: {
			mode: "live",
			runId: "r-wide",
			topology: "graph",
			outcome: "running",
			elapsedMs: 185_000,
			pendingCount: 5,
			errorCount: 1,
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
				{
					id: "integrator",
					inboundEdges: ["check-auth", "check-api", "check-ui", "check-db", "check-cli", "check-docs"],
					state: "blocked",
					edgeStates: {
						"check-auth": "fired",
						"check-api": "pending",
						"check-ui": "pending",
						"check-db": "dead",
						"check-cli": "fired",
						"check-docs": "pending",
					},
				},
			],
		},
	},
	{
		name: "2. Diamond-of-diamonds (planar nested 1->2->4->2->1, 10 nodes)",
		description: "Planar nested diamond with ZERO edge crossings: root -> 2 mid-routers -> 4 leaves -> 2 joins -> final.",
		model: {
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
		},
	},
	{
		name: "3. Long skip edges & asymmetric branch lengths (6 nodes)",
		description: "Parallel branches of different depth (1-step vs 3-step) plus a root->final skip edge.",
		model: {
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
		},
	},
	{
		name: "4. Loops nested in parallel graph branches (8 nodes, GRAPH-SPEC example)",
		description: "Exact GRAPH-SPEC.md section 3/9 example: two parallel scout->build->review loops joining at merge->next.",
		model: {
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
				{
					id: "build-a",
					inboundEdges: ["scout-a"],
					state: "running",
					elapsedMs: 45_000,
					edgeStates: { "scout-a": "fired" },
					loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" },
				},
				{
					id: "build-b",
					inboundEdges: ["scout-b"],
					state: "parked",
					edgeStates: { "scout-b": "fired" },
					loop: { attempt: 1, maxAttempts: 4 },
				},
				{
					id: "review-a",
					inboundEdges: ["build-a"],
					state: "parked",
					edgeStates: { "build-a": "pending" },
					loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" },
				},
				{
					id: "review-b",
					inboundEdges: ["build-b"],
					state: "succeeded",
					edgeStates: { "build-b": "fired" },
					loop: { attempt: 1, maxAttempts: 4, lastVerdict: "approve" },
				},
				{ id: "merge", inboundEdges: ["review-a", "review-b"], state: "waiting", edgeStates: { "review-a": "pending", "review-b": "fired" } },
				{ id: "next", inboundEdges: ["merge"], state: "pending", edgeStates: { merge: "pending" } },
			],
		},
	},
	{
		name: "5. Convoluted 18-node DAG (fan-outs, joins, crossings, skip edges, loops, height cap)",
		description: "Large convoluted DAG hitting vertical fallback AND DEFAULT_MAX_HEIGHT=24 cap, hiding final stages.",
		model: {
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
				{
					id: "impl-fe",
					inboundEdges: ["contract", "scout-fe"],
					state: "running",
					elapsedMs: 55_000,
					edgeStates: { contract: "fired", "scout-fe": "fired" },
					loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" },
				},
				{
					id: "impl-be",
					inboundEdges: ["contract", "schema"],
					state: "parked",
					edgeStates: { contract: "fired", schema: "fired" },
					loop: { attempt: 1, maxAttempts: 4 },
				},
				{ id: "migrate-db", inboundEdges: ["schema"], state: "failed", edgeStates: { schema: "fired" } },
				{
					id: "rev-fe",
					inboundEdges: ["impl-fe"],
					state: "parked",
					edgeStates: { "impl-fe": "pending" },
					loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" },
				},
				{
					id: "rev-be",
					inboundEdges: ["impl-be", "contract"],
					state: "running",
					elapsedMs: 22_000,
					edgeStates: { "impl-be": "fired", contract: "fired" },
					loop: { attempt: 1, maxAttempts: 4 },
				},
				{ id: "e2e-test", inboundEdges: ["rev-fe", "rev-be", "migrate-db"], state: "blocked", edgeStates: { "rev-fe": "pending", "rev-be": "pending", "migrate-db": "dead" } },
				{ id: "security", inboundEdges: ["rev-be", "schema"], state: "waiting", edgeStates: { "rev-be": "pending", schema: "fired" } },
				{ id: "perf-bench", inboundEdges: ["rev-fe", "rev-be"], state: "waiting", edgeStates: { "rev-fe": "pending", "rev-be": "pending" } },
				{ id: "stage-env", inboundEdges: ["e2e-test", "security", "perf-bench"], state: "blocked", edgeStates: { "e2e-test": "dead", security: "pending", "perf-bench": "pending" } },
				{ id: "smoke-check", inboundEdges: ["stage-env", "intake"], state: "pending", edgeStates: { "stage-env": "dead", intake: "fired" } },
				{ id: "release-notes", inboundEdges: ["stage-env", "contract"], state: "pending", edgeStates: { "stage-env": "dead", contract: "fired" } },
				{ id: "deploy-prod", inboundEdges: ["smoke-check", "release-notes"], state: "pending", edgeStates: { "smoke-check": "pending", "release-notes": "pending" } },
			],
		},
	},
	{
		name: "6. Convoluted 12-node graph WITH explicit feedback/cycle edges in inboundEdges",
		description: "Defensive cycle handling inverts build/review level order by cutting forward edge instead of feedback edge.",
		model: {
			mode: "live",
			runId: "r-cycles",
			topology: "graph",
			outcome: "running",
			elapsedMs: 90_000,
			pendingCount: 5,
			errorCount: 0,
			nodes: [
				{ id: "start", inboundEdges: [], state: "succeeded" },
				{ id: "build-a", inboundEdges: ["start", "review-a"], state: "running", elapsedMs: 12_000, loop: { attempt: 2, maxAttempts: 3, lastVerdict: "reject" } },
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
		},
	},
	{
		name: "7. Horizontal collision: up_skew broken Z-bar + loop annotation severing connector",
		description: "Stays horizontal at 60/100/160, yet draws disconnected ┌───┘ AND cuts ┬ off with loop text.",
		model: {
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
		},
	},
	{
		name: "8. Horizontal collision: star trunks overwritten by loop annotations",
		description: "Loop annotation widens col0 by len+1-gapWidth, letting text bleed directly through vertical trunk │ in both gaps.",
		model: {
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
		},
	},
	{
		name: "9. Vertical silent node drop & color loss (12 parallel nodes at width 60)",
		description: "12 nodes * 4 min budget + 11 * 2 gap = 70 > 60: nodes 11 and 12 are silently dropped with no +2 more, ANSI stripped, loop misaligned.",
		model: {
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
					state: (i % 3 === 0 ? "running" : i % 3 === 1 ? "succeeded" : "waiting") as const,
					...(i % 3 === 0 ? { elapsedMs: (i + 1) * 7_000 } : {}),
					...(i === 5 ? { loop: { attempt: 2, maxAttempts: 4, lastVerdict: "reject" } } : {}),
					edgeStates: { root: "fired" as const },
				})),
				{ id: "sink", inboundEdges: Array.from({ length: 12 }, (_, i) => `svc-${i + 1}`), state: "waiting" },
				{ id: "after", inboundEdges: ["sink", "root"], state: "pending" },
			],
		},
	},
	{
		name: "10. 2x2 complete bipartite K2,2 (4 nodes) forced to vertical at width 160",
		description: "Simple 4-node full bipartite join hits kind==='complex' regardless of available width.",
		model: {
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
		},
	},
	{
		name: "11. Horizontal loop + skip edge detaching bypass track",
		description: "Bypass └────┘ is rendered below the loop annotation line, detached from both ┬ junctions.",
		model: {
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
		},
	},
	{
		name: "12. Mid-run layout snap: 3-node loop body width inflation + running timer at width 100",
		description: "Same 5-column parallel graph flips from HORIZONTAL (plan/waiting) to VERTICAL (running with changes_requested) at width 100!",
		model: {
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
				{ id: "build-a", inboundEdges: ["scout-a"], state: "running", elapsedMs: 45_000, edgeStates: { "scout-a": "fired" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
				{ id: "build-b", inboundEdges: ["scout-b"], state: "succeeded", edgeStates: { "scout-b": "fired" } },
				{ id: "test-a", inboundEdges: ["build-a"], state: "parked", edgeStates: { "build-a": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
				{ id: "test-b", inboundEdges: ["build-b"], state: "succeeded", edgeStates: { "build-b": "fired" } },
				{ id: "review-a", inboundEdges: ["test-a"], state: "parked", edgeStates: { "test-a": "pending" }, loop: { attempt: 2, maxAttempts: 4, lastVerdict: "changes_requested" } },
				{ id: "review-b", inboundEdges: ["test-b"], state: "succeeded", edgeStates: { "test-b": "fired" } },
				{ id: "merge", inboundEdges: ["review-a", "review-b"], state: "waiting", edgeStates: { "review-a": "pending", "review-b": "fired" } },
			],
		},
	},
];

for (const sc of scenarios) {
	console.log("=".repeat(92));
	console.log(`SCENARIO: ${sc.name}`);
	console.log(`DESC: ${sc.description}`);
	for (const width of WIDTHS) {
		const raw = renderGraph(sc.model, width, fakeTheme);
		const plain = stripAnsi(raw);
		const lines = plain.split("\n");
		const hasVertArrow = lines.some(l => l.startsWith("↓") || l === "↓");
		const hasHorizArrow = lines.some(l => l.includes("▶"));
		const mode = hasVertArrow ? "VERTICAL" : hasHorizArrow ? "HORIZONTAL" : "FLAT";
		const maxLineLen = Math.max(...lines.map(l => [...l].length));
		const hasColorLossOnNodeLine = raw.split("\n").slice(1, -1).some(l => !l.includes("\x1b[") && /[◌●✓◐✗⊘↷⊗!⏸]/.test(l));
		const hasHeightCap = lines.some(l => /^\+\d+ more/.test(l));
		console.log(
			`--- width=${width} | layout=${mode} | lines=${lines.length} | maxCharLen=${maxLineLen}` +
			`${hasColorLossOnNodeLine ? " | COLOR_STRIPPED" : ""}` +
			`${hasHeightCap ? " | HEIGHT_CAPPED" : ""} ---`
		);
		console.log(plain);
	}
}
