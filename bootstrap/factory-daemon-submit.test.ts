import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { probeDaemon, sendDaemonRequest } from "../factory/daemon.ts";
import { processIncarnation } from "../factory/authority.ts";
import { createManagerAuthority, factoryOperations, listDaemonMembersForTakeover, revokeManagerAuthority } from "../factory/operations.ts";
import { openPassiveReadTransaction } from "../factory/storage.ts";
import { createFactoryQueueScheduler } from "../factory/scheduler.ts";
import { FACTORY_TERMINALS_CLOSED_FILE } from "./checkout-observation.ts";
import { resolveDaemonRunLogPath } from "../factory/daemon-run-log.ts";
import { buildDaemonMemberRow, buildStateRow, managerRecordDigest } from "./factory-records.ts";
import { claimOutcome } from "./cancellation.ts";
import { claimHandoff, offerHandoff } from "./handoff.ts";
import { finalizeReview, reserveRevision, reviewLoopFor, revisionExhaustionReason } from "./review-loop.ts";
import { atomicJson, completionRecord, readJson, resultPath, type WorkerConfig } from "./session-store.ts";
import { requestVersion } from "./factory-requests.ts";
import { BootstrapService, type GenerateRequest } from "./lifecycle.ts";
import { commitEscalationLocked, updateEscalation } from "./review-loop.ts";
import { commitNodeSuccession, updateNodeSuccession } from "./succession-store.ts";
import { commandFromConfig, serviceFixture } from "./test-support/chain-fixture.ts";
import { setupFakeHcOnPath } from "./test-support/fake-hc-path.ts";
import { gate, probeCommand } from "./test-harness.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PI_FACTORY_BIN = join(REPO_ROOT, "pi-factory");
const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

function makeDaemonEnv(root: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
	const home = join(root, "home");
	const xdg = join(root, "xdg");
	const stateDir = join(root, "state");
	const coordDir = join(root, "coord");
	const agentDir = join(root, "agent");
	for (const dir of [home, xdg, stateDir, coordDir, agentDir]) {
		mkdirSync(dir, { recursive: true });
	}
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		XDG_DATA_HOME: xdg,
		PI_CODING_AGENT_DIR: agentDir,
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: stateDir,
		PI_FACTORY_COORDINATION_DIR: coordDir,
	};
	for (const [k, v] of Object.entries(extra)) {
		if (v === undefined) delete env[k];
		else env[k] = v;
	}
	return env;
}

function runCli(
	args: string[],
	env: NodeJS.ProcessEnv,
	options: { cwd?: string; input?: string | Buffer; timeout?: number } = {},
) {
	return spawnSync(PI_FACTORY_BIN, args, {
		encoding: "utf8",
		env,
		cwd: options.cwd,
		input: options.input,
		timeout: options.timeout ?? 30_000,
	});
}

function runCliAsync(
	args: string[],
	env: NodeJS.ProcessEnv,
	options: { cwd?: string; input?: string | Buffer; timeoutMs?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
	const timeoutMs = options.timeoutMs ?? 20_000;
	return new Promise((resolveDone, rejectDone) => {
		const child = spawn(PI_FACTORY_BIN, args, {
			env,
			cwd: options.cwd,
			stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			try { child.kill("SIGKILL"); } catch { /* already dead */ }
			rejectDone(new Error(`CLI timed out after ${timeoutMs}ms: pi-factory ${args.join(" ")}\nstdout: ${stdout}\nstderr: ${stderr}`));
		}, timeoutMs);
		timer.unref?.();
		child.stdout.on("data", chunk => { stdout += chunk.toString(); });
		child.stderr.on("data", chunk => { stderr += chunk.toString(); });
		child.once("error", err => { clearTimeout(timer); rejectDone(err); });
		child.once("exit", code => { clearTimeout(timer); resolveDone({ status: code, stdout, stderr }); });
		if (options.input !== undefined && child.stdin) {
			child.stdin.end(options.input);
		}
	});
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out: ${message}`);
		await new Promise(r => setTimeout(r, 50));
	}
}

async function startDaemon(
	t: TestContext,
	env: NodeJS.ProcessEnv,
	cwd: string,
	serveArgs: string[] = [],
): Promise<{ child: ChildProcess; socketPath: string; stdout: () => string; stderr: () => string; stop: () => Promise<void> }> {
	const stateDir = env.PI_FACTORY_STATE_DIR!;
	const socketPath = env.PI_FACTORY_DAEMON_SOCKET ?? join(stateDir, "daemon.sock");
	let stdout = "";
	let stderr = "";
	const child = spawn(PI_FACTORY_BIN, ["serve", ...serveArgs], {
		env,
		cwd,
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout.on("data", chunk => { stdout += chunk.toString(); });
	child.stderr.on("data", chunk => { stderr += chunk.toString(); });
	const stop = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		child.kill("SIGTERM");
		await new Promise<void>(resolveStop => {
			const timer = setTimeout(() => {
				try { child.kill("SIGKILL"); } catch { /* already dead */ }
			}, 5_000);
			timer.unref?.();
			child.once("exit", () => { clearTimeout(timer); resolveStop(); });
		});
	};
	t.after(stop);
	await waitFor(
		() => existsSync(socketPath) || child.exitCode !== null,
		`daemon did not open socket ${socketPath}\nstdout: ${stdout}\nstderr: ${stderr}`,
	);
	assert.equal(child.exitCode, null, `daemon exited early (${child.exitCode})\nstdout: ${stdout}\nstderr: ${stderr}`);
	return { child, socketPath, stdout: () => stdout, stderr: () => stderr, stop };
}

function commandDraft(projectCwd: string, script: string): GenerateRequest {
	return {
		project_cwd: projectCwd,
		topology: "graph",
		task: "Run deterministic command node",
		agents: [
			{
				node_id: "check",
				kind: "command",
				sub_task: "Execute script",
				command: process.execPath,
				args: ["-e", script],
			},
		],
	};
}

function setupFactoryEnv(t: TestContext) {
	const f = serviceFixture(t, ["builder"]);
	const fakeHc = setupFakeHcOnPath(f.root);
	t.after(() => fakeHc.cleanup());

	const stateDir = join(f.root, "state");
	const coordDir = join(f.root, "coord");
	const agentDir = join(f.home, ".pi", "agent");
	const bootstrapStateDir = join(agentDir, "bootstrap-sessions");
	const daemonCwd = join(f.root, "daemon-cwd");
	for (const dir of [stateDir, coordDir, agentDir, bootstrapStateDir, daemonCwd]) {
		mkdirSync(dir, { recursive: true });
	}

	const statePath = join(stateDir, "factories.sqlite");
	const coordinationPath = join(coordDir, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });

	const env = makeDaemonEnv(f.root, {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: f.home,
		XDG_DATA_HOME: join(f.root, "xdg"),
		PI_CODING_AGENT_DIR: agentDir,
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: bootstrapStateDir,
		PI_FACTORY_COORDINATION_DIR: coordDir,
		PI_BOOTSTRAP_HOST: "hc",
	});

	return { f, fakeHc, ops, stateDir, statePath, coordDir, coordinationPath, daemonCwd, env };
}

test("pi-factory apply creates, updates and no-ops without rebinding accepted inputs", { timeout: 90_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;
	const { f, env, ops, statePath, daemonCwd } = setup;
	const daemon = await startDaemon(t, env, daemonCwd);
	const directory = join(f.cwd, "automation");
	mkdirSync(directory);
	const file = join(directory, "factory.json");
	const draft = commandDraft("..", "setTimeout(() => {}, 60_000)");
	const write = (name: string, value: unknown) => writeFileSync(file, JSON.stringify({ name, draft: value }));
	const apply = (yes = false) => runCli(["apply", "automation/factory.json", ...(yes ? ["--yes"] : [])], env, { cwd: f.cwd });
	const expectApply = (action: string, version: string) => {
		const res = apply(action !== "no-op");
		assert.equal(res.status, 0, `${res.stderr}\n${daemon.stderr()}`);
		assert.match(res.stdout, new RegExp(action, "i"));
		assert.match(res.stdout, new RegExp(version));
	};

	writeFileSync(file, "{");
	const malformed = apply();
	assert.notEqual(malformed.status, 0);
	assert.match(malformed.stderr, /JSON/i);
	assert.equal(existsSync(statePath), false);
	write("declared", draft);
	const createPrompt = apply();
	assert.equal(createPrompt.status, 2);
	assert.match(createPrompt.stderr, /Factory: declared\nCheckout: .*\nCurrent version: none\nNext version: v1/);
	assert.ok(createPrompt.stderr.includes(JSON.stringify(f.cwd)));
	assert.match(createPrompt.stderr, /non-interactive.*--yes/);
	assert.equal(existsSync(statePath), false);
	expectApply("create", "v1");
	const factory = ops({ action: "list" }).find(row => row.name === "declared")!;
	assert.equal(factory.management, "managed");
	const created = ops({ action: "inspect", factory_id: factory.factory_id });
	assert.equal(created.definition?.project_cwd, f.cwd);
	assert.deepEqual(created.queue, []);
	const first = runCli(["submit", "declared", "first"], env, { input: "Keep the slot occupied\n" });
	assert.equal(first.status, 0, first.stderr);
	const submission = runCli(["submit", "declared", "held"], env, { input: "Keep v1\n" });
	assert.equal(submission.status, 0, submission.stderr);
	assert.match(submission.stdout, /Bound version: v1/);
	const stop = runCli(["stop", "declared", "--yes"], env);
	assert.equal(stop.status, 0, stop.stderr);

	write("declared", { ...draft, restart: { max_restarts: 1 } });
	const updatePrompt = apply();
	assert.equal(updatePrompt.status, 2);
	assert.match(updatePrompt.stderr, /Factory: declared .*\nCheckout: .*\nCurrent version: v1\nNext version: v2/);
	assert.equal(ops({ action: "inspect", factory_id: factory.factory_id }).factory.current_version, "v1");
	const request = { action: "apply", args: [file] };
	const preview = await sendDaemonRequest(daemon.socketPath, request);
	assert.ok(!preview.ok && preview.confirmation_required);
	write("declared", { ...draft, restart: { max_restarts: 2 } });
	const stale = await sendDaemonRequest(daemon.socketPath, {
		...request, confirmed: true, confirmation_digest: preview.confirmation_required.digest,
	});
	assert.ok(!stale.ok && stale.confirmation_required);
	assert.notEqual(stale.confirmation_required.digest, preview.confirmation_required.digest);
	assert.equal(stale.confirmation_required.message, preview.confirmation_required.message);
	assert.equal(ops({ action: "inspect", factory_id: factory.factory_id }).factory.current_version, "v1");
	write("declared", { ...draft, restart: { max_restarts: 1 } });
	expectApply("update", "v2");
	write("declared", { ...draft, restart: { max_restarts: 2 } });
	const changedCurrent = await sendDaemonRequest(daemon.socketPath, {
		...request, confirmed: true, confirmation_digest: stale.confirmation_required.digest,
	});
	assert.ok(!changedCurrent.ok && changedCurrent.confirmation_required);
	assert.match(changedCurrent.confirmation_required.message, /Current version: v2\nNext version: v3/);
	write("declared", { ...draft, restart: { max_restarts: 1 } });
	expectApply("no-op", "v2");
	write("declared", { ...draft, queued_inputs: [] });
	const invalid = apply();
	assert.notEqual(invalid.status, 0);
	assert.match(invalid.stderr, /queued_inputs/);
	const detail = ops({ action: "inspect", factory_id: factory.factory_id });
	assert.equal(detail.factory.current_version, "v2");
	const db = new DatabaseSync(statePath, { readOnly: true });
	try {
		assert.deepEqual(db.prepare("SELECT version FROM factory_apply_publications WHERE factory_id = ? ORDER BY version").all(factory.factory_id).map(row => row.version), ["v1", "v2"]);
		const inputs = db.prepare("SELECT reference, bound_version, disposition FROM factory_inputs WHERE factory_id = ? ORDER BY queue_position").all(factory.factory_id);
		assert.deepEqual(inputs.map(row => [row.reference, row.bound_version]), [["first", "v1"], ["held", "v1"]]);
		assert.equal(inputs[1]?.disposition, "queued");
	} finally { db.close(); }
});

test("pi-factory apply resolves Persona files and model aliases and refuses a live manager", { timeout: 90_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;
	const { f, env, ops, statePath, daemonCwd } = setup;
	const file = join(f.cwd, "factory.json");
	const persona = join(f.cwd, ".pi", "agents", "builder.md");
	const config = join(f.cwd, ".pi", "bootstrap.json");
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Build", agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	};
	const liveDraft = commandDraft(f.cwd, "process.exit(0)");
	const live = ops({ action: "publish", name: "interactive", draft: liveDraft });
	const authority = createManagerAuthority({ pi_session_id: "test-interactive", pid: process.pid });
	t.after(() => revokeManagerAuthority(authority));
	ops({ action: "resume", factory_id: live.factory_id, authority });
	const manual = ops({ action: "publish", name: "manual", draft: liveDraft });
	const db = new DatabaseSync(statePath);
	try { db.exec("DROP TABLE factory_apply_publications; PRAGMA user_version = 19;"); }
	finally { db.close(); }
	const daemon = await startDaemon(t, env, daemonCwd);
	const apply = (name: string, definition: GenerateRequest, yes = false, force = false) => {
		writeFileSync(file, JSON.stringify({ name, draft: definition }));
		return runCli(["apply", file, ...(yes ? ["--yes"] : []), ...(force ? ["--force"] : [])], env);
	};
	const success = (name: string, definition: GenerateRequest, action: string, version: string) => {
		const res = apply(name, definition, action !== "no-op");
		assert.equal(res.status, 0, `${res.stderr}\n${daemon.stderr()}`);
		const result = JSON.parse(res.stdout);
		assert.equal(result.action, action);
		assert.equal(result.version, version);
	};

	for (const definition of [liveDraft, { ...liveDraft, task: "Changed" }]) {
		const refused = apply("interactive", definition, true, true);
		assert.notEqual(refused.status, 0);
		assert.match(refused.stderr, /managed by a live Pi session/);
	}
	assert.equal(ops({ action: "inspect", factory_id: live.factory_id }).factory.current_version, "v1");
	const missing = apply("models", draft);
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr, /Node build.*model.*missing/i);
	assert.equal(ops({ action: "list" }).some(row => row.name === "models"), false);
	const tuned = { ...liveDraft, task: "Manually updated task" };
	const assertTuningRefused = (definition: GenerateRequest, version: string, currentTask: string) => {
		const refused = apply("manual", definition, true);
		assert.notEqual(refused.status, 0);
		assert.match(refused.stderr, /was not published by apply.*--force/);
		assert.ok(refused.stderr.includes(`- task: ${JSON.stringify(currentTask)}`), refused.stderr);
		assert.ok(refused.stderr.includes(`+ task: ${JSON.stringify(definition.task)}`), refused.stderr);
		assert.equal(ops({ action: "inspect", factory_id: manual.factory_id }).factory.current_version, version);
	};
	success("manual", liveDraft, "no-op", "v1");
	assertTuningRefused(tuned, "v1", liveDraft.task);
	const old = new DatabaseSync(statePath, { readOnly: true });
	try { assert.equal(old.prepare("PRAGMA user_version").get()?.user_version, 19); }
	finally { old.close(); }

	const writeAlias = (model: string) => writeFileSync(config, JSON.stringify({ modelAliases: { chosen: { model, thinking: "low" } } }));
	const writePersona = (prompt: string) => writeFileSync(persona, `---\nname: builder\nmodel: chosen\n---\n${prompt}\n`);
	const commonPrompt = "Shared prompt ".repeat(400);
	writeAlias("test/model-one");
	writePersona(`${commonPrompt}Previous\u009b\u202e instructions`);
	const multiNode = { ...draft, agents: [...draft.agents, ...liveDraft.agents] };
	success("nested", multiNode, "create", "v1");
	success("nested", { ...multiNode, task: "Second file version" }, "update", "v2");
	const nested = ops({ action: "list" }).find(row => row.name === "nested")!;
	// Restore an apply-origin definition as a manual version after handing it back.
	const remove = runCli(["remove", "nested", "--yes"], env);
	assert.equal(remove.status, 0, remove.stderr);
	ops({ action: "restore", factory_id: nested.factory_id, from_version: "v1" });
	writeAlias("test/model-two");
	writePersona(`${commonPrompt}Revised\u009d\u2066 instructions`);
	const diff = apply("nested", multiNode, true);
	assert.notEqual(diff.status, 0);
	assert.match(diff.stderr, /agents\["build"\]\.model: "test\/model-two"/);
	assert.match(diff.stderr, /agents\["build"\]\.system_prompt: .*Revised instructions/);
	assert.doesNotMatch(diff.stderr, /agents\["check"\]|[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/);
	assert.ok(diff.stderr.length < 2000, "long prompt diff should be shortened");
	const swapped = { ...multiNode, agents: [draft.agents[0], { ...liveDraft.agents[0], node_id: "verify" }] };
	const nodeDiff = apply("nested", swapped, true);
	assert.notEqual(nodeDiff.status, 0);
	assert.match(nodeDiff.stderr, /\+ agents\["check"\]: \(absent\)/);
	assert.match(nodeDiff.stderr, /- agents\["verify"\]: \(absent\)/);
	assert.equal(ops({ action: "inspect", factory_id: nested.factory_id }).factory.current_version, "v3");
	writeAlias("test/model-one");
	writePersona("Original instructions");
	success("models", draft, "create", "v1");
	writePersona("Changed instructions");
	success("models", draft, "update", "v2");
	writeAlias("test/model-two");
	success("models", draft, "update", "v3");
	success("models", draft, "no-op", "v3");
	ops({ action: "update", factory_id: manual.factory_id, draft: tuned });
	assertTuningRefused(liveDraft, "v2", tuned.task);
	success("manual", tuned, "no-op", "v2");
	ops({ action: "restore", factory_id: manual.factory_id, from_version: "v1" });
	assertTuningRefused(tuned, "v3", liveDraft.task);
	success("manual", liveDraft, "no-op", "v3");
	const unconfirmed = apply("manual", tuned, false, true);
	assert.notEqual(unconfirmed.status, 0);
	assert.match(unconfirmed.stderr, /--yes/);
	assert.match(unconfirmed.stderr, /Warning: --force will replace any manual tuning/);
	assert.equal(ops({ action: "inspect", factory_id: manual.factory_id }).factory.current_version, "v3");
	const forced = apply("manual", tuned, true, true);
	assert.equal(forced.status, 0, forced.stderr);
	assert.equal(JSON.parse(forced.stdout).action, "update");
	assert.equal(JSON.parse(forced.stdout).version, "v4");
	success("manual", tuned, "no-op", "v4");
	assert.equal(ops({ action: "inspect", factory_id: manual.factory_id }).factory.management, "unmanaged");
	ops({ action: "resume", factory_id: manual.factory_id, authority });
	await ops({ action: "delete", factory_id: manual.factory_id, authority, confirm: async () => true });
	const reserved = apply("manual", liveDraft);
	assert.notEqual(reserved.status, 0);
	assert.match(reserved.stderr, /deleted factory names cannot be reused/);
	await daemon.stop();
	const restarted = await startDaemon(t, env, daemonCwd);
	success("models", draft, "no-op", "v3");
	const models = ops({ action: "list" }).find(row => row.name === "models")!;
	const view = ops({ action: "inspect", factory_id: models.factory_id });
	assert.equal(view.factory.management, "managed", restarted.stderr());
	const current = view.definition?.agents[0];
	assert.equal(current && "model" in current && current.model, "test/model-two");
	const reopened = new DatabaseSync(statePath, { readOnly: true });
	try {
		const recorded = reopened.prepare("SELECT version FROM factory_apply_publications WHERE factory_id = ? ORDER BY version");
		assert.deepEqual(recorded.all(models.factory_id).map(row => row.version), ["v1", "v2", "v3"]);
		assert.deepEqual(recorded.all(manual.factory_id).map(row => row.version), ["v4"]);
		assert.deepEqual(recorded.all(live.factory_id), []);
	} finally { reopened.close(); }
	await restarted.stop();
	const damaged = new DatabaseSync(statePath);
	try {
		assert.equal(requestVersion(damaged), 20);
		damaged.exec("DROP TABLE factory_apply_publications;");
		assert.throws(() => requestVersion(damaged), /apply publication table is missing/);
	} finally { damaged.close(); }
});

test("fake hc executable on PATH answers HcHost contract and runs background processes", { timeout: 30_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fake-hc-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fakeHc = setupFakeHcOnPath(root);
	t.after(() => fakeHc.cleanup());
	const env: NodeJS.ProcessEnv = {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: root,
	};

	const statusRes = spawnSync("hc", ["server", "status", "--json"], { encoding: "utf8", env });
	assert.equal(statusRes.status, 0, statusRes.stderr);
	const status = JSON.parse(statusRes.stdout) as { core: { id: string }; version: string; live: number };
	assert.equal(status.core.id, "fake-hc-core");
	assert.ok(status.version);
	assert.equal(status.live, 0);

	// Launch a background process that waits on a marker file, then writes its cwd and exits.
	const marker = join(root, "go");
	const out = join(root, "out.json");
	const runScript = join(root, "job.sh");
	writeFileSync(
		runScript,
		`#!/bin/sh\nwhile [ ! -f '${marker}' ]; do sleep 0.05; done\nprintf '{"cwd":"%s","hc":"%s"}\\n' "$PWD" "$HC_TERMINAL_ID" > '${out}'\n`,
		"utf8",
	);
	const workDir = join(root, "work");
	mkdirSync(workDir, { recursive: true });

	const runRes = spawnSync("hc", [
		"run", "--json", "--bg",
		"--name", "job-1",
		"--cwd", workDir,
		"--label", "bootstrap_run=r1",
		"--label", "bootstrap_node=a1-check",
		"--no-parent", "--no-notify",
		"/bin/sh", runScript,
	], { encoding: "utf8", env });
	assert.equal(runRes.status, 0, runRes.stderr);
	const created = JSON.parse(runRes.stdout) as { address: string; name: string; state: string };
	assert.equal(created.name, "job-1");
	assert.equal(created.state, "live");

	// Duplicate live name refused.
	const dupRes = spawnSync("hc", ["run", "--json", "--bg", "--name", "job-1", "/bin/sh", "-c", "true"], { encoding: "utf8", env });
	assert.notEqual(dupRes.status, 0);
	assert.match(dupRes.stderr, /name_taken/);

	// ls with label returns live terminal; rm on live terminal refuses.
	const lsRes = spawnSync("hc", ["ls", "--all", "--json", "--label", "bootstrap_run=r1"], { encoding: "utf8", env });
	assert.equal(lsRes.status, 0, lsRes.stderr);
	const listed = JSON.parse(lsRes.stdout) as { terminals: Array<{ address: string; labels: Record<string, string> }> };
	assert.equal(listed.terminals.length, 1);
	assert.equal(listed.terminals[0]!.address, created.address);
	assert.equal(listed.terminals[0]!.labels.bootstrap_node, "a1-check");

	const rmLive = spawnSync("hc", ["rm", "--json", created.address], { encoding: "utf8", env });
	assert.notEqual(rmLive.status, 0);
	assert.match(rmLive.stderr, /live/);

	// send records message while live.
	const sendRes = spawnSync("hc", ["send", "--json", created.address, "hello wake"], { encoding: "utf8", env });
	assert.equal(sendRes.status, 0, sendRes.stderr);
	assert.equal(fakeHc.readSent().length, 1);
	assert.equal(fakeHc.readSent()[0]!.text, "hello wake");

	// Release background script and confirm transition to finished + rm works.
	writeFileSync(marker, "go");
	await waitFor(() => existsSync(out), "background script did not write output");
	const wrote = JSON.parse(readFileSync(out, "utf8")) as { cwd: string; hc: string };
	assert.equal(wrote.cwd, workDir);
	assert.equal(wrote.hc, created.address);

	await waitFor(() => {
		const get = spawnSync("hc", ["get", "--json", created.address], { encoding: "utf8", env });
		return get.status === 0 && (JSON.parse(get.stdout) as { state: string }).state === "finished";
	}, "terminal did not transition to finished");

	// send on finished fails with exit 11.
	const sendFinished = spawnSync("hc", ["send", "--json", created.address, "late"], { encoding: "utf8", env });
	assert.equal(sendFinished.status, 11, sendFinished.stderr);

	const rmDone = spawnSync("hc", ["rm", "--json", created.address], { encoding: "utf8", env });
	assert.equal(rmDone.status, 0, rmDone.stderr);
	assert.equal(fakeHc.readTerminals().length, 0);

	// get on missing fails with exit 3.
	const getMissing = spawnSync("hc", ["get", "--json", created.address], { encoding: "utf8", env });
	assert.equal(getMissing.status, 3, getMissing.stderr);

	// kill terminates a live process and marks it finished.
	const sleeper = spawnSync("hc", [
		"run", "--json", "--bg", "--name", "sleep-1", "/bin/sh", "-c", "sleep 60",
	], { encoding: "utf8", env });
	assert.equal(sleeper.status, 0, sleeper.stderr);
	const sleepAddr = (JSON.parse(sleeper.stdout) as { address: string }).address;
	const killRes = spawnSync("hc", ["kill", "--json", sleepAddr], { encoding: "utf8", env });
	assert.equal(killRes.status, 0, killRes.stderr);
	assert.equal((JSON.parse(killRes.stdout) as { state: string }).state, "finished");
	const rmSleep = spawnSync("hc", ["rm", "--json", sleepAddr], { encoding: "utf8", env });
	assert.equal(rmSleep.status, 0, rmSleep.stderr);

	// Crashed wrapper (dead wrapper_pid, exit_code: null) reports nonzero exit_code (1), not 0.
	const crashedAddr = "t999";
	writeFileSync(
		join(fakeHc.stateDir, "terminals", `${crashedAddr}.json`),
		JSON.stringify({
			address: crashedAddr,
			name: "crashed-1",
			cwd: root,
			argv: ["/bin/sh"],
			labels: {},
			state: "live",
			parent: null,
			notify: false,
			pid: null,
			wrapper_pid: 2_000_000_001,
			exit_code: null,
			created_ms: Date.now() - 1000,
			finished_ms: null,
			screen: "exact",
			cols: 200,
			rows: 120,
		}),
		"utf8",
	);
	const crashedGet = spawnSync("hc", ["get", "--json", crashedAddr], { encoding: "utf8", env });
	assert.equal(crashedGet.status, 0, crashedGet.stderr);
	const crashed = JSON.parse(crashedGet.stdout) as { state: string; exit_code: number | null };
	assert.equal(crashed.state, "finished");
	assert.equal(crashed.exit_code, 1, "crashed wrapper without recorded exit code must report nonzero exit");
});

test("pi-factory submit accepts file or stdin unchanged, handles references idempotently, and rejects bad inputs", { timeout: 90_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;

	// Publish and add an active factory to exercise file/stdin preservation, idempotency, conflict/validation rejection, and eventual settlement.
	const published = setup.ops({
		action: "publish",
		name: "submit-fac",
		draft: commandDraft(setup.f.cwd, "console.log('done')"),
		sessionModel,
	});
	const daemon = await startDaemon(t, setup.env, setup.daemonCwd);

	const addRes = runCli(["add", "submit-fac", "--yes"], setup.env);
	assert.equal(addRes.status, 0, addRes.stderr);

	// Refuse inside Bootstrap worker session.
	const workerRes = runCli(["submit", "submit-fac", "--reference", "w1"], {
		...setup.env,
		PI_BOOTSTRAP_WORKER: "1",
	}, { input: "hello\n" });
	assert.notEqual(workerRes.status, 0);
	assert.match(workerRes.stderr, /Bootstrap worker session/i);

	// Submit multiline brief with CRLF, tabs, leading/trailing spaces, and trailing newlines via --file.
	const fileBrief = "  Line 1\twith tab\r\nLine 2\r\n\n  trailing spaces  \r\n";
	const briefFile = join(setup.f.root, "brief.txt");
	writeFileSync(briefFile, fileBrief, "utf8");

	const fileSubmit = runCli(["submit", "submit-fac", "--file", briefFile, "--reference", "ref-file-1"], setup.env);
	assert.equal(fileSubmit.status, 0, fileSubmit.stderr);
	assert.match(fileSubmit.stdout, /Reference:\s*ref-file-1/);
	assert.match(fileSubmit.stdout, /Input ID:\s*[0-9a-f-]{36}/);
	assert.match(fileSubmit.stdout, /Bound version:\s*v1/);
	assert.match(fileSubmit.stdout, /Queue number:\s*1/);

	// Verify exact receipt stored in DB via receipt control request.
	const receipt1 = await sendDaemonRequest(daemon.socketPath, { action: "receipt", args: ["submit-fac", "ref-file-1"] });
	assert.equal(receipt1.ok, true, receipt1.ok ? "" : receipt1.error);
	const r1 = receipt1.data as { input_id: string; reference: string; brief: string; bound_version: string; queue_position: number };
	assert.equal(r1.reference, "ref-file-1");
	assert.equal(r1.brief, fileBrief, "brief from --file must survive byte-for-byte unchanged");
	assert.equal(r1.bound_version, "v1");
	assert.equal(r1.queue_position, 1);

	// Idempotent retry with same reference and identical brief returns the original receipt (same input_id and queue position).
	const retryRes = runCli(["submit", "submit-fac", "ref-file-1", "--file", briefFile, "--json"], setup.env);
	assert.equal(retryRes.status, 0, retryRes.stderr);
	const r1Retry = JSON.parse(retryRes.stdout) as { input_id: string; reference: string; bound_version: string; queue_position: number; brief: string };
	assert.equal(r1Retry.input_id, r1.input_id);
	assert.equal(r1Retry.reference, "ref-file-1");
	assert.equal(r1Retry.bound_version, "v1");
	assert.equal(r1Retry.queue_position, 1);
	assert.equal(r1Retry.brief, fileBrief);

	// Same reference with DIFFERENT brief fails non-zero.
	const conflictRes = runCli(["submit", "submit-fac", "ref-file-1"], setup.env, { input: "different brief\n" });
	assert.notEqual(conflictRes.status, 0);
	assert.match(conflictRes.stderr, /different brief/i);

	// Submit multiline brief from stdin unchanged with positional reference.
	const stdinBrief = "stdin line 1\n\tindented\r\nlast line\n";
	const stdinRes = runCli(["submit", "submit-fac", "ref-stdin-2"], setup.env, { input: stdinBrief });
	assert.equal(stdinRes.status, 0, stdinRes.stderr);
	assert.match(stdinRes.stdout, /Reference:\s*ref-stdin-2/);
	assert.match(stdinRes.stdout, /Bound version:\s*v1/);
	assert.match(stdinRes.stdout, /Queue number:\s*2/);
	const receipt2 = await sendDaemonRequest(daemon.socketPath, { action: "receipt", args: ["submit-fac", "ref-stdin-2"] });
	assert.equal(receipt2.ok, true);
	assert.equal((receipt2.data as { brief: string }).brief, stdinBrief, "brief from stdin must survive unchanged");

	// Submit without explicit reference generates one and prints it.
	const autoRefRes = runCli(["submit", "submit-fac", "--json"], setup.env, { input: "auto ref brief\n" });
	assert.equal(autoRefRes.status, 0, autoRefRes.stderr);
	const autoReceipt = JSON.parse(autoRefRes.stdout) as { reference: string; input_id: string; bound_version: string; queue_position: number };
	assert.match(autoReceipt.reference, /^sub-[0-9a-f-]{36}$/);
	assert.ok(autoReceipt.input_id);
	assert.equal(autoReceipt.bound_version, "v1");
	assert.equal(autoReceipt.queue_position, 3);

	// Conflicting positional + --reference rejected.
	const bothRef = runCli(["submit", "submit-fac", "pos-ref", "--reference", "flag-ref"], setup.env, { input: "x" });
	assert.equal(bothRef.status, 2);

	// Blank brief rejected.
	const blankRes = runCli(["submit", "submit-fac", "ref-blank"], setup.env, { input: "   \n\t " });
	assert.notEqual(blankRes.status, 0);
	assert.match(blankRes.stderr, /nonblank/i);

	// Invalid UTF-8 bytes in file rejected before sending.
	const badUtf8File = join(setup.f.root, "bad-utf8.bin");
	writeFileSync(badUtf8File, Buffer.from([0xff, 0xfe, 0x80]));
	const badUtf8Res = runCli(["submit", "submit-fac", "--file", badUtf8File], setup.env);
	assert.notEqual(badUtf8Res.status, 0);
	assert.match(badUtf8Res.stderr, /utf-8/i);

	// Submitting to an unmanaged factory fails non-zero and hints `pi-factory add <factory>`.
	setup.ops({
		action: "publish",
		name: "unmanaged-sub",
		draft: commandDraft(setup.f.cwd, "console.log('never')"),
		sessionModel,
	});
	const unmanagedRes = runCli(["submit", "unmanaged-sub", "u-1"], setup.env, { input: "nope\n" });
	assert.notEqual(unmanagedRes.status, 0);
	assert.match(unmanagedRes.stderr, /is unmanaged/i);
	assert.match(unmanagedRes.stderr, /pi-factory add unmanaged-sub/);

	// Verify lost connection after sending with an omitted reference prints the client-generated sub-<uuid> for safe retry.
	const lostSocket = join(setup.stateDir, "lost.sock");
	let capturedRef: string | undefined;
	const lostServer = createServer(socket => {
		socket.setEncoding("utf8");
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl !== -1) {
				const parsed = JSON.parse(buf.slice(0, nl)) as { action?: string; args?: string[] };
				if (parsed.action === "submit") capturedRef = parsed.args?.[1];
				socket.destroy();
			}
		});
	});
	await new Promise<void>(r => lostServer.listen(lostSocket, () => r()));
	t.after(() => new Promise<void>(r => lostServer.close(() => r())));

	const lostRes = await runCliAsync(["submit", "submit-fac"], {
		...setup.env,
		PI_FACTORY_DAEMON_SOCKET: lostSocket,
	}, { input: "unclear outcome brief\n" });
	assert.equal(lostRes.status, 4, `expected exit 4, got ${lostRes.status}: ${lostRes.stderr}`);
	assert.ok(capturedRef && /^sub-[0-9a-f-]{36}$/.test(capturedRef), `expected client-generated sub-<uuid>, got ${capturedRef}`);
	assert.match(lostRes.stderr, new RegExp(capturedRef!));
	assert.match(lostRes.stderr, new RegExp(`--reference ${capturedRef!}`));

	// Wait for the factory's commands to finish and settle cleanly.
	await waitFor(() => {
		const st = JSON.parse(runCli(["status", published.name, "--json"], setup.env).stdout) as {
			queue?: { inputs: Array<{ disposition: string }> };
		};
		return Boolean(st.queue?.inputs.length === 3 && st.queue.inputs.every(i => i.disposition === "settled"));
	}, "submitted inputs did not settle", 30_000);

	await daemon.stop();
});

test("service-mode daemon launches and settles through fake hc despite inherited Herdr context, with isolated watcher context and daemon logs",  { timeout: 90_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;

	const gateFile = join(setup.f.root, "release-command");
	const startedFile = join(setup.f.root, "command-started");
	const doneFile = join(setup.f.root, "command-done");
	const commandScript = `
		const fs = require("node:fs");
		fs.writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));
		const timer = setInterval(() => {
			if (fs.existsSync(${JSON.stringify(gateFile)})) {
				clearInterval(timer);
				fs.writeFileSync(${JSON.stringify(doneFile)}, "ok");
				console.log("command complete");
				process.exit(0);
			}
		}, 50);
	`;
	const published = setup.ops({
		action: "publish",
		name: "unattended-cmd",
		draft: commandDraft(setup.f.cwd, commandScript),
		sessionModel,
	});
	const daemon = await startDaemon(t, {
		...setup.env, PI_BOOTSTRAP_HOST: "herdr", HERDR_ENV: "1", HERDR_PANE_ID: "inherited-pane",
	}, setup.daemonCwd, ["--service"]);

	assert.equal(runCli(["add", "unattended-cmd", "--yes"], setup.env).status, 0);

	// Issue a short-lived control request (`resume`) after `add`; it must NOT replace the daemon watcher context.
	const resumeRes = await sendDaemonRequest(daemon.socketPath, { action: "resume", args: ["unattended-cmd"] });
	assert.equal(resumeRes.ok, true, resumeRes.ok ? "" : resumeRes.error);

	const submitRes = runCli(["submit", "unattended-cmd", "run-1"], setup.env, { input: "Unattended work\n" });
	assert.equal(submitRes.status, 0, submitRes.stderr);

	// Step 1: watcher automatically launches run-1 via fake `hc` and status shows running.
	await waitFor(() => existsSync(startedFile), `command node did not start\ndaemon stderr:\n${daemon.stderr()}`, 25_000);
	await waitFor(() => {
		const res = runCli(["status", "unattended-cmd", "--json"], setup.env);
		const detail = JSON.parse(res.stdout) as { state: string; nodes: Array<{ id: string; status: string }> };
		return detail.state === "running" && detail.nodes.some(n => n.id === "check" && n.status === "running");
	}, `status did not report running\ndaemon stderr:\n${daemon.stderr()}`, 15_000);

	// Step 2: while run-1 holds the factory slot, submit run-2 and verify exact `queued` disposition in status JSON (no watcher race).
	const submit2Res = runCli(["submit", "unattended-cmd", "run-2"], setup.env, { input: "Queued behind run-1\n" });
	assert.equal(submit2Res.status, 0, submit2Res.stderr);
	assert.match(submit2Res.stdout, /Queue number:\s*2/);
	const heldStatus = JSON.parse(runCli(["status", "unattended-cmd", "--json"], setup.env).stdout) as {
		state: string;
		queue: { inputs: Array<{ reference: string; disposition: string }> } | null;
	};
	assert.equal(heldStatus.state, "running");
	assert.equal(heldStatus.queue?.inputs.find(i => i.reference === "run-2")?.disposition, "queued");

	const runningText = runCli(["status", "unattended-cmd"], setup.env);
	assert.equal(runningText.status, 0, runningText.stderr);
	assert.match(runningText.stdout, /running/i);
	assert.match(runningText.stdout, /check/);

	// Step 3: release the gate and confirm daemon settles both run-1 and run-2 unattended, closing their fake hc terminals.
	writeFileSync(gateFile, "go");
	await waitFor(() => existsSync(doneFile), "command node did not finish");
	await waitFor(() => {
		const detail = JSON.parse(runCli(["status", "unattended-cmd", "--json"], setup.env).stdout) as {
			state: string;
			summary: { state: string; outcome: string | null; settlement: string | null } | null;
			queue: { inputs: Array<{ reference: string; disposition: string }> } | null;
		};
		return detail.state === "ended"
			&& detail.summary?.outcome === "succeeded"
			&& detail.summary?.settlement === "settled"
			&& detail.queue?.inputs.some(i => i.reference === "run-1" && i.disposition === "settled") === true
			&& detail.queue?.inputs.some(i => i.reference === "run-2" && i.disposition === "settled") === true;
	}, `daemon did not settle both runs\ndaemon stderr:\n${daemon.stderr()}`, 30_000);

	const settledText = runCli(["status", "unattended-cmd", "--verbose"], setup.env);
	assert.equal(settledText.status, 0, settledText.stderr);
	assert.match(settledText.stdout, /unattended-cmd v1 +ENDED/);
	assert.match(settledText.stdout, /Queue \(0 active · 0\/32 queued · 2 closed omitted; see pi-factory receipt\) — empty/);
	assert.match(settledText.stdout, /run-2/);
	assert.match(settledText.stdout, /Slots: open/);

	// Launch notice arrived in daemon stderr log (proving short-lived `resume` control context did NOT replace watcher).
	assert.match(
		daemon.stderr(),
		new RegExp(`\\[factory-daemon\\] \\[info\\] Factory ${published.factory_id} launched FIFO input`),
		`expected launch notice in daemon log; stderr:\n${daemon.stderr()}`,
	);
	assert.doesNotMatch(
		JSON.stringify(resumeRes.messages),
		/launched FIFO input/,
		"watcher launch notice must not leak into an earlier control request's messages",
	);

	// Post-settlement terminal cleanup closed and removed both fake `hc` terminals while retaining run evidence.
	const calls = setup.fakeHc.readCalls();
	assert.ok(calls.some(c => c.args[0] === "server" && c.args[1] === "status"), "fake hc answered server status");
	const runCalls = calls.filter(c => c.args[0] === "run");
	const rmCalls = calls.filter(c => c.args[0] === "rm");
	assert.equal(runCalls.length, 2, `expected 2 hc run calls, got ${runCalls.length}`);
	assert.equal(rmCalls.length, 2, `expected 2 hc rm calls after settlement, got ${rmCalls.length}`);
	assert.equal(setup.fakeHc.readTerminals().length, 0, "settled runs must leave zero fake hc terminals open");
	const inspected = await sendDaemonRequest(daemon.socketPath, { action: "inspect", args: ["unattended-cmd"] });
	assert.equal(inspected.ok, true);
	const attempt = (inspected.data as { attempts: Array<{ settlement?: { capacity_release: string; resource_closure: { state: string; not_recorded_closed: string[] } } }> }).attempts[0];
	assert.equal(attempt?.settlement?.capacity_release, "released");
	assert.equal(attempt?.settlement?.resource_closure.state, "closed", "inspect must report live resource closure after post-settlement cleanup");
	assert.deepEqual(attempt?.settlement?.resource_closure.not_recorded_closed, []);

	// Also verify watcher alert goes to daemon log when a command node fails (without leaking into control requests).
	const failFac = setup.ops({
		action: "publish",
		name: "fail-alert-fac",
		draft: commandDraft(setup.f.cwd, "process.stderr.write('boom'); process.exit(2)"),
		sessionModel,
	});
	assert.equal(runCli(["add", "fail-alert-fac", "--yes"], setup.env).status, 0);
	const pingBeforeFail = await sendDaemonRequest(daemon.socketPath, { action: "inspect", args: ["fail-alert-fac"] });
	assert.equal(pingBeforeFail.ok, true);
	assert.equal(runCli(["submit", "fail-alert-fac", "fail-1"], setup.env, { input: "Trigger failure alert\n" }).status, 0);
	await waitFor(
		() => new RegExp(`\\[factory-daemon\\] \\[warning\\] Factory fail-alert-fac \\(${failFac.factory_id}\\): .*ended:\\s*failed\\b`).test(daemon.stderr()),
		`expected watcher ended-failed line in daemon log\ndaemon stderr:\n${daemon.stderr()}`,
		25_000,
	);
	assert.doesNotMatch(JSON.stringify(pingBeforeFail.messages), /Failed run/);

	await daemon.stop();
});

test("one daemon runs factories in two different checkouts", { timeout: 90_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;

	const checkoutA = join(setup.f.root, "checkout-alpha");
	const checkoutB = join(setup.f.root, "checkout-beta");
	mkdirSync(checkoutA, { recursive: true });
	mkdirSync(checkoutB, { recursive: true });

	const markerA = join(checkoutA, "alpha.txt");
	const markerB = join(checkoutB, "beta.txt");
	const facA = setup.ops({
		action: "publish",
		name: "fac-alpha",
		draft: commandDraft(
			checkoutA,
			`const fs = require("node:fs"); fs.writeFileSync("alpha.txt", process.cwd());`,
		),
		sessionModel,
	});
	const facB = setup.ops({
		action: "publish",
		name: "fac-beta",
		draft: commandDraft(
			checkoutB,
			`const fs = require("node:fs"); fs.writeFileSync("beta.txt", process.cwd());`,
		),
		sessionModel,
	});

	// Daemon runs in a third directory distinct from both checkouts.
	const daemon = await startDaemon(t, setup.env, setup.daemonCwd);

	assert.equal(runCli(["add", "fac-alpha", "--yes"], setup.env).status, 0);
	assert.equal(runCli(["add", "fac-beta", "--yes"], setup.env).status, 0);
	assert.equal(runCli(["submit", "fac-alpha", "a-1"], setup.env, { input: "Work in alpha\n" }).status, 0);
	assert.equal(runCli(["submit", "fac-beta", "b-1"], setup.env, { input: "Work in beta\n" }).status, 0);

	await waitFor(() => existsSync(markerA) && existsSync(markerB), `both checkouts did not complete\ndaemon stderr:\n${daemon.stderr()}`, 30_000);
	assert.equal(readFileSync(markerA, "utf8"), checkoutA);
	assert.equal(readFileSync(markerB, "utf8"), checkoutB);

	await waitFor(() => {
		const stA = JSON.parse(runCli(["status", "fac-alpha", "--json"], setup.env).stdout) as {
			queue?: { inputs: Array<{ disposition: string }> };
		};
		const stB = JSON.parse(runCli(["status", "fac-beta", "--json"], setup.env).stdout) as {
			queue?: { inputs: Array<{ disposition: string }> };
		};
		return stA.queue?.inputs[0]?.disposition === "settled"
			&& stB.queue?.inputs[0]?.disposition === "settled";
	}, `both factories did not settle\ndaemon stderr:\n${daemon.stderr()}`, 30_000);

	const log = daemon.stderr();
	assert.match(log, new RegExp(`Factory ${facA.factory_id} launched FIFO input`));
	assert.match(log, new RegExp(`Factory ${facB.factory_id} launched FIFO input`));

	await daemon.stop();
});

test("post-settlement terminal cleanup closes hc terminals, keeps manifest applied, and surfaces close errors without rolling back settlement", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const fakeHc = setupFakeHcOnPath(f.root);
	t.after(() => fakeHc.cleanup());
	let failRm = false;
	const hcEnv: NodeJS.ProcessEnv = {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: f.home,
		PI_BOOTSTRAP_HOST: "hc",
	};
	const hcService = new BootstrapService({
		extensionDir: REPO_ROOT,
		stateDir: f.stateDir,
		home: f.home,
		env: hcEnv,
		exec: async (cmd, args, opts) => {
			if (failRm && cmd === "hc" && args[0] === "rm") {
				return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "unavailable", message: "simulated hc rm failure" } }) };
			}
			return new Promise(resolveExec => {
				const child = spawn(cmd, args, { env: opts?.env ?? hcEnv, stdio: ["ignore", "pipe", "pipe"] });
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", c => { stdout += c.toString(); });
				child.stderr.on("data", c => { stderr += c.toString(); });
				child.once("close", code => resolveExec({ code, stdout, stderr }));
			});
		},
	});
	const ops = factoryOperations(join(f.root, "factories.sqlite"), hcService, { coordinationPath: join(f.root, "coord.sqlite") });
	const auth = createManagerAuthority({ pi_session_id: "cleanup-regression" });
	t.after(() => revokeManagerAuthority(auth));

	// Success case: settled run removes its fake hc terminal, marks pane closed, writes marker, and inspect reports closed.
	const okFac = ops({ action: "publish", name: "cleanup-ok", draft: commandDraft(f.cwd, "process.exit(0)"), sessionModel });
	ops({ action: "resume", factory_id: okFac.factory_id, authority: auth });
	ops({ action: "submit", factory_id: okFac.factory_id, reference: "ok-1", brief: "Clean up ok", authority: auth });
	const launchedOk = await ops({ action: "launch", factory_id: okFac.factory_id, authority: auth });
	await waitFor(() => hcService.status(launchedOk.task_id, f.cwd).outcome.terminal, "ok command did not finish");
	const settledOk = await ops({ action: "settle_run", factory_id: okFac.factory_id, authority: auth });
	assert.equal(settledOk.settled, true);
	assert.equal(settledOk.retirement_diagnostics, undefined);
	assert.equal(fakeHc.readTerminals().length, 0, "ok run terminal must be removed on settlement");
	const okManifest = hcService.status(launchedOk.task_id, f.cwd).manifest;
	assert.equal(okManifest.status, "applied", "manifest.status must remain applied");
	assert.equal(okManifest.pane_manifest[0]?.status, "closed", "pane entry must be marked closed");
	assert.equal(existsSync(join(okManifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE)), true);
	assert.equal(
		ops({ action: "inspect", factory_id: okFac.factory_id }).attempts[0]?.settlement?.resource_closure.state,
		"closed",
	);

	// Transient failure case: close failure surfaces in retirement_diagnostics without rolling back settlement,
	// inspect stays `unknown`, and retrying `settle_run` after hc recovers closes the terminal and flips inspect to `closed`.
	failRm = true;
	const failFac = ops({ action: "publish", name: "cleanup-err", draft: commandDraft(f.cwd, "process.exit(0)"), sessionModel });
	ops({ action: "resume", factory_id: failFac.factory_id, authority: auth });
	ops({ action: "submit", factory_id: failFac.factory_id, reference: "err-1", brief: "Clean up failure", authority: auth });
	const launchedErr = await ops({ action: "launch", factory_id: failFac.factory_id, authority: auth });
	await waitFor(() => hcService.status(launchedErr.task_id, f.cwd).outcome.terminal, "err command did not finish");
	const settledErr = await ops({ action: "settle_run", factory_id: failFac.factory_id, authority: auth });
	assert.equal(settledErr.settled, true, "settlement must remain committed when terminal close fails");
	assert.ok(
		settledErr.retirement_diagnostics?.some(d => d.task_id === launchedErr.task_id && /simulated hc rm failure/i.test(d.reason)),
		`expected close failure diagnostic, got ${JSON.stringify(settledErr.retirement_diagnostics)}`,
	);
	const errManifest = hcService.status(launchedErr.task_id, f.cwd).manifest;
	assert.equal(errManifest.status, "applied");
	assert.notEqual(errManifest.pane_manifest[0]?.status, "closed");
	assert.equal(existsSync(join(errManifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE)), false);
	const afterErr = ops({ action: "inspect", factory_id: failFac.factory_id });
	assert.equal(afterErr.capacity.factory_slot, "free");
	assert.equal(afterErr.capacity.checkout_slot, "free");
	assert.equal(afterErr.attempts[0]?.settlement?.resource_closure.state, "unknown");
	assert.deepEqual(afterErr.attempts[0]?.settlement?.resource_closure.not_recorded_closed, ["check"]);

	failRm = false;
	const retriedErr = await ops({ action: "settle_run", factory_id: failFac.factory_id, authority: auth });
	assert.equal(retriedErr.settled, false);
	assert.equal(retriedErr.retirement_diagnostics, undefined, `unexpected retry diagnostics: ${JSON.stringify(retriedErr.retirement_diagnostics)}`);
	assert.equal(fakeHc.readTerminals().length, 0, "retry settle_run must remove remaining terminal");
	assert.equal(hcService.status(launchedErr.task_id, f.cwd).manifest.pane_manifest[0]?.status, "closed");
	assert.equal(existsSync(join(errManifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE)), true);
	assert.equal(
		ops({ action: "inspect", factory_id: failFac.factory_id }).attempts[0]?.settlement?.resource_closure.state,
		"closed",
	);

	// Kill-between-commit-and-close case: simulate crash immediately after settlement commit before close runs;
	// scheduler retries automatically on next advance() and stops retrying once resource_closure is closed.
	const crashProxyService = new Proxy(hcService, {
		get(target, prop, receiver) {
			if (prop === "closeFactoryRunTerminals") return async () => ({ closed: 0, errors: [] });
			return Reflect.get(target, prop, receiver);
		},
	});
	const crashOps = factoryOperations(join(f.root, "factories.sqlite"), crashProxyService, { coordinationPath: join(f.root, "coord.sqlite") });
	const crashFac = ops({ action: "publish", name: "cleanup-crash", draft: commandDraft(f.cwd, "process.exit(0)"), sessionModel });
	ops({ action: "resume", factory_id: crashFac.factory_id, authority: auth });
	ops({ action: "submit", factory_id: crashFac.factory_id, reference: "crash-1", brief: "Crash between commit and close", authority: auth });
	const launchedCrash = await crashOps({ action: "launch", factory_id: crashFac.factory_id, authority: auth });
	await waitFor(() => hcService.status(launchedCrash.task_id, f.cwd).outcome.terminal, "crash command did not finish");
	const settledCrash = await crashOps({ action: "settle_run", factory_id: crashFac.factory_id, authority: auth });
	assert.equal(settledCrash.settled, true);
	assert.equal(fakeHc.readTerminals().length, 1, "terminal stays open to simulate crash between commit and close");
	assert.equal(ops({ action: "inspect", factory_id: crashFac.factory_id }).attempts[0]?.settlement?.resource_closure.state, "unknown");

	let settleCalls = 0;
	const countedOps = new Proxy(ops, {
		apply(fn, thisArg, args) {
			if ((args[0] as { action?: string })?.action === "settle_run") settleCalls++;
			return Reflect.apply(fn, thisArg, args);
		},
	});
	const scheduler = createFactoryQueueScheduler({ factory: countedOps, factoryId: crashFac.factory_id, authority: auth });
	await scheduler.advance();
	assert.equal(settleCalls, 1, "scheduler must retry settle_run for unclosed settled attempt");
	assert.equal(fakeHc.readTerminals().length, 0, "scheduler retry must close leaked terminal");
	assert.equal(ops({ action: "inspect", factory_id: crashFac.factory_id }).attempts[0]?.settlement?.resource_closure.state, "closed");
	await scheduler.advance();
	assert.equal(settleCalls, 1, "scheduler must stop retrying once resource_closure is closed");
});

test("closeFactoryRunTerminals closes fallback and succession terminals and retries only unclosed ones", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const fakeHc = setupFakeHcOnPath(f.root);
	t.after(() => fakeHc.cleanup());
	const hcEnv: NodeJS.ProcessEnv = {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: f.home,
		PI_BOOTSTRAP_HOST: "hc",
	};
	let failSuccRm = true;
	const closedAddresses: string[] = [];
	const hcService = new BootstrapService({
		extensionDir: REPO_ROOT,
		stateDir: f.stateDir,
		home: f.home,
		env: hcEnv,
		exec: async (cmd, args, opts) => {
			if (cmd === "hc" && args[0] === "rm") {
				const addr = args.find((a, i) => i > 0 && !a.startsWith("-"));
				if (addr) closedAddresses.push(addr);
				if (failSuccRm && addr === succAddr) {
					return { code: 1, stdout: "", stderr: JSON.stringify({ error: { kind: "unavailable", message: "succession rm failed" } }) };
				}
			}
			return new Promise(resolveExec => {
				const child = spawn(cmd, args, { env: opts?.env ?? hcEnv, stdio: ["ignore", "pipe", "pipe"] });
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", c => { stdout += c.toString(); });
				child.stderr.on("data", c => { stderr += c.toString(); });
				child.once("close", code => resolveExec({ code, stdout, stderr }));
			});
		},
	});
	const ops = factoryOperations(join(f.root, "factories.sqlite"), hcService, { coordinationPath: join(f.root, "coord.sqlite") });
	const auth = createManagerAuthority({ pi_session_id: "fb-succ-cleanup" });
	t.after(() => revokeManagerAuthority(auth));
	const fac = ops({ action: "publish", name: "fb-succ-fac", draft: commandDraft(f.cwd, "process.exit(0)"), sessionModel });
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });
	ops({ action: "submit", factory_id: fac.factory_id, reference: "fs-1", brief: "Fallback and succession", authority: auth });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
	await waitFor(() => hcService.status(launched.task_id, f.cwd).outcome.terminal, "command did not finish");

	// First settle the command run without running closeFactoryRunTerminals (simulates crash before close).
	const noCloseProxy = new Proxy(hcService, {
		get(target, prop, receiver) {
			if (prop === "closeFactoryRunTerminals") return async () => ({ closed: 0, errors: [] });
			return Reflect.get(target, prop, receiver);
		},
	});
	const noCloseOps = factoryOperations(join(f.root, "factories.sqlite"), noCloseProxy, { coordinationPath: join(f.root, "coord.sqlite") });
	const settled = await noCloseOps({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	assert.equal(settled.settled, true, `expected settled, got: ${settled.reason}`);

	const manifest = hcService.store.load(launched.task_id, f.cwd, true);
	const rootEntry = manifest.pane_manifest[0]!;
	const spawnFakeTerm = (instanceId: string, name: string): { address: string; name: string } => {
		const res = spawnSync("hc", [
			"run", "--json", "--bg", "--name", name, "--cwd", f.cwd,
			"--label", `bootstrap_run=${manifest.task_id}`,
			"--label", `bootstrap_node=${instanceId}`,
			"--no-parent", "--no-notify",
			"/bin/sh", "-c", "exit 0",
		], { encoding: "utf8", env: hcEnv });
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout) as { address: string; name: string };
		return { address: parsed.address, name: parsed.name };
	};
	const fbRef = spawnFakeTerm("a9-fallback", "fb-term-1");
	const succRef = spawnFakeTerm("a2-succ", "succ-term-1");
	const succAddr = succRef.address;
	await waitFor(() => fakeHc.readTerminals().filter(x => x.state === "live").length === 0, "fake fallback/succ terminals did not finish");

	// Attach a valid persisted review_plan, fallback escalation record, and succession record pointing to those fake hc terminals.
	const loop = {
		reviewer: "a2-review",
		on_reject: rootEntry.node_id,
		target: rootEntry.instance_id,
		members: [rootEntry.instance_id, "a2-review"],
		max_revisions: 1,
		field: "verdict",
		approve: "approve",
		reject: "changes_requested",
		on_exhausted: "needs_attention" as const,
		structured_review: true,
		fallback: { persona: "builder", instance_id: "a9-fallback" },
	};
	const plan = {
		max_total_attempts: 10,
		max_total_attempts_source: "built-in" as const,
		node_count: 2,
		loops: [loop],
	};
	manifest.review_plan = plan;
	hcService.store.save(manifest);
	const esc = commitEscalationLocked(manifest.session_dir, manifest.task_id, plan, loop, 2, "handoff-fb-1");
	assert.ok(esc.record, `expected escalation record, got ${JSON.stringify(esc)}`);
	updateEscalation(manifest.session_dir, manifest.task_id, loop, () => ({
		phase: "completed",
		host_ref: fbRef,
		terminal_id: fbRef.address,
	}));
	commitNodeSuccession({
		dir: manifest.session_dir,
		run_id: manifest.task_id,
		node_id: rootEntry.node_id,
		root_instance_id: rootEntry.instance_id,
		sequence: 1,
		predecessor_instance_id: rootEntry.instance_id,
		predecessor_attempt_id: `${rootEntry.instance_id}.1`,
		predecessor_persona: rootEntry.persona_name,
		successor_instance_id: "a2-succ",
		successor_attempt_id: "a2-succ.1",
		successor_persona: "builder",
		trigger_reason: "test",
	});
	updateNodeSuccession(manifest.session_dir, manifest.task_id, rootEntry.instance_id, 1, () => ({
		phase: "admitted",
		host_ref: succRef,
		terminal_id: succRef.address,
	}));
	updateNodeSuccession(manifest.session_dir, manifest.task_id, rootEntry.instance_id, 1, () => ({
		phase: "completed",
	}));

	const rootAddr = (rootEntry.host_ref as { address: string }).address;
	const firstCloseAttempt = await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	assert.equal(firstCloseAttempt.settled, false);
	assert.ok(firstCloseAttempt.retirement_diagnostics?.some(d => /succession rm failed/i.test(d.reason)), `got diagnostics: ${JSON.stringify(firstCloseAttempt.retirement_diagnostics)}`);
	assert.equal(hcService.store.load(launched.task_id, f.cwd, true).pane_manifest[0]?.status, "closed", "root pane saved closed even when succession fails");
	assert.equal(existsSync(join(manifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE)), false, "closed marker must not be written while succession failed");
	assert.equal(ops({ action: "inspect", factory_id: fac.factory_id }).attempts[0]?.settlement?.resource_closure.state, "unknown");

	// Retry after succession rm recovers: root must NOT be rm'd again, fallback + succession complete, marker written, inspect reports closed.
	const rootRmCountBefore = closedAddresses.filter(a => a === rootAddr).length;
	failSuccRm = false;
	const retrySettle = await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	assert.equal(retrySettle.settled, false);
	assert.equal(retrySettle.retirement_diagnostics, undefined);
	assert.equal(closedAddresses.filter(a => a === rootAddr).length, rootRmCountBefore, "already-closed root terminal must not be rm'd again");
	assert.equal(fakeHc.readTerminals().length, 0, "root, fallback, and succession terminals must all be removed");
	assert.equal(existsSync(join(manifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE)), true);
	assert.equal(ops({ action: "inspect", factory_id: fac.factory_id }).attempts[0]?.settlement?.resource_closure.state, "closed");
});

test("daemon watchRequests guard prevents a short-lived control context from replacing daemonWatchCtx even without watchCtx option", { timeout: 60_000 }, async t => {
	const setup = setupFactoryEnv(t);
	const published = setup.ops({
		action: "publish",
		name: "guard-watch-fac",
		draft: commandDraft(setup.f.cwd, "process.exit(0)"),
		sessionModel,
	});
	const savedEnv: Record<string, string | undefined> = {};
	const socketPath = join(setup.stateDir, "inproc-daemon.sock");
	const envOverrides: Record<string, string | undefined> = {
		PATH: setup.env.PATH,
		HOME: setup.env.HOME,
		XDG_DATA_HOME: setup.env.XDG_DATA_HOME,
		PI_CODING_AGENT_DIR: setup.env.PI_CODING_AGENT_DIR,
		PI_FACTORY_STATE_DIR: setup.env.PI_FACTORY_STATE_DIR,
		PI_BOOTSTRAP_STATE_DIR: setup.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_COORDINATION_DIR: setup.env.PI_FACTORY_COORDINATION_DIR,
		PI_BOOTSTRAP_HOST: "hc",
		PI_FACTORY_DAEMON: "1",
		PI_FACTORY_DAEMON_SOCKET: socketPath,
		PI_FACTORY_DAEMON_PID: String(process.pid),
		PI_BOOTSTRAP_WORKER: undefined,
		BOOTSTRAP_ATTEMPT_ID: undefined,
	};
	for (const [k, v] of Object.entries(envOverrides)) {
		savedEnv[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	t.after(() => {
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});

	const { default: registerBootstrap } = await import("../bootstrap.ts");
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	registerBootstrap({
		on(event: string, fn: (...args: unknown[]) => unknown) { handlers.set(event, fn); },
		registerTool() {},
		registerCommand(name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, def); },
		getAllTools() { return []; },
		getActiveTools() { return []; },
		setActiveTools() {},
		async exec(cmd: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) {
			return new Promise<{ code: number | null; stdout: string; stderr: string; killed: boolean }>(resolveExec => {
				const child = spawn(cmd, args, {
					cwd: opts?.cwd,
					env: opts?.env ?? process.env,
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", c => { stdout += c.toString(); });
				child.stderr.on("data", c => { stderr += c.toString(); });
				child.once("close", code => resolveExec({ code, stdout, stderr, killed: false }));
				child.once("error", err => resolveExec({ code: null, stdout, stderr: err.message, killed: false }));
			});
		},
	} as never);

	const baseSession = { getSessionId: () => "daemon-guard-session", getSessionFile: () => undefined };
	const baseCtx = {
		cwd: setup.daemonCwd,
		hasUI: false,
		isProjectTrusted: () => true,
		sessionManager: baseSession,
		ui: { notify() {}, setStatus() {}, async confirm() { return false; }, async input() { return undefined; }, async select() { return undefined; }, async editor() { return undefined; } },
	};
	await handlers.get("session_start")!({}, baseCtx);
	t.after(async () => { await handlers.get("session_shutdown")?.({}, baseCtx); });

	// Add factory via control socket first (registers watcher with daemonWatchCtx).
	const pre = await sendDaemonRequest(socketPath, { action: "add", args: ["guard-watch-fac"], confirmed: false });
	assert.equal(pre.ok, false);
	assert.ok(pre.confirmation_required?.digest);
	const added = await sendDaemonRequest(socketPath, { action: "add", args: ["guard-watch-fac"], confirmed: true, confirmation_digest: pre.confirmation_required.digest });
	assert.equal(added.ok, true, added.ok ? "" : added.error);

	// Invoke /factory resume directly with a short-lived spy ctx (NO watchCtx option!).
	const spyNotices: string[] = [];
	const spyCtx = {
		cwd: setup.daemonCwd,
		hasUI: true,
		isProjectTrusted: () => true,
		sessionManager: baseSession,
		ui: {
			notify(msg: string) { spyNotices.push(String(msg)); },
			setStatus() {},
			async confirm() { return true; },
			async input() { return undefined; },
			async select() { return undefined; },
			async editor() { return undefined; },
		},
	};
	await commands.get("factory")!.handler(`resume ${published.name}`, spyCtx);
	spyNotices.length = 0; // Ignore resume's own response message.

	// Capture stderr while submitting and waiting for launch.
	let stderrCapture = "";
	const origWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		stderrCapture += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return origWrite(chunk, ...(rest as []));
	}) as typeof process.stderr.write;
	t.after(() => { process.stderr.write = origWrite; });

	const submitted = await sendDaemonRequest(socketPath, { action: "submit", args: ["guard-watch-fac", "g-1"], answers: { brief: "Check watcher guard\n" } });
	assert.equal(submitted.ok, true, submitted.ok ? "" : submitted.error);
	await waitFor(
		() => new RegExp(`\\[factory-daemon\\] \\[info\\] Factory ${published.factory_id} launched FIFO input`).test(stderrCapture),
		`expected launch notice on daemon stderr\nstderr: ${stderrCapture}\nspyNotices: ${JSON.stringify(spyNotices)}`,
		15_000,
	);
	assert.equal(spyNotices.some(m => /launched FIFO input/.test(m)), false, "watcher launch notice must never route to short-lived command ctx");

	await waitFor(() => setup.ops({ action: "inspect", factory_id: published.factory_id }).attempts[0]?.settlement?.resource_closure.state === "closed", "guard-watch run did not settle and close");
});

test("SIGKILL daemon with work queued and restart continues queued work while preserving stopped factories", { timeout: 120_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;

	const gateFile = join(setup.f.root, "survive-gate");
	const startedFile = join(setup.f.root, "survive-started");
	const activeRunLog = join(setup.f.root, "survive-runs.log");
	const stoppedStartedFile = join(setup.f.root, "stopped-started");

	const activeScript = `
		const fs = require("node:fs");
		fs.appendFileSync(${JSON.stringify(activeRunLog)}, process.pid + "\\n");
		fs.writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));
		const timer = setInterval(() => {
			if (fs.existsSync(${JSON.stringify(gateFile)})) {
				clearInterval(timer);
				console.log("active ok");
				process.exit(0);
			}
		}, 50);
	`;
	const stoppedScript = `
		const fs = require("node:fs");
		fs.writeFileSync(${JSON.stringify(stoppedStartedFile)}, "should-not-run");
		process.exit(0);
	`;

	const active = setup.ops({
		action: "publish",
		name: "survive-active",
		draft: commandDraft(setup.f.cwd, activeScript),
		sessionModel,
	});
	const stopped = setup.ops({
		action: "publish",
		name: "survive-stopped",
		draft: commandDraft(setup.f.cwd, stoppedScript),
		sessionModel,
	});

	// Queue one input on survive-stopped, then explicitly stop it before handing it to the daemon.
	const tempAuth = createManagerAuthority({ pi_session_id: "pre-stop-session" });
	setup.ops({ action: "resume", factory_id: stopped.factory_id, authority: tempAuth });
	setup.ops({ action: "submit", factory_id: stopped.factory_id, authority: tempAuth, reference: "stop-q1", brief: "Must stay queued\n" });
	setup.ops({ action: "stop", factory_id: stopped.factory_id, authority: tempAuth });
	revokeManagerAuthority(tempAuth);
	// Simulate that the prior managing session process exited before handing off to the daemon.
	{
		const deadChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		await waitFor(() => typeof deadChild.pid === "number", "deadChild did not spawn");
		const deadPid = deadChild.pid!;
		const deadId = processIncarnation(deadPid);
		deadChild.kill("SIGKILL");
		await new Promise<void>(r => deadChild.once("exit", () => r()));
		const db = new DatabaseSync(setup.statePath);
		try {
			const deadManager = {
				factory_id: stopped.factory_id,
				incarnation_id: `22222222-2222-4222-8222-222222222222|${deadId.boot}|${deadPid}|${deadId.start}`,
				authority_digest: "b".repeat(64),
				pi_session_id: "pre-stop-session",
				pi_session_file: null,
				pid: deadPid,
				resumed_at: new Date().toISOString(),
			};
			db.prepare(
				"UPDATE factory_managers SET incarnation_id=?, authority_digest=?, pi_session_id=?, pi_session_file=?, pid=?, resumed_at=?, record_digest=? WHERE factory_id=?",
			).run(
				deadManager.incarnation_id,
				deadManager.authority_digest,
				deadManager.pi_session_id,
				deadManager.pi_session_file,
				deadManager.pid,
				deadManager.resumed_at,
				managerRecordDigest(deadManager),
				stopped.factory_id,
			);
		} finally {
			db.close();
		}
	}

	const daemon1 = await startDaemon(t, setup.env, setup.daemonCwd);
	assert.equal(runCli(["add", "survive-active", "--yes"], setup.env).status, 0);
	assert.equal(runCli(["add", "survive-stopped", "--yes"], setup.env).status, 0);

	// Submit run-1 (holds slot on gate) and run-2 (queued behind run-1).
	assert.equal(runCli(["submit", "survive-active", "s-run-1"], setup.env, { input: "First\n" }).status, 0);
	await waitFor(() => existsSync(startedFile), `run-1 did not start\nstderr:\n${daemon1.stderr()}`, 25_000);
	assert.equal(runCli(["submit", "survive-active", "s-run-2"], setup.env, { input: "Second\n" }).status, 0);
	assert.equal(existsSync(stoppedStartedFile), false, "stopped factory must not launch under daemon 1");

	// Hard-kill daemon 1 without clean shutdown.
	const d1Exit = new Promise<void>(r => daemon1.child.once("exit", () => r()));
	daemon1.child.kill("SIGKILL");
	await d1Exit;

	const downStatus = JSON.parse(runCli(["status", "--json"], setup.env).stdout) as { daemon?: { running: boolean } };
	assert.equal(downStatus.daemon?.running, false);

	// Let run-1 finish while the daemon is completely down.
	writeFileSync(gateFile, "go");

	// Start daemon 2 with NO operator add/resume calls.
	// daemon1 left a stale daemon.sock on disk, so wait until daemon 2 is actually listening (not just existsSync).
	const daemon2 = await startDaemon(t, setup.env, setup.daemonCwd);
	await waitFor(() => {
		const res = runCli(["status", "--json"], setup.env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as { daemon?: { running: boolean } };
		return parsed.daemon?.running === true;
	}, `daemon 2 did not become ready\nstderr:\n${daemon2.stderr()}`, 25_000);

	// A second daemon on the same state directory must refuse to start.
	const secondDaemon = await runCliAsync(["serve"], setup.env, { cwd: setup.daemonCwd });
	assert.notEqual(secondDaemon.status, 0, "second daemon must refuse to start");
	assert.match(secondDaemon.stderr, /already running|already holds/i);

	// Daemon 2 takes over survive-active, settles s-run-1, and launches + settles s-run-2 automatically.
	await waitFor(() => {
		const detail = JSON.parse(runCli(["status", "survive-active", "--json"], setup.env).stdout) as {
			state: string;
			summary: { outcome: string | null; settlement: string | null } | null;
			queue: { inputs: Array<{ reference: string; disposition: string }> } | null;
		};
		return detail.state === "ended"
			&& detail.summary?.outcome === "succeeded"
			&& detail.summary?.settlement === "settled"
			&& detail.queue?.inputs.some(i => i.reference === "s-run-1" && i.disposition === "settled") === true
			&& detail.queue?.inputs.some(i => i.reference === "s-run-2" && i.disposition === "settled") === true;
	}, `daemon 2 did not settle both runs without operator action\nstderr:\n${daemon2.stderr()}`, 45_000);

	// survive-stopped must still be stopped with stop-q1 unlaunched.
	const stoppedDetail = JSON.parse(runCli(["status", "survive-stopped", "--json"], setup.env).stdout) as {
		factory: { stopped: boolean | null; management: string | null };
		queue: { inputs: Array<{ reference: string; disposition: string }> } | null;
	};
	assert.equal(stoppedDetail.factory.stopped, true, "stopped factory must remain stopped after daemon restart");
	assert.equal(stoppedDetail.factory.management, "managed");
	assert.equal(stoppedDetail.queue?.inputs.find(i => i.reference === "stop-q1")?.disposition, "queued");
	assert.equal(existsSync(stoppedStartedFile), false, "stopped factory must never launch queued work after daemon restart");

	const stoppedText = runCli(["status", "survive-stopped"], setup.env);
	assert.equal(stoppedText.status, 0, stoppedText.stderr);
	assert.match(stoppedText.stdout, /· STOPPED$/m);
	assert.match(daemon2.stderr(), new RegExp(`Took over factory survive-active \\(${active.factory_id}\\)`));
	assert.match(daemon2.stderr(), new RegExp(`Took over factory survive-stopped \\(${stopped.factory_id}\\) \\[stopped(, replaced dead manager [^\\]]+)?\\]`));
});

test("killing only the wrapped Pi process restarts it and takes factories back without operator action", { timeout: 120_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;

	const gateFile = join(setup.f.root, "pi-restart-gate");
	const startedFile = join(setup.f.root, "pi-restart-started");
	const script = `
		const fs = require("node:fs");
		fs.writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));
		const timer = setInterval(() => {
			if (fs.existsSync(${JSON.stringify(gateFile)})) {
				clearInterval(timer);
				console.log("ok");
				process.exit(0);
			}
		}, 50);
	`;
	const published = setup.ops({
		action: "publish",
		name: "pi-restart-fac",
		draft: commandDraft(setup.f.cwd, script),
		sessionModel,
	});

	const daemon = await startDaemon(t, setup.env, setup.daemonCwd);
	assert.equal(runCli(["add", "pi-restart-fac", "--yes"], setup.env).status, 0);
	assert.equal(runCli(["submit", "pi-restart-fac", "p-1"], setup.env, { input: "First\n" }).status, 0);
	await waitFor(() => existsSync(startedFile), `p-1 did not start\nstderr:\n${daemon.stderr()}`, 25_000);
	assert.equal(runCli(["submit", "pi-restart-fac", "p-2"], setup.env, { input: "Second\n" }).status, 0);

	const before = JSON.parse(runCli(["status", "--json"], setup.env).stdout) as { daemon?: { running: boolean; pid?: number; manager_pid?: number } };
	assert.equal(before.daemon?.running, true);
	assert.equal(before.daemon?.pid, daemon.child.pid);
	const oldPiPid = before.daemon!.manager_pid!;
	assert.ok(oldPiPid > 0 && oldPiPid !== daemon.child.pid, `expected distinct wrapped Pi PID (got ${oldPiPid}, daemon ${daemon.child.pid})`);

	// Kill ONLY the wrapped Pi process; daemon parent must stay alive and restart it.
	process.kill(oldPiPid, "SIGKILL");

	await waitFor(() => {
		const res = runCli(["status", "--json"], setup.env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as { daemon?: { running: boolean; pid?: number; manager_pid?: number } };
		return parsed.daemon?.running === true
			&& parsed.daemon.pid === daemon.child.pid
			&& typeof parsed.daemon.manager_pid === "number"
			&& parsed.daemon.manager_pid !== oldPiPid;
	}, `daemon did not restart wrapped Pi process\nstderr:\n${daemon.stderr()}`, 30_000);

	assert.equal(daemon.child.exitCode, null, "daemon parent process must stay alive when only wrapped Pi exits");
	// `runCli` blocks the event loop, so the line may still be unread in the daemon's stderr pipe.
	const restartLine = new RegExp(`Wrapped pi process \\(PID ${oldPiPid}\\) exited \\(signal=SIGKILL\\); restarting`);
	await waitFor(() => restartLine.test(daemon.stderr()), `daemon did not log the restart\nstderr:\n${daemon.stderr()}`, 5_000);
	assert.match(daemon.stderr(), restartLine);

	// Release gate and confirm the restarted Pi took the factory back and finished both runs.
	writeFileSync(gateFile, "go");
	await waitFor(() => {
		const detail = JSON.parse(runCli(["status", "pi-restart-fac", "--json"], setup.env).stdout) as {
			state: string;
			summary: { outcome: string | null; settlement: string | null } | null;
			queue: { inputs: Array<{ reference: string; disposition: string }> } | null;
		};
		return detail.state === "ended"
			&& detail.summary?.outcome === "succeeded"
			&& detail.summary?.settlement === "settled"
			&& detail.queue?.inputs.some(i => i.reference === "p-1" && i.disposition === "settled") === true
			&& detail.queue?.inputs.some(i => i.reference === "p-2" && i.disposition === "settled") === true;
	}, `restarted Pi did not take back factory and finish queued work\nstderr:\n${daemon.stderr()}`, 45_000);

	assert.match(daemon.stderr(), new RegExp(`Took over factory pi-restart-fac \\(${published.factory_id}\\)`));
});

test("refused factory takeovers are reported in status and log without blocking other factories, and clear after add succeeds", { timeout: 120_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;

	const okDone = join(setup.f.root, "ok-done");
	const untrustedCheckout = join(setup.f.root, "untrusted-checkout");
	mkdirSync(untrustedCheckout, { recursive: true });
	const trustPath = join(setup.f.home, ".pi", "agent", "trust.json");
	writeFileSync(trustPath, JSON.stringify({ [untrustedCheckout]: false }));

	const okFac = setup.ops({
		action: "publish",
		name: "ok-fac",
		draft: commandDraft(setup.f.cwd, `require("node:fs").writeFileSync(${JSON.stringify(okDone)}, "ok"); console.log("ok");`),
		sessionModel,
	});
	const liveHeld = setup.ops({
		action: "publish",
		name: "live-held-fac",
		draft: commandDraft(setup.f.cwd, `console.log("held");`),
		sessionModel,
	});
	const corruptMember = setup.ops({
		action: "publish",
		name: "corrupt-member-fac",
		draft: commandDraft(setup.f.cwd, `console.log("corrupt");`),
		sessionModel,
	});
	const untrustedFac = setup.ops({
		action: "publish",
		name: "untrusted-fac",
		draft: commandDraft(untrustedCheckout, `console.log("untrusted");`),
		sessionModel,
	});

	// Queue work on ok-fac via a dead prior authority.
	const okAuth = createManagerAuthority({ pi_session_id: "ok-old-session" });
	setup.ops({ action: "resume", factory_id: okFac.factory_id, authority: okAuth });
	setup.ops({ action: "submit", factory_id: okFac.factory_id, authority: okAuth, reference: "ok-1", brief: "Run me\n" });
	revokeManagerAuthority(okAuth);
	const deadOkChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	await waitFor(() => typeof deadOkChild.pid === "number", "deadOkChild did not spawn");
	const deadOkPid = deadOkChild.pid!;
	const deadOkId = processIncarnation(deadOkPid);
	deadOkChild.kill("SIGKILL");
	await new Promise<void>(r => deadOkChild.once("exit", () => r()));

	// Spawn a live separate process to hold live-held-fac's manager record.
	const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	const stopHolder = async () => {
		if (holder.exitCode !== null || holder.signalCode !== null) return;
		holder.kill("SIGKILL");
		await new Promise<void>(r => holder.once("exit", () => r()));
	};
	t.after(stopHolder);
	await waitFor(() => typeof holder.pid === "number", "live holder did not spawn");
	const holderId = processIncarnation(holder.pid!);

	const db = new DatabaseSync(setup.statePath);
	try {
		const addMember = (factoryId: string, corrupt = false) => {
			const row = buildDaemonMemberRow({ factory_id: factoryId, added_at: new Date().toISOString() });
			db.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(
				row.factory_id,
				row.added_at,
				corrupt ? "0".repeat(64) : row.record_digest,
			);
		};
		addMember(okFac.factory_id);
		addMember(liveHeld.factory_id);
		addMember(corruptMember.factory_id, true);
		addMember(untrustedFac.factory_id);

		const liveManager = {
			factory_id: liveHeld.factory_id,
			incarnation_id: `11111111-1111-4111-8111-111111111111|${holderId.boot}|${holder.pid!}|${holderId.start}`,
			authority_digest: "a".repeat(64),
			pi_session_id: "live-pi-session",
			pi_session_file: null,
			pid: holder.pid!,
			resumed_at: new Date().toISOString(),
		};
		db.prepare(
			"INSERT INTO factory_managers (factory_id, incarnation_id, authority_digest, pi_session_id, pi_session_file, pid, resumed_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			liveManager.factory_id,
			liveManager.incarnation_id,
			liveManager.authority_digest,
			liveManager.pi_session_id,
			liveManager.pi_session_file,
			liveManager.pid,
			liveManager.resumed_at,
			managerRecordDigest(liveManager),
		);
		const st = buildStateRow(liveHeld.factory_id, 1, 0);
		db.prepare("UPDATE factory_state SET established = ?, last_input_position = ?, record_digest = ? WHERE factory_id = ?").run(
			st.established,
			st.last_input_position,
			st.record_digest,
			liveHeld.factory_id,
		);

		const deadOkManager = {
			factory_id: okFac.factory_id,
			incarnation_id: `33333333-3333-4333-8333-333333333333|${deadOkId.boot}|${deadOkPid}|${deadOkId.start}`,
			authority_digest: "c".repeat(64),
			pi_session_id: "ok-old-session",
			pi_session_file: null,
			pid: deadOkPid,
			resumed_at: new Date().toISOString(),
		};
		db.prepare(
			"UPDATE factory_managers SET incarnation_id=?, authority_digest=?, pi_session_id=?, pi_session_file=?, pid=?, resumed_at=?, record_digest=? WHERE factory_id=?",
		).run(
			deadOkManager.incarnation_id,
			deadOkManager.authority_digest,
			deadOkManager.pi_session_id,
			deadOkManager.pi_session_file,
			deadOkManager.pid,
			deadOkManager.resumed_at,
			managerRecordDigest(deadOkManager),
			okFac.factory_id,
		);
	} finally {
		db.close();
	}

	const daemon = await startDaemon(t, setup.env, setup.daemonCwd);

	// Ping no longer blocks on startup takeover; wait for takeover to finish before asserting failures.
	let statusJson: {
		daemon?: { running: boolean; starting?: boolean; takeover_failures?: Array<{ factory_id?: string; factory_name?: string; reason: string }> };
	} = {};
	await waitFor(() => {
		const res = runCli(["status", "--json"], setup.env);
		if (res.status !== 0) return false;
		statusJson = JSON.parse(res.stdout) as typeof statusJson;
		return statusJson.daemon?.running === true && !statusJson.daemon?.starting;
	}, `daemon did not finish startup takeover\nstderr:\n${daemon.stderr()}`, 25_000);
	assert.equal(statusJson.daemon?.running, true);
	const failures = statusJson.daemon?.takeover_failures ?? [];
	assert.equal(failures.some(f => f.factory_id === liveHeld.factory_id && /live Pi session/i.test(f.reason)), true, `missing live-held failure: ${JSON.stringify(failures)}`);
	assert.equal(failures.some(f => f.factory_id === corruptMember.factory_id && /daemon membership evidence mismatch/i.test(f.reason)), true, `missing corrupt-member failure: ${JSON.stringify(failures)}`);
	assert.equal(failures.some(f => f.factory_id === untrustedFac.factory_id && /trust/i.test(f.reason)), true, `missing untrusted failure: ${JSON.stringify(failures)}`);
	assert.equal(failures.some(f => f.factory_id === okFac.factory_id), false, `ok-fac must not fail takeover: ${JSON.stringify(failures)}`);

	const statusText = runCli(["status"], setup.env);
	assert.equal(statusText.status, 0, statusText.stderr);
	assert.match(statusText.stdout, /Takeover refused: live-held-fac/);
	assert.match(statusText.stdout, /Takeover refused: corrupt-member-fac/);
	assert.match(statusText.stdout, /Takeover refused: untrusted-fac/);
	assert.match(statusText.stdout, /live-held-fac.*\[takeover refused\]/);

	const liveDetailText = runCli(["status", "live-held-fac"], setup.env);
	assert.equal(liveDetailText.status, 0, liveDetailText.stderr);
	assert.match(liveDetailText.stdout, /Takeover refused: live-held-fac/);

	await waitFor(
		() => /Refused takeover for live-held-fac/.test(daemon.stderr())
			&& /Refused takeover for corrupt-member-fac/.test(daemon.stderr())
			&& /Refused takeover for untrusted-fac/.test(daemon.stderr()),
		`missing refused takeover log lines\nstderr:\n${daemon.stderr()}`,
		5_000,
	);

	// ok-fac must STILL be taken over and run its queued input to completion.
	await waitFor(() => existsSync(okDone), `ok-fac did not run despite refused takeovers\nstderr:\n${daemon.stderr()}`, 30_000);
	await waitFor(() => {
		const detail = JSON.parse(runCli(["status", "ok-fac", "--json"], setup.env).stdout) as {
			state: string;
			summary: { outcome: string | null; settlement: string | null } | null;
		};
		return detail.state === "ended" && detail.summary?.outcome === "succeeded" && detail.summary?.settlement === "settled";
	}, `ok-fac did not settle\nstderr:\n${daemon.stderr()}`, 30_000);

	// After the live holder exits, explicit `add` clears that factory's takeover failure from status.
	await stopHolder();
	const recoveredAdd = runCli(["add", "live-held-fac", "--yes"], setup.env);
	assert.equal(recoveredAdd.status, 0, recoveredAdd.stderr);
	const afterStatus = JSON.parse(runCli(["status", "--json"], setup.env).stdout) as {
		daemon?: { takeover_failures?: Array<{ factory_id?: string }> };
	};
	assert.equal(
		(afterStatus.daemon?.takeover_failures ?? []).some(f => f.factory_id === liveHeld.factory_id),
		false,
		"takeover failure must clear after explicit add succeeds",
	);
});

test("listDaemonMembersForTakeover never creates missing stores or migrates valid v17 stores, and recovers real hot journals only on errcode 776", { timeout: 30_000 }, t => {
	const setup = setupFactoryEnv(t);
	const root = mkdtempSync(join(tmpdir(), "pi-fd-members-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	// 1. Missing store is never created.
	const missing = join(root, "does-not-exist.sqlite");
	assert.deepEqual(listDaemonMembersForTakeover(missing), { members: [], corrupt: [] });
	assert.equal(existsSync(missing), false);

	// 2. Valid v17 store returns empty without throwing or changing a single byte.
	const v17Path = join(root, "v17.sqlite");
	const v17Ops = factoryOperations(v17Path, setup.f.service, { coordinationPath: setup.coordinationPath });
	v17Ops({
		action: "publish",
		name: "v17-fac",
		draft: commandDraft(setup.f.cwd, "console.log('ok');"),
		sessionModel,
	});
	const downgrade = new DatabaseSync(v17Path);
	downgrade.exec("DROP TABLE factory_daemon_members; PRAGMA user_version = 17;");
	downgrade.close();
	const v17BytesBefore = readFileSync(v17Path);
	assert.deepEqual(listDaemonMembersForTakeover(v17Path), { members: [], corrupt: [] });
	assert.equal(Buffer.compare(readFileSync(v17Path), v17BytesBefore), 0, "valid v17 store bytes must be completely unchanged");

	// 3. Real rollback -journal after SIGKILL is detected (776), passive handle is closed, and recovery reads the member.
	const hotPath = join(root, "hot-v18.sqlite");
	const hotOps = factoryOperations(hotPath, setup.f.service, { coordinationPath: setup.coordinationPath });
	const hotFac = hotOps({
		action: "publish",
		name: "hot-fac",
		draft: commandDraft(setup.f.cwd, "console.log('hot');"),
		sessionModel,
	});
	const memberRow = buildDaemonMemberRow({ factory_id: hotFac.factory_id, added_at: new Date().toISOString() });
	const seedDb = new DatabaseSync(hotPath);
	seedDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(
		memberRow.factory_id,
		memberRow.added_at,
		memberRow.record_digest,
	);
	seedDb.close();

	const journalScript = `import { DatabaseSync } from "node:sqlite";
		const db = new DatabaseSync(process.argv[1]);
		db.exec("PRAGMA journal_mode = DELETE; CREATE TABLE IF NOT EXISTS _hot_pad(x TEXT);");
		db.exec("BEGIN IMMEDIATE;");
		db.prepare("INSERT INTO _hot_pad VALUES (?)").run("x".repeat(3 * 1024 * 1024));
		process.kill(process.pid, "SIGKILL");`;
	const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", journalScript, hotPath], { encoding: "utf8" });
	assert.equal(crashed.signal, "SIGKILL", `expected SIGKILL hot-journal fixture, got status=${crashed.status} stderr=${crashed.stderr}`);
	assert.equal(existsSync(`${hotPath}-journal`), true, "rollback -journal must exist after SIGKILL");

	// Confirm passive read surfaces errcode 776 (directly or via cause) and leaves -journal intact.
	let passiveErr: unknown;
	try {
		const passive = openPassiveReadTransaction(hotPath);
		try { passive.prepare("PRAGMA user_version").get(); }
		finally { passive.close(); }
	} catch (error) {
		passiveErr = error;
	}
	assert.ok(passiveErr, "passive read must fail on hot rollback journal");
	const errCode = (passiveErr as { errcode?: number })?.errcode ?? (passiveErr as { cause?: { errcode?: number } })?.cause?.errcode;
	assert.equal(errCode, 776, `expected SQLITE_READONLY_ROLLBACK (776), got ${String(passiveErr)}`);
	assert.equal(existsSync(`${hotPath}-journal`), true, "passive read must leave -journal intact");

	// listDaemonMembersForTakeover recovers the hot journal via openWritableDb and returns the committed member.
	const recovered = listDaemonMembersForTakeover(hotPath);
	assert.equal(recovered.corrupt.length, 0);
	assert.equal(recovered.members.length, 1);
	assert.equal(recovered.members[0]?.factory_id, hotFac.factory_id);
	assert.equal(recovered.members[0]?.factory_name, "hot-fac");
	assert.equal(existsSync(`${hotPath}-journal`), false, "hot rollback journal must be recovered and cleared");

	// 4. Non-776 error with a -journal file present must NOT fall back to openWritableDb.
	const symPath = join(root, "sym.sqlite");
	symlinkSync(hotPath, symPath);
	writeFileSync(`${symPath}-journal`, "not-a-real-journal");
	assert.throws(() => listDaemonMembersForTakeover(symPath), /symlink/i);
	assert.equal(existsSync(`${symPath}-journal`), true, "non-776 error must not touch -journal file");
});

test("ping responds immediately without waiting for startup takeover", { timeout: 30_000 }, async t => {
	const setup = setupFactoryEnv(t);
	const socketPath = join(setup.stateDir, "ping-test.sock");
	const { default: bootstrapExt } = await import("../bootstrap.ts");

	const prevDaemon = process.env.PI_FACTORY_DAEMON;
	const prevDaemonPid = process.env.PI_FACTORY_DAEMON_PID;
	const prevSocket = process.env.PI_FACTORY_DAEMON_SOCKET;
	const prevStateDir = process.env.PI_FACTORY_STATE_DIR;
	const prevBootstrapDir = process.env.PI_BOOTSTRAP_STATE_DIR;
	const prevCoordDir = process.env.PI_FACTORY_COORDINATION_DIR;
	const prevStatePath = process.env.FACTORY_STATE_PATH;
	process.env.PI_FACTORY_DAEMON = "1";
	delete process.env.PI_FACTORY_DAEMON_PID;
	process.env.PI_FACTORY_DAEMON_SOCKET = socketPath;
	process.env.PI_FACTORY_STATE_DIR = setup.stateDir;
	process.env.PI_BOOTSTRAP_STATE_DIR = setup.stateDir;
	process.env.PI_FACTORY_COORDINATION_DIR = setup.coordDir;
	delete process.env.FACTORY_STATE_PATH;
	t.after(() => {
		const restore = (key: string, value: string | undefined) => {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		};
		restore("PI_FACTORY_DAEMON", prevDaemon);
		restore("PI_FACTORY_DAEMON_PID", prevDaemonPid);
		restore("PI_FACTORY_DAEMON_SOCKET", prevSocket);
		restore("PI_FACTORY_STATE_DIR", prevStateDir);
		restore("PI_BOOTSTRAP_STATE_DIR", prevBootstrapDir);
		restore("PI_FACTORY_COORDINATION_DIR", prevCoordDir);
		restore("FACTORY_STATE_PATH", prevStatePath);
	});

	// Create 3 daemon members so startup yields between factories and stays async.
	for (let i = 1; i <= 3; i++) {
		const fac = setup.ops({
			action: "publish",
			name: `ping-fac-${i}`,
			draft: commandDraft(setup.f.cwd, "console.log('ok');"),
			sessionModel,
		});
		const db = new DatabaseSync(setup.statePath);
		try {
			const row = buildDaemonMemberRow({ factory_id: fac.factory_id, added_at: new Date().toISOString() });
			db.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(
				row.factory_id,
				row.added_at,
				row.record_digest,
			);
		} finally {
			db.close();
		}
	}

	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
	bootstrapExt({
		registerCommand() {},
		registerTool() {},
		on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | void) { handlers.set(name, fn); },
		exec() { return Promise.resolve({ code: 0, stdout: "", stderr: "", killed: false }); },
	} as never);

	const baseSession = { getSessionId: () => "ping-nonblock-session", getSessionFile: () => undefined };
	const baseCtx = {
		cwd: setup.daemonCwd,
		hasUI: false,
		isProjectTrusted: () => true,
		sessionManager: baseSession,
		ui: { notify() {}, setStatus() {}, async confirm() { return false; }, async input() { return undefined; }, async select() { return undefined; }, async editor() { return undefined; } },
	};

	const startup = handlers.get("session_start")!({}, baseCtx);
	t.after(async () => {
		await startup;
		await handlers.get("session_shutdown")?.({}, baseCtx);
	});
	await waitFor(() => existsSync(socketPath), "control socket did not open", 5_000);
	const probe = await probeDaemon(socketPath, 1_500);
	assert.equal(probe.running, true, `ping must report running during startup: ${JSON.stringify(probe)}`);
	assert.equal(probe.pid, process.pid);
	await startup;
	const settledProbe = await probeDaemon(socketPath, 1_500);
	assert.equal(settledProbe.running, true);
	assert.equal(settledProbe.starting, undefined, "starting flag must clear once startup takeover finishes");
});

test("daemon logs how each succeeded and failed run ended once across watcher passes and restart", { timeout: 120_000 }, async t => {
	const setup = setupFactoryEnv(t);
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;
	const { f, env, ops, daemonCwd } = setup;

	const okFac = ops({
		action: "publish",
		name: "log-ok-factory",
		draft: commandDraft(f.cwd, "process.stdout.write('ok\\n');"),
		sessionModel,
	});
	const failFac = ops({
		action: "publish",
		name: "log-fail-factory",
		draft: commandDraft(f.cwd, "process.stderr.write('boom\\n'); process.exit(1);"),
		sessionModel,
	});

	const daemon1 = await startDaemon(t, env, daemonCwd);
	assert.equal(runCli(["add", okFac.factory_id, "--yes"], env).status, 0);
	assert.equal(runCli(["add", failFac.factory_id, "--yes"], env).status, 0);

	const okSub = runCli(["submit", okFac.factory_id, "ref-ok", "--json"], env, { input: "Run ok" });
	assert.equal(okSub.status, 0, okSub.stderr);
	const okReceipt = JSON.parse(okSub.stdout) as { input_id: string };

	let okTaskId = "";
	await waitFor(() => {
		const view = ops({ action: "inspect", factory_id: okFac.factory_id });
		const att = view.attempts.find(a => a.input_id === okReceipt.input_id && a.state === "settled");
		if (att) {
			okTaskId = att.task_id;
			return true;
		}
		return false;
	}, `ok run did not settle\nstderr: ${daemon1.stderr()}`, 45_000);

	const failSub = runCli(["submit", failFac.factory_id, "ref-fail", "--json"], env, { input: "Run fail" });
	assert.equal(failSub.status, 0, failSub.stderr);
	const failReceipt = JSON.parse(failSub.stdout) as { input_id: string };

	let failTaskId = "";
	await waitFor(() => {
		const view = ops({ action: "inspect", factory_id: failFac.factory_id });
		const att = view.attempts.find(a => a.input_id === failReceipt.input_id && a.state === "settled");
		if (att) {
			failTaskId = att.task_id;
			return true;
		}
		return false;
	}, `fail run did not settle\nstderr: ${daemon1.stderr()}`, 45_000);

	// Wait for at least one extra 3s watcher pass after both runs settle.
	await new Promise(r => setTimeout(r, 3_800));

	const logLines = (text: string) => text.split(/\r?\n/).filter(Boolean);
	const lines1 = logLines(daemon1.stderr());

	// Criterion 1 & 5: succeeded run produces one info line (never warning or error).
	const okRunLines1 = lines1.filter(line => line.includes(okTaskId) && /ended:\s*succeeded\b/.test(line));
	assert.equal(okRunLines1.length, 1, `expected 1 succeeded ended line for ${okTaskId}:\n${daemon1.stderr()}`);
	const okLine = okRunLines1[0]!;
	assert.match(okLine, /^\[factory-daemon\] \[info\] /);
	assert.doesNotMatch(okLine, /\[(warning|error)\]/i);
	assert.ok(okLine.includes("log-ok-factory"));
	assert.ok(okLine.includes(okFac.factory_id));
	assert.ok(okLine.includes("ref-ok"));
	assert.ok(okLine.includes(okReceipt.input_id));
	const okWarnOrErr1 = lines1.filter(line => line.includes(okTaskId) && /\[(warning|error)\]/i.test(line));
	assert.deepEqual(okWarnOrErr1, [], `succeeded run must not log warning or error:\n${daemon1.stderr()}`);

	// Criterion 2 & 4: failed run produces one line saying it failed (no duplicate Failed run alert).
	const failRunLines1 = lines1.filter(line => line.includes(failTaskId) && /ended:\s*failed\b/.test(line));
	assert.equal(failRunLines1.length, 1, `expected 1 failed ended line for ${failTaskId}:\n${daemon1.stderr()}`);
	const failLine = failRunLines1[0]!;
	assert.match(failLine, /^\[factory-daemon\] \[warning\] /);
	assert.ok(failLine.includes("log-fail-factory"));
	assert.ok(failLine.includes(failFac.factory_id));
	assert.ok(failLine.includes("ref-fail"));
	assert.ok(failLine.includes(failReceipt.input_id));
	const dupFailedAlerts1 = lines1.filter(line => line.includes(failTaskId) && /Failed run\b/.test(line));
	assert.deepEqual(dupFailedAlerts1, [], `failed run must not also log duplicate Failed run alert:\n${daemon1.stderr()}`);

	// Restart daemon and wait for watcher passes; already-ended runs must not be logged again.
	await daemon1.stop();
	const daemon2 = await startDaemon(t, env, daemonCwd);
	await waitFor(
		() => daemon2.stderr().includes(`Took over factory log-ok-factory`) && daemon2.stderr().includes(`Took over factory log-fail-factory`),
		`daemon2 did not take over both factories\nstderr: ${daemon2.stderr()}`,
		20_000,
	);
	await new Promise(r => setTimeout(r, 3_800));

	const lines2 = logLines(daemon2.stderr());
	assert.deepEqual(
		lines2.filter(line => line.includes(okTaskId) && /ended:/.test(line)),
		[],
		`daemon2 must not re-log succeeded run after restart:\n${daemon2.stderr()}`,
	);
	assert.deepEqual(
		lines2.filter(line => line.includes(failTaskId) && (/ended:/.test(line) || /Failed run\b/.test(line))),
		[],
		`daemon2 must not re-log failed run after restart:\n${daemon2.stderr()}`,
	);
});

test("daemon logs an ended run after restart when stopped at settle_after_commit before inspection", { timeout: 60_000 }, async t => {
	const setup = setupFactoryEnv(t);
	const { f, ops, statePath, stateDir, coordDir, coordinationPath, daemonCwd } = setup;
	const { default: bootstrapExt } = await import("../bootstrap.ts");

	const socketPath = join(stateDir, "settle-gap-log.sock");
	const prevEnv = {
		PI_FACTORY_DAEMON: process.env.PI_FACTORY_DAEMON,
		PI_FACTORY_DAEMON_PID: process.env.PI_FACTORY_DAEMON_PID,
		PI_FACTORY_DAEMON_SOCKET: process.env.PI_FACTORY_DAEMON_SOCKET,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_COORDINATION_DIR: process.env.PI_FACTORY_COORDINATION_DIR,
		FACTORY_STATE_PATH: process.env.FACTORY_STATE_PATH,
		PI_BOOTSTRAP_HOST: process.env.PI_BOOTSTRAP_HOST,
		PATH: process.env.PATH,
	};
	process.env.PI_FACTORY_DAEMON = "1";
	delete process.env.PI_FACTORY_DAEMON_PID;
	process.env.PI_FACTORY_DAEMON_SOCKET = socketPath;
	process.env.PI_FACTORY_STATE_DIR = stateDir;
	process.env.PI_BOOTSTRAP_STATE_DIR = stateDir;
	process.env.PI_FACTORY_COORDINATION_DIR = coordDir;
	delete process.env.FACTORY_STATE_PATH;
	process.env.PI_BOOTSTRAP_HOST = "hc";
	process.env.PATH = setup.env.PATH;
	t.after(() => {
		for (const [key, value] of Object.entries(prevEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	const origWrite = process.stderr.write.bind(process.stderr);
	let captured = "";
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return origWrite(chunk as string, ...(rest as []));
	}) as typeof process.stderr.write;
	t.after(() => { process.stderr.write = origWrite; });

	const startInProcessDaemon = async (sessionId: string) => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
		bootstrapExt({
			registerCommand() {},
			registerTool() {},
			on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | void) { handlers.set(name, fn); },
			exec() { return Promise.resolve({ code: 0, stdout: "", stderr: "", killed: false }); },
		} as never);
		const baseCtx = {
			cwd: daemonCwd,
			hasUI: false,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
			ui: { notify() {}, setStatus() {}, async confirm() { return false; }, async input() { return undefined; }, async select() { return undefined; }, async editor() { return undefined; } },
		};
		await handlers.get("session_start")!({}, baseCtx);
		return async () => { await handlers.get("session_shutdown")?.({}, baseCtx); };
	};

	const fac = ops({
		action: "publish",
		name: "settle-gap-factory",
		draft: commandDraft(f.cwd, "process.stderr.write('boom\\n'); process.exit(1);"),
		sessionModel,
	});
	{
		const db = new DatabaseSync(statePath);
		try {
			const row = buildDaemonMemberRow({ factory_id: fac.factory_id, added_at: new Date().toISOString() });
			db.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(
				row.factory_id,
				row.added_at,
				row.record_digest,
			);
		} finally {
			db.close();
		}
	}

	// Daemon 1 watches the empty factory and creates its durable run-log sidecar entry.
	const stop1 = await startInProcessDaemon("settle-gap-daemon-1");
	// Release daemon 1's active management cleanly via remove so the test can drive settle_after_commit directly.
	const rmFirst = await sendDaemonRequest(socketPath, { action: "remove", args: [fac.factory_id] });
	assert.equal(rmFirst.ok, false);
	assert.ok(rmFirst.confirmation_required, JSON.stringify(rmFirst));
	const rmDone = await sendDaemonRequest(socketPath, {
		action: "remove",
		args: [fac.factory_id],
		confirmed: true,
		confirmation_digest: rmFirst.confirmation_required.digest,
	});
	assert.equal(rmDone.ok, true, JSON.stringify(rmDone));
	await stop1();

	const sidecarPath = resolveDaemonRunLogPath(statePath);
	assert.equal(existsSync(sidecarPath), true, "durable run-log sidecar must be created on first inspection");

	// Launch and settle the run with a simulated stop at settle_after_commit (between SQLite COMMIT and onInspection).
	const auth = createManagerAuthority({ pi_session_id: "sess-settle-gap" });
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const sub = ops({ action: "submit", factory_id: fac.factory_id, authority: auth, reference: "ref-gap", brief: "Fail at settle gap" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const cmdEntry = launched.manifest.pane_manifest[0]!;
	const cmd = commandFromConfig(t, join(launched.manifest.session_dir, `${cmdEntry.instance_id}.config.json`));
	await cmd.start();
	await cmd.beforeStart();
	await waitFor(() => {
		const view = ops({ action: "inspect", factory_id: fac.factory_id });
		const att = view.attempts.find(a => a.attempt_id === launched.attempt_id);
		return att?.settlement?.execution_settlement.state === "settled";
	}, "command node did not reach settled execution state", 15_000);

	let hitAfterCommit = false;
	const crashingOps = factoryOperations(statePath, f.service, {
		coordinationPath,
		atLaunchCommit: phase => {
			if (phase === "settle_after_commit") {
				hitAfterCommit = true;
				throw new Error("simulated daemon stop after settlement commit");
			}
		},
	});
	const scheduler = createFactoryQueueScheduler({ factory: crashingOps, factoryId: fac.factory_id, authority: auth });
	await assert.rejects(() => scheduler.advance(), /simulated daemon stop after settlement commit/);
	assert.equal(hitAfterCommit, true, "settle_after_commit boundary must have fired");
	revokeManagerAuthority(auth);
	// Re-register as a daemon member so daemon 2 takes over on restart.
	{
		const db = new DatabaseSync(statePath);
		try {
			const row = buildDaemonMemberRow({ factory_id: fac.factory_id, added_at: new Date().toISOString() });
			db.prepare("INSERT OR REPLACE INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(
				row.factory_id,
				row.added_at,
				row.record_digest,
			);
		} finally {
			db.close();
		}
	}

	const afterCommit = ops({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(afterCommit.attempts.find(a => a.attempt_id === launched.attempt_id)?.state, "settled");
	const sidecarBeforeRestart = JSON.parse(readFileSync(sidecarPath, "utf8")) as {
		version: number;
		factories: Record<string, { ended_attempt_ids: string[]; needs_you_attempt_ids: string[] }>;
	};
	assert.equal(
		sidecarBeforeRestart.factories[fac.factory_id]?.ended_attempt_ids.includes(launched.attempt_id),
		false,
		"attempt must not be recorded in sidecar before its ended line is written",
	);

	// Daemon 2 starts and must emit the missing ended: failed line on its first inspection, then persist it.
	const logLines = (text: string) => text.split(/\r?\n/).filter(Boolean);
	const beforeDaemon2 = captured.length;
	const stop2 = await startInProcessDaemon("settle-gap-daemon-2");
	t.after(async () => { await stop2(); });
	await waitFor(
		() => captured.slice(beforeDaemon2).includes(launched.task_id) && captured.slice(beforeDaemon2).includes("ended: failed"),
		`daemon2 did not log unlogged ended run after settle_after_commit stop:\n${captured.slice(beforeDaemon2)}`,
		10_000,
	);
	await new Promise(r => setTimeout(r, 3_600));

	const daemon2Lines = logLines(captured.slice(beforeDaemon2)).filter(line => line.includes(launched.task_id));
	const endedLines2 = daemon2Lines.filter(line => /ended:/.test(line));
	assert.equal(endedLines2.length, 1, `expected exactly 1 ended line from daemon2:\n${daemon2Lines.join("\n")}`);
	assert.match(endedLines2[0]!, /^\[factory-daemon\] \[warning\] /);
	assert.ok(endedLines2[0]!.includes("settle-gap-factory"));
	assert.ok(endedLines2[0]!.includes(fac.factory_id));
	assert.ok(endedLines2[0]!.includes("ref-gap"));
	assert.ok(endedLines2[0]!.includes(sub.input_id));
	assert.match(endedLines2[0]!, /ended:\s*failed\b/);
	assert.equal(
		daemon2Lines.some(line => /Failed run\b/.test(line)),
		false,
		`daemon2 must not also emit duplicate Failed run alert:\n${daemon2Lines.join("\n")}`,
	);
	const sidecarAfterDaemon2 = JSON.parse(readFileSync(sidecarPath, "utf8")) as typeof sidecarBeforeRestart;
	assert.equal(
		sidecarAfterDaemon2.factories[fac.factory_id]?.ended_attempt_ids.includes(launched.attempt_id),
		true,
		"attempt must be durably recorded in sidecar after its ended line is written",
	);

	// Daemon 3 restarts and must not repeat the ended line or Failed run alert.
	await stop2();
	const beforeDaemon3 = captured.length;
	const stop3 = await startInProcessDaemon("settle-gap-daemon-3");
	t.after(async () => { await stop3(); });
	await new Promise(r => setTimeout(r, 3_600));

	const daemon3Lines = logLines(captured.slice(beforeDaemon3)).filter(
		line => line.includes(launched.task_id) && (/ended:/.test(line) || /Failed run\b/.test(line)),
	);
	assert.deepEqual(daemon3Lines, [], `daemon3 must not re-log ended run:\n${captured.slice(beforeDaemon3)}`);
});

test("daemon logs a real exhausted review loop needing a person once across passes, response, and restart", { timeout: 60_000 }, async t => {
	const setup = setupFactoryEnv(t);
	const { f, ops, statePath, stateDir, coordDir, daemonCwd } = setup;
	const { default: bootstrapExt } = await import("../bootstrap.ts");

	const socketPath = join(stateDir, "needs-you-log.sock");
	const prevEnv = {
		PI_FACTORY_DAEMON: process.env.PI_FACTORY_DAEMON,
		PI_FACTORY_DAEMON_PID: process.env.PI_FACTORY_DAEMON_PID,
		PI_FACTORY_DAEMON_SOCKET: process.env.PI_FACTORY_DAEMON_SOCKET,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_COORDINATION_DIR: process.env.PI_FACTORY_COORDINATION_DIR,
		FACTORY_STATE_PATH: process.env.FACTORY_STATE_PATH,
		PI_BOOTSTRAP_HOST: process.env.PI_BOOTSTRAP_HOST,
		PATH: process.env.PATH,
	};
	process.env.PI_FACTORY_DAEMON = "1";
	delete process.env.PI_FACTORY_DAEMON_PID;
	process.env.PI_FACTORY_DAEMON_SOCKET = socketPath;
	process.env.PI_FACTORY_STATE_DIR = stateDir;
	process.env.PI_BOOTSTRAP_STATE_DIR = stateDir;
	process.env.PI_FACTORY_COORDINATION_DIR = coordDir;
	delete process.env.FACTORY_STATE_PATH;
	process.env.PI_BOOTSTRAP_HOST = "hc";
	process.env.PATH = setup.env.PATH;
	t.after(() => {
		for (const [key, value] of Object.entries(prevEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	const origWrite = process.stderr.write.bind(process.stderr);
	let captured = "";
	process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
		captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		return origWrite(chunk as string, ...(rest as []));
	}) as typeof process.stderr.write;
	t.after(() => { process.stderr.write = origWrite; });

	const startInProcessDaemon = async (sessionId: string) => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
		bootstrapExt({
			registerCommand() {},
			registerTool() {},
			on(name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | void) { handlers.set(name, fn); },
			exec() { return Promise.resolve({ code: 0, stdout: "", stderr: "", killed: false }); },
		} as never);
		const baseCtx = {
			cwd: daemonCwd,
			hasUI: false,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
			ui: { notify() {}, setStatus() {}, async confirm() { return false; }, async input() { return undefined; }, async select() { return undefined; }, async editor() { return undefined; } },
		};
		await handlers.get("session_start")!({}, baseCtx);
		return async () => { await handlers.get("session_shutdown")?.({}, baseCtx); };
	};

	const exhaustFac = ops({
		action: "publish",
		name: "needs-you-exhausted",
		draft: {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Exhausted review loop daemon log check",
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{
					node_id: "review",
					persona: "builder",
					sub_task: "Review",
					depends_on: ["build"],
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
				},
			],
		},
		sessionModel,
	});
	const auth = createManagerAuthority({ pi_session_id: "sess-exhaust-log" });
	ops({ action: "resume", factory_id: exhaustFac.factory_id, authority: auth });
	const sub = ops({ action: "submit", factory_id: exhaustFac.factory_id, authority: auth, reference: "ref-exhaust", brief: "Exhaust" });
	const exRun = await ops({ action: "launch", factory_id: exhaustFac.factory_id, authority: auth });
	revokeManagerAuthority(auth);
	{
		const db = new DatabaseSync(statePath);
		try {
			const row = buildDaemonMemberRow({ factory_id: exhaustFac.factory_id, added_at: new Date().toISOString() });
			db.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(
				row.factory_id,
				row.added_at,
				row.record_digest,
			);
		} finally {
			db.close();
		}
	}

	// Start daemon1 while the run is still healthy (not yet exhausted).
	const stop1 = await startInProcessDaemon("needs-you-daemon-1");
	t.after(async () => { await stop1(); });

	// Exhaust the review loop while daemon1 is actively watching.
	const buildEntry = exRun.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const revEntry = exRun.manifest.pane_manifest.find(e => e.node_id === "review")!;
	const buildCfg = readJson<WorkerConfig>(join(exRun.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	const revCfg = readJson<WorkerConfig>(join(exRun.manifest.session_dir, `${revEntry.instance_id}.config.json`));
	const loop = reviewLoopFor(exRun.manifest.review_plan, revEntry.instance_id)!;
	const writeOk = (entry: typeof buildEntry, cfg: WorkerConfig, n: number, ts: string) => {
		const attId = `${entry.instance_id}.${n}`;
		claimOutcome(
			exRun.manifest.session_dir,
			{ run_id: exRun.task_id, node_id: entry.node_id, persona_name: entry.persona_name, instance_id: entry.instance_id, attempt_id: attId },
			"completed",
			ts,
			attId,
		);
		const rec = completionRecord(
			{ ...cfg, attempt_id: attId },
			{ agent_name: entry.persona_name, node_id: entry.node_id, status: "success", summary: `${entry.node_id} ${n}`, detail: `${entry.node_id} ${n}`, ...(entry.node_id === "review" ? { outputs: { verdict: "reject" } } : {}) },
			"not_required",
			ts,
		);
		const file = resultPath(exRun.manifest.session_dir, attId);
		atomicJson(file, rec);
		return { rec, file, attId };
	};
	const handoff = (srcCfg: WorkerConfig, srcComp: ReturnType<typeof writeOk>, dstCfg: WorkerConfig, dstAtt: number, ts: string) => {
		const offer = offerHandoff({ ...srcCfg, attempt_id: srcComp.attId }, srcComp.rec, srcComp.file, ts, undefined, dstCfg.instance_id, srcCfg.instance_id, dstAtt);
		const claimed = claimHandoff({ ...dstCfg, predecessor: srcCfg.instance_id, attempt_id: `${dstCfg.instance_id}.${dstAtt}` }, { outcome: "proceed", offer, input_digest: offer.input_digest, predecessor: srcComp.rec }, `sess-${srcCfg.instance_id}`, ts);
		assert.equal(claimed.outcome, "accepted", JSON.stringify(claimed));
	};
	const b1 = writeOk(buildEntry, buildCfg, 1, "2026-01-01T00:01:00.000Z");
	handoff(buildCfg, b1, revCfg, 1, "2026-01-01T00:01:05.000Z");
	const r1 = writeOk(revEntry, revCfg, 1, "2026-01-01T00:01:30.000Z");
	assert.equal(await reserveRevision(exRun.manifest.session_dir, exRun.task_id, exRun.manifest.review_plan!, loop, 2), undefined);
	handoff(revCfg, r1, buildCfg, 2, "2026-01-01T00:01:35.000Z");
	const b2 = writeOk(buildEntry, buildCfg, 2, "2026-01-01T00:02:00.000Z");
	handoff(buildCfg, b2, revCfg, 2, "2026-01-01T00:02:05.000Z");
	writeOk(revEntry, revCfg, 2, "2026-01-01T00:02:30.000Z");
	finalizeReview(
		exRun.manifest.session_dir,
		exRun.task_id,
		loop,
		2,
		revisionExhaustionReason(loop, "loop_limit"),
		loop.reviewer,
		{ force: true, exhaustedState: "needs_attention" },
	);

	// Wait for daemon1 to log the named needs-you line WHILE the exhaustion request is still open.
	const logLines = (text: string) => text.split(/\r?\n/).filter(Boolean);
	await waitFor(
		() => captured.includes(exRun.task_id) && captured.includes("needs you"),
		`daemon1 did not log needs you for exhausted run ${exRun.task_id}:\n${captured}`,
		15_000,
	);
	// Wait for extra watcher passes before responding.
	await new Promise(r => setTimeout(r, 3_600));

	const checkNoDuplicatesOrFailed = (label: string, text: string) => {
		const lines = logLines(text);
		assert.equal(
			lines.some(line => /Failed run\b|run outcome is failed/i.test(line)),
			false,
			`${label}: must never call needs_attention run a failed run:\n${text}`,
		);
		assert.equal(
			lines.some(line => /run outcome is needs_attention\b/i.test(line)),
			false,
			`${label}: generic run outcome needs_attention alert must be suppressed:\n${text}`,
		);
	};

	const openPhaseText = captured;
	checkNoDuplicatesOrFailed("open phase", openPhaseText);
	const namedNeedsYou1 = logLines(openPhaseText).filter(
		line => line.includes(exRun.task_id) && /\bneeds you\b/.test(line),
	);
	assert.equal(namedNeedsYou1.length, 1, `expected exactly 1 named needs-you line while waiting:\n${openPhaseText}`);
	assert.match(namedNeedsYou1[0]!, /^\[factory-daemon\] \[warning\] /);
	assert.ok(namedNeedsYou1[0]!.includes("needs-you-exhausted"));
	assert.ok(namedNeedsYou1[0]!.includes(exhaustFac.factory_id));
	assert.ok(namedNeedsYou1[0]!.includes("ref-exhaust"));
	assert.ok(namedNeedsYou1[0]!.includes(sub.input_id));
	assert.ok(
		logLines(openPhaseText).some(line => line.includes("Revision escalation") && line.includes("/factory respond")),
		`Revision escalation alert with respond command must be retained:\n${openPhaseText}`,
	);

	// Answer the exhaustion request with takeover through the daemon socket.
	const exhaustReq = ops({ action: "requests", factory_id: exhaustFac.factory_id }).find(r => r.exhaustion)!;
	const beforeRespond = captured.length;
	const firstRespond = await sendDaemonRequest(socketPath, {
		action: "respond",
		args: [exhaustFac.factory_id, exhaustReq.request_id],
		answers: { choice_id: "takeover" },
	});
	assert.equal(firstRespond.ok, false);
	assert.ok(firstRespond.confirmation_required, JSON.stringify(firstRespond));
	const confirmedRespond = await sendDaemonRequest(socketPath, {
		action: "respond",
		args: [exhaustFac.factory_id, exhaustReq.request_id],
		answers: { choice_id: "takeover" },
		confirmed: true,
		confirmation_digest: firstRespond.confirmation_required.digest,
	});
	assert.equal(confirmedRespond.ok, true, JSON.stringify(confirmedRespond));
	await new Promise(r => setTimeout(r, 3_600));

	const afterRespondText = captured.slice(beforeRespond);
	checkNoDuplicatesOrFailed("after respond", afterRespondText);
	assert.deepEqual(
		logLines(afterRespondText).filter(line => line.includes(exRun.task_id) && /\bneeds you\b/i.test(line)),
		[],
		`must not emit another needs-you line after response:\n${afterRespondText}`,
	);

	// Verify durable sidecar recorded needs_you_attempt_ids.
	const sidecar = JSON.parse(readFileSync(resolveDaemonRunLogPath(statePath), "utf8")) as {
		version: number;
		factories: Record<string, { ended_attempt_ids: string[]; needs_you_attempt_ids: string[] }>;
	};
	assert.equal(
		sidecar.factories[exhaustFac.factory_id]?.needs_you_attempt_ids.includes(exRun.attempt_id),
		true,
		"needs_you attempt must be persisted in the daemon run-log sidecar",
	);

	// Restart daemon and wait for watcher passes: must not re-log any needs-you, generic, or failed line.
	await stop1();
	const beforeDaemon2 = captured.length;
	const stop2 = await startInProcessDaemon("needs-you-daemon-2");
	t.after(async () => { await stop2(); });
	await new Promise(r => setTimeout(r, 3_600));

	const afterRestartText = captured.slice(beforeDaemon2);
	checkNoDuplicatesOrFailed("after restart", afterRestartText);
	assert.deepEqual(
		logLines(afterRestartText).filter(line => line.includes(exRun.task_id) && /\bneeds you\b/i.test(line)),
		[],
		`daemon2 must not re-log needs-you line after restart:\n${afterRestartText}`,
	);
});
