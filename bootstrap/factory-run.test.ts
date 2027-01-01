/**
 * `pi-factory run` at the process seam: a real private manager (wrapped Pi) with scratch state, the fake
 * `hc` on PATH and Command nodes, so no model is called. Only what a user can observe is checked.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createManagerAuthority } from "../factory/operations.ts";
import { hasPi, processesUsing, publishAsking, publishGated, runCli, setupRun, startCli, waitFor } from "./test-support/factory-run-fixture.ts";
import { assertStateDirUnchanged, snapshotStateDir } from "./test-support/factory-viewer-fixture.ts";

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

test("an unmanaged run does not need a usable daemon socket path", { timeout: 120_000 }, async t => {
	const { f, env, stateDir, runCwd, brief, publish } = setupRun(t);
	if (!await hasPi(t, env)) return;
	publish("demo", "console.log('ok')");
	const deepStateDir = join(f.root, "deep".repeat(30));
	renameSync(stateDir, deepStateDir);
	const result = await runCli(["run", "demo", "--file", brief], { ...env, PI_FACTORY_STATE_DIR: deepStateDir }, runCwd);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /^Outcome: succeeded$/m);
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

test("pi-factory receipt reads both settled runs of a restarted input after the daemon stops", { timeout: 120_000 }, async t => {
	const { f, env, runCwd, stateDir, coordinationPath, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const marker = JSON.stringify(join(f.root, "receipt-restart"));
	const { factory_id } = publish("receipt-history",
		`const fs = require('node:fs'); if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ''); process.exit(3); }`,
		{ restart: { max_restarts: 1 } });
	const serve = startCli(["serve"], env, runCwd, 110_000);
	t.after(async () => { serve.child.kill("SIGTERM"); await serve.done; });
	await waitFor(() => runCli(["status"], env, runCwd), result => /Daemon: running/.test(result.stdout));
	const added = await runCli(["add", factory_id, "--yes"], env, runCwd);
	assert.equal(added.status, 0, added.stderr);
	const result = await runCli(["run", "receipt-history", "--file", brief, "--reference", "retrying-check", "--json"], env, runCwd);
	assert.equal(result.status, 0, result.stderr);
	const { input_id, run_ids } = JSON.parse(result.stdout);
	serve.child.kill("SIGTERM");
	assert.equal((await serve.done).status, 0);
	const coordDir = join(coordinationPath, "..");
	const stateBefore = snapshotStateDir(stateDir);
	const coordBefore = snapshotStateDir(coordDir);
	const runBefore = snapshotStateDir(join(f.cwd, ".pi", "agent-sessions"));
	const shown = await runCli(["receipt", factory_id, "retrying", "--json"], env, runCwd);
	assert.equal(shown.status, 0, shown.stderr);
	const receipt = JSON.parse(shown.stdout);
	assert.equal(receipt.input_id, input_id);
	assert.equal(receipt.disposition, "settled");
	assert.equal(receipt.outcome, "succeeded");
	assert.deepEqual(receipt.runs.map((run: any) => run.task_id), run_ids);
	assert.deepEqual(receipt.runs.map((run: any) => run.outcome), ["failed", "succeeded"]);
	assert.deepEqual(receipt.runs.map((run: any) => run.error), [undefined, undefined]);
	assert.deepEqual(receipt.runs.map((run: any) => run.nodes.map((node: any) => [node.node_id, node.state])), [[["check", "failed"]], [["check", "succeeded"]]]);
	assert.equal(receipt.runs[0].nodes[0].command.exit_code, 3);
	assertStateDirUnchanged(stateDir, stateBefore);
	assertStateDirUnchanged(coordDir, coordBefore);
	assertStateDirUnchanged(join(f.cwd, ".pi", "agent-sessions"), runBefore);

	ops({ action: "record_outcome", factory_id, input_id, outcome: "merged", caller: "human", recorded_by: "human:test" });
	const text = await runCli(["receipt", "receipt-history", "1"], env, runCwd);
	assert.equal(text.status, 0, text.stderr);
	assert.match(text.stdout, /^Outcome: merged$/m);
	assert.match(text.stdout, /check: failed.*exit code 3/);
	assert.doesNotMatch(text.stdout, /settlement:/);
	assert.doesNotMatch(text.stdout.split("  Run 2:")[1]!, /^\s+Error:/m);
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
	const refuses = async (name: string, factoryId: string, reason: RegExp, flags: string[] = []) => {
		const before = record(factoryId);
		const result = await runCli(["run", name, "--file", brief, ...flags], env, runCwd);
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
	await refuses("live", live, /A live manager is never replaced/, ["--takeover"]);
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
		assert.match(usage.stderr, /pi-factory run <factory\|factory-file>/);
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

test("pi-factory run joins its daemon's queue without taking over management", { timeout: 180_000 }, async t => {
	const { f, env, runCwd, stateDir, tmpDir, brief, publish, ops, leaveDeadManager } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	const predecessorGate = join(f.root, "predecessor-done");
	const targetGate = join(f.root, "target-done");
	const startedMarker = join(f.root, "first-started");
	const member = publish("member", `
		const fs = require('node:fs');
		const first = !fs.existsSync(${JSON.stringify(startedMarker)});
		fs.writeFileSync(${JSON.stringify(startedMarker)}, '');
		const gate = first ? ${JSON.stringify(predecessorGate)} : ${JSON.stringify(targetGate)};
		const wait = () => fs.existsSync(gate) || !fs.existsSync(${JSON.stringify(f.root)}) ? process.exit(0) : setTimeout(wait, 50);
		wait();
	`).factory_id;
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

	const inspectMember = () => ops({ action: "inspect", factory_id: member });
	await waitFor(async () => existsSync(startedMarker), Boolean);
	const daemonOwner = managerOf(member);
	const predecessor = inspectMember().queue[0]!.input_id;
	const args = (reference: string) => ["run", "member", "--file", brief, "--reference", reference, "--json"];
	const waitAccepted = (run: ReturnType<typeof startCli>) => waitFor(async () => run.progress(), text => /Accepted input/.test(text));

	const timed = await runCli([...args("cancel-me"), "--timeout", "1"], env, runCwd);
	assert.equal(timed.status, 7, timed.stderr);
	assert.equal(JSON.parse(timed.stdout).state, "timed_out");
	assert.deepEqual(JSON.parse(timed.stdout).run_ids, []);
	const cancel = startCli(args("cancel-me"), env, runCwd);
	await waitAccepted(cancel);
	cancel.child.kill("SIGINT");
	const cancelled = await cancel.done;
	assert.equal(cancelled.status, 5, cancelled.stderr);
	assert.equal(JSON.parse(cancelled.stdout).outcome, "discarded");
	assert.equal(inspectMember().capacity.blocking_hold?.input_id, predecessor);

	const target = startCli(args("target"), env, runCwd);
	await waitAccepted(target);
	const targetId = inspectMember().queue.find(item => item.reference === "target")!.input_id;
	assert.equal(inspectMember().capacity.blocking_hold?.input_id, predecessor);
	assert.deepEqual(readdirSync(tmpDir).filter(name => name.startsWith("pi-run-")), []);
	writeFileSync(predecessorGate, "");
	await waitFor(async () => inspectMember().capacity.blocking_hold, hold => hold?.input_id === targetId && hold.release_authorized);
	assert.equal(target.child.exitCode, null);
	target.child.kill("SIGTERM");
	const detached = await target.done;
	assert.equal(detached.status, 7, detached.stderr);
	assert.equal(JSON.parse(detached.stdout).input_id, targetId);
	assert.deepEqual(managerOf(member), daemonOwner);

	writeFileSync(targetGate, "");
	const managed = await runCli(args("target"), env, runCwd);
	assert.equal(managed.status, 0, managed.stderr);
	const completed = inspectMember();
	assert.equal(JSON.parse(managed.stdout).input_id, targetId);
	assert.deepEqual(JSON.parse(managed.stdout).run_ids, completed.attempts.filter(item => item.input_id === targetId).map(item => item.task_id));
	assert.equal(completed.attempts.length, 2);
	assert.equal(completed.queue.filter(item => item.reference === "target").length, 1);
	assert.deepEqual(managerOf(member), daemonOwner);
	const different = join(runCwd, "different.md");
	writeFileSync(different, "A different brief");
	const conflict = await runCli(["run", "member", "--file", different, "--reference", "target"], env, runCwd);
	assert.equal(conflict.status, 1, conflict.stderr);
	assert.match(conflict.stderr, /already exists with a different brief/);

	const stopped = await runCli(["stop", "member", "--yes"], env, runCwd);
	assert.equal(stopped.status, 0, stopped.stderr);
	const stoppedView = inspectMember();
	assert.ok(stoppedView.stopped);
	const refused = await runCli(args("refused"), env, runCwd);
	assert.equal(refused.status, 1, refused.stderr);
	assert.match(refused.stderr, /stopped/);
	assert.equal(inspectMember().stopped, stoppedView.stopped);
	assert.deepEqual(inspectMember().queue, stoppedView.queue);
	// An unrelated factory still starts its own private manager.
	const beside = await runCli(["run", published.factory_id, "--file", brief], env, runCwd);
	assert.equal(beside.status, 0, beside.stderr);
	assert.equal(serve.child.exitCode, null);
	assert.equal(existsSync(join(stateDir, "daemon.sock")), true);
	assert.match((await runCli(["status"], env, runCwd)).stdout, /Daemon: running/);
});

test("pi-factory run uses daemon watcher progress, cancellation and direction requests", { timeout: 150_000 }, async t => {
	const setup = setupRun(t);
	const { f, env, runCwd, brief, ops, publish, breakHost, restoreHc, freezeNode } = setup;
	if (!await hasPi(t, env)) return;
	const failure = publish("failure", "process.exit(3)").factory_id;
	const blocked = publish("blocked", "console.log('ok')").factory_id;
	const marker = JSON.stringify(join(f.root, "failed-once"));
	const restarting = publish("restarting", `const fs = require('node:fs'); if (!fs.existsSync(${marker})) { fs.writeFileSync(${marker}, ''); process.exit(1); }`, { restart: { max_restarts: 1 } }).factory_id;
	const { factoryId: gated } = publishGated(setup);
	const serve = startCli(["serve"], env, runCwd, 150_000);
	t.after(async () => { serve.child.kill("SIGTERM"); await serve.done; });
	await waitFor(() => runCli(["status"], env, runCwd), result => /Daemon: running/.test(result.stdout));
	for (const id of [failure, blocked, gated, restarting]) {
		const added = await runCli(["add", id, "--yes"], env, runCwd);
		assert.equal(added.status, 0, added.stderr);
	}
	const args = (id: string) => ["run", id, "--file", brief];
	const failed = await runCli(args(failure), env, runCwd);
	assert.equal(failed.status, 5, failed.stderr);
	assert.match(failed.stdout, /^Outcome: failed$/m);
	const restarted = await runCli([...args(restarting), "--json"], env, runCwd);
	assert.equal(restarted.status, 0, restarted.stderr);
	assert.equal(JSON.parse(restarted.stdout).run_ids.length, 2);
	assert.match(restarted.stderr, /Released restart 1\/1 .*\(trigger:/);

	breakHost();
	const queued = await runCli(["submit", blocked, "--file", brief, "--reference", "ahead"], env, runCwd);
	assert.equal(queued.status, 0, queued.stderr);
	const inspectBlocked = () => ops({ action: "inspect", factory_id: blocked });
	const headId = inspectBlocked().queue[0]!.input_id;
	const cannotStart = await runCli([...args(blocked), "--json", "--timeout", "30"], env, runCwd);
	assert.equal(cannotStart.status, 1, cannotStart.stderr);
	assert.equal(JSON.parse(cannotStart.stdout).state, "not_started");
	assert.match(JSON.parse(cannotStart.stdout).reason, /unreachable|preflight/);
	assert.ok(JSON.parse(cannotStart.stdout).reason.includes(`Queue head input ${headId}`));
	assert.deepEqual(inspectBlocked().queue.map(entry => entry.disposition), ["queued", "queued"]);

	const waitBehind = startCli([...args(blocked), "--json", "--timeout", "30"], env, runCwd);
	await waitFor(async () => waitBehind.progress(), text => /Accepted input/.test(text));
	const stopped = await runCli(["stop", blocked, "--yes"], env, runCwd);
	assert.equal(stopped.status, 0, stopped.stderr);
	restoreHc();
	const stoppedWait = await waitBehind.done;
	assert.equal(stoppedWait.status, 1, stoppedWait.stderr);
	assert.equal(JSON.parse(stoppedWait.stdout).state, "not_started");
	assert.match(JSON.parse(stoppedWait.stdout).reason, /stopped/);
	assert.ok(JSON.parse(stoppedWait.stdout).reason.includes(`Queue head input ${headId}`));
	assert.equal(inspectBlocked().factory.management, "managed");
	assert.deepEqual(inspectBlocked().queue.map(entry => entry.disposition), ["queued", "queued", "queued"]);

	const active = startCli([...args(gated), "--json"], env, runCwd);
	await waitFor(() => runCli(["status", gated, "--json"], env, runCwd), result => JSON.parse(result.stdout).state === "running");
	const before = ops({ action: "publication_target", factory_id: gated });
	const wake = freezeNode();
	active.child.kill("SIGINT");
	await waitFor(async () => active.progress(), text => /Cancellation recorded/.test(text));
	active.child.kill("SIGINT");
	const cancelled = await active.done;
	assert.equal(cancelled.status, 7, cancelled.stderr);
	assert.equal(JSON.parse(cancelled.stdout).state, "interrupted");
	assert.deepEqual(ops({ action: "publication_target", factory_id: gated }), before);
	wake();
	await waitFor(async () => ops({ action: "inspect", factory_id: gated }).queue[0]?.disposition, disposition => disposition === "settled");

	const asking = publishAsking(setup);
	const added = await runCli(["add", asking, "--yes"], env, runCwd);
	assert.equal(added.status, 0, added.stderr);
	const needsYou = await runCli([...args(asking), "--json", "--timeout", "30"], env, runCwd);
	assert.equal(needsYou.status, 6, needsYou.stderr);
	const output = JSON.parse(needsYou.stdout);
	assert.equal(output.state, "needs_you");
	assert.equal(output.request_ids.length, 1);
	assert.match(output.next_steps.join("\n"), /pi-factory respond/);
	assert.doesNotMatch(output.next_steps.join("\n"), /hand it the factory|\/factory resume/);
	assert.equal(ops({ action: "inspect", factory_id: asking }).factory.management, "managed");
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

const socketDirectories = (tmpDir: string) => readdirSync(tmpDir).filter(entry => entry.startsWith("pi-run-"));

/** What the terminal does on Ctrl-C: interrupt the foreground process group. */
const pressCtrlC = (run: ReturnType<typeof startCli>) => process.kill(-run.child.pid!, "SIGINT");

test("pi-factory run cancels the run on the first Ctrl-C, waits for it to settle and releases the factory", { timeout: 150_000 }, async t => {
	const { env, stateDir, tmpDir, ops, startGatedRun } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const { published, run } = await startGatedRun();
	t.after(() => { run.child.kill("SIGKILL"); });

	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 5, result.stderr);
	assert.equal(JSON.parse(result.stdout).outcome, "cancelled");
	assert.match(result.stderr, /Press Ctrl-C again/);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold, undefined);
	assert.deepEqual(processesUsing(stateDir), []);
	assert.deepEqual(socketDirectories(tmpDir), []);
});

const privateManagers = (stateDir: string) => processesUsing(stateDir).filter(line => !line.includes("command-runner.ts") && !line.includes("fake-hc-bin"));

test("pi-factory run releases the factory and exits at once on a second Ctrl-C, saying what is still running", { timeout: 180_000 }, async t => {
	const { env, runCwd, stateDir, tmpDir, brief, ops, startGatedRun, freezeNode } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const { published, run } = await startGatedRun(["--reference", "ticket-13"]);
	t.after(() => { run.child.kill("SIGKILL"); });
	const wake = freezeNode();

	pressCtrlC(run);
	await waitFor(async () => run.progress(), stderr => /Cancellation recorded/.test(stderr));
	assert.equal(run.child.exitCode, null, "run must wait for the cancelled run to settle");
	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 7, result.stderr);
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	// With --json an interrupted exit 7 carries its reason, like every other one.
	const left = JSON.parse(result.stdout);
	assert.equal(left.state, "interrupted");
	assert.equal(left.input_id, view.queue[0]!.input_id);
	assert.deepEqual(left.run_ids, [view.attempts[0]!.task_id]);
	assert.match(left.reason, /Still running: run /);
	assert.match(left.next_steps.join("\n"), /--reference ticket-13/);
	assert.ok(result.stderr.includes(`Still running: run ${view.attempts[0]!.task_id} of input ${view.queue[0]!.input_id}`), result.stderr);
	assert.match(result.stderr, /--reference ticket-13/);
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold?.task_id, view.attempts[0]!.task_id);
	assert.deepEqual(privateManagers(stateDir), []);
	assert.deepEqual(socketDirectories(tmpDir), []);

	// The same reference and brief reach the same input, whose run still holds capacity.
	wake();
	const again = await runCli(["run", "demo", "--file", brief, "--reference", "ticket-13", "--json"], env, runCwd);
	assert.equal(again.status, 5, again.stderr);
	assert.equal(JSON.parse(again.stdout).outcome, "cancelled");
	const after = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(after.queue.length, 1);
	assert.equal(after.attempts.length, 1);
	assert.equal(after.factory.management, "unmanaged");
	assert.equal(after.capacity.blocking_hold, undefined);
});

for (const signal of ["SIGTERM", "SIGHUP"] as const) {
	test(`pi-factory run releases the factory and leaves no private manager on ${signal}`, { timeout: 150_000 }, async t => {
		const { env, stateDir, tmpDir, ops, startGatedRun } = setupRun(t);
		if (!await hasPi(t, env)) return;
		const { published, run } = await startGatedRun();
		t.after(() => { run.child.kill("SIGKILL"); });

		// A closed terminal takes the output with it, so nothing run writes on its way out can arrive.
		if (signal === "SIGHUP") { run.child.stdout.destroy(); run.child.stderr.destroy(); }
		process.kill(-run.child.pid!, signal);
		const result = await run.done;

		assert.equal(result.status, 7, result.stderr);
		if (signal === "SIGTERM") assert.match(result.stderr, /Still running: run [\s\S]*It was not cancelled\./);
		const view = ops({ action: "inspect", factory_id: published.factory_id });
		assert.equal(view.factory.management, "unmanaged");
		assert.equal(view.capacity.blocking_hold?.task_id, view.attempts[0]!.task_id);
		assert.deepEqual(privateManagers(stateDir), []);
		assert.deepEqual(socketDirectories(tmpDir), []);
	});
}

test("pi-factory run claims nothing when interrupted before the input is accepted", { timeout: 120_000 }, async t => {
	const { f, env, runCwd, stateDir, tmpDir, brief, publish, ops } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");

	// A private manager that never gets ready keeps `run` before the claim.
	const binDir = join(f.root, "stuck-bin");
	mkdirSync(binDir);
	writeFileSync(join(binDir, "pi"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
	const run = startCli(["run", "demo", "--file", brief], { ...env, PATH: `${binDir}:${env.PATH}` }, runCwd, 60_000, true);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(async () => socketDirectories(tmpDir), directories => directories.length === 1);
	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /nothing was started/);
	assert.equal(ops({ action: "inspect", factory_id: published.factory_id }).factory.management, "unmanaged");
	assert.deepEqual(processesUsing(stateDir), []);
	assert.deepEqual(socketDirectories(tmpDir), []);
});

test("pi-factory run after a hard kill takes the dead manager over only with --takeover, and reaches the same input", { timeout: 180_000 }, async t => {
	const { env, runCwd, stateDir, brief, ops, openGate, startGatedRun } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const { published, run } = await startGatedRun(["--reference", "ticket-13"]);
	const inspect = () => ops({ action: "inspect", factory_id: published.factory_id });
	const input = inspect().queue[0]!.input_id;
	run.child.kill("SIGKILL");
	await run.done;
	await waitFor(async () => privateManagers(stateDir), left => left.length === 0, 20_000);
	const args = ["run", "demo", "--file", brief, "--reference", "ticket-13", "--json"];
	const managerBefore = ops({ action: "publication_target", factory_id: published.factory_id });

	const refused = await runCli(args, env, runCwd);

	assert.equal(refused.status, 1, refused.stderr);
	assert.match(refused.stderr, /process that is gone .*--takeover/);
	assert.deepEqual(ops({ action: "publication_target", factory_id: published.factory_id }), managerBefore);

	const again = startCli([...args, "--takeover"], env, runCwd, 120_000);
	t.after(() => { again.child.kill("SIGKILL"); });
	await waitFor(async () => again.progress(), stderr => /Accepted input/.test(stderr));
	openGate();
	const result = await again.done;

	assert.equal(result.status, 0, result.stderr);
	assert.equal(JSON.parse(result.stdout).input_id, input);
	assert.equal(inspect().queue.length, 1);
	assert.equal(inspect().attempts.length, 1);
	assert.equal(inspect().factory.management, "unmanaged");
	assert.equal(inspect().capacity.blocking_hold, undefined);
});

test("pi-factory run discards on Ctrl-C an input whose launch cannot start", { timeout: 150_000 }, async t => {
	const { env, runCwd, brief, publish, ops, breakLaunches } = setupRun(t);
	if (!await hasPi(t, env)) return;
	const published = publish("demo", "console.log('ok')");
	breakLaunches();
	const run = startCli(["run", "demo", "--file", brief, "--json"], env, runCwd, 120_000, true);
	t.after(() => { run.child.kill("SIGKILL"); });
	await waitFor(async () => run.progress(), stderr => /automatic advance failed/.test(stderr));

	pressCtrlC(run);
	const result = await run.done;

	assert.equal(result.status, 5, result.stderr);
	assert.equal(JSON.parse(result.stdout).outcome, "discarded");
	const view = ops({ action: "inspect", factory_id: published.factory_id });
	assert.equal(view.factory.management, "unmanaged");
	assert.equal(view.capacity.blocking_hold, undefined);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	const what = signal === "SIGINT" ? "a second Ctrl-C" : signal;
	test(`pi-factory run does not wait for an ended run's terminals to close after ${what}`, { timeout: 150_000 }, async t => {
		const { env, stateDir, tmpDir, ops, openGate, startGatedRun, stallHc } = setupRun(t);
		if (!await hasPi(t, env)) return;
		const { published, run } = await startGatedRun();
		t.after(() => { run.child.kill("SIGKILL"); });
		const inspect = () => ops({ action: "inspect", factory_id: published.factory_id });
		const letHcGo = stallHc("kill", "rm");
		openGate();
		await waitFor(async () => inspect().queue[0]!.disposition, disposition => disposition === "settled");

		if (signal === "SIGINT") {
			pressCtrlC(run);
			await waitFor(async () => run.progress(), stderr => /Press Ctrl-C again/.test(stderr));
		}
		const asked = Date.now();
		process.kill(-run.child.pid!, signal);
		const result = await run.done;

		// One stalled `hc` call alone holds the closing passes for 15 s.
		assert.ok(Date.now() - asked < 10_000, `took ${Date.now() - asked} ms\n${result.stderr}`);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(JSON.parse(result.stdout).outcome, "succeeded");
		assert.match(result.stderr, /without waiting for the ended run's terminals to close/);
		assert.doesNotMatch(result.stderr, /Could not release/);
		assert.equal(inspect().factory.management, "unmanaged");
		assert.equal(inspect().capacity.blocking_hold, undefined);
		assert.deepEqual(processesUsing(stateDir).filter(line => /^\d+: pi\b/.test(line)), []);
		assert.deepEqual(socketDirectories(tmpDir), []);
		letHcGo();
	});
}

for (const launch of ["a launch that failed", "a launch still starting"] as const) {
	test(`pi-factory run does not report anything as running when it leaves ${launch}`, { timeout: 150_000 }, async t => {
		const { env, runCwd, brief, publish, ops, breakLaunches, stallHc, restoreHc } = setupRun(t);
		if (!await hasPi(t, env)) return;
		const published = publish("demo", "console.log('ok')");
		const inspect = () => ops({ action: "inspect", factory_id: published.factory_id });
		if (launch === "a launch that failed") breakLaunches();
		else stallHc("run");
		const args = ["run", "demo", "--file", brief, "--reference", "ticket-13", "--json"];
		const run = startCli(args, env, runCwd, 120_000, true);
		t.after(() => { run.child.kill("SIGKILL"); });
		if (launch === "a launch that failed") await waitFor(async () => run.progress(), stderr => /automatic advance failed/.test(stderr));
		else await waitFor(async () => inspect().capacity.blocking_hold?.state, state => state === "reserved");

		process.kill(-run.child.pid!, "SIGTERM");
		const result = await run.done;

		assert.equal(result.status, 7, result.stderr);
		const hold = inspect().capacity.blocking_hold!;
		assert.doesNotMatch(result.stderr, /Still running|keep running|To wait for it again/);
		assert.ok(result.stderr.includes(`The launch of run ${hold.task_id} was not released`), result.stderr);
		assert.match(result.stderr, /capacity stays held/);
		assert.ok(result.stderr.includes(`pi-factory retry ${published.factory_id} ${hold.input_id} ${hold.attempt_id}`), result.stderr);
		const discard = ["discard", published.factory_id, hold.input_id];
		assert.ok(result.stderr.includes(`pi-factory ${discard.join(" ")}`), result.stderr);

		// The advice to discard leads somewhere.
		restoreHc();
		const daemon = startCli(["serve"], env, runCwd, 150_000);
		t.after(async () => { daemon.child.kill("SIGTERM"); await daemon.done; });
		await waitFor(() => runCli(["status"], env, runCwd), status => /Daemon: running/.test(status.stdout));
		assert.equal((await runCli(["add", published.factory_id, "--yes"], env, runCwd)).status, 0);
		await waitFor(async () => inspect().attempts.at(-1)!.state, state => state === "proven_not_released");
		const discarded = await runCli([...discard, "--yes"], env, runCwd);
		assert.equal(discarded.status, 0, discarded.stderr);
		assert.equal(inspect().capacity.blocking_hold, undefined);
	});
}
