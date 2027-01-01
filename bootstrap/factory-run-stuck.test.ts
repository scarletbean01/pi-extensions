/**
 * When `pi-factory run` has to wait and when it gives up on a run that cannot be seen to progress, at the process
 * seam. These tests sit out the grace periods, so they run side by side.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import type { GenerateRequest } from "./lifecycle.ts";
import { atomicJson, resultPath } from "./session-store.ts";
import { assertReleasedAndHeld, inspect, publishAsking, publishGated, hasPi, runCli, sessionModel, setupRun, startCli, waitFor, type Setup } from "./test-support/factory-run-fixture.ts";

const pause = (ms: number) => new Promise(resolvePause => setTimeout(resolvePause, ms));

const holdsRelease = (setup: Setup, factoryId: string) =>
	waitFor(async () => inspect(setup, factoryId).attempts[0]?.state, state => state === "released");

const sessionDirOf = (setup: Setup, factoryId: string) =>
	join(setup.f.cwd, ".pi", "agent-sessions", inspect(setup, factoryId).attempts[0]!.task_id);

/**
 * A Command node `a` that works until its gate opens, beside agent nodes that only acknowledge readiness. Their
 * persona has one model per entry of `rungs`, so that a test can fail them the way an unreachable model does.
 */
function publishLadders(setup: Setup, agents: GenerateRequest["agents"], { rungs, holdStart, first }: { rungs: number; holdStart?: string; first?: string }): { factoryId: string; openGate: () => void } {
	const { f, ops, agentDir, stubAgentNodes } = setup;
	const models = ["cheap", "strong"].slice(-rungs);
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: Object.fromEntries(models.map(name => [name, { model: `test-provider/${name}-model`, thinking: "low" }])),
	}));
	mkdirSync(join(f.cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "agents", "laddered.md"), `---\nname: laddered\ndescription: d\nmodels: ${models.map(name => `${name} x1`).join(", ")}\n---\nx\n`);
	// The Command node `a` (instance `a1-a`) keeps its own script; a node's later models get new instances.
	stubAgentNodes({ only: "*/a[23]-*", holdStart, first });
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

describe("pi-factory run that waits", { concurrency: 5 }, () => {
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
		// Nothing manages the Command node now: let it end before the fixture is removed.
		openGate();
		await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.a === "succeeded");
	});

	test("pi-factory run keeps waiting while a node has not started, until --timeout", { timeout: 180_000 }, async t => {
		const setup = setupRun(t);
		const { env, runCwd, brief, f, ops, stubAgentNodes } = setup;
		if (!await hasPi(t, env)) return;
		stubAgentNodes();
		const draft: GenerateRequest = {
			project_cwd: f.cwd, topology: "graph", task: "Never start",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
		};
		const factoryId = ops({ action: "publish", name: "idle", draft, sessionModel }).factory_id;

		const run = startCli(["run", "idle", "--file", brief, "--timeout", "75", "--json"], env, runCwd, 150_000);
		t.after(() => { run.child.kill("SIGKILL"); });
		const result = await run.done;

		assert.equal(result.status, 7, result.stdout + result.stderr);
		const output = JSON.parse(result.stdout);
		// Nothing shows that the node cannot start: only the operator's own limit ends the wait.
		assert.equal(output.state, "timed_out");
		assert.match(output.reason, /Timed out after 75 s\. Run .* still holds capacity/);
		assertReleasedAndHeld(setup, factoryId, "released");
	});

	/**
	 * Start `run` on a second factory of the same checkout and hold its launch back until `first` has taken the
	 * checkout, so that the checkout is held only once the second input is accepted.
	 */
	async function startBehind(t: TestContext, setup: Setup, first: () => Promise<void>, { agents = false, prepare }: { agents?: boolean; prepare?: (hc: string) => void } = {}) {
		const { env, runCwd, brief, f, publish, interceptHc, stubAgentNodes } = setup;
		const second = publish("second", "console.log('second')").factory_id;
		const gate = join(f.root, "preflight-gate");
		writeFileSync(gate, "");
		const hold = `[ "$HOLD_PREFLIGHT" = 1 ] && [ "$1" = server ] && while [ -e "${gate}" ] && [ -d "${f.root}" ]; do sleep 0.1; done`;
		if (prepare) prepare(hold);
		else if (agents) stubAgentNodes({ first: hold });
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

	test("pi-factory run waits as long as its node waits for another run's checkout lease", { timeout: 200_000 }, async t => {
		const setup = setupRun(t);
		const { env, runCwd, brief, f, publish } = setup;
		if (!await hasPi(t, env)) return;
		const factoryId = publish("demo", "console.log('ok')").factory_id;
		// Another Bootstrap run, outside any factory, has the checkout to itself until it is told to let go.
		const held = join(f.root, "lease-held");
		const letGo = join(f.root, "lease-release");
		const script = join(f.root, "lease.mjs");
		writeFileSync(script, [
			`import { existsSync, writeFileSync } from "node:fs";`,
			`import { acquireCheckoutObservation } from ${JSON.stringify(new URL("./checkout-observation.ts", import.meta.url).href)};`,
			`const lease = await acquireCheckoutObservation({ projectCwd: ${JSON.stringify(f.cwd)}, runId: "other", nodeId: "other", instanceId: "other", attemptId: "other.1", mode: "exclusive", waitMs: 2000 });`,
			`writeFileSync(${JSON.stringify(held)}, "");`,
			`while (!existsSync(${JSON.stringify(letGo)}) && existsSync(${JSON.stringify(f.root)})) await new Promise(wake => setTimeout(wake, 100));`,
			`lease.release();`,
		].join("\n"));
		const holder = spawn(process.execPath, ["--experimental-strip-types", script], { env, stdio: "ignore" });
		t.after(() => { holder.kill("SIGKILL"); });
		await waitFor(async () => existsSync(held), Boolean);

		const run = startCli(["run", "demo", "--file", brief, "--json"], env, runCwd, 170_000);
		t.after(() => { run.child.kill("SIGKILL"); });
		// Longer than any limit `run` puts on a run that cannot be seen to move.
		await pause(75_000);

		assert.equal(run.child.exitCode, null, run.progress());
		assert.deepEqual(await nodeStatuses(setup, factoryId), { check: "waiting" });
		writeFileSync(letGo, "");
		const result = await run.done;
		assert.equal(result.status, 0, result.stdout + result.stderr);
	});

	test("pi-factory run waits for a holder that has a failed node while its watcher is busy", { timeout: 180_000 }, async t => {
		const setup = setupRun(t);
		const { env, runCwd, brief, f } = setup;
		if (!await hasPi(t, env)) return;
		const holdStart = join(f.root, "hold-start");
		let laddered: ReturnType<typeof publishLadders>;
		let holder: ReturnType<typeof startCli>;
		const { run } = await startBehind(t, setup, async () => {
			holder = startCli(["run", laddered.factoryId, "--file", brief], env, runCwd, 150_000);
			t.after(() => { holder.child.kill("SIGKILL"); });
			await holdsRelease(setup, laddered.factoryId);
		}, { prepare: first => { laddered = publishLadders(setup, [agentNode("b"), agentNode("c")], { rungs: 2, holdStart, first }); } });
		const { factoryId, openGate } = laddered!;
		openGate();
		await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.a === "succeeded");

		writeFileSync(holdStart, "");
		failModel(setup, factoryId, "a2-b");
		await pause(6_000);
		failModel(setup, factoryId, "a3-c");
		await pause(25_000);

		assert.equal(run.child.exitCode, null, run.progress());
		assert.equal(holder!.child.exitCode, null, holder!.progress());
		rmSync(holdStart);
		await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.c !== "needs_attention");
		holder!.child.kill("SIGTERM");
		await holder!.done;
	});

	test("pi-factory run ends when the only unfinished nodes wait on a failed one", { timeout: 150_000 }, async t => {
		const setup = setupRun(t);
		const { env, runCwd, brief } = setup;
		if (!await hasPi(t, env)) return;
		const { factoryId, openGate } = publishLadders(setup, [agentNode("b"), { ...agentNode("c"), depends_on: ["b"] }], { rungs: 1 });
		const run = startCli(["run", "ladders", "--file", brief, "--json"], env, runCwd, 120_000);
		t.after(() => { run.child.kill("SIGKILL"); });
		await holdsRelease(setup, factoryId);
		openGate();
		await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.a === "succeeded");

		failModel(setup, factoryId, "a2-b");
		const result = await run.done;

		assert.equal(result.status, 7, result.stdout + result.stderr);
		assert.equal(JSON.parse(result.stdout).state, "uncertain");
		assertReleasedAndHeld(setup, factoryId, "released");
	});

	test("pi-factory run ends when its cancelled run has ended and cannot settle", { timeout: 150_000 }, async t => {
		const setup = setupRun(t);
		const { env, runCwd, brief } = setup;
		if (!await hasPi(t, env)) return;
		// The stub agent of `b` stays alive and never acts on the cancellation.
		const { factoryId, openGate } = publishLadders(setup, [agentNode("b")], { rungs: 1 });
		const run = startCli(["run", "ladders", "--file", brief, "--json"], env, runCwd, 120_000);
		t.after(() => { run.child.kill("SIGKILL"); });
		await holdsRelease(setup, factoryId);
		openGate();
		await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.a === "succeeded");

		run.child.kill("SIGINT");
		const result = await run.done;

		assert.equal(result.status, 7, result.stdout + result.stderr);
		const output = JSON.parse(result.stdout);
		assert.equal(output.state, "held");
		assert.match(output.reason, /The run ended but its capacity is still held/);
		assertReleasedAndHeld(setup, factoryId, "released");
	});

	test("pi-factory run ends when the run that took its checkout has ended and its manager does not settle it", { timeout: 200_000 }, async t => {
		const setup = setupRun(t);
		const { env, runCwd, brief } = setup;
		if (!await hasPi(t, env)) return;
		let laddered: ReturnType<typeof publishLadders>;
		let holder: ReturnType<typeof startCli>;
		const { run } = await startBehind(t, setup, async () => {
			holder = startCli(["run", laddered.factoryId, "--file", brief], env, runCwd, 170_000);
			t.after(() => { holder.child.kill("SIGKILL"); });
			await holdsRelease(setup, laddered.factoryId);
		}, { prepare: first => { laddered = publishLadders(setup, [agentNode("b")], { rungs: 1, first }); } });
		const { factoryId, openGate } = laddered!;
		openGate();
		await waitFor(() => nodeStatuses(setup, factoryId), nodes => nodes.a === "succeeded");
		holder!.child.kill("SIGINT");
		await waitFor(async () => JSON.parse((await runCli(["status", factoryId, "--json"], env, runCwd)).stdout).state, state => state === "ended");
		// Stopped before it gives up itself, the holder's `run` leaves its private manager in charge.
		holder!.child.kill("SIGSTOP");

		// Its watcher may be closing terminals, which takes longer than our own grace periods.
		await pause(30_000);
		assert.equal(run.child.exitCode, null, run.progress());
		const result = await run.done;

		assert.equal(result.status, 1, result.stdout + result.stderr);
		const output = JSON.parse(result.stdout);
		assert.equal(output.state, "not_started");
		assert.match(output.reason, /which is not progressing: its run has ended and the capacity was not released/);
		assert.equal(inspect(setup, factoryId).factory.management, "managed");
	});
});
