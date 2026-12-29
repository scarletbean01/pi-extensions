import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ReleasedFactoryRun } from "../factory/operations.ts";
import { formatFactoryMetricsJson, formatFactoryMetricsReport, projectFactoryMetrics } from "../factory/telemetry.ts";
import { resolveNodeAttempts, resolveNodeObservation } from "../factory/viewer/attempt-resolution.ts";
import { liveSnapshot } from "../factory/viewer/live.ts";
import { metricsSnapshot } from "../factory/viewer/metrics.ts";
import { nodeOutputSnapshot } from "../factory/viewer/output.ts";
import { ladderFinalPath } from "./ladder-speaker.ts";
import { buildLadderExhaustionCopy } from "./model-ladder.ts";
import { readFallbackFailureNote } from "./ladder-exhaustion.ts";
import {
	escalationPath,
	finalizePath,
	type EscalationRecord,
	type ReviewLoop,
} from "./review-loop.ts";
import {
	atomicJson,
	completionRecord,
	readyPath,
	resultPath,
	type AgentLaunch,
	type BootstrapManifest,
	type WorkerConfig,
} from "./session-store.ts";
import { handoffClaimPath } from "./handoff.ts";
import {
	commitNodeSuccession,
	updateNodeSuccession,
} from "./succession-store.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import { bootShellApp, flushMicrotasks, jsonResp, type FakeElement } from "./factory-web-viewer-dom-harness.ts";

const textOf = (el: FakeElement) => el.textContent.replace(/\s+/g, " ").trim();

function writeReadyAlive(sessionDir: string, manifest: BootstrapManifest, instanceId: string) {
	atomicJson(readyPath(sessionDir, instanceId), {
		version: 1,
		token: manifest.token,
		task_id: manifest.task_id,
		instance_id: instanceId,
		session_id: `sess_${instanceId}`,
		pid: process.pid,
		started_at: new Date().toISOString(),
	});
}

function writeWorkingProgress(sessionDir: string, manifest: BootstrapManifest, instanceId: string, attemptId: string) {
	atomicJson(join(sessionDir, `${instanceId}.progress.json`), {
		version: 1,
		token: manifest.token,
		task_id: manifest.task_id,
		instance_id: instanceId,
		attempt_id: attemptId,
		state: "working",
		started_at: Date.now() - 1000,
		updated_at: Date.now(),
	});
}

function makeTempRun(t: test.TestContext, opts: {
	taskId?: string;
	reviewPlan?: BootstrapManifest["review_plan"];
	agents: AgentLaunch[];
}) {
	const root = mkdtempSync(join(tmpdir(), "ml-t15-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectCwd = join(root, "project");
	const taskId = opts.taskId ?? "run_ml_t15";
	const sessionDir = join(projectCwd, ".pi", "agent-sessions", taskId);
	mkdirSync(sessionDir, { recursive: true });
	const manifest: BootstrapManifest = {
		version: 13,
		task_id: taskId,
		token: "tok_t15_test",
		task: "t15 test task",
		workspace_id: "ws_t15",
		coms_project: "proj_t15",
		phase: "applied",
		project_cwd: projectCwd,
		session_dir: sessionDir,
		topology: "graph",
		status: "applied",
		created_at: "2026-12-29T10:00:00.000Z",
		updated_at: "2026-12-29T10:10:00.000Z",
		...(opts.reviewPlan ? { review_plan: opts.reviewPlan } : {}),
		pane_manifest: opts.agents,
	} as unknown as BootstrapManifest;
	atomicJson(join(sessionDir, "manifest.json"), manifest);
	return { root, projectCwd, taskId, sessionDir, manifest };
}

function writeSimpleCompletion(
	sessionDir: string,
	manifest: BootstrapManifest,
	entry: AgentLaunch,
	attemptId: string,
	key: string,
	status: "success" | "partial" | "failure",
	summary: string,
	opts?: { model?: string; outputs?: Record<string, unknown> },
) {
	const cfg: WorkerConfig = {
		version: manifest.version,
		token: manifest.token,
		task_id: manifest.task_id,
		instance_id: entry.instance_id,
		node_id: entry.node_id,
		persona_name: entry.persona_name,
		attempt_id: attemptId,
		project_cwd: manifest.project_cwd,
		session_dir: sessionDir,
		topology: manifest.topology,
		...(manifest.version === 6 && manifest.review_plan ? { review_plan: manifest.review_plan } : {}),
		sub_task: "task",
		expected_model: opts?.model ?? entry.expected_model,
		timeout_ms: 60_000,
		inbound: [],
		outbound: [],
		...(entry.model_ladder ? { model_ladder: entry.model_ladder } : {}),
	} as unknown as WorkerConfig;
	atomicJson(
		resultPath(sessionDir, key),
		completionRecord(
			cfg,
			{
				agent_name: entry.persona_name,
				status,
				summary,
				detail: "",
				...(opts?.outputs ? { outputs: opts.outputs } : {}),
			},
			"none",
			"2026-12-29T10:05:00.000Z",
		),
	);
}

function writeErrorFile(sessionDir: string, key: string, error: string, modelFailureCause?: string) {
	atomicJson(join(sessionDir, `${key}.error.json`), {
		error,
		...(modelFailureCause ? { model_failure_cause: modelFailureCause } : {}),
		recorded_at: "2026-12-29T10:02:00.000Z",
	});
}

function writeLadderFinalFile(
	sessionDir: string,
	manifest: BootstrapManifest,
	rootInstanceId: string,
	nodeId: string,
	data: {
		final_outcome: "success" | "partial" | "failure" | "exhausted" | "cancelled" | "blocked";
		last_attempt: number;
		last_instance_id: string;
		last_attempt_id: string;
		last_key: string;
		last_model: string;
		last_rung_index: number;
		last_try_in_rung: number;
		reason: string;
		ended_unreachable?: boolean;
		unreachable_models?: string[];
	},
) {
	atomicJson(ladderFinalPath(sessionDir, rootInstanceId), {
		version: 1,
		run_id: manifest.task_id,
		node_id: nodeId,
		root_instance_id: rootInstanceId,
		...data,
		finalized_at: "2026-12-29T10:10:00.000Z",
	});
}

function writeRootConfig(sessionDir: string, manifest: BootstrapManifest, entry: AgentLaunch) {
	atomicJson(join(sessionDir, `${entry.instance_id}.config.json`), {
		version: 13,
		token: manifest.token,
		task_id: manifest.task_id,
		instance_id: entry.instance_id,
		node_id: entry.node_id,
		persona_name: entry.persona_name,
		attempt_id: entry.attempt_id,
		project_cwd: manifest.project_cwd,
		session_dir: sessionDir,
		topology: "graph",
		sub_task: "task",
		expected_model: entry.expected_model,
		timeout_ms: 60_000,
		inbound_edges: entry.inbound_edges ?? [],
		outbound_edges: entry.outbound_edges ?? [],
		...(entry.model_ladder ? { model_ladder: entry.model_ladder } : {}),
	});
}

function makeMetricsAttempt(
	attemptId: string,
	inputId: string,
	taskId: string,
	checkout: string,
	opts?: { version?: string; state?: string; uncertainty?: string[] },
) {
	return {
		attempt_id: attemptId,
		input_id: inputId,
		task_id: taskId,
		canonical_checkout: checkout,
		bound_version: opts?.version ?? "v1",
		state: opts?.state ?? "settled",
		release_authorized: true,
		release_authorized_at: "2026-12-29T10:00:00.000Z",
		created_at: "2026-12-29T09:59:00.000Z",
		updated_at: "2026-12-29T10:15:00.000Z",
		...(opts?.uncertainty ? { uncertainty: opts.uncertainty } : {}),
		settlement: { settled_at: "2026-12-29T10:15:00.000Z" },
	};
}

// ---------------------------------------------------------------------------
// 1. Per-model ladder metrics
// ---------------------------------------------------------------------------

test("model ladder metrics count finished, passed_up, unreachable separately from persona_fallbacks", (t) => {
	const ladder = [
		{ model: "cheap/a", tries: 2 },
		{ model: "mid/b", tries: 1 },
		{ model: "strong/c", tries: 1 },
	];
	const fbLadder = [
		{ model: "fb/one", tries: 1 },
		{ model: "fb/two", tries: 1 },
	];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 3,
		on_exhausted: "needs_attention",
		structured_review: true,
		builder_ladder_tries: 4,
		fallback: {
			persona: "expert",
			instance_id: "a1-build-fallback",
			model: "fb/one",
			model_ladder: fbLadder,
		},
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap/a",
		status: "closed",
		model_ladder: ladder,
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "strong/c",
		status: "closed",
		inbound_edges: ["a1-build"],
	};
	const run = makeTempRun(t, {
		taskId: "run_metrics_ladder_1",
		reviewPlan: {
			version: 1,
			max_total_attempts: 12,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [loop],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, reviewer],
	});
	const { sessionDir, manifest } = run;
	writeRootConfig(sessionDir, manifest, builder);

	// Builder: cheap/a fails twice -> mid/b is unreachable (skipped) -> strong/c fails -> persona fallback
	writeSimpleCompletion(sessionDir, manifest, builder, "a1-build.1", "a1-build.1", "failure", "cheap fail 1");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build",
		sequence: 1,
		predecessor_instance_id: "a1-build",
		predecessor_attempt_id: "a1-build.1",
		predecessor_persona: "builder",
		successor_instance_id: "a1-build-s2",
		successor_attempt_id: "a1-build-s2.2",
		successor_persona: "builder",
		successor_model: "cheap/a",
		trigger_reason: "failure",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "failed" }));
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-s2" }, "a1-build-s2.2", "a1-build-s2.2", "failure", "cheap fail 2");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build",
		sequence: 2,
		predecessor_instance_id: "a1-build-s2",
		predecessor_attempt_id: "a1-build-s2.2",
		predecessor_persona: "builder",
		successor_instance_id: "a1-build-s3",
		successor_attempt_id: "a1-build-s3.3",
		successor_persona: "builder",
		successor_model: "mid/b",
		trigger_reason: "next_rung",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 2, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 2, () => ({ phase: "failed" }));
	writeErrorFile(sessionDir, "a1-build-s3.3", "connection refused", "connection");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build",
		sequence: 3,
		predecessor_instance_id: "a1-build-s3",
		predecessor_attempt_id: "a1-build-s3.3",
		predecessor_persona: "builder",
		successor_instance_id: "a1-build-s4",
		successor_attempt_id: "a1-build-s4.4",
		successor_persona: "builder",
		successor_model: "strong/c",
		trigger_reason: "unreachable",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 3, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 3, () => ({ phase: "failed" }));
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-s4" }, "a1-build-s4.4", "a1-build-s4.4", "failure", "strong fail");
	writeLadderFinalFile(sessionDir, manifest, "a1-build", "build", {
		final_outcome: "exhausted",
		last_attempt: 4,
		last_instance_id: "a1-build-s4",
		last_attempt_id: "a1-build-s4.4",
		last_key: "a1-build-s4.4",
		last_model: "strong/c",
		last_rung_index: 2,
		last_try_in_rung: 1,
		reason: "Model ladder exhausted",
		unreachable_models: ["mid/b"],
	});

	// Escalation to fallback persona with its own 2-rung ladder: fb/one fails -> fb/two succeeds.
	const esc: EscalationRecord = {
		version: 2,
		run_id: manifest.task_id,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 0,
		trigger_kind: "failure",
		trigger_builder_attempt_id: "a1-build-s4.4",
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "fb/one",
		fallback_model_ladder: fbLadder,
		fallback_attempt: 1,
		fallback_tries: 2,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:09:00.000Z",
	} as unknown as EscalationRecord;
	atomicJson(escalationPath(sessionDir, "a2-review"), esc);
	const fbRoot: AgentLaunch = {
		...builder,
		instance_id: "a1-build-fallback",
		persona_name: "expert",
		attempt_id: "a1-build-fallback.1",
		expected_model: "fb/one",
		model_ladder: fbLadder,
	};
	writeSimpleCompletion(sessionDir, manifest, fbRoot, "a1-build-fallback.1", "a1-build-fallback.1", "failure", "fb1 fail");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build-fallback",
		sequence: 1,
		predecessor_instance_id: "a1-build-fallback",
		predecessor_attempt_id: "a1-build-fallback.1",
		predecessor_persona: "expert",
		successor_instance_id: "a1-build-fallback-s2",
		successor_attempt_id: "a1-build-fallback-s2.2",
		successor_persona: "expert",
		successor_model: "fb/two",
		trigger_reason: "failure",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "launching" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "admitted" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "completed" }));
	writeSimpleCompletion(sessionDir, manifest, { ...fbRoot, instance_id: "a1-build-fallback-s2" }, "a1-build-fallback-s2.2", "a1-build-fallback-s2.2", "success", "fb2 ok");
	writeLadderFinalFile(sessionDir, manifest, "a1-build-fallback", "build", {
		final_outcome: "success",
		last_attempt: 2,
		last_instance_id: "a1-build-fallback-s2",
		last_attempt_id: "a1-build-fallback-s2.2",
		last_key: "a1-build-fallback-s2.2",
		last_model: "fb/two",
		last_rung_index: 1,
		last_try_in_rung: 1,
		reason: "Succeeded on fallback rung 2",
	});

	const projection = projectFactoryMetrics({
		factory: { factory_id: "fac_ml", name: "Ladder Factory" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", manifest.task_id, run.projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	const ml = projection.model_ladder;
	assert.equal(ml.available, true, `expected available, got ${JSON.stringify(ml)}`);
	assert.equal(ml.status, "available");
	assert.equal(ml.total_nodes_finished, 1);
	assert.equal(ml.total_nodes_passed_up, 2);
	assert.equal(ml.total_times_unavailable, 1);
	assert.equal(ml.total_persona_fallbacks, 1);
	const byModel = new Map(ml.by_model.map(r => [r.model, r]));
	assert.deepEqual(byModel.get("cheap/a"), { model: "cheap/a", nodes_finished: 0, nodes_passed_up: 1, times_unavailable: 0, persona_fallbacks: 0 });
	assert.deepEqual(byModel.get("mid/b"), { model: "mid/b", nodes_finished: 0, nodes_passed_up: 0, times_unavailable: 1, persona_fallbacks: 0 });
	assert.deepEqual(byModel.get("strong/c"), { model: "strong/c", nodes_finished: 0, nodes_passed_up: 0, times_unavailable: 0, persona_fallbacks: 1 });
	assert.deepEqual(byModel.get("fb/one"), { model: "fb/one", nodes_finished: 0, nodes_passed_up: 1, times_unavailable: 0, persona_fallbacks: 0 });
	assert.deepEqual(byModel.get("fb/two"), { model: "fb/two", nodes_finished: 1, nodes_passed_up: 0, times_unavailable: 0, persona_fallbacks: 0 });

	// Plain text report and JSON output both include the model ladder counts.
	const report = formatFactoryMetricsReport(projection);
	assert.match(report, /Model ladder metrics: finished=1, passed_up=2, unavailable=1, persona_fallbacks=1/);
	assert.match(report, /mid\/b: finished=0, passed_up=0, unavailable=1, persona_fallbacks=0/);
	assert.match(report, /strong\/c: finished=0, passed_up=0, unavailable=0, persona_fallbacks=1/);
	const json = formatFactoryMetricsJson(projection);
	assert.deepEqual(json.model_ladder, ml);
});

test("model ladder metrics report missing and corrupt evidence as unavailable, never as zero", (t) => {
	const ladder = [{ model: "cheap/a", tries: 1 }, { model: "strong/b", tries: 1 }];
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap/a",
		status: "closed",
		model_ladder: ladder,
	};
	const run = makeTempRun(t, { taskId: "run_metrics_corrupt", agents: [builder] });
	// Write corrupt ladder-final.json
	writeFileSync(ladderFinalPath(run.sessionDir, "a1-build"), "{not-json", "utf8");

	const projection = projectFactoryMetrics({
		factory: { factory_id: "fac_ml2", name: "Corrupt Ladder Factory" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", run.taskId, run.projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(projection.model_ladder.available, false);
	assert.equal(projection.model_ladder.status, "evidence_unavailable");
	assert.equal(projection.model_ladder.unavailable_nodes_count, 1);
	assert.equal(projection.model_ladder.unavailable_nodes_by_reason.corrupt_result_file, 1);
	const report = formatFactoryMetricsReport(projection);
	assert.match(report, /Model ladder metrics: evidence unavailable \(unavailable_nodes=1 \[corrupt_result_file: 1\]\)/);
});

test("viewer Stats DOM renders Model ladder metrics table and opens Evidence on unavailable ladder nodes", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "fwv-ml-stats-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();

	const payload = {
		report_only: true,
		schema_version: 1,
		factory_id: "fac_1",
		factory_name: "Alpha",
		generated_at: "2026-12-29T12:00:00.000Z",
		speed_and_cost_withheld: false,
		outcomes: { available: true, settled_count: 1, cleared_count: 0, with_outcome_count: 0, unrecorded_count: 1, coverage_label: "1 settled, 0 with outcome", by_kind: { merged: 0, reverted: 0, abandoned: 0, "escaped-defect": 0 }, records: [] },
		token_ledger: { available: false, totals: null, recorded_attempts: 0, usage_unavailable_count: 0, usage_unavailable_by_reason: {}, runs_without_evidence_count: 0, runs_without_evidence_by_reason: {}, command_nodes_skipped: 0, models: [] },
		model_ladder: {
			tier: "run_evidence",
			available: true,
			status: "available",
			total_nodes_finished: 1,
			total_nodes_passed_up: 1,
			total_times_unavailable: 1,
			total_persona_fallbacks: 1,
			by_model: [
				{ model: "nemochonk", nodes_finished: 0, nodes_passed_up: 1, times_unavailable: 1, persona_fallbacks: 0 },
				{ model: "opus", nodes_finished: 1, nodes_passed_up: 0, times_unavailable: 0, persona_fallbacks: 1 },
			],
			unavailable_nodes_count: 1,
			unavailable_nodes_by_reason: { corrupt_result_file: 1 },
			runs_without_evidence_count: 0,
			runs_without_evidence_by_reason: {},
		},
		cycle_time_series: [],
		metrics: {
			queue_wait: { id: "queue_wait", label: "Queue wait", available: false, status: "evidence_unavailable", value: null, sample_size: 0, sample_unit: "inputs", unavailable_count: 0, unavailable_by_reason: {} },
			cycle_time: { id: "cycle_time", label: "Cycle time", available: false, status: "evidence_unavailable", value: null, sample_size: 0, sample_unit: "inputs", unavailable_count: 0, unavailable_by_reason: {} },
			blocked_head_time: { id: "blocked_head_time", label: "Blocked head time", available: false, status: "evidence_unavailable", value: null, sample_size: 0, sample_unit: "holds", unavailable_count: 0, unavailable_by_reason: {}, by_kind: {} },
			exhaustion_rate: { id: "exhaustion_rate", label: "Exhaustion rate", available: true, value: 0, numerator: 0, denominator: 1, sample_size: 1, sample_unit: "runs", unavailable_count: 0, unavailable_by_reason: {} },
			operator_clearance_rate: { id: "operator_clearance_rate", label: "Operator clearance rate", available: true, value: 0, numerator: 0, denominator: 1, sample_size: 1, sample_unit: "runs", unavailable_count: 0, unavailable_by_reason: {} },
			first_pass_approval_rate: { id: "first_pass_approval_rate", label: "First-pass approval rate", available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, sample_unit: "runs", unavailable_count: 0, unavailable_by_reason: {} },
			rollbacks_per_bound_version: { id: "rollbacks_per_bound_version", label: "Rollbacks per bound version", available: false, status: "evidence_unavailable", value: null, sample_size: 0, sample_unit: "runs", unavailable_count: 0, unavailable_by_reason: {}, by_version: {} },
			check_and_command_failure_rate: { id: "check_and_command_failure_rate", label: "Check failure rate", available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, sample_unit: "checks", unavailable_count: 0, unavailable_by_reason: {} },
			human_intervention_rate: { id: "human_intervention_rate", label: "Human intervention rate", available: false, status: "evidence_unavailable", value: null, numerator: 0, denominator: 0, sample_size: 0, sample_unit: "runs", unavailable_count: 0, unavailable_by_reason: {} },
		},
	};

	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then(r => r.text()),
				fetch(`${viewer.url}/app.js`).then(r => r.text()),
			]);
			const app = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=stats", async (url) => {
				if (url === "/api/factories") return jsonResp(200, [{ factory_id: "fac_1", name: "Alpha", current_version: "v1", management: "managed" }]);
				if (url === "/api/factories/fac_1/metrics") return jsonResp(200, payload);
				return jsonResp(200, {});
			});
			await flushMicrotasks();
			const bodyText = textOf(app.content);
			assert.match(bodyText, /Model ladder metrics/);
			assert.match(bodyText, /nemochonk/);
			assert.match(bodyText, /opus/);
			assert.match(bodyText, /unavailable_nodes=1 \[corrupt_result_file: 1\]/);
			const ev = app.content.querySelectorAll("details").find(d => d.querySelector("h3") && textOf(d.querySelector("h3")!) === "Evidence")!;
			assert.equal(ev.hasAttribute("open"), true, "Evidence opens when ladder nodes are unavailable");
			app.dispose();
		},
	);
});

// ---------------------------------------------------------------------------
// 2. Deferred bugs: BUG-153, BUG-159, BUG-160, BUG-161
// ---------------------------------------------------------------------------

test("BUG-153: actively working replacement ladder agent reports Running (not closed/uncertain or Progress attempt mismatch)", (t) => {
	const ladder = [{ model: "cheap", tries: 1 }, { model: "strong", tries: 2 }];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 2,
		on_exhausted: "needs_attention",
		builder_ladder_tries: 3,
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed", // root closed because it was replaced
		model_ladder: ladder,
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "strong",
		status: "ready",
		inbound: ["a1-build"],
	};
	const run = makeTempRun(t, {
		taskId: "run_bug153",
		reviewPlan: { version: 1, loops: [loop] },
		agents: [builder, reviewer],
	});
	const { sessionDir, manifest } = run;
	writeRootConfig(sessionDir, manifest, builder);
	writeSimpleCompletion(sessionDir, manifest, builder, "a1-build.1", "a1-build.1", "failure", "cheap fail");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build",
		sequence: 1,
		predecessor_instance_id: "a1-build",
		predecessor_attempt_id: "a1-build.1",
		predecessor_persona: "builder",
		successor_instance_id: "a1-build-s2",
		successor_attempt_id: "a1-build-s2.2",
		successor_persona: "builder",
		successor_model: "strong",
		trigger_reason: "next_rung",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "launching" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "admitted" }));
	writeReadyAlive(sessionDir, manifest, "a1-build-s2");
	writeWorkingProgress(sessionDir, manifest, "a1-build-s2", "a1-build-s2.2");

	const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
	const obs2 = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(obs2.status, "running", `expected running on .2, got ${obs2.status}: ${obs2.reason}`);
	assert.equal(obs2.attempt_id, "a1-build-s2.2");
	assert.equal(obs2.ladder?.model, "strong");
	assert.equal(obs2.ladder?.rung, 2);
	assert.equal(obs2.ladder?.total_rungs, 2);
	assert.equal(obs2.ladder?.try_in_rung, 1);
	assert.equal(obs2.ladder?.rung_tries, 2);
	assert.equal(obs2.ladder_attempt?.outcome, undefined, "in-progress attempt must not be labelled unsuccessful");

	// Now strong finishes .2, gets rejected, and starts .3 (still no ladder-final.json).
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-s2" }, "a1-build-s2.2", "a1-build-s2.2", "success", "strong try 1", { outputs: { ok: true } });
	atomicJson(handoffClaimPath(sessionDir, "a1-build-s2.3", "a2-review"), {
		version: 1,
		handoff_id: "hrev2",
		run_id: manifest.task_id,
		source_instance_id: "a2-review",
		destination: { instance_id: "a1-build-s2", node_id: "build", attempt_id: "a1-build-s2.3" },
		source: { instance_id: "a2-review", attempt_id: "a2-review.2" },
		claimed_at: "2026-12-29T10:06:00.000Z",
		input_digest: "drev2",
	});
	writeWorkingProgress(sessionDir, manifest, "a1-build-s2", "a1-build-s2.3");

	const obs3 = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(obs3.status, "running", `expected running on .3, got ${obs3.status}: ${obs3.reason}`);
	assert.equal(obs3.attempt_id, "a1-build-s2.3");
	assert.equal(obs3.attempt_number, 3);
	assert.equal(obs3.corrupt_or_unverified, undefined);
	assert.equal(obs3.ladder_attempt?.outcome, undefined, "in-progress .3 attempt must not be labelled unsuccessful");
});

test("BUG-159: ladder builder failing before any review keeps its own failed attempts alongside fallback.1", (t) => {
	const ladder = [{ model: "cheap", tries: 1 }, { model: "mid", tries: 1 }];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 1,
		on_exhausted: "needs_attention",
		builder_ladder_tries: 2,
		fallback: {
			persona: "expert",
			instance_id: "a1-build-fallback",
			model: "opus",
		},
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
		model_ladder: ladder,
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "opus",
		status: "ready",
		inbound: ["a1-build"],
	};
	const run = makeTempRun(t, {
		taskId: "run_bug159",
		reviewPlan: { version: 1, loops: [loop] },
		agents: [builder, reviewer],
	});
	const { sessionDir, manifest } = run;
	writeRootConfig(sessionDir, manifest, builder);
	writeSimpleCompletion(sessionDir, manifest, builder, "a1-build.1", "a1-build.1", "failure", "cheap failed");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build",
		sequence: 1,
		predecessor_instance_id: "a1-build",
		predecessor_attempt_id: "a1-build.1",
		predecessor_persona: "builder",
		successor_instance_id: "a1-build-s2",
		successor_attempt_id: "a1-build-s2.2",
		successor_persona: "builder",
		successor_model: "mid",
		trigger_reason: "next_rung",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "failed" }));
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-s2" }, "a1-build-s2.2", "a1-build-s2.2", "failure", "mid failed");
	writeLadderFinalFile(sessionDir, manifest, "a1-build", "build", {
		final_outcome: "exhausted",
		last_attempt: 2,
		last_instance_id: "a1-build-s2",
		last_attempt_id: "a1-build-s2.2",
		last_key: "a1-build-s2.2",
		last_model: "mid",
		last_rung_index: 1,
		last_try_in_rung: 1,
		reason: "Model ladder exhausted",
	});

	// Fallback triggered at attempt 1 (no review ran before builder ladder exhausted).
	atomicJson(escalationPath(sessionDir, "a2-review"), {
		version: 2,
		run_id: manifest.task_id,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 0,
		trigger_kind: "failure",
		trigger_builder_attempt_id: "a1-build-s2.2",
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 1,
		fallback_tries: 1,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.1", "a1-build-fallback.1", "success", "fallback fixed it");

	const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
	const latest = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(latest.attempt_id, "a1-build-fallback.1");
	const history = resolveNodeAttempts(manifest, builder, byInst, [], latest);
	assert.equal(history.totalAttempts, 3);
	assert.equal(history.totalAttemptsExact, true);
	assert.deepEqual(
		history.attempts.map(a => a.attempt_id),
		["a1-build-fallback.1", "a1-build-s2.2", "a1-build.1"],
	);
	assert.equal(history.attempts[0]?.ladder_attempt?.fallback_persona, "expert");
	assert.equal(history.attempts[1]?.ladder_attempt?.model, "mid");
	assert.equal(history.attempts[2]?.ladder_attempt?.model, "cheap");
	assert.ok(history.attempts[2]?.ladder_attempt?.next_reason, "earlier attempt should carry reason for moving on");
});

test("BUG-160: builder node with fallback uses fallback-aware max_attempts (never 3 of 2)", (t) => {
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 1,
		on_exhausted: "needs_attention",
		fallback: {
			persona: "expert",
			instance_id: "a1-build-fallback",
			model: "opus",
		},
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "strong",
		status: "closed",
		inbound: ["a1-build"],
	};
	const run = makeTempRun(t, {
		taskId: "run_bug160",
		reviewPlan: { version: 1, loops: [loop] },
		agents: [builder, reviewer],
	});
	const { sessionDir, manifest } = run;
	atomicJson(escalationPath(sessionDir, "a2-review"), {
		version: 1,
		run_id: manifest.task_id,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 2,
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 3,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.3", "a1-build-fallback.3", "success", "fb3 ok");

	const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
	const obsBuilder = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(obsBuilder.attempt_number, 3);
	assert.equal(obsBuilder.max_attempts, 3, "must not report attempt 3 of 2");

	// Error path on reviewer must also report fallback-aware max_attempts (3).
	writeFileSync(finalizePath(sessionDir, "a2-review"), "{corrupt", "utf8");
	const obsRevErr = resolveNodeObservation(manifest, reviewer, byInst, []);
	assert.equal(obsRevErr.corrupt_or_unverified, true);
	assert.equal(obsRevErr.max_attempts, 3);
});

test("BUG-161: ladder exhaustion copy includes fallback persona and failure reason", (t) => {
	const ladder = [{ model: "cheap", tries: 1 }, { model: "mid", tries: 1 }];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 1,
		on_exhausted: "needs_attention",
		builder_ladder_tries: 2,
		fallback: {
			persona: "expert",
			instance_id: "a1-build-fallback",
			model: "opus",
		},
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
		model_ladder: ladder,
	};
	const run = makeTempRun(t, {
		taskId: "run_bug161",
		reviewPlan: { version: 1, loops: [loop] },
		agents: [builder],
	});
	const { sessionDir, manifest } = run;
	atomicJson(escalationPath(sessionDir, "a2-review"), {
		version: 2,
		run_id: manifest.task_id,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 0,
		trigger_kind: "failure",
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 1,
		fallback_tries: 1,
		phase: "failed",
		error: "model unavailable",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	const note = readFallbackFailureNote({
		manifest,
		loop,
		fallbackStartupFailed: true,
		finalizationExhaustedReason: "spawn exited 1",
	});
	assert.equal(note, "fallback expert failed to start (spawn exited 1)");
	const copy = buildLadderExhaustionCopy({
		runId: manifest.task_id,
		nodeId: "build",
		rootInstanceId: "a1-build",
		ladder,
		attempts: [],
		final: { final_outcome: "exhausted", reason: "Model ladder exhausted" },
		onExhausted: "needs_attention",
		fallbackNote: note,
	});
	assert.match(copy.reason, /fallback expert failed to start \(spawn exited 1\)/);
	assert.ok(copy.evidence.some(line => /fallback expert failed to start/.test(line)));
});

// ---------------------------------------------------------------------------
// 3. Standalone ladder output history, scrubbing & DOM rendering
// ---------------------------------------------------------------------------

test("standalone ladder node exposes full attempt history, skipped rungs, scrubbed text, and DOM ladder line", async (t) => {
	const ladder = [{ model: "cheap\x00/a", tries: 1 }, { model: "strong/b", tries: 1 }];
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap/a",
		status: "closed",
		model_ladder: ladder,
	};
	const run = makeTempRun(t, { taskId: "run_standalone_viewer", agents: [builder] });
	const { sessionDir, manifest } = run;
	writeRootConfig(sessionDir, manifest, builder);
	writeErrorFile(sessionDir, "a1-build", `secret path ${run.projectCwd}/key.pem connection refused`, "connection");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build",
		sequence: 1,
		predecessor_instance_id: "a1-build",
		predecessor_attempt_id: "a1-build.1",
		predecessor_persona: "builder",
		successor_instance_id: "a1-build-s2",
		successor_attempt_id: "a1-build-s2.2",
		successor_persona: "builder",
		successor_model: "strong/b",
		trigger_reason: "unreachable",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "launching" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "admitted" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build", 1, () => ({ phase: "completed" }));
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-s2" }, "a1-build-s2.2", "a1-build-s2", "success", "All green");
	writeLadderFinalFile(sessionDir, manifest, "a1-build", "build", {
		final_outcome: "success",
		last_attempt: 2,
		last_instance_id: "a1-build-s2",
		last_attempt_id: "a1-build-s2.2",
		last_key: "a1-build-s2",
		last_model: "strong/b",
		last_rung_index: 1,
		last_try_in_rung: 1,
		reason: "Succeeded on rung 2",
		unreachable_models: ["cheap\x00/a"],
	});

	const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
	const obs = resolveNodeObservation(manifest, builder, byInst, [run.projectCwd]);
	assert.equal(obs.status, "succeeded");
	assert.equal(obs.ladder?.model, "strong/b");
	assert.equal(obs.ladder?.rung, 2);
	assert.equal(obs.ladder?.total_rungs, 2);
	assert.equal(obs.ladder_skipped_rungs?.length, 1);

	const hist = resolveNodeAttempts(manifest, builder, byInst, [run.projectCwd], obs);
	assert.equal(hist.totalAttempts, 2);
	assert.equal(hist.attempts.length, 2);
	assert.equal(hist.attempts[0]?.ladder_attempt?.model, "strong/b");
	assert.equal(hist.attempts[1]?.ladder_attempt?.outcome, "unreachable");
	assert.ok(hist.attempts[1]?.ladder_attempt?.next_reason);

	// Verify outputSnapshot scrubs control chars and paths inside ladder fields.
	const mockRelease: ReleasedFactoryRun = {
		attempt_id: "att_1",
		input_id: "in_1",
		bound_version: "v1",
		manifest: {
			...manifest,
			factory_managed: { factory_id: "fac_1", attempt_id: "att_1", input_id: "in_1", bound_version: "v1" },
		} as unknown as BootstrapManifest,
		definition: {
			version: "v1",
			topology: "graph",
			agents: [{ node: { node_id: "build", persona: "builder", sub_task: "task" }, model: "cheap/a" }],
		} as unknown as ReleasedFactoryRun["definition"],
	};
	const mockInspection = {
		factory: { factory_id: "fac_1", name: "Ladder", current_version: "v1" },
		attempts: [{ attempt_id: "att_1", input_id: "in_1", task_id: manifest.task_id, bound_version: "v1", state: "settled", release_authorized: true, historical: true, settlement: { outcome: "succeeded", execution_settlement: { state: "settled" }, capacity_release: "released" } }],
		capacity: { factory_slot: "free", checkout_slot: "free" },
		head_status: { eligible: false, blocking_kind: "empty" },
		uncertainty: [],
	} as unknown as Parameters<typeof nodeOutputSnapshot>[2];
	const outRes = nodeOutputSnapshot("fac_1", "build", mockInspection, [], [run.projectCwd], { retainedRelease: mockRelease });
	assert.equal(outRes.kind, "ok");
	const outJson = JSON.stringify(outRes.body);
	assert.doesNotMatch(outJson, /\x00/);
	assert.equal(outJson.includes(run.projectCwd), false, "outputSnapshot must scrub project path from ladder fields");
	assert.ok(Array.isArray(outRes.body.skipped_rungs) && outRes.body.skipped_rungs.length === 1, `got body: ${outJson}`);
	assert.equal((outRes.body.attempts as Array<Record<string, unknown>>).length, 2);

	// Verify Graph & Attempt output DOM rendering of ladder info and skipped rungs.
	const root = mkdtempSync(join(tmpdir(), "fwv-ml-graph-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	const livePayload = {
		factory_id: "fac_1",
		current_version: "v1",
		checked_at: "2026-12-29T10:12:00.000Z",
		state: "running",
		run: { run_id: manifest.task_id, attempt_id: "att_1", bound_version: "v1" },
		graph: {
			evidence: "available",
			bound_version: "v1",
			topology: "graph",
			nodes: [{
				id: "build",
				kind: "agent",
				model: "nemochonk",
				ladder: { model: "nemochonk", rung: 1, total_rungs: 2, try_in_rung: 2, rung_tries: 3, skipped_rungs: [{ rung: 1, model: "tiny", cause: "connection" }] },
				attempt_id: "a1-build.2",
				status: "running",
				status_text: "Running",
				current_attempt: { attempt_id: "a1-build.2", attempt_number: 2, max_attempts: 5, instance_id: "a1-build", status: "running", status_text: "Running", resource_state: "ready", process_state: "alive" },
			}],
			edges: [],
			joins: [],
			feedback_edges: [],
		},
		outcome: "running",
		settlement: "unsettled",
		capacity_release: "held",
		reason: "running",
	};
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then(r => r.text()),
				fetch(`${viewer.url}/app.js`).then(r => r.text()),
			]);
			const app = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=graph&node=build", async (url) => {
				if (url === "/api/factories") return jsonResp(200, [{ factory_id: "fac_1", name: "Ladder", current_version: "v1", management: "managed" }]);
				if (url === "/api/factories/fac_1/live") return jsonResp(200, livePayload);
				if (url === "/api/factories/fac_1/output?node=build") return jsonResp(200, outRes.body);
				return jsonResp(200, {});
			});
			await flushMicrotasks();
			const nodeGroup = app.content.querySelectorAll("g").find(el => el.getAttribute("data-node-id") === "build")!;
			assert.ok(nodeGroup, "graph node group should exist");
			for (const fn of nodeGroup.listeners.get("click") ?? []) fn({});
			await flushMicrotasks();
			const contentText = textOf(app.content);
			assert.match(contentText, /nemochonk 2\/3 · rung 1\/2/);
			assert.ok(app.content.querySelectorAll("tspan").some(el => el.classList.contains("node-ladder-line")));
			assert.match(contentText, /Skipped rungs \(unavailable\)/);
			assert.match(contentText, /unavailable \(skipped as unreachable: connection\)/);
			assert.match(contentText, /Next:/);
			app.dispose();
		},
	);
});

// ---------------------------------------------------------------------------
// 4. Fix round 1 deciding tests (findings 1–9)
// ---------------------------------------------------------------------------

test("r1 F1: pending, waiting, and running ladder attempts have no outcome (never unsuccessful)", (t) => {
	const ladder = [{ model: "cheap/model", tries: 1 }, { model: "strong/model", tries: 1 }];
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap/model",
		status: "ready",
		model_ladder: ladder,
	};
	const run = makeTempRun(t, { taskId: "run_r1_f1", agents: [builder] });
	const byInst = new Map(run.manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));

	// Pending
	const pending = resolveNodeObservation(run.manifest, builder, byInst, []);
	assert.equal(pending.status, "pending");
	assert.equal(pending.ladder_attempt?.outcome, undefined);

	// Waiting
	writeReadyAlive(run.sessionDir, run.manifest, "a1-build");
	atomicJson(join(run.sessionDir, "a1-build.progress.json"), {
		version: 1,
		token: run.manifest.token,
		task_id: run.taskId,
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		state: "waiting",
		started_at: Date.now() - 1000,
		updated_at: Date.now(),
	});
	const waiting = resolveNodeObservation(run.manifest, builder, byInst, []);
	assert.equal(waiting.status, "waiting");
	assert.equal(waiting.ladder_attempt?.outcome, undefined);

	// Running
	writeWorkingProgress(run.sessionDir, run.manifest, "a1-build", "a1-build.1");
	const running = resolveNodeObservation(run.manifest, builder, byInst, []);
	assert.equal(running.status, "running");
	assert.equal(running.ladder_attempt?.outcome, undefined);
});

test("r1 F2 & F3: fallback persona climbing its own 2-rung ladder shows real model, real history, and live working fallback", (t) => {
	const builderLadder = [{ model: "cheap", tries: 1 }];
	const fbLadder = [{ model: "fb-first", tries: 1 }, { model: "fb-second", tries: 1 }];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 0,
		on_exhausted: "needs_attention",
		structured_review: true,
		builder_ladder_tries: 1,
		fallback: {
			persona: "expert",
			instance_id: "a1-build-fallback",
			model: "fb-first",
			model_ladder: fbLadder,
		},
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
		model_ladder: builderLadder,
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "strong",
		status: "ready",
		inbound_edges: ["a1-build"],
	};
	const run = makeTempRun(t, {
		taskId: "run_r1_f2_f3",
		reviewPlan: {
			version: 1,
			max_total_attempts: 6,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [loop],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, reviewer],
	});
	const { sessionDir, manifest } = run;
	const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
	writeRootConfig(sessionDir, manifest, builder);
	writeSimpleCompletion(sessionDir, manifest, builder, "a1-build.1", "a1-build.1", "failure", "cheap fail");
	writeLadderFinalFile(sessionDir, manifest, "a1-build", "build", {
		final_outcome: "exhausted",
		last_attempt: 1,
		last_instance_id: "a1-build",
		last_attempt_id: "a1-build.1",
		last_key: "a1-build.1",
		last_model: "cheap",
		last_rung_index: 0,
		last_try_in_rung: 1,
		reason: "Model ladder exhausted",
	});

	// Fallback actively working on rung 1 (F3: live fallback speaker before outcome exists).
	atomicJson(escalationPath(sessionDir, "a2-review"), {
		version: 2,
		run_id: manifest.task_id,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 0,
		trigger_kind: "failure",
		trigger_builder_attempt_id: "a1-build.1",
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "fb-first",
		fallback_model_ladder: fbLadder,
		fallback_attempt: 1,
		fallback_tries: 2,
		phase: "admitted",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:06:30.000Z",
	});
	writeReadyAlive(sessionDir, manifest, "a1-build-fallback");
	writeWorkingProgress(sessionDir, manifest, "a1-build-fallback", "a1-build-fallback.1");
	const liveFb1 = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(liveFb1.status, "running");
	assert.equal(liveFb1.attempt_id, "a1-build-fallback.1");
	assert.equal(liveFb1.ladder?.model, "fb-first");
	assert.equal(liveFb1.ladder?.fallback_persona, "expert");
	assert.equal(liveFb1.ladder_attempt?.outcome, undefined);

	// fb-first is unreachable (skipped), fb-second starts and is actively working (NO ladder-final.json yet).
	writeErrorFile(sessionDir, "a1-build-fallback.1", "down", "connection");
	commitNodeSuccession({
		dir: sessionDir,
		run_id: manifest.task_id,
		node_id: "build",
		root_instance_id: "a1-build-fallback",
		sequence: 1,
		predecessor_instance_id: "a1-build-fallback",
		predecessor_attempt_id: "a1-build-fallback.1",
		predecessor_persona: "expert",
		successor_instance_id: "a1-build-fallback-s2",
		successor_attempt_id: "a1-build-fallback-s2.2",
		successor_persona: "expert",
		successor_model: "fb-second",
		trigger_reason: "unreachable",
	});
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "launching" }));
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "admitted" }));
	writeReadyAlive(sessionDir, manifest, "a1-build-fallback-s2");
	writeWorkingProgress(sessionDir, manifest, "a1-build-fallback-s2", "a1-build-fallback-s2.2");

	const liveFb2 = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(liveFb2.status, "running");
	assert.equal(liveFb2.attempt_id, "a1-build-fallback-s2.2");
	assert.equal(liveFb2.ladder?.model, "fb-second");
	assert.equal(liveFb2.ladder?.rung, 2);
	assert.equal(liveFb2.ladder?.total_rungs, 2);
	assert.equal(liveFb2.ladder_skipped_rungs?.length, 1);
	assert.equal(liveFb2.ladder_skipped_rungs?.[0]?.model, "fb-first");
	assert.equal(liveFb2.ladder_attempt?.outcome, undefined);

	// fb-second succeeds and writes a1-build-fallback.ladder-final.json.
	updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "completed" }));
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-fallback-s2", persona_name: "expert" }, "a1-build-fallback-s2.2", "a1-build-fallback-s2.2", "success", "fb2 fixed");
	writeLadderFinalFile(sessionDir, manifest, "a1-build-fallback", "build", {
		final_outcome: "success",
		last_attempt: 2,
		last_instance_id: "a1-build-fallback-s2",
		last_attempt_id: "a1-build-fallback-s2.2",
		last_key: "a1-build-fallback-s2.2",
		last_model: "fb-second",
		last_rung_index: 1,
		last_try_in_rung: 1,
		reason: "Succeeded on fallback rung 2",
		unreachable_models: ["fb-first"],
	});

	const doneFb2 = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(doneFb2.ladder?.model, "fb-second");
	assert.equal(doneFb2.ladder?.rung, 2);
	assert.equal(doneFb2.ladder_skipped_rungs?.[0]?.model, "fb-first");
	const hist = resolveNodeAttempts(manifest, builder, byInst, [], doneFb2);
	assert.deepEqual(
		hist.attempts.map(a => a.attempt_id),
		["a1-build-fallback-s2.2", "a1-build-fallback.1", "a1-build.1"],
	);
	assert.equal(hist.attempts[0]?.ladder_attempt?.model, "fb-second");
	assert.equal(hist.attempts[1]?.ladder_attempt?.model, "fb-first");
	assert.equal(hist.attempts[1]?.ladder_attempt?.outcome, "unreachable");
	assert.equal(hist.attempts[2]?.ladder_attempt?.model, "cheap");
});

test("r1 F4 & F6: single-model fallback metrics require real approval, resolve ladder reviewer, and report missing evidence", (t) => {
	const revLadder = [{ model: "rev-cheap", tries: 1 }, { model: "rev-strong", tries: 1 }];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 1,
		on_exhausted: "needs_attention",
		structured_review: true,
		member_ladders: ["a2-review"],
		fallback: {
			persona: "expert",
			instance_id: "a1-build-fallback",
			model: "opus",
		},
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "rev-cheap",
		status: "closed",
		inbound_edges: ["a1-build"],
		model_ladder: revLadder,
	};

	// Case A: rejected by replaced ladder reviewer (a2-review-s2.3) -> NOT finished!
	const r1 = makeTempRun(t, {
		taskId: "run_r1_f4_rej",
		reviewPlan: {
			version: 1,
			max_total_attempts: 8,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [loop],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, reviewer],
	});
	writeRootConfig(r1.sessionDir, r1.manifest, reviewer);
	atomicJson(escalationPath(r1.sessionDir, "a2-review"), {
		version: 1,
		run_id: r1.taskId,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 2,
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 3,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(r1.sessionDir, r1.manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.3", "a1-build-fallback.3", "success", "fb attempt 3");
	commitNodeSuccession({
		dir: r1.sessionDir,
		run_id: r1.taskId,
		node_id: "review",
		root_instance_id: "a2-review",
		sequence: 1,
		predecessor_instance_id: "a2-review",
		predecessor_attempt_id: "a2-review.3",
		predecessor_persona: "reviewer",
		successor_instance_id: "a2-review-s2",
		successor_attempt_id: "a2-review-s2.3",
		successor_persona: "reviewer",
		successor_model: "rev-strong",
		trigger_reason: "failure",
	});
	updateNodeSuccession(r1.sessionDir, r1.taskId, "a2-review", 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(r1.sessionDir, r1.taskId, "a2-review", 1, () => ({ phase: "launching" }));
	updateNodeSuccession(r1.sessionDir, r1.taskId, "a2-review", 1, () => ({ phase: "admitted" }));
	updateNodeSuccession(r1.sessionDir, r1.taskId, "a2-review", 1, () => ({ phase: "completed" }));
	writeSimpleCompletion(r1.sessionDir, r1.manifest, { ...reviewer, instance_id: "a2-review-s2" }, "a2-review-s2.3", "a2-review-s2.3", "success", "rejected", {
		outputs: {
			verdict: "reject",
			findings: [{ severity: "blocker", summary: "Missing fix", requirement: "req-1", evidence: "file.ts:1", resolution: "fix it" }],
		},
	});
	writeLadderFinalFile(r1.sessionDir, r1.manifest, "a2-review", "review", {
		final_outcome: "success",
		last_attempt: 3,
		last_instance_id: "a2-review-s2",
		last_attempt_id: "a2-review-s2.3",
		last_key: "a2-review-s2.3",
		last_model: "rev-strong",
		last_rung_index: 1,
		last_try_in_rung: 1,
		reason: "Reviewed",
	});
	atomicJson(finalizePath(r1.sessionDir, "a2-review"), {
		version: 1,
		run_id: r1.taskId,
		node_id: "review",
		instance_id: "a2-review",
		attempt_id: "a2-review.3",
		finalized_by: "a2-review",
		finalized_at: "2026-12-29T10:08:00.000Z",
		exhausted: { state: "needs_attention", reason: "out of revisions" },
	});
	const projA = projectFactoryMetrics({
		factory: { factory_id: "f_rej", name: "Rej" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", r1.taskId, r1.projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(projA.model_ladder.unavailable_nodes_count, 0, `expected no unavailable evidence, got ${JSON.stringify(projA.model_ladder)}`);
	const opusA = projA.model_ladder.by_model.find(m => m.model === "opus");
	assert.equal(opusA?.nodes_finished ?? 0, 0, "rejected fallback on replaced ladder reviewer must not count as finished");

	// Case B: completed single-model fallback missing result file -> missing_result_file!
	const r2 = makeTempRun(t, {
		taskId: "run_r1_f4_miss",
		reviewPlan: {
			version: 1,
			max_total_attempts: 8,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [loop],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, reviewer],
	});
	writeRootConfig(r2.sessionDir, r2.manifest, reviewer);
	atomicJson(escalationPath(r2.sessionDir, "a2-review"), {
		version: 1,
		run_id: r2.taskId,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 2,
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 3,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	const projB = projectFactoryMetrics({
		factory: { factory_id: "f_miss", name: "Miss" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", r2.taskId, r2.projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(projB.model_ladder.unavailable_nodes_by_reason.missing_result_file, 2, `got ${JSON.stringify(projB.model_ladder)}`);

	// Case C: succeeded single-model fallback whose reviewer ended blocked without verdict -> NOT finished!
	const r3 = makeTempRun(t, {
		taskId: "run_r1_f4_blocked",
		reviewPlan: {
			version: 1,
			max_total_attempts: 8,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [{ ...loop, member_ladders: undefined }],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, { ...reviewer, model_ladder: undefined }],
	});
	atomicJson(join(r3.sessionDir, "manifest.json"), { ...r3.manifest, version: 6 });
	r3.manifest.version = 6;
	atomicJson(escalationPath(r3.sessionDir, "a2-review"), {
		version: 1,
		run_id: r3.taskId,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 2,
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 3,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(r3.sessionDir, r3.manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.3", "a1-build-fallback.3", "success", "fb attempt 3");
	const projC = projectFactoryMetrics({
		factory: { factory_id: "f_blk", name: "Blk" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", r3.taskId, r3.projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(projC.model_ladder.by_model.find(m => m.model === "opus")?.nodes_finished ?? 0, 0, "unreviewed fallback must not count as finished");

	// Case D: approved single-model fallback counts nodes_finished === 1.
	const r4 = makeTempRun(t, {
		taskId: "run_r2_f2_approved",
		reviewPlan: {
			version: 1,
			max_total_attempts: 8,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [{ ...loop, member_ladders: undefined }],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, { ...reviewer, model_ladder: undefined }],
	});
	atomicJson(join(r4.sessionDir, "manifest.json"), { ...r4.manifest, version: 6 });
	r4.manifest.version = 6;
	atomicJson(escalationPath(r4.sessionDir, "a2-review"), {
		version: 1,
		run_id: r4.taskId,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 2,
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 3,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(r4.sessionDir, r4.manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.3", "a1-build-fallback.3", "success", "fb fixed");
	writeSimpleCompletion(r4.sessionDir, r4.manifest, { ...reviewer, model_ladder: undefined }, "a2-review.3", "a2-review.3", "success", "approved", { outputs: { verdict: "approve", findings: [] } });
	atomicJson(finalizePath(r4.sessionDir, "a2-review"), {
		version: 1,
		run_id: r4.taskId,
		node_id: "review",
		instance_id: "a2-review",
		attempt_id: "a2-review.3",
		finalized_by: "a2-review",
		finalized_at: "2026-12-29T10:08:00.000Z",
	});
	const projD = projectFactoryMetrics({
		factory: { factory_id: "f_app", name: "App" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", r4.taskId, r4.projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(projD.model_ladder.unavailable_nodes_count, 0, `expected no unavailable evidence, got ${JSON.stringify(projD.model_ladder)}`);
	assert.equal(projD.model_ladder.by_model.find(m => m.model === "opus")?.nodes_finished, 1, `approved fallback counts as finished, got ${JSON.stringify(projD.model_ladder)}`);

	// Case E: finalized review with neither result nor disposition reports missing_result_file.
	const r5 = makeTempRun(t, {
		taskId: "run_r2_f2_missing_rev",
		reviewPlan: {
			version: 1,
			max_total_attempts: 8,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [{ ...loop, member_ladders: undefined }],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, { ...reviewer, model_ladder: undefined }],
	});
	atomicJson(join(r5.sessionDir, "manifest.json"), { ...r5.manifest, version: 6 });
	r5.manifest.version = 6;
	atomicJson(escalationPath(r5.sessionDir, "a2-review"), {
		version: 1,
		run_id: r5.taskId,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 2,
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 3,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(r5.sessionDir, r5.manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.3", "a1-build-fallback.3", "success", "fb fixed");
	atomicJson(finalizePath(r5.sessionDir, "a2-review"), {
		version: 1,
		run_id: r5.taskId,
		node_id: "review",
		instance_id: "a2-review",
		attempt_id: "a2-review.3",
		finalized_by: "a2-review",
		finalized_at: "2026-12-29T10:08:00.000Z",
	});
	const projE = projectFactoryMetrics({
		factory: { factory_id: "f_mrev", name: "Mrev" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", r5.taskId, r5.projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(projE.model_ladder.unavailable_nodes_by_reason.missing_result_file, 1, "finalized review without result or disposition must report missing_result_file");
});

test("r1 F6: liveSnapshot and metricsSnapshot scrub private paths inside ladder model names from real session files", (t) => {
	const ladder = [{ model: "secret/home/alice/private-model", tries: 1 }];
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "secret/home/alice/private-model",
		status: "closed",
		model_ladder: ladder,
	};
	const run = makeTempRun(t, { taskId: "run_r1_f6_scrub", agents: [builder] });
	writeRootConfig(run.sessionDir, run.manifest, builder);
	writeSimpleCompletion(run.sessionDir, run.manifest, builder, "a1-build.1", "a1-build", "success", "done");
	writeLadderFinalFile(run.sessionDir, run.manifest, "a1-build", "build", {
		final_outcome: "success",
		last_attempt: 1,
		last_instance_id: "a1-build",
		last_attempt_id: "a1-build.1",
		last_key: "a1-build",
		last_model: `${run.projectCwd}/secret-model`,
		last_rung_index: 0,
		last_try_in_rung: 1,
		reason: "done",
	});

	const release: ReleasedFactoryRun = {
		attempt_id: "att_1",
		input_id: "in_1",
		bound_version: "v1",
		manifest: {
			...run.manifest,
			factory_managed: { factory_id: "fac_s", attempt_id: "att_1", input_id: "in_1", bound_version: "v1" },
		} as unknown as BootstrapManifest,
		definition: {
			version: "v1",
			topology: "graph",
			agents: [{ node: { node_id: "build", persona: "builder", sub_task: "task" }, model: `${run.projectCwd}/secret-model` }],
		} as unknown as ReleasedFactoryRun["definition"],
	};
	const inspection = {
		factory: { factory_id: "fac_s", name: "Scrub", current_version: "v1", management: "managed" },
		attempts: [{ attempt_id: "att_1", input_id: "in_1", task_id: run.taskId, canonical_checkout: run.projectCwd, bound_version: "v1", state: "released", release_authorized: true, release_authorized_at: "2026-12-29T10:00:00.000Z", created_at: "2026-12-29T09:59:00.000Z", updated_at: "2026-12-29T10:15:00.000Z", historical: false }],
		capacity: { factory_slot: "held", checkout_slot: "held" },
		head_status: { eligible: false, blocking_kind: "empty" },
		queue: [],
		uncertainty: [],
	} as unknown as Parameters<typeof liveSnapshot>[0];

	const live = liveSnapshot(inspection, [release], [run.projectCwd]) as { graph?: { nodes?: Array<{ ladder?: { model: string } }> } };
	assert.ok(live.graph?.nodes?.[0]?.ladder, "liveSnapshot must include node.ladder");
	assert.equal(live.graph!.nodes![0]!.ladder!.model.includes(run.projectCwd), false, "liveSnapshot must scrub ladder.model");

	const settledInspection = {
		...inspection,
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", run.taskId, run.projectCwd)],
		capacity: { factory_slot: "free", checkout_slot: "free" },
	} as unknown as Parameters<typeof metricsSnapshot>[0];
	const metrics = metricsSnapshot(settledInspection, [run.projectCwd]) as { model_ladder?: { by_model: Array<{ model: string }> } };
	assert.equal(metrics.model_ladder?.by_model.length, 1);
	assert.equal(metrics.model_ladder!.by_model[0]!.model.includes(run.projectCwd), false, "metricsSnapshot must scrub by_model[].model");

	// Verify style.css hides .node-ladder-line inside its own narrow-layout rule (not a later rule).
	const css = readFileSync(join(import.meta.dirname, "..", "factory", "viewer", "assets", "style.css"), "utf8");
	assert.match(css, /@media\s*\(max-width:\s*600px\)\s*\{\s*\.node-ladder-line\s*\{[^}]*display:\s*none\s*;?[^}]*\}\s*\}/);
});

test("r1 F7: approved fallback started before any review finalizes build node as succeeded (not waiting)", (t) => {
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 0,
		on_exhausted: "needs_attention",
		structured_review: true,
		builder_ladder_tries: 1,
		fallback: {
			persona: "expert",
			instance_id: "a1-build-fallback",
			model: "opus",
		},
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
		model_ladder: [{ model: "cheap", tries: 1 }],
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "strong",
		status: "closed",
		inbound_edges: ["a1-build"],
	};
	const run = makeTempRun(t, {
		taskId: "run_r1_f7",
		reviewPlan: {
			version: 1,
			max_total_attempts: 4,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [loop],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, reviewer],
	});
	const { sessionDir, manifest } = run;
	writeRootConfig(sessionDir, manifest, builder);
	writeSimpleCompletion(sessionDir, manifest, builder, "a1-build.1", "a1-build.1", "failure", "failed before review");
	writeLadderFinalFile(sessionDir, manifest, "a1-build", "build", {
		final_outcome: "exhausted",
		last_attempt: 1,
		last_instance_id: "a1-build",
		last_attempt_id: "a1-build.1",
		last_key: "a1-build.1",
		last_model: "cheap",
		last_rung_index: 0,
		last_try_in_rung: 1,
		reason: "Model ladder exhausted",
	});
	atomicJson(escalationPath(sessionDir, "a2-review"), {
		version: 2,
		run_id: manifest.task_id,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 0,
		trigger_kind: "failure",
		trigger_builder_attempt_id: "a1-build.1",
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "opus",
		fallback_attempt: 1,
		fallback_tries: 1,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.1", "a1-build-fallback.1", "success", "fixed");
	atomicJson(finalizePath(sessionDir, "a2-review"), {
		version: 1,
		run_id: manifest.task_id,
		node_id: "review",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		finalized_by: "a2-review",
		finalized_at: "2026-12-29T10:08:00.000Z",
	});

	const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
	const obs = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(obs.status, "succeeded");
	assert.equal(obs.finalized, true);
	assert.equal(obs.ladder_attempt?.outcome, "successful");
});

test("r1 F8: factory with no ladders reports not_applicable (no model ladders used) and does not open Evidence", (t) => {
	const root = mkdtempSync(join(tmpdir(), "ml-r1-f8-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectCwd = join(root, "project");
	const sessionDir = join(projectCwd, ".pi", "agent-sessions", "run_no_ladder");
	mkdirSync(sessionDir, { recursive: true });
	const manifest = {
		version: 3,
		task_id: "run_no_ladder",
		token: "tok",
		task: "plain run",
		workspace_id: "ws",
		coms_project: "proj",
		phase: "applied",
		project_cwd: projectCwd,
		session_dir: sessionDir,
		topology: "graph",
		status: "applied",
		created_at: "2026-12-29T10:00:00.000Z",
		updated_at: "2026-12-29T10:10:00.000Z",
		pane_manifest: [{ node_id: "build", persona_name: "builder", instance_id: "a1-build", attempt_id: "a1-build.1", kind: "agent", expected_model: "plain-model", status: "closed" }],
	};
	atomicJson(join(sessionDir, "manifest.json"), manifest);
	const projection = projectFactoryMetrics({
		factory: { factory_id: "f_plain", name: "Plain" },
		queue: [{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" }],
		attempts: [makeMetricsAttempt("att_1", "in_1", "run_no_ladder", projectCwd)],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(projection.model_ladder.status, "not_applicable");
	const report = formatFactoryMetricsReport(projection);
	assert.match(report, /Model ladder metrics: no model ladders used/);
	assert.doesNotMatch(report, /Model ladder metrics: evidence unavailable/);
});

test("r1 F5 & F9: graph keeps duration beside ladder line and selected-node panel shows full long model name", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "fwv-r1-f5-f9-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	const longModel = "anthropic/claude-opus-4-20260514-extended";
	const livePayload = {
		factory_id: "fac_1",
		current_version: "v1",
		checked_at: "2026-12-29T10:12:00.000Z",
		state: "running",
		run: { run_id: "run_1", attempt_id: "att_1", bound_version: "v1" },
		graph: {
			evidence: "available",
			bound_version: "v1",
			topology: "graph",
			nodes: [{
				id: "build",
				kind: "agent",
				model: longModel,
				ladder: { model: longModel, rung: 2, total_rungs: 2, try_in_rung: 1, rung_tries: 2 },
				attempt_id: "a1-build.2",
				status: "running",
				status_text: "Running",
				current_attempt: {
					attempt_id: "a1-build.2",
					attempt_number: 2,
					max_attempts: 3,
					instance_id: "a1-build",
					status: "running",
					status_text: "Running",
					resource_state: "ready",
					process_state: "alive",
					started_at: "2026-12-29T10:11:00.000Z",
					updated_at: "2026-12-29T10:12:00.000Z",
				},
			}],
			edges: [],
			joins: [],
			feedback_edges: [],
		},
		outcome: "running",
		settlement: "unsettled",
		capacity_release: "held",
		reason: "running",
	};
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then(r => r.text()),
				fetch(`${viewer.url}/app.js`).then(r => r.text()),
			]);
			const app = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=graph", async (url) => {
				if (url === "/api/factories") return jsonResp(200, [{ factory_id: "fac_1", name: "Ladder", current_version: "v1", management: "managed" }]);
				if (url === "/api/factories/fac_1/live") return jsonResp(200, livePayload);
				if (url === "/api/factories/fac_1/output?node=build") return jsonResp(200, { factory_id: "fac_1", node_id: "build", evidence: "unavailable", attempts: [], total_attempts: 1, omitted_attempts: 0 });
				return jsonResp(200, {});
			});
			await flushMicrotasks();
			const nodeGroup = app.content.querySelectorAll("g").find(el => el.getAttribute("data-node-id") === "build")!;
			const metaEl = nodeGroup.querySelectorAll("text").find(el => el.classList.contains("node-meta-line"))!;
			const tspans = metaEl.querySelectorAll("tspan");
			assert.equal(tspans.length, 2, "ladder meta should have separate ladder and duration tspans");
			assert.equal(tspans[0]!.classList.contains("node-ladder-line"), true);
			assert.equal(tspans[1]!.classList.contains("node-ladder-line"), false, "duration tspan must stay visible on narrow screens");
			assert.match(textOf(tspans[1]!), /1m/);
			for (const fn of nodeGroup.listeners.get("click") ?? []) fn({});
			await flushMicrotasks();
			assert.ok(textOf(app.content).includes(`${longModel} 1/2 · rung 2/2`), "selected-node panel must show full model name");
			const ladderSpanText = textOf(tspans[0]!);
			assert.ok(ladderSpanText.startsWith("anthropic/cl… "), `expected shortened model in graph box with duration, got: ${ladderSpanText}`);
			app.dispose();
		},
	);
});

// ---------------------------------------------------------------------------
// 5. Fix round 2 deciding tests (blocking 1 a/b/c, NB 2/3/4)
// ---------------------------------------------------------------------------

test("r2 B1a: fallback retrying a later attempt in its own session (esc.phase=completed) resolves live attempt", (t) => {
	const fbLadder = [{ model: "f", tries: 3 }];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 0,
		on_exhausted: "needs_attention",
		structured_review: true,
		builder_ladder_tries: 1,
		fallback: { persona: "expert", instance_id: "a1-build-fallback", model: "f", model_ladder: fbLadder },
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
		model_ladder: [{ model: "cheap", tries: 1 }],
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "strong",
		status: "ready",
		inbound_edges: ["a1-build"],
	};
	const run = makeTempRun(t, {
		taskId: "run_r2_b1a",
		reviewPlan: {
			version: 1,
			max_total_attempts: 8,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [loop],
		} as unknown as BootstrapManifest["review_plan"],
		agents: [builder, reviewer],
	});
	const { sessionDir, manifest } = run;
	const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
	writeRootConfig(sessionDir, manifest, builder);
	writeSimpleCompletion(sessionDir, manifest, builder, "a1-build.1", "a1-build.1", "failure", "cheap fail");
	writeLadderFinalFile(sessionDir, manifest, "a1-build", "build", {
		final_outcome: "exhausted",
		last_attempt: 1,
		last_instance_id: "a1-build",
		last_attempt_id: "a1-build.1",
		last_key: "a1-build.1",
		last_model: "cheap",
		last_rung_index: 0,
		last_try_in_rung: 1,
		reason: "Model ladder exhausted",
	});
	atomicJson(escalationPath(sessionDir, "a2-review"), {
		version: 2,
		run_id: manifest.task_id,
		target: "a1-build",
		reviewer: "a2-review",
		trigger_attempt: 1,
		trigger_kind: "rejection",
		trigger_builder_attempt_id: "a1-build.1",
		fallback_instance_id: "a1-build-fallback",
		fallback_persona: "expert",
		fallback_model: "f",
		fallback_model_ladder: fbLadder,
		fallback_attempt: 2,
		fallback_tries: 3,
		phase: "completed",
		handoff_id: "hfb",
		input_digest: "dfb",
		committed_at: "2026-12-29T10:06:00.000Z",
		updated_at: "2026-12-29T10:07:00.000Z",
	});
	writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.2", "a1-build-fallback.2", "success", "try 1 rejected");
	atomicJson(handoffClaimPath(sessionDir, "a1-build-fallback.3", "a2-review"), {
		version: 1,
		handoff_id: "hrev3",
		run_id: manifest.task_id,
		source_instance_id: "a2-review",
		destination: { instance_id: "a1-build-fallback", node_id: "build", attempt_id: "a1-build-fallback.3" },
		source: { instance_id: "a2-review", attempt_id: "a2-review.2" },
		claimed_at: "2026-12-29T10:08:00.000Z",
		input_digest: "drev3",
	});
	writeReadyAlive(sessionDir, manifest, "a1-build-fallback");
	writeWorkingProgress(sessionDir, manifest, "a1-build-fallback", "a1-build-fallback.3");

	const obs = resolveNodeObservation(manifest, builder, byInst, []);
	assert.equal(obs.status, "running", `expected running on .3, got ${obs.status}: ${obs.reason}`);
	assert.equal(obs.attempt_id, "a1-build-fallback.3");
	assert.equal(obs.ladder?.model, "f");
	assert.equal(obs.ladder_attempt?.outcome, undefined);
	assert.equal(obs.corrupt_or_unverified, undefined);
	const hist = resolveNodeAttempts(manifest, builder, byInst, [], obs);
	assert.deepEqual(hist.attempts.map(a => a.attempt_id), ["a1-build-fallback.3", "a1-build-fallback.2", "a1-build.1"]);
});

test("r2 B1b & B1c: fallback successor working when esc.phase is completed (.3 and .4) or failed resolves live successor", (t) => {
	const fbLadder = [{ model: "f", tries: 1 }, { model: "g", tries: 2 }];
	const loop: ReviewLoop = {
		target: "a1-build",
		reviewer: "a2-review",
		members: ["a1-build", "a2-review"],
		field: "verdict",
		approve: "approve",
		reject: "reject",
		max_revisions: 0,
		on_exhausted: "needs_attention",
		structured_review: true,
		builder_ladder_tries: 1,
		fallback: { persona: "expert", instance_id: "a1-build-fallback", model: "f", model_ladder: fbLadder },
	};
	const builder: AgentLaunch = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "a1-build",
		attempt_id: "a1-build.1",
		kind: "agent",
		expected_model: "cheap",
		status: "closed",
		model_ladder: [{ model: "cheap", tries: 1 }],
	};
	const reviewer: AgentLaunch = {
		node_id: "review",
		persona_name: "reviewer",
		instance_id: "a2-review",
		attempt_id: "a2-review.1",
		kind: "agent",
		expected_model: "strong",
		status: "ready",
		inbound_edges: ["a1-build"],
	};
	for (const escPhase of ["completed", "failed"] as const) {
		const run = makeTempRun(t, {
			taskId: `run_r2_b1_${escPhase}`,
			reviewPlan: {
				version: 1,
				max_total_attempts: 8,
				max_total_attempts_source: "built-in",
				node_count: 2,
				loops: [loop],
			} as unknown as BootstrapManifest["review_plan"],
			agents: [builder, reviewer],
		});
		const { sessionDir, manifest } = run;
		const byInst = new Map(manifest.pane_manifest.map(e => [e.instance_id, e.node_id]));
		writeRootConfig(sessionDir, manifest, builder);
		writeSimpleCompletion(sessionDir, manifest, builder, "a1-build.1", "a1-build.1", "failure", "cheap fail");
		writeLadderFinalFile(sessionDir, manifest, "a1-build", "build", {
			final_outcome: "exhausted",
			last_attempt: 1,
			last_instance_id: "a1-build",
			last_attempt_id: "a1-build.1",
			last_key: "a1-build.1",
			last_model: "cheap",
			last_rung_index: 0,
			last_try_in_rung: 1,
			reason: "Model ladder exhausted",
		});
		atomicJson(escalationPath(sessionDir, "a2-review"), {
			version: 2,
			run_id: manifest.task_id,
			target: "a1-build",
			reviewer: "a2-review",
			trigger_attempt: 1,
			trigger_kind: "rejection",
			trigger_builder_attempt_id: "a1-build.1",
			fallback_instance_id: "a1-build-fallback",
			fallback_persona: "expert",
			fallback_model: "f",
			fallback_model_ladder: fbLadder,
			fallback_attempt: 2,
			fallback_tries: 3,
			phase: escPhase,
			handoff_id: "hfb",
			input_digest: "dfb",
			committed_at: "2026-12-29T10:06:00.000Z",
			updated_at: "2026-12-29T10:07:00.000Z",
		});
		if (escPhase === "completed") {
			writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-fallback", persona_name: "expert" }, "a1-build-fallback.2", "a1-build-fallback.2", "success", "f rejected");
			atomicJson(join(sessionDir, "a2-review.2.review-pairing.json"), {
				version: 1,
				run_id: manifest.task_id,
				reviewer: "a2-review",
				review_attempt: 2,
				builder: { instance: "a1-build-fallback", attempt: 2 },
				recorded_at: "2026-12-29T10:07:30.000Z",
			});
			writeSimpleCompletion(sessionDir, manifest, reviewer, "a2-review.2", "a2-review.2", "success", "rejected f", {
				outputs: {
					verdict: "reject",
					findings: [{ severity: "blocker", summary: "Fix f", requirement: "req-1", evidence: "file.ts:1", resolution: "fix" }],
				},
			});
		} else {
			writeErrorFile(sessionDir, "a1-build-fallback.2", "startup failed", "connection");
		}
		commitNodeSuccession({
			dir: sessionDir,
			run_id: manifest.task_id,
			node_id: "build",
			root_instance_id: "a1-build-fallback",
			sequence: 1,
			predecessor_instance_id: "a1-build-fallback",
			predecessor_attempt_id: "a1-build-fallback.2",
			predecessor_persona: "expert",
			successor_instance_id: "a1-build-fallback-s3",
			successor_attempt_id: "a1-build-fallback-s3.3",
			successor_persona: "expert",
			successor_model: "g",
			trigger_reason: escPhase === "completed" ? "next_rung" : "unreachable",
		});
		updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "fencing_original" }));
		updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "launching" }));
		updateNodeSuccession(sessionDir, manifest.task_id, "a1-build-fallback", 1, () => ({ phase: "admitted" }));
		writeReadyAlive(sessionDir, manifest, "a1-build-fallback-s3");
		writeWorkingProgress(sessionDir, manifest, "a1-build-fallback-s3", "a1-build-fallback-s3.3");

		const obs3 = resolveNodeObservation(manifest, builder, byInst, []);
		assert.equal(obs3.status, "running", `${escPhase} .3 expected running, got ${obs3.status}: ${obs3.reason}`);
		assert.equal(obs3.attempt_id, "a1-build-fallback-s3.3");
		assert.equal(obs3.ladder?.model, "g");
		assert.equal(obs3.ladder?.rung, 2);
		assert.equal(obs3.ladder_attempt?.outcome, undefined);
		const hist3 = resolveNodeAttempts(manifest, builder, byInst, [], obs3);
		assert.deepEqual(hist3.attempts.map(a => a.attempt_id), ["a1-build-fallback-s3.3", "a1-build-fallback.2", "a1-build.1"]);

		// Now successor starts .4 after .3 is rejected; .3 must stay in history.
		if (escPhase === "completed") {
			writeSimpleCompletion(sessionDir, manifest, { ...builder, instance_id: "a1-build-fallback-s3", persona_name: "expert" }, "a1-build-fallback-s3.3", "a1-build-fallback-s3.3", "success", "g try 1 rejected");
			atomicJson(handoffClaimPath(sessionDir, "a1-build-fallback-s3.4", "a2-review"), {
				version: 1,
				handoff_id: "hrev4",
				run_id: manifest.task_id,
				source_instance_id: "a2-review",
				destination: { instance_id: "a1-build-fallback-s3", node_id: "build", attempt_id: "a1-build-fallback-s3.4" },
				source: { instance_id: "a2-review", attempt_id: "a2-review.3" },
				claimed_at: "2026-12-29T10:09:00.000Z",
				input_digest: "drev4",
			});
			writeWorkingProgress(sessionDir, manifest, "a1-build-fallback-s3", "a1-build-fallback-s3.4");
			const obs4 = resolveNodeObservation(manifest, builder, byInst, []);
			assert.equal(obs4.status, "running");
			assert.equal(obs4.attempt_id, "a1-build-fallback-s3.4");
			assert.equal(obs4.ladder?.model, "g");
			assert.equal(obs4.ladder_attempt?.outcome, undefined);
			const hist4 = resolveNodeAttempts(manifest, builder, byInst, [], obs4);
			assert.deepEqual(hist4.attempts.map(a => a.attempt_id), ["a1-build-fallback-s3.4", "a1-build-fallback-s3.3", "a1-build-fallback.2", "a1-build.1"]);
		}
	}
});

test("r2 NB3 & NB4: crashed attempt says no recorded outcome (not in progress), and unreadable runs appear with not_applicable", async (t) => {
	// NB4: one readable non-ladder run + one corrupt-manifest run.
	const root = mkdtempSync(join(tmpdir(), "ml-r2-nb4-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectCwd = join(root, "project");
	const s1 = join(projectCwd, ".pi", "agent-sessions", "run_plain");
	const s2 = join(projectCwd, ".pi", "agent-sessions", "run_corrupt");
	mkdirSync(s1, { recursive: true });
	mkdirSync(s2, { recursive: true });
	atomicJson(join(s1, "manifest.json"), {
		version: 3,
		task_id: "run_plain",
		token: "tok",
		task: "plain run",
		workspace_id: "ws",
		coms_project: "proj",
		phase: "applied",
		project_cwd: projectCwd,
		session_dir: s1,
		topology: "graph",
		status: "applied",
		created_at: "2026-12-29T10:00:00.000Z",
		updated_at: "2026-12-29T10:10:00.000Z",
		pane_manifest: [{ node_id: "build", persona_name: "builder", instance_id: "a1-build", attempt_id: "a1-build.1", kind: "agent", expected_model: "plain-model", status: "closed" }],
	});
	writeFileSync(join(s2, "manifest.json"), "{corrupt", "utf8");
	const proj = projectFactoryMetrics({
		factory: { factory_id: "f_mix", name: "Mix" },
		queue: [
			{ input_id: "in_1", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" },
			{ input_id: "in_2", accepted_at: "2026-12-29T09:59:00.000Z", disposition: "settled" },
		],
		attempts: [
			makeMetricsAttempt("att_1", "in_1", "run_plain", projectCwd),
			makeMetricsAttempt("att_2", "in_2", "run_corrupt", projectCwd),
		],
		capacity: {},
		head_status: { eligible: false, blocking_kind: "empty" },
	});
	assert.equal(proj.model_ladder.status, "not_applicable");
	assert.equal(proj.model_ladder.runs_without_evidence_by_reason.corrupt_manifest, 1);
	assert.match(formatFactoryMetricsReport(proj), /Model ladder metrics: no model ladders used in readable runs \(runs_without_evidence=1 \[corrupt_manifest: 1\]\)/);

	// NB3: crashed needs_attention attempt with no outcome says "no recorded outcome", not "in progress".
	const statePath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "factory-coordination.sqlite");
	const db = new DatabaseSync(statePath);
	db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT, definition TEXT, digest TEXT);");
	db.close();
	await verifyReadOnlyViewer(
		{ stateDirs: root, viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0 } },
		async (viewer) => {
			const [safeCode, appCode] = await Promise.all([
				fetch(`${viewer.url}/safe.js`).then(r => r.text()),
				fetch(`${viewer.url}/app.js`).then(r => r.text()),
			]);
			const app = bootShellApp(viewer.url, safeCode, appCode, "?factory=fac_1&view=graph", async (url) => {
				if (url === "/api/factories") return jsonResp(200, [{ factory_id: "fac_1", name: "Mix", current_version: "v1", management: "managed" }]);
				if (url === "/api/factories/fac_1/live") return jsonResp(200, {
					factory_id: "fac_1",
					current_version: "v1",
					checked_at: "2026-12-29T10:12:00.000Z",
					state: "ended",
					run: { run_id: "run_1", attempt_id: "att_1", bound_version: "v1" },
					graph: {
						evidence: "available",
						bound_version: "v1",
						topology: "graph",
						nodes: [{
							id: "build",
							kind: "agent",
							model: "cheap",
							ladder: { model: "cheap", rung: 1, total_rungs: 2, try_in_rung: 1, rung_tries: 1 },
							attempt_id: "a1-build.1",
							status: "needs_attention",
							status_text: "Uncertain",
							current_attempt: { attempt_id: "a1-build.1", attempt_number: 1, max_attempts: 2, instance_id: "a1-build", status: "needs_attention", status_text: "Uncertain", resource_state: "closed", process_state: "exited" },
						}],
						edges: [],
						joins: [],
						feedback_edges: [],
					},
					outcome: "needs_attention",
					settlement: "settled",
					capacity_release: "released",
					reason: "ended",
				});
				if (url === "/api/factories/fac_1/output?node=build") return jsonResp(200, {
					factory_id: "fac_1",
					node_id: "build",
					evidence: "unavailable",
					attempts: [{
						attempt_id: "a1-build.1",
						attempt_number: 1,
						max_attempts: 2,
						status: "needs_attention",
						status_text: "Uncertain",
						evidence: "unavailable",
						absence: "evidence unavailable",
						explanation: "The worker exited without a verified result.",
						ladder: { model: "cheap", rung: 1, total_rungs: 2, try_in_rung: 1, rung_tries: 1 },
					}],
					total_attempts: 1,
					omitted_attempts: 0,
				});
				return jsonResp(200, {});
			});
			await flushMicrotasks();
			const nodeGroup = app.content.querySelectorAll("g").find(el => el.getAttribute("data-node-id") === "build")!;
			for (const fn of nodeGroup.listeners.get("click") ?? []) fn({});
			await flushMicrotasks();
			const outText = textOf(app.content);
			assert.match(outText, /no recorded outcome/);
			assert.doesNotMatch(outText, /\(in progress\)/);
			app.dispose();
		},
	);
});
