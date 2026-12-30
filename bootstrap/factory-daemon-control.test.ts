import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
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

function runCli(args: string[], env: NodeJS.ProcessEnv, options: { cwd?: string; timeout?: number } = {}) {
	return spawnSync(PI_FACTORY_BIN, args, {
		encoding: "utf8",
		env,
		cwd: options.cwd,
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

	await daemon.stop();
	const afterStop = JSON.parse(runCli(["status", "--json"], env).stdout) as { daemon?: { running: boolean } };
	assert.equal(afterStop.daemon?.running, false);
});

import { DatabaseSync } from "node:sqlite";
import { buildStateRow } from "./factory-records.ts";
import { sendDaemonRequest } from "../factory/daemon.ts";

function runCliAsync(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
	return new Promise((resolveDone, rejectDone) => {
		const child = spawn(PI_FACTORY_BIN, args, { env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => { stdout += chunk.toString(); });
		child.stderr.on("data", chunk => { stderr += chunk.toString(); });
		child.once("error", rejectDone);
		child.once("exit", code => resolveDone({ status: code, stdout, stderr }));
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
	assert.match(afterAddText.stdout, /cmd-factory.*v1.*managed/);

	// Verify durable daemon membership row in SQLite.
	const db = new DatabaseSync(statePath, { readOnly: true });
	try {
		const ver = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
		assert.equal(ver, 18);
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
	assert.match(runCli(["status"], stoppedSetup.env).stdout, /managed \[stopped\]/);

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
	assert.match(refusedLive.stderr, /already managed by another session|currently managed by live Pi session/i);

	holder.kill("SIGKILL");
	await new Promise<void>(r => holder.once("exit", () => r()));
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

	// Daemon started in an untrusted project cwd itself also refuses with instructions.
	const untrustedDaemon = await startDaemon(t, setup.env, setup.f.cwd);
	const refusedDaemonCwd = runCli(["add", "cmd-factory", "--yes"], setup.env);
	assert.notEqual(refusedDaemonCwd.status, 0);
	assert.match(refusedDaemonCwd.stderr, /not trusted/i);
	assert.match(refusedDaemonCwd.stderr, /To trust it/i);
	await untrustedDaemon.stop();
});
