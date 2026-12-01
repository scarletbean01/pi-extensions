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
