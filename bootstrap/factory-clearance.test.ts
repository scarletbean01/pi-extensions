import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority, type ClearanceDecision } from "../factory/operations.ts";
import { createFactoryQueueScheduler } from "../factory/scheduler.ts";
import { supportsDelegateTranscripts } from "./delegate-transcript.ts";
import { buildInputRow } from "./factory-records.ts";
import { BootstrapService, type ExecResult, type GenerateRequest } from "./lifecycle.ts";
import { executionState, stopExecution } from "./node-runner-scope.ts";
import { observeLocalExecution } from "./observation.ts";
import { ownershipPath, ownershipRecord, parseOwnershipRecord } from "./ownership.ts";
import { handoffClaimPath } from "./handoff.ts";
import { prepareDirectLaunch } from "./planning.ts";
import { atomicJson, commandProcessGroupPath, delay, dispositionPath, dispositionRecord, expectationFor, parseCommandProcessGroupRecord, parseDisposition, parseWorkerReady, processAlive, readJson, readyPath, resultPath, type BootstrapManifest } from "./session-store.ts";
import { commandFromConfig, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import { installFakeDelegateHarness } from "./test-support/delegate-adapter.ts";
import { previousCommandExecutionHandle } from "./test-support/previous-command-execution-handle.ts";

async function fixture(t: test.TestContext) {
	const f = serviceFixture(t, ["builder"]);
	const coordinationPath = join(f.root, "coord.sqlite");
	const open = (atLaunchCommit?: (phase: string) => void) => factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath, ...(atLaunchCommit ? { atLaunchCommit } : {}) } as any);
	const factory = open()({ action: "publish", name: "clearance", draft: { topology: "graph", task: "Clearance fixture", project_cwd: f.cwd, agents: [{ node_id: "build", persona: "builder", sub_task: "Fixture only" }] as any }, sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" } });
	const authority = createManagerAuthority({ pi_session_id: "manager", pi_session_file: join(f.root, "manager.jsonl") });
	open()({ action: "resume", factory_id: factory.factory_id, authority });
	open()({ action: "submit", factory_id: factory.factory_id, reference: "first", brief: "Fixture brief", authority });
	const run = await open()({ action: "launch", factory_id: factory.factory_id, authority });
	return { ...f, open, factory, authority, run, dbPath: join(f.root, "factories.sqlite"), coordinationPath };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const inspect = (f: Fixture) => f.open()({ action: "inspect", factory_id: f.factory.factory_id });
const good: ClearanceDecision = { reason: "Operator stopped the host process", evidence: "ps shows no agent process; checkout unlocked", acknowledged_unknown_effects: true };
const clearRequest = (f: Fixture, confirm: (target: any) => Promise<ClearanceDecision | undefined> = async () => good) => ({ action: "clear_hold" as const, factory_id: f.factory.factory_id, input_id: f.run.input_id, attempt_id: f.run.attempt_id, task_id: f.run.task_id, authority: f.authority, confirm });
const clear = (f: Fixture, confirm?: (target: any) => Promise<ClearanceDecision | undefined>) => f.open()(clearRequest(f, confirm));

function startWorker(t: test.TestContext, f: Fixture) {
	const dir = join(f.cwd, ".pi", "agent-sessions", f.run.task_id);
	const file = readdirSync(dir).find(name => name.endsWith(".config.json") && name.includes("build"))!;
	return workerFromConfig(t, join(dir, file), { model: { provider: "test-provider", id: "test-model" } });
}

/** A finished run whose input record was damaged: execution looks settled, but evidence contradicts it, so the hold is uncertain. */
async function uncertainHold(t: test.TestContext) {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	await worker.complete({ status: "failure", summary: "Broke", detail: "no" });
	const db = new DatabaseSync(f.dbPath);
	const row = db.prepare("SELECT * FROM factory_inputs").get() as any;
	const next = buildInputRow({ ...row, disposition: "blocked" });
	db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(next.disposition, next.record_digest, row.input_id);
	db.close();
	return f;
}

test("Factory settles a legacy command handle but refuses clearance for unverifiable local execution", async t => {
	const f = serviceFixture(t, []);
	const open = () => factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath: join(f.root, "coord.sqlite") });
	const { factory_id } = open()({ action: "publish", name: "legacy-command-handle", draft: {
		topology: "graph", task: "Legacy handle settlement", project_cwd: f.cwd,
		agents: [{ node_id: "build", kind: "command", command: process.execPath, args: ["-e", "process.exit(0)"], sub_task: "Fixture only" }],
	}, sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" } });
	const authority = createManagerAuthority({ pi_session_id: "manager", pi_session_file: join(f.root, "manager.jsonl") });
	open()({ action: "resume", factory_id, authority });
	open()({ action: "submit", factory_id, reference: "first", brief: "Fixture brief", authority });
	const run = await open()({ action: "launch", factory_id, authority });
	const { manifest } = f.service.status(run.task_id, f.cwd);
	const entry = manifest.pane_manifest[0];
	const command = commandFromConfig(t, join(manifest.session_dir, `${entry.instance_id}.config.json`));
	await command.start();
	await command.beforeStart();
	const path = commandProcessGroupPath(manifest.session_dir, entry.instance_id);
	const legacy = previousCommandExecutionHandle(run.task_id, entry);
	atomicJson(path, { ...legacy, launch_mode: "headless_process" });
	const attempt = open()({ action: "inspect", factory_id }).attempts[0];
	assert.equal(attempt.settlement?.execution_settlement.state, "unknown");
	assert.equal(attempt.clearance_eligibility?.eligible, false);
	assert.match(attempt.clearance_eligibility!.resume_risk.join(";"), /descendants cannot be verified stopped/);
	const request = { action: "clear_hold" as const, factory_id, input_id: run.input_id, attempt_id: run.attempt_id, task_id: run.task_id, authority, confirm: async () => good };
	await assert.rejects(() => open()(request), /may still resume/);
	const policy = join(manifest.session_dir, "cleanup-policy.json");
	writeFileSync(policy, "{garbage");
	try {
		const unreadable = open()({ action: "inspect", factory_id }).attempts[0];
		assert.equal(unreadable.settlement?.evidence_unreadable, true);
		assert.match(unreadable.clearance_eligibility!.resume_risk.join(";"), /descendants cannot be verified stopped/);
		await assert.rejects(() => open()(request), /may still resume/);
	} finally { rmSync(policy); }
	atomicJson(path, legacy);
	assert.equal((await open()({ action: "settle_run", factory_id, authority })).settled, true);
});

test("inspection names both holds, what is contradictory, and the exact action and consequences", async t => {
	const f = await uncertainHold(t);
	const view = inspect(f);
	assert.equal(view.capacity.factory_slot, "uncertain");
	assert.equal(view.capacity.checkout_slot, "uncertain");
	const eligibility = view.attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, true, eligibility.reason);
	assert.equal(typeof eligibility.holds.factory_held_at, "string");
	assert.equal(typeof eligibility.holds.checkout_held_at, "string");
	assert.match(eligibility.missing_or_contradictory.join(";"), /disposition is "blocked"/);
	assert.match(eligibility.action, /release both/i);
	assert.match(eligibility.consequences, /not resolved/i);
	assert.match(eligibility.consequences, /new submission/i);
	assert.equal(view.attempts[0].clearance, undefined);
});

test("an agent-supplied flag cannot confirm, and the human must give reason, evidence and acknowledgement", async t => {
	const f = await uncertainHold(t);
	await assert.rejects(() => f.open()({ ...clearRequest(f), confirm: undefined, confirmed: true } as any), /direct human confirmation/);
	for (const bad of [{ ...good, reason: " " }, { ...good, evidence: "" }, { ...good, acknowledged_unknown_effects: false }, { reason: "r", evidence: "e" }]) {
		await assert.rejects(() => clear(f, async () => bad as any), /reason, supporting evidence.*acknowledgement/i);
	}
	let shown: any;
	const declined = await clear(f, async target => { shown = target; return undefined; });
	assert.equal(declined.cleared, false);
	assert.equal(shown.task_id, f.run.task_id);
	assert.equal(typeof shown.holds.factory_held_at, "string");
	assert.match(shown.missing_or_contradictory.join(";"), /blocked/);
	assert.equal(inspect(f).capacity.factory_slot, "uncertain", "nothing changed");
});

test("clearance releases both holds, retires the input and keeps every prior record without launching anything", async t => {
	const f = await uncertainHold(t);
	const result = await clear(f);
	assert.equal(result.cleared, true);
	const after = inspect(f);
	assert.equal(after.capacity.factory_slot, "free");
	assert.equal(after.capacity.checkout_slot, "free");
	assert.deepEqual(after.uncertainty, []);
	const attempt = after.attempts[0];
	assert.equal(attempt.state, "cleared");
	assert.equal(attempt.clearance?.reason, good.reason);
	assert.equal(attempt.clearance?.evidence, good.evidence);
	assert.equal(attempt.clearance?.acknowledged_unknown_effects, true);
	assert.equal(attempt.clearance?.prior_input_disposition, "blocked", "the contradictory source record is preserved");
	assert.match(attempt.clearance!.missing_or_contradictory.join(";"), /blocked/);
	assert.equal(attempt.settlement?.outcome, "failed", "the original outcome is not rewritten");
	assert.equal(attempt.settlement?.capacity_release, "released");
	assert.notEqual(attempt.settlement?.execution_settlement.state, "settled", "clearance is shown apart from execution settlement");
	assert.equal(after.queue[0].disposition, "cleared");
	assert.equal(after.attempts.length, 1, "nothing was launched on its behalf");
	assert.equal(after.head_status.blocking_kind, "empty");
	assert.equal(f.service.status(f.run.task_id).manifest.status, "applied", "run evidence is retained");
	assert.equal(attempt.clearance_eligibility, undefined);
	await assert.rejects(() => f.open()({ action: "launch", factory_id: f.factory.factory_id, authority: f.authority }), /No queued input/i);
	assert.equal((await f.open()({ action: "settle_run", factory_id: f.factory.factory_id, authority: f.authority })).settled, false);
	await assert.rejects(() => clear(f), /not the run that holds/);
});

test("intentional repetition needs a new submission; an identical retry returns the cleared receipt", async t => {
	const f = await uncertainHold(t);
	await clear(f);
	const retry = f.open()({ action: "submit", factory_id: f.factory.factory_id, reference: "first", brief: "Fixture brief", authority: f.authority });
	assert.equal(retry.input_id, f.run.input_id);
	assert.equal(retry.disposition, "cleared");
	assert.equal(inspect(f).attempts.length, 1);
	f.open()({ action: "submit", factory_id: f.factory.factory_id, reference: "second", brief: "Fixture brief", authority: f.authority });
	const next = await f.open()({ action: "launch", factory_id: f.factory.factory_id, authority: f.authority });
	assert.notEqual(next.task_id, f.run.task_id);
	assert.notEqual(next.input_id, f.run.input_id);
	const view = inspect(f);
	assert.deepEqual(view.uncertainty, []);
	assert.deepEqual(view.attempts.map(item => item.state).sort(), ["cleared", "released"]);
	assert.equal(view.queue.find(item => item.input_id === f.run.input_id)!.disposition, "cleared");
});

test("automatic scheduling waits on uncertainty and advances to the next input after clearance", async t => {
	const f = await uncertainHold(t);
	const factory_id = f.factory.factory_id;
	const waiting = f.open()({ action: "submit", factory_id, authority: f.authority, reference: "next", brief: "Next brief" });
	const launched: string[] = [];
	const scheduler = createFactoryQueueScheduler({ factory: f.open(), factoryId: factory_id, authority: f.authority, onLaunch: result => { launched.push(result.input_id); } });
	await scheduler.advance();
	assert.equal(inspect(f).capacity.factory_slot, "uncertain");
	assert.deepEqual(launched, []);
	assert.equal((await clear(f)).cleared, true);
	await scheduler.advance();
	assert.deepEqual(launched, [waiting.input_id]);
	assert.equal(inspect(f).queue[0].disposition, "cleared");
});

test("a worker woken on a cleared run is refused", async t => {
	const f = await uncertainHold(t);
	await clear(f);
	const late = startWorker(t, f);
	await late.start();
	assert.ok(late.shutdowns >= 1);
});

test("a live attempt cannot be cleared, confirmation notwithstanding", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	const eligibility = inspect(f).attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, false);
	assert.match(eligibility.reason, /may still resume/);
	let asked = false;
	await assert.rejects(() => clear(f, async () => { asked = true; return good; }), /Clearance refused/);
	assert.equal(asked, false, "a refused target never reaches the human dialog");
	assert.equal(inspect(f).capacity.factory_slot, "held");
	// Cancellation intent alone does not change that.
	await f.open()({ action: "cancel_run", factory_id: f.factory.factory_id, input_id: f.run.input_id, attempt_id: f.run.attempt_id, task_id: f.run.task_id, authority: f.authority, confirm: async () => true });
	await assert.rejects(() => clear(f), /Clearance refused/);
	assert.equal(inspect(f).capacity.checkout_slot, "held");
});

test("a cancelled run whose worker never acknowledged is the uncertain hold an operator may clear", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	await f.open()({ action: "cancel_run", factory_id: f.factory.factory_id, input_id: f.run.input_id, attempt_id: f.run.attempt_id, task_id: f.run.task_id, authority: f.authority, confirm: async () => true });
	worker.vanish();
	const before = inspect(f);
	assert.equal(before.attempts[0].settlement?.cancellation.intent, "requested");
	assert.equal(before.attempts[0].clearance_eligibility?.eligible, true, before.attempts[0].clearance_eligibility?.reason);
	assert.match(before.attention.map(item => item.reason).join(";"), /operator clearance is available/);
	assert.equal((await clear(f)).cleared, true);
	const after = inspect(f);
	assert.equal(after.attempts[0].settlement?.cancellation.intent, "requested", "cancellation intent is kept");
	assert.equal(after.attempts[0].settlement?.execution_settlement.state, "unknown", "execution is not declared settled");
	assert.equal(after.capacity.checkout_slot, "free");
});

test("suspected detached work is not cleared", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	const dir = join(f.cwd, ".pi", "agent-sessions", f.run.task_id);
	const instance = f.service.status(f.run.task_id).agents[0].instance_id;
	writeFileSync(join(dir, `${instance}.detached.json`), JSON.stringify({ task_id: f.run.task_id, reason: "reload", detached_at: new Date().toISOString() }));
	await assert.rejects(() => clear(f), /detached/);
	assert.equal(inspect(f).capacity.factory_slot, "held");
});

test("a consistent, reliably settled run is settled, not cleared", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	await worker.complete({ status: "success", summary: "Done", detail: "ok" });
	await assert.rejects(() => clear(f), /not uncertain, so settle/);
});

test("authority and eligibility are rechecked after the dialog and at commit", async t => {
	const f = await uncertainHold(t);
	await assert.rejects(() => clear(f, async () => { revokeManagerAuthority(f.authority); return good; }), /authority|closed|replaced/i);
	assert.equal(inspect(f).capacity.factory_slot, "uncertain");
	const g = await uncertainHold(t);
	// A hold that changed while the human was deciding is a different target.
	await assert.rejects(() => clear(g, async () => {
		const db = new DatabaseSync(g.dbPath);
		db.prepare("UPDATE factory_holds SET held_at = '2000-01-01T00:00:00.000Z'").run();
		db.close();
		return good;
	}), /corruption|changed|mismatch/i);
	assert.throws(() => inspect(g), /corruption/, "damaged hold evidence fails closed and nothing was cleared");
	const h = await uncertainHold(t);
	const other = createManagerAuthority({ pi_session_id: "other", pi_session_file: join(h.root, "other.jsonl") });
	await assert.rejects(() => h.open()({ ...clearRequest(h), authority: other }), /authority/i);
});

test("a crash before the clearance commit leaves both holds, and a retry clears once", async t => {
	const f = await uncertainHold(t);
	const crashing = f.open(phase => { if (phase === "clear_before_commit") throw new Error("crash"); });
	await assert.rejects(() => crashing(clearRequest(f)), /crash/);
	const held = inspect(f);
	assert.equal(held.capacity.factory_slot, "uncertain");
	assert.equal(held.attempts[0].state, "released");
	assert.equal((await clear(f)).cleared, true);
	assert.equal(inspect(f).capacity.checkout_slot, "free");
});

test("a lost acknowledgement after the clearance commit leaves it cleared, and reopening shows it", async t => {
	const f = await uncertainHold(t);
	const crashing = f.open(phase => { if (phase === "clear_after_commit") throw new Error("lost ack"); });
	await assert.rejects(() => crashing(clearRequest(f)), /lost ack/);
	const view = inspect(f);
	assert.equal(view.capacity.factory_slot, "free");
	assert.equal(view.attempts[0].clearance?.reason, good.reason);
	await assert.rejects(() => clear(f), /not the run that holds/);
});

test("a malformed stored clearance record is reported as damaged, never shown as authoritative", async t => {
	const f = await uncertainHold(t);
	await clear(f);
	const { buildAttemptRow } = await import("./factory-records.ts");
	const db = new DatabaseSync(f.dbPath);
	const row = db.prepare("SELECT * FROM factory_attempts").get() as any;
	const forged = buildAttemptRow({ ...row, error: 'clearance:{"reason":"x"}' });
	db.prepare("UPDATE factory_attempts SET error = ?, record_digest = ? WHERE attempt_id = ?").run(forged.error, forged.record_digest, row.attempt_id);
	db.close();
	const view = inspect(f);
	assert.equal(view.attempts[0].clearance, undefined);
	assert.match(view.uncertainty.join(";"), /no readable clearance record/);
});

test("the /factory clear command needs an interactive UI and exact arguments", async () => {
	const { default: registerBootstrap } = await import("../bootstrap.ts");
	const commands = new Map<string, { handler: Function }>();
	registerBootstrap({ registerTool: () => {}, registerCommand: (name: string, command: any) => commands.set(name, command), on: () => {}, sendMessage: () => {}, exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as any);
	const notes: string[] = [];
	const ctx = { hasUI: false, cwd: process.cwd(), ui: { notify: (message: string) => notes.push(message), confirm: async () => true, input: async () => "x" }, sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } };
	const run = async (args: string) => { notes.length = 0; await commands.get("factory")!.handler(args, ctx); return notes.join("\n"); };
	assert.match(await run("clear"), /Usage: \/factory clear/);
	assert.match(await run("clear factory-x"), /requires an interactive Pi session with a UI/);
});

async function cancelled(t: test.TestContext) {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	await f.open()({ action: "cancel_run", factory_id: f.factory.factory_id, input_id: f.run.input_id, attempt_id: f.run.attempt_id, task_id: f.run.task_id, authority: f.authority, confirm: async () => true });
	return { f, worker };
}

test("after cancellation a closed pane does not make a live worker clearable", async t => {
	const { f } = await cancelled(t);
	const manifest: any = (f.service as any).store.load(f.run.task_id, f.cwd);
	manifest.pane_manifest = manifest.pane_manifest.map((entry: any) => ({ ...entry, status: "closed" }));
	(f.service as any).store.save(manifest);
	const eligibility = inspect(f).attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, false);
	assert.match(eligibility.reason, /live worker process/);
	await assert.rejects(() => clear(f), /Clearance refused/);
});

test("after cancellation an unreadable heartbeat does not make a live worker clearable", async t => {
	const { f } = await cancelled(t);
	const dir = join(f.cwd, ".pi", "agent-sessions", f.run.task_id);
	rmSync(join(dir, `${f.service.status(f.run.task_id).agents[0].instance_id}.progress.json`), { force: true });
	assert.equal(inspect(f).attempts[0].clearance_eligibility?.eligible, false);
	await assert.rejects(() => clear(f), /Clearance refused/);
});

test("a crashed worker with no cancellation is clearable as missing evidence, without cancelling first", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	worker.vanish();
	const eligibility = inspect(f).attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, true, eligibility.reason);
	assert.deepEqual(eligibility.resume_risk, []);
	assert.equal((await clear(f)).cleared, true);
	assert.equal(inspect(f).capacity.checkout_slot, "free");
});

test("an attempt whose release is not durably fenced is refused with the fencing reason", async t => {
	const f = serviceFixture(t, ["builder"]);
	const coordinationPath = join(f.root, "coord.sqlite");
	const crashing = factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath, atLaunchCommit: (phase: string) => { if (phase === "release_before_commit") throw new Error("crash"); } } as any);
	const factory = crashing({ action: "publish", name: "unfenced", draft: { topology: "graph", task: "x", project_cwd: f.cwd, agents: [{ node_id: "build", persona: "builder", sub_task: "x" }] as any }, sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" } });
	const authority = createManagerAuthority({ pi_session_id: "manager", pi_session_file: join(f.root, "manager.jsonl") });
	crashing({ action: "resume", factory_id: factory.factory_id, authority });
	crashing({ action: "submit", factory_id: factory.factory_id, reference: "first", brief: "b", authority });
	await assert.rejects(() => crashing({ action: "launch", factory_id: factory.factory_id, authority }), /crash/);
	const view = crashing({ action: "inspect", factory_id: factory.factory_id });
	const attempt = view.attempts.find(item => !item.historical)!;
	assert.equal(attempt.release_authorized, false);
	assert.equal(attempt.clearance_eligibility?.eligible, false);
	await assert.rejects(() => crashing({ action: "clear_hold", factory_id: factory.factory_id, input_id: attempt.input_id, attempt_id: attempt.attempt_id, task_id: attempt.task_id, authority, confirm: async () => good }), /not durably fenced/);
});

test("clearance keeps the contradictory source rows inside its record", async t => {
	const f = await uncertainHold(t);
	await clear(f);
	const record = inspect(f).attempts[0].clearance!;
	assert.equal(record.source_records.input.disposition, "blocked");
	assert.equal(record.source_records.input.reference, "first");
	assert.equal(record.source_records.managed_run?.task_id, f.run.task_id);
	assert.equal(record.source_records.factory_hold.attempt_id, f.run.attempt_id);
	assert.equal(record.source_records.checkout_hold.attempt_id, f.run.attempt_id);
});

test("a run that becomes reliably settled while the human decides is settled, not cleared", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	worker.vanish();
	await assert.rejects(() => clear(f, async () => {
		// Consistent evidence arrives during the dialog: the worker's own result.
		const late = startWorker(t, f);
		await late.start();
		await late.beforeStart();
		await late.complete({ status: "success", summary: "Done", detail: "ok" });
		return good;
	}), /Clearance refused|changed|settle/);
	assert.equal(inspect(f).attempts[0].state, "released");
});

test("a node whose liveness cannot be determined is listed for the human to verify, not treated as resume risk", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	const dir = join(f.cwd, ".pi", "agent-sessions", f.run.task_id);
	const instance = f.service.status(f.run.task_id).agents[0].instance_id;
	rmSync(join(dir, `${instance}.ready.json`), { force: true });
	rmSync(join(dir, `${instance}.progress.json`), { force: true });
	const eligibility = inspect(f).attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, true, eligibility.reason);
	assert.deepEqual(eligibility.resume_risk, []);
	assert.match(eligibility.missing_or_contradictory.join(";"), /liveness cannot be determined/);
	assert.match(eligibility.consequences, /VERIFY FIRST/);
	let shown: any;
	assert.equal((await clear(f, async target => { shown = target; return good; })).cleared, true);
	assert.match(shown.missing_or_contradictory.join(";"), /verify that its process is not running/);
});

test("a run whose session folder was deleted is clearable: evidence already unreadable at the dialog is accepted", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	worker.vanish();
	renameSync(join(f.cwd, ".pi", "agent-sessions", f.run.task_id), join(f.cwd, ".pi", "agent-sessions", `${f.run.task_id}.gone`));
	const eligibility = inspect(f).attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, true, eligibility.reason);
	const result = await clear(f);
	assert.equal(result.cleared, true);
	assert.match(result.clearance!.missing_or_contradictory.join(";"), /unreadable|no longer present|missing/i);
	assert.equal(inspect(f).capacity.checkout_slot, "free");
});

test("a corrupt cleanup policy does not hide a live worker: the hold is refused", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	writeFileSync(join(f.cwd, ".pi", "agent-sessions", f.run.task_id, "cleanup-policy.json"), "{garbage");
	const eligibility = inspect(f).attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, false);
	assert.match(eligibility.resume_risk.join(";"), /live worker process/);
	await assert.rejects(() => clear(f), /may still resume/);
	assert.equal(inspect(f).capacity.checkout_slot, "uncertain");
});

test("a corrupt cleanup policy with an exited worker is clearable, with unreadable evidence accepted", async t => {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	worker.vanish();
	writeFileSync(join(f.cwd, ".pi", "agent-sessions", f.run.task_id, "cleanup-policy.json"), "{garbage");
	const eligibility = inspect(f).attempts[0].clearance_eligibility!;
	assert.equal(eligibility.eligible, true, eligibility.reason);
	assert.equal((await clear(f)).cleared, true);
});

test("clearing closes the attempt's open direction requests", async t => {
	const choices = [{ choice_id: "proceed", label: "P" }, { choice_id: "stop", label: "S" }];
	const f = serviceFixture(t, ["builder"]);
	const coordinationPath = join(f.root, "coord.sqlite");
	const open = () => factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath } as any);
	const factory = open()({ action: "publish", name: "asks", draft: { topology: "graph", task: "x", project_cwd: f.cwd, agents: [{ node_id: "build", persona: "builder", sub_task: "x", intervention: { choices } }] as any }, sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" } });
	const authority = createManagerAuthority({ pi_session_id: "manager", pi_session_file: join(f.root, "manager.jsonl") });
	open()({ action: "resume", factory_id: factory.factory_id, authority });
	open()({ action: "submit", factory_id: factory.factory_id, reference: "first", brief: "b", authority });
	const run = await open()({ action: "launch", factory_id: factory.factory_id, authority });
	const dir = join(f.cwd, ".pi", "agent-sessions", run.task_id);
	const worker = workerFromConfig(t, join(dir, readdirSync(dir).find(n => n.endsWith(".config.json") && n.includes("build"))!), { model: { provider: "test-provider", id: "test-model" } });
	await worker.start();
	await worker.beforeStart();
	const ac = new AbortController();
	const asked = worker.requestDirection({ question: "Which?", reason: "r", evidence: ["a"], choices: ["proceed", "stop"], recommendation: { choice_id: "proceed", rationale: "x" } } as any, ac.signal).catch(() => undefined);
	let pending: any;
	for (let i = 0; i < 100 && !pending; i++) { pending = (open()({ action: "requests", factory_id: factory.factory_id } as any) as any[]).find(r => r.state === "pending"); await new Promise(r => setTimeout(r, 20)); }
	assert.ok(pending, "a request is pending");
	worker.vanish();
	ac.abort();
	await asked;
	const cleared = await open()({ action: "clear_hold", factory_id: factory.factory_id, input_id: run.input_id, attempt_id: run.attempt_id, task_id: run.task_id, authority, confirm: async () => good } as any);
	assert.equal(cleared.cleared, true);
	assert.deepEqual((open()({ action: "requests", factory_id: factory.factory_id } as any) as any[]).map(r => r.state), ["closed"]);
	assert.throws(() => open()({ action: "respond_request", factory_id: factory.factory_id, request_id: pending.request_id, response: { kind: "choice", choice_id: "proceed" }, authority } as any));
});

/** Operations whose settlement observation is scripted per call: inspection before and after the dialog, then the in-transaction call. */
async function scripted(t: test.TestContext, third: (real: any) => any) {
	const f = await fixture(t);
	const worker = startWorker(t, f);
	await worker.start();
	await worker.beforeStart();
	worker.vanish();
	let calls = 0;
	const service: any = Object.create(f.service);
	service.settlementObservations = (taskId: string, cwd?: string) => {
		calls++;
		const real = (f.service as any).settlementObservations(taskId, cwd);
		return calls >= 3 ? third(real) : real;
	};
	const ops = factoryOperations(f.dbPath, service, { coordinationPath: f.coordinationPath } as any);
	return { f, ops, calls: () => calls };
}

test("the commit transaction recomputes eligibility: a run reliably settled at commit is settled, not cleared", async t => {
	const { f, ops, calls } = await scripted(t, real => ({ ...real, execution_settlement: { state: "settled", reason: "settled at commit" }, resume_risk: [] }));
	await assert.rejects(() => ops(clearRequest(f)), /settle the run instead/);
	assert.ok(calls() >= 3, "the in-transaction observation was the one that refused");
	assert.equal(inspect(f).attempts[0].state, "released");
});

test("the commit transaction fails closed when the run cannot be observed", async t => {
	const { f, ops } = await scripted(t, () => { throw new Error("evidence vanished"); });
	await assert.rejects(() => ops(clearRequest(f)), /could not be observed at commit/);
	assert.equal(inspect(f).attempts[0].state, "released");
});

test("the commit transaction refuses work that appears to resume at commit", async t => {
	const { f, ops } = await scripted(t, real => ({ ...real, resume_risk: ["build is live again"] }));
	await assert.rejects(() => ops(clearRequest(f)), /may still resume/);
});

function delegateTest(name: string, run: (t: test.TestContext) => void | Promise<void>): void {
	test(name, { skip: !supportsDelegateTranscripts() && "stub delegate requires /proc/self/fd" }, run);
}

async function waitForCondition(predicate: () => boolean, description: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate() && Date.now() < deadline) await delay(20);
	assert.ok(predicate(), description);
}

async function delegateFactoryFixture(
	t: test.TestContext,
	agents: GenerateRequest["agents"],
	buildScript: (sessionDir: string) => Record<string, unknown>,
	requestOverrides: Partial<GenerateRequest> = {},
) {
	const root = mkdtempSync(join(tmpdir(), "factory-delegate-clearance-"));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const stateDir = join(root, "state");
	const observationDir = join(root, "checkout-observation");
	const comsDir = join(root, "coms");
	const extensionDir = resolve(import.meta.dirname, "..");
	for (const dir of [cwd, home, bin, stateDir, observationDir, comsDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	installFakeDelegateHarness(cwd);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PATH: `${cwd}:${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
		HERDR_ENV: "1",
		HERDR_PANE_ID: "caller",
		PI_COMS_DIR: comsDir,
		PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR: observationDir,
	};
	const exec = async (_command: string, args: string[]): Promise<ExecResult> => {
		const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify({ result: value }), stderr: "" });
		if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
		if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
		if (args[0] === "tab" && args[1] === "list") return ok({ tabs: [] });
		if (args[0] === "pane" && args[1] === "list") return ok({ panes: [] });
		if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs: [], panes: [] });
		throw new Error(`Unexpected herdr command: ${args.join(" ")}`);
	};
	const service = new BootstrapService({ exec, extensionDir, stateDir, home, env, pollMs: 5 });
	t.after(async () => {
		try {
			for (const manifest of service.store.list(10)) {
				if (existsSync(manifest.session_dir)) {
					for (const file of readdirSync(manifest.session_dir)) {
						if (!file.endsWith(".pgid.json")) continue;
						const key = file.slice(0, -".pgid.json".length);
						const entry = manifest.pane_manifest.find(item => key === item.instance_id || key.startsWith(`${item.instance_id}.`));
						if (!entry) continue;
						const expected = key === entry.instance_id
							? expectationFor(manifest, entry)
							: { ...expectationFor(manifest, entry), attempt_id: key };
						let handle: ReturnType<typeof parseCommandProcessGroupRecord> | undefined;
						try {
							handle = parseCommandProcessGroupRecord(readJson(join(manifest.session_dir, file)), expected);
						} catch { continue; }
						const stopped = await stopExecution(handle, 0);
						assert.equal(stopped, true, `failed to stop delegate execution handle ${file}`);
						assert.equal(executionState(handle), "empty", `delegate execution handle ${file} still live after teardown`);
					}
				}
				for (const entry of manifest.pane_manifest) {
					const rPath = readyPath(manifest.session_dir, entry.instance_id);
					if (!existsSync(rPath)) continue;
					try {
						const ready = parseWorkerReady(readJson(rPath));
						if (processAlive(ready)) {
							try { process.kill(ready.pid, "SIGKILL"); } catch { /* exited */ }
							const deadline = Date.now() + 2000;
							while (processAlive(ready) && Date.now() < deadline) await delay(10);
						}
					} catch { /* best effort teardown */ }
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const delegateRequest: GenerateRequest = {
		topology: "graph",
		project_cwd: cwd,
		task: "Delegate factory clearance fixture",
		ready_timeout_ms: 5000,
		...requestOverrides,
		agents,
	};
	const wrappedService = Object.create(service) as BootstrapService;
	wrappedService.prepareFromDefinition = () => prepareDirectLaunch(
		{ env, home, execPath: process.execPath, extensionDir, store: service.store, checkHostAvailable: () => {}, assertNotFactoryRequestId: () => {} },
		delegateRequest,
	).prepared;
	wrappedService.launchFromDefinition = options => service.launchFromDefinition.call(wrappedService, {
		...options,
		reserveAttempt: (workspaceId, candidateTaskId) => {
			const reserved = options.reserveAttempt(workspaceId, candidateTaskId);
			atomicJson(join(cwd, "script.json"), buildScript(join(cwd, ".pi", "agent-sessions", reserved.task_id)));
			return reserved;
		},
	});
	const coordinationPath = join(root, "coord.sqlite");
	const open = () => factoryOperations(join(root, "factories.sqlite"), wrappedService, { coordinationPath });
	const factory = open()({
		action: "publish",
		name: "delegate-clearance",
		draft: {
			topology: "graph",
			task: "Delegate factory clearance fixture",
			project_cwd: cwd,
			agents: [{ node_id: "placeholder", kind: "command", command: process.execPath, args: ["-e", "process.exit(0)"], sub_task: "Fixture only" }],
		},
		sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" },
	});
	const authority = createManagerAuthority({ pi_session_id: "manager", pi_session_file: join(root, "manager.jsonl") });
	open()({ action: "resume", factory_id: factory.factory_id, authority });
	open()({ action: "submit", factory_id: factory.factory_id, reference: "first", brief: "Delegate fixture brief", authority });
	const run = await open()({ action: "launch", factory_id: factory.factory_id, authority });
	const manifest = service.store.load(run.task_id, cwd);
	const sessionDir = manifest.session_dir;
	return { root, cwd, service, open, factory, authority, run, manifest, sessionDir };
}

delegateTest("pre-spawn needs_attention delegate with no handle clears cleanly once its runner exits", async t => {
	const f = await delegateFactoryFixture(
		t,
		[
			{ kind: "delegate", node_id: "producer", sub_task: "hang", delegate: { harness: "claude", inactivity_s: 30 } },
			{ kind: "delegate", node_id: "consumer", sub_task: "wait", depends_on: ["producer"], dependency_wait_timeout_ms: 250, delegate: { harness: "claude" } },
		],
		sessionDir => ({ sessionDir, hang: true, lines: [JSON.stringify({ type: "result", subtype: "success", summary: "done" })], exitCode: 0 }),
	);
	const [producer, consumer] = f.manifest.pane_manifest;
	const consumerDisp = dispositionPath(f.sessionDir, consumer.instance_id);
	await waitForCondition(() => existsSync(consumerDisp), "consumer did not time out with disposition");
	assert.equal(parseDisposition(readJson(consumerDisp), expectationFor(f.manifest, consumer)).state, "needs_attention");
	const consumerReady = parseWorkerReady(readJson(readyPath(f.sessionDir, consumer.instance_id)));
	await waitForCondition(() => !processAlive(consumerReady), "consumer runner did not exit after timeout");
	assert.equal(existsSync(commandProcessGroupPath(f.sessionDir, consumer.instance_id)), false);

	// While producer is still running, consumer itself must not be reported as local execution risk.
	const mid = f.open()({ action: "inspect", factory_id: f.factory.factory_id }).attempts[0];
	assert.equal(mid.clearance_eligibility?.resume_risk.some(item => item.includes(consumer.instance_id) || item.includes("consumer local execution")), false);

	await f.open()({
		action: "cancel_run",
		factory_id: f.factory.factory_id,
		input_id: f.run.input_id,
		attempt_id: f.run.attempt_id,
		task_id: f.run.task_id,
		authority: f.authority,
		confirm: async () => true,
	});
	const producerReady = parseWorkerReady(readJson(readyPath(f.sessionDir, producer.instance_id)));
	await waitForCondition(() => existsSync(dispositionPath(f.sessionDir, producer.instance_id)) && !processAlive(producerReady), "producer did not finish cancelling");

	const attempt = f.open()({ action: "inspect", factory_id: f.factory.factory_id }).attempts[0];
	assert.equal(attempt.settlement?.execution_settlement.state, "unknown");
	assert.deepEqual(attempt.settlement?.resume_risk, []);
	assert.equal(attempt.clearance_eligibility?.eligible, true, attempt.clearance_eligibility?.reason);
	assert.equal((await f.open()({ action: "settle_run", factory_id: f.factory.factory_id, authority: f.authority })).settled, false);
	const cleared = await f.open()({
		action: "clear_hold",
		factory_id: f.factory.factory_id,
		input_id: f.run.input_id,
		attempt_id: f.run.attempt_id,
		task_id: f.run.task_id,
		authority: f.authority,
		confirm: async () => good,
	});
	assert.equal(cleared.cleared, true);
	const after = f.open()({ action: "inspect", factory_id: f.factory.factory_id });
	assert.equal(after.capacity.factory_slot, "free");
	assert.equal(after.capacity.checkout_slot, "free");
});

delegateTest("crash-before-spawn delegate followed by cancellation clears cleanly once runner exit is verified", async t => {
	const f = await delegateFactoryFixture(
		t,
		[
			{ kind: "delegate", node_id: "producer", sub_task: "hang", delegate: { harness: "claude", inactivity_s: 30 } },
			{ kind: "delegate", node_id: "consumer", sub_task: "wait", depends_on: ["producer"], delegate: { harness: "claude" } },
		],
		sessionDir => ({ sessionDir, hang: true, lines: [JSON.stringify({ type: "result", subtype: "success", summary: "done" })], exitCode: 0 }),
	);
	const [producer, consumer] = f.manifest.pane_manifest;
	await waitForCondition(() => existsSync(readyPath(f.sessionDir, consumer.instance_id)) && existsSync(commandProcessGroupPath(f.sessionDir, producer.instance_id)), "runners did not reach ready state");
	const consumerReady = parseWorkerReady(readJson(readyPath(f.sessionDir, consumer.instance_id)));
	assert.equal(existsSync(commandProcessGroupPath(f.sessionDir, consumer.instance_id)), false);
	process.kill(consumerReady.pid, "SIGKILL");
	await waitForCondition(() => !processAlive(consumerReady), "crashed consumer runner did not exit");

	await f.open()({
		action: "cancel_run",
		factory_id: f.factory.factory_id,
		input_id: f.run.input_id,
		attempt_id: f.run.attempt_id,
		task_id: f.run.task_id,
		authority: f.authority,
		confirm: async () => true,
	});
	const producerReady = parseWorkerReady(readJson(readyPath(f.sessionDir, producer.instance_id)));
	await waitForCondition(() => existsSync(dispositionPath(f.sessionDir, producer.instance_id)) && !processAlive(producerReady), "producer did not finish cancelling");
	assert.equal(existsSync(dispositionPath(f.sessionDir, consumer.instance_id)), false);
	assert.equal(existsSync(commandProcessGroupPath(f.sessionDir, consumer.instance_id)), false);

	const attempt = f.open()({ action: "inspect", factory_id: f.factory.factory_id }).attempts[0];
	assert.equal(attempt.settlement?.execution_settlement.state, "unknown");
	assert.deepEqual(attempt.settlement?.resume_risk, []);
	assert.equal(attempt.clearance_eligibility?.eligible, true, attempt.clearance_eligibility?.reason);
	assert.equal((await f.open()({ action: "settle_run", factory_id: f.factory.factory_id, authority: f.authority })).settled, false);
	const cleared = await f.open()({
		action: "clear_hold",
		factory_id: f.factory.factory_id,
		input_id: f.run.input_id,
		attempt_id: f.run.attempt_id,
		task_id: f.run.task_id,
		authority: f.authority,
		confirm: async () => good,
	});
	assert.equal(cleared.cleared, true);
	assert.equal(f.open()({ action: "inspect", factory_id: f.factory.factory_id }).capacity.checkout_slot, "free");
});

delegateTest("live delegate with no handle stays unknown risk, while failed dependency yielding blocked settles", async t => {
	const live = await delegateFactoryFixture(
		t,
		[
			{ kind: "delegate", node_id: "producer", sub_task: "hang", delegate: { harness: "claude", inactivity_s: 30 } },
			{ kind: "delegate", node_id: "consumer", sub_task: "wait", depends_on: ["producer"], delegate: { harness: "claude" } },
		],
		sessionDir => ({ sessionDir, hang: true, lines: [JSON.stringify({ type: "result", subtype: "success", summary: "done" })], exitCode: 0 }),
	);
	const [liveProducer, liveConsumer] = live.manifest.pane_manifest;
	await waitForCondition(() => existsSync(readyPath(live.sessionDir, liveConsumer.instance_id)) && existsSync(commandProcessGroupPath(live.sessionDir, liveProducer.instance_id)), "live fixture did not start");
	assert.equal(existsSync(commandProcessGroupPath(live.sessionDir, liveConsumer.instance_id)), false);
	const liveAttempt = live.open()({ action: "inspect", factory_id: live.factory.factory_id }).attempts[0];
	assert.equal(liveAttempt.settlement?.execution_settlement.state, "unknown");
	assert.equal(liveAttempt.clearance_eligibility?.eligible, false);
	assert.match(liveAttempt.clearance_eligibility!.resume_risk.join(";"), new RegExp(`${liveConsumer.instance_id} local execution descendants cannot be verified stopped`));
	await assert.rejects(() => live.open()({
		action: "clear_hold",
		factory_id: live.factory.factory_id,
		input_id: live.run.input_id,
		attempt_id: live.run.attempt_id,
		task_id: live.run.task_id,
		authority: live.authority,
		confirm: async () => good,
	}), /may still resume/);

	// Missing readiness (unknown runner liveness) with no handle also stays fail-closed.
	const consumerReadyPath = readyPath(live.sessionDir, liveConsumer.instance_id);
	const consumerReady = parseWorkerReady(readJson(consumerReadyPath));
	process.kill(consumerReady.pid, "SIGKILL");
	await waitForCondition(() => !processAlive(consumerReady), "consumer did not exit");
	rmSync(consumerReadyPath);
	const unknownAttempt = live.open()({ action: "inspect", factory_id: live.factory.factory_id }).attempts[0];
	assert.match(unknownAttempt.clearance_eligibility!.resume_risk.join(";"), new RegExp(`${liveConsumer.instance_id} local execution descendants cannot be verified stopped`));

	const blocked = await delegateFactoryFixture(
		t,
		[
			{ kind: "delegate", node_id: "producer", sub_task: "fail", delegate: { harness: "claude" } },
			{ kind: "delegate", node_id: "consumer", sub_task: "blocked", depends_on: ["producer"], delegate: { harness: "claude" } },
		],
		sessionDir => ({ sessionDir, lines: [], exitCode: 0 }),
	);
	const [prod, cons] = blocked.manifest.pane_manifest;
	await waitForCondition(
		() => existsSync(resultPath(blocked.sessionDir, prod.instance_id)) && existsSync(dispositionPath(blocked.sessionDir, cons.instance_id)),
		"blocked dependency run did not finish",
	);
	const prodReady = parseWorkerReady(readJson(readyPath(blocked.sessionDir, prod.instance_id)));
	const consReady = parseWorkerReady(readJson(readyPath(blocked.sessionDir, cons.instance_id)));
	await waitForCondition(() => !processAlive(prodReady) && !processAlive(consReady), "runners did not exit");
	assert.equal(parseDisposition(readJson(dispositionPath(blocked.sessionDir, cons.instance_id)), expectationFor(blocked.manifest, cons)).state, "blocked");
	assert.equal(existsSync(commandProcessGroupPath(blocked.sessionDir, cons.instance_id)), false);
	const blockedAttempt = blocked.open()({ action: "inspect", factory_id: blocked.factory.factory_id }).attempts[0];
	assert.equal(blockedAttempt.settlement?.execution_settlement.state, "settled", blockedAttempt.settlement?.execution_settlement.reason);
	assert.deepEqual(blockedAttempt.settlement?.resume_risk, []);
	assert.equal((await blocked.open()({ action: "settle_run", factory_id: blocked.factory.factory_id, authority: blocked.authority })).settled, true);
});

delegateTest("unreadable status allows delegate clearance when handles are verified empty, while failing closed on corrupt/unverifiable handles or removed session dir", async t => {
	const f = await delegateFactoryFixture(
		t,
		[{ kind: "delegate", node_id: "external", sub_task: "run", delegate: { harness: "claude" } }],
		sessionDir => ({ sessionDir, lines: [JSON.stringify({ type: "result", subtype: "success", summary: "ok" })], exitCode: 0 }),
	);
	const entry = f.manifest.pane_manifest[0];
	await waitForCondition(() => existsSync(resultPath(f.sessionDir, entry.instance_id)), "delegate result missing");
	const ready = parseWorkerReady(readJson(readyPath(f.sessionDir, entry.instance_id)));
	await waitForCondition(() => !processAlive(ready), "delegate runner did not exit");
	const pgPath = commandProcessGroupPath(f.sessionDir, entry.instance_id);
	const handle = parseCommandProcessGroupRecord(readJson(pgPath), expectationFor(f.manifest, entry));
	assert.equal(executionState(handle), "empty");

	const policy = join(f.sessionDir, "cleanup-policy.json");
	const clearReq = {
		action: "clear_hold" as const,
		factory_id: f.factory.factory_id,
		input_id: f.run.input_id,
		attempt_id: f.run.attempt_id,
		task_id: f.run.task_id,
		authority: f.authority,
		confirm: async () => good,
	};
	writeFileSync(policy, "{garbage");
	try {
		// Unverifiable handle under unreadable status stays fail-closed.
		atomicJson(pgPath, { ...handle, scope: undefined, descendant_marker: undefined });
		const unverifiable = f.open()({ action: "inspect", factory_id: f.factory.factory_id }).attempts[0];
		assert.equal(unverifiable.settlement?.evidence_unreadable, true);
		assert.equal(unverifiable.clearance_eligibility?.eligible, false);
		assert.match(unverifiable.clearance_eligibility!.resume_risk.join(";"), /descendants cannot be verified stopped/);
		await assert.rejects(() => f.open()(clearReq), /may still resume/);

		// Malformed handle under unreadable status stays fail-closed.
		writeFileSync(pgPath, "{malformed");
		const malformed = f.open()({ action: "inspect", factory_id: f.factory.factory_id }).attempts[0];
		assert.equal(malformed.clearance_eligibility?.eligible, false);
		assert.match(malformed.clearance_eligibility!.resume_risk.join(";"), /descendants cannot be verified stopped/);
		await assert.rejects(() => f.open()(clearReq), /may still resume/);

		// Restoring the verified-empty handle makes the unreadable-status hold clearable.
		atomicJson(pgPath, handle);
		const verifiedEmpty = f.open()({ action: "inspect", factory_id: f.factory.factory_id }).attempts[0];
		assert.equal(verifiedEmpty.settlement?.evidence_unreadable, true);
		assert.deepEqual(verifiedEmpty.clearance_eligibility?.resume_risk, []);
		assert.equal(verifiedEmpty.clearance_eligibility?.eligible, true, verifiedEmpty.clearance_eligibility?.reason);

		// Removed session directory for a delegate run stays non-clearable.
		const movedDir = `${f.sessionDir}.gone`;
		renameSync(f.sessionDir, movedDir);
		try {
			const missingDir = f.open()({ action: "inspect", factory_id: f.factory.factory_id }).attempts[0];
			assert.equal(missingDir.clearance_eligibility?.eligible, false);
			assert.match(missingDir.clearance_eligibility!.resume_risk.join(";"), /descendants cannot be verified stopped/);
			await assert.rejects(() => f.open()(clearReq), /may still resume/);
		} finally {
			renameSync(movedDir, f.sessionDir);
		}

		assert.equal((await f.open()(clearReq)).cleared, true);
		assert.equal(f.open()({ action: "inspect", factory_id: f.factory.factory_id }).capacity.checkout_slot, "free");
	} finally {
		if (existsSync(policy)) rmSync(policy);
	}
});

test("observeLocalExecution re-checks delegate handle absence before returning empty (N1)", t => {
	const root = mkdtempSync(join(tmpdir(), "dw10-n1-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });
	const entry = {
		kind: "delegate" as const,
		node_id: "external",
		persona_name: "delegate",
		instance_id: "external-1",
		attempt_id: "external-1",
		status: "released" as const,
		tab_id: "",
		pane_id: "",
		sub_task: "run",
	};
	const manifest = {
		task_id: "task-dw10-n1",
		token: "token-dw10-n1",
		session_dir: sessionDir,
		project_cwd: root,
		status: "applied",
		phase: "released",
		pane_manifest: [entry],
	} as unknown as BootstrapManifest;
	// Record a valid terminal disposition with no initial .pgid.json handle.
	atomicJson(
		dispositionPath(sessionDir, entry.instance_id),
		dispositionRecord(
			{ task_id: manifest.task_id, node_id: entry.node_id, persona_name: entry.persona_name, attempt_id: entry.attempt_id, instance_id: entry.instance_id },
			"cancelled",
			"cancelled before spawn",
			[],
			new Date().toISOString(),
		),
	);

	// Baseline: no handle exists before or after outcome read.
	assert.deepEqual(observeLocalExecution(manifest), [{ label: entry.instance_id, state: "empty" }]);

	// Simulated race: a handle file appears between the initial directory listing and the re-check.
	let createdHandle = "";
	const afterFileRace = observeLocalExecution(manifest, undefined, {
		onBeforeEmptyRecheck: handlePath => {
			createdHandle = handlePath;
			writeFileSync(handlePath, "{}");
		},
	});
	assert.equal(createdHandle, commandProcessGroupPath(sessionDir, entry.instance_id));
	assert.deepEqual(afterFileRace, [{ label: entry.instance_id, state: "unknown" }]);
	rmSync(createdHandle);

	// Simulated symlink race: a symlink appears at the handle path before the re-check.
	const target = join(root, "target.json");
	writeFileSync(target, "{}");
	const afterSymlinkRace = observeLocalExecution(manifest, undefined, {
		onBeforeEmptyRecheck: handlePath => {
			symlinkSync(target, handlePath);
		},
	});
	assert.deepEqual(afterSymlinkRace, [{ label: entry.instance_id, state: "unknown" }]);
});

test("unstarted dependent needs_attention releases ownership on timeout and allows clearance even when stale admitted ownership exists", async t => {
	// Part A: worker.ts releases eagerly admitted ownership when an unstarted dependent times out to needs_attention.
	{
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
		const f = serviceFixture(t, ["reviewer", "merger"]);
		const open = () => factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath: join(f.root, "coord.sqlite") });
		const factory = open()({
			action: "publish",
			name: "unstarted-timeout-release",
			draft: {
				topology: "graph",
				task: "Timeout releases ownership",
				project_cwd: f.cwd,
				agents: [
					{ node_id: "review", persona: "reviewer", sub_task: "Review" },
					{ node_id: "merge", persona: "merger", depends_on: ["review"], write_paths: ["src/**"], sub_task: "Merge" },
				] as any,
			},
			sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" },
		});
		const authority = createManagerAuthority({ pi_session_id: "manager", pi_session_file: join(f.root, "manager.jsonl") });
		open()({ action: "resume", factory_id: factory.factory_id, authority });
		open()({ action: "submit", factory_id: factory.factory_id, reference: "first", brief: "Brief", authority });
		const run = await open()({ action: "launch", factory_id: factory.factory_id, authority });
		const dir = join(f.cwd, ".pi", "agent-sessions", run.task_id);
		const mergeCfg = readdirSync(dir).find(name => name.endsWith(".config.json") && name.includes("merge"))!;
		const mergeWorker = workerFromConfig(t, join(dir, mergeCfg), { model: { provider: "test-provider", id: "test-model" } });
		await mergeWorker.start();
		const mergeEntry = f.service.status(run.task_id, f.cwd).manifest.pane_manifest.find(e => e.node_id === "merge")!;
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(dir, mergeEntry.instance_id)), {
			run_id: run.task_id,
			node_id: mergeEntry.node_id,
			persona_name: mergeEntry.persona_name,
			attempt_id: mergeEntry.attempt_id,
			instance_id: mergeEntry.instance_id,
		}).state, "admitted");
		t.mock.timers.tick(305_000);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(dir, mergeEntry.instance_id)), {
			run_id: run.task_id,
			node_id: mergeEntry.node_id,
			persona_name: mergeEntry.persona_name,
			attempt_id: mergeEntry.attempt_id,
			instance_id: mergeEntry.instance_id,
		}).state, "released");
	}

	// Part B: already-wedged run on disk (exited unstarted dependent with needs_attention + admitted ownership) is clearable;
	// a dependent that DID accept a handoff claim stays refused.
	{
		const f = serviceFixture(t, ["reviewer", "merger"]);
		const open = () => factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath: join(f.root, "coord.sqlite") });
		const factory = open()({
			action: "publish",
			name: "wedged-unstarted-clear",
			draft: {
				topology: "graph",
				task: "Wedged unstarted clear",
				project_cwd: f.cwd,
				agents: [
					{ node_id: "review", persona: "reviewer", sub_task: "Review" },
					{ node_id: "merge", persona: "merger", depends_on: ["review"], write_paths: ["src/**"], sub_task: "Merge" },
				] as any,
			},
			sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" },
		});
		const authority = createManagerAuthority({ pi_session_id: "manager", pi_session_file: join(f.root, "manager.jsonl") });
		open()({ action: "resume", factory_id: factory.factory_id, authority });
		open()({ action: "submit", factory_id: factory.factory_id, reference: "first", brief: "Brief", authority });
		const run = await open()({ action: "launch", factory_id: factory.factory_id, authority });
		const dir = join(f.cwd, ".pi", "agent-sessions", run.task_id);
		const manifest = f.service.status(run.task_id, f.cwd).manifest;
		const reviewEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const mergeEntry = manifest.pane_manifest.find(e => e.node_id === "merge")!;
		const reviewWorker = workerFromConfig(t, join(dir, `${reviewEntry.instance_id}.config.json`), { model: { provider: "test-provider", id: "test-model" } });
		await reviewWorker.start();
		await reviewWorker.beforeStart();
		await reviewWorker.complete({ status: "failure", summary: "You've hit your 5-hour limit", detail: "rate limit" });

		// Simulate an exited merge worker that left needs_attention + admitted ownership without claiming a handoff.
		const nowIso = new Date().toISOString();
		atomicJson(readyPath(dir, mergeEntry.instance_id), {
			version: 1,
			task_id: run.task_id,
			token: manifest.token,
			node_id: mergeEntry.node_id,
			persona_name: mergeEntry.persona_name,
			instance_id: mergeEntry.instance_id,
			attempt_id: mergeEntry.attempt_id,
			session_id: "merge-session",
			pid: 2147483646,
			ready_at: nowIso,
		});
		atomicJson(
			dispositionPath(dir, mergeEntry.instance_id),
			dispositionRecord(
				{ task_id: run.task_id, node_id: mergeEntry.node_id, persona_name: mergeEntry.persona_name, attempt_id: mergeEntry.attempt_id, instance_id: mergeEntry.instance_id },
				"needs_attention",
				`No predecessor progress or handoff from ${reviewEntry.instance_id} for 300000ms`,
				[],
				nowIso,
			),
		);
		atomicJson(
			ownershipPath(dir, mergeEntry.instance_id),
			ownershipRecord({
				identity: { run_id: run.task_id, node_id: mergeEntry.node_id, persona_name: mergeEntry.persona_name, attempt_id: mergeEntry.attempt_id, instance_id: mergeEntry.instance_id },
				state: "admitted",
				write_paths: ["src/**"],
				read_paths: [],
				waiting_for: [],
				startup_seen: false,
				admitted_at: nowIso,
				updated_at: nowIso,
			}),
		);

		// Safety negative check: if a handoff claim IS present, admitted ownership MUST still refuse clearance.
		const claimFile = handoffClaimPath(dir, mergeEntry.instance_id, reviewEntry.instance_id);
		atomicJson(claimFile, { version: 1, state: "accepted", run_id: run.task_id });
		const claimedView = open()({ action: "inspect", factory_id: factory.factory_id });
		assert.equal(claimedView.attempts[0].clearance_eligibility?.eligible, false);
		assert.match(claimedView.attempts[0].clearance_eligibility!.resume_risk.join(";"), /still holds write ownership \(admitted\)/);
		rmSync(claimFile);

		// Without a handoff claim and with exited process, clear succeeds.
		const unstartedView = open()({ action: "inspect", factory_id: factory.factory_id });
		assert.equal(unstartedView.attempts[0].clearance_eligibility?.eligible, true, unstartedView.attempts[0].clearance_eligibility?.reason);
		const clearReq = {
			action: "clear_hold" as const,
			factory_id: factory.factory_id,
			input_id: run.input_id,
			attempt_id: run.attempt_id,
			task_id: run.task_id,
			authority,
			confirm: async () => good,
		};
		assert.equal((await open()(clearReq)).cleared, true);
		assert.equal(open()({ action: "inspect", factory_id: factory.factory_id }).capacity.factory_slot, "free");
	}
});
