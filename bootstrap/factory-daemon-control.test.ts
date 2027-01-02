import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { buildDaemonMemberRow, FACTORY_STORAGE_VERSION } from "./factory-records.ts";
import { createManagerAuthority, factoryOperations, listDaemonMembersForTakeover, revokeManagerAuthority } from "../factory/operations.ts";
import { readFactoryStatusDetail, readFactoryStatusList } from "../factory/status.ts";
import { createViewerReader } from "../factory/viewer/server.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { setupFakeHcOnPath } from "./test-support/fake-hc-path.ts";
import { gate, probeCommand } from "./test-harness.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PI_FACTORY_BIN = join(REPO_ROOT, "pi-factory");
const BOOTSTRAP_EXT = join(REPO_ROOT, "bootstrap.ts");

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

function runCli(args: string[], env: NodeJS.ProcessEnv, options: { cwd?: string; input?: string | Buffer; timeout?: number } = {}) {
	return spawnSync(PI_FACTORY_BIN, args, {
		encoding: "utf8",
		env,
		cwd: options.cwd,
		input: options.input,
		timeout: options.timeout ?? 30_000,
	});
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out: ${message}`);
		await new Promise(r => setTimeout(r, 30));
	}
}

async function startDaemon(
	t: TestContext,
	env: NodeJS.ProcessEnv,
	cwd: string,
): Promise<{ child: ChildProcess; socketPath: string; stdout: () => string; stderr: () => string; stop: () => Promise<void> }> {
	const stateDir = env.PI_FACTORY_STATE_DIR!;
	const socketPath = env.PI_FACTORY_DAEMON_SOCKET ?? join(stateDir, "daemon.sock");
	let stdout = "";
	let stderr = "";
	const child = spawn(PI_FACTORY_BIN, ["serve"], {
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

test("daemon mode opens a user-only control socket and status reports daemon running/down", { timeout: 60_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-ctrl-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = makeDaemonEnv(root);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });

	// Before daemon starts, status reports down.
	const downText = runCli(["status"], env);
	assert.equal(downText.status, 0, `stderr: ${downText.stderr}`);
	assert.match(downText.stdout, /Daemon:\s*down/i);
	const downJson = JSON.parse(runCli(["status", "--json"], env).stdout) as { daemon?: { running: boolean; socket_path: string } };
	assert.equal(downJson.daemon?.running, false);

	// A normal (non-daemon) Pi RPC session must NOT open the control socket.
	const normalPi = spawn("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files",
		"--offline", "--no-session", "--mode", "rpc", "-e", BOOTSTRAP_EXT,
	], { cwd: checkout, env, stdio: ["pipe", "pipe", "pipe"] });
	t.after(() => { try { normalPi.kill("SIGTERM"); } catch { /* ignore */ } });
	await new Promise(r => setTimeout(r, 1_500));
	assert.equal(existsSync(join(env.PI_FACTORY_STATE_DIR!, "daemon.sock")), false, "non-daemon Pi must not open control socket");
	normalPi.kill("SIGTERM");
	await new Promise<void>(r => normalPi.once("exit", () => r()));

	// Start real daemon via pi-factory serve.
	const daemon = await startDaemon(t, env, checkout);
	const st = lstatSync(daemon.socketPath);
	assert.ok(st.isSocket(), "control path must be a Unix domain socket");
	assert.equal(st.mode & 0o077, 0, `control socket must be user-only (mode ${(st.mode & 0o777).toString(8)})`);

	const upText = runCli(["status"], env);
	assert.equal(upText.status, 0, `stderr: ${upText.stderr}`);
	assert.match(upText.stdout, /Daemon:\s*running/i);
	const upJson = JSON.parse(runCli(["status", "--json"], env).stdout) as { daemon?: { running: boolean; pid?: number; socket_path: string } };
	assert.equal(upJson.daemon?.running, true);
	assert.equal(typeof upJson.daemon?.pid, "number");
	assert.equal(upJson.daemon?.socket_path, daemon.socketPath);
	assert.equal(upJson.daemon?.running && upJson.daemon.pid! > 0, true);

	const viewerStatus = runCli(["viewer", "status"], env);
	assert.equal(viewerStatus.status, 0, `stderr: ${viewerStatus.stderr}`);
	assert.match(viewerStatus.stdout, /No Factory Viewer is running/);
	assert.equal(existsSync(join(env.PI_CODING_AGENT_DIR!, "factory-viewer.json")), false, "serve must not start a viewer");

	await daemon.stop();
	const afterStop = JSON.parse(runCli(["status", "--json"], env).stdout) as { daemon?: { running: boolean } };
	assert.equal(afterStop.daemon?.running, false);
});

import { DatabaseSync } from "node:sqlite";
import { buildStateRow } from "./factory-records.ts";
import { sendDaemonRequest } from "../factory/daemon.ts";

function runCliAsync(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolveDone, rejectDone) => {
		const child = spawn(PI_FACTORY_BIN, args, { env, stdio: ["ignore", "pipe", "pipe"] });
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
	});
}

function commandDraft(projectCwd: string): GenerateRequest {
	return {
		project_cwd: projectCwd,
		topology: "graph",
		task: "Run deterministic command",
		agents: [
			{
				node_id: "check",
				kind: "command",
				sub_task: "Echo ok",
				command: process.execPath,
				args: ["-e", "console.log('ok')"],
			},
		],
	};
}

function makeFactorySetup(t: TestContext, opts: { stopped?: boolean; untrustedProtected?: boolean } = {}) {
	const f = serviceFixture(t, ["builder"]);
	const stateDir = join(f.root, "state");
	const coordDir = join(f.root, "coord");
	const agentDir = join(f.home, ".pi", "agent");
	const bootstrapStateDir = join(agentDir, "bootstrap-sessions");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(coordDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(bootstrapStateDir, { recursive: true });

	const statePath = join(stateDir, "factories.sqlite");
	const coordinationPath = join(coordDir, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const published = ops({ action: "publish", name: "cmd-factory", draft: commandDraft(f.cwd), sessionModel });

	if (opts.stopped) {
		const auth = createManagerAuthority({ pi_session_id: "seed-stop" });
		ops({ action: "resume", factory_id: published.factory_id, authority: auth });
		ops({ action: "stop", factory_id: published.factory_id, authority: auth });
		// Clear manager row and reset established state so the factory is unmanaged AND stopped
		// (preserving factory_controls.stopped = 1, matching post-remove state).
		const db = new DatabaseSync(statePath);
		try {
			db.prepare("DELETE FROM factory_managers WHERE factory_id = ?").run(published.factory_id);
			const state = buildStateRow(published.factory_id, 0, 0);
			db.prepare("UPDATE factory_state SET established = ?, last_input_position = ?, record_digest = ? WHERE factory_id = ?")
				.run(state.established, state.last_input_position, state.record_digest, published.factory_id);
		} finally {
			db.close();
		}
		revokeManagerAuthority(auth);
	}

	if (opts.untrustedProtected) {
		mkdirSync(join(f.cwd, ".pi"), { recursive: true });
		writeFileSync(join(f.cwd, ".pi", "settings.json"), "{}\n");
	}

	const daemonCwd = join(f.root, "daemon-cwd");
	mkdirSync(daemonCwd, { recursive: true });

	const env = makeDaemonEnv(f.root, {
		HOME: f.home,
		XDG_DATA_HOME: join(f.root, "xdg"),
		PI_CODING_AGENT_DIR: agentDir,
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: bootstrapStateDir,
		PI_FACTORY_COORDINATION_DIR: coordDir,
	});
	return { f, ops, published, statePath, coordinationPath, env, daemonCwd };
}

function runCliInPty(args: string[], env: NodeJS.ProcessEnv, input: string) {
	const py = [
		"import os, pty, select, subprocess, sys, time",
		"master, slave = pty.openpty()",
		"cmd = json_args",
		"proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)",
		"os.close(slave)",
		"out = bytearray()",
		"sent = False",
		"deadline = time.time() + 20",
		"while time.time() < deadline:",
		"    r, _, _ = select.select([master], [], [], 0.1)",
		"    if r:",
		"        try:",
		"            chunk = os.read(master, 4096)",
		"        except OSError:",
		"            break",
		"        if not chunk:",
		"            break",
		"        out.extend(chunk)",
		"        if not sent and b'Proceed? [y/N]' in out:",
		"            os.write(master, sys.argv[1].encode())",
		"            sent = True",
		"    elif proc.poll() is not None:",
		"        break",
		"proc.wait(timeout=5)",
		"os.close(master)",
		"sys.stdout.buffer.write(out)",
		"sys.exit(proc.returncode)",
	].join("\n").replace("json_args", JSON.stringify([PI_FACTORY_BIN, ...args]));
	return spawnSync("python3", ["-c", py, input], {
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
}

test("pi-factory add manages an unmanaged factory, persists membership, requires confirmation, and supports TTY prompt", { timeout: 90_000 }, async t => {
	const { published, statePath, env, daemonCwd } = makeFactorySetup(t);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const daemon = await startDaemon(t, env, daemonCwd);

	// Second daemon on the same state directory must refuse to start.
	const second = runCli(["serve"], env, { cwd: daemonCwd, timeout: 10_000 });
	assert.notEqual(second.status, 0);
	assert.match(second.stderr, /already running|already holds|already listening/i);

	// Non-TTY without --yes fails non-zero and prints confirmation facts (without acting).
	const noYes = runCli(["add", "cmd-factory"], env);
	assert.equal(noYes.status, 2, `stderr: ${noYes.stderr}`);
	assert.match(noYes.stderr, /Add factory to daemon\?/);
	assert.match(noYes.stderr, new RegExp(published.factory_id));
	assert.match(noYes.stderr, /v1/);
	assert.match(noYes.stderr, /--yes/);

	const stillUnmanaged = JSON.parse(runCli(["status", "cmd-factory", "--json"], env).stdout) as { factory: { management: string } };
	assert.equal(stillUnmanaged.factory.management, "unmanaged");

	// Interactive TTY declining cancels without modifying state.
	const declined = runCliInPty(["add", "cmd-factory"], env, "n\n");
	assert.notEqual(declined.status, 0);
	assert.match(declined.stdout, /Add factory to daemon\?/);
	assert.match(declined.stdout, new RegExp(published.factory_id));
	assert.match(declined.stdout, /Cancelled; nothing changed/i);
	const afterDecline = JSON.parse(runCli(["status", "cmd-factory", "--json"], env).stdout) as { factory: { management: string } };
	assert.equal(afterDecline.factory.management, "unmanaged");

	// Interactive TTY accepting adds the factory and remembers membership in v18 DB.
	const accepted = runCliInPty(["add", "cmd-factory"], env, "y\n");
	assert.equal(accepted.status, 0, `pty output:\n${accepted.stdout}`);
	assert.match(accepted.stdout, /"added":\s*true/);

	const afterAddJson = JSON.parse(runCli(["status", "cmd-factory", "--json"], env).stdout) as {
		daemon: { running: boolean };
		factory: { management: string; stopped: boolean | null };
	};
	assert.equal(afterAddJson.daemon.running, true);
	assert.equal(afterAddJson.factory.management, "managed");
	assert.equal(afterAddJson.factory.stopped, false);

	const afterAddText = runCli(["status"], env);
	assert.equal(afterAddText.status, 0);
	assert.match(afterAddText.stdout, /Daemon:\s*running/i);
	assert.match(afterAddText.stdout, /cmd-factory v1 +idle$/m);
	assert.doesNotMatch(afterAddText.stdout, /unmanaged/);

	// Verify durable daemon membership row in SQLite.
	const db = new DatabaseSync(statePath, { readOnly: true });
	try {
		const ver = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
		assert.equal(ver, 20);
		const member = db.prepare("SELECT factory_id FROM factory_daemon_members WHERE factory_id = ?").get(published.factory_id) as { factory_id: string } | undefined;
		assert.equal(member?.factory_id, published.factory_id);
	} finally {
		db.close();
	}

	await daemon.stop();
});

test("pi-factory add preserves a stopped factory and refuses a live Pi manager", { timeout: 90_000 }, async t => {
	const stoppedSetup = makeFactorySetup(t, { stopped: true });
	if (!gate(t, await probeCommand("pi", ["--version"], stoppedSetup.env))) return;

	const daemon = await startDaemon(t, stoppedSetup.env, stoppedSetup.daemonCwd);

	// Confirmation facts mention stopped state.
	const noYes = runCli(["add", "cmd-factory"], stoppedSetup.env);
	assert.equal(noYes.status, 2);
	assert.match(noYes.stderr, /currently stopped/i);

	const addRes = runCli(["add", "cmd-factory", "--yes"], stoppedSetup.env);
	assert.equal(addRes.status, 0, `stderr: ${addRes.stderr}`);
	const parsedAdd = JSON.parse(addRes.stdout) as { added: boolean; stopped: boolean; factory: { management: string } };
	assert.equal(parsedAdd.added, true);
	assert.equal(parsedAdd.stopped, true);
	assert.equal(parsedAdd.factory.management, "managed");

	const statusJson = JSON.parse(runCli(["status", "cmd-factory", "--json"], stoppedSetup.env).stdout) as {
		factory: { management: string; stopped: boolean | null };
	};
	assert.equal(statusJson.factory.management, "managed");
	assert.equal(statusJson.factory.stopped, true);
	assert.match(runCli(["status"], stoppedSetup.env).stdout, /cmd-factory v1 +blocked · stopped$/m);

	// Separate live process claims management of a second factory.
	const liveFactory = stoppedSetup.ops({ action: "publish", name: "live-managed", draft: commandDraft(stoppedSetup.f.cwd), sessionModel });
	const holderPath = join(stoppedSetup.f.root, "live-manager-holder.ts");
	writeFileSync(holderPath, `
import { createManagerAuthority } from ${JSON.stringify(join(REPO_ROOT, "factory/authority.ts"))};
import { resumeFactory } from ${JSON.stringify(join(REPO_ROOT, "factory/management.ts"))};
const auth = createManagerAuthority({ pi_session_id: "live-pi-session" });
resumeFactory({
  path: ${JSON.stringify(stoppedSetup.statePath)},
  coordPath: ${JSON.stringify(stoppedSetup.coordinationPath)},
  bootstrap: { prepareDefinition: () => { throw new Error("unused"); } },
}, { action: "resume", factory_id: ${JSON.stringify(liveFactory.factory_id)}, authority: auth });
console.log("READY");
setInterval(() => {}, 1000);
`);
	const holder = spawn(process.execPath, [holderPath], { stdio: ["ignore", "pipe", "pipe"] });
	let holderReady = "";
	let holderErr = "";
	holder.stdout.on("data", d => { holderReady += d.toString(); });
	holder.stderr.on("data", d => { holderErr += d.toString(); });
	t.after(() => { try { holder.kill("SIGKILL"); } catch { /* already gone */ } });
	await waitFor(() => holderReady.includes("READY") || holder.exitCode !== null, `holder failed: ${holderErr}`);
	assert.equal(holder.exitCode, null, `holder exited early: ${holderErr}`);

	const refusedLive = runCli(["add", "live-managed", "--yes"], stoppedSetup.env);
	assert.notEqual(refusedLive.status, 0);
	assert.match(refusedLive.stderr, /currently managed by live Pi session/i);

	holder.kill("SIGKILL");
	await new Promise<void>(r => holder.once("exit", () => r()));

	// After the live manager exits, add replaces the proven-dead previous manager atomically:
	// preflight mentions replacement (without modifying DB bytes), and --yes succeeds.
	const preDeadBytes = readFileSync(stoppedSetup.statePath);
	const preDeadNoYes = runCli(["add", "live-managed"], stoppedSetup.env);
	assert.equal(preDeadNoYes.status, 2, `stderr: ${preDeadNoYes.stderr}`);
	assert.match(preDeadNoYes.stderr, /replaces the dead previous manager/i);
	assert.deepEqual(readFileSync(stoppedSetup.statePath), preDeadBytes, "pre-confirmation add must not modify DB");

	const tookOverLive = runCli(["add", "live-managed", "--yes"], stoppedSetup.env);
	assert.equal(tookOverLive.status, 0, `stderr: ${tookOverLive.stderr}`);
	const tookOverParsed = JSON.parse(tookOverLive.stdout) as {
		added: boolean;
		already_managed: boolean;
		stopped: boolean;
		replaced_manager_incarnation_id?: string;
	};
	assert.equal(tookOverParsed.added, true);
	assert.equal(tookOverParsed.already_managed, false);
	assert.equal(tookOverParsed.stopped, false);
	assert.ok(tookOverParsed.replaced_manager_incarnation_id, "must report replaced dead manager incarnation");

	// Dead manager on a STOPPED factory is also replaced while preserving stopped: true.
	const deadStopped = stoppedSetup.ops({ action: "publish", name: "dead-stopped", draft: commandDraft(stoppedSetup.f.cwd), sessionModel });
	const stoppedHolderPath = join(stoppedSetup.f.root, "dead-stopped-holder.ts");
	writeFileSync(stoppedHolderPath, `
import { createManagerAuthority } from ${JSON.stringify(join(REPO_ROOT, "factory/authority.ts"))};
import { resumeFactory, stopFactory } from ${JSON.stringify(join(REPO_ROOT, "factory/management.ts"))};
const auth = createManagerAuthority({ pi_session_id: "dead-stopped-session" });
resumeFactory({
  path: ${JSON.stringify(stoppedSetup.statePath)},
  coordPath: ${JSON.stringify(stoppedSetup.coordinationPath)},
  bootstrap: { prepareDefinition: () => { throw new Error("unused"); } },
}, { action: "resume", factory_id: ${JSON.stringify(deadStopped.factory_id)}, authority: auth });
stopFactory({ path: ${JSON.stringify(stoppedSetup.statePath)} }, { action: "stop", factory_id: ${JSON.stringify(deadStopped.factory_id)}, authority: auth });
`);
	const stoppedHolder = spawnSync(process.execPath, [stoppedHolderPath], { encoding: "utf8", timeout: 15_000 });
	assert.equal(stoppedHolder.status, 0, `stoppedHolder stderr: ${stoppedHolder.stderr}`);

	const preDeadStopped = runCli(["add", "dead-stopped"], stoppedSetup.env);
	assert.equal(preDeadStopped.status, 2);
	assert.match(preDeadStopped.stderr, /replaces the dead previous manager/i);
	assert.match(preDeadStopped.stderr, /currently stopped/i);

	const tookOverStopped = runCli(["add", "dead-stopped", "--yes"], stoppedSetup.env);
	assert.equal(tookOverStopped.status, 0, `stderr: ${tookOverStopped.stderr}`);
	const parsedDeadStopped = JSON.parse(tookOverStopped.stdout) as {
		added: boolean;
		stopped: boolean;
		replaced_manager_incarnation_id?: string;
	};
	assert.equal(parsedDeadStopped.added, true);
	assert.equal(parsedDeadStopped.stopped, true);
	assert.ok(parsedDeadStopped.replaced_manager_incarnation_id);
	const deadStoppedStatus = JSON.parse(runCli(["status", "dead-stopped", "--json"], stoppedSetup.env).stdout) as {
		factory: { management: string; stopped: boolean | null };
	};
	assert.equal(deadStoppedStatus.factory.management, "managed");
	assert.equal(deadStoppedStatus.factory.stopped, true);

	// Active dead-manager factory with a queued input warns that the daemon will begin launching
	// the queued input (and never says "remains stopped").
	const deadQueued = stoppedSetup.ops({ action: "publish", name: "dead-queued", draft: commandDraft(stoppedSetup.f.cwd), sessionModel });
	const queuedHolderPath = join(stoppedSetup.f.root, "dead-queued-holder.ts");
	writeFileSync(queuedHolderPath, `
import { createManagerAuthority } from ${JSON.stringify(join(REPO_ROOT, "factory/authority.ts"))};
import { resumeFactory } from ${JSON.stringify(join(REPO_ROOT, "factory/management.ts"))};
import { submitInput } from ${JSON.stringify(join(REPO_ROOT, "factory/admission.ts"))};
const auth = createManagerAuthority({ pi_session_id: "dead-queued-session" });
resumeFactory({
  path: ${JSON.stringify(stoppedSetup.statePath)},
  coordPath: ${JSON.stringify(stoppedSetup.coordinationPath)},
  bootstrap: { prepareDefinition: () => { throw new Error("unused"); } },
}, { action: "resume", factory_id: ${JSON.stringify(deadQueued.factory_id)}, authority: auth });
submitInput({ path: ${JSON.stringify(stoppedSetup.statePath)} }, {
  action: "submit",
  factory_id: ${JSON.stringify(deadQueued.factory_id)},
  reference: "queued-ref-1",
  brief: "Run queued work",
  authority: auth,
});
`);
	const queuedHolder = spawnSync(process.execPath, [queuedHolderPath], { encoding: "utf8", timeout: 15_000 });
	assert.equal(queuedHolder.status, 0, `queuedHolder stderr: ${queuedHolder.stderr}`);

	const preDeadQueued = runCli(["add", "dead-queued"], stoppedSetup.env);
	assert.equal(preDeadQueued.status, 2, `stderr: ${preDeadQueued.stderr}`);
	assert.match(preDeadQueued.stderr, /replaces the dead previous manager/i);
	assert.match(preDeadQueued.stderr, /will begin launching the 1 queued input automatically/i);
	assert.doesNotMatch(preDeadQueued.stderr, /remains stopped/i);
	await daemon.stop();
});

test("control requests return structured same-handler results with per-request messages only", { timeout: 60_000 }, async t => {
	const { published, env, daemonCwd } = makeFactorySetup(t);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const daemon = await startDaemon(t, env, daemonCwd);

	const [listRes, inspectRes, missingRes] = await Promise.all([
		sendDaemonRequest(daemon.socketPath, { action: "list" }),
		sendDaemonRequest(daemon.socketPath, { action: "inspect", args: [published.name] }),
		sendDaemonRequest(daemon.socketPath, { action: "inspect", args: ["no-such-factory"] }),
	]);

	assert.equal(listRes.ok, true);
	assert.ok(Array.isArray(listRes.data));
	assert.equal((listRes.data as Array<{ factory_id: string }>)[0]?.factory_id, published.factory_id);
	assert.equal(listRes.messages.length, 1);
	assert.match(listRes.messages[0]!.text, new RegExp(published.factory_id));

	assert.equal(inspectRes.ok, true);
	assert.equal((inspectRes.data as { factory: { factory_id: string } }).factory.factory_id, published.factory_id);
	assert.equal(inspectRes.messages.length, 1);
	assert.doesNotMatch(inspectRes.messages[0]!.text, /no-such-factory/);

	assert.equal(missingRes.ok, false);
	assert.match(missingRes.error, /Factory not found: no-such-factory/);
	assert.equal(missingRes.messages.length, 0);

	await daemon.stop();
});

test("down daemon and lost connection after sending report distinct nonzero outcomes", { timeout: 30_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-fail-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = makeDaemonEnv(root);
	const socketPath = join(env.PI_FACTORY_STATE_DIR!, "daemon.sock");

	// Down daemon (no socket file).
	const downRes = runCli(["add", "anything", "--yes"], env);
	assert.equal(downRes.status, 3, `expected exit 3, got ${downRes.status}: ${downRes.stderr}`);
	assert.match(downRes.stderr, /not running/i);
	assert.match(downRes.stderr, /nothing was sent/i);

	// Lost connection after sending: server accepts, reads request line, closes without replying.
	const server = createServer(socket => {
		socket.setEncoding("utf8");
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk;
			if (buf.includes("\n")) socket.destroy();
		});
	});
	await new Promise<void>(r => server.listen(socketPath, () => r()));
	t.after(() => new Promise<void>(r => server.close(() => r())));

	const lostRes = await runCliAsync(["add", "anything", "--yes"], env);
	assert.equal(lostRes.status, 4, `expected exit 4, got ${lostRes.status}: ${lostRes.stderr}`);
	assert.match(lostRes.stderr, /outcome unclear|lost connection/i);
	assert.doesNotMatch(lostRes.stderr, /nothing was sent/i);
});

test("changing commands are refused inside a Bootstrap worker session", { timeout: 30_000 }, () => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-worker-"));
	try {
		const envWorker = makeDaemonEnv(root, { PI_BOOTSTRAP_WORKER: "1" });
		const addWorker = runCli(["add", "some-factory", "--yes"], envWorker);
		assert.notEqual(addWorker.status, 0);
		assert.match(addWorker.stderr, /Bootstrap worker session/i);

		const serveWorker = runCli(["serve"], envWorker);
		assert.notEqual(serveWorker.status, 0);
		assert.match(serveWorker.stderr, /Bootstrap worker session/i);

		const envAttempt = makeDaemonEnv(root, { BOOTSTRAP_ATTEMPT_ID: "a1-node.1" });
		const addAttempt = runCli(["add", "some-factory", "--yes"], envAttempt);
		assert.notEqual(addAttempt.status, 0);
		assert.match(addAttempt.stderr, /Bootstrap worker session/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("untrusted project is refused with instructions", { timeout: 90_000 }, async t => {
	const setup = makeFactorySetup(t, { untrustedProtected: true });
	if (!gate(t, await probeCommand("pi", ["--version"], setup.env))) return;

	const daemon = await startDaemon(t, setup.env, setup.daemonCwd);

	// Target checkout has protected .pi/settings.json and is not trusted in trust.json.
	const refusedProtected = runCli(["add", "cmd-factory", "--yes"], setup.env);
	assert.notEqual(refusedProtected.status, 0);
	assert.match(refusedProtected.stderr, /not trusted/i);
	assert.match(refusedProtected.stderr, /trust\.json/i);
	assert.match(refusedProtected.stderr, /To trust it/i);
	const afterRefused = JSON.parse(runCli(["status", "cmd-factory", "--json"], setup.env).stdout) as { factory: { management: string } };
	assert.equal(afterRefused.factory.management, "unmanaged");

	// Explicit denial in trust.json also refuses with instructions.
	const trustPath = join(setup.env.PI_CODING_AGENT_DIR!, "trust.json");
	writeFileSync(trustPath, JSON.stringify({ [setup.f.cwd]: false }, null, 2));
	const refusedDenied = runCli(["add", "cmd-factory", "--yes"], setup.env);
	assert.notEqual(refusedDenied.status, 0);
	assert.match(refusedDenied.stderr, /denied or revoked/i);
	assert.match(refusedDenied.stderr, /To trust it/i);

	await daemon.stop();

	// Daemon started in an untrusted project cwd itself also refuses with restart instructions.
	const untrustedDaemon = await startDaemon(t, setup.env, setup.f.cwd);
	const refusedDaemonCwd = runCli(["add", "cmd-factory", "--yes"], setup.env);
	assert.notEqual(refusedDaemonCwd.status, 0);
	assert.match(refusedDaemonCwd.stderr, /not trusted/i);
	assert.match(refusedDaemonCwd.stderr, /To trust it/i);
	assert.match(refusedDaemonCwd.stderr, /restart/i);
	await untrustedDaemon.stop();
});

import { chmodSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { processIncarnation } from "../factory/authority.ts";
import { createDaemonControlServer, resolveDaemonLockPath } from "../factory/daemon.ts";
import { BootstrapService } from "./lifecycle.ts";

test("pi-factory status still works on state paths longer than 107 bytes", { timeout: 30_000 }, t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-long-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const longStateDir = join(root, "a".repeat(45), "b".repeat(45), "c".repeat(45));
	mkdirSync(longStateDir, { recursive: true });
	const env = makeDaemonEnv(root, {
		PI_FACTORY_STATE_DIR: longStateDir,
		PI_BOOTSTRAP_STATE_DIR: longStateDir,
	});
	const textRes = runCli(["status"], env);
	assert.equal(textRes.status, 0, `stderr: ${textRes.stderr}`);
	assert.match(textRes.stdout, /Daemon:\s*down/i);
	assert.match(textRes.stdout, /107 bytes/i);

	const jsonRes = runCli(["status", "--json"], env);
	assert.equal(jsonRes.status, 0, `stderr: ${jsonRes.stderr}`);
	const parsed = JSON.parse(jsonRes.stdout) as { daemon: { running: boolean; error?: string }; factories: unknown[] };
	assert.equal(parsed.daemon.running, false);
	assert.match(parsed.daemon.error ?? "", /107 bytes/i);
	assert.deepEqual(parsed.factories, []);
});

test("FACTORY_STATE_PATH is honored consistently across serve, add, and status", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const customDir = join(f.root, "custom-store-dir");
	const otherDir = join(f.root, "other-unused-dir");
	const agentDir = join(f.home, ".pi", "agent");
	const coordDir = join(f.root, "coord");
	for (const dir of [customDir, otherDir, agentDir, coordDir]) mkdirSync(dir, { recursive: true });

	const customStatePath = join(customDir, "custom.sqlite");
	const coordPath = join(coordDir, "factory-coordination.sqlite");
	const ops = factoryOperations(customStatePath, f.service, { coordinationPath: coordPath });
	const published = ops({ action: "publish", name: "custom-path-fac", draft: commandDraft(f.cwd), sessionModel });

	const env = makeDaemonEnv(f.root, {
		HOME: f.home,
		XDG_DATA_HOME: join(f.root, "xdg"),
		PI_CODING_AGENT_DIR: agentDir,
		PI_FACTORY_STATE_DIR: otherDir,
		PI_BOOTSTRAP_STATE_DIR: otherDir,
		PI_FACTORY_COORDINATION_DIR: coordDir,
		FACTORY_STATE_PATH: customStatePath,
	});
	const daemonCwd = join(f.root, "daemon-cwd");
	mkdirSync(daemonCwd, { recursive: true });
	const socketPath = join(customDir, "daemon.sock");
	let stdout = "";
	let stderr = "";
	const child = spawn(PI_FACTORY_BIN, ["serve"], { env, cwd: daemonCwd, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.on("data", c => { stdout += c.toString(); });
	child.stderr.on("data", c => { stderr += c.toString(); });
	t.after(async () => {
		if (child.exitCode === null) {
			child.kill("SIGTERM");
			await new Promise<void>(r => child.once("exit", () => r()));
		}
	});
	await waitFor(() => existsSync(socketPath) || child.exitCode !== null, `daemon did not start on custom store\n${stdout}\n${stderr}`);
	assert.equal(child.exitCode, null, `daemon exited early\n${stderr}`);

	const addRes = await runCliAsync(["add", "custom-path-fac", "--yes"], env);
	assert.equal(addRes.status, 0, `stderr: ${addRes.stderr}`);
	const statusRes = JSON.parse((await runCliAsync(["status", "custom-path-fac", "--json"], env)).stdout) as {
		daemon: { running: boolean; socket_path: string };
		factory: { factory_id: string; management: string };
	};
	assert.equal(statusRes.daemon.running, true);
	assert.equal(statusRes.daemon.socket_path, socketPath);
	assert.equal(statusRes.factory.factory_id, published.factory_id);
	assert.equal(statusRes.factory.management, "managed");
	assert.equal(existsSync(join(otherDir, "factories.sqlite")), false, "other dir must stay untouched");
});

test("single-daemon lock is keyed to the state store independent of PI_FACTORY_DAEMON_SOCKET and detects stale boot/start locks", { timeout: 60_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-lock-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const stateDir = join(root, "state");
	const sockDir = join(root, "socks");
	const checkout = join(root, "checkout");
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(sockDir, { recursive: true });
	mkdirSync(checkout, { recursive: true });
	const env1 = makeDaemonEnv(root, {
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: stateDir,
		PI_FACTORY_DAEMON_SOCKET: join(sockDir, "one.sock"),
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env1))) return;

	const statePath = join(stateDir, "factories.sqlite");
	const lockPath = resolveDaemonLockPath(statePath);
	const own = processIncarnation(process.pid);

	// Stale lock with a LIVE PID (ours) but wrong start time (PID reuse) must be reclaimed.
	writeFileSync(lockPath, JSON.stringify({ pid: process.pid, boot: own.boot, start: String(Number(own.start) + 999999) }));
	const daemon = await startDaemon(t, env1, checkout);

	// Second daemon on the same state store with a DIFFERENT socket path must be refused.
	const env2 = makeDaemonEnv(root, {
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: stateDir,
		PI_FACTORY_DAEMON_SOCKET: join(sockDir, "two.sock"),
	});
	const second = await runCliAsync(["serve"], env2);
	assert.notEqual(second.status, 0);
	assert.match(second.stderr, /already holds/i);

	await daemon.stop();

	// Stale lock with a different boot ID and live PID must also be reclaimed.
	writeFileSync(lockPath, JSON.stringify({ pid: process.pid, boot: "00000000-0000-0000-0000-000000000000", start: own.start }));
	const daemonAfterBoot = await startDaemon(t, env1, checkout);
	await daemonAfterBoot.stop();
});

test("confirmation digest rejects stale v1 confirmation after factory updates to v2 and control commands return structured data", { timeout: 60_000 }, async t => {
	const { f, ops, published, env, daemonCwd } = makeFactorySetup(t);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const daemon = await startDaemon(t, env, daemonCwd);

	// Preflight returns v1 confirmation prompt + digest.
	const pre = await sendDaemonRequest(daemon.socketPath, { action: "add", args: ["cmd-factory"], confirmed: false });
	assert.equal(pre.ok, false);
	assert.ok(pre.confirmation_required?.digest, "preflight must return confirmation digest");
	assert.match(pre.confirmation_required.message, /at v1 /);
	const v1Digest = pre.confirmation_required.digest;

	// Update factory to v2 before confirming.
	ops({ action: "update", factory_id: published.factory_id, draft: { ...commandDraft(f.cwd), task: "Updated v2" }, sessionModel });

	// Confirming with stale v1 digest must NOT mutate and must return a fresh v2 prompt.
	const stale = await sendDaemonRequest(daemon.socketPath, {
		action: "add",
		args: ["cmd-factory"],
		confirmed: true,
		confirmation_digest: v1Digest,
	});
	assert.equal(stale.ok, false);
	assert.ok(stale.confirmation_required?.digest);
	assert.notEqual(stale.confirmation_required.digest, v1Digest);
	assert.match(stale.confirmation_required.message, /at v2 /);

	const stillUnmanaged = JSON.parse(runCli(["status", "cmd-factory", "--json"], env).stdout) as { factory: { management: string } };
	assert.equal(stillUnmanaged.factory.management, "unmanaged");

	// Confirming with confirmed: true and NO confirmation_digest must be rejected (D2).
	const noDigest = await sendDaemonRequest(daemon.socketPath, {
		action: "add",
		args: ["cmd-factory"],
		confirmed: true,
	});
	assert.equal(noDigest.ok, false);
	assert.ok(noDigest.confirmation_required?.digest, "missing digest must require confirmation");
	assert.match(noDigest.confirmation_required.message, /at v2 /);

	// Confirming with the matching v2 digest succeeds.
	const okAdd = await sendDaemonRequest(daemon.socketPath, {
		action: "add",
		args: ["cmd-factory"],
		confirmed: true,
		confirmation_digest: stale.confirmation_required.digest,
	});
	assert.equal(okAdd.ok, true, okAdd.ok ? "" : okAdd.error);
	assert.equal((okAdd.data as { added: boolean }).added, true);

	// Converted control commands return structured `data`, not just `messages`.
	const queueRes = await sendDaemonRequest(daemon.socketPath, { action: "queue", args: ["cmd-factory", "--json"] });
	assert.equal(queueRes.ok, true, queueRes.ok ? "" : queueRes.error);
	assert.ok(queueRes.data && typeof queueRes.data === "object" && "inputs" in queueRes.data, "queue --json must return structured data");

	const metricsRes = await sendDaemonRequest(daemon.socketPath, { action: "metrics", args: ["cmd-factory", "--json"] });
	assert.equal(metricsRes.ok, true, metricsRes.ok ? "" : metricsRes.error);
	assert.ok(metricsRes.data && typeof metricsRes.data === "object" && "factory_id" in metricsRes.data, "metrics --json must return structured data");

	const requestsRes = await sendDaemonRequest(daemon.socketPath, { action: "requests", args: ["cmd-factory"] });
	assert.equal(requestsRes.ok, true, requestsRes.ok ? "" : requestsRes.error);
	assert.ok(Array.isArray(requestsRes.data), "requests must return structured array data");

	const proposalsRes = await sendDaemonRequest(daemon.socketPath, { action: "proposals", args: ["cmd-factory"] });
	assert.equal(proposalsRes.ok, true, proposalsRes.ok ? "" : proposalsRes.error);
	assert.ok(Array.isArray(proposalsRes.data), "proposals must return structured array data");

	await daemon.stop();
});

test("idle client cannot block daemon shutdown and partial request hits read timeout", { timeout: 30_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-idle-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const socketPath = join(root, "ctrl.sock");
	const server = await createDaemonControlServer({
		socketPath,
		readTimeoutMs: 250,
		onRequest: async req => ({ id: req.id, ok: true, data: { ok: true }, messages: [] }),
	});

	// Partial request with no newline gets timed out promptly.
	const timeoutReply = await new Promise<string>(resolveReply => {
		const sock = createConnection({ path: socketPath });
		let buf = "";
		sock.setEncoding("utf8");
		sock.on("connect", () => sock.write('{"id":"p1","action":"pi'));
		sock.on("data", c => { buf += c; });
		sock.on("close", () => resolveReply(buf));
	});
	assert.match(timeoutReply, /timed out/i);

	// Fresh idle client stays open while server.close() must return promptly.
	const idle = createConnection({ path: socketPath });
	await new Promise<void>(r => idle.once("connect", () => r()));
	idle.on("error", () => { /* expected on server destroy */ });
	const closeStart = Date.now();
	await server.close();
	assert.ok(Date.now() - closeStart < 2_000, `server.close() took too long (${Date.now() - closeStart}ms)`);
	idle.destroy();
});

test("nested Pi session inheriting daemon env does not exit, and launched workers receive PI_BOOTSTRAP_WORKER=1", { timeout: 60_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-nested-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = makeDaemonEnv(root);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;
	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });

	const daemon = await startDaemon(t, env, checkout);

	// Nested Pi RPC inheriting PI_FACTORY_DAEMON=1 + parent PI_FACTORY_DAEMON_PID must NOT exit or touch daemon.sock.
	const nestedEnv: NodeJS.ProcessEnv = {
		...env,
		PI_FACTORY_DAEMON: "1",
		PI_FACTORY_DAEMON_SOCKET: daemon.socketPath,
		PI_FACTORY_DAEMON_PID: String(daemon.child.pid),
	};
	const nested = spawn("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files",
		"--offline", "--no-session", "--mode", "rpc", "-e", BOOTSTRAP_EXT,
	], { cwd: checkout, env: nestedEnv, stdio: ["pipe", "pipe", "pipe"] });
	let nestedErr = "";
	nested.stderr.on("data", c => { nestedErr += c.toString(); });
	t.after(() => { try { nested.kill("SIGTERM"); } catch { /* ignore */ } });
	await new Promise(r => setTimeout(r, 1_500));
	assert.equal(nested.exitCode, null, `nested Pi must stay alive when inheriting daemon env\nstderr: ${nestedErr}`);
	nested.kill("SIGTERM");
	await new Promise<void>(r => nested.once("exit", () => r()));

	// Actual hc launcher generated by BootstrapService sets PI_BOOTSTRAP_WORKER=1 and unsets PI_FACTORY_DAEMON*,
	// and running pi-factory inside the launched worker process refuses changing commands.
	const f = serviceFixture(t, ["builder"]);
	const fakeHcBin = join(root, "fake-hc-bin");
	mkdirSync(fakeHcBin, { recursive: true });
	const envReportPath = join(root, "worker-env.json");
	const fakeHcPath = join(fakeHcBin, "hc");
	writeFileSync(fakeHcPath, `#!/bin/sh
if [ "$1" = "run" ]; then
  echo '{"address":"term-1","name":"n1","cwd":"${f.cwd}","state":"working","agent":"sh","turn":0}'
  exit 0
fi
echo '[]'
exit 0
`);
	chmodSync(fakeHcPath, 0o755);

	const hcCalls: string[] = [];
	let capturedLauncher = "";
	const hcEnv: NodeJS.ProcessEnv = {
		...env,
		PATH: `${fakeHcBin}:${env.PATH ?? "/usr/bin:/bin"}`,
		PI_BOOTSTRAP_HOST: "hc",
		PI_FACTORY_DAEMON: "1",
		PI_FACTORY_DAEMON_SOCKET: daemon.socketPath,
		PI_FACTORY_DAEMON_PID: "123",
	};
	const hcService = new BootstrapService({
		extensionDir: REPO_ROOT,
		stateDir: f.stateDir,
		home: f.home,
		env: hcEnv,
		exec: async (cmd, args) => {
			hcCalls.push(`${cmd} ${args.join(" ")}`);
			if (cmd === "hc" && args[0] === "server") {
				return { stdout: JSON.stringify({ core: { id: "fake" }, version: "0.1.22" }), stderr: "", code: 0, killed: false };
			}
			if (cmd === "hc" && args[0] === "run") {
				const launcherPath = args[args.length - 1]!;
				capturedLauncher = readFileSync(launcherPath, "utf8");
				const child = spawn("/bin/sh", [launcherPath], { env: hcEnv, stdio: "ignore", detached: true });
				child.unref();
				return { stdout: JSON.stringify({ address: "term-1", name: "n1", cwd: f.cwd, state: "working", agent: "sh", turn: 0 }), stderr: "", code: 0, killed: false };
			}
			if (cmd === "hc" && args[0] === "get") {
				return { stdout: JSON.stringify({ address: "term-1", name: "n1", cwd: f.cwd, state: "working", agent: "sh", turn: 0 }), stderr: "", code: 0, killed: false };
			}
			return { stdout: "[]", stderr: "", code: 0, killed: false };
		},
	});
	const launched = await hcService.generate({
		project_cwd: f.cwd,
		topology: "graph",
		task: "Check worker env",
		agents: [
			{
				node_id: "cmd",
				kind: "command",
				sub_task: "Check env",
				command: process.execPath,
				args: [
					"-e",
					`const fs = require("node:fs"); const cp = require("node:child_process"); const res = cp.spawnSync(${JSON.stringify(PI_FACTORY_BIN)}, ["add", "anything", "--yes"], { encoding: "utf8", env: process.env }); fs.writeFileSync(${JSON.stringify(envReportPath)}, JSON.stringify({ worker: process.env.PI_BOOTSTRAP_WORKER ?? null, daemon: process.env.PI_FACTORY_DAEMON ?? null, socket: process.env.PI_FACTORY_DAEMON_SOCKET ?? null, daemonPid: process.env.PI_FACTORY_DAEMON_PID ?? null, status: res.status, stderr: res.stderr }));`,
				],
			},
		],
	});
	assert.ok(capturedLauncher.length > 0, `expected hc launcher capture; calls=${hcCalls.join(" | ")}`);
	assert.match(capturedLauncher, /export PI_BOOTSTRAP_WORKER='1'/);
	assert.match(capturedLauncher, /unset .*PI_FACTORY_DAEMON/);
	assert.match(capturedLauncher, /unset .*PI_FACTORY_DAEMON_SOCKET/);
	assert.match(capturedLauncher, /unset .*PI_FACTORY_DAEMON_PID/);
	assert.ok(launched.task_id);

	// Wait for the launched worker command (executed through the real generated launcher script) to finish.
	await waitFor(() => existsSync(envReportPath), `worker did not write ${envReportPath}`);
	const workerEnv = JSON.parse(readFileSync(envReportPath, "utf8")) as {
		worker: string | null;
		daemon: string | null;
		socket: string | null;
		daemonPid: string | null;
		status: number | null;
		stderr: string;
	};
	assert.equal(workerEnv.worker, "1");
	assert.equal(workerEnv.daemon, null);
	assert.equal(workerEnv.socket, null);
	assert.equal(workerEnv.daemonPid, null);
	assert.notEqual(workerEnv.status, 0);
	assert.match(workerEnv.stderr, /Bootstrap worker session/i);

	await daemon.stop();
});

test("empty FACTORY_STATE_PATH does not break non-daemon Pi loading and fails only factory commands/CLI", { timeout: 60_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-empty-state-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = makeDaemonEnv(root, { FACTORY_STATE_PATH: "" });
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;
	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });

	// CLI commands that need the factory store fail non-zero cleanly.
	const statusRes = runCli(["status"], env);
	assert.notEqual(statusRes.status, 0);
	assert.match(statusRes.stderr, /FACTORY_STATE_PATH cannot be empty/i);
	const serveRes = runCli(["serve"], env);
	assert.notEqual(serveRes.status, 0);
	assert.match(serveRes.stderr, /FACTORY_STATE_PATH cannot be empty/i);

	// Non-daemon Pi session still loads cleanly with empty FACTORY_STATE_PATH.
	const piProc = spawn("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files",
		"--offline", "--no-session", "--mode", "rpc", "-e", BOOTSTRAP_EXT,
	], { cwd: checkout, env, stdio: ["pipe", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	piProc.stdout.on("data", c => { stdout += c.toString(); });
	piProc.stderr.on("data", c => { stderr += c.toString(); });
	t.after(() => { try { piProc.kill("SIGTERM"); } catch { /* ignore */ } });
	await new Promise(r => setTimeout(r, 1_500));
	assert.equal(piProc.exitCode, null, `non-daemon Pi must load cleanly with empty FACTORY_STATE_PATH\nstderr: ${stderr}`);

	// Sending /factory list reports the empty FACTORY_STATE_PATH error without crashing Pi.
	piProc.stdin.write(JSON.stringify({ id: "cmd1", type: "prompt", message: "/factory list" }) + "\n");
	await waitFor(() => /FACTORY_STATE_PATH cannot be empty/i.test(stdout) || piProc.exitCode !== null, `expected FACTORY_STATE_PATH error in RPC output\nstdout: ${stdout}\nstderr: ${stderr}`);
	assert.equal(piProc.exitCode, null, `Pi must remain alive after failed /factory list\nstderr: ${stderr}`);
	piProc.kill("SIGTERM");
	await new Promise<void>(r => piProc.once("exit", () => r()));
});

function commandDraftForControl(cwd: string, script: string) {
	return {
		project_cwd: cwd,
		topology: "graph",
		task: "Run command",
		agents: [
			{
				node_id: "cmd",
				kind: "command",
				sub_task: "Run command",
				command: process.execPath,
				args: ["-e", script],
			},
		],
	};
}

function downgradeStoreToV18(dbPath: string): void {
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("DROP TABLE IF EXISTS factory_manager_releases; PRAGMA user_version = 18;");
	} finally {
		db.close();
	}
}

test("release durably hands off management, enforces live authority, blocks old manager, and lets another session resume", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t);
	const dbPath = join(f.stateDir, "factories.sqlite");
	const coordPath = join(f.stateDir, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, f.service, { coordinationPath: coordPath });
	const daemonAuth = createManagerAuthority({ pi_session_id: "daemon-s1" });
	const otherAuth = createManagerAuthority({ pi_session_id: "other-s2" });
	const piAuth = createManagerAuthority({ pi_session_id: "pi-s3" });
	t.after(() => {
		revokeManagerAuthority(daemonAuth);
		revokeManagerAuthority(otherAuth);
		revokeManagerAuthority(piAuth);
	});

	const published = ops({
		action: "publish",
		name: "handoff-unit",
		draft: commandDraftForControl(f.cwd, "process.exit(0);"),
		sessionModel,
	});

	// Unmanaged factory cannot be released.
	assert.throws(
		() => ops({ action: "release", factory_id: published.factory_id, authority: daemonAuth, remove_daemon_member: true }),
		/unmanaged|current live managing session/i,
	);

	// Hand factory to daemon, enqueue one input, and stop it.
	const added = ops({ action: "add", factory_id: published.factory_id, authority: daemonAuth });
	assert.equal(added.added, true);
	const receipt = ops({ action: "submit", factory_id: published.factory_id, reference: "req-1", brief: "keep me", authority: daemonAuth });
	ops({ action: "stop", factory_id: published.factory_id, authority: daemonAuth });

	// Another live session cannot release someone else's managed factory.
	assert.throws(
		() => ops({ action: "release", factory_id: published.factory_id, authority: otherAuth, remove_daemon_member: true }),
		/current live managing session/i,
	);

	// Live manager durably releases management.
	const released = ops({ action: "release", factory_id: published.factory_id, authority: daemonAuth, remove_daemon_member: true });
	assert.equal(released.released, true);
	assert.equal(released.factory.management, "unmanaged");
	assert.equal(released.removed_from_daemon, true);
	assert.equal(released.stopped, true);
	assert.equal(released.queued_inputs, 1);
	assert.equal(released.active_hold, false);

	// Durable records preserved; nothing deleted.
	const checkDb = new DatabaseSync(dbPath, { readOnly: true });
	try {
		assert.equal(checkDb.prepare("PRAGMA user_version").get()?.user_version, FACTORY_STORAGE_VERSION);
		assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM factory_deletions").get()?.n, 0);
		assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM factory_daemon_members WHERE factory_id = ?").get(published.factory_id)?.n, 0);
		assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM factory_manager_releases WHERE factory_id = ?").get(published.factory_id)?.n, 1);
		assert.equal(checkDb.prepare("SELECT COUNT(*) AS n FROM factory_managers WHERE factory_id = ?").get(published.factory_id)?.n, 1);
		assert.equal(checkDb.prepare("SELECT established, last_input_position FROM factory_state WHERE factory_id = ?").get(published.factory_id)?.last_input_position, 1);
		assert.equal(checkDb.prepare("SELECT stopped FROM factory_controls WHERE factory_id = ?").get(published.factory_id)?.stopped, 1);
	} finally {
		checkDb.close();
	}

	// Read-only views report unmanaged while preserving queue and stop state.
	assert.equal(ops({ action: "list" }).find(item => item.factory_id === published.factory_id)?.management, "unmanaged");
	const target = ops({ action: "publication_target", factory_id: published.factory_id }) as { management: string; manager_incarnation_id?: string };
	assert.equal(target.management, "unmanaged");
	assert.equal(target.manager_incarnation_id, undefined);
	const inspected = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(inspected.factory.management, "unmanaged");
	assert.equal(inspected.stopped, true);
	assert.equal(inspected.queue.length, 1);
	assert.equal(inspected.queue[0]?.input_id, receipt.input_id);

	// Old daemon authority cannot verify, submit, stop, or release again.
	assert.throws(() => ops({ action: "verify_manager", factory_id: published.factory_id, authority: daemonAuth }), /unmanaged/i);
	assert.throws(() => ops({ action: "submit", factory_id: published.factory_id, reference: "req-2", brief: "nope", authority: daemonAuth }), /unmanaged/i);
	assert.throws(() => ops({ action: "stop", factory_id: published.factory_id, authority: daemonAuth }), /unmanaged|current managing session authority/i);
	assert.throws(() => ops({ action: "release", factory_id: published.factory_id, authority: daemonAuth, remove_daemon_member: true }), /unmanaged|current live managing session/i);

	// Takeover rejects a released factory and directs to resume.
	assert.throws(
		() => ops({ action: "takeover", factory_id: published.factory_id, authority: piAuth, confirmed_manager_incarnation_id: daemonAuth.incarnation_id }),
		/released.*resume/i,
	);

	// A stale daemon member row must still not cause takeover of a released factory.
	const staleDb = new DatabaseSync(dbPath);
	try {
		const row = buildDaemonMemberRow({ factory_id: published.factory_id, added_at: new Date().toISOString() });
		staleDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(row.factory_id, row.added_at, row.record_digest);
	} finally {
		staleDb.close();
	}
	assert.equal(listDaemonMembersForTakeover(dbPath).members.length, 0);

	// Remove the synthetic stale row, then resume from Pi session without resetting queue position.
	const cleanDb = new DatabaseSync(dbPath);
	try {
		cleanDb.prepare("DELETE FROM factory_daemon_members WHERE factory_id = ?").run(published.factory_id);
	} finally {
		cleanDb.close();
	}
	const resumed = ops({ action: "resume", factory_id: published.factory_id, authority: piAuth });
	assert.equal(resumed.resumed, true);
	assert.equal(resumed.already_managed, false);
	assert.equal(resumed.factory.management, "managed");
	const afterResume = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(afterResume.queue.length, 1);
	assert.equal(afterResume.queue[0]?.input_id, receipt.input_id);
	assert.equal(afterResume.stopped, false);
	assert.equal(listDaemonMembersForTakeover(dbPath).members.length, 0);

	// Re-add cycle after release: Pi releases, daemon adds with its original authority and preserves stopped state.
	ops({ action: "stop", factory_id: published.factory_id, authority: piAuth });
	ops({ action: "release", factory_id: published.factory_id, authority: piAuth, remove_daemon_member: false });
	const readded = ops({ action: "add", factory_id: published.factory_id, authority: daemonAuth });
	assert.equal(readded.added, true);
	assert.equal(readded.already_managed, false);
	assert.equal(readded.stopped, true);
	assert.equal(listDaemonMembersForTakeover(dbPath).members.some(m => m.factory_id === published.factory_id), true);
});

test("release with a running run preserves capacity holds and leaves evidence the next manager can settle", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t);
	const fakeHc = setupFakeHcOnPath(f.root);
	t.after(() => fakeHc.cleanup());
	const dbPath = join(f.stateDir, "factories.sqlite");
	const coordPath = join(f.stateDir, "factory-coordination.sqlite");
	const markerFile = join(f.cwd, "run-release.txt");
	const workerEnv: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: f.home,
		PI_CODING_AGENT_DIR: join(f.home, ".pi", "agent"),
		PI_BOOTSTRAP_HOST: "hc",
	};
	const hcServiceCtor = f.service.constructor as new (opts: Record<string, unknown>) => typeof f.service;
	const launchService = new hcServiceCtor({
		extensionDir: REPO_ROOT,
		stateDir: f.stateDir,
		home: f.home,
		env: workerEnv,
		exec: async (cmd: string, args: string[]) => new Promise(resolveExec => {
			const child = spawn(cmd, args, { env: workerEnv, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", chunk => { stdout += chunk.toString(); });
			child.stderr.on("data", chunk => { stderr += chunk.toString(); });
			child.once("error", err => resolveExec({ stdout, stderr: err.message, code: 1, killed: false }));
			child.once("close", code => resolveExec({ stdout, stderr, code: code ?? 1, killed: false }));
		}),
	});
	const ops = factoryOperations(dbPath, launchService, { coordinationPath: coordPath });
	const daemonAuth = createManagerAuthority({ pi_session_id: "daemon-running" });
	const piAuth = createManagerAuthority({ pi_session_id: "pi-settler" });
	t.after(() => {
		revokeManagerAuthority(daemonAuth);
		revokeManagerAuthority(piAuth);
	});

	const published = ops({
		action: "publish",
		name: "running-release",
		draft: commandDraftForControl(
			f.cwd,
			`const fs = require("node:fs"); const end = Date.now() + 5000; const wait = () => { if (fs.existsSync(${JSON.stringify(markerFile)}) || Date.now() > end) process.exit(0); setTimeout(wait, 25); }; wait();`,
		),
		sessionModel,
	});
	ops({ action: "add", factory_id: published.factory_id, authority: daemonAuth });
	const first = ops({ action: "submit", factory_id: published.factory_id, reference: "run-1", brief: "first", authority: daemonAuth });
	const second = ops({ action: "submit", factory_id: published.factory_id, reference: "run-2", brief: "second", authority: daemonAuth });
	const launched = await ops({ action: "launch", factory_id: published.factory_id, authority: daemonAuth });

	// Release management while the first run is released and holding both capacity holds.
	const released = ops({ action: "release", factory_id: published.factory_id, authority: daemonAuth, remove_daemon_member: true });
	assert.equal(released.released, true);
	assert.equal(released.active_hold, true);
	assert.equal(released.queued_inputs, 2);

	const afterRelease = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(afterRelease.factory.management, "unmanaged");
	assert.equal(afterRelease.capacity.blocking_hold?.attempt_id, launched.attempt_id);
	assert.equal(afterRelease.queue.some(q => q.input_id === first.input_id), true);
	assert.equal(afterRelease.queue.some(q => q.input_id === second.input_id), true);

	// Old daemon authority cannot settle the run after releasing.
	await assert.rejects(
		() => ops({ action: "settle_run", factory_id: published.factory_id, authority: daemonAuth }),
		/unmanaged|current managing session/i,
	);

	// Let the running command finish, resume from Pi session, and settle the run cleanly.
	writeFileSync(markerFile, "finish\n");
	await waitFor(() => fakeHc.readTerminals().length > 0 && fakeHc.readTerminals().every(term => term.state === "finished"), "released command run did not finish", 10_000);
	ops({ action: "resume", factory_id: published.factory_id, authority: piAuth });
	const settled = await ops({ action: "settle_run", factory_id: published.factory_id, authority: piAuth });
	assert.equal(settled.settled, true);
	const afterSettle = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(afterSettle.attempts.find(a => a.attempt_id === launched.attempt_id)?.state, "settled");
	assert.equal(afterSettle.capacity.blocking_hold, undefined);
	assert.equal(afterSettle.queue.find(q => q.input_id === first.input_id)?.disposition, "settled");
	assert.equal(afterSettle.queue.find(q => q.input_id === second.input_id)?.disposition, "queued");
});

test("v18 stores remain readable without migration and migrate to v20 on explicit release; damaged release evidence fails closed", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t);
	const dbPath = join(f.stateDir, "factories.sqlite");
	const coordPath = join(f.stateDir, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, f.service, { coordinationPath: coordPath });
	const daemonAuth = createManagerAuthority({ pi_session_id: "v18-daemon" });
	const wrongAuth = createManagerAuthority({ pi_session_id: "v18-wrong" });
	t.after(() => {
		revokeManagerAuthority(daemonAuth);
		revokeManagerAuthority(wrongAuth);
	});

	const published = ops({
		action: "publish",
		name: "legacy-v18",
		draft: commandDraftForControl(f.cwd, "process.exit(0);"),
		sessionModel,
	});
	ops({ action: "add", factory_id: published.factory_id, authority: daemonAuth });
	downgradeStoreToV18(dbPath);

	// Read-only paths keep v18 unchanged.
	assert.equal(ops({ action: "list" }).find(item => item.factory_id === published.factory_id)?.management, "managed");
	assert.equal(ops({ action: "inspect", factory_id: published.factory_id }).factory.management, "managed");
	assert.equal(listDaemonMembersForTakeover(dbPath).members.length, 1);
	const reader = createViewerReader({ statePath: dbPath, env: { ...process.env, PI_FACTORY_STATE_DIR: f.stateDir, PI_FACTORY_COORDINATION_DIR: f.stateDir } });
	assert.equal(readFactoryStatusList(reader).factories.find(row => row.factory_id === published.factory_id)?.management, "managed");
	assert.equal(readFactoryStatusDetail(reader, published.factory_id).factory.management, "managed");

	// Refused release must not migrate v18.
	assert.throws(() => ops({ action: "release", factory_id: published.factory_id, authority: wrongAuth, remove_daemon_member: true }));
	const roBefore = new DatabaseSync(dbPath, { readOnly: true });
	try {
		assert.equal(roBefore.prepare("PRAGMA user_version").get()?.user_version, 18);
	} finally {
		roBefore.close();
	}

	// Explicit valid release upgrades v18 -> v20.
	const released = ops({ action: "release", factory_id: published.factory_id, authority: daemonAuth, remove_daemon_member: true });
	assert.equal(released.released, true);
	const roAfter = new DatabaseSync(dbPath, { readOnly: true });
	try {
		assert.equal(roAfter.prepare("PRAGMA user_version").get()?.user_version, 20);
	} finally {
		roAfter.close();
	}

	// Corrupt release digest fails closed on reads and takeover listing.
	const corruptDb = new DatabaseSync(dbPath);
	try {
		const row = buildDaemonMemberRow({ factory_id: published.factory_id, added_at: new Date().toISOString() });
		corruptDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(row.factory_id, row.added_at, row.record_digest);
		corruptDb.prepare("UPDATE factory_manager_releases SET record_digest = ? WHERE factory_id = ?").run("0".repeat(64), published.factory_id);
	} finally {
		corruptDb.close();
	}
	assert.throws(() => ops({ action: "inspect", factory_id: published.factory_id }), /release evidence mismatch/i);
	assert.equal(listDaemonMembersForTakeover(dbPath).corrupt.length, 1);

	// Missing factory_manager_releases table in v20 fails closed.
	const dropDb = new DatabaseSync(dbPath);
	try {
		dropDb.exec("DROP TABLE factory_manager_releases");
	} finally {
		dropDb.close();
	}
	assert.throws(() => ops({ action: "list" }), /manager release table is missing/i);
});

test("pi-factory remove hands a factory back while the daemon keeps running and survives restart without reclaiming", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-remove-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = makeDaemonEnv(root);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");

	const fake = serviceFixture(t);
	const ops = factoryOperations(statePath, fake.service, { coordinationPath: coordPath });
	const published = ops({
		action: "publish",
		name: "remove-me",
		draft: commandDraftForControl(checkout, "process.exit(0);"),
		sessionModel,
	});
	const livePiAuth = createManagerAuthority({ pi_session_id: "live-pi-owner" });
	t.after(() => revokeManagerAuthority(livePiAuth));

	// Worker session refusal.
	const workerRes = runCli(["remove", "remove-me", "--yes"], { ...env, PI_BOOTSTRAP_WORKER: "1" });
	assert.notEqual(workerRes.status, 0);
	assert.match(workerRes.stderr, /Bootstrap worker session/i);

	// Trust checkout in trust.json so daemon add/remove succeed.
	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const daemon = await startDaemon(t, env, checkout);

	// Refuse remove when a live Pi session manages the factory.
	ops({ action: "resume", factory_id: published.factory_id, authority: livePiAuth });
	const refusedRemove = runCli(["remove", "remove-me", "--yes"], env);
	assert.notEqual(refusedRemove.status, 0);
	assert.match(refusedRemove.stderr, /authority mismatch|unmanaged/i);
	revokeManagerAuthority(livePiAuth);

	// Hand over to daemon (via takeover-ready dead manager -> fresh piAuth no longer alive? Wait: use a second unmanaged factory for add + remove).
	const removable = ops({
		action: "publish",
		name: "daemon-owned",
		draft: commandDraftForControl(checkout, "process.exit(0);"),
		sessionModel,
	});
	const preAuth = createManagerAuthority({ pi_session_id: "pre-stop" });
	ops({ action: "resume", factory_id: removable.factory_id, authority: preAuth });
	ops({ action: "submit", factory_id: removable.factory_id, reference: "q-1", brief: "preserved brief", authority: preAuth });
	ops({ action: "stop", factory_id: removable.factory_id, authority: preAuth });
	ops({ action: "release", factory_id: removable.factory_id, authority: preAuth });
	revokeManagerAuthority(preAuth);

	const addRes = runCli(["add", "daemon-owned", "--yes"], env);
	assert.equal(addRes.status, 0, `add stderr: ${addRes.stderr}`);

	// Without --yes in non-interactive mode, remove exits 2 with confirmation facts.
	const noYesRes = runCli(["remove", "daemon-owned"], env);
	assert.equal(noYesRes.status, 2);
	assert.match(noYesRes.stderr, /Nothing is deleted/i);
	assert.match(noYesRes.stderr, /1 queued input/i);
	assert.match(noYesRes.stderr, /stopped/i);

	// Confirm remove; daemon keeps running.
	const removeRes = runCli(["remove", "daemon-owned", "--yes"], env);
	assert.equal(removeRes.status, 0, `remove stderr: ${removeRes.stderr}`);
	const afterStatus = JSON.parse(runCli(["status", "daemon-owned", "--json"], env).stdout) as {
		daemon: { running: boolean };
		factory: { management: string; stopped: boolean };
		queue: { total_inputs: number };
	};
	assert.equal(afterStatus.daemon.running, true);
	assert.equal(afterStatus.factory.management, "unmanaged");
	assert.equal(afterStatus.factory.stopped, true);
	assert.equal(afterStatus.queue.total_inputs, 1);

	// Daemon refuses submit after remove.
	const submitAfter = runCli(["submit", "daemon-owned", "after-rm", "--json"], env, { input: "should fail" });
	assert.notEqual(submitAfter.status, 0);
	assert.match(submitAfter.stderr, /unmanaged/i);

	// Restart daemon: it must not take back the removed factory.
	await daemon.stop();
	const restarted = await startDaemon(t, env, checkout);
	const afterRestart = JSON.parse(runCli(["status", "daemon-owned", "--json"], env).stdout) as {
		daemon: { running: boolean; takeover_failures?: unknown[] };
		factory: { management: string; stopped: boolean };
		queue: { total_inputs: number };
	};
	assert.equal(afterRestart.daemon.running, true);
	assert.equal(afterRestart.daemon.takeover_failures, undefined);
	assert.equal(afterRestart.factory.management, "unmanaged");
	assert.equal(afterRestart.factory.stopped, true);
	assert.equal(afterRestart.queue.total_inputs, 1);

	// A Pi session can now resume and manage the factory while daemon stays running.
	const nextPiAuth = createManagerAuthority({ pi_session_id: "next-pi" });
	t.after(() => revokeManagerAuthority(nextPiAuth));
	const resumed = ops({ action: "resume", factory_id: removable.factory_id, authority: nextPiAuth });
	assert.equal(resumed.resumed, true);
	assert.equal(resumed.factory.management, "managed");

	await restarted.stop();
});

test("pi-factory stop, resume, cancel, retry refuse worker sessions, down daemon, usage errors, and unmanaged or foreign-managed factories", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-ctrl-refuse-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = makeDaemonEnv(root);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");

	// Worker session refusal for all four commands.
	const workerEnv = { ...env, PI_BOOTSTRAP_WORKER: "1" };
	for (const args of [
		["stop", "x", "--yes"],
		["resume", "x"],
		["cancel", "x", "--yes"],
		["retry", "x", "inp-1", "att-1", "--yes"],
	]) {
		const res = runCli(args, workerEnv);
		assert.notEqual(res.status, 0, `worker should refuse ${args.join(" ")}`);
		assert.match(res.stderr, /Bootstrap worker session/i);
	}

	// Usage validation.
	assert.equal(runCli(["stop"], env).status, 2);
	assert.equal(runCli(["resume"], env).status, 2);
	assert.equal(runCli(["resume", "x", "--yes"], env).status, 2);
	assert.equal(runCli(["cancel"], env).status, 2);
	assert.equal(runCli(["retry", "x", "inp-1", "--yes"], env).status, 2);
	assert.equal(runCli(["retry", "x", "inp-1", "att-1", "extra"], env).status, 2);

	// Down daemon exits 3 for all four commands.
	for (const args of [
		["stop", "x", "--yes"],
		["resume", "x"],
		["cancel", "x", "--yes"],
		["retry", "x", "inp-1", "att-1", "--yes"],
	]) {
		const res = runCli(args, env);
		assert.equal(res.status, 3, `down daemon should exit 3 for ${args.join(" ")}, stderr: ${res.stderr}`);
		assert.match(res.stderr, /daemon.*not running|down/i);
	}

	// Publish unmanaged-never, unmanaged-released (stopped), and live-pi factories.
	const fake = serviceFixture(t);
	const ops = factoryOperations(statePath, fake.service, { coordinationPath: coordPath });
	const neverManaged = ops({
		action: "publish",
		name: "unmanaged-never",
		draft: commandDraftForControl(checkout, "process.exit(0);"),
		sessionModel,
	});
	const releasedStopped = ops({
		action: "publish",
		name: "unmanaged-released",
		draft: commandDraftForControl(checkout, "process.exit(0);"),
		sessionModel,
	});
	const preAuth = createManagerAuthority({ pi_session_id: "pre-release" });
	ops({ action: "resume", factory_id: releasedStopped.factory_id, authority: preAuth });
	ops({ action: "stop", factory_id: releasedStopped.factory_id, authority: preAuth });
	ops({ action: "release", factory_id: releasedStopped.factory_id, authority: preAuth });
	revokeManagerAuthority(preAuth);

	const livePi = ops({
		action: "publish",
		name: "live-pi",
		draft: commandDraftForControl(checkout, "process.exit(0);"),
		sessionModel,
	});
	const livePiAuth = createManagerAuthority({ pi_session_id: "live-pi-owner" });
	t.after(() => revokeManagerAuthority(livePiAuth));
	ops({ action: "resume", factory_id: livePi.factory_id, authority: livePiAuth });

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const daemon = await startDaemon(t, env, checkout);

	// Unmanaged (never managed and released) must be refused BEFORE prompting, with what to do.
	for (const fac of [neverManaged, releasedStopped]) {
		for (const [cmd, args] of [
			["stop", ["stop", fac.name]],
			["resume", ["resume", fac.name]],
			["cancel", ["cancel", fac.name]],
			["retry", ["retry", fac.name, "inp-1", "att-1"]],
		] as const) {
			const res = runCli([...args], env);
			assert.equal(res.status, 1, `${cmd} on ${fac.name} should refuse (exit 1, not 2), stderr: ${res.stderr}`);
			assert.match(res.stderr, /not managed by this daemon/i, `${cmd} on ${fac.name}: ${res.stderr}`);
			assert.match(res.stderr, new RegExp(`pi-factory add ${fac.factory_id}`), `${cmd} on ${fac.name}: ${res.stderr}`);
		}
		const after = JSON.parse(runCli(["status", fac.name, "--json"], env).stdout) as {
			factory: { management: string; stopped: boolean | null };
		};
		assert.equal(after.factory.management, "unmanaged", `${fac.name} must stay unmanaged (resume must not claim it)`);
	}
	const releasedAfter = JSON.parse(runCli(["status", "unmanaged-released", "--json"], env).stdout) as {
		factory: { stopped: boolean | null };
	};
	assert.equal(releasedAfter.factory.stopped, true, "refused resume must not clear stop on released factory");

	// Live Pi manager must also be refused before prompting, with what to do.
	for (const [cmd, args] of [
		["stop", ["stop", livePi.name]],
		["resume", ["resume", livePi.name]],
		["cancel", ["cancel", livePi.name]],
		["retry", ["retry", livePi.name, "inp-1", "att-1"]],
	] as const) {
		const res = runCli([...args], env);
		assert.equal(res.status, 1, `${cmd} on live-pi should refuse (exit 1), stderr: ${res.stderr}`);
		assert.match(res.stderr, /managed by a live Pi session/i, `${cmd} on live-pi: ${res.stderr}`);
		assert.match(res.stderr, new RegExp(`pi-factory add ${livePi.factory_id}`), `${cmd} on live-pi: ${res.stderr}`);
	}
	assert.equal(ops({ action: "verify_manager", factory_id: livePi.factory_id, authority: livePiAuth }).management, "managed");

	await daemon.stop();
});

test("pi-factory stop and resume match /factory confirmations, fence submissions and launches, and leave durable records", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-stop-resume-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fakeHc = setupFakeHcOnPath(root);
	t.after(fakeHc.cleanup);
	const env = makeDaemonEnv(root, {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		PI_BOOTSTRAP_HOST: "hc",
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const marker = join(root, "launched.marker");
	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");

	const fake = serviceFixture(t);
	const ops = factoryOperations(statePath, fake.service, { coordinationPath: coordPath });
	const published = ops({
		action: "publish",
		name: "stop-resume-cli",
		draft: commandDraftForControl(
			checkout,
			`const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(marker)}, "ran\\n");`,
		),
		sessionModel,
	});
	// Seed one queued input while stopped so we prove stop fences launches before resume.
	const preAuth = createManagerAuthority({ pi_session_id: "seed-stopped-queue" });
	ops({ action: "resume", factory_id: published.factory_id, authority: preAuth });
	ops({ action: "submit", factory_id: published.factory_id, reference: "queued-1", brief: "Wait until resumed", authority: preAuth });
	ops({ action: "stop", factory_id: published.factory_id, authority: preAuth });
	ops({ action: "release", factory_id: published.factory_id, authority: preAuth });
	revokeManagerAuthority(preAuth);

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const daemon = await startDaemon(t, env, checkout);

	// Add preserves stopped state and fences launching the queued input.
	assert.equal(runCli(["add", "stop-resume-cli", "--yes"], env).status, 0);
	await new Promise(r => setTimeout(r, 1_500));
	assert.equal(existsSync(marker), false, "stopped factory must not launch queued input");

	// Submitting while stopped is fenced.
	const fencedSubmit = runCli(["submit", "stop-resume-cli", "fenced-ref"], env, { input: "blocked brief" });
	assert.notEqual(fencedSubmit.status, 0);
	assert.match(fencedSubmit.stderr, /stopped/i);

	// Confirm stop requires --yes in non-TTY with exact /factory stop facts.
	const stopNoYes = runCli(["stop", "stop-resume-cli"], env);
	assert.equal(stopNoYes.status, 2);
	assert.match(stopNoYes.stderr, /Stop factory admissions and launches\?/);
	assert.match(stopNoYes.stderr, /New submissions and launch starts are fenced/);

	// Verify durable factory_controls row matches /factory stop (stopped = 1).
	const readStoppedRow = () => {
		const db = new DatabaseSync(statePath, { readOnly: true });
		try {
			return db.prepare("SELECT stopped FROM factory_controls WHERE factory_id = ?").get(published.factory_id) as { stopped: number } | undefined;
		} finally {
			db.close();
		}
	};
	assert.equal(readStoppedRow()?.stopped, 1);

	// Resume clears stop durably and triggers automatic launch of queued-1.
	const resumeRes = runCli(["resume", "stop-resume-cli"], env);
	assert.equal(resumeRes.status, 0, `resume stderr: ${resumeRes.stderr}`);
	const resumePayload = JSON.parse(resumeRes.stdout) as { resumed: boolean; already_managed: boolean; factory: { management: string } };
	assert.equal(resumePayload.resumed, true);
	assert.equal(resumePayload.already_managed, true);
	assert.equal(resumePayload.factory.management, "managed");
	assert.equal(readStoppedRow()?.stopped, 0, "resume must persist factory_controls.stopped = 0");

	await waitFor(() => existsSync(marker), `queued input did not launch after resume\ndaemon stderr: ${daemon.stderr()}`, 30_000);

	// TTY stop decline leaves factory active; TTY stop accept sets stopped = 1 and fences submit.
	const decline = runCliInPty(["stop", "stop-resume-cli"], env, "n\n");
	assert.notEqual(decline.status, 0);
	assert.match(decline.stdout, /Cancelled; nothing changed/);
	assert.equal(readStoppedRow()?.stopped, 0);

	const accept = runCliInPty(["stop", "stop-resume-cli"], env, "y\n");
	assert.equal(accept.status, 0, `accept out: ${accept.stdout}\nerr: ${accept.stderr}`);
	assert.match(accept.stdout, /"stopped":\s*true/);
	assert.equal(readStoppedRow()?.stopped, 1);

	const fencedAgain = runCli(["submit", "stop-resume-cli", "fenced-ref-2"], env, { input: "blocked brief 2" });
	assert.notEqual(fencedAgain.status, 0);
	assert.match(fencedAgain.stderr, /stopped/i);

	await daemon.stop();
});

test("pi-factory cancel cancels a running factory Run after confirmation and status shows it", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-cancel-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fakeHc = setupFakeHcOnPath(root);
	t.after(fakeHc.cleanup);
	const env = makeDaemonEnv(root, {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		PI_BOOTSTRAP_HOST: "hc",
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const startedFile = join(root, "cmd.started");
	const pidFile = join(root, "cmd.pid");
	t.after(() => {
		if (existsSync(pidFile)) {
			try { process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL"); } catch { /* already gone */ }
		}
	});
	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");

	const fake = serviceFixture(t);
	const ops = factoryOperations(statePath, fake.service, { coordinationPath: coordPath });
	const published = ops({
		action: "publish",
		name: "cancel-cli",
		draft: commandDraftForControl(
			checkout,
			`const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); fs.writeFileSync(${JSON.stringify(startedFile)}, "1"); setTimeout(() => {}, 60000);`,
		),
		sessionModel,
	});
	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const daemon = await startDaemon(t, env, checkout);

	assert.equal(runCli(["add", "cancel-cli", "--yes"], env).status, 0);
	// No active run yet: cancel refuses cleanly.
	const noRunRes = runCli(["cancel", "cancel-cli", "--yes"], env);
	assert.notEqual(noRunRes.status, 0);
	assert.match(noRunRes.stderr, /No released run holds this factory's capacity/i);

	const sub = runCli(["submit", "cancel-cli", "cancel-run-1"], env, { input: "run to cancel" });
	assert.equal(sub.status, 0, `submit stderr: ${sub.stderr}`);
	await waitFor(() => existsSync(startedFile), `command did not start\ndaemon stderr: ${daemon.stderr()}`, 30_000);

	// Wait until inspection sees the released attempt holding capacity.
	await waitFor(() => {
		const insp = ops({ action: "inspect", factory_id: published.factory_id });
		return insp.attempts.some(a => !a.historical && a.state === "released");
	}, "released attempt not visible");
	const beforeInspect = ops({ action: "inspect", factory_id: published.factory_id });
	const held = beforeInspect.attempts.find(a => !a.historical && a.state === "released")!;

	// Non-TTY without --yes exits 2 with exact /factory cancel facts.
	const noYes = runCli(["cancel", "cancel-cli"], env);
	assert.equal(noYes.status, 2);
	assert.match(noYes.stderr, /Cancel factory run\?/);
	assert.match(noYes.stderr, new RegExp(held.task_id));
	assert.match(noYes.stderr, new RegExp(held.input_id));
	assert.match(noYes.stderr, new RegExp(held.attempt_id));

	// TTY decline leaves the run uncancelled and writes no cancel intent.
	const decline = runCliInPty(["cancel", "cancel-cli"], env, "n\n");
	assert.notEqual(decline.status, 0);
	assert.match(decline.stdout, /Cancelled; nothing changed/);
	assert.equal(
		ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.attempt_id === held.attempt_id)?.settlement?.cancellation.intent,
		"none",
	);

	// Confirming cancel writes durable cancel.json (same record as /factory cancel).
	const cancelRes = runCli(["cancel", "cancel-cli", "--yes"], env);
	assert.equal(cancelRes.status, 0, `cancel stderr: ${cancelRes.stderr}`);
	const cancelPayload = JSON.parse(cancelRes.stdout) as { cancelled: boolean; target: { task_id: string; input_id: string; attempt_id: string } };
	assert.equal(cancelPayload.cancelled, true);
	assert.equal(cancelPayload.target.task_id, held.task_id);
	assert.equal(cancelPayload.target.input_id, held.input_id);
	assert.equal(cancelPayload.target.attempt_id, held.attempt_id);

	const afterInspect = ops({ action: "inspect", factory_id: published.factory_id });
	const afterAttempt = afterInspect.attempts.find(a => a.attempt_id === held.attempt_id)!;
	assert.equal(afterAttempt.settlement?.cancellation.intent, "requested");

	// Status shows the cancellation result (either while cancelling or once settled).
	await waitFor(() => {
		const text = runCli(["status", "cancel-cli"], env).stdout;
		return /cancel/i.test(text);
	}, "status text did not show cancelled state");
	const statusJson = JSON.parse(runCli(["status", "cancel-cli", "--json"], env).stdout) as {
		state: string;
		reason: string;
		summary?: { outcome?: string };
		live?: { outcome?: string };
		nodes: Array<{ status: string; status_text?: string }>;
		queue?: { inputs: Array<{ run?: { outcome?: string } }> };
	};
	assert.match(
		JSON.stringify({
			state: statusJson.state,
			reason: statusJson.reason,
			summary_outcome: statusJson.summary?.outcome,
			live_outcome: statusJson.live?.outcome,
			nodes: statusJson.nodes,
			queue_outcomes: statusJson.queue?.inputs.map(i => i.run?.outcome),
		}),
		/cancel/i,
	);

	// Kill the sleeping command process cleanly.
	if (existsSync(pidFile)) {
		try { process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGTERM"); } catch { /* already gone */ }
	}
	await daemon.stop();
});

test("pi-factory retry retries only proven unreleased launches and refuses others with the reason", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-retry-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fakeHc = setupFakeHcOnPath(root);
	t.after(fakeHc.cleanup);
	const env = makeDaemonEnv(root, {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		PI_BOOTSTRAP_HOST: "hc",
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const marker = join(root, "retried.marker");
	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");

	const fake = serviceFixture(t);
	const ops = factoryOperations(statePath, fake.service, { coordinationPath: coordPath });
	const published = ops({
		action: "publish",
		name: "retry-cli",
		draft: commandDraftForControl(
			checkout,
			`const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(marker)}, "retried\\n");`,
		),
		sessionModel,
	});

	// Create a real failed_before_release attempt in a separate short-lived process so the prior manager is proven dead.
	const holderPath = join(root, "non-release-holder.ts");
	const outPath = join(root, "non-release-out.json");
	const seedStateDir = join(root, "seed-bootstrap-state");
	const seedBinDir = join(root, "seed-bin");
	mkdirSync(seedStateDir, { recursive: true });
	mkdirSync(seedBinDir, { recursive: true });
	writeFileSync(join(seedBinDir, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(seedBinDir, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(holderPath, `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createManagerAuthority, factoryOperations } from ${JSON.stringify(join(REPO_ROOT, "factory/operations.ts"))};
import { BootstrapService } from ${JSON.stringify(join(REPO_ROOT, "bootstrap/lifecycle.ts"))};
import { atomicJson, readJson, readyPath, type WorkerConfig } from ${JSON.stringify(join(REPO_ROOT, "bootstrap/session-store.ts"))};
const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
let seq = 0;
const exec = async (_cmd: string, args: string[]) => {
  const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
  if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
  if (args[0] === "tab" && args[1] === "create") {
    seq++;
    const tab = { tab_id: "t" + seq, pane_id: "p" + seq, terminal_id: "term" + seq, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
    tabs.push(tab);
    return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
  }
  if (args[0] === "pane" && args[1] === "run") {
    const tab = tabs.find(item => item.pane_id === args[2])!;
    const [task, instance] = tab.label.split(":");
    const sessionDir = join(${JSON.stringify(checkout)}, ".pi", "agent-sessions", task);
    const config = readJson<WorkerConfig>(join(sessionDir, instance + ".config.json"));
    const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: "session-" + instance, endpoint: "/tmp/fake-coms", model: config.expected_model };
    atomicJson(readyPath(sessionDir, instance), ready);
    const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
    mkdirSync(registryDir, { recursive: true });
    atomicJson(join(registryDir, instance + ".json"), ready);
    return ok();
  }
  if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
  if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
  if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
  if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
  if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") return ok();
  throw new Error("Unexpected herdr command: " + args.join(" "));
};
const service = new BootstrapService({
  exec,
  extensionDir: ${JSON.stringify(REPO_ROOT)},
  stateDir: ${JSON.stringify(seedStateDir)},
  home: ${JSON.stringify(env.HOME!)},
  pollMs: 5,
  env: { PATH: ${JSON.stringify(seedBinDir)}, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
});
const failing = factoryOperations(${JSON.stringify(statePath)}, service, {
  coordinationPath: ${JSON.stringify(coordPath)},
  atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("injected non-release"); },
});
const auth = createManagerAuthority({ pi_session_id: "dead-launch-owner" });
failing({ action: "resume", factory_id: ${JSON.stringify(published.factory_id)}, authority: auth });
const receipt = failing({ action: "submit", factory_id: ${JSON.stringify(published.factory_id)}, reference: "retry-ref-1", brief: "retry this exact brief", authority: auth });
let errMsg = "";
try {
  await failing({ action: "launch", factory_id: ${JSON.stringify(published.factory_id)}, authority: auth });
} catch (error) {
  errMsg = String(error);
}
const insp = failing({ action: "inspect", factory_id: ${JSON.stringify(published.factory_id)} });
const prior = insp.attempts.find(a => a.input_id === receipt.input_id);
writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ input_id: receipt.input_id, attempt_id: prior?.attempt_id, errMsg }));
process.exit(0);
`);
	const seedRes = spawnSync(process.execPath, [holderPath], { env, encoding: "utf8", timeout: 30_000 });
	assert.equal(seedRes.status, 0, `seed failed:\nstdout: ${seedRes.stdout}\nstderr: ${seedRes.stderr}`);
	const seeded = JSON.parse(readFileSync(outPath, "utf8")) as { input_id: string; attempt_id: string; errMsg: string };
	assert.match(seeded.errMsg, /injected non-release/);
	assert.ok(seeded.attempt_id);

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const daemon = await startDaemon(t, env, checkout);

	// Handing over via add reconciles the dead manager's proven non-release attempt.
	const addRes = runCli(["add", "retry-cli", "--yes"], env);
	assert.equal(addRes.status, 0, `add stderr: ${addRes.stderr}`);
	const afterAdd = ops({ action: "inspect", factory_id: published.factory_id });
	const prior = afterAdd.attempts.find(a => a.attempt_id === seeded.attempt_id)!;
	assert.equal(prior.state, "proven_not_released");
	assert.equal(prior.retry_eligibility?.eligible, true);

	// Missing attempt refused with reason.
	const missingAtt = runCli(["retry", "retry-cli", seeded.input_id, "att-does-not-exist", "--yes"], env);
	assert.notEqual(missingAtt.status, 0);
	assert.match(missingAtt.stderr, /not eligible for retry/i);

	// Non-TTY without --yes exits 2 with exact /factory retry facts.
	const noYes = runCli(["retry", "retry-cli", seeded.input_id, seeded.attempt_id], env);
	assert.equal(noYes.status, 2);
	assert.match(noYes.stderr, /Retry proven unreleased launch\?/);
	assert.match(noYes.stderr, new RegExp(seeded.input_id));
	assert.match(noYes.stderr, new RegExp(seeded.attempt_id));
	assert.match(noYes.stderr, /Only durable proof of non-release is retryable/);

	// Confirm retry launches a new attempt keeping the same input_id, bound_version, and FIFO position.
	const retryRes = runCli(["retry", "retry-cli", seeded.input_id, seeded.attempt_id, "--yes"], env);
	assert.equal(retryRes.status, 0, `retry stderr: ${retryRes.stderr}`);
	const retryPayload = JSON.parse(retryRes.stdout) as {
		input_id: string;
		reference: string;
		attempt_id: string;
		request_id: string;
		task_id: string;
		bound_version: string;
		release_authorized: boolean;
	};
	assert.equal(retryPayload.input_id, seeded.input_id);
	assert.equal(retryPayload.reference, "retry-ref-1");
	assert.notEqual(retryPayload.attempt_id, seeded.attempt_id);
	assert.notEqual(retryPayload.task_id, prior.task_id);
	assert.notEqual(retryPayload.request_id, prior.request_id);
	assert.equal(retryPayload.bound_version, prior.bound_version);
	assert.equal(retryPayload.release_authorized, true);
	const receiptAfter = ops({ action: "receipt", factory_id: published.factory_id, input_id: seeded.input_id });
	assert.equal(receiptAfter.queue_position, 1);
	assert.equal(receiptAfter.brief, "retry this exact brief");
	assert.equal(receiptAfter.bound_version, prior.bound_version);

	await waitFor(() => existsSync(marker), `retried launch did not run\ndaemon stderr: ${daemon.stderr()}`, 30_000);

	// Re-retrying the old attempt OR retrying the released new attempt is refused with reason.
	const retryOldAgain = runCli(["retry", "retry-cli", seeded.input_id, seeded.attempt_id, "--yes"], env);
	assert.notEqual(retryOldAgain.status, 0);
	assert.match(retryOldAgain.stderr, /superseded|not eligible|already|settled|released/i);

	const retryNewReleased = runCli(["retry", "retry-cli", seeded.input_id, retryPayload.attempt_id, "--yes"], env);
	assert.notEqual(retryNewReleased.status, 0);
	assert.match(retryNewReleased.stderr, /release permission was committed/i);

	await daemon.stop();
});

test("pi-factory retry waits past the 30s default request timeout while a valid launch is still starting", { timeout: 120_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-retry-slow-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fakeHc = setupFakeHcOnPath(root);
	t.after(fakeHc.cleanup);
	const slowHcBin = join(root, "slow-hc-bin");
	mkdirSync(slowHcBin, { recursive: true });
	writeFileSync(
		join(slowHcBin, "hc"),
		`#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "run") {
  let cmdIdx = -1;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { cmdIdx = i + 1; break; }
    if (a === "--name" || a === "--cwd" || a === "--label") { i++; continue; }
    if (a.startsWith("-")) continue;
    cmdIdx = i;
    break;
  }
  if (cmdIdx !== -1) {
    args.splice(cmdIdx, 0, "/bin/sh", "-c", 'sleep 32; exec "$@"', "_");
  }
}
const res = spawnSync(${JSON.stringify(fakeHc.executablePath)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
		{ mode: 0o755 },
	);
	const env = makeDaemonEnv(root, {
		PATH: `${slowHcBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		PI_BOOTSTRAP_HOST: "hc",
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const marker = join(root, "slow-retried.marker");
	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");

	const fake = serviceFixture(t);
	const ops = factoryOperations(statePath, fake.service, { coordinationPath: coordPath });
	const published = ops({
		action: "publish",
		name: "retry-slow-cli",
		draft: commandDraftForControl(
			checkout,
			`const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(marker)}, "slow-retried\\n");`,
		),
		sessionModel,
	});

	const holderPath = join(root, "slow-non-release-holder.ts");
	const outPath = join(root, "slow-non-release-out.json");
	const seedStateDir = join(root, "seed-bootstrap-state");
	const seedBinDir = join(root, "seed-bin");
	mkdirSync(seedStateDir, { recursive: true });
	mkdirSync(seedBinDir, { recursive: true });
	writeFileSync(join(seedBinDir, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(seedBinDir, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(holderPath, `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createManagerAuthority, factoryOperations } from ${JSON.stringify(join(REPO_ROOT, "factory/operations.ts"))};
import { BootstrapService } from ${JSON.stringify(join(REPO_ROOT, "bootstrap/lifecycle.ts"))};
import { atomicJson, readJson, readyPath, type WorkerConfig } from ${JSON.stringify(join(REPO_ROOT, "bootstrap/session-store.ts"))};
const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
let seq = 0;
const exec = async (_cmd: string, args: string[]) => {
  const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
  if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
  if (args[0] === "tab" && args[1] === "create") {
    seq++;
    const tab = { tab_id: "t" + seq, pane_id: "p" + seq, terminal_id: "term" + seq, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
    tabs.push(tab);
    return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
  }
  if (args[0] === "pane" && args[1] === "run") {
    const tab = tabs.find(item => item.pane_id === args[2])!;
    const [task, instance] = tab.label.split(":");
    const sessionDir = join(${JSON.stringify(checkout)}, ".pi", "agent-sessions", task);
    const config = readJson<WorkerConfig>(join(sessionDir, instance + ".config.json"));
    const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: "session-" + instance, endpoint: "/tmp/fake-coms", model: config.expected_model };
    atomicJson(readyPath(sessionDir, instance), ready);
    const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
    mkdirSync(registryDir, { recursive: true });
    atomicJson(join(registryDir, instance + ".json"), ready);
    return ok();
  }
  if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
  if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
  if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
  if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
  if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") return ok();
  throw new Error("Unexpected herdr command: " + args.join(" "));
};
const service = new BootstrapService({
  exec,
  extensionDir: ${JSON.stringify(REPO_ROOT)},
  stateDir: ${JSON.stringify(seedStateDir)},
  home: ${JSON.stringify(env.HOME!)},
  pollMs: 5,
  env: { PATH: ${JSON.stringify(seedBinDir)}, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
});
const failing = factoryOperations(${JSON.stringify(statePath)}, service, {
  coordinationPath: ${JSON.stringify(coordPath)},
  atLaunchCommit: phase => { if (phase === "release_before_commit") throw new Error("injected non-release"); },
});
const auth = createManagerAuthority({ pi_session_id: "dead-slow-owner" });
failing({ action: "resume", factory_id: ${JSON.stringify(published.factory_id)}, authority: auth });
const receipt = failing({ action: "submit", factory_id: ${JSON.stringify(published.factory_id)}, reference: "retry-slow-1", brief: "slow launch brief", authority: auth });
try {
  await failing({ action: "launch", factory_id: ${JSON.stringify(published.factory_id)}, authority: auth });
} catch {}
const insp = failing({ action: "inspect", factory_id: ${JSON.stringify(published.factory_id)} });
const prior = insp.attempts.find(a => a.input_id === receipt.input_id);
writeFileSync(${JSON.stringify(outPath)}, JSON.stringify({ input_id: receipt.input_id, attempt_id: prior?.attempt_id }));
process.exit(0);
`);
	const seedRes = spawnSync(process.execPath, [holderPath], { env, encoding: "utf8", timeout: 30_000 });
	assert.equal(seedRes.status, 0, `seed failed:\nstdout: ${seedRes.stdout}\nstderr: ${seedRes.stderr}`);
	const seeded = JSON.parse(readFileSync(outPath, "utf8")) as { input_id: string; attempt_id: string };

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const daemon = await startDaemon(t, env, checkout);

	const addRes = runCli(["add", "retry-slow-cli", "--yes"], env);
	assert.equal(addRes.status, 0, `add stderr: ${addRes.stderr}`);

	const startedAt = Date.now();
	const retryRes = runCli(["retry", "retry-slow-cli", seeded.input_id, seeded.attempt_id, "--yes"], env, { timeout: 60_000 });
	const elapsedMs = Date.now() - startedAt;
	assert.equal(retryRes.status, 0, `retry exited ${retryRes.status} after ${elapsedMs}ms\nstderr: ${retryRes.stderr}\ndaemon stderr: ${daemon.stderr()}`);
	assert.ok(elapsedMs >= 31_000, `expected launch to exceed 30s default timeout, elapsed=${elapsedMs}ms`);
	const retryPayload = JSON.parse(retryRes.stdout) as { input_id: string; attempt_id: string; task_id: string; release_authorized: boolean };
	assert.equal(retryPayload.input_id, seeded.input_id);
	assert.notEqual(retryPayload.attempt_id, seeded.attempt_id);
	assert.equal(retryPayload.release_authorized, true);

	await waitFor(() => existsSync(marker), `slow retried launch did not run\ndaemon stderr: ${daemon.stderr()}`, 30_000);
	await daemon.stop();
});

function captureMonitorFrame(args: string[], env: NodeJS.ProcessEnv, columns = 120, rows = 36): string {
	const python = String.raw`
import fcntl, os, select, signal, struct, sys, termios, time
pid, fd = os.forkpty()
if pid == 0:
    os.execve(sys.argv[1], [sys.argv[1], *sys.argv[4:]], os.environ.copy())
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", int(sys.argv[3]), int(sys.argv[2]), 0, 0))
out = bytearray()
deadline = time.monotonic() + 2.0
while time.monotonic() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if fd in ready:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        out.extend(chunk)
        if b"\x1b[?2026h\x1b[H" in out and time.monotonic() + 0.5 > deadline:
            pass
        if out.count(b"\x1b[?2026h\x1b[H") >= 1 and len(out) > 200:
            time.sleep(0.25)
            while True:
                r2, _, _ = select.select([fd], [], [], 0.05)
                if fd not in r2:
                    break
                try:
                    c2 = os.read(fd, 65536)
                except OSError:
                    break
                if not c2:
                    break
                out.extend(c2)
            break
try:
    os.kill(pid, signal.SIGINT)
except ProcessLookupError:
    pass
end = time.monotonic() + 2.0
while time.monotonic() < end:
    wpid, _ = os.waitpid(pid, os.WNOHANG)
    if wpid == pid:
        break
    r3, _, _ = select.select([fd], [], [], 0.05)
    if fd in r3:
        try:
            os.read(fd, 65536)
        except OSError:
            break
try:
    os.close(fd)
except OSError:
    pass
sys.stdout.buffer.write(out)
`;
	const res = spawnSync("python3", ["-c", python, PI_FACTORY_BIN, String(columns), String(rows), ...args], {
		encoding: "utf8",
		env,
		timeout: 15_000,
	});
	assert.equal(res.status, 0, `monitor pty failed: ${res.stderr}`);
	return res.stdout.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
}

test("fake hc launch failure raises bounded scrubbed attention with retry command in status, monitor, and --json and clears on retry", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-launch-fail-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const fakeHc = setupFakeHcOnPath(root);
	t.after(() => fakeHc.cleanup());

	// Put a tiny shim ahead of fake hc so `hc run` fails while fail-flag exists.
	const shimBin = join(root, "hc-shim-bin");
	mkdirSync(shimBin, { recursive: true });
	const failFlag = join(root, "fail-hc-run");
	const secret = "sk-testsecretvalue1234567890abcdef";
	const leakedPath = join(checkout, "secret-dir", "boom.log");
	const padding = "x".repeat(600);
	const rawCause = `fake-hc-launch-boom ${leakedPath} API_KEY=${secret}\x1b[31m ${padding}`;
	writeFileSync(failFlag, rawCause, "utf8");
	const shimHc = join(shimBin, "hc");
	writeFileSync(
		shimHc,
		`#!/bin/sh\nif [ "$1" = "run" ] && [ -f ${JSON.stringify(failFlag)} ]; then\n  cat ${JSON.stringify(failFlag)} >&2\n  exit 1\nfi\nexec ${JSON.stringify(fakeHc.executablePath)} "$@"\n`,
		"utf8",
	);
	chmodSync(shimHc, 0o755);

	const env = makeDaemonEnv(root, {
		PATH: `${shimBin}:${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		HC_TERMINAL_ID: undefined,
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;
	if (!gate(t, await probeCommand("python3", ["--version"], env))) return;

	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");
	const marker = join(root, "retried-ran.txt");
	const emptySvc = serviceFixture(t).service;
	const ops = factoryOperations(statePath, emptySvc, { coordinationPath: coordPath });
	const draft = commandDraftForControl(
		checkout,
		`const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(marker)}, "ran\\n");`,
	);
	const published = ops({ action: "publish", name: "launch-fail-cli", draft, sessionModel });

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const socketPath = join(env.PI_FACTORY_STATE_DIR!, "daemon.sock");
	let daemonStderr = "";
	const daemonChild = spawn(PI_FACTORY_BIN, ["serve", "--service"], { env, cwd: checkout, stdio: ["ignore", "pipe", "pipe"] });
	daemonChild.stderr.on("data", chunk => { daemonStderr += chunk.toString(); });
	const stopDaemon = async () => {
		if (daemonChild.exitCode !== null || daemonChild.signalCode !== null) return;
		daemonChild.kill("SIGTERM");
		await new Promise<void>(resolveStop => {
			const timer = setTimeout(() => { try { daemonChild.kill("SIGKILL"); } catch { /* gone */ } }, 5_000);
			timer.unref?.();
			daemonChild.once("exit", () => { clearTimeout(timer); resolveStop(); });
		});
	};
	t.after(stopDaemon);
	await waitFor(() => existsSync(socketPath) || daemonChild.exitCode !== null, `daemon did not start\nstderr: ${daemonStderr}`);
	assert.equal(daemonChild.exitCode, null, `daemon exited early\nstderr: ${daemonStderr}`);

	const addRes = runCli(["add", "launch-fail-cli", "--yes"], env);
	assert.equal(addRes.status, 0, `add stderr: ${addRes.stderr}`);

	const submitRes = runCli(["submit", "launch-fail-cli", "fail-ref-1", "--json"], env, { input: "run and fail launch" });
	assert.equal(submitRes.status, 0, `submit stderr: ${submitRes.stderr}`);
	const submitted = JSON.parse(submitRes.stdout) as { input_id: string };

	await waitFor(() => {
		const res = runCli(["status", "launch-fail-cli", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as {
			attention?: { items: Array<{ source: string; attemptId?: string }> } | null;
			queue?: { inputs: Array<{ input_id: string; attempt_state: string | null }> } | null;
		};
		const attState = parsed.queue?.inputs.find(i => i.input_id === submitted.input_id)?.attempt_state;
		return attState === "proven_not_released" && Boolean(parsed.attention?.items.some(i => i.source === "failed_run"));
	}, `launch failure attention did not appear\ndaemon stderr: ${daemonStderr}`, 30_000);

	// 1 & 6. status --json carries scrubbed, bounded cause and exact pi-factory retry command.
	const jsonRes = runCli(["status", "launch-fail-cli", "--json"], env);
	assert.equal(jsonRes.status, 0, `status --json stderr: ${jsonRes.stderr}`);
	const detailJson = JSON.parse(jsonRes.stdout) as {
		attention: { total: number; items: Array<{ source: string; inputId?: string; attemptId?: string; reason?: string; retryCommand?: string }> };
		queue: { inputs: Array<{ input_id: string; attempt_state: string | null }> };
	};
	const failedAtt = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id)!;
	// 5. The proven non-release attempt retains the original launch failure.
	assert.equal(failedAtt.state, "proven_not_released");
	assert.match(failedAtt.error ?? "", /fake-hc-launch-boom/);
	assert.equal(detailJson.queue.inputs.find(i => i.input_id === submitted.input_id)?.attempt_state, "proven_not_released");

	const item = detailJson.attention.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.ok(item, `expected failed_run attention item:\n${jsonRes.stdout}`);
	assert.equal(item.inputId, submitted.input_id);
	assert.ok(item.reason, "attention item must carry underlying reason");
	assert.match(item.reason, /fake-hc-launch-boom/);
	assert.match(item.reason, /\[redacted-path\]/);
	assert.match(item.reason, /\[redacted-secret\]/);
	assert.equal(item.reason.includes(secret), false, "raw secret must be scrubbed");
	assert.equal(item.reason.includes(leakedPath), false, "raw path must be scrubbed");
	assert.equal(item.reason.includes("\x1b"), false, "control char must be scrubbed");
	assert.ok(Array.from(item.reason).length <= 512, `reason exceeded 512 code points: ${Array.from(item.reason).length}`);
	assert.ok(item.reason.endsWith("…"), "over-long reason must be bounded with ellipsis");

	const expectedRetry = `pi-factory retry ${published.factory_id} ${submitted.input_id} ${failedAtt.attempt_id}`;
	assert.equal(item.retryCommand, expectedRetry);

	// Daemon log reports the failed launch with its cause and never logs it as needs-you.
	await waitFor(
		() => daemonStderr.split(/\r?\n/).some(
			line => line.includes(`Failed run ${failedAtt.task_id}`) && line.includes("fake-hc-launch-boom"),
		),
		`daemon log missing Failed run line with launch cause for ${failedAtt.task_id}:\n${daemonStderr}`,
		10_000,
	);
	assert.equal(
		daemonStderr.split(/\r?\n/).some(
			line => (line.includes(failedAtt.task_id) || line.includes(submitted.input_id)) && /\bneeds you\b/i.test(line),
		),
		false,
		`failed launch must never be logged as needs you:\n${daemonStderr}`,
	);

	// 1 & 2. status text shows scrubbed cause and retry command.
	const statusText = runCli(["status", "launch-fail-cli"], env);
	assert.equal(statusText.status, 0, `status stderr: ${statusText.stderr}`);
	assert.match(statusText.stdout, /fake-hc-launch-boom/);
	assert.match(statusText.stdout, /\[redacted-path\]/);
	assert.match(statusText.stdout, /\[redacted-secret\]/);
	assert.equal(statusText.stdout.includes(secret), false);
	assert.equal(statusText.stdout.includes(leakedPath), false);
	const receiptText = runCli(["receipt", "launch-fail-cli", submitted.input_id], env);
	assert.equal(receiptText.status, 0, `receipt stderr: ${receiptText.stderr}`);
	assert.match(receiptText.stdout, /fake-hc-launch-boom/);
	assert.equal(receiptText.stdout.includes(secret), false);
	assert.equal(receiptText.stdout.includes(leakedPath), false);
	assert.ok(statusText.stdout.includes(expectedRetry), `status text missing retry command:\n${statusText.stdout}`);
	assert.ok(
		statusText.stdout.indexOf(expectedRetry) < statusText.stdout.indexOf("fake-hc-launch-boom"),
		`status text must show retry command before cause:\n${statusText.stdout}`,
	);

	// 1 & 2. monitor shows the same attention item, cause, and retry command (including 80x24 with full-length cause).
	const monitorText = captureMonitorFrame(["monitor", "launch-fail-cli"], env, 120, 36);
	assert.match(monitorText, /fake-hc-launch-boom/, `monitor missing launch error:\n${monitorText}`);
	assert.equal(monitorText.includes(secret), false, `monitor leaked raw secret:\n${monitorText}`);
	assert.equal(monitorText.includes(leakedPath), false, `monitor leaked raw path:\n${monitorText}`);
	assert.ok(monitorText.replace(/\s+/g, " ").includes(expectedRetry), `monitor missing retry command:\n${monitorText}`);

	const monitor80x24 = captureMonitorFrame(["monitor", "launch-fail-cli"], env, 80, 24);
	assert.match(monitor80x24, /fake-hc-launch-boom/, `80x24 monitor missing launch error:\n${monitor80x24}`);
	assert.equal(monitor80x24.includes(secret), false, `80x24 monitor leaked raw secret:\n${monitor80x24}`);
	assert.equal(monitor80x24.includes(leakedPath), false, `80x24 monitor leaked raw path:\n${monitor80x24}`);
	assert.ok(
		monitor80x24.replace(/\s+/g, " ").includes(expectedRetry),
		`80x24 monitor truncated retry command:\n${monitor80x24}`,
	);

	// 2. Running the exact shown retry command relaunches the input once hc stops failing.
	unlinkSync(failFlag);
	const retryRes = runCli([...expectedRetry.split(" ").slice(1), "--yes"], env);
	assert.equal(retryRes.status, 0, `retry failed:\nstdout: ${retryRes.stdout}\nstderr: ${retryRes.stderr}`);
	const retryPayload = JSON.parse(retryRes.stdout) as { input_id: string; attempt_id: string; release_authorized: boolean };
	assert.equal(retryPayload.input_id, submitted.input_id);
	assert.notEqual(retryPayload.attempt_id, failedAtt.attempt_id);
	assert.equal(retryPayload.release_authorized, true);

	// 4. Attention item for the failed attempt disappears once the later attempt launches.
	const afterJsonRes = runCli(["status", "launch-fail-cli", "--json"], env);
	assert.equal(afterJsonRes.status, 0);
	const afterJson = JSON.parse(afterJsonRes.stdout) as {
		attention: { items: Array<{ source: string; attemptId?: string }> };
	};
	assert.equal(
		afterJson.attention.items.some(i => i.attemptId === failedAtt.attempt_id),
		false,
		`failed launch attention must clear once retry launches:\n${afterJsonRes.stdout}`,
	);
	const afterStatusText = runCli(["status", "launch-fail-cli"], env).stdout;
	assert.equal(afterStatusText.includes(expectedRetry), false, `retry command must disappear:\n${afterStatusText}`);

	await waitFor(() => existsSync(marker), `retried command did not run\ndaemon stderr: ${daemonStderr}`, 30_000);
	await stopDaemon();
});

test("exhausted command review loop shows needs you with printed respond command that is accepted by the daemon", { timeout: 120_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-exhaust-respond-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const fakeHc = setupFakeHcOnPath(root);
	t.after(() => fakeHc.cleanup());

	const env = makeDaemonEnv(root, {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		HC_TERMINAL_ID: undefined,
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");
	const emptySvc = serviceFixture(t).service;
	const ops = factoryOperations(statePath, emptySvc, { coordinationPath: coordPath });
	const draft: GenerateRequest = {
		project_cwd: checkout,
		topology: "graph",
		task: "Command review loop exhaustion",
		agents: [
			{
				node_id: "build",
				kind: "command",
				sub_task: "Build step",
				command: process.execPath,
				args: ["-e", "process.exit(0)"],
			},
			{
				node_id: "verify",
				kind: "command",
				sub_task: "Always reject",
				depends_on: ["build"],
				command: process.execPath,
				args: ["-e", "console.error('still failing'); process.exit(1)"],
				decision: {
					field: "verdict",
					approve: "approve",
					reject: "reject",
					reject_exit_codes: [1],
					on_reject: "build",
					max_revisions: 1,
					on_exhausted: "needs_attention",
				},
			},
		],
	};
	const published = ops({ action: "publish", name: "exhaust-cmd-cli", draft, sessionModel });

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const socketPath = join(env.PI_FACTORY_STATE_DIR!, "daemon.sock");
	let daemonStderr = "";
	const daemonChild = spawn(PI_FACTORY_BIN, ["serve", "--service"], { env, cwd: checkout, stdio: ["ignore", "pipe", "pipe"] });
	daemonChild.stderr.on("data", chunk => { daemonStderr += chunk.toString(); });
	const stopDaemon = async () => {
		if (daemonChild.exitCode !== null || daemonChild.signalCode !== null) return;
		daemonChild.kill("SIGTERM");
		await new Promise<void>(resolveStop => {
			const timer = setTimeout(() => { try { daemonChild.kill("SIGKILL"); } catch { /* gone */ } }, 5_000);
			timer.unref?.();
			daemonChild.once("exit", () => { clearTimeout(timer); resolveStop(); });
		});
	};
	t.after(stopDaemon);
	await waitFor(() => existsSync(socketPath) || daemonChild.exitCode !== null, `daemon did not start\nstderr: ${daemonStderr}`);
	assert.equal(daemonChild.exitCode, null, `daemon exited early\nstderr: ${daemonStderr}`);

	assert.equal(runCli(["add", "exhaust-cmd-cli", "--yes"], env).status, 0);
	const submitRes = runCli(["submit", "exhaust-cmd-cli", "exh-cmd-1", "--json"], env, { input: "exhaust loop" });
	assert.equal(submitRes.status, 0, submitRes.stderr);

	await waitFor(() => {
		const res = runCli(["status", "exhaust-cmd-cli", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as {
			needs_you: boolean;
			pending_requests: Array<{ request_id: string }>;
		};
		return parsed.needs_you && parsed.pending_requests.length === 1;
	}, `exhausted loop did not reach needs you\ndaemon stderr: ${daemonStderr}`, 45_000);

	// 1. status list & detail show needs you with no uncertain / DAMAGED EVIDENCE wording.
	const listText = runCli(["status"], env).stdout;
	assert.match(listText, /exhaust-cmd-cli.*needs you/);
	assert.doesNotMatch(listText, /exhaust-cmd-cli.*uncertain/i);
	assert.doesNotMatch(listText, /DAMAGED EVIDENCE/i);

	const detailText = runCli(["status", "exhaust-cmd-cli"], env).stdout;
	assert.match(detailText, /NEEDS YOU · RUNNING/);
	assert.doesNotMatch(detailText, /\buncertain\b|DAMAGED EVIDENCE/i);
	assert.match(detailText, /verify needs you:/);
	const match = detailText.match(/Respond:\s+(pi-factory respond\s+(\S+)\s+(\S+))/);
	assert.ok(match, `expected respond command in detail:\n${detailText}`);
	const printedCommand = match[1]!;
	assert.equal(match[2], published.factory_id);

	// 2. Running the exact printed command with one of the offered choices is accepted.
	const respondArgs = [...printedCommand.split(" ").slice(1), "takeover", "--yes"];
	const respondRes = runCli(respondArgs, env);
	assert.equal(respondRes.status, 0, `printed respond command failed:\nstdout: ${respondRes.stdout}\nstderr: ${respondRes.stderr}`);

	// 3. After answering, status still shows needs you, says why and where to look, and prints no respond command.
	const afterText = runCli(["status", "exhaust-cmd-cli"], env).stdout;
	assert.match(afterText, /NEEDS YOU · RUNNING/);
	assert.doesNotMatch(afterText, /\buncertain\b|DAMAGED EVIDENCE/i);
	assert.doesNotMatch(afterText, /\bpi-factory respond\b/i);
	assert.match(afterText, /verify needs you:.*exhausted its revision limit.*\(no pending request\)\. Look in \/factory requests/i);

	const afterJson = JSON.parse(runCli(["status", "exhaust-cmd-cli", "--json"], env).stdout) as {
		needs_you: boolean;
		uncertain: boolean;
		pending_requests: Array<{ request_id: string }>;
		attention: { items: Array<{ source: string; respondCommand?: string; whereToLook?: string }> };
	};
	assert.equal(afterJson.needs_you, true);
	assert.equal(afterJson.uncertain, false);
	assert.equal(afterJson.pending_requests.length, 0);
	assert.equal(afterJson.attention.items[0]?.source, "needs_you");
	assert.equal(afterJson.attention.items[0]?.respondCommand, undefined);
	assert.match(afterJson.attention.items[0]?.whereToLook ?? "", /\/factory requests/);

	await stopDaemon();
});

test("fake hc preflight failure reports bounded scrubbed advance error in status, monitor, and --json, scoped to factory, cleared on advance or daemon down", { timeout: 120_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-preflight-fail-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const fakeHc = setupFakeHcOnPath(root);
	t.after(() => fakeHc.cleanup());

	// Put a shim ahead of fake hc so `hc server status` (preflight) fails while fail-flag exists.
	const shimBin = join(root, "hc-shim-bin");
	mkdirSync(shimBin, { recursive: true });
	const failFlag = join(root, "fail-hc-preflight");
	const secret = "sk-preflightsecretvalue1234567890";
	const leakedPath = join(checkout, "secret-dir", "preflight.log");
	const padding = "y".repeat(600);
	const rawCause = `fake-hc-preflight-boom ${leakedPath} API_KEY=${secret}\x1b[31m ${padding}`;
	const shimHc = join(shimBin, "hc");
	writeFileSync(
		shimHc,
		`#!/bin/sh\nif [ "$1" = "server" ] && [ "$2" = "status" ] && [ -f ${JSON.stringify(failFlag)} ]; then\n  cat ${JSON.stringify(failFlag)} >&2\n  exit 1\nfi\nexec ${JSON.stringify(fakeHc.executablePath)} "$@"\n`,
		"utf8",
	);
	chmodSync(shimHc, 0o755);

	const env = makeDaemonEnv(root, {
		PATH: `${shimBin}:${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		HC_TERMINAL_ID: undefined,
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;
	if (!gate(t, await probeCommand("python3", ["--version"], env))) return;

	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");
	const runCountFile = join(root, "run-count.txt");
	const emptySvc = serviceFixture(t).service;
	const ops = factoryOperations(statePath, emptySvc, { coordinationPath: coordPath });
	const errDraft = commandDraftForControl(
		checkout,
		`const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(runCountFile)}, "run\\n");`,
	);
	const okDraft = commandDraftForControl(checkout, `void 0;`);
	const errFac = ops({ action: "publish", name: "err-fac", draft: errDraft, sessionModel });
	const okFac = ops({ action: "publish", name: "ok-fac", draft: okDraft, sessionModel });

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const socketPath = join(env.PI_FACTORY_STATE_DIR!, "daemon.sock");
	let daemonStderr = "";
	let daemonChild: ReturnType<typeof spawn> | undefined;
	const startDaemon = async () => {
		daemonStderr = "";
		daemonChild = spawn(PI_FACTORY_BIN, ["serve", "--service"], { env, cwd: checkout, stdio: ["ignore", "pipe", "pipe"] });
		daemonChild.stderr?.on("data", chunk => { daemonStderr += chunk.toString(); });
		await waitFor(() => existsSync(socketPath) || daemonChild?.exitCode !== null, `daemon did not start\nstderr: ${daemonStderr}`);
		assert.equal(daemonChild.exitCode, null, `daemon exited early\nstderr: ${daemonStderr}`);
	};
	const stopDaemon = async () => {
		const child = daemonChild;
		if (!child || child.exitCode !== null || child.signalCode !== null) return;
		child.kill("SIGTERM");
		await new Promise<void>(resolveStop => {
			const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 5_000);
			timer.unref?.();
			child.once("exit", () => { clearTimeout(timer); resolveStop(); });
		});
		daemonChild = undefined;
	};
	t.after(stopDaemon);

	await startDaemon();
	assert.equal(runCli(["add", "err-fac", "--yes"], env).status, 0);
	assert.equal(runCli(["add", "ok-fac", "--yes"], env).status, 0);

	// First input succeeds so err-fac has a prior SUCCEEDED run on screen.
	const firstSubmit = runCli(["submit", "err-fac", "prev-ok-ref", "--json"], env, { input: "first succeeded run" });
	assert.equal(firstSubmit.status, 0, `first submit stderr: ${firstSubmit.stderr}`);
	await waitFor(() => {
		const res = runCli(["status", "err-fac", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as { last_run?: { state: string; outcome: string | null } | null };
		return parsed.last_run?.state === "settled" && parsed.last_run?.outcome === "succeeded";
	}, `first run did not succeed\ndaemon stderr: ${daemonStderr}`, 30_000);

	// Now make fake hc fail preflight (`hc server status`) and submit a second input.
	writeFileSync(failFlag, rawCause, "utf8");
	const secondSubmit = runCli(["submit", "err-fac", "blocked-preflight-ref", "--json"], env, { input: "blocked on preflight" });
	assert.equal(secondSubmit.status, 0, `second submit stderr: ${secondSubmit.stderr}`);
	const submitted2 = JSON.parse(secondSubmit.stdout) as { input_id: string };

	await waitFor(() => {
		const res = runCli(["status", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as {
			daemon?: { advance_errors?: Array<{ factory_id: string; reason: string }> };
		};
		return Boolean(parsed.daemon?.advance_errors?.some(e => e.factory_id === errFac.factory_id));
	}, `preflight advance error did not appear\ndaemon stderr: ${daemonStderr}`, 30_000);

	// No attempt row was created for the input whose launch could not start.
	const errInsp = ops({ action: "inspect", factory_id: errFac.factory_id });
	assert.equal(errInsp.attempts.some(a => a.input_id === submitted2.input_id), false, "preflight failure must not create an attempt");

	// 6. status --json (list and err-fac detail) carry bounded, scrubbed advance_errors.
	const listJsonRes = runCli(["status", "--json"], env);
	assert.equal(listJsonRes.status, 0, `status --json stderr: ${listJsonRes.stderr}`);
	const listJson = JSON.parse(listJsonRes.stdout) as {
		daemon: { running: boolean; advance_errors?: Array<{ factory_id: string; factory_name?: string; phase?: string; reason: string }> };
	};
	assert.equal(listJson.daemon.running, true);
	assert.equal(listJson.daemon.advance_errors?.length, 1);
	const advErr = listJson.daemon.advance_errors![0]!;
	assert.equal(advErr.factory_id, errFac.factory_id);
	assert.equal(advErr.factory_name, "err-fac");
	assert.equal(advErr.phase, "launch");
	assert.match(advErr.reason, /hc preflight/i);
	assert.match(advErr.reason, /fake-hc-preflight-boom/);
	assert.match(advErr.reason, /\[redacted-path\]/);
	assert.match(advErr.reason, /\[redacted-secret\]/);
	assert.equal(advErr.reason.includes(secret), false, "raw secret must be scrubbed");
	assert.equal(advErr.reason.includes(leakedPath), false, "raw path must be scrubbed");
	assert.equal(advErr.reason.includes("\x1b"), false, "control char must be scrubbed");
	assert.ok(Array.from(advErr.reason).length <= 512, `reason exceeded 512 code points: ${Array.from(advErr.reason).length}`);
	assert.ok(advErr.reason.endsWith("…"), "over-long reason must be bounded with ellipsis");

	const errDetailJsonRes = runCli(["status", "err-fac", "--json"], env);
	assert.equal(errDetailJsonRes.status, 0);
	const errDetailJson = JSON.parse(errDetailJsonRes.stdout) as {
		last_run?: { state: string; outcome: string | null } | null;
		daemon?: { advance_errors?: Array<{ factory_id: string; reason: string }> };
	};
	assert.equal(errDetailJson.last_run?.outcome, "succeeded");
	assert.deepEqual(errDetailJson.daemon?.advance_errors, listJson.daemon.advance_errors);

	// 1. status and status err-fac show that the launch could not start alongside the previous succeeded run.
	const listText = runCli(["status"], env);
	assert.equal(listText.status, 0, `status stderr: ${listText.stderr}`);
	assert.match(listText.stdout, /Launch could not start: err-fac .*fake-hc-preflight-boom/);
	assert.match(listText.stdout, /^! err-fac\b.*\[launch could not start\]/m);
	assert.equal(listText.stdout.includes(secret), false);
	assert.equal(listText.stdout.includes(leakedPath), false);
	assert.equal(listText.stdout.includes("\x1b"), false);

	const errDetailText = runCli(["status", "err-fac"], env);
	assert.equal(errDetailText.status, 0, `status err-fac stderr: ${errDetailText.stderr}`);
	assert.match(errDetailText.stdout, /Last run: SUCCEEDED \(prev-ok-ref,/);
	assert.match(errDetailText.stdout, /Launch could not start: err-fac .*fake-hc-preflight-boom/);
	assert.match(errDetailText.stdout, /\[redacted-path\]/);
	assert.match(errDetailText.stdout, /\[redacted-secret\]/);
	assert.equal(errDetailText.stdout.includes(secret), false);
	assert.equal(errDetailText.stdout.includes(leakedPath), false);
	assert.equal(errDetailText.stdout.includes("\x1b"), false);

	// 2. monitor and monitor err-fac (including 80x24) show the same.
	const monitorList = captureMonitorFrame(["monitor"], env, 120, 36);
	assert.match(monitorList, /Launch could not start: err-fac/, `monitor list missing header:\n${monitorList}`);
	assert.match(monitorList, /fake-hc-preflight-boom/, `monitor list missing cause:\n${monitorList}`);
	assert.match(monitorList, /^! err-fac\b.*\[launch could not start\]/m, `monitor list missing marker:\n${monitorList}`);
	assert.equal(monitorList.includes(secret), false);
	assert.equal(monitorList.includes(leakedPath), false);

	const monitorDetail = captureMonitorFrame(["monitor", "err-fac"], env, 80, 24);
	assert.match(monitorDetail, /Launch could not start: err-fac/, `monitor detail missing header:\n${monitorDetail}`);
	assert.match(monitorDetail, /fake-hc-preflight-boom/, `monitor detail missing cause:\n${monitorDetail}`);
	assert.equal(monitorDetail.includes(secret), false);
	assert.equal(monitorDetail.includes(leakedPath), false);

	// 4. Shown only for err-fac, never for ok-fac.
	assert.doesNotMatch(listText.stdout, /ok-fac\b.*\[launch could not start\]/);
	assert.doesNotMatch(listText.stdout, /Launch could not start: ok-fac/);
	assert.doesNotMatch(monitorList, /ok-fac\b.*\[launch could not start\]/);
	assert.doesNotMatch(monitorList, /Launch could not start: ok-fac/);
	const okDetailJsonRes = runCli(["status", "ok-fac", "--json"], env);
	assert.equal(okDetailJsonRes.status, 0);
	const okDetailJson = JSON.parse(okDetailJsonRes.stdout) as { daemon?: { advance_errors?: unknown[] } };
	assert.equal(okDetailJson.daemon?.advance_errors, undefined);
	assert.equal(okDetailJsonRes.stdout.includes("fake-hc-preflight-boom"), false);
	const okDetailText = runCli(["status", "ok-fac"], env);
	assert.equal(okDetailText.status, 0);
	assert.doesNotMatch(okDetailText.stdout, /Launch could not start|fake-hc-preflight-boom/);
	const okMonitor = captureMonitorFrame(["monitor", "ok-fac"], env, 80, 24);
	assert.doesNotMatch(okMonitor, /Launch could not start|fake-hc-preflight-boom/);
	assert.equal(okFac.factory_id !== errFac.factory_id, true);

	// 5. With the daemon down, no stale error is shown.
	await stopDaemon();
	const downListJson = JSON.parse(runCli(["status", "--json"], env).stdout) as {
		daemon: { running: boolean; advance_errors?: unknown[] };
	};
	assert.equal(downListJson.daemon.running, false);
	assert.equal(downListJson.daemon.advance_errors, undefined);
	const downListText = runCli(["status"], env).stdout;
	assert.doesNotMatch(downListText, /Launch could not start|fake-hc-preflight-boom/);
	const downDetailText = runCli(["status", "err-fac"], env).stdout;
	assert.doesNotMatch(downDetailText, /Launch could not start|fake-hc-preflight-boom/);
	const downMonitor = captureMonitorFrame(["monitor", "err-fac"], env, 80, 24);
	assert.doesNotMatch(downMonitor, /Launch could not start|fake-hc-preflight-boom/);

	// 3. Restart with preflight still failing, then fix hc and confirm the error clears once advance succeeds.
	await startDaemon();
	await waitFor(() => {
		const res = runCli(["status", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as { daemon?: { advance_errors?: Array<{ factory_id: string }> } };
		return Boolean(parsed.daemon?.advance_errors?.some(e => e.factory_id === errFac.factory_id));
	}, `preflight error did not reappear after restart\ndaemon stderr: ${daemonStderr}`, 30_000);

	unlinkSync(failFlag);
	await waitFor(() => {
		const res = runCli(["status", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as { daemon?: { advance_errors?: unknown[] } };
		return parsed.daemon?.advance_errors === undefined;
	}, `advance error did not clear after hc recovered\ndaemon stderr: ${daemonStderr}`, 30_000);

	await waitFor(
		() => existsSync(runCountFile) && readFileSync(runCountFile, "utf8").trim().split("\n").length >= 2,
		`second input did not run after hc recovered\ndaemon stderr: ${daemonStderr}`,
		30_000,
	);
	assert.doesNotMatch(runCli(["status"], env).stdout, /Launch could not start|fake-hc-preflight-boom/);
	assert.doesNotMatch(runCli(["status", "err-fac"], env).stdout, /Launch could not start|fake-hc-preflight-boom/);
	assert.doesNotMatch(captureMonitorFrame(["monitor"], env, 120, 36), /Launch could not start|fake-hc-preflight-boom/);
	assert.doesNotMatch(captureMonitorFrame(["monitor", "err-fac"], env, 80, 24), /Launch could not start|fake-hc-preflight-boom/);

	await stopDaemon();
});

test("running-run advance error uses neutral wording and phase=advance in status, monitor, and --json", { timeout: 90_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-running-adv-err-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const checkout = join(root, "checkout");
	const movedCheckout = join(root, "checkout-moved");
	mkdirSync(checkout, { recursive: true });
	const fakeHc = setupFakeHcOnPath(root);
	t.after(() => fakeHc.cleanup());

	const env = makeDaemonEnv(root, {
		PATH: `${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HERDR_ENV: undefined,
		HERDR_PANE_ID: undefined,
		HC_TERMINAL_ID: undefined,
	});
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;
	if (!gate(t, await probeCommand("python3", ["--version"], env))) return;

	const statePath = join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite");
	const coordPath = join(env.PI_FACTORY_COORDINATION_DIR!, "factory-coordination.sqlite");
	const startedFile = join(root, "started.txt");
	const gateFile = join(root, "release-gate.txt");
	const emptySvc = serviceFixture(t).service;
	const ops = factoryOperations(statePath, emptySvc, { coordinationPath: coordPath });
	const draft = commandDraftForControl(
		checkout,
		`const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(startedFile)}, "1"); const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gateFile)})) { clearInterval(t); } }, 50);`,
	);
	const fac = ops({ action: "publish", name: "run-fac", draft, sessionModel });

	writeFileSync(join(env.PI_CODING_AGENT_DIR!, "trust.json"), JSON.stringify({ [checkout]: true }), "utf8");
	const socketPath = join(env.PI_FACTORY_STATE_DIR!, "daemon.sock");
	let daemonStderr = "";
	const daemonChild = spawn(PI_FACTORY_BIN, ["serve", "--service"], { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] });
	daemonChild.stderr?.on("data", chunk => { daemonStderr += chunk.toString(); });
	const stopDaemon = async () => {
		if (existsSync(root)) writeFileSync(gateFile, "go", "utf8");
		if (existsSync(movedCheckout) && !existsSync(checkout)) renameSync(movedCheckout, checkout);
		if (daemonChild.exitCode !== null || daemonChild.signalCode !== null) return;
		daemonChild.kill("SIGTERM");
		await new Promise<void>(resolveStop => {
			const timer = setTimeout(() => { try { daemonChild.kill("SIGKILL"); } catch { /* gone */ } }, 5_000);
			timer.unref?.();
			daemonChild.once("exit", () => { clearTimeout(timer); resolveStop(); });
		});
	};
	t.after(stopDaemon);
	await waitFor(() => existsSync(socketPath) || daemonChild.exitCode !== null, `daemon did not start\nstderr: ${daemonStderr}`);
	assert.equal(daemonChild.exitCode, null, `daemon exited early\nstderr: ${daemonStderr}`);

	assert.equal(runCli(["add", "run-fac", "--yes"], env).status, 0);
	assert.equal(runCli(["submit", "run-fac", "live-run-ref"], env, { input: "keep running" }).status, 0);
	await waitFor(() => existsSync(startedFile), `command node did not start\ndaemon stderr: ${daemonStderr}`, 30_000);

	// Confirm the attempt is already released, then move the checkout so advance_run throws.
	const beforeInsp = ops({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(beforeInsp.attempts.some(a => a.release_authorized), true, "expected released attempt");
	renameSync(checkout, movedCheckout);

	await waitFor(() => {
		const res = runCli(["status", "run-fac", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as { daemon?: { advance_errors?: Array<{ factory_id: string }> } };
		return Boolean(parsed.daemon?.advance_errors?.some(e => e.factory_id === fac.factory_id));
	}, `running-run advance error did not appear\ndaemon stderr: ${daemonStderr}`, 30_000);

	const jsonRes = runCli(["status", "run-fac", "--json"], env);
	assert.equal(jsonRes.status, 0);
	const detailJson = JSON.parse(jsonRes.stdout) as {
		daemon?: { advance_errors?: Array<{ factory_id: string; phase?: string; reason: string }> };
	};
	const advErr = detailJson.daemon?.advance_errors?.[0];
	assert.ok(advErr, jsonRes.stdout);
	assert.equal(advErr.factory_id, fac.factory_id);
	assert.equal(advErr.phase, "advance");
	assert.match(advErr.reason, /ENOENT|no such file/i);

	const listText = runCli(["status"], env).stdout;
	assert.match(listText, /Automatic advance failed: run-fac .*ENOENT/i);
	assert.match(listText, /^! run-fac\b.*\[advance failed\]/m);
	assert.doesNotMatch(listText, /Launch could not start|\[launch could not start\]/);

	const detailText = runCli(["status", "run-fac"], env).stdout;
	assert.match(detailText, /Automatic advance failed: run-fac .*ENOENT/i);
	assert.doesNotMatch(detailText, /Launch could not start|\[launch could not start\]/);

	const monitorList = captureMonitorFrame(["monitor"], env, 120, 36);
	assert.match(monitorList, /Automatic advance failed: run-fac/);
	assert.match(monitorList, /^! run-fac\b.*\[advance failed\]/m);
	assert.doesNotMatch(monitorList, /Launch could not start|\[launch could not start\]/);

	const monitorDetail = captureMonitorFrame(["monitor", "run-fac"], env, 80, 24);
	assert.match(monitorDetail, /Automatic advance failed: run-fac/);
	assert.doesNotMatch(monitorDetail, /Launch could not start|\[launch could not start\]/);

	// Restoring the checkout lets advance_run succeed and clears the error.
	renameSync(movedCheckout, checkout);
	writeFileSync(gateFile, "go", "utf8");
	await waitFor(() => {
		const res = runCli(["status", "run-fac", "--json"], env);
		if (res.status !== 0) return false;
		const parsed = JSON.parse(res.stdout) as { daemon?: { advance_errors?: unknown[] } };
		return parsed.daemon?.advance_errors === undefined;
	}, `running-run advance error did not clear after checkout restored\ndaemon stderr: ${daemonStderr}`, 30_000);

	await stopDaemon();
});

test("serve prints ready message with its own pid and service commands, status prints serve pid, killing it stops daemon, and SIGHUP shuts down cleanly", { timeout: 60_000 }, async t => {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-serve-ux-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = makeDaemonEnv(root);
	if (!gate(t, await probeCommand("pi", ["--version"], env))) return;

	const checkout = join(root, "checkout");
	mkdirSync(checkout, { recursive: true });
	const lockPath = `${join(env.PI_FACTORY_STATE_DIR!, "factories.sqlite")}.daemon.lock`;

	const isAlive = (pid: number): boolean => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};

	// First run: verify ready message, status PID === serve PID, and killing printed PID stops daemon cleanly.
	const daemon1 = await startDaemon(t, env, checkout);
	const servePid1 = daemon1.child.pid!;
	await waitFor(
		() => daemon1.stdout().includes(`pid ${servePid1}`),
		`serve did not print ready message with its own pid ${servePid1}\nstdout: ${daemon1.stdout()}\nstderr: ${daemon1.stderr()}`,
	);
	assert.match(daemon1.stdout(), new RegExp(`Factory daemon ready \\(pid ${servePid1}`));
	assert.match(daemon1.stdout(), /pi-factory install/);
	assert.match(daemon1.stdout(), /systemctl --user daemon-reload && systemctl --user enable --now pi-factory\.service/);

	const statusJson1 = JSON.parse(runCli(["status", "--json"], env).stdout) as {
		daemon?: { running: boolean; pid?: number; manager_pid?: number };
	};
	assert.equal(statusJson1.daemon?.running, true);
	assert.equal(statusJson1.daemon?.pid, servePid1);
	assert.equal(typeof statusJson1.daemon?.manager_pid, "number");
	assert.notEqual(statusJson1.daemon?.manager_pid, servePid1);
	const managerPid1 = statusJson1.daemon!.manager_pid!;

	const statusText1 = runCli(["status"], env).stdout;
	assert.match(statusText1, new RegExp(`Daemon:\\s*running\\s*\\(pid\\s+${servePid1}\\)`));

	// Killing the PID printed by status stops the daemon cleanly without leaving lock or socket.
	const exit1 = once(daemon1.child, "exit");
	process.kill(statusJson1.daemon!.pid!, "SIGTERM");
	assert.deepEqual(await exit1, [0, null]);
	assert.equal(existsSync(daemon1.socketPath), false, "socket should be removed on SIGTERM");
	assert.equal(existsSync(lockPath), false, "lock should be removed on SIGTERM");
	assert.equal(isAlive(managerPid1), false, "wrapped Pi should exit when serve stops");
	const afterKill1 = JSON.parse(runCli(["status", "--json"], env).stdout) as { daemon?: { running: boolean } };
	assert.equal(afterKill1.daemon?.running, false);

	// Second run: SIGHUP stops serve cleanly the same way as SIGINT/SIGTERM.
	const daemon2 = await startDaemon(t, env, checkout);
	const servePid2 = daemon2.child.pid!;
	await waitFor(
		() => daemon2.stdout().includes(`pid ${servePid2}`),
		`second serve did not print ready message with pid ${servePid2}\nstdout: ${daemon2.stdout()}\nstderr: ${daemon2.stderr()}`,
	);
	const statusJson2 = JSON.parse(runCli(["status", "--json"], env).stdout) as {
		daemon?: { running: boolean; pid?: number; manager_pid?: number };
	};
	assert.equal(statusJson2.daemon?.pid, servePid2);
	const managerPid2 = statusJson2.daemon!.manager_pid!;

	const exit2 = once(daemon2.child, "exit");
	process.kill(servePid2, "SIGHUP");
	assert.deepEqual(await exit2, [0, null]);
	assert.equal(existsSync(daemon2.socketPath), false, "socket should be removed on SIGHUP");
	assert.equal(existsSync(lockPath), false, "lock should be removed on SIGHUP");
	assert.equal(isAlive(managerPid2), false, "wrapped Pi should exit when serve receives SIGHUP");
	const afterHup = JSON.parse(runCli(["status", "--json"], env).stdout) as { daemon?: { running: boolean } };
	assert.equal(afterHup.daemon?.running, false);
});
