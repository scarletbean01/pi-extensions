import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import type { GenerateRequest } from "./lifecycle.ts";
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

function runInPty(args: string[], env: NodeJS.ProcessEnv, seconds = 0.4, columns = 28) {
	const python = String.raw`
import fcntl, os, select, struct, sys, termios, time
pid, fd = os.forkpty()
if pid == 0:
    os.execve(sys.argv[1], [sys.argv[1], *sys.argv[4:]], os.environ.copy())
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, int(sys.argv[3]), 0, 0))
before = termios.tcgetattr(fd)
out = bytearray()
startup_deadline = time.monotonic() + 5
while b"\x1b[?25l" not in out and time.monotonic() < startup_deadline:
    ready, _, _ = select.select([fd], [], [], 0.1)
    if ready:
        try: out.extend(os.read(fd, 65536))
        except OSError: break
deadline = time.monotonic() + float(os.environ.get("PI_FACTORY_TEST_PTY_SECONDS", "0.4"))
while time.monotonic() < deadline:
    ready, _, _ = select.select([fd], [], [], max(0, deadline - time.monotonic()))
    if ready:
        try: out.extend(os.read(fd, 65536))
        except OSError: break
os.write(fd, b"\x03")
end = time.monotonic() + 2
status = None
while time.monotonic() < end:
    try:
        got, status = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        break
    if got: break
    ready, _, _ = select.select([fd], [], [], 0.05)
    if ready:
        try: out.extend(os.read(fd, 65536))
        except OSError: pass
if status is None:
    os.kill(pid, 9)
    _, status = os.waitpid(pid, 0)
after = termios.tcgetattr(fd)
print(out.decode("utf-8", "replace"), end="")
print("\n__PTY_EXIT__=" + str(os.waitstatus_to_exitcode(status)))
print("__PTY_RESTORED__=" + str(before == after))
`;
	return spawnSync("python3", ["-c", python, PI_FACTORY_BIN, String(seconds), String(columns), ...args], {
		encoding: "utf8",
		env: { ...env, PI_FACTORY_TEST_PTY_SECONDS: String(seconds) },
		timeout: 10_000,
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
		const monitor = runInPty(["monitor", "--interval", "0.1"], env, 0.45);
		assert.equal(monitor.status, 0, `stderr: ${monitor.stderr}`);
		assert.match(monitor.stdout, /refresh 0\.1s/);
		assert.ok((monitor.stdout.match(/No factories published\./g) ?? []).length >= 2, monitor.stdout);
		assert.match(monitor.stdout, /__PTY_EXIT__=0/);
		assert.match(monitor.stdout, /__PTY_RESTORED__=True/);
		assert.ok(monitor.stdout.includes("\u001b[?25l"));
		assert.ok(monitor.stdout.includes("\u001b[?25h"));
		assertStateDirUnchanged(root, before, "monitor refresh");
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
			{ node_id: "build", persona: "builder", sub_task: "Implement" },
			{ node_id: "check", persona: "reviewer", sub_task: "Review", depends_on: ["build"] },
		],
	};
	const published = ops({ action: "publish", name: "monitor-detail", draft, sessionModel });
	const authority = createManagerAuthority({ pi_session_id: "monitor-detail-session" });
	ops({ action: "resume", factory_id: published.factory_id, authority });
	ops({ action: "submit", factory_id: published.factory_id, authority, reference: "mon-ref", brief: "Please implement and review." });
	await ops({ action: "launch", factory_id: published.factory_id, authority });
	revokeManagerAuthority(authority);

	const env = makeEnv(f.root);
	env.HOME = f.home;
	env.FACTORY_STATE_PATH = statePath;
	env.PI_BOOTSTRAP_STATE_DIR = join(f.home, ".pi", "agent", "bootstrap-sessions");
	env.PI_FACTORY_COORDINATION_DIR = f.root;
	const before = snapshotStateDir(f.root);
	const status = runCli(["status", "monitor-detail"], env);
	assert.equal(status.status, 0, `stderr: ${status.stderr}`);
	const monitor = runInPty(["monitor", "monitor-detail", "--interval", "0.1"], env, 0.1, 28);
	assert.equal(monitor.status, 0, `stderr: ${monitor.stderr}`);
	const normalized = monitor.stdout.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
	const statusTextWithoutGraph = status.stdout.split("Run graph:")[0]!.trim();
	assert.ok(normalized.includes(statusTextWithoutGraph), `monitor lost status detail:\n${normalized}`);
	const listStatus = runCli(["status"], env);
	assert.equal(listStatus.status, 0, `stderr: ${listStatus.stderr}`);
	const listMonitor = runInPty(["monitor", "--interval", "0.1"], env, 0.1, 28);
	assert.equal(listMonitor.status, 0, `stderr: ${listMonitor.stderr}`);
	const normalizedListMonitor = listMonitor.stdout.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
	assert.ok(normalizedListMonitor.includes(listStatus.stdout.trim()), `monitor list differs from status:\n${normalizedListMonitor}`);
	assert.match(normalized, /Queue:/);
	assert.match(normalized, /Run graph:/);
	assert.match(normalized, /Nodes:/);
	assert.match(normalized, /build/);
	assert.match(normalized, /check/);
	const graph = /Run graph:\n([\s\S]*?)\nNodes:/.exec(normalized)?.[1];
	assert.ok(graph, normalized);
	assert.ok(graph.split("\n").every(line => [...line].length <= 28), `graph exceeded 28 columns:\n${graph}`);
	assertStateDirUnchanged(f.root, before, "monitor detail refresh");
});

test("pi-factory monitor uses a 3-second default refresh", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-monitor-default-"));
	try {
		const startedAt = Date.now();
		const result = runInPty(["monitor"], makeEnv(root), 0.1);
		assert.ok(Date.now() - startedAt < 2_000, `Ctrl-C did not stop promptly (${Date.now() - startedAt}ms)`);
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		assert.match(result.stdout, /refresh 3s/);
		assert.match(result.stdout, /__PTY_EXIT__=0/, result.stdout);
	} finally {
		rmSync(root, { recursive: true, force: true });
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
