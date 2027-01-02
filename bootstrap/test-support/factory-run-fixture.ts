/** Shared fixture of the `pi-factory run` tests: scratch state, the fake `hc` on PATH and the CLI as a process. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { factoryOperations } from "../../factory/operations.ts";
import type { GenerateRequest } from "../lifecycle.ts";
import { probeCommand, gate } from "../test-harness.ts";
import { serviceFixture } from "./chain-fixture.ts";
import { setupFakeHcOnPath } from "./fake-hc-path.ts";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const PI_FACTORY_BIN = join(REPO_ROOT, "pi-factory");
export const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

export function commandDraft(projectCwd: string, script: string, extra: Partial<GenerateRequest> = {}): GenerateRequest {
	return {
		project_cwd: projectCwd,
		topology: "graph",
		task: "Run deterministic command node",
		agents: [{ node_id: "check", kind: "command", sub_task: "Execute script", command: process.execPath, args: ["-e", script] }],
		...extra,
	};
}

export function setupRun(t: TestContext) {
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
	const hcPath = join(fakeHc.binDir, "hc");
	copyFileSync(fakeHc.executablePath, `${fakeHc.executablePath}.real`);
	chmodSync(`${fakeHc.executablePath}.real`, 0o755);
	/** Put shell lines in front of the fake `hc`; they may refuse a call or change what it does. */
	const interceptHc = (lines: string) => {
		// Replace the script rather than rewrite it: the daemon may be running it, which a write makes fail with ETXTBSY.
		const next = `${hcPath}.next`;
		writeFileSync(next, `#!/bin/sh\n${lines}\nexec ${JSON.stringify(`${fakeHc.executablePath}.real`)} "$@"\n`, { mode: 0o755 });
		renameSync(next, hcPath);
	};
	const restoreHc = () => interceptHc("");
	/** Make the Host refuse to start nodes, so that a launch attempt fails before release. */
	const breakLaunches = ({ once = false } = {}) => {
		const marker = JSON.stringify(join(f.root, "launch-broken-once"));
		interceptHc(`[ "$1" = run ]${once ? ` && [ ! -e ${marker} ] && : > ${marker}` : ""} && { echo 'host cannot start a node' >&2; exit 1; }`);
	};
	/** Make the Host fail its preflight, so that no launch attempt is even recorded. */
	const breakHost = () => interceptHc(`[ "$1" = server ] && { echo 'host core is unreachable' >&2; exit 1; }`);
	/**
	 * Run `stub-agent-node.ts` where an agent node would start a real `pi`. `only` limits that to node scripts
	 * of that name, and a node started while the file `holdStart` exists comes up only once it is gone. `first`
	 * is a shell line to intercept `hc` with as well.
	 */
	const stubAgentNodes = ({ only = "*", holdStart, first = "" }: { only?: string; holdStart?: string; first?: string } = {}) => {
		const wait = holdStart ? `while [ -e "${holdStart}" ] && [ -d "${f.root}" ]; do sleep 0.1; done; ` : "";
		const stub = JSON.stringify(join(REPO_ROOT, "bootstrap/test-support/stub-agent-node.ts"));
		interceptHc([
			first,
			`for last; do :; done`,
			`case "$1:$last" in run:${only}.sh)`,
			`  printf '%sexec %s --experimental-strip-types %s --bootstrap-worker-config "%s"\\n' '${wait}' ${JSON.stringify(process.execPath)} ${stub} "\${last%.sh}.config.json" > "$last" ;;`,
			`esac`,
		].join("\n"));
	};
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
		interceptHc(`if ${matches}; then while [ -d ${JSON.stringify(f.root)} ] && [ ! -e ${JSON.stringify(open)} ]; do sleep 0.1; done; fi`);
		t.after(() => {
			for (const line of processesUsing(stateDir)) {
				try { process.kill(Number(line.split(":")[0]), "SIGKILL"); } catch { /* already gone */ }
			}
		});
		return () => writeFileSync(open, "");
	};
	return { f, ops, env, runCwd, stateDir, statePath, tmpDir, coordinationPath, agentDir, brief, publish, leaveDeadManager, breakLaunches, breakHost, interceptHc, restoreHc, stubAgentNodes, openGate, startGatedRun, freezeNode, stallHc };
}

interface CliResult { status: number | null; stdout: string; stderr: string }

export function startCli(args: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 60_000, detached = false) {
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

export const runCli = (args: string[], env: NodeJS.ProcessEnv, cwd: string) => startCli(args, env, cwd).done;

export async function waitFor<T>(observe: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 60_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await observe();
		if (done(value)) return;
		if (Date.now() >= deadline) throw new Error(`Timed out, last observed ${JSON.stringify(value)}`);
		await new Promise(resolveWait => setTimeout(resolveWait, 200));
	}
}

/** Processes that still carry this test's state directory, which only processes descended from its CLI calls do. */
export function processesUsing(stateDir: string): string[] {
	return readdirSync("/proc").filter(entry => /^\d+$/.test(entry)).flatMap(pid => {
		try {
			if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`PI_FACTORY_STATE_DIR=${stateDir}`)) return [];
			return [`${pid}: ${readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ")}`];
		} catch {
			return [];
		}
	});
}

export async function hasPi(t: TestContext, env: NodeJS.ProcessEnv): Promise<boolean> {
	return gate(t, await probeCommand("pi", ["--version"], env));
}

export type Setup = ReturnType<typeof setupRun>;

export const CHOICES = [{ choice_id: "keep", label: "Keep the API" }, { choice_id: "break", label: "Break the API" }];

export function publishAsking({ f, ops, stubAgentNodes }: Setup): string {
	stubAgentNodes();
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Need a decision",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Decide", intervention: { choices: CHOICES } }],
	};
	return ops({ action: "publish", name: "ask", draft, sessionModel }).factory_id;
}

/** A Command node that runs until the returned gate file appears or the fixture is gone. */
export function publishGated({ f, publish }: Setup): { factoryId: string; gatePath: string } {
	const gatePath = join(f.root, "gate");
	const script = `const fs = require("node:fs"); const wait = () => fs.existsSync(${JSON.stringify(gatePath)}) || !fs.existsSync(${JSON.stringify(f.root)}) ? process.exit(0) : setTimeout(wait, 50); wait();`;
	return { factoryId: publish("demo", script).factory_id, gatePath };
}

export const inspect = ({ ops }: Setup, factoryId: string) => ops({ action: "inspect", factory_id: factoryId });

/** The factory is handed back and the run's holds are still there, not cleared. */
export function assertReleasedAndHeld(setup: Setup, factoryId: string, attemptState: string) {
	const view = inspect(setup, factoryId);
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold?.input_id, view.queue[0]!.input_id);
	assert.equal(view.attempts.at(-1)!.state, attemptState);
}
