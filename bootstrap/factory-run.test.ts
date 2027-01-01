/**
 * `pi-factory run` at the process seam: a real private manager (wrapped Pi) with scratch state, the fake
 * `hc` on PATH and Command nodes, so no model is called. Only what a user can observe is checked.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createManagerAuthority } from "../factory/operations.ts";
import { hasPi, processesUsing, runCli, setupRun, startCli, waitFor } from "./test-support/factory-run-fixture.ts";

test("pi-factory run returns the succeeded result, then leaves the factory released and nothing running", { timeout: 120_000 }, async t => {
	const { env, runCwd, stateDir, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");

	const result = await runCli(["run", "demo", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(output.factory_id, published.factory_id);
	assert.equal(output.outcome, "succeeded");
	assert.equal(output.input_id, view.queue[0]!.input_id);
	assert.deepEqual(output.run_ids, [view.attempts[0]!.task_id]);
	assert.match(result.stderr, /launched FIFO input/);
	assert.match(result.stderr, /ended: succeeded/);
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold, undefined);
	assert.equal(existsSync(join(stateDir, "daemon.sock")), false);
	assert.equal(existsSync(join(stateDir, "factories.sqlite.daemon.lock")), false);
	assert.deepEqual(processesUsing(stateDir), []);
});

test("pi-factory run exits 5 with the outcome when the run finishes without succeeding", { timeout: 120_000 }, async t => {
	const { env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "process.exit(3)");

	const result = await runCli(["run", "demo", "--file", brief], env, runCwd);

	assert.equal(result.status, 5, result.stderr);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.match(result.stdout, /^Outcome: failed$/m);
	assert.ok(result.stdout.includes(`Input ID: ${view.queue[0]!.input_id}`), result.stdout);
	assert.ok(result.stdout.includes(`Run IDs: ${view.attempts[0]!.task_id}`), result.stdout);
	assert.equal(view.factory.management, "unmanaged");
});

test("pi-factory run waits through an automatic Restart and reports it", { timeout: 150_000 }, async t => {
	const { f, env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const marker = JSON.stringify(join(f.root, "failed-once"));
	const published = publish(
		"demo",
		`const fs = require("node:fs"); if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ""); process.exit(1); }`,
		{ restart: { max_restarts: 1 } },
	);

	const result = await runCli(["run", "demo", "--file", brief, "--json"], env, runCwd);

	assert.equal(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(output.outcome, "succeeded");
	assert.deepEqual(output.run_ids, view.attempts.map(attempt => attempt.task_id));
	assert.equal(output.run_ids.length, 2);
	assert.match(result.stderr, /launched restart 1\/1/);
	assert.match(result.stderr, /ended: failed[\s\S]*ended: succeeded/);
});

test("pi-factory run refuses a factory it must not touch, says why and changes nothing", { timeout: 150_000 }, async t => {
	const { env, runCwd, brief, publish, ops, leaveDeadManager } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const record = (factoryId: string) => {
		const view = ops({ action: "inspect", factory_id: factoryId });
		return {
			management: view.factory.management,
			manager: ops({ action: "publication_target", factory_id: factoryId }),
			stopped: view.stopped,
			queue: view.queue.map(entry => [entry.reference, entry.disposition]),
			attempts: view.attempts.map(attempt => [attempt.attempt_id, attempt.state]),
		};
	};
	const refuses = async (name: string, factoryId: string, reason: RegExp) => {
		const before = record(factoryId);
		const result = await runCli(["run", name, "--file", brief], env, runCwd);
		assert.equal(result.status, 1, `${name}: ${result.stderr}`);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, reason);
		assert.deepEqual(record(factoryId), before, name);
	};
	/** Publish, take over in this process, prepare, and optionally hand back. */
	const prepared = async (name: string, prepare: (factoryId: string, authority: ReturnType<typeof createManagerAuthority>) => unknown, handBack = true) => {
		const { factory_id } = publish(name, "console.log('ok')");
		const authority = createManagerAuthority({ pi_session_id: name });
		ops({ action: "resume", factory_id, authority });
		await prepare(factory_id, authority);
		if (handBack) ops({ action: "release", factory_id, authority });
		return factory_id;
	};

	const stopped = await prepared("stopped", (factory_id, authority) => ops({ action: "stop", factory_id, authority }));
	await refuses("stopped", stopped, /it is stopped, and run does not clear the stop fence/);
	const queued = await prepared("queued", (factory_id, authority) => ops({ action: "submit", factory_id, reference: "earlier", brief: "first in line", authority }));
	await refuses("queued", queued, /other inputs are queued: earlier/);
	const live = await prepared("live", () => undefined, false);
	await refuses("live", live, new RegExp(`a live process manages it \\(PID ${process.pid}\\)`));
	const dead = publish("dead", "console.log('ok')").factory_id;
	leaveDeadManager(dead, "resume");
	await refuses("dead", dead, /recorded as managed by a process that is gone/);
	const held = await prepared("held", async (factory_id, authority) => {
		const { input_id } = ops({ action: "submit", factory_id, reference: "running", brief: "still running", authority });
		await ops({ action: "launch", factory_id, input_id, authority });
	});
	await refuses("held", held, /capacity is held by run /);
});

test("pi-factory run checks for a worker session and its usage before anything else", async t => {
	const { env, runCwd, brief, publish, ops } = setupRun(t);
	const published = publish("demo", "console.log('ok')");

	const inWorker = await runCli(["run", "demo", "--file", brief], { ...env, PI_BOOTSTRAP_WORKER: "1" }, runCwd);
	assert.equal(inWorker.status, 1);
	assert.match(inWorker.stderr, /Bootstrap worker session/);
	for (const args of [["run"], ["run", "demo", "extra"], ["run", "demo", "--yes"], ["run", "demo", "--reference"], ["run", "demo", "--file="]]) {
		const usage = await runCli(args, env, runCwd);
		assert.equal(usage.status, 2, `${args.join(" ")}: ${usage.stderr}`);
		assert.match(usage.stderr, /pi-factory run <factory>/);
	}
	const unknown = await runCli(["run", "nothing", "--file", brief], env, runCwd);
	assert.equal(unknown.status, 1);
	assert.match(unknown.stderr, /Factory not found: nothing/);
	assert.equal(ops({ action: "inspect", factory_id: published.factory_id }).factory.management, "unmanaged");
});

test("pi-factory run needs the same checkout trust as a launch in Pi, and claims nothing without it", { timeout: 120_000 }, async t => {
	const { f, env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "settings.json"), "{}\n");

	const result = await runCli(["run", "demo", "--file", brief], env, runCwd);

	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /Factory run refused: target checkout .* is not trusted/);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(view.factory.management, "unmanaged");
	assert.deepEqual(view.queue, []);
});

test("pi-factory run takes --reference, and the same reference and brief reach the same input", { timeout: 120_000 }, async t => {
	const { env, runCwd, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	const run = async () => {
		const result = await runCli(["run", "demo", "--file", brief, "--reference", "ticket-7", "--json"], env, runCwd);
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout);
	};

	const first = await run();
	const second = await run();

	assert.equal(first.reference, "ticket-7");
	assert.deepEqual(second, first);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.deepEqual(view.queue.map(entry => entry.reference), ["ticket-7"]);
	assert.equal(view.attempts.length, 1);

	writeFileSync(brief, "Another brief\n");
	const conflicting = await runCli(["run", "demo", "--file", brief, "--reference", "ticket-7"], env, runCwd);
	assert.equal(conflicting.status, 1, conflicting.stderr);
	assert.equal(conflicting.stdout, "");
	assert.match(conflicting.stderr, /already exists with a different brief/);
	const after = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(after.factory.management, "unmanaged");
	assert.equal(after.attempts.length, 1);
});

test("pi-factory run leaves daemon members, the daemon and its factories alone", { timeout: 180_000 }, async t => {
	const { env, runCwd, stateDir, brief, publish, ops, leaveDeadManager } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	const member = publish("member", "console.log('ok')").factory_id;
	leaveDeadManager(member, "add");
	const managerOf = (factoryId: string) => ops({ action: "publication_target", factory_id: factoryId });
	const before = managerOf(member);

	const alone = await runCli(["run", "demo", "--file", brief], env, runCwd);

	assert.equal(alone.status, 0, alone.stderr);
	assert.deepEqual(managerOf(member), before);
	assert.equal(ops({ action: "inspect", factory_id: member }).attempts.length, 0);
	assert.doesNotMatch(alone.stderr, /Took over/);

	const serve = startCli(["serve"], env, runCwd, 150_000);
	t.after(async () => { serve.child.kill("SIGTERM"); await serve.done; });
	await waitFor(() => runCli(["status"], env, runCwd), result => /Daemon: running/.test(result.stdout));

	// The daemon has now taken over its member, so run must not; it still runs a factory the daemon does not manage.
	const managed = await runCli(["run", "member", "--file", brief], env, runCwd);
	assert.equal(managed.status, 1, managed.stderr);
	assert.match(managed.stderr, /the Factory daemon manages it\. Submit with `pi-factory submit/);
	// Its left-behind input works on the same checkout; wait for the daemon to finish it.
	await waitFor(async () => ops({ action: "inspect", factory_id: member }).queue[0]!.disposition, disposition => disposition === "settled");
	const beside = await runCli(["run", published.factory_id, "--file", brief], env, runCwd);
	assert.equal(beside.status, 0, beside.stderr);
	assert.equal(serve.child.exitCode, null);
	assert.equal(existsSync(join(stateDir, "daemon.sock")), true);
	assert.match((await runCli(["status"], env, runCwd)).stdout, /Daemon: running/);
});

test("pi-factory status does not advise starting a daemon for a factory while run manages it", { timeout: 150_000 }, async t => {
	const { f, env, runCwd, brief, publish } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const gatePath = join(f.root, "gate");
	// The node finishes when the gate opens, or when a failed test has already removed the fixture.
	publish("demo", `const fs = require("node:fs"); const wait = () => fs.existsSync(${JSON.stringify(gatePath)}) || !fs.existsSync(${JSON.stringify(f.root)}) ? process.exit(0) : setTimeout(wait, 50); wait();`);
	const advice = /To install the service|To start it/;
	const statuses = async () => Promise.all([["status"], ["status", "demo"]].map(async args => (await runCli(args, env, runCwd)).stdout));
	for (const stdout of await statuses()) assert.match(stdout, advice);

	const run = startCli(["run", "demo", "--file", brief], env, runCwd, 120_000);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(() => runCli(["status", "demo", "--json"], env, runCwd), result => JSON.parse(result.stdout).state === "running");
	for (const stdout of await statuses()) {
		assert.match(stdout, /Daemon: down/);
		assert.doesNotMatch(stdout, advice);
	}

	writeFileSync(gatePath, "");
	const result = await run.done;
	assert.equal(result.status, 0, result.stderr);
	for (const stdout of await statuses()) assert.match(stdout, advice);
});
