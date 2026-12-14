import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gate, isolatedPiEnvironment, probeCommand, spawnGroup } from "./test-harness.ts";

test("real Pi reload reconciles restored Bootstrap tools after late session-start registration", { timeout: 30_000 }, async t => {
	const iso = isolatedPiEnvironment();
	t.after(() => iso.cleanup());
	if (!gate(t, await probeCommand("pi", ["--version"], iso.env))) return;
	const logPath = join(iso.root, "active-tools.jsonl");
	const snapshotPath = join(iso.root, "active-tools.json");
	const extensionPath = join(iso.root, "reload-probe.ts");
	writeFileSync(extensionPath, `
import { appendFileSync, writeFileSync } from "node:fs";
export default function (pi: any) {
  pi.on("session_start", (event: any) => {
    pi.registerTool({ name: "probe_unrelated", label: "Probe", description: "Probe", parameters: { type: "object", properties: {} }, defaultActive: false, async execute() { return { content: [{ type: "text", text: "ok" }] }; } });
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ reason: event.reason }) + "\\n");
  });
  pi.registerCommand("probe-snapshot", { handler: () => {
    const active = pi.getActiveTools();
    writeFileSync(${JSON.stringify(snapshotPath)}, JSON.stringify(active));
    return active.join(",");
  } });
  pi.registerCommand("seed-reload", { description: "Restore stale tool names then reload", handler: async (_args: any, ctx: any) => {
    pi.setActiveTools([...pi.getActiveTools(), "bootstrap_status", "bootstrap_report", "probe_unrelated"]);
    await ctx.reload();
  } });
}
`);
	const bootstrapPath = fileURLToPath(new URL("../bootstrap.ts", import.meta.url));
	const group = spawnGroup("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "--mode", "rpc",
		"-e", bootstrapPath, "-e", extensionPath,
	], { cwd: iso.root, env: iso.env });
	let stdout = "";
	let stderr = "";
	group.child.stdout.on("data", data => { stdout += data.toString(); });
	group.child.stderr.on("data", data => { stderr += data.toString(); });
	t.after(async () => { await group.stop(); });
	const readEvents = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
	const waitFor = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 8_000;
		while (!predicate()) {
			assert.ok(Date.now() < deadline, `${message}\n${stderr}\n${stdout}`);
			await new Promise(resolve => setTimeout(resolve, 20));
		}
	};
	const request = (id: string, message: string) => group.child.stdin.write(JSON.stringify({ id, type: "prompt", message }) + "\n");
	const snapshot = async (id: string) => {
		try { unlinkSync(snapshotPath); } catch { /* first observation */ }
		request(id, "/probe-snapshot");
		await waitFor(() => existsSync(snapshotPath) || group.child.exitCode !== null, `Pi did not return ${id} snapshot`);
		assert.equal(group.child.exitCode, null, `Pi exited during ${id}\n${stderr}\n${stdout}`);
		return JSON.parse(readFileSync(snapshotPath, "utf8")) as string[];
	};
	await waitFor(() => readEvents().length >= 1 || group.child.exitCode !== null, "Pi did not start");
	assert.equal(group.child.exitCode, null, `Pi exited during startup\n${stderr}\n${stdout}`);
	assert.equal(readEvents()[0]!.reason, "startup");
	const first = await snapshot("first-snapshot");
	assert.ok(first.includes("bootstrap_generate"));
	assert.ok(!first.includes("bootstrap_status"));
	request("seed-reload", "/seed-reload");
	await waitFor(() => readEvents().length >= 2 || group.child.exitCode !== null, "Pi did not finish reload");
	assert.equal(group.child.exitCode, null, `Pi exited during reload\n${stderr}\n${stdout}`);
	assert.equal(readEvents()[1]!.reason, "reload");
	const reloaded = await snapshot("reloaded-snapshot");
	assert.ok(reloaded.includes("probe_unrelated"), "a tool registered in a later session_start hook must retain its restored activation");
	for (const name of ["bootstrap_status", "bootstrap_report", "bootstrap_recover", "bootstrap_cancel", "bootstrap_cleanup", "factory_inspect", "factory_propose_constraint"]) {
		assert.ok(!reloaded.includes(name), `${name} should not be restored without durable demand`);
	}
	assert.doesNotMatch(stdout, /agent_start|tool_execution_start/, "reload probe must not call a model or launch a Host node");
});

test("real Pi RPC startup reconciles an open run promptly when .progress.json is a FIFO", { timeout: 30_000 }, async t => {
	const iso = isolatedPiEnvironment();
	t.after(() => iso.cleanup());
	if (!gate(t, await probeCommand("pi", ["--version"], iso.env))) return;

	const projectCwd = realpathSync(iso.root);
	const taskId = "rt-fifo-progress";
	const sessionDir = join(projectCwd, ".pi", "agent-sessions", taskId);
	mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
	const fifoPath = join(sessionDir, "a1-worker.progress.json");
	execFileSync("mkfifo", [fifoPath], { timeout: 5_000 });
	t.after(() => { try { unlinkSync(fifoPath); } catch { /* already cleaned */ } });

	const manifest = {
		version: 2,
		request_form: "nodes",
		task_id: taskId,
		task: "FIFO progress regression",
		topology: "team",
		project_cwd: projectCwd,
		session_dir: sessionDir,
		workspace_id: "w",
		coms_project: `boot-${taskId}`,
		status: "applied",
		phase: "released",
		token: "tok",
		created_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
		pane_manifest: [
			{
				node_id: "worker",
				persona_name: "builder",
				attempt_id: "a1-worker.1",
				instance_id: "a1-worker",
				expected_coms_name: "a1-worker",
				expected_model: "provider/model",
				label: `${taskId}:a1-worker`,
				status: "released",
			},
		],
	};
	writeFileSync(join(iso.stateDir, `${taskId}.json`), JSON.stringify(manifest));
	writeFileSync(join(sessionDir, "manifest.json"), JSON.stringify(manifest));

	const logPath = join(iso.root, "fifo-events.jsonl");
	const snapshotPath = join(iso.root, "fifo-snapshot.json");
	const extensionPath = join(iso.root, "fifo-probe.ts");
	writeFileSync(extensionPath, `
import { appendFileSync, writeFileSync } from "node:fs";
export default function (pi: any) {
  pi.on("session_start", (event: any) => {
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ reason: event.reason }) + "\\n");
  });
  pi.registerCommand("probe-snapshot", { handler: () => {
    const active = pi.getActiveTools();
    writeFileSync(${JSON.stringify(snapshotPath)}, JSON.stringify(active));
    return active.join(",");
  } });
}
`);
	const bootstrapPath = fileURLToPath(new URL("../bootstrap.ts", import.meta.url));
	const group = spawnGroup("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "--mode", "rpc",
		"-e", bootstrapPath, "-e", extensionPath,
	], { cwd: projectCwd, env: iso.env });
	let stdout = "";
	let stderr = "";
	group.child.stdout.on("data", data => { stdout += data.toString(); });
	group.child.stderr.on("data", data => { stderr += data.toString(); });
	t.after(async () => { await group.stop(); });
	const waitFor = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 8_000;
		while (!predicate()) {
			assert.ok(Date.now() < deadline, `${message}\n${stderr}\n${stdout}`);
			await new Promise(resolve => setTimeout(resolve, 20));
		}
	};
	await waitFor(() => existsSync(logPath) || group.child.exitCode !== null, "Pi did not start with FIFO at .progress.json");
	assert.equal(group.child.exitCode, null, `Pi exited during startup\n${stderr}\n${stdout}`);
	group.child.stdin.write(JSON.stringify({ id: "snap", type: "prompt", message: "/probe-snapshot" }) + "\n");
	await waitFor(() => existsSync(snapshotPath) || group.child.exitCode !== null, "Pi did not return snapshot");
	assert.equal(group.child.exitCode, null, `Pi exited during snapshot\n${stderr}\n${stdout}`);
	const active = JSON.parse(readFileSync(snapshotPath, "utf8")) as string[];
	for (const name of ["bootstrap_generate", "bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) {
		assert.ok(active.includes(name), name);
	}
	assert.ok(!active.includes("bootstrap_recover"));
	assert.doesNotMatch(stdout, /agent_start|tool_execution_start/, "FIFO regression probe must not call a model or launch a Host node");
});

test("real Pi RPC dry_run activates run tools once and keeps active tool list invariant through plan_id launch and wait", { timeout: 30_000 }, async t => {
	const iso = isolatedPiEnvironment();
	t.after(() => iso.cleanup());
	if (!gate(t, await probeCommand("pi", ["--version"], iso.env))) return;

	const projectCwd = realpathSync(iso.root);
	const agentsDir = join(projectCwd, ".pi", "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(join(agentsDir, "helper.md"), "---\nmodel: provider/model\n---\nHelp.\n");

	const logPath = join(iso.root, "dryrun-events.jsonl");
	const resultPath = join(iso.root, "dryrun-result.json");
	const bootstrapPath = fileURLToPath(new URL("../bootstrap.ts", import.meta.url));
	const storePath = fileURLToPath(new URL("../bootstrap/session-store.ts", import.meta.url));
	const wrapperPath = join(iso.root, "dryrun-wrapper.ts");
	writeFileSync(wrapperPath, `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import registerBootstrap from ${JSON.stringify(bootstrapPath)};
import { atomicJson, completionRecord, readyPath, resultPath as buildResultPath } from ${JSON.stringify(storePath)};

export default function (pi: any) {
  const captured = new Map<string, any>();
  const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
  const wrapped = Object.create(pi);
  wrapped.registerTool = (tool: any) => {
    captured.set(tool.name, tool);
    return pi.registerTool(tool);
  };
  wrapped.exec = async (_command: string, args: string[]) => {
    const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ result }), stderr: "" });
    if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "w" } });
    if (args[0] === "tab" && args[1] === "create") {
      const id = String(tabs.length + 1);
      const tab = { tab_id: id, pane_id: id, terminal_id: id, label: args[args.indexOf("--label") + 1], cwd: ${JSON.stringify(projectCwd)} };
      tabs.push(tab);
      return ok({ tab, root_pane: { pane_id: id, terminal_id: id } });
    }
    if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "w" }], tabs, panes: tabs });
    if (args[0] === "tab" && args[1] === "close") {
      const index = tabs.findIndex(tab => tab.tab_id === args[2]);
      if (index !== -1) tabs.splice(index, 1);
      return ok({});
    }
    if (args[0] === "pane" && args[1] === "run") {
      const [task, instance] = tabs.find(tab => tab.pane_id === args[2])!.label.split(":");
      const dir = join(${JSON.stringify(projectCwd)}, ".pi", "agent-sessions", task);
      const config = JSON.parse(readFileSync(join(dir, instance + ".config.json"), "utf8"));
      const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: instance, endpoint: "/unused", model: "provider/model" };
      const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
      mkdirSync(registryDir, { recursive: true });
      atomicJson(join(registryDir, instance + ".json"), ready);
      atomicJson(readyPath(dir, instance), ready);
      setTimeout(() => {
        atomicJson(buildResultPath(dir, instance), completionRecord(config, {
          node_id: config.node_id, agent_name: config.persona_name, status: "success", summary: "Runtime ok", detail: "",
        }, "not_required", new Date().toISOString()));
      }, 20);
      return ok({});
    }
    return ok({});
  };
  registerBootstrap(wrapped);
  pi.on("session_start", (event: any) => {
    appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ reason: event.reason }) + "\\n");
  });
  pi.registerCommand("probe-dryrun", { handler: async (_args: any, ctx: any) => {
    const before = pi.getActiveTools();
    const gen = captured.get("bootstrap_generate");
    const launchCtx = { ...ctx, model: { provider: "provider", id: "model" } };
    const dry = await gen.execute("dry-1", {
      topology: "graph",
      task: "Runtime activation probe",
      project_cwd: ${JSON.stringify(projectCwd)},
      cleanup: "on_success",
      cleanup_settle_ms: 0,
      dry_run: true,
      agents: [{ node_id: "only", persona: "helper", sub_task: "Inspect" }],
    }, undefined, undefined, launchCtx);
    const afterDry = pi.getActiveTools();
    const launch = await gen.execute("launch-1", {
      plan_id: dry.details.plan_id,
      wait_ms: 5000,
    }, undefined, undefined, launchCtx);
    const afterLaunchWait = pi.getActiveTools();
    const launchText = launch.content?.map((p: any) => p.text).join("\\n") ?? "";
    writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
      before,
      afterDry,
      afterLaunchWait,
      dryStatus: dry.details?.status,
      planId: dry.details?.plan_id,
      launchIsError: launch.isError === true,
      launchStatus: launch.details?.status,
      launchOutcome: launch.details?.outcome?.state,
      autoReport: launch.details?.auto_report,
      reportExists: Boolean(launch.details?.report_json && existsSync(launch.details.report_json)),
      launchText,
    }));
    return "ok";
  } });
}
`);
	const group = spawnGroup("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "--mode", "rpc",
		"-e", wrapperPath,
	], { cwd: projectCwd, env: { ...iso.env, HERDR_ENV: "1", HERDR_PANE_ID: "parent", PI_BOOTSTRAP_HOST: "herdr" } });
	let stdout = "";
	let stderr = "";
	group.child.stdout.on("data", data => { stdout += data.toString(); });
	group.child.stderr.on("data", data => { stderr += data.toString(); });
	t.after(async () => { await group.stop(); });
	const waitFor = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 8_000;
		while (!predicate()) {
			assert.ok(Date.now() < deadline, `${message}\n${stderr}\n${stdout}`);
			await new Promise(resolve => setTimeout(resolve, 20));
		}
	};
	await waitFor(() => existsSync(logPath) || group.child.exitCode !== null, "Pi did not start for dry_run activation probe");
	assert.equal(group.child.exitCode, null, `Pi exited during startup\n${stderr}\n${stdout}`);
	group.child.stdin.write(JSON.stringify({ id: "probe", type: "prompt", message: "/probe-dryrun" }) + "\n");
	await waitFor(() => existsSync(resultPath) || group.child.exitCode !== null, "Pi did not return dry_run probe result");
	assert.equal(group.child.exitCode, null, `Pi exited during probe\n${stderr}\n${stdout}`);
	const result = JSON.parse(readFileSync(resultPath, "utf8"));
	assert.equal(result.dryStatus, "planned");
	assert.match(result.planId, /^plan-[0-9a-f]{32}$/);
	assert.ok(result.before.includes("bootstrap_generate"));
	for (const name of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) {
		assert.ok(!result.before.includes(name), `${name} should start inactive before first bootstrap_generate`);
		assert.ok(result.afterDry.includes(name), `${name} should activate on dry_run`);
	}
	assert.ok(!result.afterDry.includes("bootstrap_recover"));
	assert.ok(!result.afterDry.includes("factory_inspect"));
	assert.deepEqual(result.afterLaunchWait, result.afterDry, "active tool list must stay invariant across dry_run -> plan_id launch -> wait");
	assert.equal(result.launchIsError, false, result.launchText);
	assert.equal(result.launchStatus, "cleaned", result.launchText);
	assert.equal(result.launchOutcome, "succeeded", result.launchText);
	assert.equal(result.autoReport, true, result.launchText);
	assert.equal(result.reportExists, true, result.launchText);
	assert.match(result.launchText, /Report saved:/);
	assert.doesNotMatch(result.launchText, /Next: bootstrap_status with wait_ms/);
	assert.doesNotMatch(result.launchText, /Use bootstrap_report/);
	assert.doesNotMatch(stdout, /agent_start|tool_execution_start/, "runtime activation probe must not call a model or launch a Host node");
});
