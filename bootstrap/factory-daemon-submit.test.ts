import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { sendDaemonRequest } from "../factory/daemon.ts";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { BootstrapService, type GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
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
	assert.match(fileSubmit.stdout, /Queue position:\s*1/);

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
	assert.match(stdinRes.stdout, /Queue position:\s*2/);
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

test("command node factory launches and settles unattended via fake hc, status shows each step, watcher context stays isolated, and daemon logs notices", { timeout: 90_000 }, async t => {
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
	const daemon = await startDaemon(t, setup.env, setup.daemonCwd);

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
	assert.match(submit2Res.stdout, /Queue position:\s*2/);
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

	const settledText = runCli(["status", "unattended-cmd"], setup.env);
	assert.equal(settledText.status, 0, settledText.stderr);
	assert.match(settledText.stdout, /State:\s*ended/i);
	assert.match(settledText.stdout, /run-1/);
	assert.match(settledText.stdout, /run-2/);
	assert.match(settledText.stdout, /settled/i);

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
	const attempt = (inspected.data as { attempts: Array<{ settlement?: { capacity_release: string } }> }).attempts[0];
	assert.equal(attempt?.settlement?.capacity_release, "released");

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
		() => new RegExp(`\\[factory-daemon\\] \\[warning\\] Factory ${failFac.factory_id}:`).test(daemon.stderr()),
		`expected watcher warning alert in daemon log\ndaemon stderr:\n${daemon.stderr()}`,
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

	// Success case: settled run removes its fake hc terminal, marks pane closed, and keeps manifest.status === "applied".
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

	// Failure case: close failure surfaces in retirement_diagnostics without rolling back settlement.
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
	const afterErr = ops({ action: "inspect", factory_id: failFac.factory_id });
	assert.equal(afterErr.capacity.factory_slot, "free");
	assert.equal(afterErr.capacity.checkout_slot, "free");
});
