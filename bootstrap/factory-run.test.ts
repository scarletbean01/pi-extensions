/**
 * `pi-factory run` at the process seam: a real private manager (wrapped Pi) with scratch state, the fake
 * `hc` on PATH and Command nodes, so no model is called. Only what a user can observe is checked.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { probeCommand, gate } from "./test-harness.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { setupFakeHcOnPath } from "./test-support/fake-hc-path.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PI_FACTORY_BIN = join(REPO_ROOT, "pi-factory");
const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

function commandDraft(projectCwd: string, script: string, extra: Partial<GenerateRequest> = {}): GenerateRequest {
	return {
		project_cwd: projectCwd,
		topology: "graph",
		task: "Run deterministic command node",
		agents: [{ node_id: "check", kind: "command", sub_task: "Execute script", command: process.execPath, args: ["-e", script] }],
		...extra,
	};
}

function setupRun(t: TestContext) {
	const f = serviceFixture(t, ["builder"]);
	const fakeHc = setupFakeHcOnPath(f.root);
	t.after(() => fakeHc.cleanup());
	const stateDir = join(f.root, "state");
	const coordDir = join(f.root, "coord");
	const agentDir = join(f.home, ".pi", "agent");
	const bootstrapStateDir = join(agentDir, "bootstrap-sessions");
	const runCwd = join(f.root, "run-cwd");
	// The private manager's socket directory is made here, so a leftover one is seen and removed with the fixture.
	const tmpDir = join(f.root, "tmp");
	for (const dir of [stateDir, coordDir, agentDir, bootstrapStateDir, runCwd, tmpDir]) mkdirSync(dir, { recursive: true });
	const statePath = join(stateDir, "factories.sqlite");
	const coordinationPath = join(coordDir, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const env: NodeJS.ProcessEnv = {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: f.home,
		XDG_DATA_HOME: join(f.root, "xdg"),
		PI_CODING_AGENT_DIR: agentDir,
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: bootstrapStateDir,
		PI_FACTORY_COORDINATION_DIR: coordDir,
		PI_BOOTSTRAP_HOST: "hc",
		TMPDIR: tmpDir,
	};
	const publish = (name: string, script: string, extra: Partial<GenerateRequest> = {}) =>
		ops({ action: "publish", name, draft: commandDraft(f.cwd, script, extra), sessionModel });
	const brief = join(runCwd, "brief.md");
	writeFileSync(brief, "Run the check\n");
	/** Let a process that then exits take the factory over, as a Pi session or daemon that went away leaves it. */
	const leaveDeadManager = (factoryId: string, action: "resume" | "add") => {
		const module = (path: string) => JSON.stringify(join(REPO_ROOT, path));
		const script = `
			const { createManagerAuthority, factoryOperations } = await import(${module("factory/operations.ts")});
			const { BootstrapService } = await import(${module("bootstrap/lifecycle.ts")});
			const service = new BootstrapService({ exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }), extensionDir: ${JSON.stringify(REPO_ROOT)} });
			const ops = factoryOperations(${JSON.stringify(statePath)}, service, { coordinationPath: ${JSON.stringify(coordinationPath)} });
			const authority = createManagerAuthority({ pi_session_id: "gone" });
			ops({ action: ${JSON.stringify(action)}, factory_id: ${JSON.stringify(factoryId)}, authority });
			ops({ action: "submit", factory_id: ${JSON.stringify(factoryId)}, reference: "left-behind", brief: "left behind", authority });
		`;
		const done = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env, timeout: 30_000 });
		assert.equal(done.status, 0, done.stderr);
	};
	/** Make the Host refuse to start nodes, so that a launch attempt fails before release. */
	const breakLaunches = () => {
		writeFileSync(
			join(fakeHc.binDir, "hc"),
			`#!/bin/sh\n[ "$1" = run ] && { echo 'host cannot start a node' >&2; exit 1; }\nexec ${JSON.stringify(`${fakeHc.executablePath}.real`)} "$@"\n`,
		);
	};
	copyFileSync(fakeHc.executablePath, `${fakeHc.executablePath}.real`);
	chmodSync(`${fakeHc.executablePath}.real`, 0o755);
	/** A Command node that finishes when the gate opens, or when a failed test has already removed the fixture. */
	const gatePath = join(f.root, "gate");
	const gated = `const fs = require("node:fs"); const wait = () => fs.existsSync(${JSON.stringify(gatePath)}) || !fs.existsSync(${JSON.stringify(f.root)}) ? process.exit(0) : setTimeout(wait, 50); wait();`;
	const openGate = () => writeFileSync(gatePath, "");
	/** Start `run` on the gated factory and return once its node is running. `detached` gives the CLI its own process group, as a terminal's job has. */
	const startGatedRun = async (args: string[] = []) => {
		const published = publish("demo", gated);
		const run = startCli(["run", "demo", "--file", brief, "--json", ...args], env, runCwd, 120_000, true);
		await waitFor(() => runCli(["status", "demo", "--json"], env, runCwd), result => JSON.parse(result.stdout).state === "running");
		return { published, run };
	};
	/** Freeze the Command node's runner, so that a cancelled run cannot settle until it is woken. */
	const freezeNode = () => {
		const runner = processesUsing(stateDir).find(line => line.includes("command-runner.ts"));
		assert.ok(runner, "no command runner");
		const pid = Number(runner.split(":")[0]);
		process.kill(pid, "SIGSTOP");
		const wake = () => { try { process.kill(pid, "SIGCONT"); } catch { /* already gone */ } };
		t.after(wake);
		return wake;
	};
	/**
	 * Make the chosen `hc` subcommands hang until the returned function lets them go. Whatever still hangs when the
	 * test ends is killed, so that no process outlives it.
	 */
	const stallHc = (...subcommands: string[]) => {
		const open = join(f.root, "hc-open");
		const matches = subcommands.map(name => `[ "$1" = ${name} ]`).join(" || ");
		writeFileSync(
			join(fakeHc.binDir, "hc"),
			`#!/bin/sh\nif ${matches}; then while [ -d ${JSON.stringify(f.root)} ] && [ ! -e ${JSON.stringify(open)} ]; do sleep 0.1; done; fi\nexec ${JSON.stringify(`${fakeHc.executablePath}.real`)} "$@"\n`,
		);
		t.after(() => {
			for (const line of processesUsing(stateDir)) {
				try { process.kill(Number(line.split(":")[0]), "SIGKILL"); } catch { /* already gone */ }
			}
		});
		return () => writeFileSync(open, "");
	};
	const restoreHc = () => copyFileSync(`${fakeHc.executablePath}.real`, join(fakeHc.binDir, "hc"));
	return { f, ops, env, runCwd, stateDir, statePath, tmpDir, agentDir, brief, publish, leaveDeadManager, breakLaunches, openGate, startGatedRun, freezeNode, stallHc, restoreHc };
}

interface CliResult { status: number | null; stdout: string; stderr: string }

function startCli(args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 60_000, detached = false) {
	const child = spawn(PI_FACTORY_BIN, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], detached });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", chunk => { stdout += chunk.toString(); });
	child.stderr.on("data", chunk => { stderr += chunk.toString(); });
	const done = new Promise<CliResult>((resolveDone, rejectDone) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			rejectDone(new Error(`CLI timed out: pi-factory ${args.join(" ")}\nstdout: ${stdout}\nstderr: ${stderr}`));
		}, timeoutMs);
		child.once("error", error => { clearTimeout(timer); rejectDone(error); });
		child.once("close", status => { clearTimeout(timer); resolveDone({ status, stdout, stderr }); });
	});
	return { child, done, progress: () => stderr };
}

const runCli = (args: string[], env: NodeJS.ProcessEnv, cwd: string) => startCli(args, env, cwd).done;

async function waitFor<T>(observe: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await observe();
		if (done(value)) return;
		if (Date.now() >= deadline) throw new Error(`Timed out, last observed ${JSON.stringify(value)}`);
		await new Promise(resolveWait => setTimeout(resolveWait, 200));
	}
}

/** Processes that still carry this test's state directory, which only processes descended from its CLI calls do. */
function processesUsing(stateDir: string): string[] {
	return readdirSync("/proc").filter(entry => /^\d+$/.test(entry)).flatMap(pid => {
		try {
			if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`PI_FACTORY_STATE_DIR=${stateDir}`)) return [];
			return [`${pid}: ${readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ")}`];
		} catch {
			return [];
		}
	});
}

async function hasPi(t: TestContext, env: NodeJS.ProcessEnv): Promise<boolean> {
	return gate(t, await probeCommand("pi", ["--version"], env));
}

test("pi-factory run returns the succeeded result, then leaves the factory released and nothing running", { timeout: 120_000 }, async t => {
	const { env, runCwd, stateDir, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");

	const result = await runCli(["run", "demo", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(output.factory_id, published.factory_id);
	assert.equal(output.outcome, "succeeded");
	assert.equal(output.input_id, view.queue[0]!.input_id);
	assert.deepEqual(output.run_ids, [view.attempts[0]!.task_id]);
	assert.match(result.stderr, /launched FIFO input/);
	assert.match(result.stderr, /ended: succeeded/);
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold, undefined);
	assert.equal(existsSync(join(stateDir, "daemon.sock")), false);
	assert.equal(existsSync(join(stateDir, "factories.sqlite.daemon.lock")), false);
	assert.deepEqual(processesUsing(stateDir), []);
});

test("pi-factory run exits 5 with the outcome when the run finishes without succeeding", { timeout: 120_000 }, async t => {
	const { env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "process.exit(3)");

	const result = await runCli(["run", "demo", "--file", brief], env, runCwd);

	assert.equal(result.status, 5, result.stderr);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.match(result.stdout, /^Outcome: failed$/m);
	assert.ok(result.stdout.includes(`Input ID: ${view.queue[0]!.input_id}`), result.stdout);
	assert.ok(result.stdout.includes(`Run IDs: ${view.attempts[0]!.task_id}`), result.stdout);
	assert.equal(view.factory.management, "unmanaged");
});

test("pi-factory run waits through an automatic Restart and reports it", { timeout: 150_000 }, async t => {
	const { f, env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const marker = JSON.stringify(join(f.root, "failed-once"));
	const published = publish(
		"demo",
		`const fs = require("node:fs"); if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ""); process.exit(1); }`,
		{ restart: { max_restarts: 1 } },
	);

	const result = await runCli(["run", "demo", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(output.outcome, "succeeded");
	assert.deepEqual(output.run_ids, view.attempts.map(attempt => attempt.task_id));
	assert.equal(output.run_ids.length, 2);
	assert.match(result.stderr, /launched restart 1\/1/);
	assert.match(result.stderr, /ended: failed[\s\S]*ended: succeeded/);
});

test("pi-factory run refuses a factory it must not touch, says why and changes nothing", { timeout: 150_000 }, async t => {
	const { env, runCwd, brief, publish, ops, leaveDeadManager } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const record = (factoryId: string) => {
		const view = ops({ action: "inspect", factory_id: factoryId });
		return {
			management: view.factory.management,
			manager: ops({ action: "publication_target", factory_id: factoryId }),
			stopped: view.stopped,
			queue: view.queue.map(entry => [entry.reference, entry.disposition]),
			attempts: view.attempts.map(attempt => [attempt.attempt_id, attempt.state]),
		};
	};
	const refuses = async (name: string, factoryId: string, reason: RegExp, flags: string[] = []) => {
		const before = record(factoryId);
		const result = await runCli(["run", name, "--file", brief, ...flags], env, runCwd);
		assert.equal(result.status, 1, `${name}: ${result.stderr}`);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, reason);
		assert.deepEqual(record(factoryId), before, name);
	};
	/** Publish, take over in this process, prepare, and optionally hand back. */
	const prepared = async (name: string, prepare: (factoryId: string, authority: ReturnType<typeof createManagerAuthority>) => unknown, handBack = true) => {
		const { factory_id } = publish(name, "console.log('ok')");
		const authority = createManagerAuthority({ pi_session_id: name });
		ops({ action: "resume", factory_id, authority });
		await prepare(factory_id, authority);
		if (handBack) ops({ action: "release", factory_id, authority });
		return factory_id;
	};

	const stopped = await prepared("stopped", (factory_id, authority) => ops({ action: "stop", factory_id, authority }));
	await refuses("stopped", stopped, /it is stopped, and run does not clear the stop fence/);
	const queued = await prepared("queued", (factory_id, authority) => ops({ action: "submit", factory_id, reference: "earlier", brief: "first in line", authority }));
	await refuses("queued", queued, /other inputs are queued: earlier/);
	const live = await prepared("live", () => undefined, false);
	await refuses("live", live, new RegExp(`a live process manages it \\(PID ${process.pid}\\)`));
	await refuses("live", live, /A live manager is never replaced/, ["--takeover"]);
	const dead = publish("dead", "console.log('ok')").factory_id;
	leaveDeadManager(dead, "resume");
	await refuses("dead", dead, /recorded as managed by a process that is gone/);
	const held = await prepared("held", async (factory_id, authority) => {
		const { input_id } = ops({ action: "submit", factory_id, reference: "running", brief: "still running", authority });
		await ops({ action: "launch", factory_id, input_id, authority });
	});
	await refuses("held", held, /capacity is held by run /);
});

test("pi-factory run checks for a worker session and its usage before anything else", async t => {
	const { env, runCwd, brief, publish, ops } = setupRun(t);
	const published = publish("demo", "console.log('ok')");

	const inWorker = await runCli(["run", "demo", "--file", brief], { ...env, PI_BOOTSTRAP_WORKER: "1" }, runCwd);
	assert.equal(inWorker.status, 1);
	assert.match(inWorker.stderr, /Bootstrap worker session/);
	for (const args of [["run"], ["run", "demo", "extra"], ["run", "demo", "--yes"], ["run", "demo", "--reference"], ["run", "demo", "--file="]]) {
		const usage = await runCli(args, env, runCwd);
		assert.equal(usage.status, 2, `${args.join(" ")}: ${usage.stderr}`);
		assert.match(usage.stderr, /pi-factory run <factory>/);
	}
	const unknown = await runCli(["run", "nothing", "--file", brief], env, runCwd);
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /Factory not found: nothing/);
	assert.equal(ops({ action: "inspect", factory_id: published.factory_id }).factory.management, "unmanaged");
});

test("pi-factory run needs the same checkout trust as a launch in Pi, and claims nothing without it", { timeout: 120_000 }, async t => {
	const { f, env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "settings.json"), "{}\n");

	const result = await runCli(["run", "demo", "--file", brief], env, runCwd);

	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /Factory run refused: target checkout .* is not trusted/);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(view.factory.management, "unmanaged");
	assert.deepEqual(view.queue, []);
});

test("pi-factory run takes --reference, and the same reference and brief reach the same input", { timeout: 120_000 }, async t => {
	const { env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	const run = async () => {
		const result = await runCli(["run", "demo", "--file", brief, "--reference", "ticket-7", "--json"], env, runCwd);
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	};

	const first = await run();
	const second = await run();

	assert.equal(first.reference, "ticket-7");
	assert.deepEqual(second, first);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.deepEqual(view.queue.map(entry => entry.reference), ["ticket-7"]);
	assert.equal(view.attempts.length, 1);

	writeFileSync(brief, "Another brief\n");
	const conflicting = await runCli(["run", "demo", "--file", brief, "--reference", "ticket-7"], env, runCwd);
	assert.equal(conflicting.status, 1, conflicting.stderr);
	assert.equal(conflicting.stdout, "");
	assert.match(conflicting.stderr, /already exists with a different brief/);
	const after = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(after.factory.management, "unmanaged");
	assert.equal(after.attempts.length, 1);
});

test("pi-factory run leaves daemon members, the daemon and its factories alone", { timeout: 180_000 }, async t => {
	const { env, runCwd, stateDir, brief, publish, ops, leaveDeadManager } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	const member = publish("member", "console.log('ok')").factory_id;
	leaveDeadManager(member, "add");
	const managerOf = (factoryId: string) => ops({ action: "publication_target", factory_id: factoryId });
	const before = managerOf(member);

	const alone = await runCli(["run", "demo", "--file", brief], env, runCwd);

	assert.equal(alone.status, 0, alone.stderr);
	assert.deepEqual(managerOf(member), before);
	assert.equal(ops({ action: "inspect", factory_id: member }).attempts.length, 0);
	assert.doesNotMatch(alone.stderr, /Took over/);

	const serve = startCli(["serve"], env, runCwd, 150_000);
	t.after(async () => { serve.child.kill("SIGTERM"); await serve.done; });
	await waitFor(() => runCli(["status"], env, runCwd), result => /Daemon: running/.test(result.stdout));

	// The daemon has now taken over its member, so run must not; it still runs a factory the daemon does not manage.
	const managed = await runCli(["run", "member", "--file", brief], env, runCwd);
	assert.equal(managed.status, 1, managed.stderr);
	assert.match(managed.stderr, /the Factory daemon manages it\. Submit with `pi-factory submit/);
	// Its left-behind input works on the same checkout; wait for the daemon to finish it.
	await waitFor(async () => ops({ action: "inspect", factory_id: member }).queue[0]!.disposition, disposition => disposition === "settled");
	const beside = await runCli(["run", published.factory_id, "--file", brief], env, runCwd);
	assert.equal(beside.status, 0, beside.stderr);
	assert.equal(serve.child.exitCode, null);
	assert.equal(existsSync(join(stateDir, "daemon.sock")), true);
	assert.match((await runCli(["status"], env, runCwd)).stdout, /Daemon: running/);
});

test("pi-factory status does not advise starting a daemon for a factory while run manages it", { timeout: 150_000 }, async t => {
	const { f, env, runCwd, brief, publish } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const gatePath = join(f.root, "gate");
	// The node finishes when the gate opens, or when a failed test has already removed the fixture.
	publish("demo", `const fs = require("node:fs"); const wait = () => fs.existsSync(${JSON.stringify(gatePath)}) || !fs.existsSync(${JSON.stringify(f.root)}) ? process.exit(0) : setTimeout(wait, 50); wait();`);
	const advice = /To install the service|To start it/;
	const statuses = async () => Promise.all([["status"], ["status", "demo"]].map(async args => (await runCli(args, env, runCwd)).stdout));
	for (const stdout of await statuses()) assert.match(stdout, advice);

	const run = startCli(["run", "demo", "--file", brief], env, runCwd, 120_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(() => runCli(["status", "demo", "--json"], env, runCwd), result => JSON.parse(result.stdout).state === "running");
	for (const stdout of await statuses()) {
		assert.match(stdout, /Daemon: down/);
		assert.doesNotMatch(stdout, advice);
	}

	writeFileSync(gatePath, "");
	const result = await run.done;
	assert.equal(result.status, 0, result.stderr);
	for (const stdout of await statuses()) assert.match(stdout, advice);
});

test("pi-factory status does not point a failed launch of a running run at the daemon", { timeout: 150_000 }, async t => {
	const { env, runCwd, stateDir, brief, publish, breakLaunches } = setupRun(t);
	if (!await hasPi(t, env)) return;
	publish("demo", "console.log('ok')");
	breakLaunches();

	const run = startCli(["run", "demo", "--file", brief], env, runCwd, 120_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(() => runCli(["status", "demo"], env, runCwd), result => /pi-factory run manages this factory/.test(result.stdout));
	const { stdout } = await runCli(["status", "demo"], env, runCwd);
	assert.doesNotMatch(stdout, /pi-factory serve|To install the service|To start it/);

	// The private manager must not outlive a run that is killed.
	run.child.kill("SIGTERM");
	await run.done;
	await waitFor(async () => processesUsing(stateDir).filter(line => line.includes("--mode rpc")), left => left.length === 0, 20_000);
});

const socketDirectories = (tmpDir: string) => readdirSync(tmpDir).filter(entry => entry.startsWith("pi-run-"));

/** What the terminal does on Ctrl-C: interrupt the foreground process group. */
const pressCtrlC = (run: ReturnType<typeof startCli>) => process.kill(-run.child.pid!, "SIGINT");

test("pi-factory run cancels the run on the first Ctrl-C, waits for it to settle and releases the factory", { timeout: 150_000 }, async t => {
	const { env, stateDir, tmpDir, ops, startGatedRun } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const { published, run } = await startGatedRun();
	t.after(() => { run.child.kill("SIGKILL"); });

	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 5, result.stderr);
	assert.equal(JSON.parse(result.stdout).outcome, "cancelled");
	assert.match(result.stderr, /Press Ctrl-C again/);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold, undefined);
	assert.deepEqual(processesUsing(stateDir), []);
	assert.deepEqual(socketDirectories(tmpDir), []);
});

const privateManagers = (stateDir: string) => processesUsing(stateDir).filter(line => !line.includes("command-runner.ts") && !line.includes("fake-hc-bin"));

test("pi-factory run releases the factory and exits at once on a second Ctrl-C, saying what is still running", { timeout: 180_000 }, async t => {
	const { env, runCwd, stateDir, tmpDir, brief, ops, startGatedRun, freezeNode } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const { published, run } = await startGatedRun(["--reference", "ticket-13"]);
	t.after(() => { run.child.kill("SIGKILL"); });
	const wake = freezeNode();

	pressCtrlC(run);
	await waitFor(async () => run.progress(), stderr => /Cancellation recorded/.test(stderr));
	assert.equal(run.child.exitCode, null, "run must wait for the cancelled run to settle");
	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 7, result.stderr);
	assert.equal(result.stdout, "");
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.ok(result.stderr.includes(`Still running: run ${view.attempts[0]!.task_id} of input ${view.queue[0]!.input_id}`), result.stderr);
	assert.match(result.stderr, /--reference ticket-13/);
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold?.task_id, view.attempts[0]!.task_id);
	assert.deepEqual(privateManagers(stateDir), []);
	assert.deepEqual(socketDirectories(tmpDir), []);

	// The same reference and brief reach the same input, whose run still holds capacity.
	wake();
	const again = await runCli(["run", "demo", "--file", brief, "--reference", "ticket-13", "--json"], env, runCwd);
	assert.equal(again.status, 5, again.stderr);
	assert.equal(JSON.parse(again.stdout).outcome, "cancelled");
	const after = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(after.queue.length, 1);
	assert.equal(after.attempts.length, 1);
	assert.equal(after.factory.management, "unmanaged");
	assert.equal(after.capacity.blocking_hold, undefined);
});

for (const signal of ["SIGTERM", "SIGHUP"] as const) {
	test(`pi-factory run releases the factory and leaves no private manager on ${signal}`, { timeout: 150_000 }, async t => {
		const { env, stateDir, tmpDir, ops, startGatedRun } = setupRun(t);
		if (!await hasPi(t, env)) return;
		const { published, run } = await startGatedRun();
		t.after(() => { run.child.kill("SIGKILL"); });

		// A closed terminal takes the output with it, so nothing run writes on its way out can arrive.
		if (signal === "SIGHUP") { run.child.stdout.destroy(); run.child.stderr.destroy(); }
		process.kill(-run.child.pid!, signal);
		const result = await run.done;

		assert.equal(result.status, 7, result.stderr);
		if (signal === "SIGTERM") assert.match(result.stderr, /Still running: run [\s\S]*It was not cancelled\./);
		const view = ops({ action: "inspect", factory_id: published.factory_id });
		assert.equal(view.factory.management, "unmanaged");
		assert.equal(view.capacity.blocking_hold?.task_id, view.attempts[0]!.task_id);
		assert.deepEqual(privateManagers(stateDir), []);
		assert.deepEqual(socketDirectories(tmpDir), []);
	});
}

test("pi-factory run claims nothing when interrupted before the input is accepted", { timeout: 120_000 }, async t => {
	const { f, env, runCwd, stateDir, tmpDir, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");

	// A private manager that never gets ready keeps `run` before the claim.
	const binDir = join(f.root, "stuck-bin");
	mkdirSync(binDir);
	writeFileSync(join(binDir, "pi"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
	const run = startCli(["run", "demo", "--file", brief], { ...env, PATH: `${binDir}:${env.PATH}` }, runCwd, 60_000, true);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(async () => socketDirectories(tmpDir), directories => directories.length === 1);
	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /nothing was started/);
	assert.equal(ops({ action: "inspect", factory_id: published.factory_id }).factory.management, "unmanaged");
	assert.deepEqual(processesUsing(stateDir), []);
	assert.deepEqual(socketDirectories(tmpDir), []);
});

test("pi-factory run after a hard kill takes the dead manager over only with --takeover, and reaches the same input", { timeout: 180_000 }, async t => {
	const { env, runCwd, stateDir, brief, ops, openGate, startGatedRun } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const { published, run } = await startGatedRun(["--reference", "ticket-13"]);
	const inspect = () => ops({ action: "inspect", factory_id: published.factory_id });
	const input = inspect().queue[0]!.input_id;
	run.child.kill("SIGKILL");
	await run.done;
	await waitFor(async () => privateManagers(stateDir), left => left.length === 0, 20_000);
	const args = ["run", "demo", "--file", brief, "--reference", "ticket-13", "--json"];
	const managerBefore = ops({ action: "publication_target", factory_id: published.factory_id });

	const refused = await runCli(args, env, runCwd);

	assert.equal(refused.status, 1, refused.stderr);
	assert.match(refused.stderr, /process that is gone .*--takeover/);
	assert.deepEqual(ops({ action: "publication_target", factory_id: published.factory_id }), managerBefore);

	const again = startCli([...args, "--takeover"], env, runCwd, 120_000);
	t.after(() => { again.child.kill("SIGKILL"); });
	await waitFor(async () => again.progress(), stderr => /Accepted input/.test(stderr));
	openGate();
	const result = await again.done;

	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).input_id, input);
	assert.equal(inspect().queue.length, 1);
	assert.equal(inspect().attempts.length, 1);
	assert.equal(inspect().factory.management, "unmanaged");
	assert.equal(inspect().capacity.blocking_hold, undefined);
});

test("pi-factory run discards on Ctrl-C an input whose launch cannot start", { timeout: 150_000 }, async t => {
	const { env, runCwd, brief, publish, ops, breakLaunches } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	breakLaunches();
	const run = startCli(["run", "demo", "--file", brief, "--json"], env, runCwd, 120_000, true);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(async () => run.progress(), stderr => /automatic advance failed/.test(stderr));

	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 5, result.stderr);
	assert.equal(JSON.parse(result.stdout).outcome, "discarded");
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold, undefined);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	const what = signal === "SIGINT" ? "a second Ctrl-C" : signal;
	test(`pi-factory run does not wait for an ended run's terminals to close after ${what}`, { timeout: 150_000 }, async t => {
		const { env, stateDir, tmpDir, ops, openGate, startGatedRun, stallHc } = setupRun(t);
		if (!await hasPi(t, env)) return;
		const { published, run } = await startGatedRun();
		t.after(() => { run.child.kill("SIGKILL"); });
		const inspect = () => ops({ action: "inspect", factory_id: published.factory_id });
		const letHcGo = stallHc("kill", "rm");
		openGate();
		await waitFor(async () => inspect().queue[0]!.disposition, disposition => disposition === "settled");

		if (signal === "SIGINT") {
			pressCtrlC(run);
			await waitFor(async () => run.progress(), stderr => /Press Ctrl-C again/.test(stderr));
		}
		const asked = Date.now();
		process.kill(-run.child.pid!, signal);
		const result = await run.done;

		// One stalled `hc` call alone holds the closing passes for 15 s.
		assert.ok(Date.now() - asked < 10_000, `took ${Date.now() - asked} ms\n${result.stderr}`);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout).outcome, "succeeded");
		assert.match(result.stderr, /without waiting for the ended run's terminals to close/);
		assert.doesNotMatch(result.stderr, /Could not release/);
		assert.equal(inspect().factory.management, "unmanaged");
		assert.equal(inspect().capacity.blocking_hold, undefined);
		assert.deepEqual(processesUsing(stateDir).filter(line => /^\d+: pi\b/.test(line)), []);
		assert.deepEqual(socketDirectories(tmpDir), []);
		letHcGo();
	});
}

for (const launch of ["a launch that failed", "a launch still starting"] as const) {
	test(`pi-factory run does not report anything as running when it leaves ${launch}`, { timeout: 150_000 }, async t => {
		const { env, runCwd, brief, publish, ops, breakLaunches, stallHc, restoreHc } = setupRun(t);
		if (!await hasPi(t, env)) return;
		const published = publish("demo", "console.log('ok')");
		const inspect = () => ops({ action: "inspect", factory_id: published.factory_id });
		if (launch === "a launch that failed") breakLaunches();
		else stallHc("run");
		const args = ["run", "demo", "--file", brief, "--reference", "ticket-13", "--json"];
		const run = startCli(args, env, runCwd, 120_000, true);
		t.after(() => { run.child.kill("SIGKILL"); });
		if (launch === "a launch that failed") await waitFor(async () => run.progress(), stderr => /automatic advance failed/.test(stderr));
		else await waitFor(async () => inspect().capacity.blocking_hold?.state, state => state === "reserved");

		process.kill(-run.child.pid!, "SIGTERM");
		const result = await run.done;

		assert.equal(result.status, 7, result.stderr);
		const hold = inspect().capacity.blocking_hold!;
		assert.doesNotMatch(result.stderr, /Still running|keep running|To wait for it again/);
		assert.ok(result.stderr.includes(`The launch of run ${hold.task_id} was not released`), result.stderr);
		assert.match(result.stderr, /capacity stays held/);
		assert.ok(result.stderr.includes(`pi-factory retry ${published.factory_id} ${hold.input_id} ${hold.attempt_id}`), result.stderr);
		assert.match(result.stderr, /--reference ticket-13 and press Ctrl-C/);

		// The advice to discard leads somewhere.
		restoreHc();
		const again = startCli(args, env, runCwd, 120_000, true);
		t.after(() => { again.child.kill("SIGKILL"); });
		await waitFor(async () => again.progress(), stderr => /Accepted input/.test(stderr));
		pressCtrlC(again);
		const discarded = await again.done;
		assert.equal(discarded.status, 5, discarded.stderr);
		assert.equal(JSON.parse(discarded.stdout).outcome, "discarded");
		assert.equal(inspect().capacity.blocking_hold, undefined);
	});
}
