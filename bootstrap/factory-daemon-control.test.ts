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
	assert.match(afterAddText.stdout, /cmd-factory.*v1.*managed/);

	// Verify durable daemon membership row in SQLite.
	const db = new DatabaseSync(statePath, { readOnly: true });
	try {
		const ver = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
		assert.equal(ver, 19);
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

test("v18 stores remain readable without migration and migrate to v19 on explicit release; damaged v19 release evidence fails closed", { timeout: 30_000 }, async t => {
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

	// Explicit valid release upgrades v18 -> v19.
	const released = ops({ action: "release", factory_id: published.factory_id, authority: daemonAuth, remove_daemon_member: true });
	assert.equal(released.released, true);
	const roAfter = new DatabaseSync(dbPath, { readOnly: true });
	try {
		assert.equal(roAfter.prepare("PRAGMA user_version").get()?.user_version, 19);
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

	// Missing factory_manager_releases table in v19 fails closed.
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
