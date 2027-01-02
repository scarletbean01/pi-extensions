import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { clipGraphText } from "./graph-view.ts";
import { formatStatusDetail, formatStatusList, monitorDetail, monitorList } from "../factory/status-view.ts";
import { CLEAR_SAFETY_REMINDER, type StatusDetailResult, type StatusListResult } from "../factory/status.ts";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority, type ClearanceDecision } from "../factory/operations.ts";
import { buildInputRow } from "./factory-records.ts";
import { createRequest, directionProcess, inTransaction, openRequestDatabase } from "./factory-requests.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { claimOutcome } from "./cancellation.ts";
import { claimHandoff, offerHandoff } from "./handoff.ts";
import { finalizeReview, reserveRevision, reviewLoopFor, revisionExhaustionReason } from "./review-loop.ts";
import { atomicJson, completionRecord, dispositionPath, dispositionRecord, readJson, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { assertStateDirUnchanged, snapshotStateDir } from "./test-support/factory-viewer-fixture.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PI_FACTORY_BIN = join(REPO_ROOT, "pi-factory");
const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

function makeEnv(root: string): NodeJS.ProcessEnv {
	const home = join(root, "home");
	const stateDir = join(root, "state");
	for (const dir of [home, stateDir]) mkdirSync(dir, { recursive: true });
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		XDG_DATA_HOME: join(root, "xdg"),
		PI_CODING_AGENT_DIR: join(root, "agent"),
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: stateDir,
	};
}

function runCli(args: string[], env: NodeJS.ProcessEnv) {
	return spawnSync(PI_FACTORY_BIN, args, { encoding: "utf8", env, timeout: 30_000 });
}

function firstScreenFrame(output: string): string {
	const marker = "\u001b[?2026h\u001b[H";
	const start = output.indexOf(marker);
	assert.notEqual(start, -1, "monitor must redraw its screen");
	const contentStart = start + marker.length;
	const nextFrame = output.indexOf(marker, contentStart);
	const restore = output.indexOf("\u001b[?25h", contentStart);
	const end = [nextFrame, restore].filter(value => value !== -1).reduce((left, right) => Math.min(left, right), output.length);
	return output.slice(contentStart, end).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
}

function assertPtyRestored(output: string, exitCode = 0): void {
	assert.match(output, new RegExp(`__PTY_EXIT__=${exitCode}(?:\\n|$)`), output);
	assert.match(output, /__PTY_RESTORED__=True/);
	assert.match(output, /__ALT_RESTORED__=True/);
	assert.match(output, /__CURSOR_RESTORED__=True/);
}

function assertLinesFit(frame: string, columns: number): void {
	for (const [index, line] of frame.split("\n").entries()) {
		assert.equal(clipGraphText(line, columns), line, `line ${index + 1} exceeds ${columns} terminal cells: ${line}`);
	}
}

function runInPty(args: string[], env: NodeJS.ProcessEnv, seconds = 0.4, columns = 28, rows = 24, signalMode = "SIGINT") {
	const python = String.raw`
import fcntl, json, os, select, signal, socket, struct, sys, termios, time
mode = sys.argv[5]
slow_probe = mode.startswith("slow-probe-")
signal_name = mode.removeprefix("slow-probe-") if slow_probe else ("SIGINT" if mode in ("daemon-transition", "ctrl-c-key", "resize", "takeover", "advance-error") else mode)
daemon_listener = None
daemon_connection = None
daemon_pings = 0
if mode in ("daemon-transition", "takeover", "advance-error") or slow_probe:
    daemon_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    daemon_listener.bind(os.environ["PI_FACTORY_DAEMON_SOCKET"])
    daemon_listener.listen(4)
    daemon_listener.setblocking(False)
pid, fd = os.forkpty()
if pid == 0:
    os.execve(sys.argv[1], [sys.argv[1], *sys.argv[6:]], os.environ.copy())
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", int(sys.argv[4]), int(sys.argv[3]), 0, 0))
before = termios.tcgetattr(fd)
out = bytearray()
frame_times = []
status = None
interrupt_at = None
quit_restored = False
quit_exited = False
repaired = False
repair_source = os.environ.get("PI_FACTORY_TEST_REPAIR_FROM")
repair_target = os.environ.get("PI_FACTORY_TEST_REPAIR_TARGET")

def receive(wait):
    global repaired, daemon_listener, daemon_connection, daemon_pings
    readers = [fd]
    if daemon_listener is not None: readers.append(daemon_listener)
    ready, _, _ = select.select(readers, [], [], wait)
    if not ready: return False
    progressed = False
    if fd in ready:
        try: chunk = os.read(fd, 65536)
        except OSError: chunk = b""
        if chunk:
            out.extend(chunk)
            count = out.count(b"\x1b[?2026h")
            while len(frame_times) < count: frame_times.append(time.monotonic())
            if not repaired and repair_source and repair_target and b"Status unavailable:" in out:
                import shutil
                shutil.copyfile(repair_source, repair_target)
                repaired = True
            progressed = True
    if daemon_listener is not None and daemon_listener in ready:
        connection, _ = daemon_listener.accept()
        connection.settimeout(2)
        request_bytes = b""
        while b"\n" not in request_bytes:
            chunk = connection.recv(65536)
            if not chunk: break
            request_bytes += chunk
        # A monitor that is signalled aborts its probe, possibly before this side has served it.
        if b"\n" not in request_bytes:
            connection.close()
            return True
        request = json.loads(request_bytes.splitlines()[0])
        daemon_pings += 1
        if slow_probe and daemon_pings > 1:
            daemon_connection = connection
        else:
            data = {"pid": 12345}
            if mode == "takeover": data["takeover_failures"] = json.loads(os.environ["PI_FACTORY_TEST_TAKEOVER_FAILURES"])
            if mode == "advance-error": data["advance_errors"] = json.loads(os.environ["PI_FACTORY_TEST_ADVANCE_ERRORS"])
            response = {"id": request["id"], "ok": True, "data": data, "messages": []}
            try: connection.sendall(json.dumps(response).encode() + b"\n")
            except BrokenPipeError: pass
            connection.close()
            if mode == "daemon-transition":
                daemon_listener.close()
                daemon_listener = None
        progressed = True
    return progressed

def poll_exit():
    global status
    if status is not None: return
    try:
        got, observed = os.waitpid(pid, os.WNOHANG)
        if got: status = observed
    except ChildProcessError:
        status = 0

startup_deadline = time.monotonic() + 5
while b"\x1b[?1049h" not in out and time.monotonic() < startup_deadline:
    receive(0.05)
    poll_exit()
    if status is not None: break
started = b"\x1b[?1049h" in out
if started and status is None:
    if slow_probe:
        probe_deadline = time.monotonic() + 2
        while daemon_pings < 2 and time.monotonic() < probe_deadline and status is None:
            receive(0.05)
            poll_exit()
    elif mode == "resize":
        deadline = time.monotonic() + 4
        while b"No factories published." not in out and time.monotonic() < deadline and status is None:
            receive(0.05)
            poll_exit()
        if b"No factories published." in out and status is None:
            offset = len(out)
            fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 1, 8, 0, 0))
            deadline = time.monotonic() + 4
            while b"\x1b[?2026h\x1b[H\x1b[2KDown" not in out[offset:] and time.monotonic() < deadline and status is None:
                receive(0.05)
                poll_exit()
    else:
        deadline = time.monotonic() + float(sys.argv[2])
        while time.monotonic() < deadline and status is None:
            receive(min(0.05, max(0, deadline - time.monotonic())))
            poll_exit()
    if status is None and signal_name == "SIGQUIT":
        interrupt_at = time.monotonic()
        try: os.kill(pid, signal.SIGQUIT)
        except OSError: pass
        quit_deadline = time.monotonic() + 1
        while out.count(b"\x1b[?1049l") < 1 and time.monotonic() < quit_deadline and status is None:
            receive(0.05)
            poll_exit()
        quit_restored = out.count(b"\x1b[?1049l") >= 1
        quit_exit_deadline = time.monotonic() + 1
        while status is None and time.monotonic() < quit_exit_deadline:
            receive(0.05)
            poll_exit()
        quit_exited = status is not None
        if status is None:
            try: os.kill(pid, signal.SIGINT)
            except OSError: pass
    elif status is None and signal_name == "SIGTSTP":
        try: os.kill(pid, signal.SIGTSTP)
        except OSError: pass
        suspend_deadline = time.monotonic() + 3
        stopped = False
        while not stopped and time.monotonic() < suspend_deadline and status is None:
            receive(0.05)
            poll_exit()
            try:
                got, observed = os.waitpid(pid, os.WNOHANG | os.WUNTRACED)
                if got and os.WIFSTOPPED(observed): stopped = True
                elif got: status = observed
            except ChildProcessError:
                status = 0
        if stopped and out.count(b"\x1b[?1049l") >= 1 and status is None:
            try: os.kill(pid, signal.SIGCONT)
            except OSError: pass
            resume_deadline = time.monotonic() + 3
            while out.count(b"\x1b[?1049h") < 2 and time.monotonic() < resume_deadline and status is None:
                receive(0.05)
                poll_exit()
        if status is None:
            interrupt_at = time.monotonic()
            try: os.kill(pid, signal.SIGINT)
            except OSError: pass
    elif status is None:
        interrupt_at = time.monotonic()
        try:
            if mode == "ctrl-c-key": os.write(fd, b"\x03")
            else: os.kill(pid, getattr(signal, signal_name))
        except OSError: pass
end = time.monotonic() + 3
while status is None and time.monotonic() < end:
    receive(0.05)
    poll_exit()
if status is None:
    os.kill(pid, 9)
    _, status = os.waitpid(pid, 0)
quiet_deadline = time.monotonic() + 0.2
while time.monotonic() < quiet_deadline:
    if receive(0.05): quiet_deadline = time.monotonic() + 0.2
    else: break
after = termios.tcgetattr(fd)
print(out.decode("utf-8", "replace"), end="")
print("\n__PTY_EXIT__=" + str(os.waitstatus_to_exitcode(status)))
print("__PTY_RESTORED__=" + str(before == after))
print("__ALT_RESTORED__=" + str(b"\x1b[?1049l" in out))
print("__CURSOR_RESTORED__=" + str(b"\x1b[?25h" in out))
print("__SIGQUIT_RESTORED__=" + str(quit_restored))
print("__SIGQUIT_EXITED__=" + str(quit_exited))
print("__DAEMON_PINGS__=" + str(daemon_pings))
print("__FRAME_TIMES__=" + json.dumps(frame_times))
print("__REPAIRED__=" + str(repaired))
print("__PTY_INTERRUPT_MS__=" + (str(round((time.monotonic() - interrupt_at) * 1000)) if interrupt_at is not None else "not-sent"))
`;
	return spawnSync("python3", ["-c", python, PI_FACTORY_BIN, String(seconds), String(columns), String(rows), signalMode, ...args], {
		encoding: "utf8",
		env,
		timeout: 15_000,
	});
}

test("pi-factory monitor rejects a non-positive refresh interval", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-interval-"));
	try {
		const result = runCli(["monitor", "--interval", "0"], makeEnv(root));
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /interval.*positive/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor refreshes status in place and restores the terminal on Ctrl-C", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-pty-"));
	try {
		const env = makeEnv(root);
		const before = snapshotStateDir(root);
		const status = runCli(["status"], env);
		assert.equal(status.status, 0, `stderr: ${status.stderr}`);
		const monitor = runInPty(["monitor", "--interval", "0.1"], env, 0.45, 28, 24, "ctrl-c-key");
		assert.equal(monitor.status, 0, `stderr: ${monitor.stderr}`);
		assert.match(monitor.stdout, /monitor 0\.1s/);
		assert.ok((monitor.stdout.match(/No factories published\./g) ?? []).length >= 2, monitor.stdout);
		assertPtyRestored(monitor.stdout);
		assert.ok(monitor.stdout.includes("\u001b[?25l"));
		assert.ok(monitor.stdout.includes("\u001b[?25h"));
		assert.ok((JSON.parse(/__FRAME_TIMES__=(\[[^\n]*\])/.exec(monitor.stdout)?.[1] ?? "[]") as number[]).length >= 2);
		assertStateDirUnchanged(root, before, "monitor refresh");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor restores screen on SIGQUIT and around SIGTSTP/SIGCONT", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-signals-"));
	try {
		const quit = runInPty(["monitor", "--interval", "0.1"], makeEnv(root), 0.1, 28, 24, "SIGQUIT");
		assert.equal(quit.status, 0, `stderr: ${quit.stderr}`);
		assertPtyRestored(quit.stdout);
		assert.match(quit.stdout, /__SIGQUIT_RESTORED__=True/);
		assert.match(quit.stdout, /__SIGQUIT_EXITED__=True/);

		const suspended = runInPty(["monitor", "--interval", "0.1"], makeEnv(root), 0.1, 28, 24, "SIGTSTP");
		assert.equal(suspended.status, 0, `stderr: ${suspended.stderr}`);
		assertPtyRestored(suspended.stdout);
		assert.ok((suspended.stdout.match(/\u001b\[\?1049h/g) ?? []).length >= 2, "monitor should re-enter the alternate screen after SIGCONT");
		assert.ok((suspended.stdout.match(/\u001b\[\?1049l/g) ?? []).length >= 2, "monitor should leave the alternate screen before suspend and on exit");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor interrupts a slow daemon probe and restores the terminal on Ctrl-C and SIGQUIT", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-slow-probe-"));
	try {
		for (const signalName of ["SIGINT", "SIGQUIT"]) {
			const env = makeEnv(join(root, signalName));
			env.PI_FACTORY_DAEMON_SOCKET = join(root, `${signalName}.sock`);
			const result = runInPty(["monitor", "--interval", "0.1"], env, 0.1, 40, 24, `slow-probe-${signalName}`);
			assert.equal(result.status, 0, `stderr: ${result.stderr}`);
			assertPtyRestored(result.stdout);
			assert.match(result.stdout, /__DAEMON_PINGS__=2/);
			const interruptMs = Number(/__PTY_INTERRUPT_MS__=(\d+)/.exec(result.stdout)?.[1]);
			assert.ok(Number.isFinite(interruptMs) && interruptMs < 500, `signal did not interrupt slow probe promptly: ${result.stdout}`);
			if (signalName === "SIGQUIT") assert.match(result.stdout, /__SIGQUIT_RESTORED__=True/);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor keeps status detail content and uses a narrow Run graph layout without writes", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Narrow terminal monitor",
		agents: [
			{
				node_id: "build",
				persona: "builder",
				sub_task: "Implement",
				intervention: { choices: [{ choice_id: "keep", label: "Keep the current design and proceed with the implementation" }] },
			},
			{ node_id: "check", persona: "reviewer", sub_task: "Review", depends_on: ["build"] },
		],
	};
	const published = ops({ action: "publish", name: "monitor-detail", draft, sessionModel });
	const authority = createManagerAuthority({ pi_session_id: "monitor-detail-session" });
	ops({ action: "resume", factory_id: published.factory_id, authority });
	ops({ action: "submit", factory_id: published.factory_id, authority, reference: "mon-ref", brief: "Please implement and review." });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority });
	const buildEntry = run.manifest.pane_manifest.find(entry => entry.node_id === "build")!;
	const processIdentity = directionProcess(process.pid);
	const readiness = {
		version: 2 as const,
		task_id: run.task_id,
		token: run.manifest.token,
		instance_id: buildEntry.instance_id,
		session_id: `sess-${buildEntry.instance_id}`,
		direction_incarnation: "inc-monitor-1",
		pid: process.pid,
		start_time: processIdentity.start,
		recorded_at: new Date().toISOString(),
	};
	atomicJson(readyPath(run.manifest.session_dir, buildEntry.instance_id), readiness);
	atomicJson(join(run.manifest.session_dir, `${buildEntry.instance_id}.progress.json`), {
		token: run.manifest.token,
		state: "working",
		attempt_id: buildEntry.attempt_id,
		updated_at: Date.now(),
		started_at: Date.now(),
	});
	const requestDb = openRequestDatabase(statePath);
	let requestId = "";
	try {
		inTransaction(requestDb, () => {
			requestId = createRequest(requestDb, {
				factory_id: published.factory_id,
				input_id: run.input_id,
				attempt_id: run.attempt_id,
				task_id: run.task_id,
				node_id: "build",
				node_attempt_id: buildEntry.instance_id,
				question: `界 Should we retain this proposed design? ${"Please review the important compatibility and migration details carefully. ".repeat(4)}`,
				reason: "The external API could change for downstream callers.",
				evidence: [`Evidence: ${"several existing callers depend on this API contract. ".repeat(4)}`],
				choices: ["keep"],
				recommendation: { choice_id: "keep", rationale: "Avoid a breaking change." },
			}, {
				instance_id: buildEntry.instance_id,
				run_token: run.manifest.token,
				session_id: readiness.session_id,
				incarnation: readiness.direction_incarnation,
				pid: readiness.pid,
				...processIdentity,
			}).request_id;
		});
	} finally {
		requestDb.close();
	}
	for (let i = 1; i <= 10; i += 1) {
		const item = ops({ action: "submit", factory_id: published.factory_id, authority, reference: `history-done-${i}`, brief: `Finished history item ${i}` });
		await ops({ action: "discard", factory_id: published.factory_id, authority, input_id: item.input_id, confirm: async () => true });
	}
	for (let i = 1; i <= 20; i += 1) {
		ops({ action: "submit", factory_id: published.factory_id, authority, reference: `history-open-${i}`, brief: `Queued history item ${i}` });
	}
	revokeManagerAuthority(authority);

	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.FACTORY_STATE_PATH = statePath;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_COORDINATION_DIR = f.root;
	const before = snapshotStateDir(f.root);
	const status = runCli(["status", "monitor-detail"], env);
	assert.equal(status.status, 0, `stderr: ${status.stderr}`);
	assert.match(status.stdout, /Queue \(1 active · 20\/32 queued · 10 closed omitted; see pi-factory receipt\)/);
	assert.match(status.stdout, /\bhistory-open-1\b/);
	assert.match(status.stdout, /\+17 more waiting/);
	assert.match(status.stdout, /Slots: factory \+ checkout held by/);
	for (const width of [28, 40, 80]) {
		const monitor = runInPty(["monitor", "monitor-detail", "--interval", "0.1"], env, 0.1, width, 24);
		assert.equal(monitor.status, 0, `stderr: ${monitor.stderr}`);
		assertPtyRestored(monitor.stdout);
		const detailFrame = firstScreenFrame(monitor.stdout);
		assertLinesFit(detailFrame, width);
		assert.ok(detailFrame.split("\n").length <= 24, detailFrame);
		assert.match(detailFrame, /^! monitor-detail v1\b/m);
		assert.match(detailFrame, /RUNNING/);
		assert.doesNotMatch(detailFrame, /STOPPED/);
		assert.match(detailFrame, width >= 40 ? /Queue \(1 active · 20\/32 queued/ : /Queue \(1 active/);
		assert.match(detailFrame, /Slots:/);
		assert.match(detailFrame, /Action needed \(1\)/);
		assert.match(detailFrame, /^Run {2}…[0-9a-f]{8}\b/m);
		assert.match(detailFrame, /build/);
		assert.match(detailFrame, /check/);
				assert.match(detailFrame.replace(/\s+/g, " "), /needs you: 界 Should/);
	}
	const listStatus = runCli(["status"], env);
	assert.equal(listStatus.status, 0, `stderr: ${listStatus.stderr}`);
	for (const width of [28, 40, 80]) {
		const listMonitor = runInPty(["monitor", "--interval", "0.1"], env, 0.1, width, 24);
		assert.equal(listMonitor.status, 0, `stderr: ${listMonitor.stderr}`);
		assertPtyRestored(listMonitor.stdout);
		const listFrame = firstScreenFrame(listMonitor.stdout);
		assertLinesFit(listFrame, width);
		assert.match(listFrame, /monitor-detail.*(running|needs you)/);
		assert.doesNotMatch(listFrame, /stopped/);
		assert.match(listFrame, /running/);
		assert.match(listFrame, /20 queued/);
		assert.match(listFrame, /1 attention/);
	}
	const shortScreen = runInPty(["monitor", "monitor-detail", "--interval", "0.1"], env, 0.1, 28, 8);
	assert.equal(shortScreen.status, 0, `stderr: ${shortScreen.stderr}`);
	assertPtyRestored(shortScreen.stdout);
	const shortFrame = firstScreenFrame(shortScreen.stdout);
	assertLinesFit(shortFrame, 28);
	assert.equal(shortFrame.split("\n").length, 8, shortFrame);
	assert.match(shortFrame, /truncated/i);
	const collapsed = runInPty(["monitor", "monitor-detail", "--interval", "0.1"], env, 0.1, 28, 2);
	assert.equal(collapsed.status, 0, `stderr: ${collapsed.stderr}`);
	assertPtyRestored(collapsed.stdout);
	const collapsedFrame = firstScreenFrame(collapsed.stdout);
	assertLinesFit(collapsedFrame, 28);
	assert.equal(collapsedFrame.split("\n").length, 2, collapsedFrame);
	assert.match(collapsedFrame, /^Daemon: down[^\n]*\n! monitor-detail/);
	assertStateDirUnchanged(f.root, before, "monitor detail refresh");

	const damagedRequestDb = openRequestDatabase(statePath);
	try {
		inTransaction(damagedRequestDb, () => {
			damagedRequestDb.prepare("UPDATE factory_requests SET record_digest = ? WHERE request_id = ?").run("bad-digest", requestId);
		});
	} finally {
		damagedRequestDb.close();
	}
	const damagedBefore = snapshotStateDir(f.root);
	for (const width of [28, 40, 80]) {
		const damaged = runInPty(["monitor", "monitor-detail", "--interval", "0.1"], env, 0.1, width, 24);
		assert.equal(damaged.status, 0, `stderr: ${damaged.stderr}`);
		assertPtyRestored(damaged.stdout);
		const damagedFrame = firstScreenFrame(damaged.stdout);
		assertLinesFit(damagedFrame, width);
		assert.match(damagedFrame, /UNCERTAIN/);
		assert.match(damagedFrame, /Evidence: uncertain/);
		assert.doesNotMatch(damagedFrame, /STOPPED|Nothing needs attention/);
		assert.match(damagedFrame, /Queue \(/);

		const damagedList = runInPty(["monitor", "--interval", "0.1"], env, 0.1, width, 24);
		assert.equal(damagedList.status, 0, `stderr: ${damagedList.stderr}`);
		const damagedListFrame = firstScreenFrame(damagedList.stdout);
		assertLinesFit(damagedListFrame, width);
		assert.match(damagedListFrame, /^! monitor-detail/m);
		assert.match(damagedListFrame, /running/);
		assert.match(damagedListFrame, /uncertain/);
		assert.doesNotMatch(damagedListFrame, /stopped/);
		assert.match(damagedListFrame, /20 queued/);
	}
	assertStateDirUnchanged(f.root, damagedBefore, "monitor damaged evidence refresh");
});

test("pi-factory monitor preserves five-node Run graph, late failure, explanations and choices as rows allow", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath: join(f.root, "factory-coordination.sqlite") });
	const nodeIds = ["start-build", "review-api", "test-change", "package-release", "late-failure"];
	const question = "Should the existing API remain stable for downstream clients that cannot upgrade immediately during this release cycle without extra support?";
	const keep = "Keep the current API and continue, but require a compatibility test for all legacy clients before the staged rollout can be approved";
	const reason = "Downstream callers rely on the public request shape, and several clients cannot change until the next release window.";
	const failure = "The final node failed after prior stages succeeded because the staged rollout check rejected the legacy client configuration.";
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Five-node detailed monitor",
		agents: nodeIds.map((nodeId, index) => ({
			node_id: nodeId,
			persona: index % 2 === 0 ? "builder" : "reviewer",
			sub_task: `Complete ${nodeId}`,
			...(index > 0 ? { depends_on: [nodeIds[index - 1]!] } : {}),
			...(index === 0 ? { intervention: { choices: [
				{ choice_id: "keep", label: keep },
				{ choice_id: "rework", label: "Rework the API before continuing" },
			] } } : {}),
		})),
	};
	const published = ops({ action: "publish", name: "five-node-monitor", draft, sessionModel });
	const authority = createManagerAuthority({ pi_session_id: "five-node-monitor" });
	ops({ action: "resume", factory_id: published.factory_id, authority });
	ops({ action: "submit", factory_id: published.factory_id, authority, reference: "five-node-ref", brief: "Run all five stages and report the final failure." });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority });
	const firstEntry = run.manifest.pane_manifest.find(entry => entry.node_id === nodeIds[0])!;
	const processIdentity = directionProcess(process.pid);
	const readiness = {
		version: 2 as const,
		task_id: run.task_id,
		token: run.manifest.token,
		instance_id: firstEntry.instance_id,
		session_id: `sess-${firstEntry.instance_id}`,
		direction_incarnation: "inc-monitor-five-node",
		pid: process.pid,
		start_time: processIdentity.start,
		recorded_at: new Date().toISOString(),
	};
	atomicJson(readyPath(run.manifest.session_dir, firstEntry.instance_id), readiness);
	atomicJson(join(run.manifest.session_dir, `${firstEntry.instance_id}.progress.json`), {
		token: run.manifest.token,
		state: "working",
		attempt_id: firstEntry.attempt_id,
		updated_at: Date.now(),
		started_at: Date.now(),
	});
	const requestDb = openRequestDatabase(statePath);
	try {
		inTransaction(requestDb, () => {
			createRequest(requestDb, {
				factory_id: published.factory_id,
				input_id: run.input_id,
				attempt_id: run.attempt_id,
				task_id: run.task_id,
				node_id: nodeIds[0]!,
				node_attempt_id: firstEntry.instance_id,
				question,
				reason,
				evidence: ["Several clients currently use this endpoint."],
				choices: ["keep", "rework"],
				recommendation: { choice_id: "keep", rationale: "Avoid an unnecessary breaking change." },
			}, {
				instance_id: firstEntry.instance_id,
				run_token: run.manifest.token,
				session_id: readiness.session_id,
				incarnation: readiness.direction_incarnation,
				pid: readiness.pid,
				...processIdentity,
			});
		});
	} finally {
		requestDb.close();
	}
	for (const entry of run.manifest.pane_manifest) {
		const config = readJson<WorkerConfig>(join(run.manifest.session_dir, `${entry.instance_id}.config.json`));
		const failed = entry.node_id === "late-failure";
		atomicJson(resultPath(run.manifest.session_dir, entry.instance_id), completionRecord(config, {
			agent_name: entry.persona_name,
			node_id: entry.node_id,
			status: failed ? "failure" : "success",
			summary: failed ? failure : `${entry.node_id} completed successfully.`,
			detail: failed ? "Final release verification failed; earlier nodes completed." : `Completed ${entry.node_id}.`,
		}, "not_required", `2026-01-01T00:00:0${run.manifest.pane_manifest.indexOf(entry) + 1}.000Z`));
	}
	revokeManagerAuthority(authority);
	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.FACTORY_STATE_PATH = statePath;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_COORDINATION_DIR = f.root;

	const large = runInPty(["monitor", "five-node-monitor", "--interval", "0.1"], env, 0.1, 120, 60);
	assert.equal(large.status, 0, `stderr: ${large.stderr}`);
	assertPtyRestored(large.stdout);
	const largeFrame = firstScreenFrame(large.stdout);
	assertLinesFit(largeFrame, 120);
	assert.doesNotMatch(largeFrame, /output truncated/i);
	for (const nodeId of nodeIds) assert.ok(largeFrame.includes(nodeId), `missing node ${nodeId}:\n${largeFrame}`);
	assert.match(largeFrame, /↳ failed: late-failure\b/i);
	const graph = largeFrame.split(/^Run {2}.*\n/m)[1]!.split(/\n {2}↳/)[0]!;
	assert.match(graph, /[┌┐└┘│─►→]/);
	for (const nodeId of nodeIds) assert.ok(graph.includes(nodeId), `missing graph node ${nodeId}:\n${graph}`);
	assert.match(largeFrame, /Reason: All nodes have recorded terminal outcomes/);
	const wrapped = runInPty(["monitor", "five-node-monitor"], env, 0.1, 80, 60);
	assert.equal(wrapped.status, 0, wrapped.stderr);
	assertPtyRestored(wrapped.stdout);
	const wrappedFrame = firstScreenFrame(wrapped.stdout);
	assertLinesFit(wrappedFrame, 80);
	assert.doesNotMatch(wrappedFrame, /output truncated/i);
	const unwrapped = wrappedFrame.replace(/\s+/g, " ");
	const status = runCli(["status", "five-node-monitor", "--json"], env);
	assert.equal(status.status, 0, status.stderr);
	const { uncertainty } = JSON.parse(status.stdout) as { uncertainty: string[] };
	assert.ok(uncertainty.some(text => text.length > 80), "fixture must exercise a long uncertainty explanation");
	for (const text of [question, keep, reason, failure, "Rework the API before continuing", ...uncertainty]) {
		assert.ok(unwrapped.includes(text), `missing wrapped text: ${text}\n${wrappedFrame}`);
	}
	for (const frame of [largeFrame, wrappedFrame]) {
		assert.match(frame, /Question: [^\n]*\n(?:[^\n]*\n)?[^\n]*support\?/);
		assert.match(frame, /keep +Keep [^\n]*\n[^\n]*can be approved/);
	}
	assert.match(largeFrame, /Direction request \(uncertain\)/);

	const narrow = runInPty(["monitor", "five-node-monitor", "--interval", "0.1"], env, 0.1, 28, 24);
	assert.equal(narrow.status, 0, `stderr: ${narrow.stderr}`);
	const narrowFrame = firstScreenFrame(narrow.stdout);
	assertLinesFit(narrowFrame, 28);
	assert.match(narrowFrame, /↳ failed: late-failure\b/i);
	for (const [columns, rows] of [[28, 8], [28, 12], [80, 18]] as const) {
		const result = runInPty(["monitor", "five-node-monitor"], env, 0.1, columns, rows);
		assert.equal(result.status, 0, result.stderr);
		assertPtyRestored(result.stdout);
		const short = firstScreenFrame(result.stdout);
		assertLinesFit(short, columns);
		assert.equal(short.split("\n").length, rows, short);
		assert.match(short, /^! five-node[^\n]*(ENDED|\n[^\n]*ENDED)/m);
		assert.match(short, /↳ failed: late-failure[^\n]*…$/im);
		assert.doesNotMatch(short, /^Run {2}[^\n]*\n…/m);
		if (rows === 18) assert.match(short, /Queue \(/);
	}
	const crowded = runInPty(["monitor", "five-node-monitor"], env, 0.1, 28, 29);
	assert.equal(crowded.status, 0, crowded.stderr);
	assertPtyRestored(crowded.stdout);
	const crowdedFrame = firstScreenFrame(crowded.stdout);
	assertLinesFit(crowdedFrame, 28);
	assert.match(crowdedFrame, /output truncated/);
	for (const line of crowdedFrame.split("\n").filter(row => /^\s*(Question:|keep |Reason:)/.test(row))) {
		assert.ok(line.endsWith("…"), `expected a marked cut: ${line}\n${crowdedFrame}`);
	}
	for (const prefix of ["five-node-monitor", "Question:", "keep ", "Reason:"]) assert.ok(crowdedFrame.includes(prefix), crowdedFrame);
});

test("pi-factory monitor shows every factory in a 24-row list and prioritizes damaged and attention records", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath: join(f.root, "factory-coordination.sqlite") });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Monitor list outcomes",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	};
	const attentionFactory = ops({ action: "publish", name: "attention-factory-with-a-very-long-name", draft, sessionModel });
	const damagedFactory = ops({ action: "publish", name: "control-damaged", draft, sessionModel });
	ops({ action: "publish", name: "normal-factory-two", draft, sessionModel });
	ops({ action: "publish", name: "normal-factory-three", draft, sessionModel });
	const damagedAuthority = createManagerAuthority({ pi_session_id: "monitor-list-damaged" });
	ops({ action: "resume", factory_id: damagedFactory.factory_id, authority: damagedAuthority });
	ops({ action: "stop", factory_id: damagedFactory.factory_id, authority: damagedAuthority });
	revokeManagerAuthority(damagedAuthority);
	const db = new DatabaseSync(statePath);
	const orphanId = "99999999-9999-4999-8999-999999999999";
	try {
		db.prepare("UPDATE factory_controls SET record_digest = ? WHERE factory_id = ?").run("bad-digest", damagedFactory.factory_id);
		db.exec("PRAGMA foreign_keys = OFF");
		db.prepare("INSERT INTO factory_deletions (factory_id, deleted_at, incarnation_id, pi_session_id, pi_session_file, pid, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(orphanId, "2026-01-01T00:00:00.000Z", "inc-orphan", null, null, 1, "bad");
	} finally {
		db.close();
	}
	const authority = createManagerAuthority({ pi_session_id: "monitor-list-failure" });
	ops({ action: "resume", factory_id: attentionFactory.factory_id, authority });
	ops({ action: "submit", factory_id: attentionFactory.factory_id, authority, reference: "failure-ref", brief: "Fail this run" });
	const run = await ops({ action: "launch", factory_id: attentionFactory.factory_id, authority });
	const entry = run.manifest.pane_manifest.find(item => item.node_id === "build")!;
	const config = readJson<WorkerConfig>(join(run.manifest.session_dir, `${entry.instance_id}.config.json`));
	atomicJson(resultPath(run.manifest.session_dir, entry.instance_id), completionRecord(config, {
		agent_name: entry.persona_name,
		node_id: "build",
		status: "failure",
		summary: "Late build failure",
		detail: "The final build check failed.",
	}, "not_required", "2026-01-01T00:00:01.000Z"));
	revokeManagerAuthority(authority);
	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.FACTORY_STATE_PATH = statePath;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_COORDINATION_DIR = f.root;

	const monitor = runInPty(["monitor", "--interval", "0.1"], env, 0.1, 80, 24);
	assert.equal(monitor.status, 0, `stderr: ${monitor.stderr}`);
	assertPtyRestored(monitor.stdout);
	const frame = firstScreenFrame(monitor.stdout);
	assertLinesFit(frame, 80);
	assert.ok(frame.split("\n").length <= 24, frame);
	for (const name of ["normal-factory-two", "normal-factory-three", "control-damaged", "attention-factory-with-a-very-long-name", orphanId]) {
		assert.ok(frame.includes(name), `missing ${name} from complete compact list:\n${frame}`);
	}
	assert.match(frame, /ended.*failed/i, `failed run outcome is missing:\n${frame}`);
	assert.ok(frame.indexOf(orphanId) < frame.indexOf("attention-factory-with-a-very-long-name"), frame);
	const narrow = runInPty(["monitor", "--interval", "0.1"], env, 0.1, 28, 24);
	assert.equal(narrow.status, 0, `stderr: ${narrow.stderr}`);
	const narrowFrame = firstScreenFrame(narrow.stdout);
	assertLinesFit(narrowFrame, 28);
	assert.match(narrowFrame, /attentio[^\n]*… · ended\/failed/);
	const collapsed = runInPty(["monitor", "--interval", "0.1"], env, 0.1, 28, 2);
	assert.equal(collapsed.status, 0, `stderr: ${collapsed.stderr}`);
	assertPtyRestored(collapsed.stdout);
	assert.match(firstScreenFrame(collapsed.stdout), /^Daemon: down[^\n]*\n5 factories; use status$/);
	const threeRows = runInPty(["monitor", "--interval", "0.1"], env, 0.1, 28, 3);
	assert.equal(threeRows.status, 0, `stderr: ${threeRows.stderr}`);
	assertPtyRestored(threeRows.stdout);
	const threeRowFrame = firstScreenFrame(threeRows.stdout);
	assertLinesFit(threeRowFrame, 28);
	assert.match(threeRowFrame, /^Daemon: down[^\n]*\n5 factories; use status\n[^\n]*damaged$/);
});

test("pi-factory monitor refreshes at the actual 3-second default cadence and stops promptly on Ctrl-C", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-default-"));
	try {
		const result = runInPty(["monitor"], makeEnv(root), 3.25, 40, 24);
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		assertPtyRestored(result.stdout);
		const frames = JSON.parse(/__FRAME_TIMES__=(\[[^\n]*\])/.exec(result.stdout)?.[1] ?? "[]") as number[];
		assert.ok(frames.length >= 2, `expected two refresh frames, got ${frames.length}: ${result.stdout}`);
		const cadenceSeconds = frames[1]! - frames[0]!;
		assert.ok(cadenceSeconds >= 2.7 && cadenceSeconds <= 4.2, `expected ~3-second cadence, got ${cadenceSeconds}s`);
		const interruptMs = Number(/__PTY_INTERRUPT_MS__=(\d+)/.exec(result.stdout)?.[1]);
		assert.ok(Number.isFinite(interruptMs) && interruptMs < 500, `Ctrl-C exit took ${interruptMs}ms`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor matches status --all and -- parsing and fails unknown factories on the initial read", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-args-"));
	try {
		const env = makeEnv(root);
		const allWithTarget = runCli(["monitor", "missing", "--all"], env);
		assert.notEqual(allWithTarget.status, 0);
		assert.match(allWithTarget.stderr, /--all cannot be combined with a factory target/);
		const unknown = runInPty(["monitor", "not-published"], env, 0.1);
		assert.equal(unknown.status, 0, `stderr: ${unknown.stderr}`);
		assert.match(unknown.stdout, /Factory not found: not-published/);
		assert.match(unknown.stdout, /__PTY_EXIT__=1/);
		assert.match(unknown.stdout, /__PTY_RESTORED__=True/);
		assert.match(unknown.stdout, /__ALT_RESTORED__=False/);
		const positionalFlag = runInPty(["monitor", "--", "--all"], env, 0.1);
		assert.match(positionalFlag.stdout, /Factory not found: --all/);
		assert.match(positionalFlag.stdout, /__PTY_EXIT__=1/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor retries a temporary stored-status read failure", { timeout: 60_000 }, t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath: join(f.root, "factory-coordination.sqlite") });
	ops({
		action: "publish",
		name: "temporary-recovery",
		draft: {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Recover monitor reads",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
		},
		sessionModel,
	});
	const goodStore = join(f.root, "good-factories.sqlite");
	copyFileSync(statePath, goodStore);
	const temporarilyBrokenStore = join(f.root, "temporarily-broken.sqlite");
	writeFileSync(temporarilyBrokenStore, "temporarily unreadable store");
	const env = makeEnv(f.root);
	env.FACTORY_STATE_PATH = temporarilyBrokenStore;
	env.PI_FACTORY_TEST_REPAIR_FROM = goodStore;
	env.PI_FACTORY_TEST_REPAIR_TARGET = temporarilyBrokenStore;
	const monitor = runInPty(["monitor", "--interval", "0.1"], env, 0.45, 40, 24);
	assert.equal(monitor.status, 0, `stderr: ${monitor.stderr}`);
	assertPtyRestored(monitor.stdout);
	assert.match(monitor.stdout, /Status unavailable:/);
	assert.match(monitor.stdout, /temporary-recovery/);
	assert.match(monitor.stdout, /__REPAIRED__=True/);
	assert.deepEqual(readFileSync(temporarilyBrokenStore), readFileSync(goodStore));
});

test("pi-factory monitor probes daemon state on every refresh, including failed status reads", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-daemon-transition-"));
	try {
		const env = makeEnv(root);
		const statePath = join(root, "broken-factories.sqlite");
		writeFileSync(statePath, "not a factory database");
		env.FACTORY_STATE_PATH = statePath;
		env.PI_FACTORY_DAEMON_SOCKET = join(root, "mock-daemon.sock");
		const before = readFileSync(statePath);
		const monitor = runInPty(["monitor", "--interval", "0.1"], env, 0.45, 40, 24, "daemon-transition");
		assert.equal(monitor.status, 0, `stderr: ${monitor.stderr}`);
		assertPtyRestored(monitor.stdout);
		assert.match(monitor.stdout, /Daemon: running/);
		assert.match(monitor.stdout, /Daemon: down/);
		assert.match(monitor.stdout, /Status unavailable:/);
		assert.match(monitor.stdout, /__DAEMON_PINGS__=1/);
		const frames = JSON.parse(/__FRAME_TIMES__=(\[[^\n]*\])/.exec(monitor.stdout)?.[1] ?? "[]") as number[];
		assert.ok(frames.length >= 2, `expected running and down refreshes: ${monitor.stdout}`);
		assert.deepEqual(readFileSync(statePath), before, "monitor status failures must remain read-only");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor keeps daemon-down status live in a one-row terminal", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-one-row-"));
	try {
		const env = makeEnv(root);
		env.PI_FACTORY_DAEMON_SOCKET = join(root, "absent.sock");
		const result = runInPty(["monitor", "--interval", "0.1"], env, 0.45, 12, 1);
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		assertPtyRestored(result.stdout);
		assert.equal(firstScreenFrame(result.stdout), "Daemon: down");
		assert.ok((result.stdout.match(/Daemon: down/g) ?? []).length >= 2, result.stdout);

	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor redraws at the resized dimensions without waiting for a long refresh interval", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-resize-"));
	try {
		const env = makeEnv(root);
		env.PI_FACTORY_DAEMON_SOCKET = join(root, "absent.sock");
		const result = runInPty(["monitor", "--interval", "60"], env, 0.1, 40, 24, "resize");
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		assertPtyRestored(result.stdout);
		assert.match(firstScreenFrame(result.stdout), /monitor 60s[^\n]*\nDaemon: down[^\n]*\nNo factories published\./);
		assert.match(result.stdout, /\u001b\[\?2026h\u001b\[H\u001b\[2KDown\u001b\[\?2026l\u001b\[\?25h/, result.stdout);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory monitor shows takeover refusals like status and prioritizes affected factories", t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath: join(f.root, "factory-coordination.sqlite") });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Monitor takeover refusals",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	ops({ action: "publish", name: "aaa-healthy", draft, sessionModel });
	const refused = ops({ action: "publish", name: "zzz-refused", draft, sessionModel });
	const env = makeEnv(f.root);
	env.FACTORY_STATE_PATH = statePath;
	env.PI_FACTORY_TEST_TAKEOVER_FAILURES = JSON.stringify([
		{ factory_id: refused.factory_id, factory_name: "zzz-refused", reason: "Still managed by Pi" },
		{ reason: "Could not read daemon members" },
	]);
	let socketIndex = 0;
	const read = (args: string[], width = 160, rows = 24) => {
		env.PI_FACTORY_DAEMON_SOCKET = join(f.root, `takeover-${socketIndex++}.sock`);
		const result = runInPty(args, env, 0.1, width, rows, "takeover");
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		return result.stdout;
	};
	const status = read(["status"]);
	assert.match(status, /__PTY_EXIT__=0/);
	const refusalLines = status.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith("Takeover refused:"));
	assert.deepEqual(refusalLines, [
		`Takeover refused: zzz-refused (${refused.factory_id}) — Still managed by Pi`,
		"Takeover refused: daemon members — Could not read daemon members",
	]);
	const summary = firstScreenFrame(read(["monitor"]));
	for (const line of refusalLines) assert.ok(summary.includes(line), summary);
	assert.match(summary, /^! zzz-refused.*\[takeover refused\]/m);
	assert.doesNotMatch(summary, /aaa-healthy.*\[takeover refused\]/);
	assert.ok(summary.indexOf("! zzz-refused") < summary.indexOf("◌ aaa-healthy"), summary);
	const narrow = firstScreenFrame(read(["monitor"], 40, 5));
	assertLinesFit(narrow, 40);
	assert.match(narrow, /zzz-refused.*\[takeover refused\]/);
	const detail = firstScreenFrame(read(["monitor", "zzz-refused"]));
	for (const line of refusalLines) assert.ok(detail.includes(line), detail);
	const narrowDetail = firstScreenFrame(read(["monitor", "zzz-refused"], 40));
	assertLinesFit(narrowDetail, 40);
	for (const line of refusalLines) assert.ok(narrowDetail.replace(/\s+/g, " ").includes(line), narrowDetail);
	const healthy = firstScreenFrame(read(["monitor", "aaa-healthy"]));
	assert.ok(healthy.includes(refusalLines[1]!), healthy);
	assert.doesNotMatch(healthy, /Still managed by Pi|zzz-refused/);
});

test("pi-factory monitor shows advance errors, prioritizes affected factories, scrubs raw daemon text, and scopes detail", t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath: join(f.root, "factory-coordination.sqlite") });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Monitor advance errors",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	ops({ action: "publish", name: "aaa-healthy", draft, sessionModel });
	const failed = ops({ action: "publish", name: "zzz-failed", draft, sessionModel });
	const advFailed = ops({ action: "publish", name: "mmm-adv-failed", draft, sessionModel });
	const secret = "sk-monsecret1234567890abcdef";
	const leakedPath = join(f.cwd, "internal", "hc.log");
	const rawReason = `hc preflight failed: ${leakedPath} API_KEY=${secret}\x1b[31m ${"z".repeat(600)}`;
	const env = makeEnv(f.root);
	env.FACTORY_STATE_PATH = statePath;
	env.PI_FACTORY_TEST_ADVANCE_ERRORS = JSON.stringify([
		{ factory_id: failed.factory_id, factory_name: "zzz-failed", phase: "launch", reason: rawReason },
		{ factory_id: advFailed.factory_id, factory_name: "mmm-adv-failed", reason: "advance_run failed on live checkout" },
	]);
	let socketIndex = 0;
	const read = (args: string[], width = 160, rows = 24) => {
		env.PI_FACTORY_DAEMON_SOCKET = join(f.root, `advance-${socketIndex++}.sock`);
		const result = runInPty(args, env, 0.1, width, rows, "advance-error");
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		return result.stdout;
	};
	const summary = firstScreenFrame(read(["monitor"]));
	assert.match(summary, /Launch could not start: zzz-failed .*hc preflight failed:/);
	assert.match(summary, /Automatic advance failed: mmm-adv-failed .*advance_run failed on live checkout/);
	assert.match(summary, /\[redacted-path\]/);
	assert.match(summary, /\[redacted-secret\]/);
	assert.equal(summary.includes(secret), false);
	assert.equal(summary.includes(leakedPath), false);
	assert.match(summary, /^! zzz-failed.*\[launch could not start\]/m);
	assert.match(summary, /^! mmm-adv-failed.*\[advance failed\]/m);
	assert.doesNotMatch(summary, /aaa-healthy.*\[(launch could not start|advance failed)\]/);
	assert.ok(summary.indexOf("! zzz-failed") < summary.indexOf("◌ aaa-healthy"), summary);
	assert.ok(summary.indexOf("! mmm-adv-failed") < summary.indexOf("◌ aaa-healthy"), summary);

	const narrow = firstScreenFrame(read(["monitor"], 40, 5));
	assertLinesFit(narrow, 40);
	assert.match(narrow, /(zzz-failed.*\[launch could not start\]|mmm-adv-failed.*\[advance failed\])/);

	const detail = firstScreenFrame(read(["monitor", "zzz-failed"]));
	assert.match(detail, /Launch could not start: zzz-failed/);
	assert.match(detail, /\[redacted-path\]/);
	assert.match(detail, /\[redacted-secret\]/);
	assert.equal(detail.includes(secret), false);
	assert.equal(detail.includes(leakedPath), false);
	assert.doesNotMatch(detail, /Automatic advance failed|mmm-adv-failed/);

	const advDetail = firstScreenFrame(read(["monitor", "mmm-adv-failed"]));
	assert.match(advDetail, /Automatic advance failed: mmm-adv-failed .*advance_run failed on live checkout/);
	assert.doesNotMatch(advDetail, /Launch could not start|zzz-failed/);

	const narrowDetail = firstScreenFrame(read(["monitor", "zzz-failed"], 40, 24));
	assertLinesFit(narrowDetail, 40);
	assert.match(narrowDetail.replace(/\s+/g, " "), /Launch could not start: zzz-failed/);

	const healthy = firstScreenFrame(read(["monitor", "aaa-healthy"]));
	assert.doesNotMatch(healthy, /Launch could not start|Automatic advance failed|hc preflight|zzz-failed|mmm-adv-failed/);
});

test("pi-factory monitor shows last run line, running overlap, clearance, restart pending, none, and omits settled in narrow list", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const baseDraft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Monitor last run test",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};

	const settleSingleRun = async (
		factoryId: string,
		authority: ReturnType<typeof createManagerAuthority>,
		reference: string,
		status: "success" | "failure",
	) => {
		ops({ action: "submit", factory_id: factoryId, authority, reference, brief: `Brief for ${reference}` });
		const run = await ops({ action: "launch", factory_id: factoryId, authority });
		const buildEntry = run.manifest.pane_manifest[0]!;
		const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
		atomicJson(
			resultPath(run.manifest.session_dir, buildEntry.instance_id),
			completionRecord(buildConfig, { agent_name: buildEntry.persona_name, node_id: "build", status, summary: `${reference} ${status}`, detail: `${reference} ${status}` }, "not_required"),
		);
		const settled = await ops({ action: "settle_run", factory_id: factoryId, authority });
		assert.equal(settled.settled, true);
	};

	ops({ action: "publish", name: "mon-none", draft: baseDraft, sessionModel });

	const okPub = ops({ action: "publish", name: "mon-ok", draft: baseDraft, sessionModel });
	const okAuth = createManagerAuthority({ pi_session_id: "sess-mon-ok" });
	ops({ action: "resume", factory_id: okPub.factory_id, authority: okAuth });
	await settleSingleRun(okPub.factory_id, okAuth, "mon-ref-ok", "success");
	revokeManagerAuthority(okAuth);

	const rstPub = ops({ action: "publish", name: "mon-restart", draft: { ...baseDraft, restart: { max_restarts: 2 } }, sessionModel });
	const rstAuth = createManagerAuthority({ pi_session_id: "sess-mon-restart" });
	ops({ action: "resume", factory_id: rstPub.factory_id, authority: rstAuth });
	await settleSingleRun(rstPub.factory_id, rstAuth, "mon-ref-rst", "failure");
	revokeManagerAuthority(rstAuth);

	const clrPub = ops({ action: "publish", name: "mon-cleared", draft: baseDraft, sessionModel });
	const clrAuth = createManagerAuthority({ pi_session_id: "sess-mon-cleared" });
	ops({ action: "resume", factory_id: clrPub.factory_id, authority: clrAuth });
	ops({ action: "submit", factory_id: clrPub.factory_id, authority: clrAuth, reference: "mon-ref-clr", brief: "Uncertain" });
	const stuck = await ops({ action: "launch", factory_id: clrPub.factory_id, authority: clrAuth });
	const stuckEntry = stuck.manifest.pane_manifest[0]!;
	const stuckConfig = readJson<WorkerConfig>(join(stuck.manifest.session_dir, `${stuckEntry.instance_id}.config.json`));
	atomicJson(
		resultPath(stuck.manifest.session_dir, stuckEntry.instance_id),
		completionRecord(stuckConfig, { agent_name: stuckEntry.persona_name, node_id: "build", status: "failure", summary: "Boom", detail: "Boom" }, "not_required"),
	);
	const db = new DatabaseSync(statePath);
	try {
		const row = db.prepare("SELECT * FROM factory_inputs WHERE input_id = ?").get(stuck.input_id) as Parameters<typeof buildInputRow>[0];
		const bad = buildInputRow({ ...row, disposition: "blocked" });
		db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(bad.disposition, bad.record_digest, stuck.input_id);
	} finally {
		db.close();
	}
	const decision: ClearanceDecision = { reason: "Verified exited", evidence: "No process alive", acknowledged_unknown_effects: true };
	const cleared = await ops({ action: "clear_hold", factory_id: clrPub.factory_id, input_id: stuck.input_id, attempt_id: stuck.attempt_id, task_id: stuck.task_id, authority: clrAuth, confirm: async () => decision });
	assert.equal(cleared.cleared, true);
	revokeManagerAuthority(clrAuth);

	// Launch running overlap factory last so it can hold the shared checkout.
	const runPub = ops({ action: "publish", name: "mon-running", draft: baseDraft, sessionModel });
	const runAuth = createManagerAuthority({ pi_session_id: "sess-mon-running" });
	ops({ action: "resume", factory_id: runPub.factory_id, authority: runAuth });
	await settleSingleRun(runPub.factory_id, runAuth, "mon-ref-prev", "failure");
	ops({ action: "submit", factory_id: runPub.factory_id, authority: runAuth, reference: "mon-ref-now", brief: "Second run" });
	const activeRun = await ops({ action: "launch", factory_id: runPub.factory_id, authority: runAuth });
	const activeBuild = activeRun.manifest.pane_manifest[0]!;
	const proc = directionProcess(process.pid);
	atomicJson(readyPath(activeRun.manifest.session_dir, activeBuild.instance_id), {
		version: 2 as const,
		task_id: activeRun.task_id,
		token: activeRun.manifest.token,
		instance_id: activeBuild.instance_id,
		session_id: `sess-${activeBuild.instance_id}`,
		direction_incarnation: "inc-mon-running-1",
		pid: process.pid,
		start_time: proc.start,
		recorded_at: new Date().toISOString(),
	});
	atomicJson(join(activeRun.manifest.session_dir, `${activeBuild.instance_id}.progress.json`), {
		token: activeRun.manifest.token,
		state: "working",
		attempt_id: activeBuild.attempt_id,
		updated_at: Date.now(),
		started_at: Date.now(),
	});
	revokeManagerAuthority(runAuth);

	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_STATE_DIR = f.root;
	env.PI_FACTORY_COORDINATION_DIR = f.root;
	env.PI_FACTORY_DAEMON_SOCKET = join(f.root, "absent.sock");

	const monitorFrame = (args: string[], width = 80, rows = 24) => {
		const res = runInPty(["monitor", ...args, "--interval", "0.1"], env, 0.1, width, rows);
		assert.equal(res.status, 0, `stderr: ${res.stderr}`);
		assertPtyRestored(res.stdout);
		const frame = firstScreenFrame(res.stdout);
		assertLinesFit(frame, width);
		return frame;
	};

	const wideList = monitorFrame([], 140, 24);
	assert.doesNotMatch(wideList, /\bsettled\b/i, wideList);
	assert.match(wideList, /mon-ok.*ended \(succeeded\)/);
	assert.match(wideList, /mon-restart.*ended \(failed, restart pending\)/);
	assert.match(wideList, /mon-cleared.*ended \(cleared\)/);
	assert.match(wideList, /mon-running.*running[\s\S]*?last failed/);

	const narrowList = monitorFrame([], 40, 30);
	assert.doesNotMatch(narrowList, /\bsettled\b/i, narrowList);
	assert.match(narrowList, /mon-ok.*ended \(succeeded\)/);
	assert.match(narrowList, /mon-restart · ended\/failed/);
	assert.match(narrowList, /ended \(failed, restart pending\)/);
	assert.match(narrowList, /mon-cleared[\s\S]*?ended \(cleared\)/);
	assert.match(narrowList, /mon-running.*running/);
	assert.match(narrowList, /last failed/);

	const noneDetail = monitorFrame(["mon-none"]);
	assert.match(noneDetail, /Last run: none/);

	const okDetail = monitorFrame(["mon-ok"]);
	assert.match(okDetail, /Last run: SUCCEEDED \(mon-ref-ok, \d{2}:\d{2}\)/);

	const runDetail = monitorFrame(["mon-running"]);
	assert.match(runDetail, /mon-running v1\s+RUNNING/);
	assert.match(runDetail, /Last run: FAILED \(mon-ref-prev, \d{2}:\d{2}\)/);

	const rstDetail = monitorFrame(["mon-restart"]);
	assert.match(rstDetail, /Last run: FAILED \(mon-ref-rst, \d{2}:\d{2}\) — restart pending \(1\/2\)/);

	const clrDetail = monitorFrame(["mon-cleared"]);
	const clrLine = clrDetail.split("\n").find(l => l.startsWith("Last run:"))!;
	assert.match(clrLine, /^Last run: CLEARED \(mon-ref-clr, \d{2}:\d{2}\)$/);
});

test("pi-factory monitor shows newer ended unsettled run instead of older settled run", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const baseDraft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Monitor unsettled ended run test",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const finishBuild = (
		run: Awaited<ReturnType<typeof ops<{ action: "launch"; factory_id: string; authority: ReturnType<typeof createManagerAuthority> }>>>,
		status: "success" | "failure",
		reference: string,
	) => {
		const buildEntry = run.manifest.pane_manifest[0]!;
		const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
		atomicJson(
			resultPath(run.manifest.session_dir, buildEntry.instance_id),
			completionRecord(buildConfig, { agent_name: buildEntry.persona_name, node_id: "build", status, summary: `${reference} ${status}`, detail: `${reference} ${status}` }, "not_required", new Date().toISOString()),
		);
	};

	const pub = ops({ action: "publish", name: "mon-unsettled", draft: baseDraft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-mon-unsettled" });
	ops({ action: "resume", factory_id: pub.factory_id, authority: auth });
	ops({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "mon-ref-old", brief: "Older success" });
	finishBuild(await ops({ action: "launch", factory_id: pub.factory_id, authority: auth }), "success", "mon-ref-old");
	assert.equal((await ops({ action: "settle_run", factory_id: pub.factory_id, authority: auth })).settled, true);
	ops({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "mon-ref-new", brief: "Newer unsettled failure" });
	finishBuild(await ops({ action: "launch", factory_id: pub.factory_id, authority: auth }), "failure", "mon-ref-new");
	revokeManagerAuthority(auth);

	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_STATE_DIR = f.root;
	env.PI_FACTORY_COORDINATION_DIR = f.root;
	env.PI_FACTORY_DAEMON_SOCKET = join(f.root, "absent.sock");

	const monitorFrame = (args: string[], width = 80, rows = 24) => {
		const res = runInPty(["monitor", ...args, "--interval", "0.1"], env, 0.1, width, rows);
		assert.equal(res.status, 0, `stderr: ${res.stderr}`);
		assertPtyRestored(res.stdout);
		const frame = firstScreenFrame(res.stdout);
		assertLinesFit(frame, width);
		return frame;
	};

	assert.match(monitorFrame([], 140, 24), /mon-unsettled.*ended \(failed\)/);
	assert.match(monitorFrame([], 40, 30), /mon-unsettled.*ended \(failed\)/);
	const detail = monitorFrame(["mon-unsettled"]);
	assert.match(detail, /Last run: FAILED \(mon-ref-new, \d{2}:\d{2}\)/);
	assert.doesNotMatch(detail, /Last run: SUCCEEDED|mon-ref-old.*Last run/);
});

test("pi-factory monitor shows exhausted review loop as needs you without uncertain wording, and keeps respond command visible", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Monitor exhaustion needs you",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
			},
		],
	};
	const published = ops({ action: "publish", name: "mon-exhaust", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-mon-exhaust" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "mon-exh-1", brief: "Trigger exhaustion" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const revEntry = run.manifest.pane_manifest.find(e => e.node_id === "review")!;
	const buildCfg = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	const revCfg = readJson<WorkerConfig>(join(run.manifest.session_dir, `${revEntry.instance_id}.config.json`));
	const loop = reviewLoopFor(run.manifest.review_plan, revEntry.instance_id)!;
	const writeSuccess = (entry: typeof buildEntry, cfg: WorkerConfig, n: number, ts: string) => {
		const attId = `${entry.instance_id}.${n}`;
		claimOutcome(
			run.manifest.session_dir,
			{ run_id: run.task_id, node_id: entry.node_id, persona_name: entry.persona_name, instance_id: entry.instance_id, attempt_id: attId },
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
		const file = resultPath(run.manifest.session_dir, attId);
		atomicJson(file, rec);
		return { rec, file, attId };
	};
	const handoff = (srcCfg: WorkerConfig, srcComp: ReturnType<typeof writeSuccess>, dstCfg: WorkerConfig, dstAtt: number, ts: string) => {
		const offer = offerHandoff({ ...srcCfg, attempt_id: srcComp.attId }, srcComp.rec, srcComp.file, ts, undefined, dstCfg.instance_id, srcCfg.instance_id, dstAtt);
		const claimed = claimHandoff({ ...dstCfg, predecessor: srcCfg.instance_id, attempt_id: `${dstCfg.instance_id}.${dstAtt}` }, { outcome: "proceed", offer, input_digest: offer.input_digest, predecessor: srcComp.rec }, `sess-${srcCfg.instance_id}`, ts);
		assert.equal(claimed.outcome, "accepted", JSON.stringify(claimed));
	};
	const b1 = writeSuccess(buildEntry, buildCfg, 1, "2026-01-01T00:01:00.000Z");
	handoff(buildCfg, b1, revCfg, 1, "2026-01-01T00:01:05.000Z");
	const r1 = writeSuccess(revEntry, revCfg, 1, "2026-01-01T00:01:30.000Z");
	assert.equal(await reserveRevision(run.manifest.session_dir, run.task_id, run.manifest.review_plan!, loop, 2), undefined);
	handoff(revCfg, r1, buildCfg, 2, "2026-01-01T00:01:35.000Z");
	const b2 = writeSuccess(buildEntry, buildCfg, 2, "2026-01-01T00:02:00.000Z");
	handoff(buildCfg, b2, revCfg, 2, "2026-01-01T00:02:05.000Z");
	writeSuccess(revEntry, revCfg, 2, "2026-01-01T00:02:30.000Z");
	finalizeReview(
		run.manifest.session_dir,
		run.task_id,
		loop,
		2,
		revisionExhaustionReason(loop, "loop_limit"),
		loop.reviewer,
		{ force: true, exhaustedState: "needs_attention" },
	);

	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_STATE_DIR = f.root;
	env.PI_FACTORY_COORDINATION_DIR = f.root;
	env.PI_FACTORY_DAEMON_SOCKET = join(f.root, "absent.sock");

	const statusJson = JSON.parse(runCli(["status", "mon-exhaust", "--json"], env).stdout) as {
		pending_requests: Array<{ request_id: string }>;
	};
	const requestId = statusJson.pending_requests[0]!.request_id;
	const expectedCmd = `pi-factory respond ${published.factory_id} ${requestId}`;

	const monitorFrame = (args: string[], width = 120, rows = 40) => {
		const res = runInPty(["monitor", ...args, "--interval", "0.1"], env, 0.1, width, rows);
		assert.equal(res.status, 0, `stderr: ${res.stderr}`);
		assertPtyRestored(res.stdout);
		const frame = firstScreenFrame(res.stdout);
		assertLinesFit(frame, width);
		return frame;
	};

	const wideList = monitorFrame([], 140, 24);
	assert.match(wideList, /mon-exhaust.*needs you/);
	assert.doesNotMatch(wideList, /uncertain|DAMAGED EVIDENCE/i);

	const narrowList = monitorFrame([], 40, 30);
	assert.match(narrowList, /mon-exhaust[\s\S]*needs you/);
	assert.doesNotMatch(narrowList, /uncertain|DAMAGED EVIDENCE/i);

	const detail = monitorFrame(["mon-exhaust"], 120, 40);
	assert.match(detail, /NEEDS YOU · RUNNING/);
	assert.doesNotMatch(detail, /Evidence: uncertain|Uncertainty:|DAMAGED EVIDENCE/i);
	assert.match(detail, /↳ needs you: review\b/);
	const detailFlat = detail.replace(/\s+/g, " ");
	assert.equal(detailFlat.includes(expectedCmd), false, `daemon-down monitor must omit pi-factory respond:\n${detail}`);
	assert.match(detailFlat, /Respond: start the daemon with pi-factory serve/);
	assert.ok(detailFlat.includes(`/factory respond ${published.factory_id} ${requestId} in Pi`), detail);

	// Running daemon where another session (Pi) manages the factory: omits pi-factory respond and names /factory respond in Pi.
	const piSocket = join(f.root, "pi-managed.sock");
	const piEnv = {
		...env,
		PI_FACTORY_DAEMON_SOCKET: piSocket,
		PI_FACTORY_TEST_MODE: "takeover",
		PI_FACTORY_TEST_TAKEOVER_FAILURES: JSON.stringify([{ factory_id: published.factory_id, reason: "managed by a live Pi session" }]),
	};
	const piRes = runInPty(["monitor", "mon-exhaust", "--interval", "0.1"], piEnv, 0.1, 120, 40, "takeover");
	assert.equal(piRes.status, 0, `stderr: ${piRes.stderr}`);
	assertPtyRestored(piRes.stdout);
	const piFrame = firstScreenFrame(piRes.stdout);
	assertLinesFit(piFrame, 120);
	const piFlat = piFrame.replace(/\s+/g, " ");
	assert.equal(piFlat.includes(expectedCmd), false, `Pi-managed monitor must omit pi-factory respond:\n${piFrame}`);
	assert.equal(piFlat.includes("pi-factory serve"), false, piFrame);
	assert.ok(piFlat.includes(`Respond: /factory respond ${published.factory_id} ${requestId} in Pi`), piFrame);

	// After answering, monitor still shows needs you and prints no respond command.
	const target = {
		factory_id: published.factory_id,
		input_id: run.input_id,
		task_id: run.task_id,
		request_id: requestId,
		node_attempt_id: `${revEntry.instance_id}.2`,
		exhaustion: { blocked_by: "loop_limit", on_exhausted: "needs_attention" },
		choice: "takeover",
	};
	ops({
		action: "respond_request",
		factory_id: published.factory_id,
		request_id: requestId,
		authority: auth,
		response: { kind: "choice", choice_id: "takeover" },
		confirmExhaustion: observed => JSON.stringify(observed) === JSON.stringify(target),
	});
	revokeManagerAuthority(auth);

	const afterDetail = monitorFrame(["mon-exhaust"], 120, 40);
	assert.match(afterDetail, /NEEDS YOU · RUNNING/);
	assert.doesNotMatch(afterDetail, /Evidence: uncertain|Uncertainty:|DAMAGED EVIDENCE/i);
	assert.doesNotMatch(afterDetail, /Respond:|pi-factory respond/i);
	assert.match(afterDetail.replace(/\s+/g, " "), /review needs you:.*no pending request.*\/factory requests/i);
});

test("monitor shows recorded error once beside failed node after review-loop cancel and shows real damage detail", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Monitor node error diagnostics",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
			},
		],
	};
	const published = ops({ action: "publish", name: "mon-diag", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-mon-diag" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "mon-diag-1", brief: "Show error" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	writeFileSync(join(run.manifest.session_dir, `${buildEntry.instance_id}.error.json`), JSON.stringify({ error: "\u001b[31mModel endpoint offline\nretrying\u0007" }), "utf8");
	await ops({
		action: "cancel_run",
		factory_id: published.factory_id,
		input_id: run.input_id,
		attempt_id: run.attempt_id,
		task_id: run.task_id,
		authority: auth,
		confirm: async () => true,
	});
	revokeManagerAuthority(auth);

	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_STATE_DIR = f.root;
	env.PI_FACTORY_COORDINATION_DIR = f.root;
	env.PI_FACTORY_DAEMON_SOCKET = join(f.root, "absent.sock");

	const monitorFrame = (width = 120, rows = 30) => {
		const res = runInPty(["monitor", "mon-diag", "--interval", "0.1"], env, 0.1, width, rows);
		assert.equal(res.status, 0, `stderr: ${res.stderr}`);
		assertPtyRestored(res.stdout);
		const frame = firstScreenFrame(res.stdout);
		assertLinesFit(frame, width);
		return frame;
	};

	const snapBefore = snapshotStateDir(f.root);
	const frame = monitorFrame(120, 30);
	assertStateDirUnchanged(f.root, snapBefore, "monitor must be read-only");
	const flat = frame.replace(/\s+/g, " ");
	assert.equal(flat.split("Model endpoint offline").length - 1, 1, frame);
	assert.match(flat, /\(recorded error, unconfirmed\)/);
	assert.doesNotMatch(flat, /Damaged evidence:/);
	assert.doesNotMatch(flat, /Uncertainty: Node build:/);

	// Tight height keeps the high-priority diagnostic row visible.
	const tight = monitorFrame(100, 14).replace(/\s+/g, " ");
	assert.match(tight, /Model endpoint offline/);

	// Truly damaged result file reports specific cause in monitor.
	writeFileSync(resultPath(run.manifest.session_dir, `${buildEntry.instance_id}.1`), "{bad-json", "utf8");
	const dmgFrame = monitorFrame(120, 30).replace(/\s+/g, " ");
	assert.match(dmgFrame, /Damaged evidence: malformed node result/i);
	assert.doesNotMatch(dmgFrame, /Uncertainty: Node build:/);
});

test("monitor shows needs_attention disposition error once as unconfirmed and exited worker reason once without error file", { timeout: 90_000 }, async t => {
	// 1. Review-loop needs_attention disposition + legacy .error.json
	{
		const f = serviceFixture(t, ["builder", "reviewer"]);
		const statePath = join(f.root, "factories.sqlite");
		const coordinationPath = join(f.root, "factory-coordination.sqlite");
		const ops = factoryOperations(statePath, f.service, { coordinationPath });
		const draft: GenerateRequest = {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Monitor needs_attention disposition error",
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "Review",
					depends_on: ["build"],
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
				},
			],
		};
		const published = ops({ action: "publish", name: "mon-na-err", draft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: "sess-mon-na" });
		ops({ action: "resume", factory_id: published.factory_id, authority: auth });
		ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "mna-1", brief: "Show disposition error" });
		const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
		revokeManagerAuthority(auth);

		const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
		const attempt1Key = `${buildEntry.instance_id}.1`;
		const dispReason = "Handoff rejected from review: bad digest";
		atomicJson(dispositionPath(run.manifest.session_dir, attempt1Key), dispositionRecord(
			{ ...buildEntry, attempt_id: attempt1Key, task_id: run.task_id },
			"needs_attention",
			dispReason,
			[{ node_id: "build", state: "needs_attention", reason: dispReason }],
			new Date().toISOString(),
		));
		atomicJson(join(run.manifest.session_dir, `${buildEntry.instance_id}.error.json`), {
			error: "Handoff validation failed",
		});

		const env = makeEnv(f.root);
		env.HOME = f.home;
		env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
		env.PI_FACTORY_STATE_DIR = f.root;
		env.PI_FACTORY_COORDINATION_DIR = f.root;
		env.PI_FACTORY_DAEMON_SOCKET = join(f.root, "absent.sock");

		const res = runInPty(["monitor", "mon-na-err", "--interval", "0.1"], env, 0.1, 120, 30);
		assert.equal(res.status, 0, `stderr: ${res.stderr}`);
		assertPtyRestored(res.stdout);
		const frame = firstScreenFrame(res.stdout);
		assertLinesFit(frame, 120);
		const flat = frame.replace(/\s+/g, " ");
		assert.equal(flat.split(dispReason).length - 1, 1, frame);
		assert.equal(flat.split("Handoff validation failed").length - 1, 1, frame);
		assert.match(flat, /Handoff rejected from review: bad digest; Handoff validation failed \(recorded error, unconfirmed\)/);
		assert.doesNotMatch(flat, /Uncertainty: Node build:/);
	}

	// 2. Exited worker with NO error file and NO disposition
	{
		const f = serviceFixture(t, ["builder"]);
		const statePath = join(f.root, "factories.sqlite");
		const coordinationPath = join(f.root, "factory-coordination.sqlite");
		const ops = factoryOperations(statePath, f.service, { coordinationPath });
		const draft: GenerateRequest = {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Monitor exited worker without error file",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
		};
		const published = ops({ action: "publish", name: "mon-exit-no-err", draft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: "sess-mon-exit" });
		ops({ action: "resume", factory_id: published.factory_id, authority: auth });
		ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "mene-1", brief: "Worker exits" });
		const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
		revokeManagerAuthority(auth);

		const buildEntry = run.manifest.pane_manifest[0]!;
		const proc = directionProcess(process.pid);
		atomicJson(readyPath(run.manifest.session_dir, buildEntry.instance_id), {
			version: 2 as const,
			task_id: run.task_id,
			token: run.manifest.token,
			instance_id: buildEntry.instance_id,
			session_id: `sess-${buildEntry.instance_id}`,
			direction_incarnation: "inc-mon-exit-1",
			pid: 999999800,
			start_time: proc.start,
			recorded_at: new Date().toISOString(),
		});

		const env = makeEnv(f.root);
		env.HOME = f.home;
		env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
		env.PI_FACTORY_STATE_DIR = f.root;
		env.PI_FACTORY_COORDINATION_DIR = f.root;
		env.PI_FACTORY_DAEMON_SOCKET = join(f.root, "absent.sock");

		const res = runInPty(["monitor", "mon-exit-no-err", "--interval", "0.1"], env, 0.1, 120, 30);
		assert.equal(res.status, 0, `stderr: ${res.stderr}`);
		assertPtyRestored(res.stdout);
		const frame = firstScreenFrame(res.stdout);
		assertLinesFit(frame, 120);
		const flat = frame.replace(/\s+/g, " ");
		const reason = "The worker exited without a verified result.";
		assert.equal(flat.split(reason).length - 1, 1, frame);
		assert.doesNotMatch(flat, /Uncertainty: Node build:/);
	}
});

test("monitor keeps clear command paired atomically with its safety reminder across truncation and narrow panes", () => {
	const factoryId = "11111111-2222-4333-8444-555555555555";
	const cancelAt = "2027-01-01T12:34:56.000Z";
	const clearCmd = `pi-factory clear ${factoryId}`;
	const nextAction = {
		kind: "clear" as const,
		command: clearCmd,
		safety_reminder: CLEAR_SAFETY_REMINDER,
		cancel_requested: { at: cancelAt },
		reason: "Execution settlement is unknown; operator clearance is eligible.",
		hold: {
			factory_id: factoryId,
			input_id: "sub-1",
			attempt_id: "att-1",
			task_id: "task-1",
			state: "released",
			release_authorized: true,
		},
	};
	const detail: StatusDetailResult = {
		daemon: { running: true, socket_path: "/tmp/test.sock", pid: 42 },
		factory: {
			factory_id: factoryId,
			name: "stuck-mon",
			current_version: "v1",
			management: "managed",
			stopped: false,
			deleted: false,
			deletion: null,
			control_error: null,
			current_error: null,
		},
		state: "uncertain",
		reason: "Execution settlement is unknown",
		needs_you: false,
		needs_you_items: [],
		uncertain: true,
		uncertainty: ["Execution settlement is unknown"],
		summary: {
			evidence: "available",
			state: "uncertain",
			queue_depth: 0,
			attention_count: 0,
		},
		last_run: null,
		attention: { deleted: false, readable: true, total: 0, items: [] },
		queue: null,
		live: null,
		graph: { evidence: "unavailable", absence: "evidence unavailable", explanation: "unknown" },
		nodes: [],
		pending_requests: [],
		request_errors: [],
		node_errors: [],
		next_action: nextAction,
	};
	const list: StatusListResult = {
		daemon: { running: true, socket_path: "/tmp/test.sock", pid: 42 },
		factories: [
			{
				factory_id: factoryId,
				name: "stuck-mon",
				current_version: "v1",
				management: "managed",
				stopped: false,
				needs_you: false,
				uncertain: true,
				uncertainty: ["Execution settlement is unknown"],
				control_error: null,
				current_error: null,
				summary: { evidence: "available", state: "uncertain", queue_depth: 0, attention_count: 0 },
				run_attempt_id: "att-1",
				last_run: null,
				next_action: nextAction,
			},
			{
				factory_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
				name: "healthy-mon",
				current_version: "v1",
				management: "managed",
				stopped: false,
				needs_you: false,
				uncertain: false,
				uncertainty: [],
				control_error: null,
				current_error: null,
				summary: { evidence: "available", state: "running", queue_depth: 0, attention_count: 0, progress: { total: 1, finished: 0, active: [] } },
				run_attempt_id: "att-2",
				last_run: null,
			},
		],
		damaged: [],
		deleted: [],
	};

	// Full detail and list render cancel time first, bare clear, and adjacent safety reminder.
	const fullDetail = formatStatusDetail(detail, { width: 100 });
	assert.ok(fullDetail.indexOf(cancelAt) < fullDetail.indexOf(clearCmd), fullDetail);
	assert.ok(fullDetail.indexOf(clearCmd) < fullDetail.indexOf(CLEAR_SAFETY_REMINDER), fullDetail);
	const fullList = formatStatusList(list, { width: 100 });
	assert.match(fullList, /Action needed \(1\)/);
	assert.ok(fullList.indexOf(cancelAt) < fullList.indexOf(clearCmd), fullList);
	assert.ok(fullList.indexOf(clearCmd) < fullList.indexOf(CLEAR_SAFETY_REMINDER), fullList);

	// Sweep small heights and narrow widths: clear MUST NEVER appear without its reminder!
	const clearCompact = clearCmd.replace(/\s+/g, "");
	for (const width of [28, 50, 80, 120]) {
		for (const height of [1, 2, 3, 4, 5, 6, 8, 12]) {
			const detailFrame = monitorDetail(detail, { width }, height).join("\n");
			const detailFlat = detailFrame.replace(/\s+/g, " ");
			if (detailFlat.includes("pi-factory clear")) {
				assert.ok(detailFrame.replace(/\s+/g, "").includes(clearCompact), `width=${width} height=${height} clipped clear cmd:\n${detailFrame}`);
				assert.ok(detailFlat.includes(CLEAR_SAFETY_REMINDER), `width=${width} height=${height} dropped safety reminder:\n${detailFrame}`);
			}
			const listFrame = monitorList(list, { width }, height).join("\n");
			const listFlat = listFrame.replace(/\s+/g, " ");
			if (listFlat.includes("pi-factory clear")) {
				assert.ok(listFrame.replace(/\s+/g, "").includes(clearCompact), `list width=${width} height=${height} clipped clear cmd:\n${listFrame}`);
				assert.ok(listFlat.includes(CLEAR_SAFETY_REMINDER), `list width=${width} height=${height} dropped safety reminder:\n${listFrame}`);
			}
		}
	}
});

test("pi-factory monitor refuses non-terminal output and points to status without changing storage", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-no-tty-"));
	try {
		const env = makeEnv(root);
		const before = snapshotStateDir(root);
		const result = runCli(["monitor"], env);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /interactive terminal/i);
		assert.match(result.stderr, /pi-factory status/);
		assertStateDirUnchanged(root, before, "monitor without a terminal");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
