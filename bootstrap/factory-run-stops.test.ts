/**
 * How `pi-factory run` stops when a run cannot finish by itself, at the process seam: a real private manager,
 * the fake `hc` on PATH, and Command nodes or stub agent nodes, so no model is called.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { claimOutcome, readRunCancelRecordSafe } from "./cancellation.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { claimHandoff, offerHandoff } from "./handoff.ts";
import { finalizeReview, reserveRevision, reviewLoopFor, revisionExhaustionReason } from "./review-loop.ts";
import { atomicJson, completionRecord, readJson, resultPath, type WorkerConfig } from "./session-store.ts";
import { hasPi, processesUsing, runCli, sessionModel, setupRun, startCli, waitFor } from "./test-support/factory-run-fixture.ts";

type Setup = ReturnType<typeof setupRun>;

const CHOICES = [{ choice_id: "keep", label: "Keep the API" }, { choice_id: "break", label: "Break the API" }];

function publishAsking({ f, ops, stubAgentNodes }: Setup): string {
	stubAgentNodes();
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Need a decision",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Decide", intervention: { choices: CHOICES } }],
	};
	return ops({ action: "publish", name: "ask", draft, sessionModel }).factory_id;
}

/** A Command node that runs until the returned gate file appears or the fixture is gone. */
function publishGated({ f, publish }: Setup): { factoryId: string; gatePath: string } {
	const gatePath = join(f.root, "gate");
	const script = `const fs = require("node:fs"); const wait = () => fs.existsSync(${JSON.stringify(gatePath)}) || !fs.existsSync(${JSON.stringify(f.root)}) ? process.exit(0) : setTimeout(wait, 50); wait();`;
	return { factoryId: publish("demo", script).factory_id, gatePath };
}

const inspect = ({ ops }: Setup, factoryId: string) => ops({ action: "inspect", factory_id: factoryId });

/** The factory is handed back and the run's holds are still there, not cleared. */
function assertReleasedAndHeld(setup: Setup, factoryId: string, attemptState: string) {
	const view = inspect(setup, factoryId);
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold?.input_id, view.queue[0]!.input_id);
	assert.equal(view.attempts.at(-1)!.state, attemptState);
}

const pause = (ms: number) => new Promise(resolvePause => setTimeout(resolvePause, ms));

const holdsRelease = (setup: Setup, factoryId: string) =>
	waitFor(async () => inspect(setup, factoryId).attempts[0]?.state, state => state === "released");

const sessionDirOf = (setup: Setup, factoryId: string) =>
	join(setup.f.cwd, ".pi", "agent-sessions", inspect(setup, factoryId).attempts[0]!.task_id);

/**
 * A Command node `a` that works until its gate opens, beside agent nodes that only acknowledge readiness. Their
 * persona has one model per entry of `rungs`, so that a test can fail them the way an unreachable model does.
 */
function publishLadders(setup: Setup, agents: GenerateRequest["agents"], { rungs, holdStart }: { rungs: number; holdStart?: string }): { factoryId: string; openGate: () => void } {
	const { f, ops, agentDir, stubAgentNodes } = setup;
	const models = ["cheap", "strong"].slice(-rungs);
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: Object.fromEntries(models.map(name => [name, { model: `test-provider/${name}-model`, thinking: "low" }])),
	}));
	mkdirSync(join(f.cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "agents", "laddered.md"), `---\nname: laddered\ndescription: d\nmodels: ${models.map(name => `${name} x1`).join(", ")}\n---\nx\n`);
	// The Command node `a` (instance `a1-a`) keeps its own script; a node's later models get new instances.
	stubAgentNodes({ only: "*/a[23]-*", holdStart });
	const gatePath = join(f.root, "gate-a");
	const script = `const fs = require("node:fs"); const wait = () => fs.existsSync(${JSON.stringify(gatePath)}) || !fs.existsSync(${JSON.stringify(f.root)}) ? process.exit(0) : setTimeout(wait, 50); wait();`;
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Fail a model",
		agents: [{ node_id: "a", kind: "command", sub_task: "Work", command: process.execPath, args: ["-e", script] }, ...agents],
	};
	return { factoryId: ops({ action: "publish", name: "ladders", draft, sessionModel }).factory_id, openGate: () => writeFileSync(gatePath, "") };
}

const agentNode = (node_id: string) => ({ node_id, persona: "laddered", sub_task: node_id });

/** What a worker records when it cannot reach its model. */
function failModel(setup: Setup, factoryId: string, instance: string): void {
	atomicJson(join(sessionDirOf(setup, factoryId), `${instance}.error.json`), { error: "model unreachable", model_failure_cause: "outage" });
}

const nodeStatuses = async ({ env, runCwd }: Setup, factoryId: string): Promise<Record<string, string>> => {
	const { stdout } = await runCli(["status", factoryId, "--json"], env, runCwd);
	return Object.fromEntries((JSON.parse(stdout).nodes as Array<{ id: string; status: string }>).map(node => [node.id, node.status]));
};

test("pi-factory run does not stop for a failed node while another node is working", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief } = setup;
	if (!await hasPi(t, env)) return;
	const { factoryId, openGate } = publishLadders(setup, [agentNode("b")], { rungs: 1 });
	const run = startCli(["run", "ladders", "--file", brief, "--json"], env, runCwd, 120_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await holdsRelease(setup, factoryId);

	failModel(setup, factoryId, "a2-b");
	await pause(25_000);

	assert.equal(run.child.exitCode, null, run.progress());
	openGate();
	const result = await run.done;
	assert.equal(result.status, 5, result.stdout + result.stderr);
	assert.equal(JSON.parse(result.stdout).outcome, "failed");
});

test("pi-factory run does not stop for a failed node while the watcher is still busy with another", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, f } = setup;
	if (!await hasPi(t, env)) return;
	const holdStart = join(f.root, "hold-start");
	const { factoryId, openGate } = publishLadders(setup, [agentNode("b"), agentNode("c")], { rungs: 2, holdStart });
	const run = startCli(["run", "ladders", "--file", brief, "--json"], env, runCwd, 150_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await holdsRelease(setup, factoryId);
	openGate();
	await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.a === "succeeded");

	// The watcher starts b's next model, which is slow to come up, and cannot look at c meanwhile.
	writeFileSync(holdStart, "");
	failModel(setup, factoryId, "a2-b");
	await pause(6_000);
	failModel(setup, factoryId, "a3-c");
	await pause(25_000);

	assert.equal(run.child.exitCode, null, run.progress());
	rmSync(holdStart);
	await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.c !== "needs_attention");
	// A run that had given up meanwhile would be releasing the factory now.
	await pause(8_000);
	assert.equal(run.child.exitCode, null, run.progress());
	assert.equal(inspect(setup, factoryId).factory.management, "managed");
	run.child.kill("SIGTERM");
	assert.equal((await run.done).status, 7);
});

test("pi-factory run still stops for damaged evidence while another node is working", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief } = setup;
	if (!await hasPi(t, env)) return;
	const { factoryId, openGate } = publishLadders(setup, [agentNode("b")], { rungs: 1 });
	const run = startCli(["run", "ladders", "--file", brief, "--json"], env, runCwd, 120_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await holdsRelease(setup, factoryId);

	writeFileSync(resultPath(sessionDirOf(setup, factoryId), "a2-b"), "{not-json");
	const result = await run.done;

	assert.equal(result.status, 7, result.stdout + result.stderr);
	assert.equal(JSON.parse(result.stdout).state, "uncertain");
	openGate();
});

test("pi-factory run ends when its run stays with nothing running and nothing changing", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, f, ops, stubAgentNodes } = setup;
	if (!await hasPi(t, env)) return;
	stubAgentNodes();
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Never start",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	};
	const factoryId = ops({ action: "publish", name: "idle", draft, sessionModel }).factory_id;

	const run = startCli(["run", "idle", "--file", brief, "--json"], env, runCwd, 150_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	const result = await run.done;

	assert.equal(result.status, 7, result.stdout + result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "held");
	assert.match(output.reason, /nothing has changed for 60 s\. Nodes: build pending/);
	assertReleasedAndHeld(setup, factoryId, "released");
});

/**
 * Start `run` on a second factory of the same checkout and hold its launch back until `first` has taken the
 * checkout, so that the checkout is held only once the second input is accepted.
 */
async function startBehind(t: TestContext, setup: Setup, first: () => Promise<void>, { agents = false } = {}) {
	const { env, runCwd, brief, f, publish, interceptHc, stubAgentNodes } = setup;
	const second = publish("second", "console.log('second')").factory_id;
	const gate = join(f.root, "preflight-gate");
	writeFileSync(gate, "");
	const hold = `[ "$HOLD_PREFLIGHT" = 1 ] && [ "$1" = server ] && while [ -e "${gate}" ] && [ -d "${f.root}" ]; do sleep 0.1; done`;
	if (agents) stubAgentNodes({ first: hold });
	else interceptHc(hold);
	const run = startCli(["run", second, "--file", brief, "--json"], { ...env, HOLD_PREFLIGHT: "1" }, runCwd, 150_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(async () => inspect(setup, second).queue.length, length => length === 1);
	await first();
	rmSync(gate);
	return { second, run };
}

test("pi-factory run waits while the run that took its checkout is working", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	if (!await hasPi(t, setup.env)) return;
	const { factoryId, gatePath } = publishGated(setup);
	let holder: ReturnType<typeof startCli>;
	const { run } = await startBehind(t, setup, async () => {
		holder = startCli(["run", factoryId, "--file", setup.brief], setup.env, setup.runCwd, 120_000);
		t.after(() => { holder.child.kill("SIGKILL"); });
		await holdsRelease(setup, factoryId);
	});

	await pause(25_000);

	assert.equal(run.child.exitCode, null, run.progress());
	writeFileSync(gatePath, "");
	assert.equal((await holder!.done).status, 0);
	const result = await run.done;
	assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("pi-factory run ends when the run that took its checkout needs a person, and names it", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	if (!await hasPi(t, setup.env)) return;
	const factoryId = publishAsking(setup);
	const { second, run } = await startBehind(t, setup, async () => {
		const holder = await runCli(["run", factoryId, "--file", setup.brief], setup.env, setup.runCwd);
		assert.equal(holder.status, 6, holder.stderr);
	}, { agents: true });

	const result = await run.done;

	assert.equal(result.status, 1, result.stdout + result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "not_started");
	assert.match(output.reason, new RegExp(`checkout is held by run .* of factory "ask" \\(${factoryId}\\), which is not progressing: it needs a person`));
	assert.ok(output.next_steps.some((step: string) => step.endsWith(`pi-factory status ${factoryId}`)), result.stdout);
	assert.equal(inspect(setup, second).factory.management, "unmanaged");
});

test("pi-factory run ends when a Restart is pending for a failed launch and preflight now refuses", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, publish, f, agentDir, interceptHc } = setup;
	if (!await hasPi(t, env)) return;
	const factoryId = publish("demo", "console.log('ok')", { restart: { max_restarts: 1 } }).factory_id;
	// The first launch fails and leaves a configuration that no later preflight accepts.
	const marker = join(f.root, "broke-once");
	interceptHc(`[ "$1" = run ] && [ ! -e "${marker}" ] && : > "${marker}" && { echo '{not json' > "${join(agentDir, "bootstrap.json")}"; echo 'cannot start' >&2; exit 1; }`);

	const result = await runCli(["run", "demo", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 7, result.stdout + result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "not_started");
	assert.match(output.reason, /Launch could not start: .*The input still holds capacity/);
	assert.ok(output.next_steps.some((step: string) => step.endsWith(`pi-factory add ${factoryId}`)), result.stdout);
	assertReleasedAndHeld(setup, factoryId, "proven_not_released");
});

test("pi-factory run says the input still holds capacity when the Host goes down before its Restart, and its advice works", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, publish, f, interceptHc, restoreHc } = setup;
	if (!await hasPi(t, env)) return;
	const factoryId = publish("demo", "console.log('ok')", { restart: { max_restarts: 1 } }).factory_id;
	const marker = join(f.root, "broke-once");
	interceptHc([
		`[ "$1" = run ] && [ ! -e "${marker}" ] && { : > "${marker}"; echo 'cannot start' >&2; exit 1; }`,
		`[ "$1" = server ] && [ -e "${marker}" ] && { echo 'host down' >&2; exit 1; }`,
	].join("\n"));

	const result = await runCli(["run", "demo", "--file", brief, "--reference", "job", "--json"], env, runCwd);

	assert.equal(result.status, 7, result.stdout + result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "not_started");
	assert.match(output.reason, /The input still holds capacity \(run factory_run_/);
	assert.ok(output.next_steps.some((step: string) => step.endsWith(`pi-factory add ${factoryId}`)), result.stdout);
	assert.ok(output.next_steps.some((step: string) => step.endsWith(`pi-factory run ${factoryId} --reference job`)), result.stdout);

	restoreHc();
	const again = await runCli(["run", factoryId, "--file", brief, "--reference", "job"], env, runCwd);
	assert.equal(again.status, 0, again.stdout + again.stderr);
});

test("pi-factory run ends when a failed launch could not be recorded", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, publish, f, statePath, interceptHc } = setup;
	if (!await hasPi(t, env)) return;
	const factoryId = publish("demo", "console.log('ok')").factory_id;
	// The store stays locked past its timeout while the launcher tries to record the failure.
	const locked = join(f.root, "locked");
	const lock = join(f.root, "lock.mjs");
	writeFileSync(lock, [
		`import { writeFileSync } from "node:fs";`,
		`import { DatabaseSync } from "node:sqlite";`,
		`const db = new DatabaseSync(${JSON.stringify(statePath)});`,
		`db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");`,
		`writeFileSync(${JSON.stringify(locked)}, "");`,
		`setTimeout(() => db.exec("ROLLBACK"), 20_000);`,
	].join("\n"));
	interceptHc(`[ "$1" = run ] && { "${process.execPath}" "${lock}" >/dev/null 2>&1 & while [ ! -e "${locked}" ]; do sleep 0.1; done; echo 'cannot start' >&2; exit 1; }`);

	const result = await runCli(["run", "demo", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 7, result.stdout + result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "launch_failed");
	assert.match(output.reason, /left unfinished/);
	assertReleasedAndHeld(setup, factoryId, "reserved");
});

test("pi-factory run rerun on a failed launch reports it and ends", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, publish, breakLaunches } = setup;
	if (!await hasPi(t, env)) return;
	publish("demo", "console.log('ok')");
	breakLaunches();
	const args = ["run", "demo", "--file", brief, "--reference", "job", "--json"];
	const first = await runCli(args, env, runCwd);
	assert.equal(first.status, 7, first.stderr);

	const again = await runCli(args, env, runCwd);

	assert.equal(again.status, 7, again.stderr);
	assert.equal(JSON.parse(again.stdout).state, "launch_failed");
	assert.equal(JSON.parse(again.stdout).input_id, JSON.parse(first.stdout).input_id);
});

/** Start a daemon for the rest of the test, as the printed commands ask. */
async function serve(t: TestContext, { env, runCwd }: Setup): Promise<void> {
	const daemon = startCli(["serve"], env, runCwd, 150_000);
	t.after(async () => { daemon.child.kill("SIGTERM"); await daemon.done; });
	await waitFor(() => runCli(["status"], env, runCwd), result => /Daemon: running/.test(result.stdout));
}

test("pi-factory run ends with the cause when a launch fails, and keeps the holds for a retry", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, stateDir, brief, publish, breakLaunches, restoreHc } = setup;
	if (!await hasPi(t, env)) return;
	const factoryId = publish("demo", "console.log('ok')").factory_id;
	breakLaunches();

	const result = await runCli(["run", "demo", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 7, result.stderr);
	const output = JSON.parse(result.stdout);
	const view = inspect(setup, factoryId);
	assert.equal(output.state, "launch_failed");
	assert.match(output.reason, /host cannot start a node/);
	assert.deepEqual(output.run_ids, []);
	const retry = ["retry", factoryId, output.input_id, view.attempts[0]!.attempt_id];
	assert.ok(output.next_steps.some((step: string) => step.endsWith(`pi-factory ${retry.join(" ")}`)), result.stdout);
	assertReleasedAndHeld(setup, factoryId, "proven_not_released");
	assert.deepEqual(processesUsing(stateDir), []);

	// The printed commands work once the Host does.
	restoreHc();
	await serve(t, setup);
	const added = await runCli(["add", factoryId, "--yes"], env, runCwd);
	assert.equal(added.status, 0, added.stderr);
	const retried = await runCli([...retry, "--yes"], env, runCwd);
	assert.equal(retried.status, 0, retried.stderr);
	await waitFor(async () => inspect(setup, factoryId).queue[0]!.disposition, disposition => disposition === "settled");
});

test("pi-factory run waits for the automatic Restart of a launch that failed", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, publish, breakLaunches } = setup;
	if (!await hasPi(t, env)) return;
	const factoryId = publish("demo", "console.log('ok')", { restart: { max_restarts: 1 } }).factory_id;
	breakLaunches({ once: true });

	const result = await runCli(["run", "demo", "--file", brief], env, runCwd);

	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /^Outcome: succeeded$/m);
	assert.match(result.stderr, /launched restart 1\/1/);
	assert.equal(inspect(setup, factoryId).attempts.length, 2);
});

test("pi-factory run ends when a launch cannot start, and the same reference runs it later", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief, publish, breakHost, restoreHc } = setup;
	if (!await hasPi(t, env)) return;
	const factoryId = publish("demo", "console.log('ok')").factory_id;
	breakHost();

	const result = await runCli(["run", "demo", "--file", brief, "--reference", "job-1", "--json"], env, runCwd);

	assert.equal(result.status, 1, result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "not_started");
	assert.match(output.reason, /Launch could not start: .*(unreachable|preflight)/);
	const view = inspect(setup, factoryId);
	assert.equal(view.factory.management, "unmanaged");
	assert.deepEqual(view.attempts, []);
	assert.equal(view.capacity.blocking_hold, undefined);
	assert.deepEqual(view.queue.map(entry => entry.disposition), ["queued"]);

	restoreHc();
	const again = await runCli(["run", "demo", "--file", brief, "--reference", "job-1"], env, runCwd);

	assert.equal(again.status, 0, again.stderr);
});

test("pi-factory run --timeout exits 7, says what still runs, and neither cancels nor clears it", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief } = setup;
	const { factoryId, gatePath } = publishGated(setup);
	for (const value of ["0", "-1", "soon", ""]) {
		const usage = await runCli(["run", "demo", "--file", brief, `--timeout=${value}`], env, runCwd);
		assert.equal(usage.status, 2, `${value}: ${usage.stderr}`);
		assert.match(usage.stderr, /--timeout <seconds>/);
	}
	if (!await hasPi(t, env)) return;

	const result = await runCli(["run", "demo", "--file", brief, "--timeout", "8"], env, runCwd);

	assert.equal(result.status, 7, result.stderr);
	assert.match(result.stdout, /^State: timed out$/m);
	assert.match(result.stdout, /^Reason: Timed out after 8 s\. Run factory_run_\S+ .* still holds capacity; still running or waiting: check \w+\.$/m);
	assertReleasedAndHeld(setup, factoryId, "released");
	const view = inspect(setup, factoryId);
	assert.equal(readRunCancelRecordSafe(join(setup.f.cwd, ".pi", "agent-sessions", view.attempts[0]!.task_id)).value, undefined);
	writeFileSync(gatePath, "");
});

test("a private manager does not outlive a run that is killed", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { f, env, runCwd, stateDir, brief } = setup;
	if (!await hasPi(t, env)) return;
	publishGated(setup);

	// A killed run leaves its private manager's socket directory behind; keep it inside the fixture.
	const run = startCli(["run", "demo", "--file", brief], { ...env, TMPDIR: f.root }, runCwd, 120_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(() => runCli(["status", "demo", "--json"], env, runCwd), result => JSON.parse(result.stdout).state === "running");
	run.child.kill("SIGTERM");
	await run.done;

	await waitFor(async () => processesUsing(stateDir).filter(line => line.includes("--mode rpc")), left => left.length === 0, 20_000);
});

test("pi-factory run without a terminal leaves a Direction request pending and prints commands that answer it", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, brief } = setup;
	if (!await hasPi(t, env)) return;
	const factoryId = publishAsking(setup);

	const result = await runCli(["run", "ask", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 6, result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "needs_you");
	assert.match(output.reason, /build asks: Which API strategy should we follow\?/);
	assert.equal(output.request_ids.length, 1);
	const [requestId] = output.request_ids;
	assertReleasedAndHeld(setup, factoryId, "released");
	const add = `pi-factory add ${factoryId}`;
	const respond = `pi-factory respond ${factoryId} ${requestId} <keep|break>`;
	assert.ok(output.next_steps.some((step: string) => step.endsWith(add)), result.stdout);
	assert.ok(output.next_steps.some((step: string) => step.endsWith(respond)), result.stdout);

	await serve(t, setup);
	const added = await runCli(["add", factoryId, "--yes"], env, runCwd);
	assert.equal(added.status, 0, added.stderr);
	const answered = await runCli(["respond", factoryId, requestId, "keep", "--yes"], env, runCwd);
	assert.equal(answered.status, 0, answered.stderr);
	await waitFor(async () => inspect(setup, factoryId).queue[0]!.disposition, disposition => disposition === "settled");
});

/** Run the CLI under `script`, which gives it a terminal; `reply` types an answer when a question appears. */
function runInTerminal(t: TestContext, { env, runCwd, brief }: Setup, factory: string) {
	const quoted = [join(import.meta.dirname, "..", "pi-factory"), "run", factory, "--file", brief].map(part => `'${part}'`).join(" ");
	const child = spawn("script", ["-qec", quoted, "/dev/null"], { env: { ...env, SHELL: "/bin/sh" }, cwd: runCwd, stdio: ["pipe", "pipe", "pipe"] });
	t.after(() => { child.kill("SIGKILL"); });
	let output = "";
	let read = 0;
	child.stdout.on("data", chunk => { output += chunk.toString(); });
	const done = new Promise<number | null>(resolveDone => { child.once("close", resolveDone); });
	return {
		done,
		output: () => output,
		/** Close the terminal, as closing its window does: the command gets a hang-up. */
		close: () => { child.kill("SIGKILL"); },
		async reply(question: RegExp, answer: string) {
			await waitFor(async () => output.slice(read), unread => question.test(unread));
			read = output.length;
			child.stdin.write(`${answer}\r`);
		},
	};
}

test("pi-factory run asks a pending Direction request at the terminal, sends the answer and carries on", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	if (!await hasPi(t, setup.env)) return;
	const factoryId = publishAsking(setup);

	const run = runInTerminal(t, setup, "ask");
	await run.reply(/Choose 1-2 or d/, "1");
	await run.reply(/Guidance/, "");
	await run.reply(/Proceed\? \[y\/N\]/, "y");

	assert.equal(await run.done, 0, run.output());
	assert.match(run.output(), /Which API strategy should we follow\?/);
	assert.match(run.output(), /Outcome: succeeded/);
	const [request] = setup.ops({ action: "requests", factory_id: factoryId });
	assert.equal(request!.response_recorded, true);
});

/** No process of the run is left but what its nodes started. */
const ownProcesses = (stateDir: string) => processesUsing(stateDir).filter(line => /--mode rpc|factory\/cli\.ts/.test(line));

test("pi-factory run cancels the run on Ctrl-C typed at the Direction question", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	if (!await hasPi(t, setup.env)) return;
	const factoryId = publishAsking(setup);

	const run = runInTerminal(t, setup, "ask");
	await run.reply(/Choose 1-2 or d/, "\x03");

	assert.equal(await run.done, 5, run.output());
	assert.match(run.output(), /Press Ctrl-C again/);
	assert.match(run.output(), /Outcome: cancelled/);
	const view = inspect(setup, factoryId);
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold, undefined);
	assert.deepEqual(ownProcesses(setup.stateDir), []);
	const [request] = setup.ops({ action: "requests", factory_id: factoryId });
	assert.equal(request!.response_recorded, false);
});

for (const end of ["SIGTERM", "a closed terminal"] as const) {
	test(`pi-factory run releases the factory on ${end} at the Direction question`, { timeout: 150_000 }, async t => {
		const setup = setupRun(t);
		if (!await hasPi(t, setup.env)) return;
		const factoryId = publishAsking(setup);

		const run = runInTerminal(t, setup, "ask");
		await waitFor(async () => run.output(), output => /Choose 1-2 or d/.test(output));
		if (end === "SIGTERM") {
			const cli = ownProcesses(setup.stateDir).find(line => line.includes("factory/cli.ts"))!;
			process.kill(Number(cli.split(":")[0]), "SIGTERM");
			assert.equal(await run.done, 7, run.output());
			assert.match(run.output(), /Interrupted: released the factory/);
		} else {
			run.close();
		}

		await waitFor(async () => ownProcesses(setup.stateDir), left => left.length === 0, 20_000);
		assertReleasedAndHeld(setup, factoryId, "released");
	});
}

test("pi-factory run exits 6 for a used-up revision loop after its response, and does not clear it", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	const { env, f, stubAgentNodes, ops } = setup;
	if (!await hasPi(t, env)) return;
	stubAgentNodes();
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Review until it runs out",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review", persona: "builder", sub_task: "Review", depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
			},
		],
	};
	const factoryId = ops({ action: "publish", name: "loop", draft, sessionModel }).factory_id;

	const run = runInTerminal(t, setup, "loop");
	await waitFor(async () => inspect(setup, factoryId).attempts[0]?.state, state => state === "released");
	await exhaustReviewLoop(join(f.cwd, ".pi", "agent-sessions", inspect(setup, factoryId).attempts[0]!.task_id));
	// A mistyped brief path is reported and asked about again.
	await run.reply(/Choose 1-\d/, "retry");
	await run.reply(/brief file/, "/nonexistent/typo.md");
	await run.reply(/Could not read the brief: .*typo\.md[\s\S]*Choose 1-\d/, "takeover");
	await run.reply(/Proceed\? \[y\/N\]/, "y");

	assert.equal(await run.done, 6, run.output());
	assert.match(run.output(), /State: needs you/);
	assert.match(run.output(), /Reason: review: .*revision/);
	assert.match(run.output(), /pi-factory status /);
	assert.doesNotMatch(run.output(), /pi-factory clear/);
	assertReleasedAndHeld(setup, factoryId, "released");
	assert.equal(existsSync(join(setup.stateDir, "daemon.sock")), false);
});

/** Record that both nodes of the launched loop ran twice and the reviewer rejected until its limit. */
async function exhaustReviewLoop(sessionDir: string): Promise<void> {
	const manifest = readJson<{ task_id: string; review_plan: Parameters<typeof reviewLoopFor>[0] }>(join(sessionDir, "manifest.json"));
	const config = (instance: string) => readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
	const build = config("a1-build");
	const review = config("a2-review");
	const loop = reviewLoopFor(manifest.review_plan, review.instance_id)!;
	const finish = (node: WorkerConfig, attempt: number) => {
		const attemptId = `${node.instance_id}.${attempt}`;
		const at = new Date().toISOString();
		claimOutcome(sessionDir, { run_id: manifest.task_id, node_id: node.node_id, persona_name: node.persona_name, instance_id: node.instance_id, attempt_id: attemptId }, "completed", at, attemptId);
		const record = completionRecord(
			{ ...node, attempt_id: attemptId },
			{ agent_name: node.persona_name, node_id: node.node_id, status: "success", summary: "Done", detail: "Done", ...(node.node_id === "review" ? { outputs: { verdict: "reject" } } : {}) },
			"not_required",
			at,
		);
		const file = resultPath(sessionDir, attemptId);
		atomicJson(file, record);
		return { record, file, attemptId };
	};
	const handOff = (from: WorkerConfig, done: ReturnType<typeof finish>, to: WorkerConfig, attempt: number) => {
		const at = new Date().toISOString();
		const offer = offerHandoff({ ...from, attempt_id: done.attemptId }, done.record, done.file, at, undefined, to.instance_id, from.instance_id, attempt);
		claimHandoff({ ...to, predecessor: from.instance_id, attempt_id: `${to.instance_id}.${attempt}` }, { outcome: "proceed", offer, input_digest: offer.input_digest, predecessor: done.record }, `session-${from.instance_id}`, at);
	};
	handOff(build, finish(build, 1), review, 1);
	const first = finish(review, 1);
	await reserveRevision(sessionDir, manifest.task_id, manifest.review_plan!, loop, 2);
	handOff(review, first, build, 2);
	handOff(build, finish(build, 2), review, 2);
	finish(review, 2);
	finalizeReview(sessionDir, manifest.task_id, loop, 2, revisionExhaustionReason(loop, "loop_limit"), loop.reviewer, { force: true, exhaustedState: "needs_attention" });
}

test("pi-factory run exits 7 when the run's evidence is uncertain", { timeout: 180_000 }, async t => {
	const setup = setupRun(t);
	const { env, runCwd, f, brief, ops, stubAgentNodes } = setup;
	if (!await hasPi(t, env)) return;
	stubAgentNodes();
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Damage the evidence",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	};
	const factoryId = ops({ action: "publish", name: "damaged", draft, sessionModel }).factory_id;

	const run = startCli(["run", "damaged", "--file", brief, "--json"], env, runCwd, 120_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(async () => inspect(setup, factoryId).attempts[0]?.state, state => state === "released");
	const sessionDir = join(f.cwd, ".pi", "agent-sessions", inspect(setup, factoryId).attempts[0]!.task_id);
	writeFileSync(resultPath(sessionDir, "a1-build"), "{not-json");
	const result = await run.done;

	assert.equal(result.status, 7, result.stderr);
	const output = JSON.parse(result.stdout);
	assert.equal(output.state, "uncertain");
	assert.ok(output.reason);
	assertReleasedAndHeld(setup, factoryId, "released");
});
