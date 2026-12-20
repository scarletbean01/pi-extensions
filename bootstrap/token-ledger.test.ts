import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAttemptUsageAccumulator, extractMessageUsage, parseCompletionUsage, readCompletionUsage } from "./usage.ts";
import {
	atomicJson, COMMAND_VERSION, completionRecord, CONSTRAINTS_VERSION, CURRENT_VERSION, expectationFor,
	GRAPH_REVIEW_VERSION, KNOWLEDGE_VERSION, LANE_VERSION, parseCompletion, readJson, resultPath, REVIEW_VERSION, TOKEN_LEDGER_VERSION,
	type BootstrapManifest, type WorkerCompletion, type WorkerConfig,
} from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { readOnlyReport } from "./observation.ts";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";

function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
	return {
		version: CURRENT_VERSION,
		task_id: "run-usage",
		token: "tok",
		session_dir: "/tmp/nonexistent-session",
		project_cwd: "/tmp/nonexistent-cwd",
		coms_dir: "/tmp/nonexistent-coms",
		coms_project: "boot-run-usage",
		instance_id: "a1-build",
		node_id: "build",
		persona_name: "builder",
		attempt_id: "a1-build.1",
		persona: "Build carefully",
		tools: ["read"],
		sub_task: "Build",
		topology: "chain",
		startup_message: "bootstrap-start:tok:a1-build",
		ready_timeout_ms: 1000,
		...overrides,
	};
}

function makeManifest(overrides: Partial<BootstrapManifest> = {}): BootstrapManifest {
	return {
		version: CURRENT_VERSION,
		task_id: "run-usage",
		task: "Test",
		topology: "chain",
		project_cwd: "/tmp/nonexistent-cwd",
		session_dir: "/tmp/nonexistent-session",
		workspace_id: "ws-1",
		coms_project: "boot-run-usage",
		status: "applied",
		phase: "released",
		created_at: "2026-12-13T00:00:00.000Z",
		updated_at: "2026-12-13T00:00:00.000Z",
		token: "tok",
		pane_manifest: [
			{
				node_id: "build",
				persona_name: "builder",
				attempt_id: "a1-build.1",
				instance_id: "a1-build",
				expected_coms_name: "a1-build",
				expected_model: "provider/model",
				label: "run-usage:a1-build",
				status: "released",
			},
		],
		...overrides,
	};
}

test("shared usage parser extracts assistant and toolResult token events without currency cost", () => {
	assert.equal(extractMessageUsage(null), undefined);
	assert.equal(extractMessageUsage({ type: "message_start", message: { role: "assistant", usage: { input: 10, output: 5 } } }), undefined);
	assert.equal(extractMessageUsage({ type: "message_end", message: { role: "user", usage: { input: 10, output: 5 } } }), undefined);
	assert.equal(extractMessageUsage({ type: "message_end", message: { role: "assistant", usage: {} } }), undefined);

	assert.deepEqual(
		extractMessageUsage({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "bootstrap-fake",
				model: "model",
				usage: { input: 100, cacheRead: 40, cacheWrite: 15, output: 20, cost: { total: 0.0012 } },
			},
		}),
		{ input: 100, cacheRead: 40, cacheWrite: 15, output: 20, model: "bootstrap-fake/model" },
	);

	assert.deepEqual(
		extractMessageUsage({
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				usage: { input: 10, cacheRead: 5, cacheWrite: 2, output: 5, cost: { total: 0.0003 } },
			},
		}),
		{ input: 10, cacheRead: 5, cacheWrite: 2, output: 5 },
	);

	const acc = createAttemptUsageAccumulator();
	assert.equal(acc.snapshot("fallback/model"), undefined);
	acc.recordEvent({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "fast", usage: { input: 100, cacheRead: 40, cacheWrite: 15, output: 20 } },
	});
	acc.recordEvent({
		type: "message_end",
		message: { role: "toolResult", usage: { input: 10, cacheRead: 5, cacheWrite: 2, output: 5 } },
	});
	assert.deepEqual(acc.snapshot("fallback/model"), {
		input: 110,
		cache_read: 45,
		cache_write: 17,
		output: 25,
		model: "provider/fast",
	});
	assert.equal("cost" in (acc.snapshot("fallback/model") as object), false);

	acc.reset();
	assert.equal(acc.snapshot("fallback/model"), undefined);

	// N9: negative token counts are ignored (not subtracted from totals)
	assert.equal(
		extractMessageUsage({
			type: "message_end",
			message: { role: "assistant", provider: "provider", model: "model", usage: { input: -5, cacheRead: -1, cacheWrite: -2, output: -3 } },
		}),
		undefined,
	);
	assert.deepEqual(
		extractMessageUsage({
			type: "message_end",
			message: { role: "assistant", provider: "provider", model: "model", usage: { input: 20, cacheRead: -4, output: 10 } },
		}),
		{ input: 20, cacheRead: 0, cacheWrite: 0, output: 10, model: "provider/model" },
	);
	acc.recordEvent({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 50, output: 10 } },
	});
	acc.recordEvent({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: -100, output: -20 } },
	});
	assert.deepEqual(acc.snapshot("fallback/model"), {
		input: 50,
		cache_read: 0,
		cache_write: 0,
		output: 10,
		model: "provider/model",
	});
});

test("WorkerCompletion v10 carries optional usage, keeps v9/older valid, and rejects currency or command usage", () => {
	const sampleUsage = { input: 120, cache_read: 30, cache_write: 10, output: 45, model: "provider/model" };
	const cfg = makeConfig({ version: CONSTRAINTS_VERSION });
	const v10 = completionRecord(cfg, { status: "success", summary: "Done", detail: "" }, "not_required", "2026-12-13T00:01:00.000Z", sampleUsage);
	assert.equal(v10.version, TOKEN_LEDGER_VERSION);
	assert.equal(v10.version, 10);
	assert.deepEqual(v10.usage, sampleUsage);

	const manifest = makeManifest({
		version: CONSTRAINTS_VERSION,
		learned_constraints: { version: 1, digest: "a".repeat(64), used_ids: [], entries: [] },
	});
	const expected = expectationFor(manifest, manifest.pane_manifest[0]!);
	assert.deepEqual(parseCompletion(v10, expected), v10);

	// Pre-v10 completions (v9, v8, v7, v5, v2, v1) remain valid without usage
	const v9 = completionRecord(cfg, { status: "success", summary: "Old", detail: "" }, "not_required", "2026-12-13T00:01:00.000Z");
	assert.equal(v9.version, CONSTRAINTS_VERSION);
	assert.equal(v9.usage, undefined);
	assert.deepEqual(parseCompletion(v9, expected), v9);

	// Command nodes cannot record usage
	const cmdCfg = makeConfig({
		version: COMMAND_VERSION,
		kind: "command",
		command: "/bin/true",
		args: [],
		working_directory: "/tmp",
	});
	assert.throws(() => completionRecord(cmdCfg, { status: "success", summary: "ok", detail: "" }, "not_required", "2026-12-13T00:01:00.000Z", sampleUsage), /command/i);

	const cmdManifest = makeManifest({
		version: COMMAND_VERSION,
		pane_manifest: [{
			...manifest.pane_manifest[0]!,
			kind: "command",
			command: "/bin/true",
			args: [],
			working_directory: "/tmp",
		}],
	});
	const cmdExpected = expectationFor(cmdManifest, cmdManifest.pane_manifest[0]!);
	assert.throws(() => parseCompletion({ ...v10, result: { ...v10.result, command_evidence: { version: 1, command: "/bin/true", args: [], working_directory: "/tmp", exit_code: 0, signal: null, started_at: "2026-12-13T00:00:00.000Z", finished_at: "2026-12-13T00:00:01.000Z", duration_ms: 10, stdout_bytes: 0, stderr_bytes: 0 } } }, cmdExpected), /command|version|usage/i);

	// Pre-v10 completion with usage fails closed
	assert.throws(() => parseCompletion({ ...v9, usage: sampleUsage }, expected), /version 10/i);

	// Currency cost or malformed usage fails closed
	assert.throws(() => parseCompletionUsage({ ...sampleUsage, cost: 0.01 }), /cost/);
	assert.throws(() => parseCompletionUsage({ ...sampleUsage, input: -1 }), /non-negative integer/);
	assert.throws(() => parseCompletionUsage({ ...sampleUsage, output: 1.5 }), /non-negative integer/);
	assert.throws(() => parseCompletionUsage({ ...sampleUsage, model: "" }), /non-empty string/);
	assert.throws(() => parseCompletion({ ...v10, usage: { ...sampleUsage, cost: 0.01 } }, expected), /cost/);
	assert.throws(() => parseCompletion({ ...v10, version: 11 }, expected), /Unsupported result record version 11/);

	// N4: defense-in-depth — v10 command evidence is rejected even when expected.kind is undefined
	const cmdEvidence = {
		version: 1 as const,
		command: "/bin/true",
		args: [],
		working_directory: "/tmp",
		exit_code: 0,
		signal: null,
		started_at: "2026-12-13T00:00:00.000Z",
		finished_at: "2026-12-13T00:00:01.000Z",
		duration_ms: 10,
		stdout_bytes: 0,
		stderr_bytes: 0,
	};
	assert.throws(
		() => parseCompletion(
			{ ...v10, result: { ...v10.result, command_evidence: cmdEvidence } },
			{ run_id: v10.identity!.run_id, node_id: v10.identity!.node_id, persona_name: v10.identity!.persona_name, attempt_id: v10.identity!.attempt_id, instance_id: v10.identity!.instance_id },
		),
		/Command node result cannot use token-ledger completion version 10/i,
	);

	// N5: v10 completion for v5/v6/v8 review expectations must still carry a valid review_plan
	for (const revVersion of [REVIEW_VERSION, GRAPH_REVIEW_VERSION, LANE_VERSION] as const) {
		assert.throws(
			() => parseCompletion(v10, { ...expected, version: revVersion }),
			/review plan/i,
		);
	}
});

test("readers distinguish recorded usage, command-node none_by_design, and pre-v10 unavailable (never zero)", async t => {
	const sampleUsage = { input: 250, cache_read: 50, cache_write: 25, output: 80, model: "provider/model" };
	const cmdEvidence = {
		version: 1 as const,
		command: "/bin/true",
		args: [],
		working_directory: "/tmp",
		exit_code: 0,
		signal: null,
		started_at: "2026-12-13T00:00:00.000Z",
		finished_at: "2026-12-13T00:00:01.000Z",
		duration_ms: 5,
		stdout_bytes: 0,
		stderr_bytes: 0,
	};

	const v9Completion: WorkerCompletion = {
		version: CONSTRAINTS_VERSION,
		identity: { run_id: "r1", node_id: "build", persona_name: "builder", attempt_id: "a1-build.1", instance_id: "a1-build" },
		result: { agent_name: "builder", node_id: "build", status: "success", summary: "ok", detail: "" },
		delivery: "not_required",
		completed_at: "2026-12-13T00:01:00.000Z",
	};
	const cmdCompletion: WorkerCompletion = {
		version: COMMAND_VERSION,
		identity: { run_id: "r1", node_id: "check", persona_name: "command", attempt_id: "a2-check.1", instance_id: "a2-check" },
		result: { agent_name: "command", node_id: "check", status: "success", summary: "ok", detail: "", command_evidence: cmdEvidence },
		delivery: "not_required",
		completed_at: "2026-12-13T00:01:00.000Z",
	};
	const v10Completion: WorkerCompletion = {
		...v9Completion,
		version: TOKEN_LEDGER_VERSION,
		usage: sampleUsage,
	};
	const v10WithoutUsage: WorkerCompletion = {
		...v9Completion,
		version: TOKEN_LEDGER_VERSION,
	};
	const v11Completion: WorkerCompletion = {
		...v9Completion,
		version: KNOWLEDGE_VERSION,
		usage: sampleUsage,
	};
	const v11WithoutUsage: WorkerCompletion = {
		...v9Completion,
		version: KNOWLEDGE_VERSION,
	};

	assert.deepEqual(readCompletionUsage(v10Completion, "agent"), { status: "recorded", usage: sampleUsage });
	assert.deepEqual(readCompletionUsage(v11Completion, "agent"), { status: "recorded", usage: sampleUsage });
	assert.deepEqual(readCompletionUsage(cmdCompletion, "command"), { status: "none_by_design", reason: "command_node" });
	assert.deepEqual(readCompletionUsage(cmdCompletion), { status: "none_by_design", reason: "command_node" });
	assert.deepEqual(readCompletionUsage(v9Completion, "agent"), { status: "unavailable", reason: "pre_ledger_version" });
	assert.deepEqual(readCompletionUsage(v10WithoutUsage, "agent"), { status: "unavailable", reason: "usage_not_recorded" });
	assert.deepEqual(readCompletionUsage(v11WithoutUsage, "agent"), { status: "unavailable", reason: "usage_not_recorded" });

	// End-to-end through status, report, and readOnlyReport
	const f = serviceFixture(t, ["builder"]);
	const run = await f.service.generate({
		topology: "graph",
		task: "Mixed v9/command/v10 usage",
		project_cwd: f.cwd,
		request_id: "usage-mix",
		cleanup: "manual",
		agents: [
			{ node_id: "legacy_agent", persona: "builder", sub_task: "Legacy" },
			{ node_id: "cmd_check", kind: "command", command: "/bin/true", args: [] },
			{ node_id: "new_agent", persona: "builder", sub_task: "New" },
		],
	}, { provider: "provider", id: "model" });

	const legacyCfg = readJson<WorkerConfig>(join(run.session_dir, `${run.pane_manifest[0]!.instance_id}.config.json`));
	const cmdCfg = readJson<WorkerConfig>(join(run.session_dir, `${run.pane_manifest[1]!.instance_id}.config.json`));
	const newCfg = readJson<WorkerConfig>(join(run.session_dir, `${run.pane_manifest[2]!.instance_id}.config.json`));

	atomicJson(resultPath(run.session_dir, legacyCfg.instance_id), completionRecord(legacyCfg, { status: "success", summary: "legacy", detail: "" }, "not_required", "2026-12-13T00:01:00.000Z"));
	atomicJson(resultPath(run.session_dir, cmdCfg.instance_id), completionRecord(cmdCfg, {
		status: "success",
		summary: "cmd",
		detail: "",
		command_evidence: { ...cmdEvidence, working_directory: f.cwd },
	}, "not_required", "2026-12-13T00:01:00.000Z"));
	atomicJson(resultPath(run.session_dir, newCfg.instance_id), completionRecord(newCfg, { status: "success", summary: "new", detail: "" }, "not_required", "2026-12-13T00:01:00.000Z", sampleUsage));

	const st = f.service.status(run.task_id, f.cwd);
	const legacyAgentState = st.agents.find(a => a.node_id === "legacy_agent");
	const cmdAgentState = st.agents.find(a => a.node_id === "cmd_check");
	const newAgentState = st.agents.find(a => a.node_id === "new_agent");
	assert.deepEqual(legacyAgentState?.usage, { status: "unavailable", reason: "pre_ledger_version" });
	assert.deepEqual(cmdAgentState?.usage, { status: "none_by_design", reason: "command_node" });
	assert.deepEqual(newAgentState?.usage, { status: "recorded", usage: sampleUsage });

	const rep = await f.service.report(run.task_id, undefined, false, () => "", f.cwd);
	assert.deepEqual(rep.results.find(r => r.node_id === "legacy_agent")?.usage, { status: "unavailable", reason: "pre_ledger_version" });
	assert.deepEqual(rep.results.find(r => r.node_id === "cmd_check")?.usage, { status: "none_by_design", reason: "command_node" });
	assert.deepEqual(rep.results.find(r => r.node_id === "new_agent")?.usage, { status: "recorded", usage: sampleUsage });

	// Explicit v9 learned-constraints completion reads as unavailable (never zero) through status & report
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	atomicJson(join(f.cwd, ".pi", "constraints.json"), {
		version: 1,
		constraints: [{ id: "c-1", text: "Keep output clean", provenance: { note: "test" }, status: "active" }],
	});
	const v9Run = await f.service.generate({
		topology: "team",
		task: "v9 legacy completion check",
		project_cwd: f.cwd,
		request_id: "usage-v9",
		use_learned_constraints: true,
		agents: [{ node_id: "agent_v9", persona: "builder", sub_task: "Work" }],
	}, { provider: "provider", id: "model" });
	const v9Cfg = readJson<WorkerConfig>(join(v9Run.session_dir, `${v9Run.pane_manifest[0]!.instance_id}.config.json`));
	const v9Disk = completionRecord(v9Cfg, { status: "success", summary: "v9 done", detail: "" }, "not_required", "2026-12-13T00:01:00.000Z");
	assert.equal(v9Disk.version, CONSTRAINTS_VERSION);
	atomicJson(resultPath(v9Run.session_dir, v9Cfg.instance_id), v9Disk);
	const v9Status = f.service.status(v9Run.task_id, f.cwd);
	assert.deepEqual(v9Status.agents[0]?.usage, { status: "unavailable", reason: "pre_ledger_version" });
	const v9Report = await f.service.report(v9Run.task_id, undefined, false, () => "", f.cwd);
	assert.deepEqual(v9Report.results[0]?.usage, { status: "unavailable", reason: "pre_ledger_version" });
});

test("worker records per-attempt usage from message_end events, isolates loop revisions, preserves on retry, and command nodes record none", async t => {
	const { runFixture } = await import("./test-support/chain-fixture.ts");
	const f = await runFixture(t, {
		topology: "graph",
		task: "Agent + command + loop usage test",
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				node_id: "review",
				persona: "second",
				sub_task: "Review",
				depends_on: ["build"],
				output_contract: { fields: { verdict: { type: "enum", values: ["approve", "reject"], required: true } } },
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 2 },
			},
			{ node_id: "cmd_gate", kind: "command", command: "/bin/true", args: [], depends_on: ["review"] },
		],
	});

	const build = f.nodes.get("build")! as any;
	const review = f.nodes.get("review")! as any;
	const cmdGate = f.nodes.get("cmd_gate")! as any;

	// Attempt 1 on builder: two assistant turns + one toolResult
	await build.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 100, cacheRead: 20, cacheWrite: 5, output: 10, cost: { total: 0.01 } } },
	});
	await build.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "toolResult", usage: { input: 15, cacheRead: 5, cacheWrite: 0, output: 3, cost: { total: 0.001 } } },
	});
	await build.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 50, cacheRead: 10, cacheWrite: 2, output: 12, cost: { total: 0.005 } } },
	});
	await build.complete({ status: "success", summary: "Build v1", detail: "Done" });

	const buildAttempt1 = readJson<WorkerCompletion>(resultPath(f.run.session_dir, `${build.config.instance_id}.1`));
	assert.equal(buildAttempt1.version, TOKEN_LEDGER_VERSION);
	assert.deepEqual(buildAttempt1.usage, {
		input: 165,
		cache_read: 35,
		cache_write: 7,
		output: 25,
		model: "provider/model",
	});
	assert.equal("cost" in (buildAttempt1.usage as object), false);

	// SF1: unadmitted reviewer events (released, !admitted) must NOT leak into attempt 1
	await review.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "reason", usage: { input: 777, cacheRead: 111, cacheWrite: 22, output: 333 } },
	});

	// Reviewer attempt 1 rejects
	await review.deliverNotification(build);
	await review.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "reason", usage: { input: 40, cacheRead: 0, cacheWrite: 0, output: 8 } },
	});
	await review.complete({ status: "success", summary: "Needs fix", detail: "Fix it", outputs: { verdict: "reject" } });
	const reviewAttempt1 = readJson<WorkerCompletion>(resultPath(f.run.session_dir, `${review.config.instance_id}.1`));
	assert.deepEqual(reviewAttempt1.usage, {
		input: 40,
		cache_read: 0,
		cache_write: 0,
		output: 8,
		model: "provider/reason",
	});

	// SF1: post-completion / parked events between attempts must NOT leak into attempt 2
	await build.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 888, cacheRead: 100, cacheWrite: 50, output: 444 } },
	});

	// Builder attempt 2 must start with a fresh accumulator (no double-counting attempt 1)
	await build.deliverNotification(review);
	await build.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 200, cacheRead: 50, cacheWrite: 10, output: 30 } },
	});
	await build.complete({ status: "success", summary: "Build v2", detail: "Fixed" });

	const buildAttempt2 = readJson<WorkerCompletion>(resultPath(f.run.session_dir, `${build.config.instance_id}.2`));
	assert.equal(buildAttempt2.version, TOKEN_LEDGER_VERSION);
	assert.deepEqual(buildAttempt2.usage, {
		input: 200,
		cache_read: 50,
		cache_write: 10,
		output: 30,
		model: "provider/model",
	});

	// Reviewer attempt 2 approves
	await review.deliverNotification(build);
	await review.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "reason", usage: { input: 60, cacheRead: 10, cacheWrite: 0, output: 15 } },
	});
	await review.complete({ status: "success", summary: "Approved", detail: "LGTM", outputs: { verdict: "approve" } });

	// Command gate executes without usage
	await cmdGate.deliverNotification(review);
	const deadline = Date.now() + 5000;
	const cmdResultFile = resultPath(f.run.session_dir, `${cmdGate.config.instance_id}.1`);
	while (!existsSync(cmdResultFile) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
	const cmdDisk = readJson<WorkerCompletion>(cmdResultFile);
	assert.equal(cmdDisk.usage, undefined);
	assert.notEqual(cmdDisk.version, TOKEN_LEDGER_VERSION);

	const st = f.status();
	assert.deepEqual(st.agents.find(a => a.node_id === "build")?.usage, {
		status: "recorded",
		usage: { input: 200, cache_read: 50, cache_write: 10, output: 30, model: "provider/model" },
	});
	assert.deepEqual(st.agents.find(a => a.node_id === "cmd_gate")?.usage, {
		status: "none_by_design",
		reason: "command_node",
	});

	const rep = await f.report();
	const buildRep = rep.results.find(r => r.node_id === "build");
	assert.deepEqual(buildRep?.review_history?.attempts.map(a => a.usage), [
		{ status: "recorded", usage: { input: 165, cache_read: 35, cache_write: 7, output: 25, model: "provider/model" } },
		{ status: "recorded", usage: { input: 200, cache_read: 50, cache_write: 10, output: 30, model: "provider/model" } },
	]);
});

test("worker excludes message_end events received before release", async t => {
	const { serviceFixture, workerFromConfig } = await import("./test-support/chain-fixture.ts");
	const f = serviceFixture(t, ["builder"]);
	const run = await f.service.generate({
		topology: "chain",
		task: "Pre-release usage exclusion",
		project_cwd: f.cwd,
		request_id: "usage-pre-release",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	}, { provider: "provider", id: "model" });
	const cfgPath = join(run.session_dir, `${run.pane_manifest[0]!.instance_id}.config.json`);
	const w = workerFromConfig(t, cfgPath);
	await w.start();
	// Before release.json exists, released is false — message_end must be ignored
	await w.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 555, cacheRead: 50, cacheWrite: 10, output: 222 } },
	});
	// Now release and admit the worker
	atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token, released_at: "2026-12-13T00:00:00.000Z" });
	await w.beforeStart();
	await w.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 30, cacheRead: 5, cacheWrite: 1, output: 10 } },
	});
	await w.complete({ status: "success", summary: "Done", detail: "" });
	const saved = readJson<WorkerCompletion>(resultPath(run.session_dir, w.config.instance_id));
	assert.equal(saved.version, TOKEN_LEDGER_VERSION);
	assert.deepEqual(saved.usage, { input: 30, cache_read: 5, cache_write: 1, output: 10, model: "provider/model" });
});

test("failed delivery retry preserves original recorded usage even when accumulator diverges", async t => {
	const { runFixture } = await import("./test-support/chain-fixture.ts");
	let failSend = true;
	const f = await runFixture(t, {
		topology: "chain",
		task: "Retry delivery usage preservation",
		agents: [
			{ node_id: "n1", persona: "first", sub_task: "One" },
			{ node_id: "n2", persona: "second", sub_task: "Two" },
		],
	}, new Map([["n1", {
		executeTool: async () => failSend
			? { isError: true, content: [{ type: "text", text: "temporary send failure" }] }
			: { content: [], details: { msg_id: "msg1" } },
	}]]));

	const n1 = f.nodes.get("n1")! as any;
	// Accumulate divergent usage in-memory while the worker is still admitted and !completed
	await n1.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "provider", model: "model", usage: { input: 999, cacheRead: 0, cacheWrite: 0, output: 999 } },
	});
	// Persist an earlier failed-delivery completion directly with the original recorded usage (100/10/5/20)
	const originalUsage = { input: 100, cache_read: 10, cache_write: 5, output: 20, model: "provider/model" };
	atomicJson(
		resultPath(f.run.session_dir, n1.config.instance_id),
		completionRecord(n1.config, { status: "success", summary: "Done", detail: "" }, "failed", "2026-12-13T00:01:00.000Z", originalUsage),
	);
	failSend = false;
	const retry = await n1.complete({ status: "success", summary: "Done", detail: "" });
	assert.equal(retry.details.status, "saved");
	const saved = readJson<WorkerCompletion>(resultPath(f.run.session_dir, n1.config.instance_id));
	assert.deepEqual(saved.usage, originalUsage);
});

test("SQLite v14 bump creates append-only factory_input_outcomes table and migrates v13 stores without data loss", async t => {
	const { DatabaseSync } = await import("node:sqlite");
	const { findOpenRequest } = await import("./factory-requests.ts");
	const { inspectFactoryReleaseState } = await import("./factory-evidence.ts");
	const f = serviceFixture(t, ["builder"]);
	const dbPath = join(f.root, "factories.sqlite");
	const coordPath = join(f.root, "factory-coordination.sqlite");
	const open = () => factoryOperations(dbPath, f.service, { coordinationPath: coordPath });
	const sessionModel = { provider: "provider", id: "model", thinkingLevel: "medium" as const };
	const auth = createManagerAuthority({ pi_session_id: "mgr-v14" });

	const fac = open()({
		action: "publish",
		name: "v14-fac",
		draft: {
			topology: "chain",
			task: "Test v14",
			project_cwd: f.cwd,
			agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
		},
		sessionModel,
	});
	open()({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const sub = open()({ action: "submit", factory_id: fac.factory_id, reference: "ref-1", brief: "Do work", authority: auth });
	const run = await open()({ action: "launch", factory_id: fac.factory_id, authority: auth });

	// Fresh store is v14 with empty factory_input_outcomes table
	const db14 = new DatabaseSync(dbPath, { readOnly: true });
	try {
		assert.equal(db14.prepare("PRAGMA user_version").get()?.user_version, 14);
		assert.equal(db14.prepare("SELECT COUNT(*) AS n FROM factory_input_outcomes").get()?.n, 0);
	} finally {
		db14.close();
	}

	// Downgrade to v13 by dropping factory_input_outcomes and setting user_version = 13
	const downgrade = new DatabaseSync(dbPath);
	try {
		downgrade.exec("DROP TABLE factory_input_outcomes; PRAGMA user_version = 13;");
	} finally {
		downgrade.close();
	}
	const v13Bytes = readFileSync(dbPath);

	// Read-only inspect & list work on v13 without mutating or migrating
	const roInspect = open()({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(roInspect.factory.factory_id, fac.factory_id);
	assert.equal(open()({ action: "receipt", factory_id: fac.factory_id, input_id: sub.input_id }).brief, "Do work");
	assert.deepEqual(readFileSync(dbPath), v13Bytes, "read-only paths must not migrate v13 store");

	// Explicit write path migrates v13 -> v14 with all data intact and empty outcome table
	const sub2 = open()({ action: "submit", factory_id: fac.factory_id, reference: "ref-2", brief: "More work", authority: auth });
	assert.equal(sub2.queue_position, 2);

	const migrated = new DatabaseSync(dbPath, { readOnly: true });
	try {
		assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 14);
		assert.equal(migrated.prepare("SELECT COUNT(*) AS n FROM factory_inputs WHERE factory_id = ?").get(fac.factory_id)?.n, 2);
		assert.equal(migrated.prepare("SELECT COUNT(*) AS n FROM factory_attempts WHERE factory_id = ?").get(fac.factory_id)?.n, 1);
		assert.equal(migrated.prepare("SELECT COUNT(*) AS n FROM factory_input_outcomes").get()?.n, 0);
	} finally {
		migrated.close();
	}

	// N7: Verify outcome table schema invariants (valid insert, CHECK on outcome, CHECK on seq >= 1, UNIQUE (factory_id, input_id, seq))
	const schemaCheck = new DatabaseSync(dbPath);
	try {
		const insert = schemaCheck.prepare(
			"INSERT INTO factory_input_outcomes (outcome_id, factory_id, input_id, outcome, note, recorded_at, recorded_by, seq, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
		);
		schemaCheck.exec("BEGIN;");
		try {
			insert.run("o-ok", fac.factory_id, sub.input_id, "merged", "looks good", "2026-12-13T00:00:00.000Z", "{}", 1, "a".repeat(64));
			assert.throws(
				() => insert.run("o-bad-kind", fac.factory_id, sub.input_id, "invalid-kind", null, "2026-12-13T00:00:00.000Z", "{}", 2, "b".repeat(64)),
				/CHECK constraint failed/i,
			);
			assert.throws(
				() => insert.run("o-bad-seq", fac.factory_id, sub.input_id, "reverted", null, "2026-12-13T00:00:00.000Z", "{}", 0, "c".repeat(64)),
				/CHECK constraint failed/i,
			);
			assert.throws(
				() => insert.run("o-dup-seq", fac.factory_id, sub.input_id, "abandoned", null, "2026-12-13T00:00:00.000Z", "{}", 1, "d".repeat(64)),
				/UNIQUE constraint failed/i,
			);
		} finally {
			schemaCheck.exec("ROLLBACK;");
		}
	} finally {
		schemaCheck.close();
	}

	// Missing factory_input_outcomes while user_version === 14 fails closed (including N6: release evidence path)
	const sessionDir = join(f.cwd, ".pi", "agent-sessions", run.task_id);
	const manifest = readJson<BootstrapManifest>(join(sessionDir, "manifest.json"));
	const releaseMarker = readJson<any>(join(sessionDir, "release.json"));
	const corrupt = new DatabaseSync(dbPath);
	try {
		corrupt.exec("DROP TABLE factory_input_outcomes;");
	} finally {
		corrupt.close();
	}
	assert.throws(() => open()({ action: "inspect", factory_id: fac.factory_id }), /outcome table is missing/i);
	assert.throws(() => findOpenRequest(dbPath, run.attempt_id, "build", "build.1"), /outcome table is missing/i);
	const relMissing = inspectFactoryReleaseState({
		taskId: run.task_id,
		token: manifest.token,
		sessionDir,
		primaryMeta: manifest.factory_managed!,
		releaseMarker,
	});
	assert.equal(relMissing.kind, "uncertain");
	assert.match(relMissing.reason, /outcome table is missing/i);

	// Unknown future version 15 fails closed
	const future = new DatabaseSync(dbPath);
	try {
		future.exec("PRAGMA user_version = 15;");
	} finally {
		future.close();
	}
	assert.throws(() => open()({ action: "inspect", factory_id: fac.factory_id }), /unsupported.*15/i);
	const relFuture = inspectFactoryReleaseState({
		taskId: run.task_id,
		token: manifest.token,
		sessionDir,
		primaryMeta: manifest.factory_managed!,
		releaseMarker,
	});
	assert.equal(relFuture.kind, "uncertain");
	assert.match(relFuture.reason, /unsupported.*15/i);
});
