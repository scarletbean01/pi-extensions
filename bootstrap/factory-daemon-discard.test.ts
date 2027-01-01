/** `pi-factory discard` at the process seam: a real daemon, command nodes and the fake `hc`; no model is called. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { factoryOperations } from "../factory/operations.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { setupFakeHcOnPath } from "./test-support/fake-hc-path.ts";
import { gate, probeCommand } from "./test-harness.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PI_FACTORY_BIN = join(REPO_ROOT, "pi-factory");
const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 30_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out: ${message}`);
		await new Promise(r => setTimeout(r, 50));
	}
}

interface QueueInput {
	input_id: string;
	reference: string;
	disposition: string;
	run_outcome: string | null;
	attempt_state: string | null;
	has_pending_restart?: boolean;
}

/** Scratch agent, state and checkout directories with the fake `hc` on PATH. */
async function scratch(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pi-fd-discard-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const fakeHc = setupFakeHcOnPath(root);
	t.after(fakeHc.cleanup);
	// `hc run` fails while this file exists, so a launch is proven never to have released.
	const failHc = join(root, "fail-hc-run");
	const shimBin = join(root, "hc-shim-bin");
	mkdirSync(shimBin, { recursive: true });
	writeFileSync(
		join(shimBin, "hc"),
		`#!/bin/sh\nif [ "$1" = "run" ] && [ -f ${JSON.stringify(failHc)} ]; then\n  cat ${JSON.stringify(failHc)} >&2\n  exit 1\nfi\nexec ${JSON.stringify(fakeHc.executablePath)} "$@"\n`,
		{ mode: 0o755 },
	);
	const dirs = { home: join(root, "home"), xdg: join(root, "xdg"), state: join(root, "state"), coord: join(root, "coord"), agent: join(root, "agent"), checkout: join(root, "checkout") };
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
	writeFileSync(join(dirs.agent, "trust.json"), JSON.stringify({ [dirs.checkout]: true }), "utf8");
	const env: NodeJS.ProcessEnv = {
		PATH: `${shimBin}:${fakeHc.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: dirs.home,
		XDG_DATA_HOME: dirs.xdg,
		PI_CODING_AGENT_DIR: dirs.agent,
		PI_FACTORY_STATE_DIR: dirs.state,
		PI_BOOTSTRAP_STATE_DIR: dirs.state,
		PI_FACTORY_COORDINATION_DIR: dirs.coord,
		PI_BOOTSTRAP_HOST: "hc",
	};
	const ops = factoryOperations(join(dirs.state, "factories.sqlite"), serviceFixture(t).service, { coordinationPath: join(dirs.coord, "factory-coordination.sqlite") });

	// Each run writes `started`, then waits for `finish`; it consumes that file and exits with its text as the code.
	const started = join(root, "started");
	const finish = join(root, "finish");
	const script = `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(started)}, "1");
const until = Date.now() + 90000;
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(finish)})) {
    const code = Number(fs.readFileSync(${JSON.stringify(finish)}, "utf8"));
    fs.rmSync(${JSON.stringify(finish)});
    process.exit(code);
  }
  if (Date.now() > until || !fs.existsSync(${JSON.stringify(root)})) process.exit(1);
}, 50);`;

	const publish = (name: string, extra: { script?: string; restart?: { max_restarts: number } } = {}) => ops({
		action: "publish",
		name,
		sessionModel,
		draft: {
			project_cwd: dirs.checkout,
			topology: "graph",
			task: "Run command",
			agents: [{ node_id: "cmd", kind: "command", sub_task: "Run command", command: process.execPath, args: ["-e", extra.script ?? script] }],
			...(extra.restart ? { restart: extra.restart } : {}),
		},
	});

	const cli = (args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) =>
		spawnSync(PI_FACTORY_BIN, args, { encoding: "utf8", env: options.env ?? env, input: options.input, timeout: 30_000 });

	const startDaemon = async () => {
		let stderr = "";
		const child = spawn(PI_FACTORY_BIN, ["serve"], { env, cwd: dirs.checkout, stdio: ["ignore", "ignore", "pipe"] });
		child.stderr.on("data", chunk => { stderr += chunk.toString(); });
		t.after(async () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			child.kill("SIGTERM");
			await new Promise<void>(done => {
				const timer = setTimeout(() => { child.kill("SIGKILL"); }, 5_000);
				child.once("exit", () => { clearTimeout(timer); done(); });
			});
		});
		await waitFor(() => existsSync(join(dirs.state, "daemon.sock")) || child.exitCode !== null, `daemon did not start\n${stderr}`);
		assert.equal(child.exitCode, null, `daemon exited early\n${stderr}`);
		return { stderr: () => stderr };
	};

	const add = (name: string) => {
		const res = cli(["add", name, "--yes"]);
		assert.equal(res.status, 0, `add stderr: ${res.stderr}`);
	};
	const submit = (factory: string, reference: string, brief = `brief of ${reference}`): string => {
		const res = cli(["submit", factory, reference, "--json"], { input: brief });
		assert.equal(res.status, 0, `submit stderr: ${res.stderr}`);
		return (JSON.parse(res.stdout) as { input_id: string }).input_id;
	};
	const inputs = (factory: string): QueueInput[] => {
		const res = cli(["status", factory, "--json"]);
		assert.equal(res.status, 0, `status stderr: ${res.stderr}`);
		return (JSON.parse(res.stdout) as { queue: { inputs: QueueInput[] } }).queue.inputs;
	};
	const input = (factory: string, reference: string): QueueInput => {
		const row = inputs(factory).find(item => item.reference === reference);
		assert.ok(row, `no input ${reference} in ${factory}`);
		return row;
	};

	/**
	 * Run the CLI on a pseudo-terminal. Each step waits for `expect` to be printed after the
	 * previous step's match, runs `before`, then types `send`.
	 */
	const terminal = (args: string[], steps: Array<{ expect: string; send: string; before?: string[] }>) => {
		const py = `
import json, os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
proc = subprocess.Popen(json.loads(sys.argv[1]), stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
steps = json.loads(sys.argv[2])
out = bytearray()
done = 0
seen = 0
deadline = time.time() + 25
while time.time() < deadline:
    if done < len(steps):
        at = out.find(steps[done]["expect"].encode(), seen)
        if at >= 0:
            seen = at + len(steps[done]["expect"].encode())
            if steps[done].get("before"):
                subprocess.run(steps[done]["before"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
            os.write(master, steps[done]["send"].encode())
            done += 1
            continue
    ready, _, _ = select.select([master], [], [], 0.1)
    if ready:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            break
        if not chunk:
            break
        out.extend(chunk)
    elif proc.poll() is not None:
        break
if proc.poll() is None:
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        proc.kill()
proc.wait()
os.close(master)
sys.stdout.buffer.write(out)
sys.exit(proc.returncode if proc.returncode >= 0 else 99)
`;
		const res = spawnSync("python3", ["-c", py, JSON.stringify([PI_FACTORY_BIN, ...args]), JSON.stringify(steps)], { encoding: "utf8", env, timeout: 40_000 });
		return { status: res.status, output: `${res.stdout}${res.stderr}`.replaceAll("\r", "") };
	};

	const ready = gate(t, await probeCommand("pi", ["--version"], env)) && gate(t, await probeCommand("python3", ["--version"], env));
	return { root, env, dirs, ops, started, finish, failHc, publish, cli, startDaemon, add, submit, inputs, input, terminal, ready };
}

/** A daemon managing one factory whose first input is running and whose other references are queued. */
async function runningFactory(t: TestContext, name: string, queued: string[] = []) {
	const s = await scratch(t);
	if (!s.ready) return undefined;
	const published = s.publish(name);
	const daemon = await s.startDaemon();
	s.add(name);
	const ids: Record<string, string> = { "run-ref": s.submit(name, "run-ref") };
	await waitFor(() => existsSync(s.started), `command did not start\n${daemon.stderr()}`);
	await waitFor(() => s.input(name, "run-ref").attempt_state === "released", "run not released");
	for (const reference of queued) ids[reference] = s.submit(name, reference);
	return { ...s, published, daemon, ids };
}

const LIST_PROMPT = "Filter:";
const CONFIRM_PROMPT = "Proceed? [y/N]";

test("pi-factory discard <factory> <input-id> discards a queued input after confirmation", { timeout: 120_000 }, async t => {
	const s = await runningFactory(t, "disc-queued", ["q-one", "q-two"]);
	if (!s) return;

	const noYes = s.cli(["discard", "disc-queued", s.ids["q-one"]!]);
	assert.equal(noYes.status, 2, noYes.stderr);
	assert.match(noYes.stderr, /Discard unstarted factory input\?/);
	assert.match(noYes.stderr, /reference q-one/);
	assert.match(noYes.stderr, /re-run with --yes/);
	assert.equal(s.input("disc-queued", "q-one").disposition, "queued");

	const declined = s.terminal(["discard", "disc-queued", s.ids["q-one"]!], [{ expect: CONFIRM_PROMPT, send: "n\n" }]);
	assert.equal(declined.status, 1, declined.output);
	assert.match(declined.output, /Cancelled; nothing changed/);
	assert.equal(s.input("disc-queued", "q-one").disposition, "queued");

	const done = s.cli(["discard", "disc-queued", s.ids["q-one"]!, "--yes"]);
	assert.equal(done.status, 0, done.stderr);
	assert.equal((JSON.parse(done.stdout) as { disposition: string }).disposition, "discarded");
	assert.equal(s.input("disc-queued", "q-one").disposition, "discarded");
	assert.equal(s.input("disc-queued", "q-two").disposition, "queued");

	const again = s.cli(["discard", "disc-queued", s.ids["q-one"]!, "--yes"]);
	assert.equal(again.status, 1, again.stderr);
	assert.match(again.stderr, /Discard refused: input is discarded/);
});

test("pi-factory discard cancels the running input, saying it is a cancellation", { timeout: 120_000 }, async t => {
	const s = await runningFactory(t, "disc-running");
	if (!s) return;

	const noYes = s.cli(["discard", "disc-running", s.ids["run-ref"]!]);
	assert.equal(noYes.status, 2, noYes.stderr);
	assert.match(noYes.stderr, /Cancel running factory input\?/);
	assert.match(noYes.stderr, /This is a cancellation, not a discard/);
	assert.match(noYes.stderr, /capacity stays held until the run settles/);
	assert.match(noYes.stderr, /pi-factory clear /);
	assert.doesNotMatch(noYes.stderr, /\/factory /);
	assert.equal(s.input("disc-running", "run-ref").attempt_state, "released");

	const done = s.cli(["discard", "disc-running", s.ids["run-ref"]!, "--yes"]);
	assert.equal(done.status, 0, done.stderr);
	assert.equal((JSON.parse(done.stdout) as { cancelled: boolean }).cancelled, true);
	await waitFor(() => s.input("disc-running", "run-ref").run_outcome === "cancelled", `run not cancelled\n${s.daemon.stderr()}`);
	assert.notEqual(s.input("disc-running", "run-ref").disposition, "discarded");
});

test("pi-factory discard <factory> shows an arrow-key chooser; one entry is chosen per command", { timeout: 180_000 }, async t => {
	const s = await runningFactory(t, "disc-list", ["q-one", "q-two"]);
	if (!s) return;

	for (const send of ["\x1b", "\x03", "\x04"]) {
		const cancelled = s.terminal(["discard", "disc-list"], [{ expect: LIST_PROMPT, send }]);
		assert.equal(cancelled.status, 1, `${JSON.stringify(send)}: ${cancelled.output}`);
		assert.match(cancelled.output, /nothing changed/i);
		assert.doesNotMatch(cancelled.output, /Proceed\?/);
	}

	// Arrow Down selects #2 (q-one), Enter picks, then decline confirmation.
	const declined = s.terminal(["discard", "disc-list"], [{ expect: LIST_PROMPT, send: "\x1b[B\r" }, { expect: CONFIRM_PROMPT, send: "n\n" }]);
	assert.equal(declined.status, 1, declined.output);
	assert.match(declined.output, /Select work to discard or cancel in disc-list \(/);
	assert.match(declined.output, /#1 run-ref — brief of run-ref \[running — cancels run\]/);
	assert.match(declined.output, /#2 q-one — brief of q-one \[queued\]/);
	assert.match(declined.output, /#3 q-two — brief of q-two \[queued\]/);
	assert.match(declined.output, /reference q-one/);
	assert.deepEqual(s.inputs("disc-list").map(row => row.disposition), ["running", "queued", "queued"]);

	// Typing filters on the whole label (pick q-two by typing its reference).
	const picked = s.terminal(["discard", "disc-list"], [{ expect: LIST_PROMPT, send: "q-two\r" }, { expect: CONFIRM_PROMPT, send: "y\n" }]);
	assert.equal(picked.status, 0, picked.output);
	assert.deepEqual(s.inputs("disc-list").map(row => row.disposition), ["running", "queued", "discarded"]);

	const yes = s.terminal(["discard", "disc-list", "--yes"], [{ expect: LIST_PROMPT, send: "\x1b[B\r" }]);
	assert.equal(yes.status, 0, yes.output);
	assert.doesNotMatch(yes.output, /Proceed\?/);
	assert.deepEqual(s.inputs("disc-list").map(row => row.disposition), ["running", "discarded", "discarded"]);

	const running = s.terminal(["discard", "disc-list"], [{ expect: LIST_PROMPT, send: "\r" }, { expect: CONFIRM_PROMPT, send: "y\n" }]);
	assert.equal(running.status, 0, running.output);
	assert.match(running.output, /This is a cancellation, not a discard/);
	await waitFor(() => s.input("disc-list", "run-ref").run_outcome === "cancelled", `run not cancelled\n${s.daemon.stderr()}`);

	await waitFor(() => s.input("disc-list", "run-ref").disposition === "settled", "run not settled");
	const empty = s.terminal(["discard", "disc-list"], []);
	assert.equal(empty.status, 0, empty.output);
	assert.match(empty.output, /Nothing to discard or cancel in disc-list \(/);
});

test("an entry picked from the list is not turned into a different action when its state changes", { timeout: 120_000 }, async t => {
	const s = await runningFactory(t, "disc-race", ["q-one"]);
	if (!s) return;

	// The queued input starts running while the list is open: a discard must not become a cancellation.
	const waitForNext = [process.execPath, "-e", `const fs = require("node:fs"); const { spawnSync } = require("node:child_process");
fs.writeFileSync(${JSON.stringify(s.finish)}, "0");
for (let i = 0; i < 300; i++) {
  const res = spawnSync(${JSON.stringify(PI_FACTORY_BIN)}, ["status", "disc-race", "--json"], { encoding: "utf8" });
  const row = JSON.parse(res.stdout).queue.inputs.find(item => item.reference === "q-one");
  if (row.attempt_state === "released") process.exit(0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
process.exit(1);`];
	const raced = s.terminal(["discard", "disc-race", "--yes"], [{ expect: LIST_PROMPT, send: "\x1b[B\r", before: waitForNext }]);
	assert.equal(raced.status, 1, raced.output);
	assert.match(raced.output, /Discard refused: input is running/);
	assert.equal(s.input("disc-race", "q-one").attempt_state, "released");
	assert.equal(s.input("disc-race", "q-one").disposition, "running");

	// The picked run ends while the list is open: the cancellation has nothing to act on.
	const endRun = [process.execPath, "-e", `const fs = require("node:fs"); const { spawnSync } = require("node:child_process");
fs.writeFileSync(${JSON.stringify(s.finish)}, "0");
for (let i = 0; i < 300; i++) {
  const res = spawnSync(${JSON.stringify(PI_FACTORY_BIN)}, ["status", "disc-race", "--json"], { encoding: "utf8" });
  if (JSON.parse(res.stdout).queue.inputs.find(item => item.reference === "q-one").disposition === "settled") process.exit(0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
process.exit(1);`];
	const ended = s.terminal(["discard", "disc-race", "--yes"], [{ expect: LIST_PROMPT, send: "\r", before: endRun }]);
	assert.equal(ended.status, 1, ended.output);
	assert.match(ended.output, /no longer running; nothing changed/);
});

test("pi-factory discard without a factory asks for one only when more than one has work", { timeout: 180_000 }, async t => {
	const s = await runningFactory(t, "disc-first", ["q-one"]);
	if (!s) return;
	s.publish("disc-second");
	s.add("disc-second");

	const one = s.terminal(["discard"], [{ expect: LIST_PROMPT, send: "\x1b" }]);
	assert.equal(one.status, 1, one.output);
	assert.doesNotMatch(one.output, /Select a factory/);
	assert.match(one.output, /Selected factory: disc-first \(/);
	assert.match(one.output, /Select work to discard or cancel in disc-first \(/);

	// Same checkout, so this input waits behind the first factory's run.
	s.submit("disc-second", "other-ref");
	const cancelled = s.terminal(["discard"], [{ expect: LIST_PROMPT, send: "\x1b" }]);
	assert.equal(cancelled.status, 1, cancelled.output);
	assert.match(cancelled.output, /Select a factory to discard or cancel work from/);
	assert.match(cancelled.output, /disc-first \([^)]+\) — 1 discardable, 1 running/);
	assert.match(cancelled.output, /disc-second \([^)]+\) — 1 discardable/);
	assert.doesNotMatch(cancelled.output, /Select work/);

	const done = s.terminal(["discard"], [
		{ expect: LIST_PROMPT, send: "disc-second\r" },
		{ expect: LIST_PROMPT, send: "\r" },
		{ expect: CONFIRM_PROMPT, send: "y\n" },
	]);
	assert.equal(done.status, 0, done.output);
	assert.equal(s.input("disc-second", "other-ref").disposition, "discarded");
	assert.equal(s.input("disc-first", "q-one").disposition, "queued");
});

test("pi-factory discard removes a failed launch and a pending restart", { timeout: 180_000 }, async t => {
	const s = await scratch(t);
	if (!s.ready) return;
	s.publish("disc-failed");
	s.publish("disc-restart", { restart: { max_restarts: 2 } });
	const daemon = await s.startDaemon();
	s.add("disc-failed");
	s.add("disc-restart");

	writeFileSync(s.failHc, "fake-hc-launch-boom", "utf8");
	const failedId = s.submit("disc-failed", "boom-ref");
	await waitFor(() => s.input("disc-failed", "boom-ref").attempt_state === "proven_not_released", `launch did not fail\n${daemon.stderr()}`);
	rmSync(s.failHc);

	const listed = s.terminal(["discard", "disc-failed"], [{ expect: LIST_PROMPT, send: "\x1b" }]);
	assert.match(listed.output, /#1 boom-ref — brief of boom-ref \[failed launch, not released\]/);
	const failed = s.cli(["discard", "disc-failed", failedId, "--yes"]);
	assert.equal(failed.status, 0, failed.stderr);
	assert.equal(s.input("disc-failed", "boom-ref").disposition, "discarded");

	// A stopped factory keeps the restart pending after its run fails.
	const restartId = s.submit("disc-restart", "again-ref");
	await waitFor(() => existsSync(s.started), `command did not start\n${daemon.stderr()}`);
	assert.equal(s.cli(["stop", "disc-restart", "--yes"]).status, 0);
	writeFileSync(s.finish, "1");
	await waitFor(() => s.input("disc-restart", "again-ref").has_pending_restart === true, `no pending restart\n${daemon.stderr()}`);

	const noYes = s.cli(["discard", "disc-restart", restartId]);
	assert.equal(noYes.status, 2, noYes.stderr);
	assert.match(noYes.stderr, /Call off pending factory restart\?/);
	const calledOff = s.terminal(["discard", "disc-restart"], [{ expect: LIST_PROMPT, send: "\r" }, { expect: CONFIRM_PROMPT, send: "y\n" }]);
	assert.equal(calledOff.status, 0, calledOff.output);
	assert.match(calledOff.output, /again-ref — brief of again-ref \[pending restart 1\/2\]/);
	assert.notEqual(s.input("disc-restart", "again-ref").has_pending_restart, true);
});

test("pi-factory discard without a terminal and without an input ID fails with the usage text", { timeout: 120_000 }, async t => {
	const s = await runningFactory(t, "disc-notty", ["q-one"]);
	if (!s) return;

	for (const args of [["discard"], ["discard", "disc-notty"], ["discard", "--yes"], ["discard", "disc-notty", "--yes"]]) {
		const res = s.cli(args, { input: "1\ny\n" });
		assert.equal(res.status, 2, `${args.join(" ")}: ${res.stderr}`);
		assert.match(res.stderr, /pi-factory discard \[<factory> \[<input>\]\] \[--yes\]/);
		assert.equal(res.stdout, "");
	}
	assert.deepEqual(s.inputs("disc-notty").map(row => row.disposition), ["running", "queued"]);
});

test("pi-factory discard refuses a down daemon, unmanaged factories and worker sessions", { timeout: 120_000 }, async t => {
	const s = await scratch(t);
	if (!s.ready) return;
	s.publish("disc-unmanaged");

	const usage = s.cli(["discard", "--help"]);
	assert.match(usage.stdout, /pi-factory discard \[<factory> \[<input>\]\] \[--yes\]/);
	const extra = s.cli(["discard", "a", "b", "c"]);
	assert.equal(extra.status, 2, extra.stderr);

	for (const args of [["discard", "disc-unmanaged", "some-input", "--yes"]]) {
		const down = s.cli(args);
		assert.equal(down.status, 3, down.stderr);
		assert.match(down.stderr, /Start it with `pi-factory serve`/);
	}
	const downList = s.terminal(["discard"], []);
	assert.equal(downList.status, 3, downList.output);
	assert.match(downList.output, /Start it with `pi-factory serve`/);

	const worker = { ...s.env, PI_BOOTSTRAP_WORKER: "1" };
	for (const args of [["discard"], ["discard", "disc-unmanaged", "some-input", "--yes"]]) {
		const refused = s.cli(args, { env: worker });
		assert.equal(refused.status, 1, refused.stderr);
		assert.match(refused.stderr, /Bootstrap worker session/);
	}

	await s.startDaemon();
	const nothing = s.terminal(["discard"], []);
	assert.equal(nothing.status, 0, nothing.output);
	assert.match(nothing.output, /Nothing to discard or cancel/);

	const direct = s.cli(["discard", "disc-unmanaged", "some-input", "--yes"]);
	assert.equal(direct.status, 1, direct.stderr);
	assert.match(direct.stderr, /not managed by this daemon.*pi-factory add /);
	const listed = s.terminal(["discard", "disc-unmanaged"], []);
	assert.equal(listed.status, 1, listed.output);
	assert.match(listed.output, /not managed by this daemon.*pi-factory add /);
});

test("pi-factory discard without a factory offers only daemon-managed work and says how to hand over the rest", { timeout: 120_000 }, async t => {
	const s = await scratch(t);
	if (!s.ready) return;
	const published = s.publish("disc-released");
	await s.startDaemon();
	s.add("disc-released");
	assert.equal(s.cli(["stop", "disc-released", "--yes"]).status, 0);
	assert.equal(s.cli(["resume", "disc-released"]).status, 0);
	s.publish("disc-holder");
	s.add("disc-holder");
	s.submit("disc-holder", "hold-ref");
	await waitFor(() => existsSync(s.started), "command did not start");
	s.submit("disc-released", "left-ref");
	assert.equal(s.cli(["remove", "disc-released", "--yes"]).status, 0);

	const mixed = s.terminal(["discard"], [{ expect: LIST_PROMPT, send: "\x1b" }]);
	assert.match(mixed.output, /Select work to discard or cancel in disc-holder \(/);
	assert.match(mixed.output, new RegExp(`"disc-released" \\(${published.factory_id}\\) is not managed by this daemon.*pi-factory add`));

	const holderId = s.input("disc-holder", "hold-ref").input_id;
	assert.equal(s.cli(["discard", "disc-holder", holderId, "--yes"]).status, 0);
	await waitFor(() => s.input("disc-holder", "hold-ref").disposition === "settled", "run not settled");
	const onlyUnmanaged = s.terminal(["discard"], []);
	assert.equal(onlyUnmanaged.status, 1, onlyUnmanaged.output);
	assert.match(onlyUnmanaged.output, /"disc-released" .*not managed by this daemon.*pi-factory add/);
});

test("pi-factory discard reports a run that cannot settle as needing operator clearance", { timeout: 120_000 }, async t => {
	const s = await scratch(t);
	if (!s.ready) return;
	// The command kills its own runner, so no result is ever recorded.
	s.publish("disc-stuck", { script: `require("node:fs").writeFileSync(${JSON.stringify(s.started)}, "1"); process.kill(process.ppid, "SIGKILL");` });
	const daemon = await s.startDaemon();
	s.add("disc-stuck");
	const inputId = s.submit("disc-stuck", "stuck-ref");
	await waitFor(() => existsSync(s.started), `command did not start\n${daemon.stderr()}`);
	await waitFor(
		() => s.terminal(["discard", "disc-stuck"], [{ expect: LIST_PROMPT, send: "\x1b" }]).output.includes("needs operator clearance"),
		`run never needed clearance\n${s.cli(["status", "disc-stuck"]).stdout}\n${daemon.stderr()}`,
	);

	const noYes = s.cli(["discard", "disc-stuck", inputId]);
	assert.equal(noYes.status, 2, noYes.stderr);
	assert.match(noYes.stderr, /Cancel running factory input\?/);
	assert.match(noYes.stderr, /cannot settle and needs operator clearance \(pi-factory clear /);

	const done = s.cli(["discard", "disc-stuck", inputId, "--yes"]);
	assert.match(done.stderr, /needs operator clearance \(pi-factory clear /);
	assert.equal(s.input("disc-stuck", "stuck-ref").attempt_state, "released");
});
