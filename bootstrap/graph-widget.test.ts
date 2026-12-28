import test from "node:test";
import assert from "node:assert/strict";
import { createGraphWidgets } from "./graph-widget.ts";
import type { RunStatus } from "./lifecycle.ts";

test("graph widget renders compact ↺ n/m on loop-body nodes and shows lastVerdict only on the decision node", () => {
	const createdAt = "2026-12-05T10:00:00.000Z";
	const status: RunStatus = {
		manifest: {
			version: 6,
			task_id: "r-loop-badge",
			task: "Test loop badge",
			topology: "graph",
			project_cwd: "/tmp/project",
			session_dir: "/tmp/project/.pi/agent-sessions/r-loop-badge",
			workspace_id: "ws-1",
			coms_project: "proj",
			status: "applied",
			phase: "released",
			created_at: createdAt,
			updated_at: "2026-12-05T10:01:00.000Z",
			token: "tok",
			review_plan: {
				max_total_attempts: 12,
				max_total_attempts_source: "built-in",
				node_count: 4,
				loops: [
					{
						reviewer: "a3-review-a",
						target: "a1-build-a",
						members: ["a1-build-a", "a2-test-a", "a3-review-a"],
						field: "verdict",
						approve: "approve",
						reject: "changes_requested",
						on_reject: "build-a",
						max_revisions: 3,
						on_exhausted: "needs_attention",
					},
				],
			},
			pane_manifest: [
				{
					node_id: "build-a",
					persona_name: "implementer",
					instance_id: "a1-build-a",
					attempt_id: "a1-build-a.2",
					expected_coms_name: "a1-build-a",
					expected_model: "m",
					label: "r:a1",
					status: "released",
					inbound_edges: [],
				},
				{
					node_id: "test-a",
					persona_name: "tester",
					instance_id: "a2-test-a",
					attempt_id: "a2-test-a.1",
					expected_coms_name: "a2-test-a",
					expected_model: "m",
					label: "r:a2",
					status: "released",
					inbound_edges: ["a1-build-a"],
				},
				{
					node_id: "review-a",
					persona_name: "reviewer",
					instance_id: "a3-review-a",
					attempt_id: "a3-review-a.1",
					expected_coms_name: "a3-review-a",
					expected_model: "m",
					label: "r:a3",
					status: "released",
					inbound_edges: ["a2-test-a"],
				},
				{
					node_id: "ship",
					persona_name: "publisher",
					instance_id: "a4-ship",
					attempt_id: "a4-ship.1",
					expected_coms_name: "a4-ship",
					expected_model: "m",
					label: "r:a4",
					status: "released",
					inbound_edges: ["a3-review-a"],
				},
			],
		},
		agents: [
			{
				node_id: "build-a",
				persona_name: "implementer",
				attempt_id: "a1-build-a.2",
				attempt_limit: 4,
				last_verdict: "changes_requested",
				instance_id: "a1-build-a",
				state: "working",
				execution: "running",
				pending_steering: 2,
				consumed_steering: 1,
				elapsed_ms: 15_000,
			},
			{
				node_id: "test-a",
				persona_name: "tester",
				attempt_id: "a2-test-a.1",
				attempt_limit: 4,
				last_verdict: "changes_requested",
				instance_id: "a2-test-a",
				state: "done",
				execution: "parked",
				parked: true,
				edge_states: { "build-a": "pending" },
			},
			{
				node_id: "review-a",
				persona_name: "reviewer",
				attempt_id: "a3-review-a.1",
				attempt_limit: 4,
				last_verdict: "changes_requested",
				instance_id: "a3-review-a",
				state: "done",
				execution: "parked",
				parked: true,
				edge_states: { "test-a": "pending" },
			},
			{
				node_id: "ship",
				persona_name: "publisher",
				attempt_id: "a4-ship.1",
				instance_id: "a4-ship",
				state: "waiting",
				execution: "waiting",
				edge_states: { "review-a": "pending" },
			},
		],
		outcome: {
			state: "incomplete",
			terminal: false,
			counts: { pending: 0, waiting: 1, running: 1, succeeded: 0, partial: 0, failed: 0, blocked: 0, skipped: 0, cancelled: 0, needs_attention: 0, parked: 2 },
		},
		pending: ["build-a", "test-a", "review-a", "ship"],
		worker_errors: [],
		delivery_errors: [],
	} as unknown as RunStatus;

	let render!: (width: number) => string[];
	const widgets = createGraphWidgets(() => status);
	widgets.attach("r-loop-badge", {
		hasUI: true,
		cwd: "/tmp/project",
		ui: {
			setWidget(_key: string, factory?: Function) {
				if (factory) render = factory({ requestRender() {} }, { fg: (_c: string, t: string) => t }).render;
			},
		},
	} as any);

	const output = render(120).join("\n");
	widgets.reset();

	// Only review-a (decision node) has (changes_requested); build-a and test-a show compact ↺ n/m
	const verdictMatches = output.match(/changes_requested/g) ?? [];
	assert.equal(verdictMatches.length, 1, `expected only decision node to show verdict:\n${output}`);
	assert.match(output, /↺ 2\/4\s+↺ 1\/4\s+↺ 1\/4 \(changes_requested\)/);
	assert.match(output, /build-a.*↥2✓1/);
});

test("graph widget shows verdicts only on decision nodes in parallel graph loops without breaking connectors", () => {
	const createdAt = "2026-12-05T10:00:00.000Z";
	const status: RunStatus = {
		manifest: {
			version: 6,
			task_id: "r-par-loops",
			task: "Parallel loops",
			topology: "graph",
			project_cwd: "/tmp/project",
			session_dir: "/tmp/project/.pi/agent-sessions/r-par-loops",
			workspace_id: "ws-1",
			coms_project: "proj",
			status: "applied",
			phase: "released",
			created_at: createdAt,
			updated_at: "2026-12-05T10:02:00.000Z",
			token: "tok",
			review_plan: {
				max_total_attempts: 16,
				max_total_attempts_source: "built-in",
				node_count: 5,
				loops: [
					{
						reviewer: "a3-review-a",
						target: "a1-build-a",
						members: ["a1-build-a", "a3-review-a"],
						field: "verdict",
						approve: "approve",
						reject: "changes_requested",
						on_reject: "build-a",
						max_revisions: 3,
						on_exhausted: "needs_attention",
					},
					{
						reviewer: "a4-review-b",
						target: "a2-build-b",
						members: ["a2-build-b", "a4-review-b"],
						field: "verdict",
						approve: "approve",
						reject: "changes_requested",
						on_reject: "build-b",
						max_revisions: 3,
						on_exhausted: "needs_attention",
					},
				],
			},
			pane_manifest: [
				{ node_id: "build-a", persona_name: "implementer", instance_id: "a1-build-a", attempt_id: "a1-build-a.2", expected_coms_name: "a1-build-a", expected_model: "m", label: "r:a1", status: "released", inbound_edges: [] },
				{ node_id: "build-b", persona_name: "implementer", instance_id: "a2-build-b", attempt_id: "a2-build-b.1", expected_coms_name: "a2-build-b", expected_model: "m", label: "r:a2", status: "released", inbound_edges: [] },
				{ node_id: "review-a", persona_name: "reviewer", instance_id: "a3-review-a", attempt_id: "a3-review-a.2", expected_coms_name: "a3-review-a", expected_model: "m", label: "r:a3", status: "released", inbound_edges: ["a1-build-a"] },
				{ node_id: "review-b", persona_name: "reviewer", instance_id: "a4-review-b", attempt_id: "a4-review-b.1", expected_coms_name: "a4-review-b", expected_model: "m", label: "r:a4", status: "released", inbound_edges: ["a2-build-b"] },
				{ node_id: "merge", persona_name: "integrator", instance_id: "a5-merge", attempt_id: "a5-merge.1", expected_coms_name: "a5-merge", expected_model: "m", label: "r:a5", status: "released", inbound_edges: ["a3-review-a", "a4-review-b"] },
			],
		},
		agents: [
			{ node_id: "build-a", persona_name: "implementer", attempt_id: "a1-build-a.2", attempt_limit: 4, last_verdict: "changes_requested", instance_id: "a1-build-a", state: "working", execution: "running", elapsed_ms: 10_000 },
			{ node_id: "build-b", persona_name: "implementer", attempt_id: "a2-build-b.1", attempt_limit: 4, last_verdict: "approve", instance_id: "a2-build-b", state: "done", execution: "parked", parked: true },
			{ node_id: "review-a", persona_name: "reviewer", attempt_id: "a3-review-a.2", attempt_limit: 4, last_verdict: "changes_requested", instance_id: "a3-review-a", state: "done", execution: "parked", parked: true, edge_states: { "build-a": "pending" } },
			{ node_id: "review-b", persona_name: "reviewer", attempt_id: "a4-review-b.1", attempt_limit: 4, last_verdict: "approve", instance_id: "a4-review-b", state: "done", execution: "succeeded", edge_states: { "build-b": "fired" } },
			{ node_id: "merge", persona_name: "integrator", attempt_id: "a5-merge.1", instance_id: "a5-merge", state: "waiting", execution: "waiting", edge_states: { "review-a": "pending", "review-b": "fired" } },
		],
		outcome: {
			state: "incomplete",
			terminal: false,
			counts: { pending: 0, waiting: 1, running: 1, succeeded: 1, partial: 0, failed: 0, blocked: 0, skipped: 0, cancelled: 0, needs_attention: 0, parked: 2 },
		},
		pending: ["build-a", "review-a", "merge"],
		worker_errors: [],
		delivery_errors: [],
	} as unknown as RunStatus;

	let render!: (width: number) => string[];
	const widgets = createGraphWidgets(() => status);
	widgets.attach("r-par-loops", {
		hasUI: true,
		cwd: "/tmp/project",
		ui: {
			setWidget(_key: string, factory?: Function) {
				if (factory) render = factory({ requestRender() {} }, { fg: (_c: string, t: string) => t }).render;
			},
		},
	} as any);

	const output = render(100).join("\n");
	widgets.reset();

	assert.equal((output.match(/changes_requested/g) ?? []).length, 1);
	assert.equal((output.match(/approve/g) ?? []).length, 1);
	assert.match(output, /↺ 2\/4\s+↺ 2\/4 \(changes_requested\)\s+│/);
	assert.match(output, /↺ 1\/4\s+↺ 1\/4 \(approve\)/);
});

test("graph widget derives maxHeight from tui.terminal.rows and +N more counts hidden nodes", () => {
	const createdAt = "2026-12-05T10:00:00.000Z";
	const nodes = Array.from({ length: 16 }, (_, i) => ({
		node_id: `step-${i}`,
		persona_name: "worker",
		instance_id: `a${i + 1}-step-${i}`,
		attempt_id: `a${i + 1}-step-${i}.1`,
		expected_coms_name: `a${i + 1}-step-${i}`,
		expected_model: "m",
		label: `r:a${i + 1}`,
		status: "released",
		inbound_edges: i === 0 ? [] : [`a${i}-step-${i - 1}`],
	}));
	const agents = nodes.map((n, i) => ({
		node_id: n.node_id,
		persona_name: n.persona_name,
		attempt_id: n.attempt_id,
		instance_id: n.instance_id,
		state: i === 0 ? "working" : "waiting",
		execution: i === 0 ? "running" : "waiting",
	}));
	const status = {
		manifest: {
			version: 6,
			task_id: "r-tall-chain",
			task: "Tall chain",
			topology: "graph",
			project_cwd: "/tmp/project",
			session_dir: "/tmp/project/.pi/agent-sessions/r-tall-chain",
			workspace_id: "ws-1",
			coms_project: "proj",
			status: "applied",
			phase: "released",
			created_at: createdAt,
			updated_at: "2026-12-05T10:01:00.000Z",
			token: "tok",
			pane_manifest: nodes,
		},
		agents,
		outcome: { state: "incomplete", terminal: false, counts: { pending: 0, waiting: 15, running: 1, succeeded: 0, partial: 0, failed: 0, blocked: 0, skipped: 0, cancelled: 0, needs_attention: 0 } },
		pending: nodes.map(n => n.node_id),
		worker_errors: [],
		delivery_errors: [],
	} as unknown as RunStatus;

	const renderWithRows = (rows: number | undefined): string[] => {
		let render!: (width: number) => string[];
		const widgets = createGraphWidgets(() => status);
		widgets.attach("r-tall-chain", {
			hasUI: true,
			cwd: "/tmp/project",
			ui: {
				setWidget(_key: string, factory?: Function) {
					const tui = rows === undefined ? { requestRender() {} } : { requestRender() {}, terminal: { rows, columns: 60 } };
					if (factory) render = factory(tui, { fg: (_c: string, t: string) => t }).render;
				},
			},
		} as any);
		const out = render(30); // narrow width forces vertical 16-level chain (~33 lines)
		widgets.reset();
		return out;
	};

	const shortLines = renderWithRows(14);
	assert.ok(shortLines.length <= 10, `short terminal (rows=14) should cap lines below 14, got ${shortLines.length}:\n${shortLines.join("\n")}`);
	const shortText = shortLines.join("\n");
	const shortMore = shortText.match(/\+(\d+) more/)?.[1];
	assert.ok(shortMore, `expected +N more on short terminal:\n${shortText}`);
	const drawnShort = shortLines.filter(l => /^[●◌] step-\d+/.test(l)).length;
	assert.equal(drawnShort + Number(shortMore), 16, `+N more must count hidden nodes, not lines:\n${shortText}`);

	const tallLines = renderWithRows(60);
	assert.ok(tallLines.length > 24, `tall terminal (rows=60) should allow > 24 lines without capping at DEFAULT_MAX_HEIGHT:\n${tallLines.join("\n")}`);
	assert.doesNotMatch(tallLines.join("\n"), /\+\d+ more/, `tall terminal should show all 16 nodes:\n${tallLines.join("\n")}`);
});

test("graph widget renders a ladder node as one node with model, try, rung, and distinct loop badge", () => {
	const status = {
		manifest: {
			version: 13,
			task_id: "r-ladder-widget",
			topology: "graph",
			status: "applied",
			phase: "released",
			created_at: "2026-12-28T00:00:00.000Z",
			updated_at: "2026-12-28T00:00:10.000Z",
			session_dir: "/tmp/nonexistent-session",
			pane_manifest: [
				{ node_id: "build", instance_id: "build-1", persona_name: "climber", status: "open" },
				{ node_id: "review", instance_id: "review-1", persona_name: "reviewer", status: "open", inbound_edges: ["build-1"], predecessor: "build-1" },
			],
			review_plan: { loops: [{ target: "build-1", reviewer: "review-1" }] },
		},
		agents: [
			{
				node_id: "build",
				instance_id: "build-1",
				persona_name: "climber",
				attempt_id: "build-1-s2.3",
				attempt_limit: 5,
				execution: "running",
				state: "working",
				elapsed_ms: 8_000,
				current_model: "nemochonk",
				ladder_try: 2,
				ladder_rung_tries: 3,
				ladder_rung: 1,
				ladder_total_rungs: 2,
			},
			{
				node_id: "review",
				instance_id: "review-1",
				persona_name: "reviewer",
				attempt_id: "review-1.2",
				attempt_limit: 5,
				execution: "pending",
				state: "pending",
				parked: true,
				last_verdict: "changes_requested",
				edge_states: { "build-1": "pending" },
			},
		],
		outcome: { state: "running", terminal: false, counts: { succeeded: 0, partial: 0, failed: 0, blocked: 0, skipped: 0, cancelled: 0, needs_attention: 0, pending: 2, waiting: 0, running: 1 } },
		pending: ["build"],
		worker_errors: [],
		delivery_errors: [],
	} as any;

	let render!: (width: number) => string[];
	const widgets = createGraphWidgets(() => status);
	widgets.attach("r-ladder-widget", {
		hasUI: true,
		cwd: "/tmp/project",
		ui: {
			setWidget(_key: string, factory?: Function) {
				if (factory) render = factory({ requestRender() {}, terminal: { rows: 30, columns: 100 } }, { fg: (_c: string, t: string) => t }).render;
			},
		},
	} as any);
	const out = render(100).join("\n");
	widgets.reset();
	assert.match(out, /2 nodes/);
	assert.match(out, /↺ 3\/5  \[nemochonk 2\/3 · rung 1\/2\]/);
	assert.match(out, /↺ 2\/5 \(changes_requested\)/);
	assert.equal((out.match(/build/g) ?? []).length, 1, `expected single build node even after 3 agents:\n${out}`);
});
