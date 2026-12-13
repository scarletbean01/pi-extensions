import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildTaskInputRecord, taskInputPath } from "./contracts.ts";
import { createCommandDriver } from "./command-runner.ts";
import { COMMAND_RUNNER_CAPABILITIES, commandNodeAdapter } from "./node-runner-command.ts";
import type { NodeRunnerAdapter } from "./node-runner-contract.ts";
import { DEFAULT_NODE_RUNNER_ADAPTERS, createNodeRunnerDriver, getNodeRunnerAdapter } from "./node-runner.ts";
import { atomicJson, parseCompletion, resultPath } from "./session-store.ts";

function makeMinimalCommandSession(t: test.TestContext, overrides: Record<string, unknown> = {}) {
	const root = mkdtempSync(join(tmpdir(), "bs-node-runner-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const sessionDir = join(root, "session");
	const comsDir = join(root, "coms");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(comsDir, { recursive: true });

	const taskId = "run-nr-1";
	const token = "tok-nr-1";
	const instanceId = "cmd-1";
	const nodeId = "check";

	const config = {
		version: 7,
		topology: "chain",
		kind: "command",
		task_id: taskId,
		token,
		node_id: nodeId,
		instance_id: instanceId,
		attempt_id: instanceId,
		persona_name: `command:${nodeId}`,
		sub_task: "Run check",
		project_cwd: cwd,
		session_dir: sessionDir,
		coms_dir: comsDir,
		coms_project: "test-proj",
		ready_timeout_ms: 5000,
		command: process.execPath,
		args: ["-e", "console.log(JSON.stringify({ ok: true, value: 42 }))"],
		working_directory: ".",
		...overrides,
	};
	const configPath = join(sessionDir, `${instanceId}.config.json`);
	atomicJson(configPath, config);

	const taskInput = buildTaskInputRecord({
		identity: {
			run_id: taskId,
			node_id: nodeId,
			persona_name: `command:${nodeId}`,
			attempt_id: instanceId,
			instance_id: instanceId,
		},
		brief: {
			task: "Run check",
			goal: "Run check",
		},
		assignment: {
			kind: "command",
			command: config.command,
			args: config.args,
			working_directory: config.working_directory,
			sub_task: config.sub_task,
		},
		roster: [{
			kind: "command",
			node_id: nodeId,
			instance_id: instanceId,
			persona_name: `command:${nodeId}`,
			sub_task: config.sub_task,
		}],
	});
	atomicJson(taskInputPath(sessionDir, instanceId), taskInput);
	atomicJson(join(sessionDir, "release.json"), { task_id: taskId, token });
	return { root, cwd, sessionDir, comsDir, taskId, token, instanceId, nodeId, configPath, config };
}

test("DEFAULT_NODE_RUNNER_ADAPTERS registers only the command adapter with static capabilities", () => {
	assert.deepEqual(Object.keys(DEFAULT_NODE_RUNNER_ADAPTERS), ["command"]);
	assert.equal(getNodeRunnerAdapter("command"), commandNodeAdapter);
	assert.throws(() => getNodeRunnerAdapter("agent"), /no adapter registered for node kind: agent/);
	assert.throws(() => getNodeRunnerAdapter("unknown"), /no adapter registered for node kind: unknown/);

	assert.equal(Object.isFrozen(COMMAND_RUNNER_CAPABILITIES), true);
	assert.deepEqual(COMMAND_RUNNER_CAPABILITIES, {
		launch_mode: "host_terminal",
		local_checkout_access: "exclusive_or_shared",
		loop_revision_mode: "parked_process",
		steering_notes: false,
		direction_requests: false,
		token_telemetry: false,
		decision_verdicts: true,
		external_effects: "bounded_local",
		completion_channel: "exit_code",
		direct_coms_handoff: true,
	});
});

test("createNodeRunnerDriver refuses unregistered kinds and createCommandDriver delegates through the command adapter", t => {
	const f = makeMinimalCommandSession(t);
	const driver = createCommandDriver(f.configPath, { skipComsServer: true });
	assert.equal(driver.adapter, commandNodeAdapter);
	assert.equal(driver.capabilities, COMMAND_RUNNER_CAPABILITIES);

	const agentConfigPath = join(f.sessionDir, "agent-1.config.json");
	writeFileSync(agentConfigPath, JSON.stringify({
		...f.config,
		version: 2,
		kind: "agent",
		command: undefined,
		args: undefined,
		working_directory: undefined,
		instance_id: "agent-1",
		node_id: "worker",
		persona_name: "builder",
	}, null, 2));
	assert.throws(
		() => createNodeRunnerDriver(agentConfigPath, { skipComsServer: true }),
		/no adapter registered for node kind: agent/,
	);
	assert.throws(
		() => createCommandDriver(agentConfigPath, { skipComsServer: true }),
		/command-runner refuses non-command node worker/,
	);
});

test("generic node-runner.ts CLI executes a command node end-to-end and writes a compatible completion", async t => {
	const f = makeMinimalCommandSession(t);
	const runnerPath = resolve(import.meta.dirname, "node-runner.ts");
	const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
		const proc = spawn(
			process.execPath,
			["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", f.configPath],
			{ cwd: f.cwd, stdio: "pipe" },
		);
		let stderr = "";
		proc.stderr?.on("data", chunk => { stderr += chunk.toString("utf8"); });
		proc.on("error", rejectExit);
		proc.on("close", code => {
			if (code !== 0) rejectExit(new Error(`node-runner exited ${code}: ${stderr}`));
			else resolveExit(code);
		});
	});
	assert.equal(exitCode, 0);

	const resPath = resultPath(f.sessionDir, f.instanceId);
	assert.equal(existsSync(resPath), true);
	const raw = JSON.parse(readFileSync(resPath, "utf8")) as Record<string, unknown>;
	assert.equal(raw.version, 7);
	assert.equal(raw.delivery, "not_required");
	const parsed = parseCompletion(raw, {
		task_id: f.taskId,
		token: f.token,
		node_id: f.nodeId,
		instance_id: f.instanceId,
	});
	assert.equal(parsed.result.status, "success");
	assert.deepEqual(parsed.result.outputs, { ok: true, value: 42 });
	assert.equal(parsed.result.command_evidence?.exit_code, 0);
	assert.equal(parsed.result.command_evidence?.version, 1);
});

test("generic node-runner host honors adapter local_checkout_access: none without creating write-scope snapshots", async t => {
	const f = makeMinimalCommandSession(t);
	const stubAdapter: NodeRunnerAdapter = {
		kind: "command",
		label: "Stub",
		capabilities: Object.freeze({
			launch_mode: "headless_process",
			local_checkout_access: "none",
			loop_revision_mode: "clean_slate",
			steering_notes: false,
			direction_requests: false,
			token_telemetry: false,
			decision_verdicts: false,
			external_effects: "none",
			completion_channel: "exit_code",
		}),
		validateConfig() {},
		buildInvocation(config) {
			return {
				command: process.execPath,
				args: ["-e", "process.stdout.write('stub-ok')"],
				cwd: config.project_cwd,
				env: { PATH: process.env.PATH ?? "" },
				stdin: "ignore",
				captureLimitBytes: 1024,
			};
		},
		classifyOutcome(config, _invocation, outcome) {
			return {
				result: {
					agent_name: config.persona_name,
					node_id: config.node_id,
					status: outcome.exitCode === 0 ? "success" : "failure",
					summary: `stub:${outcome.stdoutText}`,
					detail: outcome.stdoutText,
				},
			};
		},
	};

	const driver = createNodeRunnerDriver(
		f.configPath,
		{ skipComsServer: true },
		{ command: stubAdapter },
	);
	assert.equal(driver.adapter, stubAdapter);
	assert.equal(driver.capabilities.local_checkout_access, "none");
	await driver.start();
	await driver.beforeStart();
	await driver.waitUntilSettled();

	assert.equal(existsSync(join(f.sessionDir, `${f.instanceId}.write-scope-before.json`)), false);
	assert.equal(existsSync(join(f.sessionDir, `${f.instanceId}.write-scope.json`)), false);
	const raw = JSON.parse(readFileSync(resultPath(f.sessionDir, f.instanceId), "utf8")) as { result: { status: string; summary: string } };
	assert.equal(raw.result.status, "success");
	assert.equal(raw.result.summary, "stub:stub-ok");
});
