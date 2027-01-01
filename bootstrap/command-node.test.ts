import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { factoryOperations, createManagerAuthority, revokeManagerAuthority } from "../factory/operations.ts";
import { buildQueueView, deriveRunOutcome as deriveQueueOutcome, formatQueueTable } from "../factory/queue.ts";
import { validateDraftShape } from "../factory/draft.ts";
import { planDecisions, validateGraphLimits } from "./decisions.ts";
import { buildCommandEnv, createCommandDriver } from "./command-runner.ts";
import { acquireCheckoutObservation } from "./checkout-observation.ts";
import { writeCancelRecord } from "./cancellation.ts";
import { buildTaskInputRecord, formatPeerDataSection, parseTaskInput, readValidatedUpstreamIndex, sha256Text, taskInputPath } from "./contracts.ts";
import { BootstrapService, type ExecResult, type GenerateRequest } from "./lifecycle.ts";
import { handoffClaimPath, handoffOfferPath, handoffRejectionsPath, parseHandoffOffer } from "./handoff.ts";
import { sourceExpectation } from "./node-admission.ts";
import { evaluateOwnershipDependencies, failFastPath, ownershipPath, ownershipRecord, parseOwnershipRecord } from "./ownership.ts";
import { formatPlan } from "./reporting.ts";
import {
	atomicJson, COMMAND_VERSION, commandProcessGroupPath, completionRecord, delay, dispositionPath, dispositionRecord, parseManifest, parseWorkerConfig, processGroupAlive, processStartTime,
	readJson, readyPath, resultPath, type BootstrapManifest, type WorkerCompletion, type WorkerConfig,
} from "./session-store.ts";
import * as previousV5 from "./test-support/previous-v5-session-store.ts";
import { makeFakeHcExec } from "./test-support/fake-hc.ts";
import { commandFromConfig, model, notification, serviceFixture } from "./test-support/chain-fixture.ts";

test("pure-command staged plans need no Coms extension and survive dispatcher model changes", async t => {
	const f = serviceFixture(t, [], { independentStateRoots: true });
	rmSync(join(f.cwd, "extensions", "coms.ts"));
	const { plan, plan_id } = f.service.stagePlan({
		topology: "graph", task: "Command-only staged plan", project_cwd: f.cwd,
		coms_extension: join(f.cwd, "missing-coms.ts"),
		agents: [{ kind: "command", node_id: "check", command: "/bin/true" }],
	}, model);
	assert.doesNotMatch(formatPlan(plan), /; Coms /);
	const run = await f.service.generateFromPlanId(plan_id, undefined, { provider: "other", id: "model" });
	assert.equal(run.status, "applied", run.error);
	assert.equal(f.configs[0].kind, "command");
});

test("retry_delivery reaches a command node without dispatcher Coms", { timeout: 8000 }, async t => {
	const f = serviceFixture(t, [], { independentStateRoots: true });
	const run = await f.service.generate({
		topology: "graph", task: "Direct command redelivery", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ kind: "command", node_id: "src", command: "/bin/true" },
			{ kind: "command", node_id: "dst", command: "/bin/true", depends_on: ["src"] },
		],
	});
	assert.equal(run.status, "applied", run.error);
	const [source, destination] = run.pane_manifest;
	const path = (instance: string) => join(run.session_dir, `${instance}.config.json`);
	const dst = createCommandDriver(path(destination.instance_id), { pollMs: 10 });
	const src = createCommandDriver(path(source.instance_id), {
		skipComsServer: true, pollMs: 10,
		sendComs: async () => ({ delivered: false, error: "coms: unreachable: offline" }),
	});
	t.after(async () => { await src.shutdown("reload"); await dst.shutdown("reload"); });
	await dst.start();
	await src.start();
	await src.beforeStart();
	await src.waitUntilSettled();
	const recovered = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "dst" });
	assert.equal(recovered.delivery?.transport, "acknowledged", recovered.refused ?? recovered.delivery?.error);
	await dst.waitUntilSettled();
	assert.ok(existsSync(handoffClaimPath(run.session_dir, destination.instance_id, source.instance_id)));
});

test("Slice 1: command node dry-run planning, zero-persona plan, fingerprint, factory publish/inspect", t => {
	const f = serviceFixture(t, [], { independentStateRoots: true });
	const subDir = join(f.cwd, "scripts");
	mkdirSync(subDir, { recursive: true });

	// Pure command-node plan needs no personas, no models, no thinking, no skills.
	const commandOnlyPlan = f.service.plan({
		topology: "graph",
		task: "Command-only graph",
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "merge",
				command: process.execPath,
				args: ["-e", "console.log(JSON.stringify({ ok: true }))"],
				working_directory: "scripts",
				sub_task: "Run deterministic check",
			},
		],
	});

	assert.equal(commandOnlyPlan.agents.length, 1);
	const cmdNode = commandOnlyPlan.agents[0];
	assert.equal(cmdNode.kind, "command");
	assert.equal(cmdNode.node_id, "merge");
	assert.equal(cmdNode.command, process.execPath);
	assert.deepEqual(cmdNode.args, ["-e", "console.log(JSON.stringify({ ok: true }))"]);
	assert.equal(cmdNode.working_directory, realpathSync(subDir));
	// Agent-only fields must be absent on command nodes in plan preview
	for (const key of ["persona_name", "persona_file", "model", "thinking", "tools", "extensions", "allowed_skills"] as const) {
		assert.equal((cmdNode as Record<string, unknown>)[key], undefined, `expected ${key} omitted`);
	}

	const rendered = formatPlan(commandOnlyPlan);
	assert.match(rendered, /command/i);
	assert.match(rendered, /working_directory/);
	assert.doesNotMatch(rendered, /allowed skills:|thinking /);

	// Defaulted working_directory & args keep fingerprint equivalent to explicit defaults
	const f2 = serviceFixture(t, ["first"], { independentStateRoots: true });
	const previewImplicit = f2.service.plan({
		topology: "graph",
		task: "Fingerprint stability",
		project_cwd: f2.cwd,
		agents: [
			{ node_id: "prep", persona: "first", sub_task: "Prepare" },
			{ kind: "command", node_id: "build", command: "node", depends_on: ["prep"] },
		],
	} as any, model);
	const previewExplicit = f2.service.plan({
		topology: "graph",
		task: "Fingerprint stability",
		project_cwd: f2.cwd,
		agents: [
			{ node_id: "prep", persona: "first", sub_task: "Prepare" },
			{ kind: "command", node_id: "build", command: "node", args: [], working_directory: ".", sub_task: "Run command: node", depends_on: ["prep"] },
		],
	} as any, model);
	assert.equal(previewImplicit.fingerprint, previewExplicit.fingerprint);

	const previewChangedArgs = f2.service.plan({
		topology: "graph",
		task: "Fingerprint stability",
		project_cwd: f2.cwd,
		agents: [
			{ node_id: "prep", persona: "first", sub_task: "Prepare" },
			{ kind: "command", node_id: "build", command: "node", args: ["--version"], depends_on: ["prep"] },
		],
	} as any, model);
	assert.notEqual(previewImplicit.fingerprint, previewChangedArgs.fingerprint);

	const previewChangedCmd = f2.service.plan({
		topology: "graph",
		task: "Fingerprint stability",
		project_cwd: f2.cwd,
		agents: [
			{ node_id: "prep", persona: "first", sub_task: "Prepare" },
			{ kind: "command", node_id: "build", command: "echo", depends_on: ["prep"] },
		],
	} as any, model);
	assert.notEqual(previewImplicit.fingerprint, previewChangedCmd.fingerprint);

	mkdirSync(join(f2.cwd, "sub"), { recursive: true });
	const previewChangedWd = f2.service.plan({
		topology: "graph",
		task: "Fingerprint stability",
		project_cwd: f2.cwd,
		agents: [
			{ node_id: "prep", persona: "first", sub_task: "Prepare" },
			{ kind: "command", node_id: "build", command: "node", working_directory: "sub", depends_on: ["prep"] },
		],
	} as any, model);
	assert.notEqual(previewImplicit.fingerprint, previewChangedWd.fingerprint);

	// Factory publish + inspect summarizes command node without persona/model/thinking/skills
	const factory = factoryOperations(join(f2.root, "factory-state", "factories.sqlite"), f2.service);
	const published = factory({
		action: "publish",
		name: "cmd-factory",
		sessionModel: { ...model, thinkingLevel: "low" },
		draft: {
			topology: "graph",
			task: "Factory command DAG",
			project_cwd: f2.cwd,
			agents: [
				{ node_id: "prep", persona: "first", sub_task: "Prepare" },
				{ kind: "command", node_id: "verify_cmd", command: process.execPath, args: ["-e", "process.exit(0)"], working_directory: "sub", depends_on: ["prep"] },
			],
		},
	});
	const inspected = factory({ action: "inspect", factory_id: published.factory_id });
	assert.equal(inspected.node_policies?.verify_cmd.kind, "command");
	assert.equal((inspected.node_policies?.verify_cmd as any).command, process.execPath);
	assert.deepEqual((inspected.node_policies?.verify_cmd as any).args, ["-e", "process.exit(0)"]);
	assert.equal((inspected.node_policies?.verify_cmd as any).working_directory, realpathSync(join(f2.cwd, "sub")));
	assert.equal((inspected.node_policies?.verify_cmd as any).model, undefined);
	assert.equal((inspected.node_policies?.verify_cmd as any).persona_name, undefined);
});

for (const topology of ["chain", "team"] as const) {
	test(`${topology} planning rejects legacy name assignments mixed with command nodes`, t => {
		const f = serviceFixture(t, ["first"]);
		assert.throws(() => f.service.plan({
			topology, task: "Mixed legacy and command nodes", project_cwd: f.cwd,
			agents: [{ name: "first", sub_task: "Prepare" }, { kind: "command", node_id: "check", command: "/bin/true" }],
		}, model), /cannot mix legacy name.*command nodes.*persona/);
	});
}

test("Slice 1 negative guards: planning and factory draft reject invalid command nodes, agent-only settings, command-only on agent, and decisions", t => {
	const f = serviceFixture(t, ["first", "second"], { independentStateRoots: true });
	const factory = factoryOperations(join(f.root, "factory-state", "factories.sqlite"), f.service);
	const outsideDir = mkdirSync(join(f.root, "outside"), { recursive: true }) ?? join(f.root, "outside");
	const symlinkEscape = join(f.cwd, "escape-link");
	symlinkSync(outsideDir, symlinkEscape);
	const regularFile = join(f.cwd, "not-a-dir.txt");
	writeFileSync(regularFile, "hello");

	// Missing node_id on command node
	assert.throws(() => f.service.plan({
		topology: "graph",
		task: "Missing node_id",
		project_cwd: f.cwd,
		agents: [{ kind: "command", command: "echo" } as any],
	}, model), /node_id/);

	// Missing / blank / NUL command
	for (const badCmd of [undefined, "", "   ", "node\0bad"]) {
		assert.throws(() => f.service.plan({
			topology: "graph",
			task: "Bad command",
			project_cwd: f.cwd,
			agents: [{ kind: "command", node_id: "cmd1", ...(badCmd !== undefined ? { command: badCmd } : {}) } as any],
		}, model), /cmd1/i);
	}

	// Invalid args
	for (const badArgs of ["not-array", [123], ["ok", "bad\0arg"]]) {
		assert.throws(() => f.service.plan({
			topology: "graph",
			task: "Bad args",
			project_cwd: f.cwd,
			agents: [{ kind: "command", node_id: "cmd2", command: "node", args: badArgs } as any],
		}, model), /cmd2/i);
	}

	// Invalid working_directory (missing dir, regular file, NUL, ../ escape, outside abs, symlink escape)
	for (const badWd of ["", "does-not-exist", "not-a-dir.txt", "sub\0dir", "../outside", outsideDir, tmpdir(), "escape-link"]) {
		assert.throws(() => f.service.plan({
			topology: "graph",
			task: "Bad wd",
			project_cwd: f.cwd,
			agents: [{ kind: "command", node_id: "cmd3", command: "node", working_directory: badWd } as any],
		}, model), /cmd3/i);
	}

	// Invalid kind
	assert.throws(() => f.service.plan({
		topology: "graph",
		task: "Bad kind",
		project_cwd: f.cwd,
		agents: [{ kind: "shell", node_id: "cmd4", persona: "first", sub_task: "x" } as any],
	}, model), /cmd4/i);

	// Reject EVERY agent-only setting on a command node, naming both node and setting (via plan AND factory publish)
	const agentOnlyCases: Array<[string, Record<string, unknown>]> = [
		["persona", { persona: "first" }],
		["name", { name: "first" }],
		["model", { model: "openai/gpt-5" }],
		["thinking", { thinking: "low" }],
		["skills", { skills: ["alpha"] }],
		["allowed_skills", { allowed_skills: ["alpha"] }],
		["tools", { tools: ["bash"] }],
		["extensions", { extensions: ["coms.ts"] }],
		["intervention", { intervention: { choices: [{ choice_id: "stop", label: "Stop" }] } }],
	];
	for (const [setting, extra] of agentOnlyCases) {
		const cmdEntry = {
			kind: "command",
			node_id: "bad_cmd_node",
			command: process.execPath,
			...extra,
		};
		const req = { topology: "graph" as const, task: `Reject ${setting}`, project_cwd: f.cwd, agents: [cmdEntry] };
		assert.throws(
			() => f.service.plan(req as any, model),
			(err: Error) => err.message.includes("bad_cmd_node") && err.message.includes(setting),
			`plan() must reject ${setting} on command node naming node and setting`,
		);
		assert.throws(
			() => factory({ action: "publish", name: `bad-${setting}`, sessionModel: { ...model, thinkingLevel: "low" }, draft: req }),
			(err: Error) => err.message.includes("bad_cmd_node") && err.message.includes(setting),
			`factory publish must reject ${setting} on command node naming node and setting`,
		);
	}

	// Command decision nodes ARE allowed in node-form chains, graphs, and factory definitions (ADR 0007), while reject_exit_codes is forbidden on agent nodes
	const cmdChainPlan = f.service.plan({
		topology: "chain",
		task: "Chain decision on command",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				kind: "command",
				node_id: "gate_cmd",
				command: process.execPath,
				decision: { on_reject: "build", reject_exit_codes: [2, 1, 2] },
			},
		],
	}, model);
	assert.deepEqual(cmdChainPlan.agents[1].decision?.reject_exit_codes, [1, 2]);
	assert.equal(cmdChainPlan.agents[1].decision?.field, "verdict");

	const emptyLimits = validateGraphLimits("test", undefined);
	assert.throws(() => planDecisions(
		{
			topology: "graph",
			task: "Agent reject_exit_codes check",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{ node_id: "review_agent", persona: "second", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", reject_exit_codes: [1] } },
			],
		} as any,
		[
			{ node_id: "build", persona: "first", sub_task: "Build", inbound_edges: [] },
			{ node_id: "review_agent", persona: "second", sub_task: "Review", inbound_edges: ["build"] },
		],
		emptyLimits,
		emptyLimits,
	), (err: Error) => err.message.includes("review_agent") && err.message.includes("reject_exit_codes"));

	// Reject command-only settings on an agent node, naming node and setting
	for (const [setting, extra] of [
		["command", { command: "echo" }],
		["args", { args: ["hi"] }],
		["working_directory", { working_directory: "." }],
	] as const) {
		const req = {
			topology: "graph" as const,
			task: `Reject ${setting} on agent`,
			project_cwd: f.cwd,
			agents: [{ node_id: "agent_node", persona: "first", sub_task: "Work", ...extra }],
		};
		assert.throws(
			() => f.service.plan(req as any, model),
			(err: Error) => err.message.includes("agent_node") && err.message.includes(setting),
			`plan() must reject ${setting} on agent node naming node and setting`,
		);
		assert.throws(
			() => factory({ action: "publish", name: `bad-agent-${setting}`, sessionModel: { ...model, thinkingLevel: "low" }, draft: req }),
			(err: Error) => err.message.includes("agent_node") && err.message.includes(setting),
			`factory publish must reject ${setting} on agent node naming node and setting`,
		);
	}

	// Factory draft still rejects unrecognized settings
	assert.throws(() => factory({
		action: "publish",
		name: "unknown-key",
		sessionModel: { ...model, thinkingLevel: "low" },
		draft: {
			topology: "graph",
			task: "Unknown key",
			project_cwd: f.cwd,
			agents: [{ kind: "command", node_id: "cmd_x", command: "echo", depends_onn: [] }],
		},
	}), /unknown setting "depends_onn"/);
});

import { parseCompletion, parseDisposition, type CommandEvidence } from "./session-store.ts";
import { formatAgentStates, formatReportDigest, formatRunOutcome, buildMarkdownReport } from "./reporting.ts";
import { runFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

test("Slice 2: command node consumes task_input/upstream, enforces output_contract & no-shell argv, and failing command blocks dependants", async t => {
	// 1. Happy path: agent producer -> command node -> contract-valid outputs & artifact
	const f = await runFixture(t, {
		topology: "graph",
		task: "Merge upstream artifacts",
		agents: [
			{
				node_id: "producer",
				persona: "first",
				sub_task: "Produce upstream data",
				write_paths: ["src/**"],
			},
			{
				kind: "command",
				node_id: "merge",
				depends_on: ["producer"],
				write_paths: ["out/**"],
				read_paths: ["src/**"],
				output_contract: {
					required_fields: ["merged_count"],
					properties: { merged_count: { type: "integer", required: true } },
					required_artifact_paths: ["out/merged.txt"],
				},
				command: process.execPath,
				args: [
					"-e",
					`
					const fs = require("node:fs");
					const path = require("node:path");
					const taskInput = JSON.parse(fs.readFileSync(process.env.BOOTSTRAP_TASK_INPUT_PATH, "utf8"));
					const upIndex = JSON.parse(fs.readFileSync(process.env.BOOTSTRAP_UPSTREAM_INDEX_PATH, "utf8"));
					const predPaths = JSON.parse(process.env.BOOTSTRAP_PREDECESSOR_PATHS);
					const prodRes = JSON.parse(fs.readFileSync(predPaths.producer, "utf8"));
					fs.mkdirSync(path.join(process.env.BOOTSTRAP_PROJECT_CWD, "out"), { recursive: true });
					const msg = taskInput.assignment.node_id + "|" + upIndex.entries.length + "|" + prodRes.result.outputs.items.join(",") + "|" + process.argv.slice(1).join("|");
					fs.writeFileSync(path.join(process.env.BOOTSTRAP_PROJECT_CWD, "out/merged.txt"), msg);
					console.log(JSON.stringify({ merged_count: prodRes.result.outputs.items.length }));
					`,
					"; touch should-not-run",
					"$(touch pwned)",
				],
			},
			{
				node_id: "consumer",
				persona: "second",
				sub_task: "Consume merge",
				depends_on: ["merge"],
			},
		],
	});

	const producer = f.nodes.get("producer")!;
	const merge = f.nodes.get("merge")!;
	const consumer = f.nodes.get("consumer")!;

	await producer.complete({
		status: "success",
		summary: "Produced items",
		detail: "Produced two items",
		outputs: { items: ["alpha", "beta"] },
	});
	await merge.deliverNotification(producer);
	const afterMerge = f.status();
	assert.equal(
		afterMerge.agents.find(a => a.node_id === "merge")?.execution,
		"succeeded",
		`merge failed: ${JSON.stringify(afterMerge.agents.find(a => a.node_id === "merge"), null, 2)} | errors: ${JSON.stringify(afterMerge.worker_errors)}`,
	);
	// Shell metacharacters must never have been interpreted by a shell
	assert.equal(existsSync(join(f.cwd, "should-not-run")), false);
	assert.equal(existsSync(join(f.cwd, "pwned")), false);
	const mergedFile = readFileSync(join(f.cwd, "out/merged.txt"), "utf8");
	assert.match(mergedFile, /alpha,beta\|; touch should-not-run\|\$\(touch pwned\)/);

	await consumer.deliverNotification(merge);
	await consumer.complete({
		status: "success",
		summary: "Consumed merge",
		detail: "Verified merged output",
	});

	const st = f.status();
	assert.equal(st.outcome.state, "succeeded");
	const mergeAgent = st.agents.find(a => a.node_id === "merge")!;
	assert.equal(mergeAgent.kind, "command");
	assert.equal(mergeAgent.execution, "succeeded");
	assert.equal(mergeAgent.command_evidence?.version, 1);
	assert.equal(mergeAgent.command_evidence?.exit_code, 0);
	assert.equal(mergeAgent.command_evidence?.signal, null);
	assert.equal(mergeAgent.command_evidence?.command, process.execPath);
	const statusText = formatAgentStates(st.agents, st.manifest.topology);
	assert.match(statusText, /merge.*exit=0/);

	const rep = await f.report();
	const mergeEntry = rep.results.find(r => r.node_id === "merge")!;
	assert.equal(mergeEntry.command_evidence?.exit_code, 0);
	assert.match(formatReportDigest(rep.results), /merge.*command=.*exit=0/);
	assert.match(buildMarkdownReport(rep.results), /Exit result:.*0/);

	// 2. Failing command (exit non-zero) blocks downstream agent consumer (even allow_partial)
	const fFail = await runFixture(t, {
		topology: "graph",
		task: "Failing command blocks downstream",
		agents: [
			{
				kind: "command",
				node_id: "failing_cmd",
				command: process.execPath,
				args: ["-e", 'console.error("boom stderr"); process.exit(7);'],
			},
			{
				node_id: "down_req",
				persona: "first",
				sub_task: "Requires success",
				depends_on: ["failing_cmd"],
				dependency_policy: "require_success",
			},
			{
				node_id: "down_partial",
				persona: "second",
				sub_task: "Allows partial",
				depends_on: ["failing_cmd"],
				dependency_policy: "allow_partial",
			},
		],
	});
	const downReq = fFail.nodes.get("down_req")!;
	const downPartial = fFail.nodes.get("down_partial")!;
	await downReq.deliverNotification(fFail.nodes.get("failing_cmd")!);
	await downPartial.deliverNotification(fFail.nodes.get("failing_cmd")!);
	const failStatus = fFail.status();
	assert.equal(failStatus.outcome.state, "failed");
	const cmdFailState = failStatus.agents.find(a => a.node_id === "failing_cmd")!;
	assert.equal(cmdFailState.execution, "failed");
	assert.equal(cmdFailState.command_evidence?.exit_code, 7);
	assert.match(cmdFailState.command_evidence?.stderr_excerpt ?? "", /boom stderr/);
	for (const blockedId of ["down_req", "down_partial"]) {
		const b = failStatus.agents.find(a => a.node_id === blockedId)!;
		assert.equal(b.execution, "blocked", `${blockedId} must be blocked by failing command`);
		assert.equal(b.execution_causes[0]?.node_id, "failing_cmd");
	}

	// 3. Exit 0 but invalid output_contract -> failure with real exit_code 0 recorded in evidence
	const fBadContract = await runFixture(t, {
		topology: "graph",
		task: "Exit 0 violates output contract",
		agents: [
			{
				kind: "command",
				node_id: "bad_contract_cmd",
				command: process.execPath,
				args: ["-e", 'console.log(JSON.stringify({ wrong: true }))'],
				output_contract: {
					required_fields: ["answer"],
					properties: { answer: { type: "string", required: true } },
					required_artifact_paths: ["missing/file.txt"],
				},
			},
			{
				node_id: "after_bad",
				persona: "first",
				sub_task: "After bad contract",
				depends_on: ["bad_contract_cmd"],
			},
		],
	});
	await fBadContract.nodes.get("after_bad")!.deliverNotification(fBadContract.nodes.get("bad_contract_cmd")!);
	const bcStatus = fBadContract.status();
	const bcState = bcStatus.agents.find(a => a.node_id === "bad_contract_cmd")!;
	assert.equal(bcState.execution, "failed");
	assert.equal(bcState.command_evidence?.exit_code, 0);
	assert.equal(bcStatus.agents.find(a => a.node_id === "after_bad")!.execution, "blocked");

	// 4. Spawn error (missing binary) -> failed with spawn_error in command_evidence
	const fSpawnErr = await runFixture(t, {
		topology: "graph",
		task: "Nonexistent executable fails with evidence",
		agents: [
			{
				kind: "command",
				node_id: "missing_bin",
				command: "./definitely-nonexistent-command-binary-12345",
			},
		],
	});
	const seStatus = fSpawnErr.status();
	const seState = seStatus.agents.find(a => a.node_id === "missing_bin")!;
	assert.equal(seState.execution, "failed");
	assert.ok(seState.command_evidence?.spawn_error, "expected spawn_error in command_evidence");
});

test("Slice 2 negative guards: missing/damaged/contradictory command_evidence fails closed", () => {
	const baseIdentity = { run_id: "run-1", node_id: "cmd", persona_name: "cmd", attempt_id: "a1-cmd.1", instance_id: "a1-cmd" };
	const validEvidence: CommandEvidence = {
		version: 1,
		command: process.execPath,
		args: ["-e", "process.exit(0)"],
		working_directory: "/tmp/proj",
		exit_code: 0,
		signal: null,
		started_at: "2026-01-01T00:00:00.000Z",
		finished_at: "2026-01-01T00:00:00.010Z",
		duration_ms: 10,
		stdout_bytes: 0,
		stderr_bytes: 0,
	};
	const cmdExpectation = {
		...baseIdentity,
		kind: "command" as const,
		command: process.execPath,
		args: ["-e", "process.exit(0)"],
		working_directory: "/tmp/proj",
	};

	// Missing command_evidence on command node result
	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok" },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /missing command_evidence/i);

	// Unsupported version
	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: { ...validEvidence, version: 2 } },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /Unsupported command_evidence version/);

	// exit_code != 0 claiming success
	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: { ...validEvidence, exit_code: 1 } },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /contradicts claimed success/i);

	// signal != null claiming success
	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: { ...validEvidence, exit_code: null, signal: "SIGKILL" } },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /contradicts claimed success/i);

	// termination_error claiming success
	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: { ...validEvidence, exit_code: null, termination_error: "termination unconfirmed" } },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /contradicts claimed success/i);

	// Mismatched command / args / working_directory
	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: { ...validEvidence, command: "other" } },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /command mismatch/);

	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: { ...validEvidence, args: ["tampered"] } },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /args mismatch/);

	assert.throws(() => parseCompletion({
		version: 7,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: { ...validEvidence, working_directory: "/tmp/other" } },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, cmdExpectation), /working_directory mismatch/);

	// Unexpected command_evidence on agent node result or disposition
	assert.throws(() => parseCompletion({
		version: 2,
		identity: baseIdentity,
		result: { agent_name: "cmd", node_id: "cmd", status: "success", summary: "ok", detail: "ok", command_evidence: validEvidence },
		delivery: "not_required",
		completed_at: "2026-01-01T00:00:00.020Z",
	}, { ...baseIdentity, kind: "agent" }), /unexpected command_evidence/i);

	assert.throws(() => parseDisposition({
		version: 1,
		identity: baseIdentity,
		state: "cancelled",
		reason: "stopped",
		causes: [],
		recorded_at: "2026-01-01T00:00:00.020Z",
		command_evidence: validEvidence,
	}, { ...baseIdentity, kind: "agent" }), /unexpected command_evidence/i);
});

import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";

function pidAlive(pid: number): boolean {
	try { process.kill(pid, 0); }
	catch (err) { return (err as NodeJS.ErrnoException).code !== "ESRCH"; }
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const rparen = stat.lastIndexOf(")");
			if (rparen !== -1) {
				const state = stat.slice(rparen + 2).split(" ")[0];
				if (state === "Z" || state === "X") return false;
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		}
	}
	return true;
}

test("Slice 3 E2E: fan-out -> command-node join merge -> agent consumer, write_paths serialization, edge_states, & require_success guard", async t => {
	const f = await runFixture(t, {
		topology: "graph",
		task: "Fan-out into command-node join merge then consumer",
		agents: [
			{ node_id: "root", persona: "first", sub_task: "Split work" },
			{ node_id: "branch_a", persona: "second", sub_task: "Work A", depends_on: ["root"], write_paths: ["work/**"] },
			{ node_id: "branch_b", persona: "second", sub_task: "Work B", depends_on: ["root"], write_paths: ["work/**"] },
			{
				kind: "command",
				node_id: "merge",
				depends_on: ["branch_a", "branch_b"],
				join_policy: "all_success",
				dependency_policy: "require_success",
				read_paths: ["work/**"],
				write_paths: ["dist/**"],
				output_contract: {
					required_fields: ["combined"],
					properties: { combined: { type: "string", required: true } },
				},
				command: process.execPath,
				args: [
					"-e",
					`
					const fs = require("node:fs");
					const pred = JSON.parse(process.env.BOOTSTRAP_PREDECESSOR_PATHS);
					const a = JSON.parse(fs.readFileSync(pred.branch_a, "utf8")).result.outputs.part;
					const b = JSON.parse(fs.readFileSync(pred.branch_b, "utf8")).result.outputs.part;
					console.log(JSON.stringify({ combined: a + "+" + b }));
					`,
				],
			},
			{
				node_id: "consumer",
				persona: "first",
				sub_task: "Publish summary",
				depends_on: ["merge"],
				read_paths: ["dist/**"],
			},
		],
	});

	const root = f.nodes.get("root")!;
	const branchA = f.nodes.get("branch_a")!;
	const branchB = f.nodes.get("branch_b")!;
	const merge = f.nodes.get("merge")!;
	const consumer = f.nodes.get("consumer")!;

	// Verify write_paths conflict serialized branch_b behind branch_a
	const initialStatus = f.status();
	assert.deepEqual(initialStatus.agents.find(a => a.node_id === "branch_b")?.ownership_wait_for, [branchA.config.instance_id]);
	assert.deepEqual(initialStatus.agents.find(a => a.node_id === "merge")?.edge_states, { branch_a: "pending", branch_b: "pending" });

	await root.complete({ status: "success", summary: "Split complete", detail: "Ready for branches" });
	await branchA.deliverNotification(root);
	await branchB.deliverNotification(root);

	await branchA.complete({ status: "success", summary: "Branch A done", detail: "A", outputs: { part: "A1" } });
	await merge.deliverNotification(branchA);
	const afterOneJoinEdge = f.status();
	assert.deepEqual(afterOneJoinEdge.agents.find(a => a.node_id === "merge")?.edge_states, { branch_a: "fired", branch_b: "pending" });
	assert.equal(afterOneJoinEdge.agents.find(a => a.node_id === "merge")?.execution, "waiting");

	await branchB.complete({ status: "success", summary: "Branch B done", detail: "B", outputs: { part: "B2" } });
	await merge.deliverNotification(branchB);
	const afterMerge = f.status();
	const mergeState = afterMerge.agents.find(a => a.node_id === "merge")!;
	assert.equal(mergeState.execution, "succeeded");
	assert.equal(mergeState.command_evidence?.exit_code, 0);
	assert.deepEqual(mergeState.edge_states, { branch_a: "fired", branch_b: "fired" });

	await consumer.deliverNotification(merge);
	await consumer.complete({ status: "success", summary: "Consumer done", detail: "Consumed A1+B2" });

	const finalStatus = f.status();
	assert.equal(finalStatus.outcome.state, "succeeded");
	const finalReport = await f.report();
	const mergeReport = finalReport.results.find(r => r.node_id === "merge")!;
	assert.deepEqual(mergeReport.outputs, { combined: "A1+B2" });
	assert.equal(mergeReport.command_evidence?.exit_code, 0);
	assert.match(formatAgentStates(finalStatus.agents, finalStatus.manifest.topology), /merge \(command\).*exit=0/);
	assert.match(formatReportDigest(finalReport.results), /merge \(command\): success.*command=.*exit=0/);

	const explicit = finalReport.results.map(({ node_id, summary, detail }) => ({ node_id, summary, detail, status: "success" as const }));
	const report = await f.service.report(f.run.task_id, explicit, false, buildMarkdownReport, f.cwd);
	assert.deepEqual(report.results.find(r => r.node_id === "merge")?.command_evidence, mergeReport.command_evidence);

	// The command and older (kind-less) agent entries coexist in the v2 index.
	const index = readValidatedUpstreamIndex(f.run.session_dir, f.run.task_id, f.run.pane_manifest)!;
	const legacy = index.entries.find(e => e.node_id === "root");
	assert.ok(legacy);
	assert.equal(legacy.kind, undefined);
	assert.equal(index.entries.find(e => e.node_id === "merge")?.kind, "command");
	const config = { ...consumer.config, instance_id: "downstream", inbound_edges: [consumer.config.instance_id] };
	const peer = formatPeerDataSection({ config, upstreamIndex: index });
	assert.match(peer, /merge \(command merge, attempt /);
	assert.match(peer, /root \(persona first, attempt /);

	// Negative dependency_policy check: partial predecessor blocks require_success command node without spawning it
	const markerFile = join(f.cwd, "should-never-run.txt");
	const fPartial = await runFixture(t, {
		topology: "graph",
		task: "Partial blocks require_success command node",
		agents: [
			{ node_id: "upstream", persona: "first", sub_task: "Do partial work" },
			{
				kind: "command",
				node_id: "gated_cmd",
				depends_on: ["upstream"],
				dependency_policy: "require_success",
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")`],
			},
		],
	});
	await fPartial.nodes.get("upstream")!.complete({ status: "partial", summary: "Only partial", detail: "Incomplete" });
	await fPartial.nodes.get("gated_cmd")!.deliverNotification(fPartial.nodes.get("upstream")!);
	const pStatus = fPartial.status();
	assert.equal(pStatus.agents.find(a => a.node_id === "gated_cmd")?.execution, "blocked");
	assert.equal(existsSync(markerFile), false, "blocked command node must never execute");
});

test("Slice 3 real subprocess + real Unix Coms sockets + whole process-group cancellation + downstream blocking", async t => {
	const f = serviceFixture(t, ["second"]);
	// Remove pi binary from PATH for a command-only test? Here we have 1 consumer agent via workerFromConfig + real command-runner subprocess!
	// Launch a command root node that ignores SIGTERM and spawns a long-running grandchild in its process group, plus a downstream agent.
	const pidFile = join(f.cwd, "pgid-pids.json");
	const childScript = `
		const fs = require("node:fs");
		const { spawn } = require("node:child_process");
		process.on("SIGTERM", () => {}); // trap SIGTERM to force SIGKILL process-group escalation
		const grandchild = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
		fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));
		setInterval(() => {}, 1000);
	`;

	// Override pane run to NOT write fake ready.json for command node, and actually spawn command-runner.ts!
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");

	const spawnedRunners: ReturnType<typeof spawn>[] = [];
	t.after(() => {
		for (const p of spawnedRunners) {
			try { process.kill(-p.pid!, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// Plan and launch via BootstrapService with a hook right when launcher .sh is submitted? Easier: use serviceFixture's generated config,
	// or run command-runner directly! Wait: let's test BOTH real subprocess command->command chain AND real cancellation via service.cancel()!
	const run = await f.service.generate({
		topology: "graph",
		task: "Process-group cancel and real Coms command chain",
		cancel_grace_ms: 80,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "trap_cmd",
				command: process.execPath,
				args: ["-e", childScript],
			},
			{
				node_id: "after_cancel",
				persona: "second",
				sub_task: "Depends on cancelled command",
				depends_on: ["trap_cmd"],
			},
		],
	}, model);

	// Kill the fake-ready state isn't right for real subprocess: instead launch a real command-runner.ts subprocess from the generated config!
	const trapEntry = run.pane_manifest.find(e => e.node_id === "trap_cmd")!;
	const trapConfigPath = join(run.session_dir, `${trapEntry.instance_id}.config.json`);
	// Clean the fake ready/registry written by serviceFixture so real command-runner owns ready + socket
	const afterEntry = run.pane_manifest.find(e => e.node_id === "after_cancel")!;
	const afterWorker = workerFromConfig(t, join(run.session_dir, `${afterEntry.instance_id}.config.json`));
	await afterWorker.start();
	rmSync(join(run.session_dir, `${trapEntry.instance_id}.ready.json`), { force: true });
	const runnerProc = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", trapConfigPath], {
		cwd: f.cwd,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let runnerOut = "";
	runnerProc.stdout?.on("data", c => { runnerOut += c.toString("utf8"); });
	runnerProc.stderr?.on("data", c => { runnerOut += c.toString("utf8"); });
	spawnedRunners.push(runnerProc);

	// Wait until child + grandchild PIDs are written and runner is actively running
	for (let i = 0; i < 100 && !existsSync(pidFile); i++) await delay(50);
	assert.equal(existsSync(pidFile), true, "command node must spawn child and write grandchild pids");
	const { child: childPid, grandchild: grandchildPid } = readJson<{ child: number; grandchild: number }>(pidFile);
	assert.equal(pidAlive(childPid), true);
	assert.equal(pidAlive(grandchildPid), true);

	// Now cancel trap_cmd while it is actively running with a SIGTERM-ignoring process + grandchild
	const cancelRes = await f.service.cancel(run.task_id, { agents: ["trap_cmd"], reason: "Abort slow build", grace_ms: 80, cwd: f.cwd });
	assert.ok(cancelRes.cancelled.includes("trap_cmd") || cancelRes.cancelling.some(c => c.node_id === "trap_cmd"));

	// Wait for command-runner to escalate SIGTERM -> SIGKILL on -pgid and finish cleanly
	await new Promise<void>(resolveExit => {
		if (runnerProc.exitCode !== null || runnerProc.signalCode !== null) return resolveExit();
		runnerProc.once("exit", () => resolveExit());
		setTimeout(resolveExit, 5000);
	});

	// Verify BOTH child and grandchild processes are completely gone (whole process group killed!)
	for (let i = 0; i < 20 && (pidAlive(childPid) || pidAlive(grandchildPid)); i++) await delay(25);
	for (let i = 0; i < 60 && f.service.status(run.task_id, f.cwd).agents.find(a => a.node_id === "after_cancel")?.execution !== "blocked"; i++) {
		await delay(50);
	}
	const stDiag = f.service.status(run.task_id, f.cwd);
	assert.equal(pidAlive(childPid), false, `child ${childPid} still alive (runner exit=${runnerProc.exitCode} sig=${runnerProc.signalCode} out=${runnerOut} status=${JSON.stringify(stDiag.agents[0])})`);
	let gcStat = "";
	try { gcStat = readFileSync(`/proc/${grandchildPid}/stat`, "utf8"); } catch { /* gone */ }
	assert.equal(pidAlive(grandchildPid), false, `grandchild ${grandchildPid} still alive (gcStat=${JSON.stringify(gcStat)}, runner exit=${runnerProc.exitCode} sig=${runnerProc.signalCode} out=${runnerOut} status=${JSON.stringify(stDiag.agents[0])})`);

	const stAfterCancel = f.service.status(run.task_id, f.cwd);
	const trapState = stAfterCancel.agents.find(a => a.node_id === "trap_cmd")!;
	assert.equal(trapState.execution, "cancelled", JSON.stringify({ trapState, workerErrors: stAfterCancel.worker_errors, runnerExit: runnerProc.exitCode, runnerOut }));
	assert.equal(trapState.command_evidence?.process_group_killed, true);
	assert.equal(trapState.command_evidence?.process_group_id, childPid);
	assert.match(formatAgentStates(stAfterCancel.agents, stAfterCancel.manifest.topology), /trap_cmd \(command\).*pgid=.*killed/);
	const afterCancelState = stAfterCancel.agents.find(a => a.node_id === "after_cancel")!;
	assert.equal(afterCancelState.execution, "blocked");
	assert.equal(afterCancelState.execution_causes[0]?.node_id, "trap_cmd");
});

test("Slice 3 real Unix Coms subprocess chain (no model/pi needed) & SIGKILL interruption fails closed", async t => {
	// 1. Two command nodes connected via real Unix Coms sockets (NO pi binary, NO persona files)
	const f = serviceFixture(t, []);
	const run = await f.service.generate({
		topology: "graph",
		task: "Command to command via real Unix Coms",
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "step_one",
				output_contract: { required_fields: ["value"], properties: { value: { type: "integer", required: true } } },
				command: process.execPath,
				args: ["-e", "console.log(JSON.stringify({ value: 21 }))"],
			},
			{
				kind: "command",
				node_id: "step_two",
				depends_on: ["step_one"],
				output_contract: { required_fields: ["doubled"], properties: { doubled: { type: "integer", required: true } } },
				command: process.execPath,
				args: [
					"-e",
					`
					const fs = require("node:fs");
					const pred = JSON.parse(process.env.BOOTSTRAP_PREDECESSOR_PATHS);
					const val = JSON.parse(fs.readFileSync(pred.step_one, "utf8")).result.outputs.value;
					console.log(JSON.stringify({ doubled: val * 2 }));
					`,
				],
			},
		],
	});

	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const procs: ReturnType<typeof spawn>[] = [];
	t.after(() => {
		for (const p of procs) try { p.kill("SIGKILL"); } catch { /* ignore */ }
	});

	// Verify generated .sh launcher references command-runner.ts and NOT pi
	for (const entry of run.pane_manifest) {
		const launcher = readFileSync(join(run.session_dir, `${entry.instance_id}.sh`), "utf8");
		assert.match(launcher, /command-runner\.ts/);
		assert.doesNotMatch(launcher, /\/bin\/pi\b|\bpi\b -e/);
		rmSync(join(run.session_dir, `${entry.instance_id}.ready.json`), { force: true });
	}
	// Start step_two first so its real Coms server binds before step_one finishes and wakes it
	const secondEntry = run.pane_manifest.find(e => e.node_id === "step_two")!;
	const firstEntry = run.pane_manifest.find(e => e.node_id === "step_one")!;
	const p2 = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(run.session_dir, `${secondEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	procs.push(p2);
	for (let i = 0; i < 60 && !existsSync(join(run.session_dir, `${secondEntry.instance_id}.ready.json`)); i++) await delay(50);

	const p1 = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(run.session_dir, `${firstEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	procs.push(p1);

	await Promise.all([p1, p2].map(p => new Promise<void>(resolveExit => {
		if (p.exitCode !== null || p.signalCode !== null) return resolveExit();
		p.once("exit", () => resolveExit());
		setTimeout(resolveExit, 8000);
	})));

	const st = f.service.status(run.task_id, f.cwd);
	assert.equal(st.outcome.state, "succeeded");
	const rep = await f.service.report(run.task_id, undefined, true, buildMarkdownReport, f.cwd);
	assert.deepEqual(rep.results.find(r => r.node_id === "step_two")?.outputs, { doubled: 42 });

	// 2. Real SIGKILL interruption on a running command-runner fails closed as needs_attention + factory readOnlyReport never mutates
	const fFactory = serviceFixture(t, ["first"], { independentStateRoots: true });
	const factoryPath = join(fFactory.root, "factory-state", "factories.sqlite");
	const coordPath = join(fFactory.root, "factory-coordination.sqlite");
	const factory = factoryOperations(factoryPath, fFactory.service, { coordinationPath: coordPath });
	const auth = createManagerAuthority({ pi_session_id: "mgr-cmd" });
	t.after(() => revokeManagerAuthority(auth));
	const published = factory({
		action: "publish",
		name: "cmd-sigkill-factory",
		sessionModel: { ...model, thinkingLevel: "low" },
		draft: {
			topology: "graph",
			task: "Managed command node",
			project_cwd: fFactory.cwd,
			agents: [
				{
					kind: "command",
					node_id: "c_only",
					output_contract: { required_fields: ["ok"], properties: { ok: { type: "boolean", required: true } } },
					command: process.execPath,
					args: ["-e", 'const fs=require("node:fs"); const inp=JSON.parse(fs.readFileSync(process.env.BOOTSTRAP_TASK_INPUT_PATH,"utf8")); console.log(JSON.stringify({ ok: inp.brief.submitted_brief === "Run managed" }));'],
				},
			],
		},
	});
	// Read-only inspect must never mutate and summarizes command node cleanly
	const beforeInspect = factory({ action: "inspect", factory_id: published.factory_id });
	assert.equal(beforeInspect.node_policies?.c_only.kind, "command");
	factory({ action: "resume", factory_id: published.factory_id, authority: auth });
	factory({ action: "submit", factory_id: published.factory_id, reference: "run-1", brief: "Run managed", authority: auth });
	const launched = await factory({ action: "launch", factory_id: published.factory_id, authority: auth });
	const managedEntry = launched.manifest.pane_manifest[0];
	rmSync(join(launched.manifest.session_dir, `${managedEntry.instance_id}.ready.json`), { force: true });
	const pManaged = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(launched.manifest.session_dir, `${managedEntry.instance_id}.config.json`)], { cwd: fFactory.cwd, stdio: "ignore" });
	procs.push(pManaged);
	await new Promise<void>(resolveExit => {
		if (pManaged.exitCode !== null || pManaged.signalCode !== null) return resolveExit();
		pManaged.once("exit", () => resolveExit());
		setTimeout(resolveExit, 8000);
	});
	const sessionSnapshot = readdirSync(launched.manifest.session_dir).sort();
	const roReport = fFactory.service.readOnlyReport(launched.task_id, fFactory.cwd);
	assert.equal(roReport.complete, true);
	assert.equal(roReport.outcome.state, "succeeded");
	assert.deepEqual(roReport.results[0].outputs, { ok: true });
	assert.equal(roReport.results[0].command_evidence?.exit_code, 0);
	assert.deepEqual(readdirSync(launched.manifest.session_dir).sort(), sessionSnapshot, "readOnlyReport must never mutate session files");

	// Also test standalone SIGKILL on real running command-runner -> needs_attention (never defaults to succeeded or replays)
	const startedFlag = join(f.cwd, "slow-started.txt");
	const slowChildPidFile = join(f.cwd, "slow-child.pid");
	const slowPids: number[] = [];
	t.after(() => {
		for (const pid of slowPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});
	const runKill = await f.service.generate({
		topology: "graph",
		task: "SIGKILL interruption test",
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "slow_cmd",
				command: process.execPath,
				args: ["-e", `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(slowChildPidFile)}, String(process.pid)); fs.writeFileSync(${JSON.stringify(startedFlag)}, "started"); setInterval(() => {}, 1000);`],
			},
		],
	});
	const slowEntry = runKill.pane_manifest[0];
	rmSync(join(runKill.session_dir, `${slowEntry.instance_id}.ready.json`), { force: true });
	const pKill = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(runKill.session_dir, `${slowEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	procs.push(pKill);
	for (let i = 0; i < 80 && !existsSync(startedFlag); i++) await delay(50);
	assert.equal(existsSync(startedFlag), true);
	if (existsSync(slowChildPidFile)) {
		slowPids.push(Number(readFileSync(slowChildPidFile, "utf8").trim()));
	}

	process.kill(pKill.pid!, "SIGKILL");
	await new Promise<void>(resolveExit => pKill.once("exit", () => resolveExit()));

	const filesBeforeRead = readdirSync(runKill.session_dir).sort();
	const killStatus = f.service.status(runKill.task_id, f.cwd);
	assert.equal(killStatus.outcome.state, "needs_attention");
	assert.equal(killStatus.agents[0].execution, "needs_attention");
	assert.ok(killStatus.worker_errors.some(e => e.includes("command runner exited while command process group is still active") || e.includes("exited before recording a result")));
	assert.deepEqual(readdirSync(runKill.session_dir).sort(), filesBeforeRead, "status() must never mutate session dir");
});

test("B1: SIGHUP kills process group; SIGKILL runner holds ownership while child lives, cancel & force_close verify dead and fail closed on corrupt pgid", async t => {
	const f = serviceFixture(t, ["first", "second"]);
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const spawnedRunners: ReturnType<typeof spawn>[] = [];
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(pid, "SIGCONT"); } catch { /* ignore */ }
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
		for (const p of spawnedRunners) {
			try { if (p.pid) process.kill(p.pid, "SIGCONT"); } catch { /* ignore */ }
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. SIGHUP delivered to running command-runner must kill the entire child process group before exiting.
	const hupPidsFile = join(f.cwd, "hup-pids.json");
	const runHup = await f.service.generate({
		topology: "graph",
		task: "SIGHUP process-group cleanup",
		cancel_grace_ms: 40,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "hup_cmd",
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					const { spawn } = require("node:child_process");
					process.on("SIGTERM", () => {});
					const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
					fs.writeFileSync(${JSON.stringify(hupPidsFile)}, JSON.stringify({ child: process.pid, grandchild: gc.pid }));
					setInterval(() => {}, 1000);
				`],
			},
		],
	});
	const hupEntry = runHup.pane_manifest[0];
	rmSync(join(runHup.session_dir, `${hupEntry.instance_id}.ready.json`), { force: true });
	const pHup = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(runHup.session_dir, `${hupEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pHup);
	for (let i = 0; i < 80 && !existsSync(hupPidsFile); i++) await delay(50);
	assert.equal(existsSync(hupPidsFile), true);
	const hupPids = readJson<{ child: number; grandchild: number }>(hupPidsFile);
	trackedPids.push(hupPids.child, hupPids.grandchild);
	assert.equal(pidAlive(hupPids.child), true);
	assert.equal(pidAlive(hupPids.grandchild), true);

	process.kill(pHup.pid!, "SIGHUP");
	await new Promise<void>(resolveExit => {
		if (pHup.exitCode !== null || pHup.signalCode !== null) return resolveExit();
		pHup.once("exit", () => resolveExit());
		setTimeout(resolveExit, 5000);
	});
	for (let i = 0; i < 40 && (pidAlive(hupPids.child) || pidAlive(hupPids.grandchild)); i++) await delay(25);
	assert.equal(pidAlive(hupPids.child), false, "SIGHUP must kill child process");
	assert.equal(pidAlive(hupPids.grandchild), false, "SIGHUP must kill grandchild in process group");

	// 2. SIGKILL runner while detached child lives: ownership stays held against conflicting writer; cancel kills orphaned pgid and verifies dead.
	const holdPidFile = join(f.cwd, "hold-child.pid");
	const runHold = await f.service.generate({
		topology: "graph",
		task: "Orphaned command holds ownership",
		cancel_grace_ms: 40,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "hold_cmd",
				write_paths: ["shared-owned.txt"],
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					process.on("SIGTERM", () => {});
					fs.writeFileSync(${JSON.stringify(holdPidFile)}, String(process.pid));
					setInterval(() => {}, 1000);
				`],
			},
		],
	});
	const holdEntry = runHold.pane_manifest[0];
	const holdKey = holdEntry.instance_id;
	rmSync(join(runHold.session_dir, `${holdEntry.instance_id}.ready.json`), { force: true });
	const pHold = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(runHold.session_dir, `${holdEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pHold);
	for (let i = 0; i < 80 && !existsSync(holdPidFile); i++) await delay(50);
	assert.equal(existsSync(holdPidFile), true);
	const holdChildPid = Number(readFileSync(holdPidFile, "utf8").trim());
	trackedPids.push(holdChildPid);
	assert.equal(pidAlive(holdChildPid), true);
	// .pgid.json must already be persisted right after spawn while child runs
	assert.equal(existsSync(commandProcessGroupPath(runHold.session_dir, holdKey)), true);

	process.kill(pHold.pid!, "SIGKILL");
	await new Promise<void>(resolveExit => pHold.once("exit", () => resolveExit()));
	assert.equal(pidAlive(holdChildPid), true, "detached command child survives runner SIGKILL");

	const holdStatusBeforeCancel = f.service.status(runHold.task_id, f.cwd);
	assert.equal(holdStatusBeforeCancel.agents[0].execution, "needs_attention");
	assert.ok(holdStatusBeforeCancel.worker_errors.some(e => e.includes("command process group is still active")));

	// Check overlapping writer inside same run / dependency evaluator cannot bypass ownership while orphan lives
	const syntheticContender = evaluateOwnershipDependencies({
		sessionDir: runHold.session_dir,
		taskId: runHold.task_id,
		nodeId: "contender",
		personaName: "second",
		writePaths: ["shared-owned.txt"],
		waitingFor: [holdEntry.instance_id],
		topology: "graph",
		instanceId: "a2-contender",
		roster: [
			{
				instance_id: holdEntry.instance_id,
				node_id: holdEntry.node_id,
				persona_name: holdEntry.persona_name,
				kind: "command",
				command: holdEntry.command!,
				args: holdEntry.args ?? [],
				working_directory: holdEntry.working_directory!,
				write_paths: ["shared-owned.txt"],
				sub_task: "Hold",
			},
			{ instance_id: "a2-contender", node_id: "contender", persona_name: "second", write_paths: ["shared-owned.txt"], sub_task: "Contend" },
		],
	});
	assert.equal(syntheticContender.admitted, false, "conflicting writer must wait while orphaned command child lives");
	assert.equal(syntheticContender.waiting_on[0]?.node_id, "hold_cmd");
	assert.equal(syntheticContender.waiting_on[0]?.status, "running");

	// Cancel runHold after runner died: must kill -pgid, verify dead, mark cancelled, and release ownership
	const deadCancel = await f.service.cancel(runHold.task_id, { reason: "reap orphan", grace_ms: 40, cwd: f.cwd });
	assert.ok(deadCancel.cancelled.includes("hold_cmd"), JSON.stringify(deadCancel));
	for (let i = 0; i < 20 && pidAlive(holdChildPid); i++) await delay(25);
	assert.equal(pidAlive(holdChildPid), false, "cancel() after dead runner must kill orphaned command pgid");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(runHold.session_dir, holdKey)), { run_id: runHold.task_id, instance_id: holdEntry.instance_id }).state, "released");
	assert.equal(evaluateOwnershipDependencies({
		sessionDir: runHold.session_dir,
		taskId: runHold.task_id,
		nodeId: "contender",
		personaName: "second",
		writePaths: ["shared-owned.txt"],
		waitingFor: [holdEntry.instance_id],
		topology: "graph",
		instanceId: "a2-contender",
		roster: [
			{
				instance_id: holdEntry.instance_id,
				node_id: holdEntry.node_id,
				persona_name: holdEntry.persona_name,
				kind: "command",
				command: holdEntry.command!,
				args: holdEntry.args ?? [],
				working_directory: holdEntry.working_directory!,
				write_paths: ["shared-owned.txt"],
				sub_task: "Hold",
			},
			{ instance_id: "a2-contender", node_id: "contender", persona_name: "second", write_paths: ["shared-owned.txt"], sub_task: "Contend" },
		],
	}).admitted, true, "ownership must release once orphaned command pgid is verified dead");

	// 3. Pin "forceclose-kill": SIGSTOP live runner so grace expires -> force_close: true must kill -pgid AND verify dead before marking cancelled
	const fcPidFile = join(f.cwd, "fc-child.pid");
	const runFc = await f.service.generate({
		topology: "graph",
		task: "force_close kills active command pgid",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "fc_cmd",
				write_paths: ["fc-owned.txt"],
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					process.on("SIGTERM", () => {});
					fs.writeFileSync(${JSON.stringify(fcPidFile)}, String(process.pid));
					setInterval(() => {}, 1000);
				`],
			},
		],
	});
	const fcEntry = runFc.pane_manifest[0];
	const fcKey = fcEntry.instance_id;
	rmSync(join(runFc.session_dir, `${fcEntry.instance_id}.ready.json`), { force: true });
	const pFc = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(runFc.session_dir, `${fcEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pFc);
	for (let i = 0; i < 80 && !existsSync(fcPidFile); i++) await delay(50);
	assert.equal(existsSync(fcPidFile), true);
	const fcChildPid = Number(readFileSync(fcPidFile, "utf8").trim());
	trackedPids.push(fcChildPid);
	for (let i = 0; i < 40 && !existsSync(commandProcessGroupPath(runFc.session_dir, fcKey)); i++) await delay(25);
	// Pause runner so it stays "working" and ignores soft cancel, requiring force_close
	process.kill(pFc.pid!, "SIGSTOP");

	const fcFirst = await f.service.cancel(runFc.task_id, { reason: "stop hung runner", grace_ms: 20, cwd: f.cwd });
	assert.equal(fcFirst.cancelling.length, 1);
	assert.equal(pidAlive(fcChildPid), true);
	await delay(40);
	const fcSecond = await f.service.cancel(runFc.task_id, { reason: "force close hung", grace_ms: 20, force_close: true, cwd: f.cwd });
	assert.ok(fcSecond.cancelled.includes("fc_cmd"));
	for (let i = 0; i < 20 && pidAlive(fcChildPid); i++) await delay(25);
	assert.equal(pidAlive(fcChildPid), false, "force_close must kill detached command pgid");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(runFc.session_dir, fcKey)), { run_id: runFc.task_id, instance_id: fcEntry.instance_id }).state, "released");

	// 4. Corrupt .pgid.json during cancel fails closed: needs_attention, NOT cancelled, and ownership stays held
	const corruptPidFile = join(f.cwd, "corrupt-pg.pid");
	const runCorruptPg = await f.service.generate({
		topology: "graph",
		task: "Corrupt pgid fails closed",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "corrupt_pg_cmd",
				write_paths: ["corrupt-pg.txt"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(corruptPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
			},
		],
	});
	const cpgEntry = runCorruptPg.pane_manifest[0];
	const cpgKey = cpgEntry.instance_id;
	rmSync(join(runCorruptPg.session_dir, `${cpgEntry.instance_id}.ready.json`), { force: true });
	const pCpg = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(runCorruptPg.session_dir, `${cpgEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pCpg);
	for (let i = 0; i < 80 && !existsSync(corruptPidFile); i++) await delay(50);
	const cpgChildPid = Number(readFileSync(corruptPidFile, "utf8").trim());
	trackedPids.push(cpgChildPid);
	process.kill(pCpg.pid!, "SIGKILL");
	await new Promise<void>(resolveExit => pCpg.once("exit", () => resolveExit()));
	writeFileSync(commandProcessGroupPath(runCorruptPg.session_dir, cpgKey), "{corrupt-pgid");
	const cpgCancel = await f.service.cancel(runCorruptPg.task_id, { reason: "cancel corrupt pgid", grace_ms: 20, cwd: f.cwd });
	assert.deepEqual(cpgCancel.cancelled, []);
	assert.ok((cpgCancel.record_errors ?? []).some(p => p.includes("unusable process group record")), JSON.stringify(cpgCancel));
	assert.equal(f.service.status(runCorruptPg.task_id, f.cwd).agents[0].execution, "needs_attention");
	const cpgDisp = parseDisposition(readJson(dispositionPath(runCorruptPg.session_dir, cpgKey)), { run_id: runCorruptPg.task_id, instance_id: cpgEntry.instance_id });
	assert.equal(cpgDisp.state, "needs_attention", "unverified pgid kill must record needs_attention, never cancelled");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(runCorruptPg.session_dir, cpgKey)), { run_id: runCorruptPg.task_id, instance_id: cpgEntry.instance_id }).state, "admitted", "ownership must stay held on unverified pgid kill");
});

test("B2: damaged cancel record & unconfirmed termination fail closed as needs_attention, hold ownership, without fake SIGKILL", async t => {
	const f = serviceFixture(t, []);
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const b2PidFile = join(f.cwd, "b2-child.pid");
	const spawned: ReturnType<typeof spawn>[] = [];
	const tracked: number[] = [];
	t.after(() => {
		for (const pid of tracked) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
		for (const p of spawned) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. Corrupt .cancel.json while running -> stops child, records needs_attention (never cancelled!), holds ownership
	const runDamaged = await f.service.generate({
		topology: "graph",
		task: "Damaged cancel record fails closed",
		cancel_grace_ms: 40,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "b2_cmd",
				write_paths: ["b2.txt"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(b2PidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
			},
		],
	});
	const b2Entry = runDamaged.pane_manifest[0];
	const b2Key = b2Entry.instance_id;
	rmSync(join(runDamaged.session_dir, `${b2Entry.instance_id}.ready.json`), { force: true });
	const pB2 = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(runDamaged.session_dir, `${b2Entry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	spawned.push(pB2);
	for (let i = 0; i < 80 && !existsSync(b2PidFile); i++) await delay(50);
	const b2ChildPid = Number(readFileSync(b2PidFile, "utf8").trim());
	tracked.push(b2ChildPid);

	writeFileSync(join(runDamaged.session_dir, `${b2Entry.instance_id}.cancel.json`), "{corrupt-cancel");
	await new Promise<void>(resolveExit => {
		if (pB2.exitCode !== null || pB2.signalCode !== null) return resolveExit();
		pB2.once("exit", () => resolveExit());
		setTimeout(resolveExit, 5000);
	});
	assert.equal(pidAlive(b2ChildPid), false, "damaged cancel check must still terminate running child");
	const dispB2 = parseDisposition(readJson(dispositionPath(runDamaged.session_dir, b2Key)), { run_id: runDamaged.task_id, instance_id: b2Entry.instance_id });
	assert.equal(dispB2.state, "needs_attention", "damaged cancel record must yield needs_attention, NEVER cancelled");
	assert.equal(existsSync(join(runDamaged.session_dir, `${b2Key}.error.json`)), true);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(runDamaged.session_dir, b2Key)), { run_id: runDamaged.task_id, instance_id: b2Entry.instance_id }).state, "admitted", "needs_attention must keep ownership held");
	const stB2 = f.service.status(runDamaged.task_id, f.cwd);
	assert.equal(stB2.outcome.state, "needs_attention");
	assert.equal(stB2.agents[0].execution, "needs_attention");
	assert.equal(stB2.agents[0].command_evidence?.signal, "SIGTERM");

	// 2. Mismatched pgid start_time on alive unrelated process prevents killing wrong process (PID reuse guard)
	const holderProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { detached: true, stdio: "ignore" });
	spawned.push(holderProc);
	const runUnconfirmed = await f.service.generate({
		topology: "graph",
		task: "Mismatched pgid identity safety",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "mismatch_pg",
				write_paths: ["unconfirmed.txt"],
				command: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000);"],
			},
		],
	});
	const uncEntry = runUnconfirmed.pane_manifest[0];
	const uncKey = uncEntry.instance_id;
	const uncAttempt = uncEntry.attempt_id ?? uncEntry.instance_id;
	const readyInfo = readJson<{ pid: number; start_time?: string }>(join(runUnconfirmed.session_dir, `${uncEntry.instance_id}.ready.json`));
	atomicJson(join(runUnconfirmed.session_dir, `${uncEntry.instance_id}.ready.json`), { ...readyInfo, pid: 2147483646 });
	atomicJson(ownershipPath(runUnconfirmed.session_dir, uncKey), ownershipRecord({
		run_id: runUnconfirmed.task_id,
		node_id: uncEntry.node_id,
		persona_name: uncEntry.persona_name,
		attempt_id: uncAttempt,
		instance_id: uncEntry.instance_id,
		write_paths: ["unconfirmed.txt"],
		state: "admitted",
	}));
	atomicJson(commandProcessGroupPath(runUnconfirmed.session_dir, uncKey), {
		version: 1,
		identity: { run_id: runUnconfirmed.task_id, node_id: uncEntry.node_id, persona_name: uncEntry.persona_name, attempt_id: uncAttempt, instance_id: uncEntry.instance_id },
		pgid: holderProc.pid!,
		start_time: "wrong-start-time",
		started_at: new Date().toISOString(),
	});
	await f.service.cancel(runUnconfirmed.task_id, { reason: "cancel mismatch", grace_ms: 20, cwd: f.cwd });
	assert.equal(pidAlive(holderProc.pid!), true, "start_time mismatch must prevent killing unrelated process");
});

test("Guards & Compatibility: v7/v5 gating, v1-command & agent-with-cmd rejection, readiness (none), retained definitions, env allowlist", async t => {
	const f = serviceFixture(t, ["first"]);

	// 1. Version gating: v7 manifest/config with command node rejected by previousV5; v1 command and agent-with-command rejected by current parser
	const generated = await f.service.generate({
		topology: "graph",
		task: "v7 compatibility",
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "cmd_v7", command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const manifestJson = readJson<BootstrapManifest>(join(generated.session_dir, "manifest.json"));
	const configJson = readJson<WorkerConfig>(join(generated.session_dir, `${generated.pane_manifest[0].instance_id}.config.json`));
	assert.equal(manifestJson.version, COMMAND_VERSION);
	assert.equal(configJson.version, COMMAND_VERSION);
	assert.throws(() => previousV5.parseManifest(manifestJson, generated.task_id), /Unsupported bootstrap manifest version/);
	assert.throws(() => previousV5.parseWorkerConfig(configJson), /Unsupported bootstrap worker configuration version/);

	// Non-command graph keeps non-v7 version and stays readable as before
	const agentOnly = await f.service.generate({
		topology: "graph",
		task: "Non-command remains v4",
		project_cwd: f.cwd,
		agents: [{ node_id: "only_agent", persona: "first", sub_task: "Run" }],
	}, model);
	assert.notEqual(readJson<BootstrapManifest>(join(agentOnly.session_dir, "manifest.json")).version, COMMAND_VERSION);

	// Reject v1 command manifest & config (chain topology + agent_name allows v1 parsing to reach command-version check)
	assert.throws(() => parseManifest({
		...manifestJson,
		topology: "chain",
		version: 1,
		pane_manifest: [{ ...manifestJson.pane_manifest[0], agent_name: "cmd_v7", attempt_id: undefined, inbound_edges: undefined }],
	}, generated.task_id), /require record version/);
	assert.throws(() => parseWorkerConfig({ ...configJson, topology: "chain", version: 1, agent_name: "cmd_v7", attempt_id: undefined, inbound_edges: undefined, outbound_edges: undefined }), /require record version/);

	// Reject agent record carrying command / args / working_directory
	for (const cmdField of [{ command: "echo" }, { args: ["a"] }, { working_directory: f.cwd }] as const) {
		assert.throws(() => parseManifest({
			...manifestJson,
			pane_manifest: [{ ...manifestJson.pane_manifest[0], kind: "agent", ...cmdField }],
		}, generated.task_id), /cannot carry command/);
		assert.throws(() => parseWorkerConfig({
			...configJson,
			kind: "agent",
			...cmdField,
		}), /cannot carry command/);
	}

	// 2. Readiness acknowledgement guard: command node reporting wrong model or skills must be rejected
	for (const badReady of [{ model: "anthropic/claude-sonnet-4-5" }, { model: "(none)", kept_skills: ["sneaky"] }] as const) {
		let createdLabel = "";
		const fakeExec = async (_cmd: string, args: string[]): Promise<ExecResult> => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				createdLabel = args[args.indexOf("--label") + 1] ?? "";
				return ok({ tab: { tab_id: "t1" }, root_pane: { pane_id: "p1", terminal_id: "term1" } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const [task, instance] = createdLabel.split(":");
				const sDir = join(f.cwd, ".pi", "agent-sessions", task);
				const cfg = readJson<WorkerConfig>(join(sDir, `${instance}.config.json`));
				atomicJson(join(sDir, `${instance}.ready.json`), {
					task_id: task, token: cfg.token, instance_id: instance, name: instance,
					pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake", ...badReady,
				});
				return ok();
			}
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs: [] });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: [] });
			return ok();
		};
		const customService = new BootstrapService({
			exec: fakeExec,
			extensionDir: realpathSync(join(import.meta.dirname, "..")),
			stateDir: join(f.root, "custom-state"),
			home: f.home,
			pollMs: 5,
			env: { PATH: process.env.PATH, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		});
		const badGen = await customService.generate({
			topology: "graph",
			task: "Reject bad readiness",
			project_cwd: f.cwd,
			agents: [{ kind: "command", node_id: "cmd_r", command: process.execPath }],
		});
		assert.equal(badGen.status, "error");
		assert.match(badGen.error ?? "", /Invalid readiness acknowledgement/);
	}

	// 3. Retained definition guards in prepareFromDefinition (intervention, agent fields, decision)
	const validRetained = f.service.prepareDefinition({
		topology: "graph",
		task: "Retained command checks",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "prep", persona: "first", sub_task: "Prep" },
			{ kind: "command", node_id: "ret_cmd", command: process.execPath, args: ["-e", "process.exit(0)"], depends_on: ["prep"] },
		],
	}, { ...model, thinkingLevel: "low" });
	f.service.prepareFromDefinition(structuredClone(validRetained), { checkHerdrEnv: false });

	const badIntervention = structuredClone(validRetained);
	(badIntervention.agents[1].node as any).intervention = { choices: [{ choice_id: "go", label: "Go" }] };
	assert.throws(() => f.service.prepareFromDefinition(badIntervention, { checkHerdrEnv: false }), /retained command node cannot declare intervention/);

	const validCmdDecision = f.service.prepareDefinition({
		topology: "graph",
		task: "Retained command decision checks",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "prep", persona: "first", sub_task: "Prep" },
			{ kind: "command", node_id: "ret_cmd", command: process.execPath, args: ["-e", "process.exit(0)"], depends_on: ["prep"], decision: { on_reject: "prep", reject_exit_codes: [1] } },
		],
	}, { ...model, thinkingLevel: "low" });
	f.service.prepareFromDefinition(structuredClone(validCmdDecision), { checkHerdrEnv: false });

	const badRejectCodes = structuredClone(validCmdDecision);
	(badRejectCodes.agents[1] as any).decision = { ...validCmdDecision.agents[1].decision, reject_exit_codes: [0] };
	assert.throws(() => f.service.prepareFromDefinition(badRejectCodes, { checkHerdrEnv: false }), /invalid reject_exit_codes/);

	const agentRejectCodes = structuredClone(validCmdDecision);
	(agentRejectCodes.agents[0] as any).decision = { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "prep", max_revisions: 1, on_exhausted: "needs_attention", loop_body: ["prep"], max_revisions_source: "built-in", reject_exit_codes: [1] };
	assert.throws(() => f.service.prepareFromDefinition(agentRejectCodes, { checkHerdrEnv: false }), /retained agent node cannot declare reject_exit_codes/);

	for (const forbidden of ["model", "thinking", "tools", "skills", "extensions", "mcp", "context_files", "system_prompt"] as const) {
		const badField = structuredClone(validRetained);
		(badField.agents[1] as any)[forbidden] = "injected";
		assert.throws(() => f.service.prepareFromDefinition(badField, { checkHerdrEnv: false }), new RegExp(`cannot carry ${forbidden}`));
	}

	// 4. Direct validateDraftShape checks for command vs agent fields
	for (const forbiddenKey of ["model", "thinking", "skills", "allowed_skills", "tools", "extensions", "context_files", "intervention", "persona", "name"] as const) {
		assert.throws(() => validateDraftShape({
			topology: "graph", task: "Draft check", project_cwd: f.cwd,
			agents: [{ kind: "command", node_id: "c1", command: "echo", [forbiddenKey]: "bad" }],
		}), /cannot declare agent-only setting/);
	}
	for (const cmdKey of ["command", "args", "working_directory"] as const) {
		assert.throws(() => validateDraftShape({
			topology: "graph", task: "Draft check", project_cwd: f.cwd,
			agents: [{ node_id: "a1", persona: "first", sub_task: "x", [cmdKey]: cmdKey === "args" ? ["x"] : "x" }],
		}), /cannot declare command-only setting/);
	}

	// 5. Minimal environment allowlist: provider API keys & secret env vars are stripped before spawn
	const prevAnt = process.env.ANTHROPIC_API_KEY;
	const prevOai = process.env.OPENAI_API_KEY;
	const prevSec = process.env.CUSTOM_SECRET_ENV;
	process.env.ANTHROPIC_API_KEY = "sk-ant-topsecret";
	process.env.OPENAI_API_KEY = "sk-oai-topsecret";
	process.env.CUSTOM_SECRET_ENV = "secret-val";
	try {
		const filtered = buildCommandEnv(process.env);
		assert.equal(filtered.ANTHROPIC_API_KEY, undefined);
		assert.equal(filtered.OPENAI_API_KEY, undefined);
		assert.equal(filtered.CUSTOM_SECRET_ENV, undefined);
		assert.ok(filtered.PATH);

		const fEnv = await runFixture(t, {
			topology: "graph",
			task: "Check spawned env allowlist",
			agents: [
				{
					kind: "command",
					node_id: "env_cmd",
					command: process.execPath,
					args: ["-e", `console.log(JSON.stringify({
						hasPath: !!process.env.PATH,
						hasBootstrap: !!process.env.BOOTSTRAP_TASK_INPUT_PATH,
						ant: process.env.ANTHROPIC_API_KEY ?? null,
						oai: process.env.OPENAI_API_KEY ?? null,
						sec: process.env.CUSTOM_SECRET_ENV ?? null,
					}))`],
				},
			],
		});
		const envRes = (await fEnv.report()).results[0];
		assert.deepEqual(envRes.outputs, { hasPath: true, hasBootstrap: true, ant: null, oai: null, sec: null });
	} finally {
		if (prevAnt === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevAnt;
		if (prevOai === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prevOai;
		if (prevSec === undefined) delete process.env.CUSTOM_SECRET_ENV; else process.env.CUSTOM_SECRET_ENV = prevSec;
	}
});

test("Runtime & Join Guards: task_timeout_ms, post-exit group kill, partial-as-success, restart claims, join ownership/recheck, delivery fail, sourceExpectation", async t => {
	// 1. task_timeout_ms timeout records failed + command_evidence and blocks downstream
	const fTimeout = await runFixture(t, {
		topology: "graph",
		task: "Command task_timeout_ms test",
		agents: [
			{
				kind: "command",
				node_id: "timeout_cmd",
				task_timeout_ms: 120,
				cancel_grace_ms: 30,
				command: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000);"],
			},
			{
				node_id: "after_timeout",
				persona: "first",
				sub_task: "Blocked by timeout",
				depends_on: ["timeout_cmd"],
			},
		],
	});
	await fTimeout.nodes.get("after_timeout")!.deliverNotification(fTimeout.nodes.get("timeout_cmd")!);
	const tStatus = fTimeout.status();
	assert.equal(tStatus.agents.find(a => a.node_id === "timeout_cmd")!.execution, "failed");
	assert.match(tStatus.agents.find(a => a.node_id === "timeout_cmd")!.execution_reason ?? "", /deadline exceeded/);
	assert.equal(tStatus.agents.find(a => a.node_id === "after_timeout")!.execution, "blocked");

	// 2. Post-exit surviving process group is killed (and dormant when child cleanly has no survivors)
	const fPost = serviceFixture(t, []);
	const bgPidFile = join(fPost.cwd, "bg-orphan.pid");
	const cleanMarker = join(fPost.cwd, "clean.txt");
	t.after(() => {
		if (existsSync(bgPidFile)) {
			try { process.kill(Number(readFileSync(bgPidFile, "utf8").trim()), "SIGKILL"); } catch { /* ignore */ }
		}
	});
	const fBg = await runFixture(t, {
		topology: "graph",
		task: "Kill surviving group after parent exit",
		cancel_grace_ms: 30,
		agents: [
			{
				kind: "command",
				node_id: "bg_spawner",
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					const { spawn } = require("node:child_process");
					const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
					bg.unref();
					fs.writeFileSync(${JSON.stringify(bgPidFile)}, String(bg.pid));
					console.log(JSON.stringify({ spawned: true }));
				`],
			},
			{
				kind: "command",
				node_id: "clean_exit",
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(cleanMarker)}, "ok"); console.log(JSON.stringify({ clean: true }));`],
			},
		],
	});
	assert.equal(existsSync(bgPidFile), true);
	const bgPid = Number(readFileSync(bgPidFile, "utf8").trim());
	assert.equal(pidAlive(bgPid), false, "post-exit processGroupAlive check must kill surviving background child in same pgid");
	const cleanState = fBg.status().agents.find(a => a.node_id === "clean_exit")!;
	assert.equal(cleanState.command_evidence?.process_group_killed, undefined);

	// 3. Stdout JSON { status: "partial" } maps to "failure" (never treated as success)
	const fPartial = await runFixture(t, {
		topology: "graph",
		task: "Partial stdout maps to failure",
		agents: [
			{
				kind: "command",
				node_id: "partial_cmd",
				command: process.execPath,
				args: ["-e", 'console.log(JSON.stringify({ status: "partial", summary: "only half worked", outputs: { n: 1 } }))'],
			},
		],
	});
	const pStatus = fPartial.status();
	assert.equal(pStatus.outcome.state, "failed");
	assert.equal(pStatus.agents[0].execution, "failed");
	assert.match(pStatus.agents[0].execution_reason ?? "", /partial/);
	const pReport = await fPartial.report();
	assert.match(pReport.results[0]?.summary ?? "", /partial/);

	// 4. Restart after claim without result fails closed (needs_attention) and never re-runs command (single AND join)
	const fRestart = serviceFixture(t, ["first", "second"]);
	const rerunMarker = join(fRestart.cwd, "should-not-run.txt");
	const rPlan = await fRestart.service.generate({
		topology: "graph",
		task: "Restart claimed command node",
		project_cwd: fRestart.cwd,
		agents: [
			{ node_id: "p1", persona: "first", sub_task: "P1" },
			{ node_id: "p2", persona: "second", sub_task: "P2" },
			{
				kind: "command",
				node_id: "claimed_single",
				depends_on: ["p1"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(rerunMarker)}, "ran");`],
			},
			{
				kind: "command",
				node_id: "claimed_join",
				depends_on: ["p1", "p2"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(rerunMarker)}, "ran");`],
			},
		],
	}, model);
	const sEntry = rPlan.pane_manifest.find(e => e.node_id === "claimed_single")!;
	const jEntry = rPlan.pane_manifest.find(e => e.node_id === "claimed_join")!;
	const p1Entry = rPlan.pane_manifest.find(e => e.node_id === "p1")!;
	const p2Entry = rPlan.pane_manifest.find(e => e.node_id === "p2")!;
	// Write pre-existing handoff claims with no recorded result (using canonical handoffClaimPath)
	atomicJson(handoffClaimPath(rPlan.session_dir, sEntry.instance_id, p1Entry.instance_id), {
		version: 1,
		handoff_id: "h-single",
		state: "accepted",
		run_id: rPlan.task_id,
		source: { node_id: p1Entry.node_id, attempt_id: p1Entry.attempt_id!, instance_id: p1Entry.instance_id, session_id: "s-p1" },
		destination: { node_id: sEntry.node_id, attempt_id: sEntry.attempt_id!, instance_id: sEntry.instance_id },
		input_digest: "d-single",
		offer: "matched",
		accepted_at: new Date().toISOString(),
	});
	atomicJson(handoffClaimPath(rPlan.session_dir, jEntry.instance_id), {
		version: 1,
		kind: "join",
		handoff_ids: ["h-1", "h-2"],
		state: "accepted",
		run_id: rPlan.task_id,
		destination: { node_id: jEntry.node_id, attempt_id: jEntry.attempt_id!, instance_id: jEntry.instance_id },
		sources: [
			{ node_id: p1Entry.node_id, attempt_id: p1Entry.attempt_id!, instance_id: p1Entry.instance_id, handoff_id: "h-1", input_digest: "a".repeat(64) },
			{ node_id: p2Entry.node_id, attempt_id: p2Entry.attempt_id!, instance_id: p2Entry.instance_id, handoff_id: "h-2", input_digest: "b".repeat(64) },
		],
		accepted_at: new Date().toISOString(),
	});
	const dSingle = createCommandDriver(join(rPlan.session_dir, `${sEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	const dJoin = createCommandDriver(join(rPlan.session_dir, `${jEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await dSingle.start();
	await dJoin.start();
	let settleTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			Promise.all([dSingle.waitUntilSettled(), dJoin.waitUntilSettled()]),
			new Promise<never>((_, reject) => {
				settleTimer = setTimeout(() => reject(new Error("Restarted claimed command node did not settle promptly as needs_attention")), 2000);
			}),
		]);
	} finally {
		if (settleTimer) clearTimeout(settleTimer);
	}
	assert.equal(existsSync(rerunMarker), false, "restarted claimed command node must NEVER re-run its command");
	assert.equal(parseDisposition(readJson(dispositionPath(rPlan.session_dir, sEntry.instance_id)), { run_id: rPlan.task_id, instance_id: sEntry.instance_id }).state, "needs_attention");
	assert.equal(parseDisposition(readJson(dispositionPath(rPlan.session_dir, jEntry.instance_id)), { run_id: rPlan.task_id, instance_id: jEntry.instance_id }).state, "needs_attention");

	// 5. Join ownership wait & join failed-upstream recheck
	const joinHolder = { release: () => {} };
	const ranAfterRelease: string[] = [];
	const fJoinOwn = await runFixture(t, {
		topology: "graph",
		task: "Join waits on overlapping writer ownership",
		dependency_wait_timeout_ms: 5000,
		agents: [
			{ kind: "command", node_id: "j_left", command: process.execPath, args: ["-e", 'console.log(JSON.stringify({ l: 1 }))'] },
			{ kind: "command", node_id: "j_right", command: process.execPath, args: ["-e", 'console.log(JSON.stringify({ r: 2 }))'] },
			{
				node_id: "holder",
				persona: "first",
				sub_task: "Holds shared.txt",
				write_paths: ["shared.txt"],
			},
			{
				kind: "command",
				node_id: "cmd_join_writer",
				depends_on: ["j_left", "j_right"],
				write_paths: ["shared.txt"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(join(fRestart.cwd, "join-ran.txt"))}, "yes"); console.log(JSON.stringify({ joined: true }));`],
			},
		],
	}, new Map([
		["holder", {
			executeTool: async name => {
				if (name === "bootstrap_complete") ranAfterRelease.push("holder-complete");
				return { content: [], details: { msg_id: "m" } };
			},
		}],
	]));
	// Hold holder's ownership manually BEFORE join delivers, OR check holder already admitted ownership during runFixture!
	// Write admitted ownership for holder, send both join notifications -> join must stay waiting until holder's ownership releases!
	const holderEntry = fJoinOwn.run.pane_manifest.find(e => e.node_id === "holder")!;
	const joinEntry = fJoinOwn.run.pane_manifest.find(e => e.node_id === "cmd_join_writer")!;
	const joinStartedFlag = join(fRestart.cwd, "join-ran.txt");
	assert.equal(existsSync(joinStartedFlag), false);
	await fJoinOwn.nodes.get("cmd_join_writer")!.deliverNotification(fJoinOwn.nodes.get("j_left")!);
	await fJoinOwn.nodes.get("cmd_join_writer")!.deliverNotification(fJoinOwn.nodes.get("j_right")!);
	await delay(120);
	assert.equal(existsSync(joinStartedFlag), false, "command join must NOT start while overlapping writer holds ownership");
	await fJoinOwn.nodes.get("holder")!.complete({ status: "success", summary: "Done holding", detail: "Released write path" });
	for (let i = 0; i < 60 && !existsSync(resultPath(fJoinOwn.run.session_dir, joinEntry.instance_id)); i++) await delay(40);
	assert.equal(existsSync(joinStartedFlag), true, "command join must proceed once overlapping ownership releases");
	joinHolder.release();

	// 6. Join blocked by failed upstream
	const blockedJoinMarker = join(fRestart.cwd, "blocked-join-must-not-run.txt");
	const fJoinBlocked = await runFixture(t, {
		topology: "graph",
		task: "Failed upstream blocks command join",
		agents: [
			{ kind: "command", node_id: "ok_up", command: process.execPath, args: ["-e", 'console.log(JSON.stringify({ ok: 1 }))'] },
			{ kind: "command", node_id: "fail_up", command: process.execPath, args: ["-e", "process.exit(3)"] },
			{
				kind: "command",
				node_id: "join_blocked",
				depends_on: ["ok_up", "fail_up"],
				join_policy: "all_success",
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(blockedJoinMarker)}, "bad");`],
			},
		],
	});
	await fJoinBlocked.nodes.get("join_blocked")!.deliverNotification(fJoinBlocked.nodes.get("ok_up")!);
	await fJoinBlocked.nodes.get("join_blocked")!.deliverNotification(fJoinBlocked.nodes.get("fail_up")!);
	const jbState = fJoinBlocked.status().agents.find(a => a.node_id === "join_blocked")!;
	assert.equal(jbState.execution, "blocked");
	assert.equal(jbState.execution_causes[0]?.node_id, "fail_up");
	assert.equal(existsSync(blockedJoinMarker), false);

	// 7. Outbound delivery failure sets delivery="failed", delivery_error, and edge_deliveries state="failed"
	const fDeliv = serviceFixture(t, ["second"]);
	const runDeliv = await fDeliv.service.generate({
		topology: "graph",
		task: "Command delivery failure recorded",
		project_cwd: fDeliv.cwd,
		agents: [
			{ kind: "command", node_id: "src_cmd", command: process.execPath, args: ["-e", "process.exit(0)"] },
			{ node_id: "dst_agent", persona: "second", sub_task: "Receive", depends_on: ["src_cmd"] },
		],
	}, model);
	const srcEntry = runDeliv.pane_manifest[0];
	const drvDeliv = createCommandDriver(join(runDeliv.session_dir, `${srcEntry.instance_id}.config.json`), {
		skipComsServer: true,
		sendComs: async () => ({ delivered: false, error: "simulated coms down" }),
	});
	await drvDeliv.start();
	await drvDeliv.beforeStart();
	await drvDeliv.waitUntilSettled();
	const delivComp = readJson<{ delivery: string; delivery_error?: string; edge_deliveries?: Record<string, { state: string; error?: string }> }>(
		resultPath(runDeliv.session_dir, srcEntry.instance_id),
	);
	assert.equal(delivComp.delivery, "failed");
	assert.match(delivComp.delivery_error ?? "", /simulated coms down/);
	const dstEntry = runDeliv.pane_manifest[1];
	assert.equal(delivComp.edge_deliveries?.[dstEntry.instance_id]?.state, "failed");

	// 8. sourceExpectation verifies upstream command kind & command_evidence even when roster omits command metadata (falls back to manifest.json)
	const dstCfg = readJson<WorkerConfig>(join(runDeliv.session_dir, `${dstEntry.instance_id}.config.json`));
	dstCfg.roster = dstCfg.roster?.map(r => ({ instance_id: r.instance_id, node_id: r.node_id, persona_name: r.persona_name, sub_task: r.sub_task }));
	const expFromManifest = sourceExpectation(dstCfg, srcEntry.instance_id);
	assert.equal(expFromManifest.kind, "command");
	assert.equal(expFromManifest.command, process.execPath);
	assert.throws(() => parseCompletion({
		version: COMMAND_VERSION,
		identity: { run_id: runDeliv.task_id, node_id: "src_cmd", persona_name: "src_cmd", attempt_id: srcEntry.attempt_id!, instance_id: srcEntry.instance_id },
		result: { agent_name: "src_cmd", node_id: "src_cmd", status: "success", summary: "ok", detail: "ok" },
		delivery: "sent",
		completed_at: new Date().toISOString(),
	}, expFromManifest), /missing command_evidence/i);
});

test("N1: cancelling a factory or standalone waiting command node leaves live runner to settle cleanly without SIGKILL", async t => {
	const f = serviceFixture(t, ["first"], { independentStateRoots: true });
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const spawnedRunners: ReturnType<typeof spawn>[] = [];
	t.after(() => {
		for (const p of spawnedRunners) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. Factory run: upstream agent + waiting command node -> cancel_run must NOT SIGKILL waiting command runner; settles clean cancelled with no operator clearance.
	const open = () => factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath: join(f.root, "coord.sqlite") });
	const factory = open()({
		action: "publish",
		name: "cmd-wait-cancel",
		draft: {
			topology: "graph",
			task: "Cancel waiting command in factory",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "prep", persona: "first", sub_task: "Prep" },
				{
					kind: "command",
					node_id: "wait_cmd",
					depends_on: ["prep"],
					command: process.execPath,
					args: ["-e", "console.log('should not run')"],
				},
			],
		},
		sessionModel: { ...model, thinkingLevel: "medium" },
	});
	const authority = createManagerAuthority({ pi_session_id: "mgr-n1", pi_session_file: join(f.root, "mgr-n1.jsonl") });
	open()({ action: "resume", factory_id: factory.factory_id, authority });
	open()({ action: "submit", factory_id: factory.factory_id, reference: "wait-1", brief: "Brief 1", authority });
	const launch = await open()({ action: "launch", factory_id: factory.factory_id, authority });
	const launchDir = join(f.cwd, ".pi", "agent-sessions", launch.task_id);
	const launchManifest = f.service.status(launch.task_id).manifest;

	const prepEntry = launchManifest.pane_manifest.find(e => e.node_id === "prep")!;
	const cmdEntry = launchManifest.pane_manifest.find(e => e.node_id === "wait_cmd")!;
	const prepWorker = workerFromConfig(t, join(launchDir, `${prepEntry.instance_id}.config.json`), { model });
	await prepWorker.start();
	await prepWorker.beforeStart();

	rmSync(join(launchDir, `${cmdEntry.instance_id}.ready.json`), { force: true });
	const pWait = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(launchDir, `${cmdEntry.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pWait);
	let runnerExitedWithSigkill = false;
	const runnerExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => {
		pWait.once("exit", (code, signal) => {
			if (signal === "SIGKILL") runnerExitedWithSigkill = true;
			resolveExit({ code, signal });
		});
	});
	for (let i = 0; i < 80; i++) {
		if (existsSync(join(launchDir, `${cmdEntry.instance_id}.ready.json`))) {
			try {
				const r = readJson<{ pid: number }>(join(launchDir, `${cmdEntry.instance_id}.ready.json`));
				if (r.pid === pWait.pid) break;
			} catch { /* wait */ }
		}
		await delay(25);
	}
	assert.equal(readJson<{ pid: number }>(join(launchDir, `${cmdEntry.instance_id}.ready.json`)).pid, pWait.pid);

	const cancelRes = await open()({
		action: "cancel_run",
		factory_id: factory.factory_id,
		input_id: launch.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		authority,
		confirm: async () => true,
	});
	assert.equal(cancelRes.cancelled, true);

	// Live runner must exit cleanly on its own (code 0, NOT SIGKILL) and write its own cancelled disposition.
	const exitInfo = await Promise.race([
		runnerExit,
		delay(5000).then(() => { throw new Error("Waiting command runner did not exit after factory cancel"); }),
	]);
	assert.equal(runnerExitedWithSigkill, false, "cancelFactoryRun must NEVER SIGKILL a live waiting command runner");
	assert.equal(exitInfo.signal, null);
	assert.equal(exitInfo.code, 0);
	const cmdDisp = parseDisposition(readJson(dispositionPath(launchDir, cmdEntry.instance_id)), { run_id: launch.task_id, instance_id: cmdEntry.instance_id });
	assert.equal(cmdDisp.state, "cancelled");
	assert.doesNotMatch(cmdDisp.reason, /orphaned command process group/);

	// Now settle the prep agent too so the whole run settles cleanly with zero operator clearance.
	await prepWorker.hooks.get("agent_settled")!({ aborted: true });
	const obs = open()({ action: "inspect", factory_id: factory.factory_id });
	const settlement = obs.attempts[0].settlement!;
	assert.equal(settlement.execution_settlement.state, "settled", settlement.execution_settlement.reason);
	assert.equal(settlement.outcome, "cancelled");
	assert.deepEqual(settlement.resume_risk, []);
	const settled = await open()({ action: "settle_run", factory_id: factory.factory_id, authority });
	assert.equal(settled.settled, true, settled.reason);
	const afterSettle = open()({ action: "inspect", factory_id: factory.factory_id });
	assert.equal(afterSettle.capacity.factory_slot, "free");
	assert.equal(afterSettle.capacity.checkout_slot, "free");

	// 2. Standalone direct cancel path: waiting live command runner is NOT SIGKILLed and does NOT record "stopped orphaned command process group".
	const standalone = await f.service.generate({
		topology: "graph",
		task: "Standalone cancel waiting command",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "upstream", persona: "first", sub_task: "Upstream" },
			{ kind: "command", node_id: "cmd_wait", depends_on: ["upstream"], command: process.execPath, args: ["-e", "process.exit(0)"] },
		],
	}, model);
	const sCmd = standalone.pane_manifest.find(e => e.node_id === "cmd_wait")!;
	rmSync(join(standalone.session_dir, `${sCmd.instance_id}.ready.json`), { force: true });
	const pStandalone = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(standalone.session_dir, `${sCmd.instance_id}.config.json`)], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pStandalone);
	let standaloneSigkill = false;
	const standaloneExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveExit => {
		pStandalone.once("exit", (code, signal) => {
			if (signal === "SIGKILL") standaloneSigkill = true;
			resolveExit({ code, signal });
		});
	});
	for (let i = 0; i < 80; i++) {
		if (existsSync(join(standalone.session_dir, `${sCmd.instance_id}.ready.json`))) {
			try {
				if (readJson<{ pid: number }>(join(standalone.session_dir, `${sCmd.instance_id}.ready.json`)).pid === pStandalone.pid) break;
			} catch { /* wait */ }
		}
		await delay(25);
	}
	const directCancel = await f.service.cancel(standalone.task_id, { reason: "stop waiting standalone", cwd: f.cwd });
	assert.ok(directCancel.cancelled.includes("cmd_wait"));
	const stExit = await Promise.race([
		standaloneExit,
		delay(5000).then(() => { throw new Error("Standalone waiting runner did not exit after cancel"); }),
	]);
	assert.equal(standaloneSigkill, false, "direct cancel must not SIGKILL live waiting runner");
	assert.equal(stExit.signal, null);
	const directDisp = parseDisposition(readJson(dispositionPath(standalone.session_dir, sCmd.instance_id)), { run_id: standalone.task_id, instance_id: sCmd.instance_id });
	assert.equal(directDisp.state, "cancelled");
	assert.equal(directDisp.reason, "stop waiting standalone");
});

test("N2: mixed review-loop + command-node v7 run finalizes, auto-cleans, manually cleans, and recovers transitions", async t => {
	const { finishReviewFinalizations, finalizePath, readFinalization } = await import("./review-loop.ts");
	const postMarker = join(tmpdir(), `cmd-after-review-${Date.now()}.txt`);
	t.after(() => rmSync(postMarker, { force: true }));

	// 1. E2E mixed review loop (agent build -> agent reviewer -> command node) with rejection, revision, approval, and auto-cleanup.
	const fAuto = await runFixture(t, {
		topology: "graph",
		task: "Mixed v7 review loop + command node",
		cleanup: "on_success",
		cleanup_settle_ms: 0,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build feature" },
			{
				node_id: "review",
				persona: "second",
				depends_on: ["build"],
				sub_task: "Review feature",
				output_contract: {
					required_fields: ["verdict"],
					properties: { verdict: { type: "string", enum: ["approve", "revise"] } },
				},
				decision: { field: "verdict", approve: "approve", reject: "revise", on_reject: "build", max_revisions: 2 },
			},
			{
				kind: "command",
				node_id: "package_cmd",
				depends_on: ["review"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(postMarker)}, "packaged"); console.log(JSON.stringify({ packaged: true }))`],
			},
		],
	});

	const build = fAuto.nodes.get("build")!;
	const review = fAuto.nodes.get("review")!;
	const pkg = fAuto.nodes.get("package_cmd")!;

	// Attempt 1: build -> review rejects -> revision to build.2 -> review.2 approves -> package_cmd runs
	await build.complete({ status: "success", summary: "Draft 1", detail: "v1" });
	await review.deliverNotification(build);
	await review.complete({ status: "success", summary: "Needs fixes", detail: "revise", outputs: { verdict: "revise" } });
	await build.deliverNotification(review);
	await build.complete({ status: "success", summary: "Draft 2", detail: "v2" });
	await review.deliverNotification(build);
	await review.complete({ status: "success", summary: "Approved", detail: "lgtm", outputs: { verdict: "approve" } });
	await pkg.deliverNotification(review);

	assert.equal(existsSync(postMarker), true, "command node downstream of approved review loop must run");
	const beforeClean = fAuto.status();
	assert.equal(beforeClean.manifest.version, COMMAND_VERSION);
	assert.equal(beforeClean.outcome.state, "succeeded");
	assert.equal(beforeClean.agents.find(a => a.node_id === "package_cmd")?.execution, "succeeded");

	// Auto-cleanup must succeed (NOT error / cleanup-incomplete due to v7 vs v6 mismatch).
	const afterAuto = await fAuto.service.statusWithCleanup(fAuto.run.task_id, fAuto.cwd);
	assert.equal(afterAuto.manifest.status, "cleaned", JSON.stringify(afterAuto.manifest.cleanup_errors));
	assert.deepEqual(afterAuto.manifest.cleanup_errors ?? [], []);

	// 2. Manual cleanup + interrupted transition recovery on a v7 mixed review-loop + command-node run.
	const fMan = await runFixture(t, {
		topology: "graph",
		task: "Mixed v7 manual cleanup and transition recovery",
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				node_id: "review",
				persona: "second",
				depends_on: ["build"],
				sub_task: "Review",
				output_contract: {
					required_fields: ["verdict"],
					properties: { verdict: { type: "string", enum: ["approve", "revise"] } },
				},
				decision: { field: "verdict", approve: "approve", reject: "revise", on_reject: "build", max_revisions: 1 },
			},
			{
				kind: "command",
				node_id: "after_cmd",
				depends_on: ["review"],
				command: process.execPath,
				args: ["-e", 'console.log(JSON.stringify({ ok: true }))'],
			},
		],
	});
	const mBuild = fMan.nodes.get("build")!;
	const mReview = fMan.nodes.get("review")!;
	const mCmd = fMan.nodes.get("after_cmd")!;
	await mBuild.complete({ status: "success", summary: "B1", detail: "ok" });
	await mReview.deliverNotification(mBuild);
	await mReview.complete({ status: "success", summary: "OK", detail: "ok", outputs: { verdict: "approve" } });
	await mCmd.deliverNotification(mReview);

	const loop = fMan.run.review_plan!.loops[0];
	// Simulate interrupted finalize.json publication (transition record exists, finalize.json missing) -> recovery + finishReviewFinalizations + cleanup must all accept v7!
	rmSync(finalizePath(fMan.run.session_dir, loop.reviewer), { force: true });
	rmSync(finalizePath(fMan.run.session_dir, loop.target), { force: true });
	const recovered = readFinalization(fMan.run.session_dir, fMan.run.task_id, loop, loop.reviewer, fMan.run.topology, fMan.run.manifest?.version ?? COMMAND_VERSION);
	assert.ok(recovered, "readFinalization must recover v7 transition finalization");
	assert.equal(recovered?.attempt_id, `${loop.reviewer}.1`);
	// Also test without passing version explicitly (manifest.json inspection fallback).
	assert.ok(readFinalization(fMan.run.session_dir, fMan.run.task_id, loop, loop.reviewer));
	assert.doesNotThrow(() => finishReviewFinalizations(fMan.run.session_dir, fMan.run.task_id, fMan.run.review_plan!));
	const cleanedMan = await fMan.service.cleanup(fMan.run.task_id, undefined, false, fMan.cwd);
	assert.equal(cleanedMan.status, "cleaned", JSON.stringify(cleanedMan.cleanup_errors));
});

test("R1: restarted runner with cancel record kills live orphan before recording cancelled and releasing ownership; unkillable orphan or corrupt ownership records needs_attention", async t => {
	const f = serviceFixture(t, []);
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const spawnedRunners: ReturnType<typeof spawn>[] = [];
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
		for (const p of spawnedRunners) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. Real runner spawns long-lived child -> SIGKILL runner -> writeCancelRecord -> verify ownership still held while orphan lives -> restart runner -> kills orphan, releases ownership, records cancelled.
	const r1PidFile = join(f.cwd, "r1-orphan.pid");
	const r1Run = await f.service.generate({
		topology: "graph",
		task: "R1 restart with cancel record and live orphan",
		cancel_grace_ms: 40,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "r1_cmd",
			write_paths: ["r1-owned.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(r1PidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
		}],
	});
	const r1Entry = r1Run.pane_manifest[0];
	const r1CfgPath = join(r1Run.session_dir, `${r1Entry.instance_id}.config.json`);
	rmSync(join(r1Run.session_dir, `${r1Entry.instance_id}.ready.json`), { force: true });
	const pR1 = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", r1CfgPath], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pR1);
	for (let i = 0; i < 80 && !existsSync(r1PidFile); i++) await delay(25);
	assert.equal(existsSync(r1PidFile), true);
	const r1OrphanPid = Number(readFileSync(r1PidFile, "utf8").trim());
	trackedPids.push(r1OrphanPid);
	assert.equal(pidAlive(r1OrphanPid), true);

	process.kill(pR1.pid!, "SIGKILL");
	await new Promise<void>(resolveExit => pR1.once("exit", () => resolveExit()));
	assert.equal(pidAlive(r1OrphanPid), true);

	writeCancelRecord(r1Run.session_dir, {
		identity: { run_id: r1Run.task_id, node_id: r1Entry.node_id, persona_name: r1Entry.persona_name, attempt_id: r1Entry.attempt_id, instance_id: r1Entry.instance_id },
		scope: "node",
		reason: "operator cancelled after runner crash",
		requestedAt: new Date().toISOString(),
		graceMs: 40,
	});
	// While orphan is still alive, conflicting writer must NOT be admitted.
	const contenderWhileAlive = evaluateOwnershipDependencies({
		sessionDir: r1Run.session_dir,
		taskId: r1Run.task_id,
		nodeId: "contender",
		personaName: "second",
		writePaths: ["r1-owned.txt"],
		waitingFor: [r1Entry.instance_id],
		topology: "graph",
		instanceId: "a2-contender",
		roster: [
			{
				instance_id: r1Entry.instance_id, node_id: r1Entry.node_id, persona_name: r1Entry.persona_name,
				kind: "command", command: r1Entry.command!, args: r1Entry.args ?? [], working_directory: r1Entry.working_directory!,
				write_paths: ["r1-owned.txt"], sub_task: "R1",
			},
			{ instance_id: "a2-contender", node_id: "contender", persona_name: "second", write_paths: ["r1-owned.txt"], sub_task: "Contend" },
		],
	});
	assert.equal(contenderWhileAlive.admitted, false, "ownership must NOT release while orphan command child is alive");

	const dR1Restart = createCommandDriver(r1CfgPath, { skipComsServer: true, pollMs: 10 });
	await dR1Restart.start();
	await dR1Restart.waitUntilSettled();
	for (let i = 0; i < 20 && pidAlive(r1OrphanPid); i++) await delay(25);
	assert.equal(pidAlive(r1OrphanPid), false, "restarted runner with cancel record MUST kill+verify live orphan before recording cancelled");
	const r1Disp = parseDisposition(readJson(dispositionPath(r1Run.session_dir, r1Entry.instance_id)), { run_id: r1Run.task_id, instance_id: r1Entry.instance_id });
	assert.equal(r1Disp.state, "cancelled");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(r1Run.session_dir, r1Entry.instance_id)), { run_id: r1Run.task_id, instance_id: r1Entry.instance_id }).state, "released");
	assert.equal(evaluateOwnershipDependencies({
		sessionDir: r1Run.session_dir,
		taskId: r1Run.task_id,
		nodeId: "contender",
		personaName: "second",
		writePaths: ["r1-owned.txt"],
		waitingFor: [r1Entry.instance_id],
		topology: "graph",
		instanceId: "a2-contender",
		roster: [
			{
				instance_id: r1Entry.instance_id, node_id: r1Entry.node_id, persona_name: r1Entry.persona_name,
				kind: "command", command: r1Entry.command!, args: r1Entry.args ?? [], working_directory: r1Entry.working_directory!,
				write_paths: ["r1-owned.txt"], sub_task: "R1",
			},
			{ instance_id: "a2-contender", node_id: "contender", persona_name: "second", write_paths: ["r1-owned.txt"], sub_task: "Contend" },
		],
	}).admitted, true);

	// 2. Unkillable/unverified orphan on restart with cancel record -> needs_attention (never cancelled) and ownership stays held.
	const r1FailPidFile = join(f.cwd, "r1-unkillable.pid");
	const r1FailRun = await f.service.generate({
		topology: "graph",
		task: "R1 unkillable orphan with cancel record",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "r1_unkill_cmd",
			write_paths: ["r1-unkill.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(r1FailPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
		}],
	});
	const r1fEntry = r1FailRun.pane_manifest[0];
	const r1fCfgPath = join(r1FailRun.session_dir, `${r1fEntry.instance_id}.config.json`);
	rmSync(join(r1FailRun.session_dir, `${r1fEntry.instance_id}.ready.json`), { force: true });
	const pR1f = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", r1fCfgPath], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pR1f);
	for (let i = 0; i < 80 && !existsSync(r1FailPidFile); i++) await delay(25);
	const r1fOrphanPid = Number(readFileSync(r1FailPidFile, "utf8").trim());
	trackedPids.push(r1fOrphanPid);
	process.kill(pR1f.pid!, "SIGKILL");
	await new Promise<void>(resolveExit => pR1f.once("exit", () => resolveExit()));
	writeCancelRecord(r1FailRun.session_dir, {
		identity: { run_id: r1FailRun.task_id, node_id: r1fEntry.node_id, persona_name: r1fEntry.persona_name, attempt_id: r1fEntry.attempt_id, instance_id: r1fEntry.instance_id },
		scope: "node",
		reason: "cancel unkillable",
		requestedAt: new Date().toISOString(),
		graceMs: 20,
	});
	const dR1Fail = createCommandDriver(r1fCfgPath, {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await dR1Fail.start();
	await dR1Fail.waitUntilSettled();
	const r1fDisp = parseDisposition(readJson(dispositionPath(r1FailRun.session_dir, r1fEntry.instance_id)), { run_id: r1FailRun.task_id, instance_id: r1fEntry.instance_id });
	assert.equal(r1fDisp.state, "needs_attention", "unverified orphan kill MUST record needs_attention, never cancelled");
	assert.match(r1fDisp.reason, /found live orphaned process group .* and could not confirm termination/);
	assert.equal(existsSync(join(r1FailRun.session_dir, `${r1fEntry.instance_id}.error.json`)), true);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(r1FailRun.session_dir, r1fEntry.instance_id)), { run_id: r1FailRun.task_id, instance_id: r1fEntry.instance_id }).state, "admitted");

	// 3. Corrupt ownership record on restart + cancel -> fails closed as needs_attention, never records cancelled.
	const r1CorruptOwn = await f.service.generate({
		topology: "graph",
		task: "R1 corrupt ownership on restart cancel",
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "r1_corrupt_own",
			write_paths: ["r1-corrupt.txt"],
			command: process.execPath,
			args: ["-e", "process.exit(0)"],
		}],
	});
	const r1cEntry = r1CorruptOwn.pane_manifest[0];
	writeFileSync(ownershipPath(r1CorruptOwn.session_dir, r1cEntry.instance_id), "{corrupt-ownership");
	writeCancelRecord(r1CorruptOwn.session_dir, {
		identity: { run_id: r1CorruptOwn.task_id, node_id: r1cEntry.node_id, persona_name: r1cEntry.persona_name, attempt_id: r1cEntry.attempt_id, instance_id: r1cEntry.instance_id },
		scope: "node",
		reason: "cancel corrupt own",
		requestedAt: new Date().toISOString(),
		graceMs: 20,
	});
	const dR1Corrupt = createCommandDriver(join(r1CorruptOwn.session_dir, `${r1cEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await dR1Corrupt.start();
	await dR1Corrupt.waitUntilSettled();
	const r1cDisp = parseDisposition(readJson(dispositionPath(r1CorruptOwn.session_dir, r1cEntry.instance_id)), { run_id: r1CorruptOwn.task_id, instance_id: r1cEntry.instance_id });
	assert.equal(r1cDisp.state, "needs_attention");
	assert.match(r1cDisp.reason, /Cannot release ownership record/);
});

test("Restart pgid guards: restarted root pgid, damaged pgid on restart, and unkillable orphan reason", async t => {
	const f = serviceFixture(t, ["first", "second"]);
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const spawnedRunners: ReturnType<typeof spawn>[] = [];
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
		for (const p of spawnedRunners) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. Restarted root runner while orphaned command is alive kills+verifies orphan, records needs_attention, holds ownership, never starts second copy.
	const orphanPidFile = join(f.cwd, "root-orphan.pid");
	const runCountFile = join(f.cwd, "root-run-count.txt");
	const runRootRestart = await f.service.generate({
		topology: "graph",
		task: "Restarted root runner kills orphan and fails closed",
		cancel_grace_ms: 40,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "root_cmd",
			write_paths: ["root-owned.txt"],
			command: process.execPath,
			args: ["-e", `
				const fs = require("node:fs");
				fs.appendFileSync(${JSON.stringify(runCountFile)}, "1\\n");
				fs.writeFileSync(${JSON.stringify(orphanPidFile)}, String(process.pid));
				setInterval(() => {}, 1000);
			`],
		}],
	});
	const rrEntry = runRootRestart.pane_manifest[0];
	const rrCfgPath = join(runRootRestart.session_dir, `${rrEntry.instance_id}.config.json`);
	rmSync(join(runRootRestart.session_dir, `${rrEntry.instance_id}.ready.json`), { force: true });
	const pRoot1 = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", rrCfgPath], { cwd: f.cwd, stdio: "ignore" });
	spawnedRunners.push(pRoot1);
	for (let i = 0; i < 80 && !existsSync(orphanPidFile); i++) await delay(50);
	assert.equal(existsSync(orphanPidFile), true);
	const orphanPid = Number(readFileSync(orphanPidFile, "utf8").trim());
	trackedPids.push(orphanPid);
	assert.equal(pidAlive(orphanPid), true);
	const originalPgRaw = readFileSync(commandProcessGroupPath(runRootRestart.session_dir, rrEntry.instance_id), "utf8");
	process.kill(pRoot1.pid!, "SIGKILL");
	await new Promise<void>(resolveExit => pRoot1.once("exit", () => resolveExit()));
	assert.equal(pidAlive(orphanPid), true);

	const dRoot2 = createCommandDriver(rrCfgPath, { skipComsServer: true, pollMs: 10 });
	await dRoot2.start();
	let rrTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			dRoot2.waitUntilSettled(),
			new Promise<never>((_, reject) => {
				rrTimer = setTimeout(() => reject(new Error("Restarted root runner with existing .pgid.json did not settle promptly as needs_attention")), 2000);
			}),
		]);
	} finally {
		if (rrTimer) clearTimeout(rrTimer);
	}
	for (let i = 0; i < 20 && pidAlive(orphanPid); i++) await delay(25);
	const rrDisp = parseDisposition(readJson(dispositionPath(runRootRestart.session_dir, rrEntry.instance_id)), { run_id: runRootRestart.task_id, instance_id: rrEntry.instance_id });
	assert.equal(pidAlive(orphanPid), false, `restarted root runner must kill+verify orphaned child pgid (disp=${JSON.stringify(rrDisp)})`);
	assert.equal(readFileSync(runCountFile, "utf8").trim(), "1", "restarted root runner must NOT spawn a second copy");
	assert.equal(readFileSync(commandProcessGroupPath(runRootRestart.session_dir, rrEntry.instance_id), "utf8"), originalPgRaw);
	assert.equal(rrDisp.state, "needs_attention");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(runRootRestart.session_dir, rrEntry.instance_id)), { run_id: runRootRestart.task_id, instance_id: rrEntry.instance_id }).state, "admitted");

	// 2. restart-pg-parse-skip: damaged .pgid.json on restart settles promptly as needs_attention and keeps ownership held.
	const badPgRun = await f.service.generate({
		topology: "graph",
		task: "Damaged pgid on restart fails closed",
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "bad_pg_cmd", write_paths: ["badpg.txt"], command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const badPgEntry = badPgRun.pane_manifest[0];
	atomicJson(ownershipPath(badPgRun.session_dir, badPgEntry.instance_id), ownershipRecord({
		identity: { run_id: badPgRun.task_id, node_id: badPgEntry.node_id, persona_name: badPgEntry.persona_name, attempt_id: badPgEntry.attempt_id!, instance_id: badPgEntry.instance_id },
		write_paths: ["badpg.txt"], state: "admitted",
	}));
	writeFileSync(commandProcessGroupPath(badPgRun.session_dir, badPgEntry.instance_id), "{corrupt-pgid");
	const dBadPg = createCommandDriver(join(badPgRun.session_dir, `${badPgEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await dBadPg.start();
	let badPgTimer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			dBadPg.waitUntilSettled(),
			new Promise<never>((_, reject) => {
				badPgTimer = setTimeout(() => reject(new Error("Restarted runner with damaged .pgid.json did not settle promptly as needs_attention")), 2000);
			}),
		]);
	} finally {
		if (badPgTimer) clearTimeout(badPgTimer);
	}
	const badPgDisp = parseDisposition(readJson(dispositionPath(badPgRun.session_dir, badPgEntry.instance_id)), { run_id: badPgRun.task_id, instance_id: badPgEntry.instance_id });
	assert.equal(badPgDisp.state, "needs_attention");
	assert.match(badPgDisp.reason, /unusable process group record on restart/);
	assert.equal(existsSync(join(badPgRun.session_dir, `${badPgEntry.instance_id}.error.json`)), true);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(badPgRun.session_dir, badPgEntry.instance_id)), { run_id: badPgRun.task_id, instance_id: badPgEntry.instance_id }).state, "admitted");

	// 3. restart-pg-killfail-ok: unkillable orphan on restart (no cancel record) asserts exact needs_attention reason.
	const ukRun = await f.service.generate({
		topology: "graph",
		task: "Unkillable orphan on restart asserts reason",
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "uk_cmd", write_paths: ["uk.txt"], command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const ukEntry = ukRun.pane_manifest[0];
	atomicJson(ownershipPath(ukRun.session_dir, ukEntry.instance_id), ownershipRecord({
		identity: { run_id: ukRun.task_id, node_id: ukEntry.node_id, persona_name: ukEntry.persona_name, attempt_id: ukEntry.attempt_id!, instance_id: ukEntry.instance_id },
		write_paths: ["uk.txt"], state: "admitted",
	}));
	atomicJson(commandProcessGroupPath(ukRun.session_dir, ukEntry.instance_id), {
		version: 1,
		identity: { run_id: ukRun.task_id, node_id: ukEntry.node_id, persona_name: ukEntry.persona_name, attempt_id: ukEntry.attempt_id!, instance_id: ukEntry.instance_id },
		pgid: 999991,
		started_at: new Date().toISOString(),
	});
	const dUk = createCommandDriver(join(ukRun.session_dir, `${ukEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await dUk.start();
	await dUk.waitUntilSettled();
	const ukDisp = parseDisposition(readJson(dispositionPath(ukRun.session_dir, ukEntry.instance_id)), { run_id: ukRun.task_id, instance_id: ukEntry.instance_id });
	assert.equal(ukDisp.state, "needs_attention");
	assert.match(ukDisp.reason, /found live orphaned process group 999991 and could not confirm termination/);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(ukRun.session_dir, ukEntry.instance_id)), { run_id: ukRun.task_id, instance_id: ukEntry.instance_id }).state, "admitted");
});

test("pgid write fail-closed kills child immediately with SIGKILL (grace 0)", async t => {
	const f = serviceFixture(t, []);
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});
	const pgFailMarker = join(f.cwd, "pgfail-ran.txt");
	const pgFailPidFile = join(f.cwd, "pgfail-child.pid");
	const pgFailRun = await f.service.generate({
		topology: "graph",
		task: "pgid write failure fails closed with immediate kill",
		cancel_grace_ms: 1000,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "pg_fail_cmd",
			write_paths: ["pgfail.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(pgFailPidFile)}, String(process.pid)); setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(pgFailMarker)}, "ran"); }, 500);`],
		}],
	});
	const pgfEntry = pgFailRun.pane_manifest[0];
	const dPgFail = createCommandDriver(join(pgFailRun.session_dir, `${pgfEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		writeProcessGroup: () => { throw new Error("simulated EIO writing pgid"); },
	});
	await dPgFail.start();
	const t0 = Date.now();
	await dPgFail.beforeStart();
	await dPgFail.waitUntilSettled();
	const elapsed = Date.now() - t0;
	if (existsSync(pgFailPidFile)) trackedPids.push(Number(readFileSync(pgFailPidFile, "utf8").trim()));
	assert.ok(elapsed < 500, `pgid write failure must kill child immediately (grace 0), took ${elapsed}ms`);
	assert.equal(existsSync(pgFailMarker), false, "child must be killed immediately when .pgid.json write fails");
	const disp = parseDisposition(readJson(dispositionPath(pgFailRun.session_dir, pgfEntry.instance_id)), { run_id: pgFailRun.task_id, instance_id: pgfEntry.instance_id });
	assert.equal(disp.state, "needs_attention");
	assert.equal(disp.command_evidence?.signal, "SIGKILL");
	assert.equal(existsSync(join(pgFailRun.session_dir, `${pgfEntry.instance_id}.error.json`)), true);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(pgFailRun.session_dir, pgfEntry.instance_id)), { run_id: pgFailRun.task_id, instance_id: pgfEntry.instance_id }).state, "admitted");
});

test("B1-abort: restarted runner with both release.json and abort.json does not run command and settles as needs_attention", async t => {
	const f = serviceFixture(t, []);
	const abortMarker = join(f.cwd, "abort-must-not-run.txt");
	const abortRun = await f.service.generate({
		topology: "graph",
		task: "Released run with abort.json refuses command on restart",
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "abort_root_cmd",
			write_paths: ["abort-owned.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(abortMarker)}, "ran");`],
		}],
	});
	const abortEntry = abortRun.pane_manifest[0];
	atomicJson(join(abortRun.session_dir, "abort.json"), { task_id: abortRun.task_id, token: abortRun.token, error: "Run cleaned up" });
	const dAbort = createCommandDriver(join(abortRun.session_dir, `${abortEntry.instance_id}.config.json`), { skipComsServer: false, pollMs: 10 });
	await dAbort.start();
	await dAbort.waitUntilSettled();
	assert.equal(existsSync(abortMarker), false, "command must NOT run when abort.json is present alongside release.json");
	assert.equal(existsSync(join(abortRun.session_dir, `${abortEntry.instance_id}.error.json`)), true);
	const st = f.service.status(abortRun.task_id, f.cwd);
	assert.equal(st.agents[0].execution, "needs_attention");
	assert.match(st.agents[0].execution_reason ?? "", /Dispatcher aborted/);
});

test("stop-race-order: force_close kills live runner before reading/killing pgid", async t => {
	const f = serviceFixture(t, []);
	const spawned: ReturnType<typeof spawn>[] = [];
	const tracked: number[] = [];
	t.after(() => {
		for (const pid of tracked) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
		for (const p of spawned) {
			try { if (p.pid) process.kill(p.pid, "SIGCONT"); } catch { /* ignore */ }
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// Spawn a detached SIGTERM-ignoring child recorded in .pgid.json (so killProcessGroup takes ~200ms grace),
	// and a live runner process (ready.pid) that would create sneakyMarker after 40ms if not SIGKILLed first.
	const sneakyMarker = join(f.cwd, "sneaky-spawned.txt");
	const runRace = await f.service.generate({
		topology: "graph",
		task: "stop-race-order kills live runner first",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "race_cmd",
			write_paths: ["race.txt"],
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000);"],
		}],
	});
	const raceEntry = runRace.pane_manifest[0];
	const childProc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { detached: true, stdio: "ignore" });
	spawned.push(childProc);
	tracked.push(childProc.pid!);
	const runnerProc = spawn(process.execPath, ["-e", `setTimeout(() => { require("node:fs").writeFileSync(${JSON.stringify(sneakyMarker)}, "late"); }, 40); setInterval(() => {}, 1000);`], { detached: true, stdio: "ignore" });
	spawned.push(runnerProc);
	tracked.push(runnerProc.pid!);

	const readyPathFile = join(runRace.session_dir, `${raceEntry.instance_id}.ready.json`);
	const prevReady = readJson<Record<string, unknown>>(readyPathFile);
	atomicJson(readyPathFile, { ...prevReady, pid: runnerProc.pid!, start_time: processStartTime(runnerProc.pid!) });
	atomicJson(commandProcessGroupPath(runRace.session_dir, raceEntry.instance_id), {
		version: 1,
		identity: { run_id: runRace.task_id, node_id: raceEntry.node_id, persona_name: raceEntry.persona_name, attempt_id: raceEntry.attempt_id!, instance_id: raceEntry.instance_id },
		pgid: childProc.pid!,
		...(processStartTime(childProc.pid!) ? { start_time: processStartTime(childProc.pid!) } : {}),
		started_at: new Date().toISOString(),
	});
	atomicJson(join(runRace.session_dir, `${raceEntry.instance_id}.progress.json`), {
		token: runRace.token, instance_id: raceEntry.instance_id, attempt_id: raceEntry.attempt_id, state: "working", updated_at: Date.now(),
	});

	const c1 = await f.service.cancel(runRace.task_id, { reason: "stop race", grace_ms: 20, cwd: f.cwd });
	assert.equal(c1.cancelling.length, 1);
	await delay(30);
	const c2 = await f.service.cancel(runRace.task_id, { reason: "force race", grace_ms: 200, force_close: true, cwd: f.cwd });
	assert.ok(c2.cancelled.includes("race_cmd"));
	assert.equal(pidAlive(runnerProc.pid!), false, "force_close MUST kill live runner pid in stopCommandProcessGroup");
	assert.equal(pidAlive(childProc.pid!), false, "force_close MUST kill child process group");
	assert.equal(existsSync(sneakyMarker), false, "runner MUST be killed BEFORE reading/waiting on .pgid.json");
});

test("Root start() and beforeStart() catch errors and settle promptly as needs_attention", async t => {
	const f = serviceFixture(t, []);

	// 1. exec-catch-rethrow (startRoot with skipComsServer: false)
	const goneDir1 = join(f.cwd, "gone-wd-1");
	mkdirSync(goneDir1, { recursive: true });
	const goneRun1 = await f.service.generate({
		topology: "graph",
		task: "exec-catch-rethrow startRoot",
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "gone_cmd_1", working_directory: "gone-wd-1", command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const goneEntry1 = goneRun1.pane_manifest[0];
	rmSync(goneDir1, { recursive: true, force: true });
	const dGone1 = createCommandDriver(join(goneRun1.session_dir, `${goneEntry1.instance_id}.config.json`), { skipComsServer: false, pollMs: 10 });
	await dGone1.start();
	await Promise.race([
		dGone1.waitUntilSettled(),
		delay(2000).then(() => { throw new Error("Root command startRoot error was not caught and settled as needs_attention"); }),
	]);
	assert.equal(parseDisposition(readJson(dispositionPath(goneRun1.session_dir, goneEntry1.instance_id)), { run_id: goneRun1.task_id, instance_id: goneEntry1.instance_id }).state, "needs_attention");
	assert.equal(existsSync(join(goneRun1.session_dir, `${goneEntry1.instance_id}.error.json`)), true);

	// 2. exec-catch-rethrow-beforeStart (skipComsServer: true, error thrown during beforeStart)
	const goneDir2 = join(f.cwd, "gone-wd-2");
	mkdirSync(goneDir2, { recursive: true });
	const goneRun2 = await f.service.generate({
		topology: "graph",
		task: "exec-catch-rethrow beforeStart",
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "gone_cmd_2", working_directory: "gone-wd-2", command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const goneEntry2 = goneRun2.pane_manifest[0];
	const dGone2 = createCommandDriver(join(goneRun2.session_dir, `${goneEntry2.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await dGone2.start();
	rmSync(goneDir2, { recursive: true, force: true });
	await dGone2.beforeStart();
	await Promise.race([
		dGone2.waitUntilSettled(),
		delay(2000).then(() => { throw new Error("Root command beforeStart error was not caught and settled as needs_attention"); }),
	]);
	assert.equal(parseDisposition(readJson(dispositionPath(goneRun2.session_dir, goneEntry2.instance_id)), { run_id: goneRun2.task_id, instance_id: goneEntry2.instance_id }).state, "needs_attention");
	assert.equal(existsSync(join(goneRun2.session_dir, `${goneEntry2.instance_id}.error.json`)), true);
});

test("Env PWD/SSL_CERT allowlist and surviving mutant negative guards", async t => {
	const f = serviceFixture(t, ["first"]);
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. Env allowlist: PWD equals working_directory, SSL_CERT_FILE/SSL_CERT_DIR allowed, SSL_CERT_OTHER blocked.
	const subWd = join(f.cwd, "sub-wd");
	mkdirSync(subWd, { recursive: true });
	const prevSslFile = process.env.SSL_CERT_FILE;
	const prevSslDir = process.env.SSL_CERT_DIR;
	const prevSslOther = process.env.SSL_CERT_OTHER;
	process.env.SSL_CERT_FILE = "/tmp/ca.pem";
	process.env.SSL_CERT_DIR = "/tmp/certs";
	process.env.SSL_CERT_OTHER = "should-not-pass";
	try {
		const filtered = buildCommandEnv(process.env);
		assert.equal(filtered.SSL_CERT_FILE, "/tmp/ca.pem");
		assert.equal(filtered.SSL_CERT_DIR, "/tmp/certs");
		assert.equal(filtered.SSL_CERT_OTHER, undefined);
		const pwdRun = await f.service.generate({
			topology: "graph",
			task: "Check PWD and SSL_CERT allowlist",
			project_cwd: f.cwd,
			agents: [{
				kind: "command",
				node_id: "pwd_cmd",
				working_directory: "sub-wd",
				command: process.execPath,
				args: ["-e", "console.log(JSON.stringify({ pwd: process.env.PWD, cwd: process.cwd(), certFile: process.env.SSL_CERT_FILE ?? null, certOther: process.env.SSL_CERT_OTHER ?? null }))"],
			}],
		});
		const pwdEntry = pwdRun.pane_manifest[0];
		const dPwd = createCommandDriver(join(pwdRun.session_dir, `${pwdEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
		await dPwd.start();
		await dPwd.beforeStart();
		await dPwd.waitUntilSettled();
		const pwdOut = parseCompletion(readJson(resultPath(pwdRun.session_dir, pwdEntry.instance_id)), { run_id: pwdRun.task_id, instance_id: pwdEntry.instance_id, kind: "command", command: pwdEntry.command, args: pwdEntry.args, working_directory: pwdEntry.working_directory, version: COMMAND_VERSION }).result.outputs;
		assert.deepEqual(pwdOut, { pwd: realpathSync(subWd), cwd: realpathSync(subWd), certFile: "/tmp/ca.pem", certOther: null });
	} finally {
		if (prevSslFile === undefined) delete process.env.SSL_CERT_FILE; else process.env.SSL_CERT_FILE = prevSslFile;
		if (prevSslDir === undefined) delete process.env.SSL_CERT_DIR; else process.env.SSL_CERT_DIR = prevSslDir;
		if (prevSslOther === undefined) delete process.env.SSL_CERT_OTHER; else process.env.SSL_CERT_OTHER = prevSslOther;
	}

	// 2. forceclose-kill-resultbranch (lifecycle.ts:4658): force_close: true on command node with existing cancelled disposition & corrupt .pgid.json fails closed.
	const fcDispRun = await f.service.generate({
		topology: "graph",
		task: "forceclose-kill-resultbranch guard",
		cancel_grace_ms: 10,
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "fc_res_cmd", command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const fcResEntry = fcDispRun.pane_manifest[0];
	await f.service.cancel(fcDispRun.task_id, { reason: "initial", grace_ms: 10, cwd: f.cwd });
	await delay(30);
	writeFileSync(commandProcessGroupPath(fcDispRun.session_dir, fcResEntry.instance_id), "{corrupt-pgid");
	const fcResCancel = await f.service.cancel(fcDispRun.task_id, { reason: "force after disp", grace_ms: 10, force_close: true, cwd: f.cwd });
	assert.ok((fcResCancel.record_errors ?? []).some(e => e.includes("unusable process group record")), JSON.stringify(fcResCancel));
	assert.deepEqual(fcResCancel.already_settled, []);

	// 3. killfail-as-cancelled (command-runner.ts:727): unverified kill on cancel must record needs_attention, NOT cancelled, and keep ownership held.
	const kfPidFile = join(f.cwd, "kf-child.pid");
	const kfRun = await f.service.generate({
		topology: "graph",
		task: "killfail-as-cancelled",
		cancel_grace_ms: 10,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "kf_cmd",
			write_paths: ["kf.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(kfPidFile)}, String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`],
		}],
	});
	const kfEntry = kfRun.pane_manifest[0];
	const dKf = createCommandDriver(join(kfRun.session_dir, `${kfEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await dKf.start();
	const kfStartPromise = dKf.beforeStart();
	for (let i = 0; i < 80 && !existsSync(kfPidFile); i++) await delay(25);
	trackedPids.push(Number(readFileSync(kfPidFile, "utf8").trim()));
	writeCancelRecord(kfRun.session_dir, {
		identity: { run_id: kfRun.task_id, node_id: kfEntry.node_id, persona_name: kfEntry.persona_name, attempt_id: kfEntry.attempt_id, instance_id: kfEntry.instance_id },
		scope: "node",
		reason: "cancel unverified",
		requestedAt: new Date().toISOString(),
		graceMs: 10,
	});
	await kfStartPromise;
	await dKf.waitUntilSettled();
	const kfDisp = parseDisposition(readJson(dispositionPath(kfRun.session_dir, kfEntry.instance_id)), { run_id: kfRun.task_id, instance_id: kfEntry.instance_id });
	assert.equal(kfDisp.state, "needs_attention", "unverified kill on cancel MUST record needs_attention, never cancelled");
	assert.equal(kfDisp.command_evidence?.process_group_killed, undefined);
	assert.match(kfDisp.command_evidence?.termination_error ?? "", /could not be confirmed/);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(kfRun.session_dir, kfEntry.instance_id)), { run_id: kfRun.task_id, instance_id: kfEntry.instance_id }).state, "admitted");
	// Stop the surviving process group before the next independent command runs on the same checkout.
	const kfPid = Number(readFileSync(kfPidFile, "utf8").trim());
	try { process.kill(-kfPid, "SIGKILL"); } catch { /* ignore */ }
	try { process.kill(kfPid, "SIGKILL"); } catch { /* ignore */ }
	await delay(50);

	// 4. fake-sigkill (:657) & missing-exit-observation (:697).
	const noSigPidFile = join(f.cwd, "nosig-child.pid");
	const noSigRun = await f.service.generate({
		topology: "graph",
		task: "fake-sigkill and missing-exit-observation",
		task_timeout_ms: 100,
		cancel_grace_ms: 10,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "nosig_cmd",
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(noSigPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
		}],
	});
	const nsEntry = noSigRun.pane_manifest[0];
	const dNoSig = createCommandDriver(join(noSigRun.session_dir, `${nsEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => false,
	});
	await dNoSig.start();
	await dNoSig.beforeStart();
	await dNoSig.waitUntilSettled();
	if (existsSync(noSigPidFile)) trackedPids.push(Number(readFileSync(noSigPidFile, "utf8").trim()));
	const nsRes = parseCompletion(readJson(resultPath(noSigRun.session_dir, nsEntry.instance_id)), { run_id: noSigRun.task_id, instance_id: nsEntry.instance_id, kind: "command", command: nsEntry.command, args: nsEntry.args, working_directory: nsEntry.working_directory, version: COMMAND_VERSION });
	assert.equal(nsRes.result.status, "failure");
	assert.equal(nsRes.result.command_evidence?.signal, null, "must never fabricate SIGKILL when exit is unobserved");
	assert.equal(nsRes.result.command_evidence?.exit_code, null);
	assert.equal(nsRes.result.command_evidence?.termination_error, "command exited without exit code or signal observation");

	// 5. termination-error-success (parseCompletion).
	const badSuccessEvidence = {
		version: 1, command: "echo", args: [], working_directory: f.cwd, exit_code: 0, signal: null,
		started_at: new Date().toISOString(), finished_at: new Date().toISOString(), duration_ms: 1,
		termination_error: "termination unconfirmed", stdout_bytes: 0, stderr_bytes: 0,
	};
	for (const kindOpt of ["command", undefined] as const) {
		assert.throws(() => parseCompletion({
			version: COMMAND_VERSION,
			identity: { run_id: "r1", node_id: "n1", persona_name: "n1", attempt_id: "a1", instance_id: "i1" },
			result: { agent_name: "n1", node_id: "n1", status: "success", summary: "ok", detail: "ok", command_evidence: badSuccessEvidence },
			delivery: "not_required",
			completed_at: new Date().toISOString(),
		}, { run_id: "r1", instance_id: "i1", ...(kindOpt ? { kind: kindOpt } : {}) }), /contradicts claimed success/);
	}

	// 6. shutdown-needs-attention (command-runner.ts:1393).
	const sdPidFile = join(f.cwd, "sd-child.pid");
	const sdRun = await f.service.generate({
		topology: "graph",
		task: "shutdown-needs-attention",
		cancel_grace_ms: 10,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "sd_cmd",
			write_paths: ["sd.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(sdPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
		}],
	});
	const sdEntry = sdRun.pane_manifest[0];
	const dSd = createCommandDriver(join(sdRun.session_dir, `${sdEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
	});
	await dSd.start();
	const sdRunPromise = dSd.beforeStart();
	for (let i = 0; i < 80 && !dSd.getActivePgid(); i++) await delay(25);
	trackedPids.push(dSd.getActivePgid()!);
	await dSd.shutdown("quit");
	assert.equal(parseDisposition(readJson(dispositionPath(sdRun.session_dir, sdEntry.instance_id)), { run_id: sdRun.task_id, instance_id: sdEntry.instance_id }).state, "needs_attention");
	assert.equal(existsSync(join(sdRun.session_dir, `${sdEntry.instance_id}.error.json`)), true);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(sdRun.session_dir, sdEntry.instance_id)), { run_id: sdRun.task_id, instance_id: sdEntry.instance_id }).state, "admitted");
	try { process.kill(-dSd.getActivePgid()!, "SIGKILL"); } catch { /* ignore */ }
	await sdRunPromise;

	// 7. outcome-claim-damaged-cancel (command-runner.ts:787).
	const ocRun = await f.service.generate({
		topology: "graph",
		task: "outcome-claim-damaged-cancel",
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "oc_cmd", write_paths: ["oc.txt"], command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const ocEntry = ocRun.pane_manifest[0];
	const { claimOutcome } = await import("./cancellation.ts");
	const dOc = createCommandDriver(join(ocRun.session_dir, `${ocEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		beforeOutcomeClaim: () => {
			claimOutcome(ocRun.session_dir, { run_id: ocRun.task_id, node_id: ocEntry.node_id, persona_name: ocEntry.persona_name, attempt_id: ocEntry.attempt_id, instance_id: ocEntry.instance_id }, "cancelled", new Date().toISOString(), ocEntry.instance_id);
			writeFileSync(join(ocRun.session_dir, `${ocEntry.instance_id}.cancel.json`), "{corrupt-cancel");
		},
	});
	await dOc.start();
	await dOc.beforeStart();
	await dOc.waitUntilSettled();
	assert.equal(parseDisposition(readJson(dispositionPath(ocRun.session_dir, ocEntry.instance_id)), { run_id: ocRun.task_id, instance_id: ocEntry.instance_id }).state, "needs_attention");
	assert.equal(existsSync(join(ocRun.session_dir, `${ocEntry.instance_id}.error.json`)), true);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(ocRun.session_dir, ocEntry.instance_id)), { run_id: ocRun.task_id, instance_id: ocEntry.instance_id }).state, "admitted");

	// 8. post-commit-pending/no-catch (command-runner.ts:892-904).
	const pcRun = await f.service.generate({
		topology: "graph",
		task: "post-commit-pending catch",
		project_cwd: f.cwd,
		agents: [{ kind: "command", node_id: "pc_cmd", write_paths: ["pc.txt"], command: process.execPath, args: ["-e", "process.exit(0)"] }],
	});
	const pcEntry = pcRun.pane_manifest[0];
	writeFileSync(join(pcRun.session_dir, "upstream-index.json"), "{corrupt-upstream-index");
	const dPc = createCommandDriver(join(pcRun.session_dir, `${pcEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await dPc.start();
	await dPc.beforeStart();
	await dPc.waitUntilSettled();
	const pcRes = readJson<{ delivery: string; delivery_error?: string }>(resultPath(pcRun.session_dir, pcEntry.instance_id));
	assert.equal(pcRes.delivery, "failed");
	assert.match(pcRes.delivery_error ?? "", /Post-completion settlement failed/);
	assert.equal(existsSync(join(pcRun.session_dir, `${pcEntry.instance_id}.error.json`)), true);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(pcRun.session_dir, pcEntry.instance_id)), { run_id: pcRun.task_id, instance_id: pcEntry.instance_id }).state, "released");

	// 9. v7-manifest-requires-command (:973), v7-config-requires-command (:1034), roster-kind-fields (:1029).
	const agentGraph = await f.service.generate({
		topology: "graph",
		task: "Agent graph baseline",
		project_cwd: f.cwd,
		agents: [{ node_id: "a_only", persona: "first", sub_task: "Work" }],
	}, model);
	const agentManifest = readJson<BootstrapManifest>(join(agentGraph.session_dir, "manifest.json"));
	const agentConfig = readJson<WorkerConfig>(join(agentGraph.session_dir, `${agentGraph.pane_manifest[0].instance_id}.config.json`));
	assert.throws(() => parseManifest({ ...agentManifest, version: COMMAND_VERSION }, agentGraph.task_id), /requires at least one command node/);
	assert.throws(() => parseWorkerConfig({ ...agentConfig, version: COMMAND_VERSION }), /requires a command node/);
	assert.throws(() => parseWorkerConfig({
		...agentConfig,
		version: COMMAND_VERSION,
		roster: [{ instance_id: "i-cmd", node_id: "n-cmd", persona_name: "first", kind: "agent", command: "echo", sub_task: "Bad" }],
	}), /cannot carry command-only field command/);
	assert.throws(() => parseWorkerConfig({
		...agentConfig,
		roster: [{ instance_id: "i-cmd", node_id: "n-cmd", persona_name: "first", kind: "command", command: "echo", sub_task: "Bad" }],
	}), /require record version/);
});

test("Launcher Node resolution: non-node execPath uses real node on PATH and runs end-to-end via /bin/sh", async t => {
	const root = join(tmpdir(), `cmd-node-launcher-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(root, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const cwd = join(root, "project");
	const home = join(root, "home");
	const stateDir = join(root, "state");
	const runtimeBin = join(root, "runtime-bin");
	const pathBin = join(root, "path-bin");
	const nodeBin = join(root, "node-bin");
	for (const dir of [join(cwd, ".pi"), join(cwd, "extensions"), home, stateDir, runtimeBin, pathBin, nodeBin]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");

	// Fake pi binary that rejects unknown flags like --experimental-strip-types and --bootstrap-worker-config
	const fakePiPath = join(runtimeBin, "pi");
	const fakePiInvoked = join(root, "fake-pi-invoked");
	writeFileSync(fakePiPath, `#!/bin/sh
printf 'invoked:%s\\n' "$*" >> ${JSON.stringify(fakePiInvoked)}
for arg in "$@"; do
	case "$arg" in
		--experimental-strip-types|--bootstrap-worker-config)
			echo "Error: Unknown options: --experimental-strip-types, --bootstrap-worker-config" >&2
			exit 1
			;;
	esac
done
exit 0
`, { mode: 0o700 });

	// Real node symlinked into nodeBin (separate from pathBin where pi & herdr live)
	const realNodeSymlink = join(nodeBin, "node");
	symlinkSync(process.execPath, realNodeSymlink);
	writeFileSync(join(pathBin, "pi"), `#!/bin/sh\nexec ${JSON.stringify(fakePiPath)} "$@"\n`, { mode: 0o700 });
	writeFileSync(join(pathBin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const spawnedChildren: ReturnType<typeof spawn>[] = [];
	t.after(() => {
		for (const p of spawnedChildren) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	const exec = async (_command: string, args: string[]): Promise<ExecResult> => {
		const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
		if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
		if (args[0] === "tab" && args[1] === "create") {
			seq++;
			const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
			tabs.push(tab);
			return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
		}
		if (args[0] === "pane" && args[1] === "run") {
			// Actually execute the submitted /bin/sh launcher command in a child process!
			const shellCmd = args[3];
			const child = spawn("/bin/sh", ["-c", shellCmd], {
				cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, PATH: `${pathBin}:${nodeBin}` },
			});
			spawnedChildren.push(child);
			return ok();
		}
		if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
		if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
		if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
		if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") return ok();
		throw new Error(`Unexpected herdr command: ${args.join(" ")}`);
	};

	const service = new BootstrapService({
		exec,
		extensionDir,
		stateDir,
		home,
		pollMs: 10,
		execPath: fakePiPath,
		env: { PATH: `${pathBin}:${nodeBin}`, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	} as any);

	const marker = join(cwd, "ran-via-launcher.txt");
	const run = await service.generate({
		topology: "graph",
		task: "Run command node via generated .sh launcher",
		project_cwd: cwd,
		ready_timeout_ms: 5000,
		cleanup: "manual",
		agents: [
			{
				kind: "command",
				node_id: "check_readme",
				command: realNodeSymlink,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); console.log(JSON.stringify({ ok: true }));`],
			},
		],
	});

	assert.equal(run.status, "applied");
	const entry = run.pane_manifest[0];
	const launcherText = readFileSync(join(run.session_dir, `${entry.instance_id}.sh`), "utf8");
	assert.equal(launcherText.includes(fakePiPath), false, `launcher must not exec non-node execPath (${fakePiPath}):\n${launcherText}`);
	assert.match(launcherText, new RegExp(`exec '${realNodeSymlink.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' '--experimental-strip-types'`));
	assert.equal(existsSync(fakePiInvoked), false, "non-node execPath must not even be invoked when basename is not node/nodejs");

	// Wait for the real command-runner process launched by /bin/sh to finish
	for (let i = 0; i < 100; i++) {
		const st = service.status(run.task_id, cwd);
		if (st.agents[0]?.execution === "succeeded") break;
		await delay(50);
	}
	const finalStatus = service.status(run.task_id, cwd);
	assert.equal(finalStatus.outcome.state, "succeeded");
	assert.equal(readFileSync(marker, "utf8"), "ran");
	const rep = await service.report(run.task_id, undefined, true, buildMarkdownReport, cwd);
	assert.deepEqual(rep.results[0]?.outputs, { ok: true });
});

test("Launcher Node resolution guards: planning/readiness diagnostics, BOOTSTRAP_NODE override/rejection, stubbed-node fallback, and caching", async t => {
	const root = join(tmpdir(), `cmd-node-guards-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(root, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const cwd = join(root, "project");
	const home = join(root, "home");
	const emptyBin = join(root, "empty-bin");
	const badPathBin = join(root, "bad-path-bin");
	const silentPathBin = join(root, "silent-path-bin");
	const fakeNodeExecDir = join(root, "fake-node-exec");
	const overrideDir = join(root, "override-dir");
	for (const dir of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), home, emptyBin, badPathBin, silentPathBin, fakeNodeExecDir, overrideDir]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeFileSync(join(cwd, ".pi", "agents", "first.md"), "---\nname: first\ntools: read\n---\nAgent first\n");

	const fakePiPath = join(root, "fake-pi");
	writeFileSync(fakePiPath, `#!/bin/sh
echo "Error: Unknown options: $*" >&2
exit 1
`, { mode: 0o700 });
	const silentScript = join(root, "silent-bin");
	writeFileSync(silentScript, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	const oldNodeScript = join(root, "old-node");
	writeFileSync(oldNodeScript, "#!/bin/sh\necho 'v20.11.0'\n", { mode: 0o700 });
	const node24Script = join(root, "node-24");
	writeFileSync(node24Script, "#!/bin/sh\necho 'v24.11.0'\n", { mode: 0o700 });
	const badNodeInPath = join(badPathBin, "node");
	writeFileSync(badNodeInPath, "#!/bin/sh\necho 'bad option: --experimental-strip-types' >&2\nexit 9\n", { mode: 0o700 });
	writeFileSync(join(silentPathBin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

	for (const dir of [emptyBin, badPathBin, silentPathBin]) {
		writeFileSync(join(dir, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(dir, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	}

	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	let herdrCalls = 0;
	const spawnedChildren: ReturnType<typeof spawn>[] = [];
	t.after(() => {
		for (const p of spawnedChildren) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	const makeExec = (runEnvPath: string) => async (_command: string, args: string[]): Promise<ExecResult> => {
		herdrCalls++;
		const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
		if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
		if (args[0] === "tab" && args[1] === "create") {
			seq++;
			const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
			tabs.push(tab);
			return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
		}
		if (args[0] === "pane" && args[1] === "run") {
			const child = spawn("/bin/sh", ["-c", args[3]], {
				cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, PATH: runEnvPath },
			});
			spawnedChildren.push(child);
			return ok();
		}
		if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
		if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
		if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
		if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") return ok();
		throw new Error(`Unexpected herdr command: ${args.join(" ")}`);
	};

	const cmdReq = {
		topology: "graph" as const,
		task: "Guard command node",
		project_cwd: cwd,
		cleanup: "manual" as const,
		agents: [{ kind: "command" as const, node_id: "cmd_guard", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] }],
	};

	// 1. No usable node anywhere (non-node execPath + no node on PATH): plan, prepareDefinition, and generate all fail closed before touching Herdr or sessions
	const noNodeSvc = new BootstrapService({
		exec: makeExec(emptyBin),
		extensionDir,
		stateDir: join(root, "state-none"),
		home,
		pollMs: 10,
		execPath: fakePiPath,
		env: { PATH: emptyBin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	assert.throws(
		() => noNodeSvc.plan(cmdReq),
		(err: Error) => err.message.includes("Required Node binary") && err.message.includes(fakePiPath) && err.message.includes("BOOTSTRAP_NODE") && err.message.includes("--experimental-strip-types"),
	);
	assert.throws(() => noNodeSvc.prepareDefinition(cmdReq), /Required Node binary/);
	await assert.rejects(() => noNodeSvc.generate(cmdReq), /Required Node binary/);
	assert.equal(herdrCalls, 0, "failed Node check must never call Herdr");
	assert.equal(existsSync(join(cwd, ".pi", "agent-sessions")), false, "failed Node check must not create session files");

	// An old Node on both the runtime and PATH is also rejected before any tab is created.
	const oldNodeBin = join(fakeNodeExecDir, "nodejs");
	const oldNodePath = join(emptyBin, "node");
	symlinkSync(oldNodeScript, oldNodeBin);
	symlinkSync(node24Script, oldNodePath);
	const oldNodeSvc = new BootstrapService({
		exec: makeExec(emptyBin), extensionDir, stateDir: join(root, "state-old"), home,
		execPath: oldNodeBin, env: { PATH: emptyBin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	await assert.rejects(oldNodeSvc.generate(cmdReq), /Node v20\.11\.0.*Node v24\.11\.0.*Install Node 26\+.*BOOTSTRAP_NODE/);
	assert.equal(herdrCalls, 0, "below-floor Node candidates must be rejected before any Host call");
	rmSync(oldNodePath);

	// Agent-only plans still succeed without node on PATH
	const agentOnlyPlan = noNodeSvc.plan({
		topology: "graph",
		task: "Agent only without node",
		project_cwd: cwd,
		agents: [{ node_id: "a1", persona: "first", sub_task: "Work" }],
	}, model);
	assert.equal(agentOnlyPlan.agents.length, 1);

	// 2. PATH has a binary named "node" that rejects --experimental-strip-types, or outputs nothing -> planning fails naming the bad candidate
	const badPathSvc = new BootstrapService({
		exec: makeExec(badPathBin),
		extensionDir,
		stateDir: join(root, "state-bad-path"),
		home,
		execPath: fakePiPath,
		env: { PATH: badPathBin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	assert.throws(
		() => badPathSvc.plan(cmdReq),
		(err: Error) => err.message.includes(badNodeInPath) && err.message.includes("rejected --experimental-strip-types"),
	);

	const silentPathSvc = new BootstrapService({
		exec: makeExec(silentPathBin),
		extensionDir,
		stateDir: join(root, "state-silent-path"),
		home,
		execPath: fakePiPath,
		env: { PATH: silentPathBin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	assert.throws(() => silentPathSvc.plan(cmdReq), /does not appear to be Node\.js/);

	// 3. Stubbed execPath literally named "node" that rejects --experimental-strip-types is rejected; falls back to real node on PATH
	const fakeNamedNode = join(fakeNodeExecDir, "node");
	writeFileSync(fakeNamedNode, "#!/bin/sh\necho 'bad option: --experimental-strip-types' >&2\nexit 9\n", { mode: 0o700 });
	const realNodeDir = join(root, "real-node-dir");
	mkdirSync(realNodeDir, { recursive: true });
	const realNodeBin = join(realNodeDir, "node");
	symlinkSync(process.execPath, realNodeBin);
	const fallbackSvc = new BootstrapService({
		exec: makeExec(`${emptyBin}:${realNodeDir}`),
		extensionDir,
		stateDir: join(root, "state-fallback"),
		home,
		execPath: fakeNamedNode,
		env: { PATH: `${emptyBin}:${realNodeDir}`, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	const fallbackRun = await fallbackSvc.generate(cmdReq);
	const fallbackLauncher = readFileSync(join(fallbackRun.session_dir, `${fallbackRun.pane_manifest[0].instance_id}.sh`), "utf8");
	assert.equal(fallbackLauncher.includes(fakeNamedNode), false, "failing execPath named node must not be used");
	assert.ok(fallbackLauncher.includes(realNodeBin), "must fall back to verified real node on PATH");

	// 4. BOOTSTRAP_NODE override is honored (both absolute path outside PATH and bare name on PATH) and works end-to-end with factory
	const overrideNodePath = join(overrideDir, "custom-node");
	symlinkSync(process.execPath, overrideNodePath);
	const envOverride: NodeJS.ProcessEnv = {
		PATH: emptyBin,
		HERDR_ENV: "1",
		HERDR_PANE_ID: "caller",
		BOOTSTRAP_NODE: overrideNodePath,
		PI_BOOTSTRAP_STATE_DIR: join(root, "factory-state"),
		PI_FACTORY_STATE_DIR: join(root, "factory-state"),
	};
	const factorySvc = new BootstrapService({
		exec: makeExec(emptyBin),
		extensionDir,
		stateDir: join(root, "factory-state"),
		home,
		pollMs: 10,
		execPath: fakePiPath,
		env: envOverride,
	});
	const factory = factoryOperations(join(root, "factory-state", "factories.sqlite"), factorySvc);
	const auth = createManagerAuthority({ pi_session_id: "mgr-override" });
	const factoryMarker = join(cwd, "factory-override-ran.txt");
	const fac = factory({
		action: "publish",
		name: "override-cmd-factory",
		sessionModel: { ...model, thinkingLevel: "low" },
		draft: {
			topology: "graph",
			task: "Factory command override",
			project_cwd: cwd,
			cleanup: "manual",
			agents: [{
				kind: "command",
				node_id: "fac_cmd",
				command: overrideNodePath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(factoryMarker)}, "fac-ok"); console.log(JSON.stringify({ fac: true }));`],
			}],
		},
	});
	factory({ action: "resume", factory_id: fac.factory_id, authority: auth });
	factory({ action: "submit", factory_id: fac.factory_id, reference: "ref-1", brief: "Run command", authority: auth });

	// Remove BOOTSTRAP_NODE -> factory readiness (inspect head_status) AND launch fail closed before creating attempts or calling Herdr
	delete envOverride.BOOTSTRAP_NODE;
	const blockedInspect = factory({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(blockedInspect.head_status.eligible, false);
	assert.equal(blockedInspect.head_status.blocking_kind, "preflight");
	assert.match(blockedInspect.head_status.reason ?? "", /Required Node binary.*BOOTSTRAP_NODE/);
	const callsBeforeBlockedLaunch = herdrCalls;
	await assert.rejects(
		() => factory({ action: "launch", factory_id: fac.factory_id, authority: auth }),
		/Required Node binary/,
	);
	assert.equal(herdrCalls, callsBeforeBlockedLaunch, "blocked factory launch must not call Herdr");
	assert.equal(factory({ action: "inspect", factory_id: fac.factory_id }).attempts.length, 0, "blocked factory launch must not reserve an attempt");

	// Restore BOOTSTRAP_NODE -> factory inspect becomes eligible and launch executes /bin/sh launcher E2E
	envOverride.BOOTSTRAP_NODE = overrideNodePath;
	assert.equal(factory({ action: "inspect", factory_id: fac.factory_id }).head_status.eligible, true);
	const facLaunch = await factory({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const facManifest = factorySvc.status(facLaunch.task_id, cwd).manifest;
	const facLauncher = readFileSync(join(facManifest.session_dir, `${facManifest.pane_manifest[0].instance_id}.sh`), "utf8");
	assert.ok(facLauncher.includes(overrideNodePath), `factory launcher must exec BOOTSTRAP_NODE (${overrideNodePath})`);
	for (let i = 0; i < 100; i++) {
		if (factorySvc.status(facLaunch.task_id, cwd).agents[0]?.execution === "succeeded") break;
		await delay(50);
	}
	assert.equal(factorySvc.status(facLaunch.task_id, cwd).outcome.state, "succeeded");
	assert.equal(readFileSync(factoryMarker, "utf8"), "fac-ok");

	// Bare executable name in BOOTSTRAP_NODE is resolved against PATH
	const bareNameSvc = new BootstrapService({
		exec: makeExec(`${emptyBin}:${overrideDir}`),
		extensionDir,
		stateDir: join(root, "state-bare-override"),
		home,
		execPath: fakePiPath,
		env: { PATH: `${emptyBin}:${overrideDir}`, BOOTSTRAP_NODE: "custom-node", HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	assert.equal(bareNameSvc.plan(cmdReq).agents[0].node_id, "cmd_guard");

	// 5. Invalid BOOTSTRAP_NODE values fail closed even when real node is in execPath and PATH
	for (const [badOverride, expectedPattern] of [
		[fakePiPath, /Invalid BOOTSTRAP_NODE.*rejected --experimental-strip-types/],
		[silentScript, /Invalid BOOTSTRAP_NODE.*does not appear to be Node\.js/],
		[oldNodeScript, /Invalid BOOTSTRAP_NODE.*too old/],
		[node24Script, /Invalid BOOTSTRAP_NODE.*too old/],
		[overrideDir, /Invalid BOOTSTRAP_NODE.*is not a regular file/],
		["", /Invalid BOOTSTRAP_NODE override/],
		["./relative/node", /must be an absolute path or an executable name on PATH/],
		[join(root, "does-not-exist"), /Invalid BOOTSTRAP_NODE.*not executable/],
		["no-such-node-on-path", /Invalid BOOTSTRAP_NODE.*was not found on PATH/],
	] as const) {
		const badOverrideSvc = new BootstrapService({
			exec: makeExec(realNodeDir),
			extensionDir,
			stateDir: join(root, "state-bad-override"),
			home,
			execPath: process.execPath,
			env: { PATH: realNodeDir, BOOTSTRAP_NODE: badOverride, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		});
		assert.throws(() => badOverrideSvc.plan(cmdReq), expectedPattern, `BOOTSTRAP_NODE=${JSON.stringify(badOverride)} must be rejected`);
	}

	// 5b. Probe runs with cwd = project_cwd (version-manager shims read per-directory config)
	const expectedCwd = realpathSync(cwd);
	const cwdCheckingWrapper = join(root, "cwd-checking-node");
	writeFileSync(cwdCheckingWrapper, `#!/bin/sh
if [ "$PWD" != ${JSON.stringify(expectedCwd)} ] && [ "$(pwd)" != ${JSON.stringify(expectedCwd)} ]; then
	echo "unexpected probe cwd: $(pwd)" >&2
	exit 1
fi
exec ${JSON.stringify(process.execPath)} "$@"
`, { mode: 0o700 });
	const cwdProbeSvc = new BootstrapService({
		exec: makeExec(emptyBin),
		extensionDir,
		stateDir: join(root, "state-cwd-probe"),
		home,
		execPath: fakePiPath,
		env: { PATH: emptyBin, BOOTSTRAP_NODE: cwdCheckingWrapper, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	assert.equal(cwdProbeSvc.plan(cmdReq).agents[0].node_id, "cmd_guard");

	// 6. Caching & cache invalidation: repeated plan() calls do not re-spawn --version, and replacing the binary invalidates the cache
	const countFile = join(root, "probe-count.txt");
	const countingWrapper = join(root, "counting-node");
	writeFileSync(countingWrapper, `#!/bin/sh
echo x >> ${JSON.stringify(countFile)}
exec ${JSON.stringify(process.execPath)} "$@"
`, { mode: 0o700 });
	const cacheSvc = new BootstrapService({
		exec: makeExec(emptyBin),
		extensionDir,
		stateDir: join(root, "state-cache"),
		home,
		execPath: fakePiPath,
		env: { PATH: emptyBin, BOOTSTRAP_NODE: countingWrapper, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
	});
	cacheSvc.plan(cmdReq);
	cacheSvc.plan(cmdReq);
	assert.equal(readFileSync(countFile, "utf8").trim().split("\n").length, 1, "second plan() call must hit verification cache");

	// Replace the binary at the same path -> cache invalidates automatically via stat metadata
	writeFileSync(countingWrapper, "#!/bin/sh\necho 'Error: Unknown options' >&2\nexit 1\n", { mode: 0o700 });
	assert.throws(() => cacheSvc.plan(cmdReq), /Invalid BOOTSTRAP_NODE.*rejected --experimental-strip-types/);
});

test("A1 cleanup: full, subset, and automatic cleanup kill live .pgid.json orphans and fail closed as needs_attention with ownership held when unverified", async t => {
	const f = serviceFixture(t, []);
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const spawnedRunners: ReturnType<typeof spawn>[] = [];
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
		for (const p of spawnedRunners) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	const spawnOrphanedRunner = async (prefix: string, writePaths: string[]) => {
		const pidFile = join(f.cwd, `${prefix}-pids.json`);
		const childScript = `
			const fs = require("node:fs");
			const { spawn } = require("node:child_process");
			process.on("SIGTERM", () => {});
			const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
			fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ child: process.pid, grandchild: gc.pid }));
			setInterval(() => {}, 1000);
		`;
		const run = await f.service.generate({
			topology: "graph",
			task: `Cleanup orphan ${prefix}`,
			cancel_grace_ms: 40,
			project_cwd: f.cwd,
			agents: [{
				kind: "command",
				node_id: `${prefix}_cmd`,
				write_paths: writePaths,
				command: process.execPath,
				args: ["-e", childScript],
			}],
		});
		const entry = run.pane_manifest[0];
		rmSync(join(run.session_dir, `${entry.instance_id}.ready.json`), { force: true });
		const proc = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", join(run.session_dir, `${entry.instance_id}.config.json`)], {
			cwd: f.cwd,
			stdio: "ignore",
		});
		spawnedRunners.push(proc);
		for (let i = 0; i < 80 && !existsSync(pidFile); i++) await delay(50);
		assert.equal(existsSync(pidFile), true, `${prefix}: child must spawn and write pids`);
		const { child: childPid, grandchild: grandchildPid } = readJson<{ child: number; grandchild: number }>(pidFile);
		trackedPids.push(childPid, grandchildPid);
		assert.equal(pidAlive(childPid), true);
		assert.equal(pidAlive(grandchildPid), true);
		// SIGKILL runner so .pgid.json points to a live orphaned process group
		process.kill(proc.pid!, "SIGKILL");
		await new Promise<void>(resolveExit => proc.once("exit", () => resolveExit()));
		return { run, entry, childPid, grandchildPid };
	};

	// 1. Full cleanup kills live orphaned pgid + grandchild (even though abort.json is written)
	const fullCase = await spawnOrphanedRunner("full", ["full-owned.txt"]);
	const cleanedFull = await f.service.cleanup(fullCase.run.task_id, undefined, false, f.cwd);
	assert.equal(cleanedFull.status, "cleaned");
	for (let i = 0; i < 20 && (pidAlive(fullCase.childPid) || pidAlive(fullCase.grandchildPid)); i++) await delay(25);
	assert.equal(pidAlive(fullCase.childPid), false, "full cleanup must kill orphaned command child");
	assert.equal(pidAlive(fullCase.grandchildPid), false, "full cleanup must kill orphaned command grandchild");
	assert.equal(existsSync(join(fullCase.run.session_dir, "abort.json")), true);

	// 2. Subset cleanup kills targeted node's live orphaned pgid + grandchild
	const subCase = await spawnOrphanedRunner("sub", ["sub-owned.txt"]);
	const cleanedSub = await f.service.cleanup(subCase.run.task_id, undefined, false, f.cwd, undefined, ["sub_cmd"]);
	assert.equal(cleanedSub.status, "cleaned");
	for (let i = 0; i < 20 && (pidAlive(subCase.childPid) || pidAlive(subCase.grandchildPid)); i++) await delay(25);
	assert.equal(pidAlive(subCase.childPid), false, "subset cleanup must kill orphaned command child");
	assert.equal(pidAlive(subCase.grandchildPid), false, "subset cleanup must kill orphaned command grandchild");

	// 3. Unverified (.pgid.json corrupt/unusable) during cleanup fails closed: needs_attention, ownership held, session_dir kept
	const badCase = await spawnOrphanedRunner("badpg", ["badpg-owned.txt"]);
	atomicJson(ownershipPath(badCase.run.session_dir, badCase.entry.instance_id), ownershipRecord({
		identity: {
			run_id: badCase.run.task_id,
			node_id: badCase.entry.node_id,
			persona_name: badCase.entry.persona_name,
			attempt_id: badCase.entry.attempt_id!,
			instance_id: badCase.entry.instance_id,
		},
		write_paths: ["badpg-owned.txt"],
		state: "admitted",
	}));
	writeFileSync(commandProcessGroupPath(badCase.run.session_dir, badCase.entry.instance_id), "{corrupt-pgid");
	const failedClean = await f.service.cleanup(badCase.run.task_id, undefined, true, f.cwd);
	assert.equal(failedClean.status, "error");
	assert.equal(failedClean.phase, "cleanup-incomplete");
	assert.ok(failedClean.cleanup_errors?.some(e => /unusable process group record/.test(e)), JSON.stringify(failedClean.cleanup_errors));
	assert.equal(existsSync(badCase.run.session_dir), true, "failed pgid verification must preserve session_dir");
	assert.equal(f.service.status(badCase.run.task_id, f.cwd).agents[0].execution, "needs_attention");
	const badDisp = parseDisposition(readJson(dispositionPath(badCase.run.session_dir, badCase.entry.instance_id)), {
		run_id: badCase.run.task_id,
		instance_id: badCase.entry.instance_id,
	});
	assert.equal(badDisp.state, "needs_attention");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(badCase.run.session_dir, badCase.entry.instance_id)), {
		run_id: badCase.run.task_id,
		instance_id: badCase.entry.instance_id,
	}).state, "admitted", "ownership must remain held when cleanup cannot verify pgid dead");
	// Stop badCase's live orphan process group before sub-case 4 runs on the same checkout.
	try { process.kill(-badCase.childPid, "SIGKILL"); } catch { /* ignore */ }
	try { process.kill(badCase.childPid, "SIGKILL"); } catch { /* ignore */ }
	try { process.kill(badCase.grandchildPid, "SIGKILL"); } catch { /* ignore */ }
	for (let i = 0; i < 20 && (pidAlive(badCase.childPid) || pidAlive(badCase.grandchildPid)); i++) await delay(25);

	// 4. Automatic cleanup (statusWithCleanup) also verifies/kills .pgid.json and fails closed on corrupt .pgid.json
	const autoPidFile = join(f.cwd, "auto-orphan.pid");
	const autoRun = await f.service.generate({
		topology: "graph",
		cleanup: "on_success",
		cleanup_settle_ms: 0,
		task: "Automatic cleanup kills leftover pgid",
		cancel_grace_ms: 40,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "auto_cmd",
			command: process.execPath,
			args: ["-e", "console.log(JSON.stringify({ ok: true }))"],
		}],
	});
	const autoEntry = autoRun.pane_manifest[0];
	const autoDriver = createCommandDriver(join(autoRun.session_dir, `${autoEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await autoDriver.start();
	await autoDriver.beforeStart();
	await autoDriver.waitUntilSettled();
	await autoDriver.shutdown("quit");
	// Simulate a leftover live process group still listed in .pgid.json after completion
	const leftover = spawn(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(autoPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`], {
		detached: true,
		stdio: "ignore",
	});
	trackedPids.push(leftover.pid!);
	for (let i = 0; i < 80 && !existsSync(autoPidFile); i++) await delay(25);
	atomicJson(commandProcessGroupPath(autoRun.session_dir, autoEntry.instance_id), {
		version: 1,
		identity: { run_id: autoRun.task_id, node_id: autoEntry.node_id, persona_name: autoEntry.persona_name, attempt_id: autoEntry.attempt_id!, instance_id: autoEntry.instance_id },
		pgid: leftover.pid!,
		...(processStartTime(leftover.pid!) ? { start_time: processStartTime(leftover.pid!) } : {}),
		started_at: new Date().toISOString(),
	});
	const autoCleaned = await f.service.statusWithCleanup(autoRun.task_id, f.cwd);
	assert.equal(autoCleaned.manifest.status, "cleaned");
	for (let i = 0; i < 20 && pidAlive(leftover.pid!); i++) await delay(25);
	assert.equal(pidAlive(leftover.pid!), false, "automatic cleanup must kill leftover .pgid.json process group");

	// 5. Automatic cleanup fails closed on corrupt .pgid.json
	const autoBadRun = await f.service.generate({
		topology: "graph",
		cleanup: "on_success",
		cleanup_settle_ms: 0,
		task: "Automatic cleanup corrupt pgid fails closed",
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "auto_bad_cmd",
			command: process.execPath,
			args: ["-e", "console.log(JSON.stringify({ ok: true }))"],
		}],
	});
	const autoBadEntry = autoBadRun.pane_manifest[0];
	const autoBadDriver = createCommandDriver(join(autoBadRun.session_dir, `${autoBadEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await autoBadDriver.start();
	await autoBadDriver.beforeStart();
	await autoBadDriver.waitUntilSettled();
	await autoBadDriver.shutdown("quit");
	writeFileSync(commandProcessGroupPath(autoBadRun.session_dir, autoBadEntry.instance_id), "{corrupt-pgid");
	const autoBadRes = await f.service.statusWithCleanup(autoBadRun.task_id, f.cwd);
	assert.equal(autoBadRes.manifest.status, "error");
	assert.equal(autoBadRes.manifest.phase, "cleanup-incomplete");
	assert.ok(autoBadRes.manifest.cleanup_errors?.some(e => /unusable process group record/.test(e)));

	// 6. Symlinked .pgid.json fails closed during cleanup (refusing symlink target without following)
	const freshSymRun = await f.service.generate({
		topology: "graph",
		cleanup: "manual",
		task: "Cleanup refuses symlinked pgid",
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "sym_cmd",
			command: process.execPath,
			args: ["-e", "console.log(JSON.stringify({ ok: true }))"],
		}],
	});
	const freshSymEntry = freshSymRun.pane_manifest[0];
	const realPgidTarget = join(f.cwd, "real-pgid-target.json");
	atomicJson(realPgidTarget, {
		version: 1,
		identity: { run_id: freshSymRun.task_id, node_id: freshSymEntry.node_id, persona_name: freshSymEntry.persona_name, attempt_id: freshSymEntry.attempt_id!, instance_id: freshSymEntry.instance_id },
		pgid: 999999,
		started_at: new Date().toISOString(),
	});
	const symDriver = createCommandDriver(join(freshSymRun.session_dir, `${freshSymEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await symDriver.start();
	await symDriver.shutdown("quit");
	symlinkSync(realPgidTarget, commandProcessGroupPath(freshSymRun.session_dir, freshSymEntry.instance_id));
	const symClean = await f.service.cleanup(freshSymRun.task_id, undefined, false, f.cwd);
	assert.equal(symClean.status, "error");
	assert.equal(symClean.phase, "cleanup-incomplete");
	assert.ok(symClean.cleanup_errors?.some(e => /symlink/i.test(e)), JSON.stringify(symClean.cleanup_errors));
	assert.equal(parseDisposition(readJson(dispositionPath(freshSymRun.session_dir, freshSymEntry.instance_id)), { run_id: freshSymRun.task_id, instance_id: freshSymEntry.instance_id }).state, "needs_attention");
});

test("Slice T1: timeout with unconfirmed process-group kill fails closed as needs_attention, holds ownership, keeps evidence, and does not write result or fail-fast", async t => {
	const f = serviceFixture(t, ["first"]);
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});
	const pidFile = join(f.cwd, "t1-timeout.pid");
	const run = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Timeout unconfirmed termination",
		task_timeout_ms: 100,
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "t1_cmd",
				write_paths: ["shared-t1.txt"],
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					console.log("stdout-before-timeout");
					console.error("stderr-before-timeout");
					fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
					setInterval(() => {}, 1000);
				`],
			},
			{
				node_id: "contender",
				persona: "first",
				write_paths: ["shared-t1.txt"],
				sub_task: "Must wait while t1_cmd ownership is held",
			},
		],
	}, model);
	const cmdEntry = run.pane_manifest.find(e => e.node_id === "t1_cmd")!;
	const contenderEntry = run.pane_manifest.find(e => e.node_id === "contender")!;
	const driver = createCommandDriver(join(run.session_dir, `${cmdEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await driver.start();
	await driver.beforeStart();
	await driver.waitUntilSettled();
	if (existsSync(pidFile)) trackedPids.push(Number(readFileSync(pidFile, "utf8").trim()));

	// 1. No result.json and no fail-fast.json
	assert.equal(existsSync(resultPath(run.session_dir, cmdEntry.instance_id)), false, "unconfirmed kill must NOT write result.json");
	assert.equal(existsSync(failFastPath(run.session_dir)), false, "needs_attention must NOT trigger fail-fast.json");

	// 2. .pgid.json preserved and readable
	const pgRec = readJson<{ pgid: number }>(commandProcessGroupPath(run.session_dir, cmdEntry.instance_id));
	assert.ok(pgRec.pgid > 0);

	// 3. Disposition is needs_attention with full command_evidence and named pgid + resolution guidance
	const disp = parseDisposition(readJson(dispositionPath(run.session_dir, cmdEntry.instance_id)), {
		run_id: run.task_id,
		instance_id: cmdEntry.instance_id,
		kind: "command",
		command: cmdEntry.command,
		args: cmdEntry.args,
		working_directory: cmdEntry.working_directory,
		version: COMMAND_VERSION,
	});
	assert.equal(disp.state, "needs_attention");
	assert.match(disp.reason, new RegExp(`process group ${pgRec.pgid}`));
	assert.match(disp.reason, /bootstrap_cleanup/);
	assert.equal(disp.command_evidence?.termination_error, "command process group termination could not be confirmed");
	assert.equal(disp.command_evidence?.process_group_id, pgRec.pgid);
	assert.equal(disp.command_evidence?.process_group_killed, undefined);
	assert.match(disp.command_evidence?.stdout_excerpt ?? "", /stdout-before-timeout/);
	assert.match(disp.command_evidence?.stderr_excerpt ?? "", /stderr-before-timeout/);

	// 4. Ownership stays held (admitted) and contender is refused
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, cmdEntry.instance_id)), {
		run_id: run.task_id,
		instance_id: cmdEntry.instance_id,
	}).state, "admitted");
	const evalContender = evaluateOwnershipDependencies({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		token: run.token,
		waitingFor: contenderEntry.ownership_wait_for ?? [cmdEntry.instance_id],
		topology: "graph",
		instanceId: contenderEntry.instance_id,
		roster: run.pane_manifest,
	});
	assert.equal(evalContender.admitted, false);
	assert.equal(evalContender.waiting_on[0]?.status, "uncertain");

	// 5. Status shows needs_attention, held ownership, and command_evidence
	const st = f.service.status(run.task_id, f.cwd);
	assert.equal(st.outcome.state, "needs_attention");
	assert.equal(st.outcome.terminal, false);
	const cmdAgent = st.agents.find(a => a.node_id === "t1_cmd")!;
	assert.equal(cmdAgent.execution, "needs_attention");
	assert.equal(cmdAgent.ownership_status, "admitted");
	assert.equal(cmdAgent.command_evidence?.termination_error, "command process group termination could not be confirmed");
});

test("Slice T2: exit 0 (with valid contract) and exit nonzero with unconfirmed kill record needs_attention (never success/failure), while verified-dead preserves existing outcomes", async t => {
	const f = serviceFixture(t, ["first"]);
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. Exit 0 with valid output_contract + surviving process + unconfirmed kill -> needs_attention (NO result.json)
	const bg0File = join(f.cwd, "t2-bg0.pid");
	const run0 = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Exit 0 unconfirmed termination",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "cmd_exit0",
			write_paths: ["t2-exit0.txt"],
			output_contract: { required_fields: ["ok"], properties: { ok: { type: "boolean" } } },
			command: process.execPath,
			args: ["-e", `
				const fs = require("node:fs");
				const { spawn } = require("node:child_process");
				const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
				bg.unref();
				fs.writeFileSync(${JSON.stringify(bg0File)}, String(bg.pid));
				console.log(JSON.stringify({ ok: true }));
				process.exit(0);
			`],
		}],
	}, model);
	const e0 = run0.pane_manifest[0];
	const d0 = createCommandDriver(join(run0.session_dir, `${e0.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await d0.start();
	await d0.beforeStart();
	await d0.waitUntilSettled();
	if (existsSync(bg0File)) trackedPids.push(Number(readFileSync(bg0File, "utf8").trim()));
	assert.equal(existsSync(resultPath(run0.session_dir, e0.instance_id)), false, "exit 0 with unconfirmed kill MUST NOT write a success result");
	assert.equal(existsSync(failFastPath(run0.session_dir)), false);
	const disp0 = parseDisposition(readJson(dispositionPath(run0.session_dir, e0.instance_id)), {
		run_id: run0.task_id, instance_id: e0.instance_id, kind: "command",
		command: e0.command, args: e0.args, working_directory: e0.working_directory, version: COMMAND_VERSION,
	});
	assert.equal(disp0.state, "needs_attention");
	assert.equal(disp0.command_evidence?.exit_code, 0);
	assert.equal(disp0.command_evidence?.termination_error, "command process group termination could not be confirmed");
	assert.match(disp0.command_evidence?.stdout_excerpt ?? "", /"ok":true/);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run0.session_dir, e0.instance_id)), {
		run_id: run0.task_id, instance_id: e0.instance_id,
	}).state, "admitted");
	// Clear the surviving process group before running the next independent case on the same checkout.
	if (existsSync(bg0File)) {
		const bg0 = Number(readFileSync(bg0File, "utf8").trim());
		try { process.kill(-bg0, "SIGKILL"); } catch { /* ignore */ }
		try { process.kill(bg0, "SIGKILL"); } catch { /* ignore */ }
	}
	try { process.kill(-disp0.command_evidence!.process_group_id!, "SIGKILL"); } catch { /* ignore */ }
	await delay(50);

	// 2. Exit nonzero + surviving process + unconfirmed kill -> needs_attention (NOT failure)
	const bg2File = join(f.cwd, "t2-bg2.pid");
	const run2 = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Exit nonzero unconfirmed termination",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "cmd_exit2",
			write_paths: ["t2-exit2.txt"],
			command: process.execPath,
			args: ["-e", `
				const fs = require("node:fs");
				const { spawn } = require("node:child_process");
				const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
				bg.unref();
				fs.writeFileSync(${JSON.stringify(bg2File)}, String(bg.pid));
				console.error("failing-stderr");
				process.exit(2);
			`],
		}],
	}, model);
	const e2 = run2.pane_manifest[0];
	const d2 = createCommandDriver(join(run2.session_dir, `${e2.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await d2.start();
	await d2.beforeStart();
	await d2.waitUntilSettled();
	if (existsSync(bg2File)) trackedPids.push(Number(readFileSync(bg2File, "utf8").trim()));
	assert.equal(existsSync(resultPath(run2.session_dir, e2.instance_id)), false, "exit nonzero with unconfirmed kill MUST NOT write failure result");
	assert.equal(existsSync(failFastPath(run2.session_dir)), false);
	const disp2 = parseDisposition(readJson(dispositionPath(run2.session_dir, e2.instance_id)), {
		run_id: run2.task_id, instance_id: e2.instance_id, kind: "command",
		command: e2.command, args: e2.args, working_directory: e2.working_directory, version: COMMAND_VERSION,
	});
	assert.equal(disp2.state, "needs_attention");
	assert.equal(disp2.command_evidence?.exit_code, 2);
	assert.equal(disp2.command_evidence?.termination_error, "command process group termination could not be confirmed");
	assert.match(disp2.command_evidence?.stderr_excerpt ?? "", /failing-stderr/);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run2.session_dir, e2.instance_id)), {
		run_id: run2.task_id, instance_id: e2.instance_id,
	}).state, "admitted");

	// 3. Verified-dead group keeps existing behavior: timeout -> failure + released; exit nonzero -> failure + released; exit 0 + valid contract -> success + released
	const verifiedRun = await runFixture(t, {
		topology: "graph",
		task: "Verified-dead group keeps existing outcomes",
		cancel_grace_ms: 20,
		agents: [
			{
				kind: "command",
				node_id: "v_timeout",
				task_timeout_ms: 100,
				write_paths: ["v-timeout.txt"],
				command: process.execPath,
				args: ["-e", "setInterval(() => {}, 1000);"],
			},
			{
				kind: "command",
				node_id: "v_nonzero",
				write_paths: ["v-nonzero.txt"],
				command: process.execPath,
				args: ["-e", "process.exit(3)"],
			},
			{
				kind: "command",
				node_id: "v_ok",
				write_paths: ["v-ok.txt"],
				output_contract: { required_fields: ["ok"], properties: { ok: { type: "boolean" } } },
				command: process.execPath,
				args: ["-e", `
					const { spawn } = require("node:child_process");
					const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
					bg.unref();
					console.log(JSON.stringify({ ok: true }));
				`],
			},
		],
	});
	const vSt = verifiedRun.status();
	assert.equal(vSt.agents.find(a => a.node_id === "v_timeout")!.execution, "failed");
	assert.equal(vSt.agents.find(a => a.node_id === "v_timeout")!.ownership_status, "released");
	assert.equal(vSt.agents.find(a => a.node_id === "v_nonzero")!.execution, "failed");
	assert.equal(vSt.agents.find(a => a.node_id === "v_nonzero")!.ownership_status, "released");
	assert.equal(vSt.agents.find(a => a.node_id === "v_ok")!.execution, "succeeded");
	assert.equal(vSt.agents.find(a => a.node_id === "v_ok")!.ownership_status, "released");
	assert.equal(vSt.agents.find(a => a.node_id === "v_ok")!.command_evidence?.process_group_killed, true);

	const snapshotWithoutTiming = (nodeId: string) => {
		const entry = verifiedRun.run.pane_manifest.find(e => e.node_id === nodeId)!;
		const comp = parseCompletion(readJson(resultPath(verifiedRun.run.session_dir, entry.instance_id)), {
			run_id: verifiedRun.run.task_id,
			instance_id: entry.instance_id,
			kind: "command",
			command: entry.command,
			args: entry.args,
			working_directory: entry.working_directory,
			version: COMMAND_VERSION,
		});
		const ev = comp.result.command_evidence!;
		assert.equal(typeof ev.started_at, "string");
		assert.equal(typeof ev.finished_at, "string");
		assert.equal(typeof ev.duration_ms, "number");
		assert.ok((ev.process_group_id ?? 0) > 0);
		const { started_at: _s, finished_at: _f, duration_ms: _d, process_group_id: _pg, ...stableEv } = ev;
		return {
			status: comp.result.status,
			summary: comp.result.summary,
			detail: comp.result.detail,
			...(comp.result.outputs !== undefined ? { outputs: comp.result.outputs } : {}),
			command_evidence: stableEv,
		};
	};
	const vTimeoutEntry = verifiedRun.run.pane_manifest.find(e => e.node_id === "v_timeout")!;
	const vNonzeroEntry = verifiedRun.run.pane_manifest.find(e => e.node_id === "v_nonzero")!;
	const vOkEntry = verifiedRun.run.pane_manifest.find(e => e.node_id === "v_ok")!;
	assert.deepEqual(snapshotWithoutTiming("v_timeout"), {
		status: "failure",
		summary: "Command duration deadline exceeded (100ms)",
		detail: "Command duration deadline exceeded (100ms)",
		command_evidence: {
			version: 1,
			command: vTimeoutEntry.command,
			args: vTimeoutEntry.args,
			working_directory: vTimeoutEntry.working_directory,
			exit_code: null,
			signal: "SIGTERM",
			process_group_killed: true,
			stdout_bytes: 0,
			stderr_bytes: 0,
		},
	});
	assert.deepEqual(snapshotWithoutTiming("v_nonzero"), {
		status: "failure",
		summary: "Command exited with code 3",
		detail: "Command exited with code 3",
		command_evidence: {
			version: 1,
			command: vNonzeroEntry.command,
			args: vNonzeroEntry.args,
			working_directory: vNonzeroEntry.working_directory,
			exit_code: 3,
			signal: null,
			stdout_bytes: 0,
			stderr_bytes: 0,
		},
	});
	assert.deepEqual(snapshotWithoutTiming("v_ok"), {
		status: "success",
		summary: `Command ${process.execPath} exited with code 0`,
		detail: '{"ok":true}',
		outputs: { ok: true },
		command_evidence: {
			version: 1,
			command: vOkEntry.command,
			args: vOkEntry.args,
			working_directory: vOkEntry.working_directory,
			exit_code: 0,
			signal: null,
			process_group_killed: true,
			stdout_bytes: 12,
			stderr_bytes: 0,
			stdout_excerpt: '{"ok":true}',
		},
	});
});

test("Slice T3: needs_attention from unconfirmed termination does not trigger fail_fast, keeps dependants/joins/contenders waiting, and displays plainly", async t => {
	const f = serviceFixture(t, ["first", "second"]);
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});
	const bgFile = join(f.cwd, "t3-bg.pid");
	const afterRanMarker = join(f.cwd, "t3-after-ran.txt");
	const joinRanMarker = join(f.cwd, "t3-join-ran.txt");

	const run = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Unconfirmed kill downstream & fail_fast semantics",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "cmd_src",
				write_paths: ["shared-t3.txt"],
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					const { spawn } = require("node:child_process");
					const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
					bg.unref();
					fs.writeFileSync(${JSON.stringify(bgFile)}, String(bg.pid));
					console.log(JSON.stringify({ ok: true }));
				`],
			},
			{
				node_id: "ok_branch",
				persona: "first",
				sub_task: "Independent branch succeeds",
			},
			{
				kind: "command",
				node_id: "after_cmd",
				depends_on: ["cmd_src"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(afterRanMarker)}, "ran");`],
			},
			{
				kind: "command",
				node_id: "join_cmd",
				depends_on: ["cmd_src", "ok_branch"],
				join_policy: "all_success",
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(joinRanMarker)}, "ran");`],
			},
			{
				node_id: "contender",
				persona: "second",
				write_paths: ["shared-t3.txt"],
				sub_task: "Contending writer must wait on held ownership",
			},
		],
	}, model);

	const cmdEntry = run.pane_manifest.find(e => e.node_id === "cmd_src")!;
	const okEntry = run.pane_manifest.find(e => e.node_id === "ok_branch")!;
	const afterEntry = run.pane_manifest.find(e => e.node_id === "after_cmd")!;
	const joinEntry = run.pane_manifest.find(e => e.node_id === "join_cmd")!;
	const contEntry = run.pane_manifest.find(e => e.node_id === "contender")!;

	const dCmd = createCommandDriver(join(run.session_dir, `${cmdEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	const wOk = workerFromConfig(t, join(run.session_dir, `${okEntry.instance_id}.config.json`), { model });
	const dAfter = createCommandDriver(join(run.session_dir, `${afterEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 25 });
	const dJoin = createCommandDriver(join(run.session_dir, `${joinEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 25 });
	const wCont = workerFromConfig(t, join(run.session_dir, `${contEntry.instance_id}.config.json`), { model });

	await Promise.all([dCmd.start(), wOk.start(), dAfter.start(), dJoin.start(), wCont.start()]);
	// Admit independent ok_branch BEFORE cmd_src hits unconfirmed kill (already-admitted peers continue; new admissions wait).
	await wOk.beforeStart();
	await dCmd.beforeStart();
	await dCmd.waitUntilSettled();
	if (existsSync(bgFile)) trackedPids.push(Number(readFileSync(bgFile, "utf8").trim()));

	// No fail-fast.json published; already-admitted ok_branch completes cleanly; contender waits without admission
	assert.equal(existsSync(failFastPath(run.session_dir)), false, "needs_attention must not publish fail-fast.json");
	assert.equal((await wOk.complete({ status: "success", summary: "ok_branch done", detail: "" })).isError, undefined);
	await wCont.beforeStart();
	assert.equal(wCont.started, undefined);
	await delay(100);

	// Even if ok_branch sends handoff notification to join_cmd, join_cmd must wait (never start, never block)
	await dJoin.beforeStart({
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${okEntry.instance_id}` },
			content: `bootstrap-handoff:${run.token}:${okEntry.instance_id}\n${resultPath(run.session_dir, okEntry.instance_id)}`,
		},
	});
	await delay(80);
	assert.equal(existsSync(afterRanMarker), false, "after_cmd must NOT execute while cmd_src needs_attention");
	assert.equal(existsSync(joinRanMarker), false, "join_cmd must NOT execute while cmd_src needs_attention");

	const st = f.service.status(run.task_id, f.cwd);
	assert.equal(st.outcome.state, "needs_attention");
	assert.equal(st.outcome.terminal, false);
	assert.equal(st.agents.find(a => a.node_id === "cmd_src")!.execution, "needs_attention");
	assert.equal(st.agents.find(a => a.node_id === "ok_branch")!.execution, "succeeded");
	assert.equal(st.agents.find(a => a.node_id === "after_cmd")!.execution, "waiting");
	assert.equal(st.agents.find(a => a.node_id === "join_cmd")!.execution, "waiting");
	assert.deepEqual(st.agents.find(a => a.node_id === "join_cmd")!.edge_states, { cmd_src: "pending", ok_branch: "fired" });
	assert.equal(st.agents.find(a => a.node_id === "contender")!.ownership_status, "held_uncertain");

	const statusText = formatAgentStates(st.agents, st.manifest.topology);
	assert.match(statusText, /cmd_src \(command\)\): error.*\[execution needs_attention/);
	assert.match(statusText, /termination_error=command process group termination could not be confirmed/);
	assert.match(statusText, /contender.*ownership: held by cmd_src \(uncertain/);
	assert.match(formatRunOutcome(st.outcome, st.agents), /^Run outcome: needs_attention\b/);
	await assert.rejects(f.service.report(run.task_id, undefined, false, buildMarkdownReport, f.cwd), /Run is not complete/);

	// Stop cmd_src's surviving process group before running subsequent independent sub-cases on the same checkout.
	if (existsSync(bgFile)) {
		const bg = Number(readFileSync(bgFile, "utf8").trim());
		try { process.kill(-bg, "SIGKILL"); } catch { /* ignore */ }
		try { process.kill(bg, "SIGKILL"); } catch { /* ignore */ }
	}
	await delay(50);

	// Restored failClosedCancelError causes under fail_fast MUST publish fail-fast.json (matching prior behaviour):
	// (a) cancel with unconfirmed kill, (b) damaged cancel record, (c) failed pgid persist, (d) existing pgid record.
	const cancelFfPidFile = join(f.cwd, "t3-cancel-ff.pid");
	const cancelFfRun = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Cancel unconfirmed kill under fail_fast",
		cancel_grace_ms: 15,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "cancel_ff_cmd",
			write_paths: ["cancel-ff.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(cancelFfPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
		}],
	}, model);
	const cfEntry = cancelFfRun.pane_manifest[0];
	const dCf = createCommandDriver(join(cancelFfRun.session_dir, `${cfEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await dCf.start();
	const cfPromise = dCf.beforeStart();
	for (let i = 0; i < 80 && !existsSync(cancelFfPidFile); i++) await delay(25);
	trackedPids.push(Number(readFileSync(cancelFfPidFile, "utf8").trim()));
	writeCancelRecord(cancelFfRun.session_dir, {
		identity: { run_id: cancelFfRun.task_id, node_id: cfEntry.node_id, persona_name: cfEntry.persona_name, attempt_id: cfEntry.attempt_id, instance_id: cfEntry.instance_id },
		scope: "node",
		reason: "cancel under fail_fast",
		requestedAt: new Date().toISOString(),
		graceMs: 15,
	});
	await cfPromise;
	await dCf.waitUntilSettled();
	assert.equal(existsSync(failFastPath(cancelFfRun.session_dir)), true, "cancel unconfirmed kill must publish fail-fast.json");
	assert.equal(parseDisposition(readJson(dispositionPath(cancelFfRun.session_dir, cfEntry.instance_id)), { run_id: cancelFfRun.task_id, instance_id: cfEntry.instance_id }).state, "needs_attention");
	// Stop cancel_ff_cmd's surviving process group before sub-case (b) runs on the same checkout.
	const cfPid = Number(readFileSync(cancelFfPidFile, "utf8").trim());
	try { process.kill(-cfPid, "SIGKILL"); } catch { /* ignore */ }
	try { process.kill(cfPid, "SIGKILL"); } catch { /* ignore */ }
	await delay(50);

	// (b) damaged cancel record under fail_fast
	const dmgCancelRun = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Damaged cancel under fail_fast",
		cancel_grace_ms: 15,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "dmg_cancel_cmd",
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000);"],
		}],
	}, model);
	const dmgEntry = dmgCancelRun.pane_manifest[0];
	const dDmg = createCommandDriver(join(dmgCancelRun.session_dir, `${dmgEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
	await dDmg.start();
	const dmgPromise = dDmg.beforeStart();
	await delay(30);
	writeFileSync(join(dmgCancelRun.session_dir, `${dmgEntry.instance_id}.cancel.json`), "{corrupt-cancel");
	await dmgPromise;
	await dDmg.waitUntilSettled();
	assert.equal(existsSync(failFastPath(dmgCancelRun.session_dir)), true, "damaged cancel record must publish fail-fast.json");
	assert.equal(parseDisposition(readJson(dispositionPath(dmgCancelRun.session_dir, dmgEntry.instance_id)), { run_id: dmgCancelRun.task_id, instance_id: dmgEntry.instance_id }).state, "needs_attention");

	// (c) failed pgid persist under fail_fast
	const pgErrRun = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Failed pgid persist under fail_fast",
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "pg_err_cmd",
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000);"],
		}],
	}, model);
	const pgErrEntry = pgErrRun.pane_manifest[0];
	const dPgErr = createCommandDriver(join(pgErrRun.session_dir, `${pgErrEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		writeProcessGroup: () => { throw new Error("simulated EIO"); },
	});
	await dPgErr.start();
	await dPgErr.beforeStart();
	await dPgErr.waitUntilSettled();
	assert.equal(existsSync(failFastPath(pgErrRun.session_dir)), true, "failed pgid persist must publish fail-fast.json");
	assert.equal(parseDisposition(readJson(dispositionPath(pgErrRun.session_dir, pgErrEntry.instance_id)), { run_id: pgErrRun.task_id, instance_id: pgErrEntry.instance_id }).state, "needs_attention");

	// (d) existing pgid record (writeProcessGroup returns false) under fail_fast
	const pgDupRun = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Existing pgid record under fail_fast",
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "pg_dup_cmd",
			command: process.execPath,
			args: ["-e", "setInterval(() => {}, 1000);"],
		}],
	}, model);
	const pgDupEntry = pgDupRun.pane_manifest[0];
	const dPgDup = createCommandDriver(join(pgDupRun.session_dir, `${pgDupEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		writeProcessGroup: () => false,
	});
	await dPgDup.start();
	await dPgDup.beforeStart();
	await dPgDup.waitUntilSettled();
	assert.equal(existsSync(failFastPath(pgDupRun.session_dir)), true, "existing pgid record must publish fail-fast.json");
	assert.equal(parseDisposition(readJson(dispositionPath(pgDupRun.session_dir, pgDupEntry.instance_id)), { run_id: pgDupRun.task_id, instance_id: pgDupEntry.instance_id }).state, "needs_attention");
});

test("Slice T4a: E2E recovery via bootstrap_cleanup kills real SIGTERM-ignoring process group, releases ownership, and unverifiable group keeps ownership held", async t => {
	const f = serviceFixture(t, ["first"]);
	const trackedPids: number[] = [];
	const spawned: ReturnType<typeof spawn>[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
		for (const p of spawned) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
			try { p.kill("SIGKILL"); } catch { /* ignore */ }
		}
	});

	// 1. Real child + grandchild ignoring SIGTERM; driver fails to confirm kill -> needs_attention + ownership held -> subset cleanup kills pgid via SIGKILL, verifies dead, releases ownership & admits contender!
	const pidsFile = join(f.cwd, "t4a-pids.json");
	const run = await f.service.generate({
		topology: "graph",
		task: "E2E recovery via cleanup",
		cancel_grace_ms: 30,
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "trap_cmd",
				write_paths: ["t4a-owned.txt"],
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					const { spawn } = require("node:child_process");
					process.on("SIGTERM", () => {});
					const gc = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: "ignore" });
					gc.unref();
					fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ child: process.pid, grandchild: gc.pid }));
					process.exit(0);
				`],
			},
			{
				node_id: "contender",
				persona: "first",
				write_paths: ["t4a-owned.txt"],
				sub_task: "Contender after cleanup",
			},
		],
	}, model);
	const cmdEntry = run.pane_manifest.find(e => e.node_id === "trap_cmd")!;
	const contEntry = run.pane_manifest.find(e => e.node_id === "contender")!;
	const dCmd = createCommandDriver(join(run.session_dir, `${cmdEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await dCmd.start();
	await dCmd.beforeStart();
	await dCmd.waitUntilSettled();
	assert.equal(existsSync(pidsFile), true);
	const { grandchild: gcPid } = readJson<{ child: number; grandchild: number }>(pidsFile);
	trackedPids.push(gcPid);
	assert.equal(pidAlive(gcPid), true, "SIGTERM-ignoring grandchild must still be alive before cleanup");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, cmdEntry.instance_id)), { run_id: run.task_id, instance_id: cmdEntry.instance_id }).state, "admitted");
	assert.equal(evaluateOwnershipDependencies({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		token: run.token,
		waitingFor: [cmdEntry.instance_id],
		topology: "graph",
		instanceId: contEntry.instance_id,
		roster: run.pane_manifest,
	}).admitted, false);
	const stBeforeSub = f.service.status(run.task_id, f.cwd);
	const contBeforeSub = stBeforeSub.agents.find(a => a.node_id === "contender")!;
	assert.equal(contBeforeSub.ownership_status, "held_uncertain");
	assert.equal(contBeforeSub.ownership_waiting_on?.[0]?.node_id, "trap_cmd");

	// Subset cleanup on trap_cmd kills real SIGTERM-ignoring grandchild from .pgid.json and releases ownership
	const subCleaned = await f.service.cleanup(run.task_id, undefined, false, f.cwd, undefined, ["trap_cmd"]);
	assert.deepEqual(subCleaned.cleanup_errors, []);
	assert.equal(subCleaned.phase, "partially-cleaned");
	for (let i = 0; i < 20 && pidAlive(gcPid); i++) await delay(25);
	assert.equal(pidAlive(gcPid), false, "cleanup must kill SIGTERM-ignoring grandchild via .pgid.json");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, cmdEntry.instance_id)), { run_id: run.task_id, instance_id: cmdEntry.instance_id }).state, "released", "cleanup after verified kill must release ownership");
	assert.equal(evaluateOwnershipDependencies({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		token: run.token,
		waitingFor: [cmdEntry.instance_id],
		topology: "graph",
		instanceId: contEntry.instance_id,
		roster: run.pane_manifest,
	}).admitted, true, "contender must be admitted once cleanup verifies kill and releases ownership");
	const stAfterSub = f.service.status(run.task_id, f.cwd);
	const cmdAfterSub = stAfterSub.agents.find(a => a.node_id === "trap_cmd")!;
	assert.equal(cmdAfterSub.state, "closed");
	assert.equal(cmdAfterSub.ownership_status, "released");
	assert.equal(cmdAfterSub.execution, "needs_attention");
	const contAfterSub = stAfterSub.agents.find(a => a.node_id === "contender")!;
	assert.equal(contAfterSub.ownership_status, undefined, "bootstrap_status must report contender admitted/not waiting once command cleanup releases ownership");
	assert.equal(contAfterSub.ownership_waiting_on, undefined);

	// 2. Unverifiable group at cleanup time (both unconfirmable kill via service seam AND corrupt .pgid.json) keeps ownership held with named cause
	const unvPidFile = join(f.cwd, "t4a-unv.pid");
	const unvRun = await f.service.generate({
		topology: "graph",
		task: "Unverifiable cleanup keeps ownership",
		cancel_grace_ms: 20,
		project_cwd: f.cwd,
		agents: [{
			kind: "command",
			node_id: "unv_cmd",
			write_paths: ["t4a-unv.txt"],
			command: process.execPath,
			args: ["-e", `
				const fs = require("node:fs");
				const { spawn } = require("node:child_process");
				const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
				gc.unref();
				fs.writeFileSync(${JSON.stringify(unvPidFile)}, String(gc.pid));
				process.exit(0);
			`],
		}],
	}, model);
	const unvEntry = unvRun.pane_manifest[0];
	const dUnv = createCommandDriver(join(unvRun.session_dir, `${unvEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await dUnv.start();
	await dUnv.beforeStart();
	await dUnv.waitUntilSettled();
	const unvGcPid = Number(readFileSync(unvPidFile, "utf8").trim());
	trackedPids.push(unvGcPid);
	const unvPg = readJson<{ pgid: number }>(commandProcessGroupPath(unvRun.session_dir, unvEntry.instance_id));

	let unvKillCalls = 0;
	const unvService = new BootstrapService({
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		extensionDir: realpathSync(join(import.meta.dirname, "..")),
		stateDir: f.stateDir,
		home: f.home,
		pollMs: 5,
		killProcessGroup: async () => { unvKillCalls++; return false; },
	});
	const failedUnvClean = await unvService.cleanup(unvRun.task_id, undefined, true, f.cwd);
	assert.equal(unvKillCalls, 1, "cleanup must invoke killProcessGroup seam on live process group");
	assert.equal(failedUnvClean.status, "error");
	assert.equal(failedUnvClean.phase, "cleanup-incomplete");
	assert.ok(failedUnvClean.cleanup_errors?.some(e => e.includes(`command process group ${unvPg.pgid} did not terminate`)), JSON.stringify(failedUnvClean.cleanup_errors));
	assert.equal(existsSync(unvRun.session_dir), true, "failed cleanup must keep session_dir");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(unvRun.session_dir, unvEntry.instance_id)), { run_id: unvRun.task_id, instance_id: unvEntry.instance_id }).state, "admitted", "unverifiable group at cleanup must keep ownership held");

	// Now real service full cleanup kills the real grandchild and releases ownership!
	const fixedClean = await f.service.cleanup(unvRun.task_id, undefined, false, f.cwd);
	assert.equal(fixedClean.status, "cleaned");
	for (let i = 0; i < 20 && pidAlive(unvGcPid); i++) await delay(25);
	assert.equal(pidAlive(unvGcPid), false);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(unvRun.session_dir, unvEntry.instance_id)), { run_id: unvRun.task_id, instance_id: unvEntry.instance_id }).state, "released");

	// 3. Agent node with needs_attention disposition + released ownership MUST STILL block contender (only command nodes release on cleanup)
	const agentBlockRun = await f.service.generate({
		topology: "graph",
		task: "Agent needs_attention still blocks even with released ownership",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "ag_writer", persona: "first", write_paths: ["ag-shared.txt"], sub_task: "Write" },
			{ node_id: "ag_contender", persona: "first", write_paths: ["ag-shared.txt"], sub_task: "Wait" },
		],
	}, model);
	const agW = agentBlockRun.pane_manifest.find(e => e.node_id === "ag_writer")!;
	const agC = agentBlockRun.pane_manifest.find(e => e.node_id === "ag_contender")!;
	atomicJson(dispositionPath(agentBlockRun.session_dir, agW.instance_id), {
		version: 1,
		identity: { run_id: agentBlockRun.task_id, node_id: agW.node_id, persona_name: agW.persona_name, attempt_id: agW.attempt_id, instance_id: agW.instance_id },
		state: "needs_attention",
		reason: "agent restarted after claiming",
		causes: [],
		recorded_at: new Date().toISOString(),
	});
	atomicJson(ownershipPath(agentBlockRun.session_dir, agW.instance_id), ownershipRecord({
		identity: { run_id: agentBlockRun.task_id, node_id: agW.node_id, persona_name: agW.persona_name, attempt_id: agW.attempt_id!, instance_id: agW.instance_id },
		write_paths: ["ag-shared.txt"],
		state: "released",
	}));
	const agEval = evaluateOwnershipDependencies({
		sessionDir: agentBlockRun.session_dir,
		taskId: agentBlockRun.task_id,
		token: agentBlockRun.token,
		waitingFor: [agW.instance_id],
		topology: "graph",
		instanceId: agC.instance_id,
		roster: agentBlockRun.pane_manifest,
	});
	assert.equal(agEval.admitted, false, "agent needs_attention must NOT admit contender even if ownership.json says released");
	assert.equal(agEval.waiting_on[0]?.status, "uncertain");
});

test("Slice T4b: factory settlement, inspect, queue, and readOnlyReport show needs_attention plainly and keep holds active", async t => {
	const f = serviceFixture(t, ["first"], { independentStateRoots: true });
	const trackedPids: number[] = [];
	t.after(() => {
		for (const pid of trackedPids) {
			try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
			try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});
	const bgFile = join(f.cwd, "t4b-bg.pid");
	const dbPath = join(f.root, "factory-state", "factories.sqlite");
	const coordPath = join(f.root, "factory-state", "factory-coordination.sqlite");
	const openFac = () => factoryOperations(dbPath, f.service, { coordinationPath: coordPath });

	const published = openFac()({
		action: "publish",
		name: "cmd-termination-factory",
		draft: {
			topology: "graph",
			task: "Factory command termination test",
			project_cwd: f.cwd,
			agents: [{
				kind: "command",
				node_id: "fac_cmd",
				write_paths: ["fac-out.txt"],
				command: process.execPath,
				args: ["-e", `
					const fs = require("node:fs");
					const { spawn } = require("node:child_process");
					const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });
					bg.unref();
					fs.writeFileSync(${JSON.stringify(bgFile)}, String(bg.pid));
					console.log(JSON.stringify({ ok: true }));
				`],
			}],
		},
		sessionModel: model,
	});
	const auth = createManagerAuthority({ pi_session_id: "mgr-t4b", pi_session_file: join(f.root, "mgr-t4b.jsonl") });
	openFac()({ action: "resume", factory_id: published.factory_id, authority: auth });
	openFac()({ action: "submit", factory_id: published.factory_id, reference: "t4b-1", brief: "Run 1", authority: auth });
	openFac()({ action: "submit", factory_id: published.factory_id, reference: "t4b-2", brief: "Queued Run 2", authority: auth });

	const launched = await openFac()({ action: "launch", factory_id: published.factory_id, authority: auth });
	const cmdEntry = launched.manifest.pane_manifest[0];
	const driver = createCommandDriver(join(launched.manifest.session_dir, `${cmdEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await driver.start();
	await driver.beforeStart();
	await driver.waitUntilSettled();
	if (existsSync(bgFile)) trackedPids.push(Number(readFileSync(bgFile, "utf8").trim()));

	// Settlement observations treat it as needs_attention & unsettled/unknown, NOT cleanly failed/settled
	const settleAttempt = await openFac()({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	assert.equal(settleAttempt.settled, false, "unconfirmed termination needs_attention must NOT settle");

	// Factory inspect shows needs_attention, held capacity, resume_risk, and termination cause
	const inspected = openFac()({ action: "inspect", factory_id: published.factory_id });
	assert.equal(inspected.capacity.factory_slot, "held");
	assert.equal(inspected.capacity.checkout_slot, "held");
	assert.equal(inspected.head_status.eligible, false);
	assert.equal(inspected.head_status.blocking_kind, "factory_held");
	const att = inspected.attempts[0];
	assert.equal(att.settlement?.outcome, "needs_attention");
	assert.equal(att.settlement?.execution_settlement.state, "unknown");
	assert.match(att.settlement?.execution_settlement.reason ?? "", /termination could not be confirmed/);
	assert.ok(att.settlement?.resume_risk.some(r => r.includes("holds write ownership")));
	assert.ok(inspected.attention.some(item => item.reason.includes("needs_attention")));
	assert.ok(inspected.attention.some(item => item.reason.includes("termination could not be confirmed")));

	// Queue view shows needs_attention plainly (not failed, not succeeded, not hidden as uncertain)
	const qView = buildQueueView(inspected);
	assert.equal(qView.inputs[0].run_outcome, "needs_attention");
	const qTable = formatQueueTable(qView);
	assert.match(qTable, /\bt4b-1\b[^\n]*\bneeds[ _]attention\b/);

	// Factory-managed reason text must NOT recommend bootstrap_cleanup and MUST tell operator to kill pgid by hand, verify exited, then /factory clear
	const facDisp = parseDisposition(readJson(dispositionPath(launched.manifest.session_dir, cmdEntry.instance_id)), {
		run_id: launched.task_id,
		instance_id: cmdEntry.instance_id,
		kind: "command",
		command: cmdEntry.command,
		args: cmdEntry.args,
		working_directory: cmdEntry.working_directory,
		version: COMMAND_VERSION,
	});
	assert.equal(facDisp.state, "needs_attention");
	assert.match(facDisp.reason, new RegExp(`kill process group ${facDisp.command_evidence!.process_group_id} by hand, verify it has exited, then clear the hold with /factory clear`));
	assert.doesNotMatch(facDisp.reason, /bootstrap_cleanup/);

	// Read-only report shows needs_attention and termination cause
	const roReport = f.service.readOnlyReport(launched.task_id, f.cwd);
	assert.equal(roReport.complete, false);
	assert.equal(roReport.outcome.state, "needs_attention");
	assert.ok(roReport.issues.some(issue => issue.includes("termination could not be confirmed")));
	assert.equal(roReport.unreported[0]?.execution, "needs_attention");

	// buildMarkdownReport surfaces termination_error on both executed failure and not-executed cancelled entries
	const mdEvidence: CommandEvidence = {
		version: 1,
		command: process.execPath,
		args: [],
		working_directory: f.cwd,
		exit_code: null,
		signal: null,
		started_at: new Date().toISOString(),
		finished_at: new Date().toISOString(),
		duration_ms: 12,
		process_group_id: 12345,
		termination_error: "command exited without exit code or signal observation",
		stdout_bytes: 0,
		stderr_bytes: 0,
	};
	const mdReport = buildMarkdownReport([
		{
			kind: "command",
			agent_name: "cmd_fail",
			node_id: "cmd_fail",
			status: "failure",
			summary: "failed",
			detail: "detail",
			command_evidence: mdEvidence,
		},
		{
			kind: "command",
			agent_name: "cmd_cancel",
			node_id: "cmd_cancel",
			status: "cancelled",
			summary: "cancelled",
			detail: "",
			causes: [],
			command_evidence: mdEvidence,
		},
	]);
	assert.equal((mdReport.match(/termination_error=command exited without exit code or signal observation/g) ?? []).length, 2);

	// Negative guards:
	// 1. Corrupt/missing/admitted ownership with needs_attention keeps contender refused; only "released" admits
	assert.equal(deriveQueueOutcome({
		state: "cleared",
		settlement: {
			evidence_unreadable: false,
			cancellation: { intent: "none" },
			resource_closure: { state: "unknown", recorded_closed: [], not_recorded_closed: [] },
			execution_settlement: { state: "unknown", reason: "worker vanished" },
			outcome: "needs_attention",
			resume_risk: [],
			attention: [],
			capacity_release: "released",
		},
	} as any), "uncertain", "cleared attempt with unknown execution settlement must remain uncertain");
	assert.equal(deriveQueueOutcome({
		uncertainty: ["corrupt manifest"],
		settlement: {
			evidence_unreadable: false,
			cancellation: { intent: "none" },
			resource_closure: { state: "unknown", recorded_closed: [], not_recorded_closed: [] },
			execution_settlement: { state: "unknown", reason: "corrupt" },
			outcome: "needs_attention",
			resume_risk: [],
			attention: [],
			capacity_release: "held",
		},
	} as any), "uncertain", "attempt uncertainty must still override outcome=needs_attention");

	// 2. killProcessGroup returning true while processGroupAlive still returns true MUST still fail closed as needs_attention (!pgKilled || pgAlive guard)
	const f2 = serviceFixture(t, ["first"], { independentStateRoots: true });
	const pgStillAliveRun = await f2.service.generate({
		topology: "graph",
		task: "kill true but pgAlive true fails closed",
		project_cwd: f2.cwd,
		agents: [{
			kind: "command",
			node_id: "still_alive_cmd",
			write_paths: ["still-alive.txt"],
			command: process.execPath,
			args: ["-e", "console.log(JSON.stringify({ ok: true }))"],
		}],
	});
	const saEntry = pgStillAliveRun.pane_manifest[0];
	const dSa = createCommandDriver(join(pgStillAliveRun.session_dir, `${saEntry.instance_id}.config.json`), {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => true,
		processGroupAlive: () => true,
	});
	await dSa.start();
	await dSa.beforeStart();
	await dSa.waitUntilSettled();
	assert.equal(existsSync(resultPath(pgStillAliveRun.session_dir, saEntry.instance_id)), false);
	assert.equal(parseDisposition(readJson(dispositionPath(pgStillAliveRun.session_dir, saEntry.instance_id)), {
		run_id: pgStillAliveRun.task_id, instance_id: saEntry.instance_id,
	}).state, "needs_attention");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(pgStillAliveRun.session_dir, saEntry.instance_id)), {
		run_id: pgStillAliveRun.task_id, instance_id: saEntry.instance_id,
	}).state, "admitted");
	// Corrupt ownership record alongside needs_attention disposition must still refuse contender
	writeFileSync(ownershipPath(pgStillAliveRun.session_dir, saEntry.instance_id), "{corrupt-own");
	assert.equal(evaluateOwnershipDependencies({
		sessionDir: pgStillAliveRun.session_dir,
		taskId: pgStillAliveRun.task_id,
		token: pgStillAliveRun.token,
		waitingFor: [saEntry.instance_id],
		topology: "graph",
		instanceId: "a2-contender",
		roster: [
			{ instance_id: saEntry.instance_id, node_id: saEntry.node_id, persona_name: saEntry.persona_name, kind: "command", command: saEntry.command, args: saEntry.args, working_directory: saEntry.working_directory },
			{ instance_id: "a2-contender", node_id: "contender", persona_name: "first" },
		],
	}).admitted, false);
});

import { readFinalization as readReviewFinalization, revisionReserved } from "./review-loop.ts";
import { publicInspect as inspectFactoryDefinition } from "../factory/viewer/inspect.ts";

test("Command decision node: exit 0 approves, non-zero rejects with sanitized clipped excerpts, revision fixes and approves, and downstream runs", async t => {
	const f = await runFixture(t, {
		topology: "graph",
		task: "Command decision revision loop",
		cleanup: "on_success",
		cleanup_settle_ms: 0,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build until gate passes" },
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["build"],
				command: process.execPath,
				args: [
					"-e",
					`const fs = require("node:fs"); if (fs.existsSync("fixed.flag")) { console.log("ALL_PASSED"); process.exit(0); } console.log("STDOUT_FAIL_INFO"); console.error("\\x1b[31mTEST_FAIL\\x1b[0m\\x07"); process.exit(1);`,
				],
				decision: { on_reject: "build", max_revisions: 2 },
			},
			{
				kind: "command",
				node_id: "pkg",
				depends_on: ["gate"],
				command: process.execPath,
				args: ["-e", `require("node:fs").writeFileSync("packaged.flag", "done"); console.log(JSON.stringify({ packaged: true }))`],
			},
		],
	});

	const build = f.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gate = f.nodes.get("gate")!;
	const pkg = f.nodes.get("pkg")!;

	// Intercept build's attempt 2 before_agent_start message to verify clipped sanitized command output reaches it.
	const origBuildBeforeStart = build.beforeStart;
	let revisionPromptText = "";
	build.beforeStart = async (event: any) => {
		const res = await origBuildBeforeStart(event);
		if (res?.message?.customType === "bootstrap-revision-assignment") {
			revisionPromptText = res.message.content;
		}
		return res;
	};

	// Attempt 1: build completes -> gate exits 1 -> rejects with verdict=changes_requested, sanitized excerpts, parked state
	await build.complete({ status: "success", summary: "Draft 1", detail: "no flag yet" });
	await gate.deliverNotification(build);

	const gate1Path = resultPath(f.run.session_dir, `${gate.config.instance_id}.1`);
	const gate1 = parseCompletion(readJson(gate1Path), {
		run_id: f.run.task_id,
		instance_id: gate.config.instance_id,
		node_id: "gate",
		persona_name: "gate",
		attempt_id: `${gate.config.instance_id}.1`,
		kind: "command",
		command: gate.config.command,
		args: gate.config.args,
		working_directory: gate.config.working_directory,
		version: COMMAND_VERSION,
	});
	assert.equal(gate1.result.status, "success");
	assert.deepEqual(gate1.result.outputs, { verdict: "changes_requested" });
	assert.equal(gate1.result.command_evidence?.exit_code, 1);
	assert.match(gate1.result.command_evidence?.stderr_excerpt ?? "", /TEST_FAIL/);
	assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(gate1.result.command_evidence?.stderr_excerpt ?? ""), false, "control chars must be stripped/escaped from excerpt");
	assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(gate1.result.detail), false, "control chars must be stripped/escaped from detail");
	assert.equal(revisionReserved(f.run.session_dir, f.run.task_id, f.run.review_plan!.loops[0], 2), true);
	assert.equal(readReviewFinalization(f.run.session_dir, f.run.task_id, f.run.review_plan!.loops[0], gate.config.instance_id), undefined);

	const midStatus = f.status();
	assert.equal(midStatus.outcome.terminal, false);
	assert.equal(midStatus.agents.find(a => a.node_id === "gate")?.parked, true);

	// Attempt 2: build receives revision feedback containing sanitized command output, fixes flag, completes -> gate approves -> pkg runs
	await build.deliverNotification(gate);
	assert.match(revisionPromptText, /TEST_FAIL/);
	assert.match(revisionPromptText, /STDOUT_FAIL_INFO/);
	assert.match(revisionPromptText, /verdict="changes_requested"/);
	assert.equal(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(revisionPromptText), false, "revision message must not contain raw control chars");

	writeFileSync(join(f.cwd, "fixed.flag"), "ok");
	await build.complete({ status: "success", summary: "Draft 2", detail: "fixed flag" });
	await gate.deliverNotification(build);

	const gate2Path = resultPath(f.run.session_dir, `${gate.config.instance_id}.2`);
	const gate2 = parseCompletion(readJson(gate2Path), {
		run_id: f.run.task_id,
		instance_id: gate.config.instance_id,
		node_id: "gate",
		persona_name: "gate",
		attempt_id: `${gate.config.instance_id}.2`,
		kind: "command",
		command: gate.config.command,
		args: gate.config.args,
		working_directory: gate.config.working_directory,
		version: COMMAND_VERSION,
	});
	assert.equal(gate2.result.status, "success");
	assert.deepEqual(gate2.result.outputs, { verdict: "approve" });
	assert.equal(gate2.result.command_evidence?.exit_code, 0);
	assert.ok(readReviewFinalization(f.run.session_dir, f.run.task_id, f.run.review_plan!.loops[0], gate.config.instance_id));

	await pkg.deliverNotification(gate);
	assert.equal(existsSync(join(f.cwd, "packaged.flag")), true);

	const finalStatus = await f.service.statusWithCleanup(f.run.task_id, f.cwd);
	assert.equal(finalStatus.outcome.state, "succeeded");
	assert.equal(finalStatus.manifest.status, "cleaned", JSON.stringify(finalStatus.manifest.cleanup_errors));
});

test("Command decision node: unexpected exit codes, spawn/timeout/signal/unconfirmed-kill settle loop immediately without spending revision budget; max_revisions exhausts cleanly", async t => {
	// 1. Unexpected exit code (outside reject_exit_codes) -> status: "failure", NO verdict, NO revision reserved
	const fUnexp = await runFixture(t, {
		topology: "graph",
		task: "Unexpected exit code settles loop",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["build"],
				command: process.execPath,
				args: ["-e", "console.error('fatal config error'); process.exit(2);"],
				decision: { on_reject: "build", reject_exit_codes: [1], max_revisions: 3 },
			},
			{ node_id: "after", persona: "second", depends_on: ["gate"], sub_task: "After" },
		],
	});
	const bUnexp = fUnexp.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gUnexp = fUnexp.nodes.get("gate")!;
	const aUnexp = fUnexp.nodes.get("after")! as ReturnType<typeof workerFromConfig>;
	await bUnexp.complete({ status: "success", summary: "Draft", detail: "ok" });
	await gUnexp.deliverNotification(bUnexp);

	const gUnexpRes = readJson<any>(resultPath(fUnexp.run.session_dir, `${gUnexp.config.instance_id}.1`));
	assert.equal(gUnexpRes.result.status, "failure");
	assert.equal(gUnexpRes.result.outputs?.verdict, undefined);
	assert.equal(gUnexpRes.result.command_evidence.exit_code, 2);
	assert.equal(revisionReserved(fUnexp.run.session_dir, fUnexp.run.task_id, fUnexp.run.review_plan!.loops[0], 2), false, "unexpected exit must not spend revision budget");
	assert.ok(readReviewFinalization(fUnexp.run.session_dir, fUnexp.run.task_id, fUnexp.run.review_plan!.loops[0], gUnexp.config.instance_id));
	assert.equal(fUnexp.status().agents.find(a => a.node_id === "after")?.execution, "blocked");
	assert.equal(fUnexp.status().outcome.state, "failed");

	// 2. Spawn error, timeout, and signal termination -> status: "failure", NO verdict, NO revision reserved
	for (const errCase of [
		{ name: "spawn", command: "/nonexistent/binary/command-decision-missing", args: [] as string[], extra: {} },
		{ name: "timeout", command: process.execPath, args: ["-e", "setTimeout(() => {}, 5000)"], extra: { task_timeout_ms: 150 } },
		{ name: "signal", command: process.execPath, args: ["-e", "process.kill(process.pid, 'SIGTERM')"], extra: {} },
	]) {
		const fx = await runFixture(t, {
			topology: "graph",
			task: `Command decision ${errCase.name}`,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					kind: "command",
					node_id: "gate",
					depends_on: ["build"],
					command: errCase.command,
					args: errCase.args,
					...errCase.extra,
					decision: { on_reject: "build", max_revisions: 2 },
				},
			],
		});
		const b = fx.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
		const g = fx.nodes.get("gate")!;
		await b.complete({ status: "success", summary: "Draft", detail: "ok" });
		await g.deliverNotification(b);
		const res = readJson<any>(resultPath(fx.run.session_dir, `${g.config.instance_id}.1`));
		assert.equal(res.result.status, "failure", `${errCase.name} must record failure`);
		assert.equal(res.result.outputs?.verdict, undefined, `${errCase.name} must have no verdict`);
		assert.equal(revisionReserved(fx.run.session_dir, fx.run.task_id, fx.run.review_plan!.loops[0], 2), false, `${errCase.name} must not reserve revision`);
		assert.ok(readReviewFinalization(fx.run.session_dir, fx.run.task_id, fx.run.review_plan!.loops[0], g.config.instance_id));
		assert.equal(fx.status().outcome.state, "failed");
	}

	// 3. Unconfirmed process-group termination -> needs_attention disposition, NO result, NO revision reserved
	const pgRun = await fUnexp.service.generate({
		topology: "graph",
		task: "Unconfirmed kill on command decision",
		project_cwd: fUnexp.cwd,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{ kind: "command", node_id: "gate", depends_on: ["build"], write_paths: ["src"], command: process.execPath, args: ["-e", "process.exit(1)"], decision: { on_reject: "build" } },
		],
	}, model);
	const pgBuild = workerFromConfig(t, join(pgRun.session_dir, "a1-build.config.json"), { model });
	await pgBuild.start();
	await pgBuild.beforeStart();
	await pgBuild.complete({ status: "success", summary: "Draft", detail: "ok" });
	const pgGateCfgPath = join(pgRun.session_dir, "a2-gate.config.json");
	const pgGateDriver = createCommandDriver(pgGateCfgPath, {
		skipComsServer: true,
		pollMs: 10,
		killProcessGroup: async () => false,
		processGroupAlive: () => true,
	});
	await pgGateDriver.start();
	await pgGateDriver.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: "session-a1-build" },
			content: pgBuild.sent.findLast(c => c.name === "coms_send")!.params.prompt,
		},
	});
	await pgGateDriver.waitUntilSettled();
	assert.equal(existsSync(resultPath(pgRun.session_dir, "a2-gate.1")), false);
	assert.equal(parseDisposition(readJson(dispositionPath(pgRun.session_dir, "a2-gate.1")), { run_id: pgRun.task_id, instance_id: "a2-gate", attempt_id: "a2-gate.1" }).state, "needs_attention");
	assert.equal(revisionReserved(pgRun.session_dir, pgRun.task_id, pgRun.review_plan!.loops[0], 2), false);

	// 4. Exhausting max_revisions=1 with on_exhausted="failed" settles loop as failed
	const fExh = await runFixture(t, {
		topology: "graph",
		task: "Exhausted command decision",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{ kind: "command", node_id: "gate", depends_on: ["build"], command: process.execPath, args: ["-e", "console.error('still failing'); process.exit(1)"], decision: { on_reject: "build", max_revisions: 1, on_exhausted: "failed" } },
			{ node_id: "after", persona: "second", depends_on: ["gate"], sub_task: "After" },
		],
	});
	const bExh = fExh.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gExh = fExh.nodes.get("gate")!;
	const aExh = fExh.nodes.get("after")! as ReturnType<typeof workerFromConfig>;
	await bExh.complete({ status: "success", summary: "B1", detail: "v1" });
	await gExh.deliverNotification(bExh);
	await bExh.deliverNotification(gExh);
	await bExh.complete({ status: "success", summary: "B2", detail: "v2" });
	await gExh.deliverNotification(bExh);
	assert.ok(readReviewFinalization(fExh.run.session_dir, fExh.run.task_id, fExh.run.review_plan!.loops[0], gExh.config.instance_id));
	assert.equal(fExh.status().agents.find(a => a.node_id === "gate")?.execution, "failed");
	assert.equal(fExh.status().agents.find(a => a.node_id === "after")?.execution, "blocked");
	assert.equal(fExh.status().outcome.state, "failed");
});

test("Command decision node: stdout envelope contradictions, anti-forgery, and artifact requirements", async t => {
	const cases = [
		{ name: "exit 0 partial envelope", code: 0, stdout: JSON.stringify({ status: "partial", summary: "not done" }) },
		{ name: "exit 0 failure envelope", code: 0, stdout: JSON.stringify({ status: "failure", summary: "errored" }) },
		{ name: "exit 0 contradictory verdict", code: 0, stdout: JSON.stringify({ outputs: { verdict: "changes_requested" } }) },
		{ name: "exit 1 forged approve envelope", code: 1, stdout: JSON.stringify({ outputs: { verdict: "approve" } }) },
		{ name: "exit 1 forged approve plain json", code: 1, stdout: JSON.stringify({ verdict: "approve" }) },
		{ name: "exit 1 failure envelope", code: 1, stdout: JSON.stringify({ status: "failure", summary: "crashed" }) },
	];
	for (const c of cases) {
		const fx = await runFixture(t, {
			topology: "graph",
			task: `Envelope guard ${c.name}`,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					kind: "command",
					node_id: "gate",
					depends_on: ["build"],
					command: process.execPath,
					args: ["-e", `process.stdout.write(${JSON.stringify(c.stdout)}); process.exit(${c.code});`],
					decision: { on_reject: "build" },
				},
			],
		});
		const b = fx.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
		const g = fx.nodes.get("gate")!;
		await b.complete({ status: "success", summary: "Draft", detail: "ok" });
		await g.deliverNotification(b);
		const res = readJson<any>(resultPath(fx.run.session_dir, `${g.config.instance_id}.1`));
		assert.equal(res.result.status, "failure", `${c.name} must fail closed`);
		assert.equal(res.result.outputs?.verdict, undefined, `${c.name} must not record a verdict`);
		assert.equal(revisionReserved(fx.run.session_dir, fx.run.task_id, fx.run.review_plan!.loops[0], 2), false, `${c.name} must not reserve revision`);
		assert.equal(fx.status().outcome.state, "failed");
	}

	// Required artifact paths honored on command decision approval: missing fails closed, present approves with sha256
	const fArtMissing = await runFixture(t, {
		topology: "graph",
		task: "Command decision missing artifact",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["build"],
				command: process.execPath,
				args: ["-e", "process.exit(0)"],
				output_contract: { required_artifact_paths: ["dist/report.txt"] },
				decision: { on_reject: "build" },
			},
		],
	});
	const bArtM = fArtMissing.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gArtM = fArtMissing.nodes.get("gate")!;
	await bArtM.complete({ status: "success", summary: "Draft", detail: "ok" });
	await gArtM.deliverNotification(bArtM);
	const artMRes = readJson<any>(resultPath(fArtMissing.run.session_dir, `${gArtM.config.instance_id}.1`));
	assert.equal(artMRes.result.status, "failure");
	assert.equal(artMRes.result.outputs?.verdict, undefined);

	const fArtOk = await runFixture(t, {
		topology: "graph",
		task: "Command decision present artifact",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["build"],
				command: process.execPath,
				args: ["-e", `const fs = require("node:fs"); fs.mkdirSync("dist", { recursive: true }); fs.writeFileSync("dist/report.txt", "ok"); process.exit(0);`],
				output_contract: { required_artifact_paths: ["dist/report.txt"] },
				decision: { on_reject: "build" },
			},
		],
	});
	const bArtOk = fArtOk.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gArtOk = fArtOk.nodes.get("gate")!;
	await bArtOk.complete({ status: "success", summary: "Draft", detail: "ok" });
	await gArtOk.deliverNotification(bArtOk);
	const artOkRes = readJson<any>(resultPath(fArtOk.run.session_dir, `${gArtOk.config.instance_id}.1`));
	assert.equal(artOkRes.result.status, "success");
	assert.equal(artOkRes.result.outputs.verdict, "approve");
	assert.equal(artOkRes.result.artifacts?.[0]?.path, "dist/report.txt");
	assert.ok(artOkRes.result.artifacts?.[0]?.sha256);
});

test("Command decision node: real subprocess + real Unix Coms sockets revision loop and factory publish/inspect/launch", async t => {
	const f = serviceFixture(t, ["first"], { independentStateRoots: true });
	const extensionDir = realpathSync(join(import.meta.dirname, ".."));
	const runnerPath = join(extensionDir, "bootstrap", "command-runner.ts");
	const spawnedRunners: ReturnType<typeof spawn>[] = [];
	t.after(() => {
		for (const p of spawnedRunners) {
			try { if (p.pid) process.kill(-p.pid, "SIGKILL"); } catch { /* ignore */ }
		}
	});

	const realLoopRun = await f.service.generate({
		topology: "graph",
		task: "Real subprocess command decision loop",
		project_cwd: f.cwd,
		agents: [
			{
				kind: "command",
				node_id: "cmd_build",
				command: process.execPath,
				args: [
					"-e",
					`const fs = require("node:fs"); if (fs.existsSync("attempt1.seen")) { fs.writeFileSync("built.flag", "v2"); console.log("built v2"); } else { fs.writeFileSync("attempt1.seen", "1"); console.log("built v1"); }`,
				],
			},
			{
				kind: "command",
				node_id: "cmd_gate",
				depends_on: ["cmd_build"],
				command: process.execPath,
				args: [
					"-e",
					`const fs = require("node:fs"); if (fs.existsSync("built.flag")) { console.log("gate pass"); process.exit(0); } console.error("missing built.flag"); process.exit(1);`,
				],
				decision: { on_reject: "cmd_build", reject_exit_codes: [1], max_revisions: 2 },
			},
		],
	}, model);
	assert.equal(realLoopRun.status, "applied", realLoopRun.error);

	for (const entry of realLoopRun.pane_manifest) {
		const cfgPath = join(realLoopRun.session_dir, `${entry.instance_id}.config.json`);
		const child = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", cfgPath], {
			cwd: f.cwd,
			detached: true,
			stdio: "ignore",
		});
		spawnedRunners.push(child);
	}
	await Promise.all(spawnedRunners.map(child => new Promise<void>((resolveChild, rejectChild) => {
		const timer = setTimeout(() => rejectChild(new Error("Timed out waiting for command-runner subprocesses")), 20_000);
		child.on("exit", code => {
			clearTimeout(timer);
			if (code === 0) resolveChild();
			else rejectChild(new Error(`command-runner exited with code ${code}`));
		});
	})));

	const finalStatus = f.service.status(realLoopRun.task_id, f.cwd);
	assert.equal(finalStatus.outcome.state, "succeeded");
	const gateAgent = finalStatus.agents.find(a => a.node_id === "cmd_gate")!;
	assert.equal(gateAgent.attempt_id, `${gateAgent.instance_id}.2`);
	assert.equal(gateAgent.last_verdict, "approve");
	assert.equal(gateAgent.finalized, true);

	// Factory publish + summarizeNodePolicies + viewer inspect support command decision nodes
	const factory = factoryOperations(join(f.root, "factory-state", "factories.sqlite"), f.service);
	const receipt = factory({
		action: "publish",
		name: "cmd-decision-factory",
		sessionModel: { ...model, thinkingLevel: "low" },
		draft: {
			topology: "graph",
			task: "Factory with command decision node",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{ kind: "command", node_id: "check", command: process.execPath, args: ["-e", "process.exit(0)"], depends_on: ["build"], decision: { on_reject: "build", reject_exit_codes: [1] } },
			],
		},
	});
	const inspected = factory({ action: "inspect", factory_id: receipt.factory_id });
	assert.equal(inspected.node_policies?.check?.kind, "command");
	const viewerInspect = inspectFactoryDefinition(inspected as any, receipt.factory_id);
	const checkNode = viewerInspect.definition.nodes.find((n: any) => n.id === "check")!;
	assert.equal(checkNode.kind, "command");
	assert.equal((checkNode.decision as any).field, "verdict");
	assert.deepEqual((checkNode.decision as any).reject_exit_codes, [1]);

	const auth = createManagerAuthority({ pi_session_id: "cmd-decision-launch" });
	factory({ action: "resume", factory_id: receipt.factory_id, authority: auth });
	factory({ action: "submit", factory_id: receipt.factory_id, reference: "cmd-launch-1", brief: "Launch command decision", authority: auth });
	const launched = await factory({ action: "launch", factory_id: receipt.factory_id, authority: auth });
	revokeManagerAuthority(auth);
	assert.equal(launched.manifest.review_plan?.loops.length, 1);
	assert.equal(launched.manifest.review_plan?.loops[0].field, "verdict");
	assert.equal(launched.manifest.review_plan?.loops[0].reject, "changes_requested");
	assert.deepEqual(launched.manifest.review_plan?.loops[0].reject_exit_codes, [1]);
});

test("Fix round 1 (BLOCKING 1): cancelling running or parked command loop members records cancelled and rejects genuinely mismatched cancel records", async t => {
	// (a) Cancel DURING a running command decision node -> cancelled (never needs_attention), pgid dead, ownership released, no revision spent
	{
		const f = serviceFixture(t, ["first"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "Cancel running command decision",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					kind: "command",
					node_id: "gate",
					depends_on: ["build"],
					write_paths: ["src"],
					command: process.execPath,
					args: ["-e", "setTimeout(() => {}, 10000)"],
					decision: { on_reject: "build", max_revisions: 2 },
				},
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const build = workerFromConfig(t, join(run.session_dir, "a1-build.config.json"), { model });
		const gate = createCommandDriver(join(run.session_dir, "a2-gate.config.json"), { skipComsServer: true, pollMs: 15 });
		t.after(() => gate.shutdown("quit"));
		await build.start();
		await build.beforeStart();
		await gate.start();
		await build.complete({ status: "success", summary: "Built", detail: "ok" });
		const wakePromise = gate.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: {
				customType: "coms-inbound",
				details: { sender_session: "session-a1-build" },
				content: build.sent.findLast(c => c.name === "coms_send")!.params.prompt,
			},
		});
		const pgFile = commandProcessGroupPath(run.session_dir, "a2-gate.1");
		for (let i = 0; i < 100 && !existsSync(pgFile); i++) await new Promise(r => setTimeout(r, 15));
		assert.equal(existsSync(pgFile), true, "running command decision node must publish .pgid.json");
		const pg = readJson<any>(pgFile);
		await f.service.cancel(run.task_id, { cwd: f.cwd, agents: ["gate"], reason: "Operator cancelled running gate" });
		await Promise.all([wakePromise, gate.waitUntilSettled()]);

		assert.equal(processGroupAlive(pg.pgid, pg.start_time), false, "cancelled command pgid must be killed");
		assert.equal(existsSync(resultPath(run.session_dir, "a2-gate.1")), false);
		const disp = readJson<any>(dispositionPath(run.session_dir, "a2-gate.1"));
		assert.equal(disp.state, "cancelled");
		assert.equal(disp.reason, "Operator cancelled running gate");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, "a2-gate")), { run_id: run.task_id, instance_id: "a2-gate" }).state, "released");
		assert.equal(revisionReserved(run.session_dir, run.task_id, run.review_plan!.loops[0], 2), false);
		const st = f.service.status(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "gate")?.execution, "cancelled");
	}

	// (b) Cancel while a command member of a loop is PARKED waiting for revision -> cancelled on reserved attempt 2 (never needs_attention)
	{
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "Cancel parked command loop member",
			project_cwd: f.cwd,
			agents: [
				{
					kind: "command",
					node_id: "cmd_build",
					write_paths: ["src"],
					command: process.execPath,
					args: ["-e", "process.exit(0)"],
				},
				{
					kind: "command",
					node_id: "cmd_gate",
					depends_on: ["cmd_build"],
					command: process.execPath,
					args: ["-e", "process.exit(1)"],
					decision: { on_reject: "cmd_build", max_revisions: 2 },
				},
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const cmdBuildInst = run.pane_manifest.find(e => e.node_id === "cmd_build")!.instance_id;
		const cmdGateInst = run.pane_manifest.find(e => e.node_id === "cmd_gate")!.instance_id;
		const cmdBuild = createCommandDriver(join(run.session_dir, `${cmdBuildInst}.config.json`), { skipComsServer: true, pollMs: 15 });
		const cmdGate = createCommandDriver(join(run.session_dir, `${cmdGateInst}.config.json`), { skipComsServer: true, pollMs: 15 });
		t.after(() => cmdBuild.shutdown("quit"));
		t.after(() => cmdGate.shutdown("quit"));
		await cmdBuild.start();
		await cmdGate.start();
		await cmdBuild.beforeStart();
		await cmdGate.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: {
				customType: "coms-inbound",
				details: { sender_session: `session-${cmdBuildInst}` },
				content: cmdBuild.sent.findLast(c => c.name === "coms_send")!.params.prompt,
			},
		});
		// cmdBuild is now parked waiting on attempt 2, while cmdGate finished attempt 1 (reject -> reserved attempt 2) and is also parked
		assert.equal(revisionReserved(run.session_dir, run.task_id, run.review_plan!.loops[0], 2), true);
		await f.service.cancel(run.task_id, { cwd: f.cwd, agents: ["cmd_build"], reason: "Cancelled parked command loop member" });
		await Promise.all([cmdBuild.waitUntilSettled(), cmdGate.waitUntilSettled()]);

		const bDisp = readJson<any>(dispositionPath(run.session_dir, `${cmdBuildInst}.2`));
		assert.equal(bDisp.state, "cancelled");
		assert.equal(bDisp.reason, "Cancelled parked command loop member");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, cmdBuildInst)), { run_id: run.task_id, instance_id: cmdBuildInst }).state, "released");
		assert.equal(f.service.status(run.task_id, f.cwd).agents.find(a => a.node_id === "cmd_build")?.execution, "cancelled");
	}

	// (c) Non-review command node cancel unchanged, and genuinely mismatched cancel record still fails closed as needs_attention
	{
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const plainRun = await f.service.generate({
			topology: "graph",
			task: "Plain non-review command cancel",
			project_cwd: f.cwd,
			agents: [
				{
					kind: "command",
					node_id: "job",
					write_paths: ["src"],
					command: process.execPath,
					args: ["-e", "setTimeout(() => {}, 10000)"],
				},
			],
		}, model);
		const dJob = createCommandDriver(join(plainRun.session_dir, "a1-job.config.json"), { skipComsServer: true, pollMs: 15 });
		t.after(() => dJob.shutdown("quit"));
		await dJob.start();
		const jobRun = dJob.beforeStart();
		const jobPgFile = commandProcessGroupPath(plainRun.session_dir, "a1-job");
		for (let i = 0; i < 100 && !existsSync(jobPgFile); i++) await new Promise(r => setTimeout(r, 15));
		assert.equal(existsSync(jobPgFile), true);
		await f.service.cancel(plainRun.task_id, { cwd: f.cwd, agents: ["job"], reason: "Operator stopped non-review command" });
		await Promise.all([jobRun, dJob.waitUntilSettled()]);
		const jobDisp = readJson<any>(dispositionPath(plainRun.session_dir, "a1-job"));
		assert.equal(jobDisp.state, "cancelled");
		assert.equal(jobDisp.reason, "Operator stopped non-review command");

		const mismatchRun = await f.service.generate({
			topology: "graph",
			task: "Mismatched cancel identity fails closed",
			project_cwd: f.cwd,
			agents: [
				{
					kind: "command",
					node_id: "build",
					command: process.execPath,
					args: ["-e", "process.exit(0)"],
				},
				{
					kind: "command",
					node_id: "gate",
					depends_on: ["build"],
					command: process.execPath,
					args: ["-e", "process.exit(0)"],
					decision: { on_reject: "build" },
				},
			],
		}, model);
		writeCancelRecord(mismatchRun.session_dir, {
			identity: {
				run_id: "wrong-run-id",
				node_id: "gate",
				persona_name: "gate",
				instance_id: "a2-gate",
			},
			scope: "node",
			reason: "Tampered run_id",
			requestedAt: new Date().toISOString(),
			graceMs: 50,
		});
		const dGate = createCommandDriver(join(mismatchRun.session_dir, "a2-gate.config.json"), { skipComsServer: true, pollMs: 15 });
		await dGate.start();
		await dGate.waitUntilSettled();
		const gateDisp = readJson<any>(dispositionPath(mismatchRun.session_dir, "a2-gate.1"));
		assert.equal(gateDisp.state, "needs_attention");
		assert.match(gateDisp.reason, /unusable cancel record/i);
	}
});

test("Fix round 1 (BLOCKING 2 & surrogate pairs): reject stdout envelope sanitizes and bounds all fields, always appends stderr/stdout excerpts, and clips on code points", async t => {
	const bigScript = `
		const payload = {
			status: "success",
			outputs: { count: 3 },
			summary: "\\x1b[31mbad\\x1b[0m\\x07 " + "S".repeat(1200),
			detail: "\\x1b]0;OSC_TITLE\\x07\\r\\n" + "D".repeat(50000),
			warnings: ["\\x1b[33mwarn\\x07 " + "W".repeat(1200)],
			next_steps: ["\\x1b[32mnext\\x07 " + "N".repeat(1200)],
			metrics: { note: "\\x1b[35mmetric\\x07 " + "M".repeat(1200), failures: 3 }
		};
		console.log(JSON.stringify(payload));
		console.error("STDERR_" + "NEEDLE_LINE \\x1b[31mred\\x07 " + "🚀".repeat(520));
		process.exit(1);
	`;
	const f = await runFixture(t, {
		topology: "graph",
		task: "Reject envelope sanitization and surrogate clipping",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["build"],
				command: process.execPath,
				args: ["-e", bigScript],
				decision: { on_reject: "build", max_revisions: 2 },
			},
		],
	});
	const build = f.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gate = f.nodes.get("gate")!;
	const origBuildBeforeStart = build.beforeStart;
	let revisionPromptText = "";
	build.beforeStart = async (event: any) => {
		const res = await origBuildBeforeStart(event);
		if (res?.message?.customType === "bootstrap-revision-assignment") {
			revisionPromptText = res.message.content;
		}
		return res;
	};

	await build.complete({ status: "success", summary: "Draft 1", detail: "v1" });
	await gate.deliverNotification(build);
	await build.deliverNotification(gate);

	const gRes = readJson<any>(resultPath(f.run.session_dir, `${gate.config.instance_id}.1`));
	assert.equal(gRes.result.status, "success");
	assert.equal(gRes.result.outputs.verdict, "changes_requested");
	const rawControlRe = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
	assert.equal(rawControlRe.test(gRes.result.summary), false);
	assert.ok(Array.from(gRes.result.summary).length <= 1000, "summary clipped to 1000 code points");
	assert.match(gRes.result.summary, /\\x1b\[31mbad\\x1b\[0m\\x07/);

	assert.equal(rawControlRe.test(gRes.result.detail), false);
	assert.ok(gRes.result.detail.length < 4000, `50KB envelope detail must be clipped, got ${gRes.result.detail.length}`);
	assert.equal((gRes.result.detail as any).isWellFormed?.() ?? true, true, "surrogate pairs in clipped excerpt must not be split");
	assert.match(gRes.result.detail, /STDERR_NEEDLE_LINE/);
	assert.match(gRes.result.detail, /\\x1b\]0;OSC_TITLE\\x07/);
	assert.equal(gRes.result.detail.split("STDERR_NEEDLE_LINE").length - 1, 1);

	assert.equal(rawControlRe.test(gRes.result.warnings[0]), false);
	assert.ok(Array.from(gRes.result.warnings[0]).length <= 1000);
	assert.equal(rawControlRe.test(gRes.result.next_steps[0]), false);
	assert.ok(Array.from(gRes.result.next_steps[0]).length <= 1000);
	assert.equal(rawControlRe.test(String(gRes.result.metrics.note)), false);
	assert.ok(Array.from(String(gRes.result.metrics.note)).length <= 1000);
	assert.equal(gRes.result.metrics.failures, 3);

	assert.equal(rawControlRe.test(revisionPromptText), false, "revision message to on_reject must contain zero raw control characters");
	assert.match(revisionPromptText, /STDERR_NEEDLE_LINE/);
	assert.equal(revisionPromptText.split("STDERR_NEEDLE_LINE").length - 1, 1);
});

test("command decision node bounds oversized/deeply-nested/non-string stdout envelopes and yields failure without verdict on excessive depth", async t => {
	// 1. Deeply nested metrics envelope settles as status: "failure" with no verdict (no stack overflow / unsettled needs_attention).
	const deepScript = `
		let obj = 1;
		for (let i = 0; i < 120; i++) obj = { n: obj };
		process.stdout.write(JSON.stringify({ status: "success", summary: "Deep", metrics: obj }));
		process.exit(1);
	`;
	const fDeep = await runFixture(t, {
		topology: "graph",
		task: "Deep envelope bounds",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["build"],
				command: process.execPath,
				args: ["-e", deepScript],
				decision: { on_reject: "build", max_revisions: 2 },
			},
		],
	});
	const buildDeep = fDeep.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gateDeep = fDeep.nodes.get("gate")!;
	await buildDeep.complete({ status: "success", summary: "Draft 1", detail: "v1" });
	await gateDeep.deliverNotification(buildDeep);
	const deepResult = readJson<any>(resultPath(fDeep.run.session_dir, `${gateDeep.config.instance_id}.1`));
	assert.equal(deepResult.result.status, "failure");
	assert.equal(deepResult.result.outputs?.verdict, undefined, "excessive-depth envelope must yield failure with no verdict");
	assert.match(deepResult.result.summary, /depth/i);

	// 2. Massive counts of warnings/next_steps/metrics are bounded and non-string warnings are stringified cleanly.
	const bigScript = `
		const warnings = [{ msg: "obj-warn" }, null, ...Array.from({ length: 5000 }, (_, i) => "w-" + i)];
		const next_steps = [{ step: 1 }, ...Array.from({ length: 5000 }, (_, i) => "n-" + i)];
		const metrics = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["k" + i, i]));
		process.stdout.write(JSON.stringify({ status: "success", summary: "Many", warnings, next_steps, metrics }));
		process.exit(1);
	`;
	const fBig = await runFixture(t, {
		topology: "graph",
		task: "Massive envelope counts",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["build"],
				command: process.execPath,
				args: ["-e", bigScript],
				decision: { on_reject: "build", max_revisions: 2 },
			},
		],
	});
	const buildBig = fBig.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
	const gateBig = fBig.nodes.get("gate")!;
	await buildBig.complete({ status: "success", summary: "Draft 1", detail: "v1" });
	await gateBig.deliverNotification(buildBig);
	const bigResult = readJson<any>(resultPath(fBig.run.session_dir, `${gateBig.config.instance_id}.1`));
	assert.equal(bigResult.result.status, "success");
	assert.equal(bigResult.result.outputs?.verdict, "changes_requested");
	assert.ok((bigResult.result.warnings?.length ?? 0) <= 64, `warnings must be bounded, got ${bigResult.result.warnings?.length}`);
	assert.ok((bigResult.result.next_steps?.length ?? 0) <= 64, `next_steps must be bounded, got ${bigResult.result.next_steps?.length}`);
	assert.ok(Object.keys(bigResult.result.metrics ?? {}).length <= 64, `metrics must be bounded, got ${Object.keys(bigResult.result.metrics ?? {}).length}`);
	assert.equal(bigResult.result.warnings?.[0], '{"msg":"obj-warn"}');
	assert.equal(bigResult.result.next_steps?.[0], '{"step":1}');

	// 3. Over-deep (600 & 20,000 levels) outputs and artifacts fail closed as status: "failure" without verdict on both exit 0 and exit 1, and serialized outputs/artifacts oversize (> 512 KiB) fails closed too.
	for (const code of [0, 1]) {
		for (const depth of [600, 20000]) {
			const deepOutputsScript = `
				let v = 1;
				for (let i = 0; i < ${depth}; i++) v = { n: v };
				process.stdout.write(JSON.stringify({ outputs: { nested: v } }));
				process.exit(${code});
			`;
			const fDeepOut = await runFixture(t, {
				topology: "graph",
				task: `Deep (${depth}) outputs exit ${code}`,
				agents: [
					{ node_id: "build", persona: "first", sub_task: "Build" },
					{ kind: "command", node_id: "gate", depends_on: ["build"], command: process.execPath, args: ["-e", deepOutputsScript], decision: { on_reject: "build", max_revisions: 2 } },
				],
			});
			const bDeepOut = fDeepOut.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
			const gDeepOut = fDeepOut.nodes.get("gate")!;
			await bDeepOut.complete({ status: "success", summary: "Draft", detail: "v1" });
			await gDeepOut.deliverNotification(bDeepOut);
			const outRes = readJson<any>(resultPath(fDeepOut.run.session_dir, `${gDeepOut.config.instance_id}.1`));
			assert.equal(outRes.result.status, "failure", `exit ${code} depth-${depth} outputs must fail closed`);
			assert.equal(outRes.result.outputs?.verdict, undefined, `exit ${code} depth-${depth} outputs must yield no verdict`);
		}

		const deepArtifactsScript = `
			let v = 1;
			for (let i = 0; i < 600; i++) v = { n: v };
			process.stdout.write(JSON.stringify({ status: "success", summary: "A", artifacts: [{ type: "file", path: "a.txt", action: "created", extra: v }] }));
			process.exit(${code});
		`;
		const fDeepArt = await runFixture(t, {
			topology: "graph",
			task: `Deep artifacts exit ${code}`,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{ kind: "command", node_id: "gate", depends_on: ["build"], command: process.execPath, args: ["-e", deepArtifactsScript], decision: { on_reject: "build", max_revisions: 2 } },
			],
		});
		const bDeepArt = fDeepArt.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
		const gDeepArt = fDeepArt.nodes.get("gate")!;
		await bDeepArt.complete({ status: "success", summary: "Draft", detail: "v1" });
		await gDeepArt.deliverNotification(bDeepArt);
		const artRes = readJson<any>(resultPath(fDeepArt.run.session_dir, `${gDeepArt.config.instance_id}.1`));
		assert.equal(artRes.result.status, "failure", `exit ${code} over-deep artifacts must fail closed`);
		assert.equal(artRes.result.outputs?.verdict, undefined, `exit ${code} over-deep artifacts must yield no verdict`);

		// 2,500 and 6,000 real artifacts (within 512 KiB capture limit, even though enrichment exceeds 512 KiB) succeed with provenance intact.
		if (code === 0) {
			for (const count of [2500, 6000]) {
				const fManyArt = await runFixture(t, {
					topology: "team",
					task: `Many real artifacts (${count})`,
					agents: [{
						kind: "command",
						node_id: "bulk",
						command: process.execPath,
						args: ["-e", `
							const fs = require("node:fs");
							fs.mkdirSync("bulk-out", { recursive: true });
							const artifacts = [];
							for (let i = 0; i < ${count}; i++) {
								const p = "bulk-out/f-" + i + ".txt";
								fs.writeFileSync(p, "");
								artifacts.push({ type: "file", path: p, action: "created" });
							}
							process.stdout.write(JSON.stringify({ status: "success", summary: "Bulk ok", outputs: { count: ${count} }, artifacts }));
						`],
					}],
				});
				const bDrv = fManyArt.nodes.get("bulk")!;
				await bDrv.start();
				await bDrv.beforeStart();
				await bDrv.waitUntilSettled();
				const bulkRes = readJson<any>(resultPath(fManyArt.run.session_dir, bDrv.config.instance_id));
				assert.equal(bulkRes.result.status, "success", `${count} real artifacts within 512 KiB stdout must succeed after enrichment`);
				assert.equal(bulkRes.result.outputs?.count, count);
				assert.equal(bulkRes.result.artifacts?.length, count);
				assert.equal(bulkRes.result.artifacts?.[count - 1]?.producer_node_id, "bulk");
				assert.equal(typeof bulkRes.result.artifacts?.[count - 1]?.sha256, "string");
				assert.equal(bulkRes.result.artifacts?.[count - 1]?.size_bytes, 0);
			}

			// Stdout exceeding 512 KiB capture limit is truncated and treated as non-JSON (plain exit-0 success without JSON outputs).
			const fOverCapture = await runFixture(t, {
				topology: "team",
				task: "Stdout over 512 KiB capture behaves as non-JSON",
				agents: [{
					kind: "command",
					node_id: "big_stdout",
					command: process.execPath,
					args: ["-e", `process.stdout.write(JSON.stringify({ outputs: { big: "x".repeat(600 * 1024) } }));`],
				}],
			});
			const oDrv = fOverCapture.nodes.get("big_stdout")!;
			await oDrv.start();
			await oDrv.beforeStart();
			await oDrv.waitUntilSettled();
			const overCapRes = readJson<any>(resultPath(fOverCapture.run.session_dir, oDrv.config.instance_id));
			assert.equal(overCapRes.result.status, "success");
			assert.equal(overCapRes.result.outputs, undefined);
		}
	}

	// Exit-0 detail preserves full length (> 3000 chars) with control chars escaped, while reject-path detail is clipped.
	{
		const fExit0 = await runFixture(t, {
			topology: "team",
			task: "Exit 0 detail not clipped",
			agents: [{
				kind: "command",
				node_id: "plain_detail",
				command: process.execPath,
				args: ["-e", `console.log(JSON.stringify({ status: "success", summary: "ok", detail: ${JSON.stringify("\x1b[31mprefix\x1b[0m " + "D".repeat(3000))} }));`],
			}],
		});
		const dExit0 = fExit0.nodes.get("plain_detail")!;
		await dExit0.start();
		await dExit0.beforeStart();
		await dExit0.waitUntilSettled();
		const resExit0 = readJson<any>(resultPath(fExit0.run.session_dir, dExit0.config.instance_id));
		assert.equal(resExit0.result.status, "success");
		assert.match(resExit0.result.detail, /\\x1b\[31mprefix\\x1b\[0m/);
		assert.ok(resExit0.result.detail.length > 3000, `exit-0 detail must not be clipped (got ${resExit0.result.detail.length})`);

		const fRej = await runFixture(t, {
			topology: "graph",
			task: "Reject detail clipped",
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					kind: "command",
					node_id: "gate",
					depends_on: ["build"],
					command: process.execPath,
					args: ["-e", `console.log(JSON.stringify({ status: "success", summary: "fail", detail: ${JSON.stringify("\x1b[31mprefix\x1b[0m " + "R".repeat(3000))} })); process.exit(1);`],
					decision: { on_reject: "build", max_revisions: 2 },
				},
			],
		});
		const bRej = fRej.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
		const gRej = fRej.nodes.get("gate")!;
		await bRej.complete({ status: "success", summary: "Draft", detail: "v1" });
		await gRej.deliverNotification(bRej);
		const resRej = readJson<any>(resultPath(fRej.run.session_dir, `${gRej.config.instance_id}.1`));
		assert.equal(resRej.result.status, "success");
		assert.equal(resRej.result.outputs.verdict, "changes_requested");
		const detailHeader = resRej.result.detail.split("\n\nstdout:")[0]!;
		assert.ok(Array.from(detailHeader).length <= 1000, `reject detail header must be clipped <= 1000 code points, got ${Array.from(detailHeader).length}`);
	}

	// 4. Fidelity within limits (plain command node AND decision node exit 0 / exit 1):
	//    long strings (3000 chars), 100-item arrays, ZWJ emoji ("\u{1F468}\u200D\u{1F469}"), depth <= 32, 5000 keys,
	//    and output_contract required_fields beyond key 64 & required_artifact_paths pass through unmodified.
	const fidelityScript = `
		let nested = "leaf";
		for (let i = 0; i < 10; i++) nested = { level: i, child: nested };
		const outputs = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ["k" + i, i]));
		outputs.long = "y".repeat(3000);
		outputs.list = Array.from({ length: 100 }, (_, i) => "item-" + i);
		outputs.emoji = "\\u{1F468}\\u200D\\u{1F469}";
		outputs.nested = nested;
		outputs.late_required = "present-past-64";
		process.stdout.write(JSON.stringify({ status: "success", summary: "Transform ok", outputs }));
	`;

	// Plain command node with output_contract required_fields beyond 64th key + required_artifact_paths:
	const fPlain = await runFixture(t, {
		topology: "team",
		task: "Plain command fidelity within bounds",
		agents: [{
			kind: "command",
			node_id: "transform",
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync("out-artifact.txt", "ok\\n"); ${fidelityScript}`],
			output_contract: {
				required_fields: ["late_required"],
				required_artifact_paths: ["out-artifact.txt"],
				require_artifacts: true,
			},
		}],
	});
	const tDriver = fPlain.nodes.get("transform")!;
	await tDriver.start();
	await tDriver.beforeStart();
	await tDriver.waitUntilSettled();
	const plainRes = readJson<any>(resultPath(fPlain.run.session_dir, tDriver.config.instance_id));
	assert.equal(plainRes.result.status, "success");
	assert.equal(plainRes.result.outputs.long, "y".repeat(3000));
	assert.equal(plainRes.result.outputs.list.length, 100);
	assert.equal(plainRes.result.outputs.emoji, "\u{1F468}\u200D\u{1F469}");
	assert.equal(plainRes.result.outputs.k4999, 4999);
	assert.equal(plainRes.result.outputs.late_required, "present-past-64");
	assert.equal(plainRes.result.artifacts?.[0]?.path, "out-artifact.txt");

	// Decision command nodes (exit 0 approve & exit 1 reject) preserve all outputs + inject verdict:
	for (const code of [0, 1]) {
		const fDec = await runFixture(t, {
			topology: "graph",
			task: `Decision fidelity exit ${code}`,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					kind: "command",
					node_id: "gate",
					depends_on: ["build"],
					command: process.execPath,
					args: ["-e", `require("node:fs").writeFileSync("dec-artifact.txt", "ok\\n"); ${fidelityScript} process.exit(${code});`],
					output_contract: {
						required_fields: ["verdict", "late_required"],
						required_artifact_paths: ["dec-artifact.txt"],
						require_artifacts: true,
					},
					decision: { on_reject: "build", max_revisions: 2 },
				},
			],
		});
		const bDec = fDec.nodes.get("build")! as ReturnType<typeof workerFromConfig>;
		const gDec = fDec.nodes.get("gate")!;
		await bDec.complete({ status: "success", summary: "Draft", detail: "v1" });
		await gDec.deliverNotification(bDec);
		const decRes = readJson<any>(resultPath(fDec.run.session_dir, `${gDec.config.instance_id}.1`));
		assert.equal(decRes.result.status, "success");
		assert.equal(decRes.result.outputs.verdict, code === 0 ? "approve" : "changes_requested");
		assert.equal(decRes.result.outputs.long, "y".repeat(3000));
		assert.equal(decRes.result.outputs.list.length, 100);
		assert.equal(decRes.result.outputs.emoji, "\u{1F468}\u200D\u{1F469}");
		assert.equal(decRes.result.outputs.k4999, 4999);
		assert.equal(decRes.result.outputs.late_required, "present-past-64");
		assert.equal(decRes.result.artifacts?.[0]?.path, "dec-artifact.txt");
	}
});

function deferredGate() {
	let resolve!: () => void;
	const promise = new Promise<void>(r => { resolve = r; });
	return { promise, resolve };
}

async function createRealComsAgentHarness(
	t: test.TestContext,
	configPath: string,
	options: { holdRelease?: Promise<void>; sessionId?: string } = {},
) {
	const { default: registerWorker } = await import("./worker.ts");
	const config = readJson<WorkerConfig>(configPath);
	const ownSession = options.sessionId ?? `session-${config.instance_id}-realcoms`;
	const sockPath = join(tmpdir(), `bs-test-agent-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`);
	const hooks = new Map<string, Function>();
	const tools = new Map<string, any>();
	let active = ["read", "bash", "coms_send", "coms_get", "coms_await", "bootstrap_generate"];
	let aborts = 0;
	let shutdowns = 0;
	let admittedTurns = 0;
	let lastAdmittedPrompt: any;
	let ackedPrompts = 0;
	let inTurn = false;
	const followUpQueue: any[] = [];
	const context = {
		model,
		ui: { notify: () => {} },
		shutdown: () => { shutdowns++; },
		abort: () => { aborts++; abortedInCurrentTurn = true; },
		executeTool: async () => ({ content: [], details: { msg_id: "msg1" } }),
	};
	let abortedInCurrentTurn = false;
	const runTurn = async (message: any) => {
		inTurn = true;
		try {
			abortedInCurrentTurn = false;
			const result = await hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message }, context);
			if (abortedInCurrentTurn) {
				await hooks.get("agent_settled")?.({ aborted: true }, context);
			} else {
				admittedTurns++;
				lastAdmittedPrompt = result;
			}
		} finally {
			inTurn = false;
			if (followUpQueue.length > 0 && shutdowns === 0) {
				const next = followUpQueue.shift();
				queueMicrotask(() => { void runTurn(next); });
			}
		}
	};
	const dispatchFollowUp = (message: any) => {
		if (inTurn) {
			followUpQueue.push(message);
			return;
		}
		queueMicrotask(() => { void runTurn(message); });
	};
	const server = createServer(conn => {
		let buf = "";
		conn.on("data", chunk => {
			buf += chunk.toString("utf8");
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				const msg = JSON.parse(line) as { type?: string; msg_id?: string; sender_session?: string; prompt?: string };
				if (msg.type === "ping") {
					conn.write(JSON.stringify({ type: "pong" }) + "\n");
				} else if (msg.type === "prompt" && typeof msg.prompt === "string") {
					ackedPrompts++;
					conn.write(JSON.stringify({ type: "ack", msg_id: msg.msg_id ?? "" }) + "\n");
					dispatchFollowUp({
						customType: "coms-inbound",
						content: msg.prompt,
						display: true,
						details: { msg_id: msg.msg_id, sender_session: msg.sender_session },
					});
				}
			}
		});
	});
	await new Promise<void>((resolveBind, rejectBind) => {
		server.once("error", rejectBind);
		server.listen(sockPath, () => {
			server.off("error", rejectBind);
			resolveBind();
		});
	});
	const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	const registryFile = join(registryDir, `${config.instance_id}.json`);
	atomicJson(registryFile, {
		pid: process.pid,
		name: config.instance_id,
		session_id: ownSession,
		endpoint: sockPath,
		cwd: config.project_cwd,
		model: `${model.provider}/${model.id}`,
	});
	t.after(async () => {
		await hooks.get("session_shutdown")?.({ reason: "reload" }, context);
		server.close();
		rmSync(sockPath, { force: true });
		rmSync(registryFile, { force: true });
	});
	registerWorker({
		registerFlag: () => {},
		getFlag: (name: string) => name === "bootstrap-worker-config" ? configPath : undefined,
		registerCommand: () => {},
		on: (name: string, handler: Function) => hooks.set(name, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		sendMessage: (message: unknown) => dispatchFollowUp(message),
		getActiveTools: () => active,
		getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
		setActiveTools: (names: string[]) => { active = names; },
	} as any, { holdRelease: options.holdRelease });
	return {
		config,
		get aborts() { return aborts; },
		get shutdowns() { return shutdowns; },
		get admittedTurns() { return admittedTurns; },
		get ackedPrompts() { return ackedPrompts; },
		get lastAdmittedPrompt() { return lastAdmittedPrompt; },
		start: () => hooks.get("session_start")!({}, context),
		complete: (params: Record<string, unknown>) => tools.get("bootstrap_complete").execute("id", params, undefined, undefined, context),
		waitUntilAdmitted: async (timeoutMs = 3000) => {
			const deadline = Date.now() + timeoutMs;
			while (admittedTurns === 0 && shutdowns === 0 && Date.now() < deadline) await delay(15);
		},
		waitUntilShutdown: async (timeoutMs = 3000) => {
			const deadline = Date.now() + timeoutMs;
			while (shutdowns === 0 && Date.now() < deadline) await delay(15);
		},
	};
}

test("Pre-release fast root command race: root cmd -> agent, root cmd -> cmd, chain, and fan-out over real Coms", async t => {
	const waitForCondition = async (fn: () => boolean, label: string, timeoutMs = 4000) => {
		const deadline = Date.now() + timeoutMs;
		while (!fn()) {
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
			await delay(15);
		}
	};

	// 1. Graph: fast command root -> agent successor held at released === false
	{
		const f = serviceFixture(t, ["worker"]);
		const run = await f.service.generate({
			topology: "graph",
			task: "Fast root cmd to agent over real Coms",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5_000,
			agents: [
				{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				{ node_id: "next_agent", persona: "worker", depends_on: ["root_cmd"], sub_task: "Consume root_cmd" },
			],
		}, model);
		const rootInst = run.pane_manifest.find(e => e.node_id === "root_cmd")!.instance_id;
		const nextInst = run.pane_manifest.find(e => e.node_id === "next_agent")!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		rmSync(readyPath(run.session_dir, rootInst), { force: true });
		rmSync(readyPath(run.session_dir, nextInst), { force: true });

		const gate = deferredGate();
		const next = await createRealComsAgentHarness(t, join(run.session_dir, `${nextInst}.config.json`), { holdRelease: gate.promise });
		const startNext = next.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, nextInst)), "next_agent ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const root = createCommandDriver(join(run.session_dir, `${rootInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => root.shutdown("reload"));
		await root.start();
		await root.waitUntilSettled();

		const rootComp = readJson<WorkerCompletion>(resultPath(run.session_dir, rootInst));
		assert.equal(rootComp.delivery, "sent");
		const offer = parseHandoffOffer(readJson<unknown>(handoffOfferPath(run.session_dir, nextInst, rootInst)));
		assert.equal(offer.state, "queued");
		await waitForCondition(() => next.aborts >= 1, "pre-release Coms wake aborted while released===false");
		assert.equal(existsSync(handoffClaimPath(run.session_dir, nextInst, rootInst)), false);

		gate.resolve();
		await startNext;
		await next.waitUntilAdmitted();
		assert.equal(next.admittedTurns, 1, "agent successor must admit handoff after release");
		assert.equal(existsSync(handoffClaimPath(run.session_dir, nextInst, rootInst)), true);
		await next.complete({ status: "success", summary: "Done", detail: "Finished" });
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	}

	// 2. Graph: fast command root -> command successor held at released === false
	{
		const f = serviceFixture(t, []);
		const run = await f.service.generate({
			topology: "graph",
			task: "Fast root cmd to cmd over real Coms",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5_000,
			agents: [
				{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ n: 7 }))"] },
				{ kind: "command", node_id: "next_cmd", depends_on: ["root_cmd"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
			],
		}, model);
		const rootInst = run.pane_manifest.find(e => e.node_id === "root_cmd")!.instance_id;
		const nextInst = run.pane_manifest.find(e => e.node_id === "next_cmd")!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		rmSync(readyPath(run.session_dir, rootInst), { force: true });
		rmSync(readyPath(run.session_dir, nextInst), { force: true });

		const gate = deferredGate();
		const next = createCommandDriver(join(run.session_dir, `${nextInst}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: gate.promise });
		t.after(() => next.shutdown("reload"));
		const startNext = next.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, nextInst)), "next_cmd ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const root = createCommandDriver(join(run.session_dir, `${rootInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => root.shutdown("reload"));
		await root.start();
		await root.waitUntilSettled();

		assert.equal(readJson<WorkerCompletion>(resultPath(run.session_dir, rootInst)).delivery, "sent");
		assert.equal(parseHandoffOffer(readJson<unknown>(handoffOfferPath(run.session_dir, nextInst, rootInst))).state, "queued");
		assert.equal(existsSync(handoffClaimPath(run.session_dir, nextInst, rootInst)), false);

		gate.resolve();
		await startNext;
		await next.waitUntilSettled();
		assert.equal(existsSync(handoffClaimPath(run.session_dir, nextInst, rootInst)), true);
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	}

	// 3. Chain form: fast command root -> agent successor held at released === false
	{
		const f = serviceFixture(t, ["worker"]);
		const run = await f.service.generate({
			topology: "chain",
			task: "Chain fast root cmd to agent",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5_000,
			agents: [
				{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				{ node_id: "next_agent", persona: "worker", sub_task: "Consume chain root_cmd" },
			],
		}, model);
		const rootInst = run.pane_manifest[0]!.instance_id;
		const nextInst = run.pane_manifest[1]!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		rmSync(readyPath(run.session_dir, rootInst), { force: true });
		rmSync(readyPath(run.session_dir, nextInst), { force: true });

		const gate = deferredGate();
		const next = await createRealComsAgentHarness(t, join(run.session_dir, `${nextInst}.config.json`), { holdRelease: gate.promise });
		const startNext = next.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, nextInst)), "chain next_agent ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const root = createCommandDriver(join(run.session_dir, `${rootInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => root.shutdown("reload"));
		await root.start();
		await root.waitUntilSettled();

		assert.equal(readJson<WorkerCompletion>(resultPath(run.session_dir, rootInst)).delivery, "sent");
		await waitForCondition(() => next.aborts >= 1, "chain pre-release Coms wake aborted");
		gate.resolve();
		await startNext;
		await next.waitUntilAdmitted();
		assert.equal(next.admittedTurns, 1);
		await next.complete({ status: "success", summary: "Chain ok", detail: "Done" });
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	}

	// 4. Fan-out from a fast command root -> [agent, command] both held at released === false
	{
		const f = serviceFixture(t, ["worker"]);
		const run = await f.service.generate({
			topology: "graph",
			task: "Fan-out from fast root cmd",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5_000,
			agents: [
				{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ fan: true }))"] },
				{ node_id: "branch_agent", persona: "worker", depends_on: ["root_cmd"], sub_task: "Branch agent" },
				{ kind: "command", node_id: "branch_cmd", depends_on: ["root_cmd"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
			],
		}, model);
		const rootInst = run.pane_manifest.find(e => e.node_id === "root_cmd")!.instance_id;
		const agentInst = run.pane_manifest.find(e => e.node_id === "branch_agent")!.instance_id;
		const cmdInst = run.pane_manifest.find(e => e.node_id === "branch_cmd")!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		for (const id of [rootInst, agentInst, cmdInst]) rmSync(readyPath(run.session_dir, id), { force: true });

		const gateA = deferredGate();
		const gateB = deferredGate();
		const branchA = await createRealComsAgentHarness(t, join(run.session_dir, `${agentInst}.config.json`), { holdRelease: gateA.promise });
		const branchB = createCommandDriver(join(run.session_dir, `${cmdInst}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: gateB.promise });
		t.after(() => branchB.shutdown("reload"));
		const startA = branchA.start();
		const startB = branchB.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, agentInst)) && existsSync(readyPath(run.session_dir, cmdInst)), "fan-out successors ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const root = createCommandDriver(join(run.session_dir, `${rootInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => root.shutdown("reload"));
		await root.start();
		await root.waitUntilSettled();

		assert.equal(readJson<WorkerCompletion>(resultPath(run.session_dir, rootInst)).delivery, "sent");
		await waitForCondition(() => branchA.aborts >= 1 && branchA.ackedPrompts >= 1, "branch_agent received pre-release Coms wake");

		gateA.resolve();
		gateB.resolve();
		await Promise.all([startA, startB]);
		await Promise.all([branchA.waitUntilAdmitted(), branchB.waitUntilSettled()]);
		assert.equal(branchA.admittedTurns, 1);
		await branchA.complete({ status: "success", summary: "Branch A done", detail: "Ok" });
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	}
});

test("Pre-release fast root command race: join, review loop attempt 1, and failing root command", async t => {
	const waitForCondition = async (fn: () => boolean, label: string, timeoutMs = 4000) => {
		const deadline = Date.now() + timeoutMs;
		while (!fn()) {
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
			await delay(15);
		}
	};

	// 1. Join whose last inbound root is a fast command (both roots finish before join crosses released===true)
	{
		const f = serviceFixture(t, ["worker"]);
		const run = await f.service.generate({
			topology: "graph",
			task: "Join with fast root command",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5_000,
			agents: [
				{ kind: "command", node_id: "cmd_left", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ l: 1 }))"] },
				{ kind: "command", node_id: "cmd_right", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ r: 2 }))"] },
				{ node_id: "join_agent", persona: "worker", depends_on: ["cmd_left", "cmd_right"], sub_task: "Join both" },
			],
		}, model);
		const leftInst = run.pane_manifest.find(e => e.node_id === "cmd_left")!.instance_id;
		const rightInst = run.pane_manifest.find(e => e.node_id === "cmd_right")!.instance_id;
		const joinInst = run.pane_manifest.find(e => e.node_id === "join_agent")!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		for (const id of [leftInst, rightInst, joinInst]) rmSync(readyPath(run.session_dir, id), { force: true });

		const gate = deferredGate();
		const joinNode = await createRealComsAgentHarness(t, join(run.session_dir, `${joinInst}.config.json`), { holdRelease: gate.promise });
		const startJoin = joinNode.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, joinInst)), "join_agent ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const left = createCommandDriver(join(run.session_dir, `${leftInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		const right = createCommandDriver(join(run.session_dir, `${rightInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => { void left.shutdown("reload"); void right.shutdown("reload"); });
		await Promise.all([left.start(), right.start()]);
		await Promise.all([left.waitUntilSettled(), right.waitUntilSettled()]);

		await waitForCondition(() => joinNode.aborts >= 2, "join received both pre-release Coms wakes");
		assert.equal(existsSync(handoffClaimPath(run.session_dir, joinInst)), false);

		gate.resolve();
		await startJoin;
		await joinNode.waitUntilAdmitted();
		assert.equal(joinNode.admittedTurns, 1);
		assert.equal(existsSync(handoffClaimPath(run.session_dir, joinInst)), true);
		await joinNode.complete({ status: "success", summary: "Joined", detail: "Ok" });
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	}

	// 2. Review loop with a fast command root completes attempt 1 cleanly
	{
		const f = serviceFixture(t, ["reviewer"]);
		const run = await f.service.generate({
			topology: "graph",
			task: "Review loop with fast command root",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5_000,
			agents: [
				{ kind: "command", node_id: "cmd_build", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ built: true }))"] },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["cmd_build"],
					sub_task: "Review cmd_build",
					decision: { on_reject: "cmd_build", max_revisions: 2 },
				},
			],
		}, model);
		const buildInst = run.pane_manifest.find(e => e.node_id === "cmd_build")!.instance_id;
		const revInst = run.pane_manifest.find(e => e.node_id === "review")!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		rmSync(readyPath(run.session_dir, buildInst), { force: true });
		rmSync(readyPath(run.session_dir, revInst), { force: true });

		const gate = deferredGate();
		const rev = await createRealComsAgentHarness(t, join(run.session_dir, `${revInst}.config.json`), { holdRelease: gate.promise });
		const startRev = rev.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, revInst)), "reviewer ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const build = createCommandDriver(join(run.session_dir, `${buildInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => build.shutdown("reload"));
		await build.start();
		await waitForCondition(() => existsSync(resultPath(run.session_dir, `${buildInst}.1`)), "cmd_build attempt 1 completed");
		await waitForCondition(() => rev.aborts >= 1, "reviewer aborted pre-release wake");

		gate.resolve();
		await startRev;
		await rev.waitUntilAdmitted();
		assert.equal(rev.admittedTurns, 1);
		await rev.complete({ status: "success", summary: "Approved", detail: "LGTM", outputs: { verdict: "approve" } });
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	}

	// 2b. Review loop with command root -> command decision gate completes attempt 1
	{
		const f = serviceFixture(t, []);
		const run = await f.service.generate({
			topology: "graph",
			task: "Review loop with command root and command decision gate",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5_000,
			agents: [
				{ kind: "command", node_id: "cmd_build", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ built: true }))"] },
				{
					kind: "command",
					node_id: "cmd_gate",
					depends_on: ["cmd_build"],
					command: process.execPath,
					args: ["-e", "console.log(JSON.stringify({ ok: true }))"],
					decision: { on_reject: "cmd_build", max_revisions: 2 },
				},
			],
		}, model);
		const buildInst = run.pane_manifest.find(e => e.node_id === "cmd_build")!.instance_id;
		const gateInst = run.pane_manifest.find(e => e.node_id === "cmd_gate")!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		rmSync(readyPath(run.session_dir, buildInst), { force: true });
		rmSync(readyPath(run.session_dir, gateInst), { force: true });

		const releaseGate = deferredGate();
		const gateDriver = createCommandDriver(join(run.session_dir, `${gateInst}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: releaseGate.promise });
		t.after(() => gateDriver.shutdown("reload"));
		const startGate = gateDriver.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, gateInst)), "cmd_gate ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const buildDriver = createCommandDriver(join(run.session_dir, `${buildInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => buildDriver.shutdown("reload"));
		await buildDriver.start();
		await waitForCondition(() => existsSync(resultPath(run.session_dir, `${buildInst}.1`)), "cmd_build.1 completed");

		releaseGate.resolve();
		await startGate;
		await Promise.all([buildDriver.waitUntilSettled(), gateDriver.waitUntilSettled()]);
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	}

	// 3. Failing fast root command (status: "failure") settles agent & command successors blocked promptly (not dependency_wait_timeout_ms)
	for (const successorKind of ["agent", "command"] as const) {
		const f = serviceFixture(t, successorKind === "agent" ? ["worker"] : []);
		const run = await f.service.generate({
			topology: "graph",
			task: `Failing root cmd -> ${successorKind}`,
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 60_000,
			agents: [
				{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "process.exit(1)"] },
				successorKind === "agent"
					? { node_id: "next_node", persona: "worker", depends_on: ["root_cmd"], sub_task: "Should block" }
					: { kind: "command", node_id: "next_node", depends_on: ["root_cmd"], command: process.execPath, args: ["-e", "console.log('{}')"] },
			],
		}, model);
		const rootInst = run.pane_manifest.find(e => e.node_id === "root_cmd")!.instance_id;
		const nextInst = run.pane_manifest.find(e => e.node_id === "next_node")!.instance_id;
		rmSync(join(run.session_dir, "release.json"), { force: true });
		rmSync(readyPath(run.session_dir, rootInst), { force: true });
		rmSync(readyPath(run.session_dir, nextInst), { force: true });

		const gate = deferredGate();
		const next = successorKind === "agent"
			? await createRealComsAgentHarness(t, join(run.session_dir, `${nextInst}.config.json`), { holdRelease: gate.promise })
			: createCommandDriver(join(run.session_dir, `${nextInst}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: gate.promise });
		if (successorKind === "command") t.after(() => (next as ReturnType<typeof createCommandDriver>).shutdown("reload"));
		const startNext = next.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, nextInst)), "next_node ready");

		atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
		const root = createCommandDriver(join(run.session_dir, `${rootInst}.config.json`), { skipComsServer: false, pollMs: 5 });
		t.after(() => root.shutdown("reload"));
		await root.start();
		await root.waitUntilSettled();

		assert.equal(readJson<WorkerCompletion>(resultPath(run.session_dir, rootInst)).delivery, "sent");
		gate.resolve();
		await startNext;
		if (successorKind === "agent") await (next as Awaited<ReturnType<typeof createRealComsAgentHarness>>).waitUntilShutdown(3000);
		else await (next as ReturnType<typeof createCommandDriver>).waitUntilSettled();

		const st = f.service.status(run.task_id, f.cwd);
		assert.equal(st.outcome.state, "failed");
		assert.equal(st.agents.find(a => a.node_id === "next_node")?.execution, "blocked");
	}
});

test("Command-runner release scan: already-released start/restart, invalid/corrupt offer refusals, join mismatch/corrupt, and watcher failure isolation", async t => {
	const waitForCondition = async (fn: () => boolean, label: string, timeoutMs = 4000) => {
		const deadline = Date.now() + timeoutMs;
		while (!fn()) {
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for: ${label}`);
			await delay(15);
		}
	};

	// 1. release.json already present on first check + offer already on disk (fresh start and restart, no holdRelease)
	for (const mode of ["fresh", "restart"] as const) {
		await t.test(`already-released start/restart (${mode})`, async t => {
			const f = serviceFixture(t, []);
			const run = await f.service.generate({
				topology: "graph",
				task: `Already released cmd (${mode})`,
				project_cwd: f.cwd,
				dependency_wait_timeout_ms: 5_000,
				agents: [
					{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ n: 1 }))"] },
					{ kind: "command", node_id: "next_cmd", depends_on: ["root_cmd"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				],
			}, model);
			const rootInst = run.pane_manifest.find(e => e.node_id === "root_cmd")!.instance_id;
			const nextInst = run.pane_manifest.find(e => e.node_id === "next_cmd")!.instance_id;
			rmSync(readyPath(run.session_dir, rootInst), { force: true });

			const root = createCommandDriver(join(run.session_dir, `${rootInst}.config.json`), { skipComsServer: false, pollMs: 5 });
			t.after(() => root.shutdown("reload"));
			await root.start();
			await root.waitUntilSettled();
			assert.equal(existsSync(handoffOfferPath(run.session_dir, nextInst, rootInst)), true);
			assert.equal(existsSync(handoffClaimPath(run.session_dir, nextInst, rootInst)), false);

			if (mode === "fresh") rmSync(readyPath(run.session_dir, nextInst), { force: true });
			const next = createCommandDriver(join(run.session_dir, `${nextInst}.config.json`), { skipComsServer: false, pollMs: 10 });
			t.after(() => next.shutdown("reload"));
			await next.start();
			await next.waitUntilSettled();
			assert.equal(existsSync(handoffClaimPath(run.session_dir, nextInst, rootInst)), true);
			const st2 = f.service.status(run.task_id, f.cwd);
			assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
		});
	}

	// 2. Command-runner release-time scan refuses wrong run, wrong attempt, tampered digest, and corrupt offer immediately (integrity)
	for (const badCase of ["wrong_run", "wrong_attempt", "tampered_digest", "corrupt_json"] as const) {
		await t.test(`single-edge release scan refusal (${badCase})`, async t => {
			const f = serviceFixture(t, []);
			const run = await f.service.generate({
				topology: "graph",
				task: `Command refusal ${badCase}`,
				project_cwd: f.cwd,
				dependency_wait_timeout_ms: 60_000,
				agents: [
					{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ n: 1 }))"] },
					{ kind: "command", node_id: "next_cmd", depends_on: ["root_cmd"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				],
			}, model);
			const rootInst = run.pane_manifest.find(e => e.node_id === "root_cmd")!.instance_id;
			const nextInst = run.pane_manifest.find(e => e.node_id === "next_cmd")!.instance_id;
			rmSync(join(run.session_dir, "release.json"), { force: true });
			rmSync(readyPath(run.session_dir, rootInst), { force: true });
			rmSync(readyPath(run.session_dir, nextInst), { force: true });

			const gate = deferredGate();
			const next = createCommandDriver(join(run.session_dir, `${nextInst}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: gate.promise });
			t.after(() => next.shutdown("reload"));
			const startNext = next.start();
			await waitForCondition(() => existsSync(readyPath(run.session_dir, nextInst)), `next_cmd ready (${badCase})`);

			atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
			const root = createCommandDriver(join(run.session_dir, `${rootInst}.config.json`), { skipComsServer: false, pollMs: 5 });
			t.after(() => root.shutdown("reload"));
			await root.start();
			await root.waitUntilSettled();

			const offerFile = handoffOfferPath(run.session_dir, nextInst, rootInst);
			if (badCase === "corrupt_json") {
				writeFileSync(offerFile, "{corrupt-json");
			} else {
				const offer = parseHandoffOffer(readJson<unknown>(offerFile));
				atomicJson(offerFile, {
					...offer,
					...(badCase === "wrong_run" ? { run_id: "other-run" } : {}),
					...(badCase === "wrong_attempt" ? { destination: { ...offer.destination, attempt_id: `${nextInst}.2` } } : {}),
					...(badCase === "tampered_digest" ? { input_digest: "0".repeat(64) } : {}),
				});
			}

			gate.resolve();
			await startNext;
			await next.waitUntilSettled();
			assert.equal(existsSync(handoffClaimPath(run.session_dir, nextInst, rootInst)), false, badCase);
			assert.equal(existsSync(resultPath(run.session_dir, nextInst)), false, badCase);
			assert.equal(existsSync(join(run.session_dir, `${nextInst}.error.json`)), true, `${badCase}: must record error promptly`);
			const rej = readJson<{ rejections: Array<{ severity: string }> }>(handoffRejectionsPath(run.session_dir, nextInst, rootInst));
			assert.equal(rej.rejections[0]?.severity, "integrity", `${badCase}: must record integrity rejection`);
		});
	}

	// 3. Join release-time scan with bad right, bad left (corrupt/mismatch), or all-corrupt offers fails closed immediately without claim
	for (const joinBad of ["right_corrupt", "right_mismatch", "left_corrupt", "left_mismatch", "all_corrupt"] as const) {
		await t.test(`join release scan fails closed (${joinBad})`, async t => {
			const f = serviceFixture(t, []);
			const run = await f.service.generate({
				topology: "graph",
				task: `Command join ${joinBad}`,
				project_cwd: f.cwd,
				dependency_wait_timeout_ms: 60_000,
				agents: [
					{ kind: "command", node_id: "left_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ l: 1 }))"] },
					{ kind: "command", node_id: "right_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ r: 2 }))"] },
					{ kind: "command", node_id: "join_cmd", depends_on: ["left_cmd", "right_cmd"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				],
			}, model);
			const leftInst = run.pane_manifest.find(e => e.node_id === "left_cmd")!.instance_id;
			const rightInst = run.pane_manifest.find(e => e.node_id === "right_cmd")!.instance_id;
			const joinInst = run.pane_manifest.find(e => e.node_id === "join_cmd")!.instance_id;
			rmSync(join(run.session_dir, "release.json"), { force: true });
			for (const id of [leftInst, rightInst, joinInst]) rmSync(readyPath(run.session_dir, id), { force: true });

			const gate = deferredGate();
			const joinDriver = createCommandDriver(join(run.session_dir, `${joinInst}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: gate.promise });
			t.after(() => joinDriver.shutdown("reload"));
			const startJoin = joinDriver.start();
			await waitForCondition(() => existsSync(readyPath(run.session_dir, joinInst)), `join_cmd ready (${joinBad})`);

			atomicJson(join(run.session_dir, "release.json"), { task_id: run.task_id, token: run.token });
			const left = createCommandDriver(join(run.session_dir, `${leftInst}.config.json`), { skipComsServer: false, pollMs: 5 });
			const right = createCommandDriver(join(run.session_dir, `${rightInst}.config.json`), { skipComsServer: false, pollMs: 5 });
			t.after(() => { void left.shutdown("reload"); void right.shutdown("reload"); });
			await Promise.all([left.start(), right.start()]);
			await Promise.all([left.waitUntilSettled(), right.waitUntilSettled()]);

			const leftOfferFile = handoffOfferPath(run.session_dir, joinInst, leftInst);
			const rightOfferFile = handoffOfferPath(run.session_dir, joinInst, rightInst);
			if (joinBad === "right_corrupt") {
				writeFileSync(rightOfferFile, "{corrupt-json");
			} else if (joinBad === "right_mismatch") {
				const offer = parseHandoffOffer(readJson<unknown>(rightOfferFile));
				atomicJson(rightOfferFile, { ...offer, run_id: "other-run" });
			} else if (joinBad === "left_corrupt") {
				writeFileSync(leftOfferFile, "{corrupt-json");
			} else if (joinBad === "left_mismatch") {
				const offer = parseHandoffOffer(readJson<unknown>(leftOfferFile));
				atomicJson(leftOfferFile, { ...offer, run_id: "other-run" });
			} else {
				writeFileSync(leftOfferFile, "{corrupt-left");
				writeFileSync(rightOfferFile, "{corrupt-right");
			}

			gate.resolve();
			await startJoin;
			await joinDriver.waitUntilSettled();
			assert.equal(existsSync(handoffClaimPath(run.session_dir, joinInst)), false, joinBad);
			assert.equal(existsSync(resultPath(run.session_dir, joinInst)), false, joinBad);
			const st = f.service.status(run.task_id, f.cwd);
			assert.equal(st.agents.find(a => a.node_id === "join_cmd")?.execution, "needs_attention", joinBad);
			const rejectedSrc = joinBad.startsWith("right_") ? rightInst : leftInst;
			const rej = readJson<{ rejections: Array<{ severity: string }> }>(handoffRejectionsPath(run.session_dir, joinInst, rejectedSrc));
			assert.equal(rej.rejections[0]?.severity, "integrity", joinBad);
		});
	}

	// 4. Isolate startPredecessorWatcher hasUnclaimedPredecessorFailure branch (no offer on disk so scan is a no-op)
	await t.test("watcher failure isolation settles blocked within bounded wait", async t => {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, []);
		const run = await f.service.generate({
			topology: "graph",
			task: "Command watcher failure isolation",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 60_000,
			agents: [
				{ kind: "command", node_id: "root_cmd", command: process.execPath, args: ["-e", "process.exit(1)"] },
				{ kind: "command", node_id: "next_cmd", depends_on: ["root_cmd"], command: process.execPath, args: ["-e", "console.log('{}')"] },
			],
		}, model);
		const rootInst = run.pane_manifest.find(e => e.node_id === "root_cmd")!.instance_id;
		const nextInst = run.pane_manifest.find(e => e.node_id === "next_cmd")!.instance_id;
		const rootCfg = parseWorkerConfig(readJson<unknown>(join(run.session_dir, `${rootInst}.config.json`)));
		// Write only the failed completion with delivery: "sent" and NO offer on disk so the release scan finds nothing.
		atomicJson(resultPath(run.session_dir, rootInst), completionRecord(rootCfg, {
			agent_name: rootCfg.persona_name,
			node_id: "root_cmd",
			status: "failure",
			summary: "Root exited 1",
			detail: "",
			command_evidence: {
				version: 1,
				command: rootCfg.command!,
				args: rootCfg.args ?? [],
				working_directory: rootCfg.working_directory ?? f.cwd,
				exit_code: 1,
				signal: null,
				started_at: new Date(1_000_000).toISOString(),
				finished_at: new Date(1_000_000).toISOString(),
				duration_ms: 0,
				stdout_bytes: 0,
				stderr_bytes: 0,
			},
		}, "sent", new Date(1_000_000).toISOString()));

		const next = createCommandDriver(join(run.session_dir, `${nextInst}.config.json`), { skipComsServer: true, pollMs: 10 });
		t.after(() => next.shutdown("reload"));
		await next.start();
		assert.equal(existsSync(dispositionPath(run.session_dir, nextInst)), false);
		t.mock.timers.tick(100);
		const settledOutcome = await Promise.race([
			next.waitUntilSettled().then(() => "settled" as const),
			delay(2000).then(() => "timed_out" as const),
		]);
		assert.equal(settledOutcome, "settled", "watcher must settle failed predecessor promptly rather than hanging");
		const disp = parseDisposition(readJson<unknown>(dispositionPath(run.session_dir, nextInst)), {
			run_id: run.task_id,
			instance_id: nextInst,
			node_id: "next_cmd",
			kind: "command",
		});
		assert.equal(disp.state, "blocked");
		assert.deepEqual(disp.causes.map(c => [c.node_id, c.state]), [["root_cmd", "failed"]]);
	});
});

test("Repro A: direct-run graph and chain review loops with command target, intermediate, or decision gate complete attempt 2+ with use_learned_constraints (parity with factory)", async t => {
	const inspectScript = [
		"const fs = require('node:fs');",
		"const crypto = require('node:crypto');",
		"const p = process.env.BOOTSTRAP_TASK_INPUT_PATH;",
		"const exists = Boolean(p && fs.existsSync(p));",
		"const sha = exists ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') : null;",
		"console.log(JSON.stringify({ attempt: process.env.BOOTSTRAP_ATTEMPT_ID, task_input_path: p, exists, sha }));",
	].join(" ");
	const gateScript = [
		"const fs = require('node:fs');",
		"const crypto = require('node:crypto');",
		"const p = process.env.BOOTSTRAP_TASK_INPUT_PATH;",
		"const exists = Boolean(p && fs.existsSync(p));",
		"const sha = exists ? crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') : null;",
		"const attempt = process.env.BOOTSTRAP_ATTEMPT_ID || '';",
		"const pass = attempt.endsWith('.3');",
		"console.log(JSON.stringify({ attempt, task_input_path: p, exists, sha, pass }));",
		"process.exit(pass ? 0 : 1);",
	].join(" ");

	const setupConstraints = (cwd: string) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		atomicJson(join(cwd, ".pi", "constraints.json"), {
			version: 1,
			constraints: [{ id: "c1", text: "keep tests green", provenance: { note: "repro-a" }, status: "active" }],
		});
	};

	const launchDirectOrFactory = async (
		mode: "direct" | "factory",
		plan: GenerateRequest,
		personas: string[],
		label: string,
	) => {
		const f = serviceFixture(t, personas, { independentStateRoots: true });
		setupConstraints(f.cwd);
		const runPlan: GenerateRequest = { ...plan, project_cwd: f.cwd };
		let taskId: string;
		let sessionDir: string;
		let paneManifest: BootstrapManifest["pane_manifest"];
		if (mode === "direct") {
			const run = await f.service.generate({ ...runPlan, use_learned_constraints: true }, model);
			assert.equal(run.status, "applied", `${label} direct generate failed: ${run.error}`);
			taskId = run.task_id;
			sessionDir = run.session_dir;
			paneManifest = run.pane_manifest;
		} else {
			const factory = factoryOperations(join(f.root, "factory-state", "factories.sqlite"), f.service);
			const pub = factory({ action: "publish", name: `repro-a-${label.replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`, draft: runPlan, sessionModel: { ...model, thinkingLevel: "low" } });
			const auth = createManagerAuthority({ pi_session_id: `mgr-${label}` });
			t.after(() => revokeManagerAuthority(auth));
			factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
			factory({ action: "submit", factory_id: pub.factory_id, reference: `ref-${label}`, brief: runPlan.task, authority: auth });
			const launched = await factory({ action: "launch", factory_id: pub.factory_id, authority: auth });
			taskId = launched.task_id;
			sessionDir = launched.manifest.session_dir;
			paneManifest = launched.manifest.pane_manifest;
		}
		const drivers = new Map<string, ReturnType<typeof workerFromConfig> | ReturnType<typeof commandFromConfig>>();
		for (const entry of paneManifest) {
			const cfgPath = join(sessionDir, `${entry.instance_id}.config.json`);
			const drv = entry.kind === "command"
				? commandFromConfig(t, cfgPath)
				: workerFromConfig(t, cfgPath, { model });
			await drv.start();
			drivers.set(entry.node_id, drv);
		}
		return { f, taskId, sessionDir, paneManifest, drivers };
	};

	const assertImmutableInputAcrossAttempts = (sessionDir: string, instanceId: string, attempts: number[]) => {
		const expectedInputPath = taskInputPath(sessionDir, `${instanceId}.1`);
		assert.equal(existsSync(expectedInputPath), true, `missing attempt-1 immutable input ${expectedInputPath}`);
		const expectedSha = sha256Text(readFileSync(expectedInputPath, "utf8"));
		for (const n of attempts) {
			const res = readJson<WorkerCompletion>(resultPath(sessionDir, `${instanceId}.${n}`));
			assert.equal(res.result.outputs?.attempt, `${instanceId}.${n}`);
			assert.equal(res.result.outputs?.task_input_path, expectedInputPath, `attempt ${n} BOOTSTRAP_TASK_INPUT_PATH mismatch`);
			assert.equal(res.result.outputs?.exists, true, `attempt ${n} BOOTSTRAP_TASK_INPUT_PATH does not exist`);
			assert.equal(res.result.outputs?.sha, expectedSha, `attempt ${n} BOOTSTRAP_TASK_INPUT_PATH hash mismatch`);
		}
	};

	for (const topology of ["graph", "chain"] as const) {
		for (const role of ["target", "intermediate", "decision"] as const) {
			await t.test(`${topology} ${role}: direct and factory complete attempt 2+ with use_learned_constraints`, async t => {
				const directResults: string[] = [];
				const factoryResults: string[] = [];
				for (const mode of ["direct", "factory"] as const) {
					const dep = (parent: string) => topology === "graph" ? { depends_on: [parent] } : {};
					const agents: GenerateRequest["agents"] = role === "target"
						? [
							{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", inspectScript] },
							{
								node_id: "gate",
								persona: "second",
								...dep("build"),
								sub_task: "Review build",
								decision: { on_reject: "build", max_revisions: 2 },
							},
						]
						: role === "intermediate"
						? [
							{ node_id: "build", persona: "first", sub_task: "Build" },
							{ kind: "command", node_id: "mid", ...dep("build"), command: process.execPath, args: ["-e", inspectScript] },
							{
								node_id: "gate",
								persona: "second",
								...dep("mid"),
								sub_task: "Review mid",
								decision: { on_reject: "build", max_revisions: 2 },
							},
						]
						: [
							{ node_id: "build", persona: "first", sub_task: "Build" },
							{
								kind: "command",
								node_id: "gate",
								...dep("build"),
								command: process.execPath,
								args: ["-e", gateScript],
								decision: { on_reject: "build", max_revisions: 2 },
							},
						];
					const personas = role === "target" ? ["second"] : role === "intermediate" ? ["first", "second"] : ["first"];
					const ctx = await launchDirectOrFactory(
						mode,
						{ topology, task: `Repro A ${topology} ${role}`, cleanup: "manual", project_cwd: "", agents },
						personas,
						`${topology}-${role}-${mode}`,
					);

					if (role === "target") {
						const build = ctx.drivers.get("build")! as ReturnType<typeof commandFromConfig>;
						const gate = ctx.drivers.get("gate")! as ReturnType<typeof workerFromConfig>;
						await build.beforeStart();
						await gate.beforeStart(notification(build, gate));
						await gate.complete({ status: "success", summary: "Reject 1", detail: "fix 1", outputs: { verdict: "changes_requested" } });
						await build.beforeStart(notification(gate, build));
						await gate.beforeStart(notification(build, gate));
						await gate.complete({ status: "success", summary: "Reject 2", detail: "fix 2", outputs: { verdict: "changes_requested" } });
						await build.beforeStart(notification(gate, build));
						await gate.beforeStart(notification(build, gate));
						await gate.complete({ status: "success", summary: "Approved", detail: "ok", outputs: { verdict: "approve" } });
						assertImmutableInputAcrossAttempts(ctx.sessionDir, build.config.instance_id, [1, 2, 3]);
					} else if (role === "intermediate") {
						const build = ctx.drivers.get("build")! as ReturnType<typeof workerFromConfig>;
						const mid = ctx.drivers.get("mid")! as ReturnType<typeof commandFromConfig>;
						const gate = ctx.drivers.get("gate")! as ReturnType<typeof workerFromConfig>;
						await build.beforeStart();
						await build.complete({ status: "success", summary: "Draft 1", detail: "v1" });
						await mid.beforeStart(notification(build, mid));
						await gate.beforeStart(notification(mid, gate));
						await gate.complete({ status: "success", summary: "Reject 1", detail: "fix 1", outputs: { verdict: "changes_requested" } });
						await build.beforeStart(notification(gate, build));
						await build.complete({ status: "success", summary: "Draft 2", detail: "v2" });
						await mid.beforeStart(notification(build, mid));
						await gate.beforeStart(notification(mid, gate));
						await gate.complete({ status: "success", summary: "Reject 2", detail: "fix 2", outputs: { verdict: "changes_requested" } });
						await build.beforeStart(notification(gate, build));
						await build.complete({ status: "success", summary: "Draft 3", detail: "v3" });
						await mid.beforeStart(notification(build, mid));
						await gate.beforeStart(notification(mid, gate));
						await gate.complete({ status: "success", summary: "Approved", detail: "ok", outputs: { verdict: "approve" } });
						assertImmutableInputAcrossAttempts(ctx.sessionDir, mid.config.instance_id, [1, 2, 3]);
					} else {
						const build = ctx.drivers.get("build")! as ReturnType<typeof workerFromConfig>;
						const gate = ctx.drivers.get("gate")! as ReturnType<typeof commandFromConfig>;
						await build.beforeStart();
						await build.complete({ status: "success", summary: "Draft 1", detail: "v1" });
						await gate.beforeStart(notification(build, gate));
						await build.beforeStart(notification(gate, build));
						await build.complete({ status: "success", summary: "Draft 2", detail: "v2" });
						await gate.beforeStart(notification(build, gate));
						await build.beforeStart(notification(gate, build));
						await build.complete({ status: "success", summary: "Draft 3", detail: "v3" });
						await gate.beforeStart(notification(build, gate));
						assertImmutableInputAcrossAttempts(ctx.sessionDir, gate.config.instance_id, [1, 2, 3]);
					}

					const st = ctx.f.service.status(ctx.taskId, ctx.f.cwd);
					assert.equal(st.outcome.state, "succeeded", `${topology}/${role}/${mode} expected succeeded, got ${st.outcome.state}: ${JSON.stringify(st.worker_errors)}`);
					const summary = st.agents.map(a => `${a.node_id}:${a.attempt_id}:${a.execution}`).join(",");
					if (mode === "direct") directResults.push(summary);
					else factoryResults.push(summary);
				}
				assert.deepEqual(directResults, factoryResults, `${topology}/${role}: direct and factory outcomes must match`);
			});

			for (const fault of ["missing", "tampered"] as const) {
				await t.test(`${topology} ${role}: attempt 2 fails closed on ${fault} attempt-1 input with use_learned_constraints`, async () => {
					const dep = (parent: string) => topology === "graph" ? { depends_on: [parent] } : {};
					const agents: GenerateRequest["agents"] = role === "target"
						? [
							{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", inspectScript] },
							{
								node_id: "gate",
								persona: "second",
								...dep("build"),
								sub_task: "Review build",
								decision: { on_reject: "build", max_revisions: 2 },
							},
						]
						: role === "intermediate"
						? [
							{ node_id: "build", persona: "first", sub_task: "Build" },
							{ kind: "command", node_id: "mid", ...dep("build"), command: process.execPath, args: ["-e", inspectScript] },
							{
								node_id: "gate",
								persona: "second",
								...dep("mid"),
								sub_task: "Review mid",
								decision: { on_reject: "build", max_revisions: 2 },
							},
						]
						: [
							{ node_id: "build", persona: "first", sub_task: "Build" },
							{
								kind: "command",
								node_id: "gate",
								...dep("build"),
								command: process.execPath,
								args: ["-e", gateScript],
								decision: { on_reject: "build", max_revisions: 2 },
							},
						];
					const personas = role === "target" ? ["second"] : role === "intermediate" ? ["first", "second"] : ["first"];
					const ctx = await launchDirectOrFactory(
						"direct",
						{ topology, task: `Attempt 2 ${topology} ${role} ${fault}`, cleanup: "manual", project_cwd: "", agents },
						personas,
						`neg-${topology}-${role}-${fault}`,
					);

					const cmdNodeId = role === "target" ? "build" : role === "intermediate" ? "mid" : "gate";
					const cmdDriver = ctx.drivers.get(cmdNodeId)! as ReturnType<typeof commandFromConfig>;
					const cmdInst = cmdDriver.config.instance_id;
					const cmdInput1 = taskInputPath(ctx.sessionDir, `${cmdInst}.1`);
					const applyFault = () => {
						if (fault === "missing") {
							rmSync(cmdInput1);
						} else {
							const orig = parseTaskInput(readJson<unknown>(cmdInput1), {
								run_id: ctx.taskId,
								node_id: cmdNodeId,
								instance_id: cmdInst,
								attempt_id: `${cmdInst}.1`,
							});
							atomicJson(cmdInput1, buildTaskInputRecord({
								identity: orig.identity,
								brief: { ...orig.brief, constraints: ["[c1] tampered rule"] },
								assignment: orig.assignment,
								roster: orig.roster,
							}));
						}
					};

					if (role === "target") {
						const build = cmdDriver;
						const gate = ctx.drivers.get("gate")! as ReturnType<typeof workerFromConfig>;
						await build.beforeStart();
						await gate.beforeStart(notification(build, gate));
						await gate.complete({ status: "success", summary: "Reject 1", detail: "fix 1", outputs: { verdict: "changes_requested" } });
						applyFault();
						await build.beforeStart(notification(gate, build));
					} else if (role === "intermediate") {
						const build = ctx.drivers.get("build")! as ReturnType<typeof workerFromConfig>;
						const mid = cmdDriver;
						const gate = ctx.drivers.get("gate")! as ReturnType<typeof workerFromConfig>;
						await build.beforeStart();
						await build.complete({ status: "success", summary: "Draft 1", detail: "v1" });
						await mid.beforeStart(notification(build, mid));
						await gate.beforeStart(notification(mid, gate));
						await gate.complete({ status: "success", summary: "Reject 1", detail: "fix 1", outputs: { verdict: "changes_requested" } });
						await build.beforeStart(notification(gate, build));
						await build.complete({ status: "success", summary: "Draft 2", detail: "v2" });
						applyFault();
						await mid.beforeStart(notification(build, mid));
					} else {
						const build = ctx.drivers.get("build")! as ReturnType<typeof workerFromConfig>;
						const gate = cmdDriver;
						await build.beforeStart();
						await build.complete({ status: "success", summary: "Draft 1", detail: "v1" });
						await gate.beforeStart(notification(build, gate));
						await build.beforeStart(notification(gate, build));
						await build.complete({ status: "success", summary: "Draft 2", detail: "v2" });
						applyFault();
						await gate.beforeStart(notification(build, gate));
					}

					const st = ctx.f.service.status(ctx.taskId, ctx.f.cwd);
					assert.equal(st.outcome.state, "needs_attention", `${topology}/${role}/${fault} attempt 2 must fail closed`);
					const cmdState = st.agents.find(a => a.node_id === cmdNodeId)!;
					assert.equal(cmdState.execution, "needs_attention");
					if (fault === "missing") {
						assert.match(cmdState.error ?? "", /Missing immutable task input/i);
						assert.ok((cmdState.error ?? "").includes(`${cmdInst}.1.input.json`), `expected attempt-1 input path in error: ${cmdState.error}`);
						assert.equal((cmdState.error ?? "").includes(`${cmdInst}.2.input.json`), false, `unexpected attempt-2 input path in error: ${cmdState.error}`);
					} else {
						assert.match(cmdState.error ?? "", /constraints does not match/i);
						assert.doesNotMatch(cmdState.error ?? "", /Missing immutable task input/i);
					}
				});
			}
		}
	}
});

test("Repro B: graph review-loop revision populates BOOTSTRAP_PREDECESSOR_PATHS with reviewer feedback for root and non-root command targets while leaving chain and attempt 1 unchanged", async t => {
	const targetScript = [
		"const fs = require('node:fs');",
		"const crypto = require('node:crypto');",
		"const pred = JSON.parse(process.env.BOOTSTRAP_PREDECESSOR_PATHS || '{}');",
		"const inpPath = process.env.BOOTSTRAP_TASK_INPUT_PATH;",
		"const inpExists = Boolean(inpPath && fs.existsSync(inpPath));",
		"const inpSha = inpExists ? crypto.createHash('sha256').update(fs.readFileSync(inpPath)).digest('hex') : null;",
		"console.log(JSON.stringify({ attempt: process.env.BOOTSTRAP_ATTEMPT_ID, pred, inpPath, inpExists, inpSha }));",
	].join(" ");
	const gateScript = [
		"const attempt = process.env.BOOTSTRAP_ATTEMPT_ID || '';",
		"const targetAttempt = Number((attempt.split('.').pop()) || '1');",
		"const passAt = Number(process.argv[1]);",
		"process.exit(targetAttempt >= passAt ? 0 : 1);",
	].join(" ");

	const runCase = async (
		mode: "direct" | "factory",
		topology: "graph" | "chain",
		withSetup: boolean,
		passAt: number,
	) => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const agents: GenerateRequest["agents"] = [
			...(withSetup ? [{ kind: "command" as const, node_id: "setup", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ready: true }))"] }] : []),
			{
				kind: "command",
				node_id: "cmd_build",
				...(topology === "graph" && withSetup ? { depends_on: ["setup"] } : {}),
				command: process.execPath,
				args: ["-e", targetScript],
			},
			{
				kind: "command",
				node_id: "cmd_gate",
				...(topology === "graph" ? { depends_on: ["cmd_build"] } : {}),
				command: process.execPath,
				args: ["-e", gateScript, String(passAt)],
				decision: { on_reject: "cmd_build", max_revisions: 2 },
			},
		];
		const plan: GenerateRequest = {
			topology,
			task: `Repro B ${topology} setup=${withSetup} mode=${mode}`,
			cleanup: "manual",
			project_cwd: f.cwd,
			agents,
		};
		let taskId: string;
		let sessionDir: string;
		let paneManifest: BootstrapManifest["pane_manifest"];
		if (mode === "direct") {
			const run = await f.service.generate(plan, model);
			assert.equal(run.status, "applied", run.error);
			taskId = run.task_id;
			sessionDir = run.session_dir;
			paneManifest = run.pane_manifest;
		} else {
			const factory = factoryOperations(join(f.root, "factory-state", "factories.sqlite"), f.service);
			const pub = factory({ action: "publish", name: `repro-b-${topology}-${withSetup ? "nonroot" : "root"}`, draft: plan, sessionModel: { ...model, thinkingLevel: "low" } });
			const auth = createManagerAuthority({ pi_session_id: `mgr-b-${topology}-${withSetup}` });
			t.after(() => revokeManagerAuthority(auth));
			factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
			factory({ action: "submit", factory_id: pub.factory_id, reference: `ref-b-${topology}-${withSetup}`, brief: plan.task, authority: auth });
			const launched = await factory({ action: "launch", factory_id: pub.factory_id, authority: auth });
			taskId = launched.task_id;
			sessionDir = launched.manifest.session_dir;
			paneManifest = launched.manifest.pane_manifest;
		}
		const drivers = new Map<string, ReturnType<typeof commandFromConfig>>();
		for (const entry of paneManifest) {
			const drv = commandFromConfig(t, join(sessionDir, `${entry.instance_id}.config.json`));
			await drv.start();
			drivers.set(entry.node_id, drv);
		}
		const setup = drivers.get("setup");
		const build = drivers.get("cmd_build")!;
		const gate = drivers.get("cmd_gate")!;

		if (setup) {
			await setup.beforeStart();
			await build.beforeStart(notification(setup, build));
		} else {
			await build.beforeStart();
		}
		for (let attempt = 1; attempt <= passAt; attempt++) {
			await gate.beforeStart(notification(build, gate));
			if (attempt < passAt) {
				await build.beforeStart(notification(gate, build));
			}
		}

		const st = f.service.status(taskId, f.cwd);
		assert.equal(st.outcome.state, "succeeded", `${mode}/${topology}/setup=${withSetup}: ${JSON.stringify(st.worker_errors)}`);

		const buildInst = build.config.instance_id;
		const gateInst = gate.config.instance_id;
		const setupInst = setup?.config.instance_id;
		const expectedInputPath = taskInputPath(sessionDir, `${buildInst}.1`);
		const expectedInputSha = sha256Text(readFileSync(expectedInputPath, "utf8"));

		const predByAttempt: Record<number, Record<string, string>> = {};
		for (let attempt = 1; attempt <= passAt; attempt++) {
			const res = readJson<WorkerCompletion>(resultPath(sessionDir, `${buildInst}.${attempt}`));
			assert.equal(res.result.outputs?.inpPath, expectedInputPath);
			assert.equal(res.result.outputs?.inpExists, true);
			assert.equal(res.result.outputs?.inpSha, expectedInputSha);
			predByAttempt[attempt] = res.result.outputs?.pred as Record<string, string>;
		}
		return { sessionDir, setupInst, buildInst, gateInst, predByAttempt };
	};

	await t.test("graph root command target (direct vs factory, attempts 1, 2, 3)", async () => {
		for (const mode of ["direct", "factory"] as const) {
			const res = await runCase(mode, "graph", false, 3);
			assert.deepEqual(res.predByAttempt[1], {}, `${mode} root attempt 1 must stay {}`);
			assert.deepEqual(res.predByAttempt[2], {
				cmd_gate: resultPath(res.sessionDir, `${res.gateInst}.1`),
			}, `${mode} root attempt 2 must include cmd_gate.1 result path`);
			assert.deepEqual(res.predByAttempt[3], {
				cmd_gate: resultPath(res.sessionDir, `${res.gateInst}.2`),
			}, `${mode} root attempt 3 must include cmd_gate.2 result path`);
		}
	});

	await t.test("graph non-root command target (direct vs factory, attempts 1, 2)", async () => {
		for (const mode of ["direct", "factory"] as const) {
			const res = await runCase(mode, "graph", true, 2);
			assert.deepEqual(res.predByAttempt[1], {
				setup: resultPath(res.sessionDir, `${res.setupInst}.1`),
			}, `${mode} non-root attempt 1 must keep setup.1`);
			assert.deepEqual(res.predByAttempt[2], {
				setup: resultPath(res.sessionDir, `${res.setupInst}.1`),
				cmd_gate: resultPath(res.sessionDir, `${res.gateInst}.1`),
			}, `${mode} non-root attempt 2 must include both setup.1 and cmd_gate.1`);
		}
	});

	await t.test("chain non-root command target (direct vs factory, attempts 1, 2 unchanged)", async () => {
		for (const mode of ["direct", "factory"] as const) {
			const res = await runCase(mode, "chain", true, 2);
			assert.deepEqual(res.predByAttempt[1], {
				setup: resultPath(res.sessionDir, `${res.setupInst}.1`),
			}, `${mode} chain attempt 1 must keep setup.1`);
			assert.deepEqual(res.predByAttempt[2], {
				cmd_gate: resultPath(res.sessionDir, `${res.gateInst}.1`),
			}, `${mode} chain attempt 2 must keep cmd_gate.1`);
		}
	});

	await t.test("graph join command target (direct vs factory)", async t => {
		for (const mode of ["direct", "factory"] as const) {
			const f = serviceFixture(t, [], { independentStateRoots: true });
			const plan: GenerateRequest = {
				topology: "graph",
				task: `Repro B graph join mode=${mode}`,
				cleanup: "manual",
				project_cwd: f.cwd,
				agents: [
					{ kind: "command", node_id: "left", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ l: 1 }))"] },
					{ kind: "command", node_id: "right", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ r: 2 }))"] },
					{ kind: "command", node_id: "cmd_build", depends_on: ["left", "right"], command: process.execPath, args: ["-e", targetScript] },
					{
						kind: "command",
						node_id: "cmd_gate",
						depends_on: ["cmd_build"],
						command: process.execPath,
						args: ["-e", gateScript, "2"],
						decision: { on_reject: "cmd_build", max_revisions: 1 },
					},
				],
			};
			let taskId: string;
			let sessionDir: string;
			let paneManifest: BootstrapManifest["pane_manifest"];
			if (mode === "direct") {
				const run = await f.service.generate(plan, model);
				assert.equal(run.status, "applied", run.error);
				taskId = run.task_id;
				sessionDir = run.session_dir;
				paneManifest = run.pane_manifest;
			} else {
				const factory = factoryOperations(join(f.root, "factory-state", "factories.sqlite"), f.service);
				const pub = factory({ action: "publish", name: "repro-b-graph-join", draft: plan, sessionModel: { ...model, thinkingLevel: "low" } });
				const auth = createManagerAuthority({ pi_session_id: "mgr-b-join" });
				t.after(() => revokeManagerAuthority(auth));
				factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
				factory({ action: "submit", factory_id: pub.factory_id, reference: "ref-b-join", brief: plan.task, authority: auth });
				const launched = await factory({ action: "launch", factory_id: pub.factory_id, authority: auth });
				taskId = launched.task_id;
				sessionDir = launched.manifest.session_dir;
				paneManifest = launched.manifest.pane_manifest;
			}
			const drivers = new Map<string, ReturnType<typeof commandFromConfig>>();
			for (const entry of paneManifest) {
				const drv = commandFromConfig(t, join(sessionDir, `${entry.instance_id}.config.json`));
				await drv.start();
				drivers.set(entry.node_id, drv);
			}
			const left = drivers.get("left")!;
			const right = drivers.get("right")!;
			const build = drivers.get("cmd_build")!;
			const gate = drivers.get("cmd_gate")!;
			await left.beforeStart();
			await right.beforeStart();
			await build.beforeStart(notification(left, build));
			await build.beforeStart(notification(right, build));
			await gate.beforeStart(notification(build, gate));
			await build.beforeStart(notification(gate, build));
			await gate.beforeStart(notification(build, gate));

			const st = f.service.status(taskId, f.cwd);
			assert.equal(st.outcome.state, "succeeded", `${mode} join: ${JSON.stringify(st.worker_errors)}`);
			const att1 = readJson<WorkerCompletion>(resultPath(sessionDir, `${build.config.instance_id}.1`));
			const att2 = readJson<WorkerCompletion>(resultPath(sessionDir, `${build.config.instance_id}.2`));
			assert.deepEqual(att1.result.outputs?.pred, {
				left: resultPath(sessionDir, `${left.config.instance_id}.1`),
				right: resultPath(sessionDir, `${right.config.instance_id}.1`),
			});
			assert.deepEqual(att2.result.outputs?.pred, {
				left: resultPath(sessionDir, `${left.config.instance_id}.1`),
				right: resultPath(sessionDir, `${right.config.instance_id}.1`),
				cmd_gate: resultPath(sessionDir, `${gate.config.instance_id}.1`),
			});
		}
	});

	await t.test("downstream of finalized 2-attempt loop: non-root target revision and graph join both receive finalized attempt", async t => {
		// 1. Non-root command target downstream of a finalized 2-attempt loop
		{
			const f = serviceFixture(t, [], { independentStateRoots: true });
			const run = await f.service.generate({
				topology: "graph",
				task: "Non-root target after finalized 2-attempt loop",
				cleanup: "manual",
				project_cwd: f.cwd,
				agents: [
					{ kind: "command", node_id: "prev_build", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
					{
						kind: "command",
						node_id: "prev_gate",
						depends_on: ["prev_build"],
						command: process.execPath,
						args: ["-e", gateScript, "2"],
						decision: { on_reject: "prev_build", max_revisions: 1 },
					},
					{ kind: "command", node_id: "cmd_build", depends_on: ["prev_gate"], command: process.execPath, args: ["-e", targetScript] },
					{
						kind: "command",
						node_id: "cmd_gate",
						depends_on: ["cmd_build"],
						command: process.execPath,
						args: ["-e", gateScript, "2"],
						decision: { on_reject: "cmd_build", max_revisions: 1 },
					},
				],
			}, model);
			assert.equal(run.status, "applied", run.error);
			const drivers = new Map<string, ReturnType<typeof commandFromConfig>>();
			for (const entry of run.pane_manifest) {
				const drv = commandFromConfig(t, join(run.session_dir, `${entry.instance_id}.config.json`));
				await drv.start();
				drivers.set(entry.node_id, drv);
			}
			const prevBuild = drivers.get("prev_build")!;
			const prevGate = drivers.get("prev_gate")!;
			const cmdBuild = drivers.get("cmd_build")!;
			const cmdGate = drivers.get("cmd_gate")!;

			await prevBuild.beforeStart();
			await prevGate.beforeStart(notification(prevBuild, prevGate)); // attempt 1 rejects
			await prevBuild.beforeStart(notification(prevGate, prevBuild));
			await prevGate.beforeStart(notification(prevBuild, prevGate)); // attempt 2 approves & finalizes
			await cmdBuild.beforeStart(notification(prevGate, cmdBuild));
			await cmdGate.beforeStart(notification(cmdBuild, cmdGate)); // attempt 1 rejects
			await cmdBuild.beforeStart(notification(cmdGate, cmdBuild));
			await cmdGate.beforeStart(notification(cmdBuild, cmdGate)); // attempt 2 approves

			const st = f.service.status(run.task_id, f.cwd);
			assert.equal(st.outcome.state, "succeeded");
			const att1 = readJson<WorkerCompletion>(resultPath(run.session_dir, `${cmdBuild.config.instance_id}.1`));
			const att2 = readJson<WorkerCompletion>(resultPath(run.session_dir, `${cmdBuild.config.instance_id}.2`));
			assert.deepEqual(att1.result.outputs?.pred, {
				prev_gate: resultPath(run.session_dir, `${prevGate.config.instance_id}.2`),
			});
			assert.deepEqual(att2.result.outputs?.pred, {
				prev_gate: resultPath(run.session_dir, `${prevGate.config.instance_id}.2`),
				cmd_gate: resultPath(run.session_dir, `${cmdGate.config.instance_id}.1`),
			});
		}

		// 2. Graph join command node downstream of a finalized 2-attempt loop
		{
			const f = serviceFixture(t, [], { independentStateRoots: true });
			const run = await f.service.generate({
				topology: "graph",
				task: "Join downstream of finalized 2-attempt loop",
				cleanup: "manual",
				project_cwd: f.cwd,
				agents: [
					{ kind: "command", node_id: "prev_build", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
					{
						kind: "command",
						node_id: "prev_gate",
						depends_on: ["prev_build"],
						command: process.execPath,
						args: ["-e", gateScript, "2"],
						decision: { on_reject: "prev_build", max_revisions: 1 },
					},
					{ kind: "command", node_id: "other", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ other: true }))"] },
					{ kind: "command", node_id: "join_cmd", depends_on: ["prev_gate", "other"], command: process.execPath, args: ["-e", targetScript] },
				],
			}, model);
			assert.equal(run.status, "applied", run.error);
			const drivers = new Map<string, ReturnType<typeof commandFromConfig>>();
			for (const entry of run.pane_manifest) {
				const drv = commandFromConfig(t, join(run.session_dir, `${entry.instance_id}.config.json`));
				await drv.start();
				drivers.set(entry.node_id, drv);
			}
			const prevBuild = drivers.get("prev_build")!;
			const prevGate = drivers.get("prev_gate")!;
			const other = drivers.get("other")!;
			const joinCmd = drivers.get("join_cmd")!;

			await prevBuild.beforeStart();
			await prevGate.beforeStart(notification(prevBuild, prevGate)); // attempt 1 rejects
			await prevBuild.beforeStart(notification(prevGate, prevBuild));
			await prevGate.beforeStart(notification(prevBuild, prevGate)); // attempt 2 approves
			await other.beforeStart();
			await joinCmd.beforeStart(notification(prevGate, joinCmd));
			await joinCmd.beforeStart(notification(other, joinCmd));

			const st = f.service.status(run.task_id, f.cwd);
			assert.equal(st.outcome.state, "succeeded");
			const att1 = readJson<WorkerCompletion>(resultPath(run.session_dir, `${joinCmd.config.instance_id}.1`));
			assert.deepEqual(att1.result.outputs?.pred, {
				prev_gate: resultPath(run.session_dir, `${prevGate.config.instance_id}.2`),
				other: resultPath(run.session_dir, `${other.config.instance_id}.1`),
			});
		}
	});
});

test("Ticket 03 Part 1 (P1-1): command-runner waiting watcher parity (loop failure/exhaustion, ownDisposition, non-ancestor ownership wait)", async t => {
	const settleWithin = async (driver: ReturnType<typeof commandFromConfig>, ms: number, label: string) => {
		const outcome = await Promise.race([
			driver.waitUntilSettled().then(() => "settled" as const),
			delay(ms).then(() => "timed_out" as const),
		]);
		assert.equal(outcome, "settled", `${label}: timed out after ${ms}ms instead of settling promptly`);
	};

	const gateFailOnAttempt2Script = [
		"const id = process.env.BOOTSTRAP_ATTEMPT_ID || '';",
		"if (id.endsWith('.1')) process.exit(1);",
		"process.exit(2);",
	].join(" ");

	for (const topology of ["graph", "chain"] as const) {
		for (const mode of ["direct", "factory"] as const) {
			for (const scenario of ["exhausts_attempt_2", "fails_attempt_2"] as const) {
				await t.test(`${topology} ${mode} ${scenario}: downstream command settles blocked promptly`, async t => {
					const f = serviceFixture(t, [], { independentStateRoots: true });
					const dep = (parent: string) => topology === "graph" ? { depends_on: [parent] } : {};
					const plan: GenerateRequest = {
						topology,
						task: `P1-1 ${topology} ${mode} ${scenario}`,
						project_cwd: f.cwd,
						cleanup: "manual",
						dependency_wait_timeout_ms: 60_000,
						agents: [
							{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
							{
								kind: "command",
								node_id: "gate",
								...dep("build"),
								command: process.execPath,
								args: ["-e", scenario === "exhausts_attempt_2" ? "process.exit(1)" : gateFailOnAttempt2Script],
								decision: {
									on_reject: "build",
									max_revisions: 1,
									on_exhausted: "failed",
									...(scenario === "fails_attempt_2" ? { reject_exit_codes: [1] } : {}),
								},
							},
							{ kind: "command", node_id: "after_cmd", ...dep("gate"), command: process.execPath, args: ["-e", "console.log(JSON.stringify({ done: true }))"] },
						],
					};
					let taskId: string;
					let sessionDir: string;
					let paneManifest: BootstrapManifest["pane_manifest"];
					if (mode === "direct") {
						const run = await f.service.generate(plan, model);
						assert.equal(run.status, "applied", run.error);
						taskId = run.task_id;
						sessionDir = run.session_dir;
						paneManifest = run.pane_manifest;
					} else {
						const factory = factoryOperations(join(f.root, "factory-state", "factories.sqlite"), f.service);
						const pub = factory({
							action: "publish",
							name: `p1-1-${topology}-${scenario}`.replace(/_/g, "-"),
							draft: plan,
							sessionModel: { ...model, thinkingLevel: "low" },
						});
						const auth = createManagerAuthority({ pi_session_id: `mgr-p1-1-${topology}-${scenario}` });
						t.after(() => revokeManagerAuthority(auth));
						factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
						factory({ action: "submit", factory_id: pub.factory_id, reference: `ref-${topology}-${scenario}`, brief: plan.task, authority: auth });
						const launched = await factory({ action: "launch", factory_id: pub.factory_id, authority: auth });
						taskId = launched.task_id;
						sessionDir = launched.manifest.session_dir;
						paneManifest = launched.manifest.pane_manifest;
					}
					const drivers = new Map<string, ReturnType<typeof commandFromConfig>>();
					for (const entry of paneManifest) {
						const drv = commandFromConfig(t, join(sessionDir, `${entry.instance_id}.config.json`), { pollMs: 10 });
						await drv.start();
						drivers.set(entry.node_id, drv);
					}
					const build = drivers.get("build")!;
					const gate = drivers.get("gate")!;
					const afterCmd = drivers.get("after_cmd")!;

					await build.beforeStart();
					await gate.beforeStart(notification(build, gate)); // attempt 1 rejects & reserves attempt 2
					await build.beforeStart(notification(gate, build)); // attempt 2 builds
					await gate.beforeStart(notification(build, gate)); // attempt 2 exhausts or fails

					await settleWithin(afterCmd, 2000, `${topology} ${mode} ${scenario}`);
					const st = f.service.status(taskId, f.cwd);
					const afterStatus = st.agents.find(a => a.node_id === "after_cmd");
					assert.equal(afterStatus?.execution, "blocked", `expected blocked, got ${JSON.stringify(afterStatus)}`);
				});
			}
		}
	}

	await t.test("waiting command node settles blocked promptly when bootstrap_cancel writes ownDisposition via propagateBlockedChain", async t => {
		const f = serviceFixture(t, ["first"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-1 cancel ownDisposition",
			project_cwd: f.cwd,
			cleanup: "manual",
			dependency_wait_timeout_ms: 60_000,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{ kind: "command", node_id: "after_cmd", depends_on: ["build"], command: process.execPath, args: ["-e", "process.exit(0)"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const afterEntry = run.pane_manifest.find(e => e.node_id === "after_cmd")!;
		const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), { model });
		const afterCmd = commandFromConfig(t, join(run.session_dir, `${afterEntry.instance_id}.config.json`), { pollMs: 10 });
		await build.start();
		await afterCmd.start();

		await f.service.cancel(run.task_id, { agents: ["build"], reason: "Operator cancelled build" });
		assert.equal(existsSync(dispositionPath(run.session_dir, afterEntry.instance_id)), true, "propagateBlockedChain must write after_cmd disposition");
		await settleWithin(afterCmd, 2000, "ownDisposition cancel");
		const st = f.service.status(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "after_cmd")?.execution, "blocked");
	});

	for (const poll of ["cancel", "predecessor"] as const) await t.test(`${poll} poll independently settles an idle command node with its own disposition`, async t => {
		const f = serviceFixture(t, ["first"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-1 isolated ownDisposition",
			project_cwd: f.cwd,
			cleanup: "manual",
			dependency_wait_timeout_ms: 60_000,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{ kind: "command", node_id: "after_cmd", depends_on: ["build"], command: process.execPath, args: ["-e", "process.exit(0)"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const afterEntry = run.pane_manifest.find(e => e.node_id === "after_cmd")!;
		// Run one poll only, without letting the other guard hide a regression.
		const ticks = new Map<string, () => void>();
		let stopped = false;
		const afterCmd = createCommandDriver(join(run.session_dir, `${afterEntry.instance_id}.config.json`), {
			skipComsServer: true, onShutdown: () => { stopped = true; },
			scheduleIdlePoll: (kind, tick) => {
				ticks.set(kind, tick);
				return setInterval(() => {}, 60_000); // Driver owns timer cleanup; the test drives the tick.
			},
		});
		t.after(() => afterCmd.shutdown("reload"));
		await afterCmd.start();
		const tick = ticks.get(poll);
		assert.ok(tick, `expected the ${poll} poll to be scheduled`);

		atomicJson(
			dispositionPath(run.session_dir, afterEntry.instance_id),
			dispositionRecord({ ...afterCmd.config, task_id: run.task_id }, "blocked", "Dispatcher propagated blocked", [], new Date().toISOString()),
		);
		tick();
		assert.equal(stopped, true, `${poll} must settle on its own without the other poll`);
		const st = f.service.status(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "after_cmd")?.execution, "blocked");
	});

	await t.test("upstream decision node cancelled on attempt 2 settles downstream command blocked promptly", async t => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-1 upstream decision cancelled attempt 2",
			project_cwd: f.cwd,
			cleanup: "manual",
			dependency_wait_timeout_ms: 60_000,
			agents: [
				{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				{ kind: "command", node_id: "gate", depends_on: ["build"], command: process.execPath, args: ["-e", "process.exit(1)"], decision: { on_reject: "build", max_revisions: 2 } },
				{ kind: "command", node_id: "after_cmd", depends_on: ["gate"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const drivers = new Map<string, ReturnType<typeof commandFromConfig>>();
		for (const entry of run.pane_manifest) {
			const drv = commandFromConfig(t, join(run.session_dir, `${entry.instance_id}.config.json`), { pollMs: 10 });
			await drv.start();
			drivers.set(entry.node_id, drv);
		}
		const build = drivers.get("build")!;
		const gate = drivers.get("gate")!;
		const afterCmd = drivers.get("after_cmd")!;

		await build.beforeStart();
		await gate.beforeStart(notification(build, gate)); // attempt 1 rejects & reserves attempt 2
		await f.service.cancel(run.task_id, { agents: ["gate"], reason: "Operator cancelled gate on attempt 2" });

		await settleWithin(afterCmd, 2000, "gate cancelled attempt 2");
		const st = f.service.status(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "after_cmd")?.execution, "blocked");
	});

	await t.test("waiting command node on active non-ancestor write-ownership holder does not fail with No upstream progress", async t => {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, ["first"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-1 non-ancestor ownership wait",
			project_cwd: f.cwd,
			cleanup: "manual",
			dependency_wait_timeout_ms: 500,
			agents: [
				{ node_id: "holder", persona: "first", sub_task: "Hold shared.txt", write_paths: ["shared.txt"] },
				{ node_id: "parent", persona: "first", sub_task: "Produce input" },
				{ kind: "command", node_id: "after_cmd", depends_on: ["parent"], write_paths: ["shared.txt"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const holder = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest.find(e => e.node_id === "holder")!.instance_id}.config.json`), { model });
		const parent = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest.find(e => e.node_id === "parent")!.instance_id}.config.json`), { model });
		const afterCmd = commandFromConfig(t, join(run.session_dir, `${run.pane_manifest.find(e => e.node_id === "after_cmd")!.instance_id}.config.json`), { pollMs: 10 });
		await holder.start();
		await parent.start();
		await afterCmd.start();
		await holder.beforeStart();
		await parent.beforeStart();

		// Parent finishes and delivers handoff to after_cmd; after_cmd is now waiting on non-ancestor holder's write_paths.
		await parent.complete({ status: "success", summary: "Parent done", detail: "" });
		await afterCmd.beforeStart(notification(parent, afterCmd));

		// Advance past dependency_wait_timeout_ms (500ms) while holder remains actively working.
		for (let i = 0; i < 4; i++) {
			t.mock.timers.tick(200);
			await holder.hooks.get("tool_execution_start")?.({});
		}
		const mid = f.service.status(run.task_id, f.cwd);
		const midAfter = mid.agents.find(a => a.node_id === "after_cmd")!;
		assert.equal(midAfter.execution, "waiting", `after_cmd must stay waiting while holder is active, got: ${JSON.stringify(midAfter)}`);
		assert.deepEqual(mid.worker_errors, []);

		// Holder finishes -> after_cmd acquires ownership and completes.
		await holder.complete({ status: "success", summary: "Holder done", detail: "" });
		t.mock.timers.tick(50);
		await settleWithin(afterCmd, 2000, "after_cmd after holder releases ownership");
		const done = f.service.status(run.task_id, f.cwd);
		assert.equal(done.outcome.state, "succeeded");
	});

	await t.test("a live checkout-admission wait keeps a dependent command waiting past its dependency budget", { timeout: 5000 }, async t => {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph", task: "Checkout admission dependency wait", project_cwd: f.cwd, cleanup: "manual",
			dependency_wait_timeout_ms: 500,
			agents: [
				{ kind: "command", node_id: "root", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				{ kind: "command", node_id: "child", depends_on: ["root"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ child: true }))"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const rootEntry = run.pane_manifest.find(entry => entry.node_id === "root")!;
		const childEntry = run.pane_manifest.find(entry => entry.node_id === "child")!;
		const holder = await acquireCheckoutObservation({
			projectCwd: f.cwd, runId: "external-holder", nodeId: "holder", instanceId: "holder", attemptId: "holder.1", mode: "exclusive",
		});
		const root = commandFromConfig(t, join(run.session_dir, `${rootEntry.instance_id}.config.json`), { pollMs: 10 });
		const child = commandFromConfig(t, join(run.session_dir, `${childEntry.instance_id}.config.json`), { pollMs: 10 });
		await root.start();
		await child.start();
		const rootStart = root.beforeStart();
		await new Promise(resolve => setTimeout(resolve, 30));
		await child.beforeStart();
		t.mock.timers.tick(650);
		const waiting = f.service.status(run.task_id, f.cwd).agents.find(agent => agent.node_id === "child")!;
		assert.equal(waiting.execution, "waiting", JSON.stringify(waiting));
		holder.release();
		await rootStart;
		await child.beforeStart(notification(root, child));
		await settleWithin(child, 2000, "child after root completes");
		assert.equal(f.service.status(run.task_id, f.cwd).outcome.state, "succeeded");
	});

	await t.test("a live checkout wait protects transitive Command chain dependents past their dependency budget", { timeout: 5000 }, async t => {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "chain", task: "Checkout admission chain dependency wait", project_cwd: f.cwd, cleanup: "manual",
			dependency_wait_timeout_ms: 500,
			agents: [
				{ kind: "command", node_id: "root", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ root: true }))"] },
				{ kind: "command", node_id: "middle", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ middle: true }))"] },
				{ kind: "command", node_id: "leaf", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ leaf: true }))"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const instanceOf = (nodeId: string) => run.pane_manifest.find(entry => entry.node_id === nodeId)!.instance_id;
		const holder = await acquireCheckoutObservation({
			projectCwd: f.cwd, runId: "chain-holder", nodeId: "holder", instanceId: "holder", attemptId: "holder.1", mode: "exclusive",
		});
		let holderIsHeld = true;
		const releaseHolder = () => {
			if (holderIsHeld) { holder.release(); holderIsHeld = false; }
		};
		const root = commandFromConfig(t, join(run.session_dir, `${instanceOf("root")}.config.json`), { pollMs: 10 });
		const middle = commandFromConfig(t, join(run.session_dir, `${instanceOf("middle")}.config.json`), { pollMs: 10 });
		const leaf = commandFromConfig(t, join(run.session_dir, `${instanceOf("leaf")}.config.json`), { pollMs: 10 });
		try {
			await root.start();
			await middle.start();
			await leaf.start();
			const rootStart = root.beforeStart();
			await new Promise(resolve => setTimeout(resolve, 30));
			await middle.beforeStart();
			await leaf.beforeStart();
			t.mock.timers.tick(750);
			for (const nodeId of ["root", "middle", "leaf"]) {
				const state = f.service.status(run.task_id, f.cwd).agents.find(agent => agent.node_id === nodeId)!;
				assert.equal(state.execution, "waiting", `${nodeId} should still wait: ${JSON.stringify(state)}`);
			}
			releaseHolder();
			await rootStart;
			await middle.beforeStart(notification(root, middle));
			await settleWithin(middle, 2000, "middle after root completes");
			await leaf.beforeStart(notification(middle, leaf));
			await settleWithin(leaf, 2000, "leaf after middle completes");
			assert.equal(f.service.status(run.task_id, f.cwd).outcome.state, "succeeded");
		} finally { releaseHolder(); }
	});

	await t.test("a graph dependent does not time out while a newly admitted root captures its before snapshot", { timeout: 5000 }, async t => {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, [], { independentStateRoots: true });
		writeFileSync(join(f.cwd, "seed.txt"), "seed\n");
		const run = await f.service.generate({
			topology: "graph", task: "Checkout wait to before-snapshot transition", project_cwd: f.cwd, cleanup: "manual",
			dependency_wait_timeout_ms: 500,
			agents: [
				{ kind: "command", node_id: "root", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				{ kind: "command", node_id: "child", depends_on: ["root"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ child: true }))"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const rootEntry = run.pane_manifest.find(entry => entry.node_id === "root")!;
		const childEntry = run.pane_manifest.find(entry => entry.node_id === "child")!;
		const holder = await acquireCheckoutObservation({
			projectCwd: f.cwd, runId: "transition-holder", nodeId: "holder", instanceId: "holder", attemptId: "holder.1", mode: "exclusive",
		});
		let holderIsHeld = true;
		const releaseHolder = () => {
			if (holderIsHeld) { holder.release(); holderIsHeld = false; }
		};
		let polledDuringCapture = false;
		let childPredecessorPoll: (() => void) | undefined;
		const root = createCommandDriver(join(run.session_dir, `${rootEntry.instance_id}.config.json`), {
			skipComsServer: true,
			pollMs: 10,
			snapshotOptions: {
				onBeforeRead() {
					if (polledDuringCapture) return;
					polledDuringCapture = true;
					const rootProgress = readJson<Record<string, unknown>>(join(run.session_dir, `${rootEntry.instance_id}.progress.json`));
					assert.equal(rootProgress.state, "working", `expected root progress to report working at admission: ${JSON.stringify(rootProgress)}`);
					assert.equal(rootProgress.checkout_wait_since, undefined, `expected checkout_wait_since cleared at admission: ${JSON.stringify(rootProgress)}`);
					assert.equal(rootProgress.activity_at, Date.now(), `expected fresh activity_at at admission: ${JSON.stringify(rootProgress)}`);
					childPredecessorPoll?.();
				},
			},
		});
		t.after(() => root.shutdown("reload"));
		const child = createCommandDriver(join(run.session_dir, `${childEntry.instance_id}.config.json`), {
			skipComsServer: true,
			pollMs: 10,
			scheduleIdlePoll(kind, tick, intervalMs) {
				if (kind === "predecessor") childPredecessorPoll = tick;
				return setInterval(tick, intervalMs);
			},
		});
		t.after(() => child.shutdown("reload"));
		try {
			await root.start();
			await child.start();
			const rootStart = root.beforeStart();
			await new Promise(resolve => setTimeout(resolve, 30));
			await child.beforeStart();
			t.mock.timers.tick(720);
			const waiting = f.service.status(run.task_id, f.cwd).agents.find(agent => agent.node_id === "child")!;
			assert.equal(waiting.execution, "waiting", JSON.stringify(waiting));
			releaseHolder();
			await rootStart;
			assert.equal(polledDuringCapture, true, "expected root before-snapshot capture to trigger child dependency poll");
			const afterCapture = f.service.status(run.task_id, f.cwd).agents.find(agent => agent.node_id === "child")!;
			assert.notEqual(afterCapture.execution, "needs_attention", `child timed out during root before-snapshot capture: ${JSON.stringify(afterCapture)}`);
			await child.beforeStart(notification(root, child));
			await settleWithin(child, 2000, "child after root completes");
			assert.equal(f.service.status(run.task_id, f.cwd).outcome.state, "succeeded");
		} finally { releaseHolder(); }
	});

	await t.test("waiting command node on stalled non-ancestor write-ownership holder settles needs_attention naming holder", async t => {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, ["first"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-1 stalled non-ancestor ownership wait",
			project_cwd: f.cwd,
			cleanup: "manual",
			dependency_wait_timeout_ms: 500,
			agents: [
				{ node_id: "holder", persona: "first", sub_task: "Hold shared.txt", write_paths: ["shared.txt"] },
				{ node_id: "parent", persona: "first", sub_task: "Produce input" },
				{ kind: "command", node_id: "after_cmd", depends_on: ["parent"], write_paths: ["shared.txt"], command: process.execPath, args: ["-e", "process.exit(0)"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const holder = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest.find(e => e.node_id === "holder")!.instance_id}.config.json`), { model });
		const parent = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest.find(e => e.node_id === "parent")!.instance_id}.config.json`), { model });
		const afterCmd = commandFromConfig(t, join(run.session_dir, `${run.pane_manifest.find(e => e.node_id === "after_cmd")!.instance_id}.config.json`), { pollMs: 10 });
		await holder.start();
		await parent.start();
		await afterCmd.start();
		await holder.beforeStart();
		await parent.beforeStart();
		await parent.complete({ status: "success", summary: "Parent done", detail: "" });
		await afterCmd.beforeStart(notification(parent, afterCmd));

		// Advance past dependency_wait_timeout_ms without any holder activity.
		t.mock.timers.tick(650);
		await settleWithin(afterCmd, 2000, "stalled holder timeout");
		const st = f.service.status(run.task_id, f.cwd);
		const afterStatus = st.agents.find(a => a.node_id === "after_cmd")!;
		assert.equal(afterStatus.execution, "needs_attention");
		assert.match(afterStatus.execution_reason ?? "", /Timed out waiting for write ownership held by holder/);
		assert.doesNotMatch(afterStatus.execution_reason ?? "", /No upstream progress/);
	});

	await t.test("waiting command node respects live human-wait marker on predecessor", async t => {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, ["first"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-1 human wait marker",
			project_cwd: f.cwd,
			cleanup: "manual",
			dependency_wait_timeout_ms: 500,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{ kind: "command", node_id: "after_cmd", depends_on: ["build"], command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const afterEntry = run.pane_manifest.find(e => e.node_id === "after_cmd")!;
		const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), { model });
		const afterCmd = commandFromConfig(t, join(run.session_dir, `${afterEntry.instance_id}.config.json`), { pollMs: 10 });
		await build.start();
		await afterCmd.start();
		await build.beforeStart();

		// Simulate live human wait on build with frozen activity_at and fresh heartbeat updated_at.
		const progressFile = join(run.session_dir, `${buildEntry.instance_id}.progress.json`);
		for (let i = 0; i < 4; i++) {
			t.mock.timers.tick(200);
			atomicJson(progressFile, {
				token: run.token,
				state: "working",
				started_at: 1_000_000,
				activity_at: 1_000_000,
				waiting_for_human_since: 1_000_050,
				updated_at: Date.now(),
			});
		}
		const mid = f.service.status(run.task_id, f.cwd);
		assert.equal(mid.agents.find(a => a.node_id === "after_cmd")?.execution, "waiting");
		assert.deepEqual(mid.worker_errors, []);

		await build.complete({ status: "success", summary: "Done", detail: "" });
		await afterCmd.beforeStart(notification(build, afterCmd));
		await settleWithin(afterCmd, 2000, "after_cmd after human wait");
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
	});
});

test("Ticket 03 Part 2 (P1-2): command-runner chain-loop edge_deliveries, pane-wake fallback, Host ready metadata, and recovery non-wakeable guard", async t => {
	await t.test("chain review loop writes completion.edge_deliveries for command nodes and status/auto-cleanup see per-edge outcome", async t => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "chain",
			task: "P1-2 chain loop edge_deliveries",
			project_cwd: f.cwd,
			cleanup: "on_success",
			cleanup_settle_ms: 0,
			agents: [
				{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				{
					kind: "command",
					node_id: "gate",
					command: process.execPath,
					args: ["-e", "process.exit(process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1') ? 1 : 0)"],
					decision: { on_reject: "build", max_revisions: 1 },
				},
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const gateEntry = run.pane_manifest.find(e => e.node_id === "gate")!;
		const build = commandFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), { pollMs: 10 });
		const gate = commandFromConfig(t, join(run.session_dir, `${gateEntry.instance_id}.config.json`), { pollMs: 10 });
		await build.start();
		await gate.start();

		await build.beforeStart();
		await gate.beforeStart(notification(build, gate)); // attempt 1 rejects
		await build.beforeStart(notification(gate, build)); // attempt 2 builds
		await gate.beforeStart(notification(build, gate)); // attempt 2 approves
		await build.waitUntilSettled();
		await gate.waitUntilSettled();

		const buildAtt1 = readJson<WorkerCompletion>(resultPath(run.session_dir, `${buildEntry.instance_id}.1`));
		const gateAtt1 = readJson<WorkerCompletion>(resultPath(run.session_dir, `${gateEntry.instance_id}.1`));
		const buildAtt2 = readJson<WorkerCompletion>(resultPath(run.session_dir, `${buildEntry.instance_id}.2`));
		assert.equal(buildAtt1.edge_deliveries?.[gateEntry.instance_id]?.state, "sent");
		assert.equal(buildAtt1.edge_deliveries?.[gateEntry.instance_id]?.transport, "coms");
		assert.ok(buildAtt1.edge_deliveries?.[gateEntry.instance_id]?.handoff_id);
		assert.equal(gateAtt1.edge_deliveries?.[buildEntry.instance_id]?.state, "sent");
		assert.equal(gateAtt1.edge_deliveries?.[buildEntry.instance_id]?.transport, "coms");
		assert.equal(buildAtt2.edge_deliveries?.[gateEntry.instance_id]?.state, "sent");

		const st = f.service.status(run.task_id, f.cwd);
		assert.equal(st.outcome.state, "succeeded");
		const cleaned = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(cleaned.manifest.status, "cleaned", JSON.stringify(cleaned.manifest.cleanup_errors));
	});

	await t.test("command node falls back to Herdr pane wake-up when agent successor Coms socket is unreachable and records transport on offer", async t => {
		const f = serviceFixture(t, ["second"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-2 command-to-agent pane fallback",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "cmd_root", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ built: true }))"] },
				{ node_id: "agent_dst", persona: "second", depends_on: ["cmd_root"], sub_task: "Consume command output" },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const cmdEntry = run.pane_manifest.find(e => e.node_id === "cmd_root")!;
		const agentEntry = run.pane_manifest.find(e => e.node_id === "agent_dst")!;

		// Remove agent_dst's Coms socket/registry so real sendViaUnixComs fails with coms: unreachable:, and record pane_id on its ready file.
		const agentCfg = readJson<WorkerConfig>(join(run.session_dir, `${agentEntry.instance_id}.config.json`));
		const registryFile = join(agentCfg.coms_dir, "projects", run.coms_project, "agents", `${agentEntry.instance_id}.json`);
		rmSync(registryFile, { force: true });
		const agentReady = readJson<Record<string, unknown>>(readyPath(run.session_dir, agentEntry.instance_id));
		atomicJson(readyPath(run.session_dir, agentEntry.instance_id), {
			...agentReady,
			pane_id: agentEntry.pane_id,
			host_ref: { backend: "herdr", pane_id: agentEntry.pane_id },
		});

		const herdrCalls: string[][] = [];
		const hostExec = async (_cmd: string, args: string[]) => {
			herdrCalls.push(args);
			if (args[0] === "pane" && args[1] === "get") return { code: 0, stdout: JSON.stringify({ result: { pane: { pane_id: args[2] } } }), stderr: "" };
			return { code: 0, stdout: "{}", stderr: "" };
		};

		const cmdDrv = createCommandDriver(join(run.session_dir, `${cmdEntry.instance_id}.config.json`), {
			skipComsServer: false,
			pollMs: 10,
			hostExec,
			env: { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: cmdEntry.pane_id! },
		});
		t.after(() => cmdDrv.shutdown("reload"));
		await cmdDrv.start();
		await cmdDrv.beforeStart();
		await cmdDrv.waitUntilSettled();

		const offer = parseHandoffOffer(readJson<unknown>(handoffOfferPath(run.session_dir, agentEntry.instance_id, cmdEntry.instance_id)));
		assert.equal(offer.state, "queued");
		assert.equal(offer.transport, "pane_fallback");
		assert.equal(offer.transport_reason, undefined);
		const comp = readJson<WorkerCompletion>(resultPath(run.session_dir, cmdEntry.instance_id));
		assert.equal(comp.delivery, "sent");
		assert.equal(comp.edge_deliveries?.[agentEntry.instance_id]?.state, "sent");
		assert.equal(comp.edge_deliveries?.[agentEntry.instance_id]?.transport, "pane_fallback");
		assert.deepEqual(herdrCalls, [
			["pane", "get", agentEntry.pane_id!],
			["pane", "send-text", agentEntry.pane_id!, `[BOOTSTRAP_WAKE handoff=${offer.handoff_id}]`],
			["pane", "send-keys", agentEntry.pane_id!, "Enter"],
		]);
	});

	for (const kind of ["agent", "command"] as const) await t.test(`command handoff records the failed or skipped pane fallback: ${kind} destination`, async t => {
		const f = serviceFixture(t, ["second"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: `P1-2 pane fallback to ${kind}`,
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "cmd_root", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ built: true }))"] },
				kind === "agent"
					? { node_id: "dst", persona: "second", depends_on: ["cmd_root"], sub_task: "Agent" }
					: { kind: "command", node_id: "dst", depends_on: ["cmd_root"], command: "/bin/true" },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const [rootEntry, destination] = run.pane_manifest;
		let wakeAttempts = 0;
		const cmdDrv = createCommandDriver(join(run.session_dir, `${rootEntry.instance_id}.config.json`), {
			skipComsServer: true,
			pollMs: 10,
			sendComs: async () => ({ delivered: false, error: "coms: delivery unknown: ack timeout" }),
			tryPaneWake: async () => {
				wakeAttempts++;
				return { outcome: "failed", reason: "herdr send-text exited 1" };
			},
		});
		t.after(() => cmdDrv.shutdown("reload"));
		await cmdDrv.start();
		await cmdDrv.beforeStart();
		await cmdDrv.waitUntilSettled();

		const transport = kind === "agent" ? "failed" : "skipped";
		assert.equal(wakeAttempts, kind === "agent" ? 1 : 0);
		const offer = parseHandoffOffer(readJson<unknown>(handoffOfferPath(run.session_dir, destination.instance_id, rootEntry.instance_id)));
		assert.equal(offer.state, "offered");
		assert.equal(offer.transport, transport);
		assert.match(offer.transport_reason ?? "", kind === "agent" ? /herdr send-text exited 1/ : /command node destination .* does not support PTY pane wake-up/i);
		const comp = readJson<WorkerCompletion>(resultPath(run.session_dir, rootEntry.instance_id));
		assert.equal(comp.delivery, "failed");
		assert.equal(comp.edge_deliveries?.[destination.instance_id]?.transport, transport);
	});

	const startHerdrCommandDestination = async (t: test.TestContext) => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-2 ready metadata and recovery",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "src_cmd", command: process.execPath, args: ["-e", "console.log(JSON.stringify({ ok: true }))"] },
				{ kind: "command", node_id: "dst_cmd", depends_on: ["src_cmd"], command: process.execPath, args: ["-e", "process.exit(0)"] },
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const srcEntry = run.pane_manifest.find(e => e.node_id === "src_cmd")!;
		const dstEntry = run.pane_manifest.find(e => e.node_id === "dst_cmd")!;
		rmSync(readyPath(run.session_dir, dstEntry.instance_id), { force: true });

		const dstDrv = createCommandDriver(join(run.session_dir, `${dstEntry.instance_id}.config.json`), {
			skipComsServer: false,
			pollMs: 10,
			env: { ...process.env, HERDR_ENV: "1", HERDR_PANE_ID: dstEntry.pane_id! },
		});
		t.after(() => dstDrv.shutdown("reload"));
		await dstDrv.start();
		return { f, run, srcEntry, dstEntry };
	};
	await t.test("command readiness records the Herdr host_ref and pane_id", async t => {
		const { run, dstEntry } = await startHerdrCommandDestination(t);
		const dstReady = readJson<Record<string, unknown>>(readyPath(run.session_dir, dstEntry.instance_id));
		assert.deepEqual(dstReady.host_ref, { backend: "herdr", pane_id: dstEntry.pane_id });
		assert.equal(dstReady.pane_id, dstEntry.pane_id);
	});

	await t.test("retry_delivery skips the pane fallback before reaching the Host for a command destination", async t => {
		const { f, run, srcEntry } = await startHerdrCommandDestination(t);
		// Simulate src_cmd completed with failed delivery to dst_cmd, then run bootstrap_recover retry_delivery with unreachable Coms.
		const srcDrv = createCommandDriver(join(run.session_dir, `${srcEntry.instance_id}.config.json`), {
			skipComsServer: true,
			pollMs: 10,
			sendComs: async () => ({ delivered: false, error: "coms: unreachable: socket missing" }),
		});
		t.after(() => srcDrv.shutdown("reload"));
		await srcDrv.start();
		await srcDrv.beforeStart();
		await srcDrv.waitUntilSettled();

		let paneWakeCalled = false;
		const rec = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "dst_cmd" }, {
			paneWake: async () => { paneWakeCalled = true; return { outcome: "failed", reason: "must not call the Host" }; },
			senderSession: "disp-session",
			wake: async () => { throw new Error("coms: unreachable: destination socket closed"); },
		});
		assert.equal(rec.delivery?.transport, "skipped");
		assert.match(rec.delivery?.error ?? "", /command node destination .* does not support PTY pane wake-up/i);
		assert.equal(paneWakeCalled, false);
	});

	await t.test("command readiness records the hc host_ref without pane_id", async t => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const fakeHc = makeFakeHcExec({ cwd: f.cwd, callerTerminalId: "hc-caller", acknowledge: true });
		const hcDir = join(f.root, "hc-ready");
		mkdirSync(hcDir, { recursive: true });
		const hcBin = join(hcDir, "bin");
		mkdirSync(hcBin, { recursive: true });
		writeFileSync(join(hcBin, "hc"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const hcSvc = new BootstrapService({
			exec: fakeHc.exec,
			extensionDir: dirname(dirname(fileURLToPath(import.meta.url))),
			stateDir: join(hcDir, "state"),
			home: f.home,
			pollMs: 5,
			env: { PATH: `${hcBin}:${dirname(process.execPath)}`, HC_TERMINAL_ID: "hc-caller" },
		});
		const hcRun = await hcSvc.generate({
			topology: "graph",
			task: "P1-2 hc ready metadata",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [{ kind: "command", node_id: "hc_cmd", command: process.execPath, args: ["-e", "process.exit(0)"] }],
		});
		assert.equal(hcRun.status, "applied", hcRun.error);
		const hcEntry = hcRun.pane_manifest[0]!;
		rmSync(readyPath(hcRun.session_dir, hcEntry.instance_id), { force: true });
		const hcDrv = createCommandDriver(join(hcRun.session_dir, `${hcEntry.instance_id}.config.json`), {
			skipComsServer: true,
			pollMs: 10,
			env: { ...process.env, HC_TERMINAL_ID: hcEntry.terminal_id ?? "hc-term-99" },
		});
		t.after(() => hcDrv.shutdown("reload"));
		await hcDrv.start();
		const hcReady = readJson<Record<string, unknown>>(readyPath(hcRun.session_dir, hcEntry.instance_id));
		assert.deepEqual(hcReady.host_ref, { backend: "hc", address: hcEntry.terminal_id ?? "hc-term-99" });
		assert.equal(hcReady.pane_id, undefined);
	});
});

test("Ticket 03 Part 3 (P1-3): parked loop command node restart parity (target, intermediate, gate, pending revision offer, and fail-closed guards)", async t => {
	const countScript = (markerFile: string) => [
		"const fs = require('node:fs');",
		`const p = ${JSON.stringify(markerFile)};`,
		"const prev = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];",
		"prev.push(process.env.BOOTSTRAP_ATTEMPT_ID);",
		"fs.writeFileSync(p, JSON.stringify(prev));",
		"console.log(JSON.stringify({ attempt: process.env.BOOTSTRAP_ATTEMPT_ID }));",
	].join(" ");

	const assertStillParked = async (driver: ReturnType<typeof createCommandDriver>, label: string, onSettled?: () => string) => {
		const outcome = await Promise.race([
			driver.waitUntilSettled().then(() => "settled" as const),
			delay(150).then(() => "parked" as const),
		]);
		assert.equal(outcome, "parked", `${label}: restarted parked command node must stay parked while loop is open${outcome === "settled" && onSettled ? ` (${onSettled()})` : ""}`);
	};
	const waitForCondition = async (fn: () => boolean, label: string, timeoutMs = 4000) => {
		const deadline = Date.now() + timeoutMs;
		while (!fn()) {
			if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
			await delay(10);
		}
	};

	const settleWithin = async (label: string, ...drivers: Array<ReturnType<typeof createCommandDriver>>) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.all(drivers.map(driver => driver.waitUntilSettled())),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error(`Timed out after 4000ms waiting for ${label} to settle`)), 4000);
				}),
			]);
		} finally { clearTimeout(timer); }
	};

	await t.test("an undelivered loop command exits on restart and redelivery followed by rejection surfaces needs_attention", async t => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const runs = join(f.cwd, "attempts.json");
		const run = await f.service.generate({
			topology: "graph", task: "Restart with undelivered result", project_cwd: f.cwd, cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", countScript(runs)] },
				{ kind: "command", node_id: "review", command: "/bin/false", depends_on: ["build"], decision: { on_reject: "build" } },
			],
		});
		assert.equal(run.status, "applied", run.error);
		const [entry, reviewer] = run.pane_manifest;
		const path = join(run.session_dir, `${entry.instance_id}.config.json`);
		const driver = createCommandDriver(path, { skipComsServer: true, sendComs: async () => ({ delivered: false, error: "coms: unreachable: offline" }) });
		t.after(() => driver.shutdown("reload"));
		const review = commandFromConfig(t, join(run.session_dir, `${reviewer.instance_id}.config.json`), { pollMs: 10 });
		await review.start();
		await driver.start();
		await driver.beforeStart();
		await settleWithin("original build after failed delivery", driver);
		const result = resultPath(run.session_dir, entry.attempt_id!);
		const completion = readJson<WorkerCompletion>(result);
		assert.equal(completion.delivery, "failed");

		const runner = fileURLToPath(new URL("./command-runner.ts", import.meta.url));
		const restarted = spawn(process.execPath, [runner, "--bootstrap-worker-config", path], { cwd: f.cwd, stdio: "ignore" });
		t.after(() => { if (restarted.exitCode === null && restarted.signalCode === null) restarted.kill("SIGKILL"); });
		await waitForCondition(() => restarted.exitCode !== null || restarted.signalCode !== null, "undelivered command runner to exit");
		assert.equal(restarted.exitCode, 0);
		assert.equal(readJson<{ pid: number }>(readyPath(run.session_dir, entry.instance_id)).pid, restarted.pid, "restart published its own readiness");

		let prompt: string | undefined;
		const sender = "test-dispatcher";
		const recovered = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "review" }, {
			senderSession: sender,
			wake: async (_target, content) => { prompt = content; },
		});
		assert.equal(recovered.delivery?.transport, "acknowledged", recovered.refused ?? recovered.delivery?.error);
		assert.ok(prompt);
		const wake = { messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: sender }, content: prompt } };
		await review.beforeStart(wake);
		const claimPath = handoffClaimPath(run.session_dir, reviewer.attempt_id!, entry.instance_id);
		const claim = readFileSync(claimPath, "utf8");
		const reviewResult = resultPath(run.session_dir, reviewer.attempt_id!);
		const rejection = readFileSync(reviewResult, "utf8");
		assert.equal(JSON.parse(rejection).result.outputs.verdict, "changes_requested");
		await review.beforeStart(wake);
		assert.equal(readFileSync(claimPath, "utf8"), claim);
		assert.equal(readFileSync(reviewResult, "utf8"), rejection);

		const status = await f.service.waitForStatus(run.task_id, 2000, f.cwd);
		assert.equal(status.outcome.state, "needs_attention", JSON.stringify(status.agents));
		assert.match(status.agents.find(a => a.node_id === "review")?.execution_reason ?? "", /feedback edge.*dead.*build.*exited/i);
		assert.deepEqual(readJson(runs), [entry.attempt_id]);
		assert.deepEqual(readJson(result), completion);
	});

	await t.test("a restarted command with a saved disposition leaves ownership unchanged", async t => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "graph", task: "Restart with a disposition", project_cwd: f.cwd, cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "source", command: "/bin/true" },
				{ kind: "command", node_id: "build", command: "/bin/false", depends_on: ["source"], write_paths: ["work.txt"] },
			],
		});
		assert.equal(run.status, "applied", run.error);
		const entry = run.pane_manifest[1];
		const path = join(run.session_dir, `${entry.instance_id}.config.json`);
		const driver = commandFromConfig(t, path, { pollMs: 10 });
		const config = driver.config;
		const ownership = ownershipPath(run.session_dir, entry.instance_id);
		const at = new Date().toISOString();
		const record = ownershipRecord({
			identity: { run_id: run.task_id, instance_id: config.instance_id, node_id: config.node_id, persona_name: config.persona_name, attempt_id: config.attempt_id! },
			state: "admitted", write_paths: config.write_paths, admitted_at: at, updated_at: at,
		});
		atomicJson(ownership, record);
		const disposition = dispositionPath(run.session_dir, entry.instance_id);
		const saved = dispositionRecord(config, "blocked", "Already blocked", [], at);
		atomicJson(disposition, saved);
		await driver.start();
		await settleWithin("build after saved disposition", driver);
		assert.deepEqual(readJson(ownership), record);
		assert.deepEqual(readJson(disposition), saved);
		assert.equal(existsSync(commandProcessGroupPath(run.session_dir, entry.instance_id)), false);
	});

	for (const mode of ["direct", "factory"] as const) {
		await t.test(`${mode}: parked decision gate, intermediate, and root target re-park on latest attempt across restarts`, async t => {
			const f = serviceFixture(t, [], { independentStateRoots: true });
			const buildLog = join(f.cwd, `build-${mode}.json`);
			const midLog = join(f.cwd, `mid-${mode}.json`);
			const gateLog = join(f.cwd, `gate-${mode}.json`);
			const gateScript = [
				"const fs = require('node:fs');",
				`const p = ${JSON.stringify(gateLog)};`,
				"const prev = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : [];",
				"prev.push(process.env.BOOTSTRAP_ATTEMPT_ID);",
				"fs.writeFileSync(p, JSON.stringify(prev));",
				"const n = Number((process.env.BOOTSTRAP_ATTEMPT_ID || '').split('.').pop());",
				"process.exit(n >= 3 ? 0 : 1);",
			].join(" ");
			const plan: GenerateRequest = {
				topology: "graph",
				task: `P1-3 parked restart ${mode}`,
				project_cwd: f.cwd,
				cleanup: "manual",
				agents: [
					{ kind: "command", node_id: "build", write_paths: ["work.txt"], command: process.execPath, args: ["-e", countScript(buildLog)] },
					{ kind: "command", node_id: "mid", depends_on: ["build"], command: process.execPath, args: ["-e", countScript(midLog)] },
					{
						kind: "command",
						node_id: "gate",
						depends_on: ["mid"],
						command: process.execPath,
						args: ["-e", gateScript],
						decision: { on_reject: "build", max_revisions: 2 },
					},
				],
			};
			let taskId: string;
			let sessionDir: string;
			let paneManifest: BootstrapManifest["pane_manifest"];
			if (mode === "direct") {
				const run = await f.service.generate(plan, model);
				assert.equal(run.status, "applied", run.error);
				taskId = run.task_id;
				sessionDir = run.session_dir;
				paneManifest = run.pane_manifest;
			} else {
				const factory = factoryOperations(join(f.root, "factory-state", "factories.sqlite"), f.service);
				const pub = factory({ action: "publish", name: `p1-3-${mode}`, draft: plan, sessionModel: { ...model, thinkingLevel: "low" } });
				const auth = createManagerAuthority({ pi_session_id: `mgr-p1-3-${mode}` });
				t.after(() => revokeManagerAuthority(auth));
				factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
				factory({ action: "submit", factory_id: pub.factory_id, reference: `ref-${mode}`, brief: plan.task, authority: auth });
				const launched = await factory({ action: "launch", factory_id: pub.factory_id, authority: auth });
				taskId = launched.task_id;
				sessionDir = launched.manifest.session_dir;
				paneManifest = launched.manifest.pane_manifest;
			}

			const cfgOf = (nodeId: string) => join(sessionDir, `${paneManifest.find(e => e.node_id === nodeId)!.instance_id}.config.json`);
			let build = commandFromConfig(t, cfgOf("build"), { pollMs: 10 });
			let mid = commandFromConfig(t, cfgOf("mid"), { pollMs: 10 });
			let gate = commandFromConfig(t, cfgOf("gate"), { pollMs: 10 });
			await build.start();
			await mid.start();
			await gate.start();

			// Attempt 1: build -> mid -> both park BEFORE gate runs; restart parked build and mid while loop is open!
			await build.beforeStart();
			await mid.beforeStart(notification(build, mid));
			const mid1Notif = notification(mid, gate);
			assert.equal(parseOwnershipRecord(readJson(ownershipPath(sessionDir, build.config.instance_id)), { run_id: taskId, instance_id: build.config.instance_id }).state, "admitted");

			await build.shutdown("reload");
			await mid.shutdown("reload");
			build = commandFromConfig(t, cfgOf("build"), { pollMs: 10 });
			mid = commandFromConfig(t, cfgOf("mid"), { pollMs: 10 });
			await build.start();
			await mid.start();
			await assertStillParked(build, `${mode} build attempt 1`);
			await assertStillParked(mid, `${mode} mid attempt 1`);
			assert.equal(parseOwnershipRecord(readJson(ownershipPath(sessionDir, build.config.instance_id)), { run_id: taskId, instance_id: build.config.instance_id }).state, "admitted");

			// Gate runs attempt 1 (rejects, offers build.2, parks), then restarts while parked on attempt 1
			await gate.beforeStart(mid1Notif);
			const gate1Notif = notification(gate, build);
			await gate.shutdown("reload");
			gate = commandFromConfig(t, cfgOf("gate"), { pollMs: 10 });
			await gate.start();
			await assertStillParked(gate, `${mode} gate attempt 1`);

			// Attempt 2: build.2 -> mid.2 -> gate.2 rejects and parks
			await build.beforeStart(gate1Notif);
			await mid.beforeStart(notification(build, mid));
			await gate.beforeStart(notification(mid, gate));
			const gate2Notif = notification(gate, build);

			// Restart parked gate on attempt 2 (must restore attempt 2, NOT exit on attempt 1)
			await gate.shutdown("reload");
			gate = commandFromConfig(t, cfgOf("gate"), { pollMs: 10 });
			await gate.start();
			await assertStillParked(gate, `${mode} gate attempt 2`, () => JSON.stringify({
				status: f.service.status(taskId, f.cwd).agents.find(a => a.node_id === "gate"),
				files: readdirSync(sessionDir),
			}));

			// Attempt 3: deliver gate.2 feedback -> build.3 -> mid.3 -> gate.3 approves & finalizes
			await build.beforeStart(gate2Notif);
			await mid.beforeStart(notification(build, mid));
			await gate.beforeStart(notification(mid, gate));

			await settleWithin(`${mode} build, mid, and gate after attempt 3`, build, mid, gate);
			const st = f.service.status(taskId, f.cwd);
			assert.equal(st.outcome.state, "succeeded", `${mode}: ${JSON.stringify(st.worker_errors)}`);
			assert.deepEqual(readJson(buildLog), [`${build.config.instance_id}.1`, `${build.config.instance_id}.2`, `${build.config.instance_id}.3`]);
			assert.deepEqual(readJson(midLog), [`${mid.config.instance_id}.1`, `${mid.config.instance_id}.2`, `${mid.config.instance_id}.3`]);
			assert.deepEqual(readJson(gateLog), [`${gate.config.instance_id}.1`, `${gate.config.instance_id}.2`, `${gate.config.instance_id}.3`]);
			assert.equal(parseOwnershipRecord(readJson(ownershipPath(sessionDir, build.config.instance_id)), { run_id: taskId, instance_id: build.config.instance_id }).state, "released");
		});
	}

	await t.test("restarted parked root target admits pending revision offer already on disk via real Coms", async t => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const buildLog = join(f.cwd, "root-target-log.json");
		const run = await f.service.generate({
			topology: "graph",
			task: "P1-3 restart picks up pending revision offer",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", countScript(buildLog)] },
				{
					kind: "command",
					node_id: "gate",
					depends_on: ["build"],
					command: process.execPath,
					args: ["-e", "process.exit(process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1') ? 1 : 0)"],
					decision: { on_reject: "build", max_revisions: 1 },
				},
			],
		}, model);
		assert.equal(run.status, "applied", run.error);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const gateEntry = run.pane_manifest.find(e => e.node_id === "gate")!;
		rmSync(readyPath(run.session_dir, buildEntry.instance_id), { force: true });
		rmSync(readyPath(run.session_dir, gateEntry.instance_id), { force: true });

		const gateHold = deferredGate();
		const buildRestartHold = deferredGate();
		let build = createCommandDriver(join(run.session_dir, `${buildEntry.instance_id}.config.json`), { skipComsServer: false, pollMs: 10 });
		const gate = createCommandDriver(join(run.session_dir, `${gateEntry.instance_id}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: gateHold.promise });
		t.after(() => { void build.shutdown("reload"); void gate.shutdown("reload"); });
		const startGate = gate.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, gateEntry.instance_id)), "gate ready");
		await build.start();

		// Wait until build finishes attempt 1 and delivers to gate (which is held pre-release), then restart build held at pre-release barrier.
		await waitForCondition(() => {
			const p = resultPath(run.session_dir, `${buildEntry.instance_id}.1`);
			return existsSync(p) && readJson<WorkerCompletion>(p).delivery === "sent";
		}, "build.1 delivered");
		await build.shutdown("reload");
		build = createCommandDriver(join(run.session_dir, `${buildEntry.instance_id}.config.json`), { skipComsServer: false, pollMs: 10, holdRelease: buildRestartHold.promise });
		t.after(() => build.shutdown("reload"));
		const startRestartedBuild = build.start();
		await waitForCondition(() => existsSync(readyPath(run.session_dir, buildEntry.instance_id)), "restarted build ready");

		// Release gate -> gate.1 rejects, ACKs Coms on restarting build (ignored pre-release), writes build.2 offer, and stays parked!
		gateHold.resolve();
		await startGate;
		await waitForCondition(() => {
			const p = resultPath(run.session_dir, `${gateEntry.instance_id}.1`);
			return existsSync(p) && readJson<WorkerCompletion>(p).delivery === "sent";
		}, "gate.1 delivered");
		assert.equal(existsSync(resultPath(run.session_dir, `${buildEntry.instance_id}.2`)), false, "build must not run attempt 2 before crossing release");

		// Now let restarted build cross release -> re-parks on attempt 1, scans build.2 pending offer, runs build.2 -> gate.2 approves!
		buildRestartHold.resolve();
		await startRestartedBuild;
		await settleWithin("restarted build and gate after pending revision", build, gate);
		const st2 = f.service.status(run.task_id, f.cwd);
		assert.equal(st2.outcome.state, "succeeded", JSON.stringify({ st2, files: readdirSync(run.session_dir) }));
		assert.deepEqual(readJson(buildLog), [`${buildEntry.instance_id}.1`, `${buildEntry.instance_id}.2`]);
	});

	for (const crashedAfter of ["claim_only", "pgid_spawned"] as const) {
		await t.test(`restarted attempt 2+ root loop target fails closed after ${crashedAfter} and never re-runs`, async t => {
			const f = serviceFixture(t, [], { independentStateRoots: true });
			const runMarker = join(f.cwd, `ran-${crashedAfter}.json`);
			const run = await f.service.generate({
				topology: "graph",
				task: `P1-3 fail-closed restart ${crashedAfter}`,
				project_cwd: f.cwd,
				cleanup: "manual",
				agents: [
					{ kind: "command", node_id: "build", command: process.execPath, args: ["-e", countScript(runMarker)] },
					{
						kind: "command",
						node_id: "gate",
						depends_on: ["build"],
						command: process.execPath,
						args: ["-e", "process.exit(1)"],
						decision: { on_reject: "build", max_revisions: 1 },
					},
				],
			}, model);
			assert.equal(run.status, "applied", run.error);
			const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
			const gateEntry = run.pane_manifest.find(e => e.node_id === "gate")!;
			const build = commandFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), { pollMs: 10 });
			const gate = commandFromConfig(t, join(run.session_dir, `${gateEntry.instance_id}.config.json`), { pollMs: 10 });
			await build.start();
			await gate.start();
			await build.beforeStart();
			await gate.beforeStart(notification(build, gate)); // attempt 1 rejects & reserves attempt 2

			// Claim attempt 2 on build, then simulate crash before result (either claim_only or pgid_spawned)
			const att2Key = `${buildEntry.instance_id}.2`;
			const offer = parseHandoffOffer(readJson<unknown>(handoffOfferPath(run.session_dir, att2Key, gateEntry.instance_id)));
			atomicJson(handoffClaimPath(run.session_dir, att2Key, gateEntry.instance_id), {
				version: 1,
				handoff_id: offer.handoff_id,
				state: "accepted",
				run_id: run.task_id,
				source: { ...offer.source, session_id: `session-${gateEntry.instance_id}` },
				destination: offer.destination,
				input_digest: offer.input_digest,
				offer: "matched",
				accepted_at: new Date().toISOString(),
			});
			if (crashedAfter === "pgid_spawned") {
				atomicJson(commandProcessGroupPath(run.session_dir, att2Key), {
					version: 1,
					identity: { run_id: run.task_id, node_id: "build", persona_name: "build", attempt_id: att2Key, instance_id: buildEntry.instance_id },
					pgid: 2147483645,
					started_at: new Date().toISOString(),
				});
			}
			await build.shutdown("reload");

			const restarted = commandFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), { pollMs: 10 });
			await restarted.start();
			await settleWithin(`restarted build after ${crashedAfter}`, restarted);

			assert.deepEqual(readJson(runMarker), [`${buildEntry.instance_id}.1`], `${crashedAfter}: attempt 2 must NEVER re-run on restart`);
			assert.equal(existsSync(resultPath(run.session_dir, att2Key)), false);
			assert.equal(existsSync(dispositionPath(run.session_dir, att2Key)), true, `${crashedAfter}: must persist attempt-2 needs_attention disposition`);
			const disp = parseDisposition(readJson<unknown>(dispositionPath(run.session_dir, att2Key)), {
				run_id: run.task_id,
				instance_id: buildEntry.instance_id,
				node_id: "build",
				attempt_id: att2Key,
				kind: "command",
			});
			assert.equal(disp.state, "needs_attention");
			assert.match(disp.reason, crashedAfter === "pgid_spawned" ? /already started/i : /was accepted/i);
			const st = f.service.status(run.task_id, f.cwd);
			assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		});
	}
});





