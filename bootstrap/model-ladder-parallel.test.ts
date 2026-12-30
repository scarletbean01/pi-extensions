import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { acquireCheckoutObservation } from "./checkout-observation.ts";
import { createCommandDriver } from "./command-runner.ts";
import { handoffOfferPath } from "./handoff.ts";
import { ladderFinalPath, readLadderFinal } from "./ladder-state.ts";
import { ownershipPath, parseOwnershipRecord, readFailFast } from "./ownership.ts";
import { formatAgentStates } from "./reporting.ts";
import { atomicJson, commandProcessGroupPath, parseManifest, processStartTime, readJson, readyPath, type WorkerConfig } from "./session-store.ts";
import { readNodeSuccessions } from "./succession-store.ts";
import { model, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import { writeScopePath, type WriteScopeRecord } from "./write-scope.ts";

const DEAD_PID = 2 ** 22 + 54323;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function writeProjectConfig(cwd: string, config: unknown) {
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify(config, null, 2));
}

function writePersona(cwd: string, name: string, lines: string[], body = `Complete the task as ${name}.`) {
	writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), [
		"---",
		`name: ${name}`,
		`description: ${name} persona`,
		"tools: read, bash, edit, write",
		...lines,
		"---",
		body,
		"",
	].join("\n"));
}

function writeProjectFile(cwd: string, rel: string, content: string) {
	const full = join(cwd, rel);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, content);
}

function makeModelOverrides(modelSpec: string) {
	const [provider, id] = modelSpec.split("/", 2);
	return {
		model: { provider, id },
		tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
	};
}

function markReadyExited(sessionDir: string, instanceId: string) {
	const file = readyPath(sessionDir, instanceId);
	if (!existsSync(file)) return;
	const ready = readJson<Record<string, unknown>>(file);
	writeFileSync(file, JSON.stringify({ ...ready, pid: DEAD_PID }));
}

function markLeaseExited(projectCwd: string, sessionDir: string, instanceId: string) {
	const obsDir = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	if (!obsDir) return;
	const realCheckout = realpathSync(resolve(projectCwd));
	const info = statSync(realCheckout, { bigint: true });
	const key = createHash("sha256").update(`${info.dev}:${info.ino}`).digest("hex");
	const regPath = join(obsDir, `${key}.json`);
	if (!existsSync(regPath)) return;
	const leases = readJson<Array<Record<string, unknown>>>(regPath);
	const updated = leases.map(l => {
		if (l.session_dir !== sessionDir || l.instance_id !== instanceId) return l;
		const copy = { ...l, pid: DEAD_PID };
		delete copy.start_time;
		return copy;
	});
	atomicJson(regPath, updated);
}

function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }) {
	const offerPath = handoffOfferPath(sessionDir, succInstanceId, prevInstanceId);
	assert.ok(existsSync(offerPath), `expected succession offer at ${offerPath}`);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${prevInstanceId}` },
			content: [
				`bootstrap-handoff:${taskToken}:${prevInstanceId}`,
				`handoff-id: ${record.handoff_id}`,
				`input-digest: ${record.input_digest}`,
				`destination: ${succAttemptId}`,
			].join("\n"),
		},
	};
}

function wakeFrom(sender: ReturnType<typeof workerFromConfig>, targetInstanceId: string) {
	const msg = sender.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${targetInstanceId}`);
	assert.ok(msg, `expected coms_send from ${sender.config.instance_id} to ${targetInstanceId}`);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${sender.config.instance_id}` },
			content: msg.params.prompt,
		},
	};
}

async function waitFor<T>(fn: () => T | undefined | false, label: string, maxTries = 80, stepMs = 25): Promise<T> {
	for (let i = 0; i < maxTries; i++) {
		const res = fn();
		if (res) return res;
		await sleep(stepMs);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

test("disjoint ladder nodes sharing one persona overlap, climb while sibling is held active, keep independent history, use scoped checks, and admit join once", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong", thinking: "high" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x1, m2 x1"]);
	writePersona(f.cwd, "joiner", ["model: test-provider/helper"]);
	writeProjectFile(f.cwd, "src/alpha/a.txt", "a0\n");
	writeProjectFile(f.cwd, "src/beta/b.txt", "b0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Parallel disjoint ladder fan-out",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/alpha/**"], required_checks: ["alpha_unit"], sub_task: "Build alpha" },
			{ node_id: "beta", persona: "climber", write_paths: ["src/beta/**"], required_checks: ["beta_unit"], sub_task: "Build beta" },
			{ node_id: "join", persona: "joiner", depends_on: ["alpha", "beta"], join_policy: "all_success", sub_task: "Join both" },
		],
	}, model);
	assert.equal(manifest.status, "applied", manifest.error);

	const alphaEntry = manifest.pane_manifest.find(e => e.node_id === "alpha")!;
	const betaEntry = manifest.pane_manifest.find(e => e.node_id === "beta")!;
	const joinEntry = manifest.pane_manifest.find(e => e.node_id === "join")!;

	// Both roots enter execution BEFORE either exits (same two-rung persona).
	const alpha1 = workerFromConfig(t, join(manifest.session_dir, `${alphaEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const beta1 = workerFromConfig(t, join(manifest.session_dir, `${betaEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const joiner = workerFromConfig(t, join(manifest.session_dir, `${joinEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await alpha1.start();
	await beta1.start();
	await joiner.start();

	const alpha1Start = await alpha1.beforeStart();
	const beta1Start = await beta1.beforeStart();
	assert.ok(alpha1Start, "alpha rung 1 must enter execution");
	assert.ok(beta1Start, "beta rung 1 must enter execution while alpha rung 1 is still active");

	const overlapStatus = f.service.status(manifest.task_id);
	assert.equal(overlapStatus.agents.find(a => a.node_id === "alpha")?.state, "working");
	assert.equal(overlapStatus.agents.find(a => a.node_id === "beta")?.state, "working");

	// Hold beta active at the test barrier while alpha fails attempt 1, proves stopped, and climbs to rung 2.
	writeProjectFile(f.cwd, "src/alpha/a.txt", "a1-failed\n");
	await alpha1.complete({ status: "failure", summary: "alpha try 1 failed" });
	await alpha1.shutdown("quit");
	markReadyExited(manifest.session_dir, alphaEntry.instance_id);

	// Join must NOT start or treat alpha's retryable failure as terminal.
	assert.equal(await joiner.beforeStart(), undefined, "join must wait while alpha climbs and beta runs");
	assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "join")?.execution, "waiting");

	// Advance alpha to rung 2 while beta is still active.
	await f.service.statusWithCleanup(manifest.task_id);
	const alphaChain = readNodeSuccessions(manifest.session_dir, manifest.task_id, alphaEntry.instance_id);
	assert.equal(alphaChain.length, 1);
	assert.equal(alphaChain[0]!.successor_model, "test-provider/strong");
	assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, betaEntry.instance_id).length, 0);

	const alpha2 = workerFromConfig(t, join(manifest.session_dir, `${alphaChain[0]!.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await alpha2.start();
	const alpha2Start = await alpha2.beforeStart(successionWake(manifest.session_dir, manifest.token, alphaEntry.instance_id, alphaChain[0]!.successor_instance_id, alphaChain[0]!.successor_attempt_id, alphaChain[0]!));
	assert.ok(alpha2Start, "alpha rung 2 must enter execution while beta is still active");

	// Replacement prompt tells alpha earlier changes remain and some may belong to other nodes, without naming beta.
	const alpha2Prompt = String(alpha2Start?.message?.content ?? "");
	assert.match(alpha2Prompt, /Earlier changes remain in the checkout and may be rewritten/);
	assert.match(alpha2Prompt, /Some checkout changes may belong to other nodes; leave changes outside your own assignment and declared write paths alone/i);
	assert.doesNotMatch(alpha2Prompt, /\bbeta\b.*made|made by\s+beta|belongs? to\s+beta/i);

	// Confirm both alpha rung 2 and beta rung 1 are simultaneously working.
	const climbOverlap = f.service.status(manifest.task_id);
	assert.equal(climbOverlap.agents.find(a => a.node_id === "alpha")?.state, "working");
	assert.equal(climbOverlap.agents.find(a => a.node_id === "alpha")?.current_model, "test-provider/strong");
	assert.equal(climbOverlap.agents.find(a => a.node_id === "beta")?.state, "working");
	assert.equal(climbOverlap.agents.find(a => a.node_id === "beta")?.current_model, "test-provider/cheap");

	// Complete alpha rung 2 with a SCOPED required check while beta writes its own disjoint path.
	writeProjectFile(f.cwd, "src/alpha/a.txt", "a2-done\n");
	await alpha2.verify({ action: "run", check_id: "alpha_unit", scope: ["src/alpha/**"], command: "true" });
	await alpha2.complete({ status: "success", summary: "alpha done on rung 2" });
	await alpha2.shutdown("quit");

	// Join must STILL wait for beta.
	assert.equal(await joiner.beforeStart(wakeFrom(alpha2, joinEntry.instance_id)), undefined, "join must not start until beta settles too");

	// Now release beta's barrier: beta writes src/beta/b.txt (must NOT make alpha's scoped check stale!), verifies, completes.
	writeProjectFile(f.cwd, "src/beta/b.txt", "b1-done\n");
	await beta1.verify({ action: "run", check_id: "beta_unit", scope: ["src/beta/**"], command: "true" });
	await beta1.complete({ status: "success", summary: "beta done on rung 1" });
	await beta1.shutdown("quit");

	// Join admits once after both final successes.
	const joinStart = await joiner.beforeStart(wakeFrom(beta1, joinEntry.instance_id));
	assert.ok(joinStart, "join must admit once both alpha and beta succeed");
	await joiner.complete({ status: "success", summary: "joined alpha and beta" });
	await joiner.shutdown("quit");

	// Duplicate wake must not re-admit join.
	assert.equal(await joiner.beforeStart(wakeFrom(alpha2, joinEntry.instance_id)), undefined);

	const finalStatus = f.service.status(manifest.task_id, undefined, { assessCheckout: true });
	assert.equal(finalStatus.outcome.state, "succeeded");
	const alphaFinal = finalStatus.agents.find(a => a.node_id === "alpha")!;
	const betaFinal = finalStatus.agents.find(a => a.node_id === "beta")!;
	assert.equal(alphaFinal.ladder_history?.attempts.length, 2);
	assert.equal(alphaFinal.ladder_history?.attempts[0]?.model, "test-provider/cheap");
	assert.equal(alphaFinal.ladder_history?.attempts[1]?.model, "test-provider/strong");
	assert.equal(betaFinal.ladder_history?.attempts.length, 1);
	assert.equal(betaFinal.ladder_history?.attempts[0]?.model, "test-provider/cheap");
	assert.deepEqual(alphaFinal.evidence, [{ check: "alpha_unit", status: "passing" }]);
	assert.deepEqual(betaFinal.evidence, [{ check: "beta_unit", status: "passing" }]);

	// Overlapping warning_only shared windows report unknown attribution without failing.
	assert.equal(alphaFinal.write_scope?.status, "unknown");
	assert.equal(alphaFinal.write_scope?.attributable, false);
	assert.equal(betaFinal.write_scope?.status, "unknown");
	assert.equal(betaFinal.write_scope?.attributable, false);
});

test("read-only ladder nodes overlap and climb concurrently using the same persona", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "scout", ["models: test-provider/cheap x1, test-provider/strong x1"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Read-only parallel scouts",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "scout_a", persona: "scout", sub_task: "Inspect area A" },
			{ node_id: "scout_b", persona: "scout", sub_task: "Inspect area B" },
		],
	}, model);
	assert.equal(manifest.status, "applied", manifest.error);

	const aEntry = manifest.pane_manifest.find(e => e.node_id === "scout_a")!;
	const bEntry = manifest.pane_manifest.find(e => e.node_id === "scout_b")!;
	const a1 = workerFromConfig(t, join(manifest.session_dir, `${aEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await a1.start();
	await b1.start();
	assert.ok(await a1.beforeStart());
	assert.ok(await b1.beforeStart(), "read-only ladder nodes must overlap");

	await a1.complete({ status: "failure", summary: "scout_a try 1 failed" });
	await a1.shutdown("quit");
	markReadyExited(manifest.session_dir, aEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	const rec = readNodeSuccessions(manifest.session_dir, manifest.task_id, aEntry.instance_id)[0]!;
	const a2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await a2.start();
	assert.ok(await a2.beforeStart(successionWake(manifest.session_dir, manifest.token, aEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec)), "scout_a rung 2 must enter while scout_b is active");

	await a2.complete({ status: "success", summary: "scout_a done" });
	await a2.shutdown("quit");
	await b1.complete({ status: "success", summary: "scout_b done" });
	await b1.shutdown("quit");

	const status = f.service.status(manifest.task_id);
	assert.equal(status.outcome.state, "succeeded");
});

test("overlapping declared writer waits between failed attempt and replacement; non-overlapping node during idle gap stays clean", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	writeProjectFile(f.cwd, "src/shared/x.txt", "0\n");
	writeProjectFile(f.cwd, "src/other/y.txt", "0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Ownership held and idle gap attributable",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/shared/**"], sub_task: "Alpha" },
			{ node_id: "waiter", persona: "plain", write_paths: ["src/shared/**"], sub_task: "Waiter" },
			{ node_id: "gap_peer", persona: "plain", write_paths: ["src/other/**"], sub_task: "Gap peer" },
		],
	}, model);
	const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
	const alpha1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("alpha")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const waiter = workerFromConfig(t, join(manifest.session_dir, `${by.get("waiter")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const gapPeer = workerFromConfig(t, join(manifest.session_dir, `${by.get("gap_peer")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await alpha1.start();
	await waiter.start();
	await gapPeer.start();

	await alpha1.beforeStart();
	await alpha1.complete({ status: "failure", summary: "alpha try 1 failed" });
	await alpha1.shutdown("quit");
	markReadyExited(manifest.session_dir, by.get("alpha")!.instance_id);

	// Overlapping writer cannot enter during the gap between alpha's failed attempt and replacement.
	assert.equal(await waiter.beforeStart(), undefined);
	assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "waiter")?.ownership_status, "waiting");

	// Non-overlapping peer running solely during alpha's safely idle gap stays cleanly attributable!
	assert.ok(await gapPeer.beforeStart(), "gap peer must enter during idle gap");
	writeProjectFile(f.cwd, "src/other/y.txt", "1\n");
	await gapPeer.complete({ status: "success", summary: "gap peer clean" });
	await gapPeer.shutdown("quit");
	const gapStatus = f.service.status(manifest.task_id).agents.find(a => a.node_id === "gap_peer")!;
	assert.equal(gapStatus.write_scope?.status, "clean");
	assert.equal(gapStatus.write_scope?.attributable, true);

	// Advance alpha to rung 2: waiter still waits.
	await f.service.statusWithCleanup(manifest.task_id);
	const rec = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("alpha")!.instance_id)[0]!;
	assert.equal(await waiter.beforeStart(), undefined);

	const alpha2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await alpha2.start();
	await alpha2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("alpha")!.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	writeProjectFile(f.cwd, "src/shared/x.txt", "2\n");
	await alpha2.complete({ status: "success", summary: "alpha rung 2 done" });
	await alpha2.shutdown("quit");

	// Once alpha settles and releases ownership, waiter enters cleanly.
	assert.ok(await waiter.beforeStart(), "waiter must enter after alpha settles");
	writeProjectFile(f.cwd, "src/shared/x.txt", "3\n");
	await waiter.complete({ status: "success", summary: "waiter done" });
	await waiter.shutdown("quit");
	assert.equal(f.service.status(manifest.task_id).outcome.state, "succeeded");
});

test("concurrent escalation obeys Run-wide max_total_attempts cap and fail_fast waits for final failure", async t => {
	// Cap check: 2 nodes, 2 rungs each, max_total_attempts = 3 -> at most 1 retry across the run.
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	const run = await f.service.generate({
		topology: "graph",
		task: "Shared attempt cap under parallel escalation",
		project_cwd: f.cwd,
		max_total_attempts: 3,
		failure_policy: "fail_fast",
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/a/**"], sub_task: "A" },
			{ node_id: "beta", persona: "climber", write_paths: ["src/b/**"], sub_task: "B" },
		],
	}, model);
	const aEntry = run.pane_manifest.find(e => e.node_id === "alpha")!;
	const bEntry = run.pane_manifest.find(e => e.node_id === "beta")!;
	const a1 = workerFromConfig(t, join(run.session_dir, `${aEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const b1 = workerFromConfig(t, join(run.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await a1.start();
	await b1.start();
	await a1.beforeStart();
	await b1.beforeStart();

	await a1.complete({ status: "failure", summary: "alpha try 1 failed" });
	await a1.shutdown("quit");
	markReadyExited(run.session_dir, aEntry.instance_id);
	// fail_fast must NOT react while alpha can still climb.
	assert.equal(readFailFast(run.session_dir, run.task_id, run.token).record, undefined);

	await b1.complete({ status: "failure", summary: "beta try 1 failed" });
	await b1.shutdown("quit");
	markReadyExited(run.session_dir, bEntry.instance_id);

	await f.service.statusWithCleanup(run.task_id);
	const aSucc = readNodeSuccessions(run.session_dir, run.task_id, aEntry.instance_id);
	const bSucc = readNodeSuccessions(run.session_dir, run.task_id, bEntry.instance_id);
	assert.equal(aSucc.length + bSucc.length, 1, "only one branch may climb under max_total_attempts=3");

	const cappedEntry = aSucc.length === 0 ? aEntry : bEntry;
	const finalCapped = readLadderFinal(run.session_dir, run.task_id, cappedEntry.instance_id);
	assert.ok(finalCapped, "capped branch must finalize without launching a successor");
	assert.equal(finalCapped!.final_outcome, "exhausted");
	assert.ok(readFailFast(run.session_dir, run.task_id, run.token).record, "fail_fast triggers on final ladder exhaustion");
});

test("blocking Write scope serializes disjoint ladder peers through rung transitions and fails violations closed", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { writeScope: { mode: "blocking" } });
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	writeProjectFile(f.cwd, "src/alpha/a.txt", "a0\n");
	writeProjectFile(f.cwd, "src/beta/b.txt", "b0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Blocking mode serializes disjoint ladder nodes",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/alpha/**"], sub_task: "Alpha" },
			{ node_id: "beta", persona: "climber", write_paths: ["src/beta/**"], sub_task: "Beta" },
		],
	}, model);
	const aEntry = manifest.pane_manifest.find(e => e.node_id === "alpha")!;
	const bEntry = manifest.pane_manifest.find(e => e.node_id === "beta")!;
	const a1 = workerFromConfig(t, join(manifest.session_dir, `${aEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await a1.start();
	await b1.start();
	await a1.beforeStart();

	let betaAdmitted = false;
	const betaStartPromise = b1.beforeStart().then(res => { betaAdmitted = Boolean(res); return res; });
	const waitStatus = await waitFor(() => {
		const b = f.service.status(manifest.task_id).agents.find(a => a.node_id === "beta");
		return b?.checkout_wait_reason ? b : undefined;
	}, "beta checkout wait reason while alpha rung 1 is active");
	assert.ok(waitStatus.checkout_wait_reason!.includes(manifest.task_id));
	assert.ok(waitStatus.checkout_wait_reason!.includes("alpha"));
	assert.equal(betaAdmitted, false);

	// Alpha fails rung 1 and climbs to rung 2: beta must STILL wait through the transition.
	await a1.complete({ status: "failure", summary: "alpha try 1 failed" });
	await a1.shutdown("quit");
	markReadyExited(manifest.session_dir, aEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);
	await sleep(150);
	assert.equal(betaAdmitted, false, "beta must remain blocked during alpha's rung transition in blocking mode");

	const rec = readNodeSuccessions(manifest.session_dir, manifest.task_id, aEntry.instance_id)[0]!;
	const a2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await a2.start();
	await a2.beforeStart(successionWake(manifest.session_dir, manifest.token, aEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	await sleep(150);
	assert.equal(betaAdmitted, false, "beta must remain blocked while alpha rung 2 is active in blocking mode");

	// Let alpha rung 2 finish cleanly -> beta is admitted and verifies blocking violation fails closed.
	writeProjectFile(f.cwd, "src/alpha/a.txt", "a2\n");
	await a2.complete({ status: "success", summary: "alpha ok" });
	await a2.shutdown("quit");

	assert.ok(await betaStartPromise, "beta must be admitted after alpha settles in blocking mode");
	writeProjectFile(f.cwd, "src/alpha/a.txt", "out-of-scope-edit\n");
	const betaOut = await b1.complete({ status: "success", summary: "tried forbidden edit" });
	const betaAfter = f.service.status(manifest.task_id).agents.find(a => a.node_id === "beta")!;
	assert.equal(betaAfter.write_scope?.status, "violation", "blocking violation must be recorded as violation");
	assert.ok(betaOut?.details?.status === "error" || betaAfter.execution === "needs_attention" || betaAfter.execution === "failed", `blocking violation on ladder must fail closed (got ${betaAfter.execution})`);
	await b1.shutdown("quit");
});

test("fencing failure with gap-admitted sibling exposes needs_attention, blocks all new admissions (naming holder without spending try/deadline), poisons sibling attribution, and recovers cleanly after verified settlement", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	writeProjectFile(f.cwd, "src/alpha/a.txt", "a0\n");
	writeProjectFile(f.cwd, "src/beta/b.txt", "b0\n");
	writeProjectFile(f.cwd, "src/other/o.txt", "o0\n");

	const run1 = await f.service.generate({
		topology: "graph",
		task: "Fencing failure blocks checkout",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/alpha/**"], sub_task: "Alpha" },
			{ node_id: "beta", persona: "climber", write_paths: ["src/beta/**"], sub_task: "Beta" },
			{ node_id: "overlap_waiter", persona: "helper", write_paths: ["src/alpha/**"], sub_task: "Overlap waiter" },
		],
	}, model);
	const run2 = await f.service.generate({
		topology: "graph",
		task: "Second run waiting on uncertain writer",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "gamma", persona: "climber", write_paths: ["src/other/**"], task_timeout_ms: 250, sub_task: "Gamma" },
		],
	}, model);

	const r1Alpha = run1.pane_manifest.find(e => e.node_id === "alpha")!;
	const r1Beta = run1.pane_manifest.find(e => e.node_id === "beta")!;
	const r1Waiter = run1.pane_manifest.find(e => e.node_id === "overlap_waiter")!;
	const r2Gamma = run2.pane_manifest.find(e => e.node_id === "gamma")!;

	// Force alpha's fencing to fail while its old Agent may still be alive.
	let allowAlphaClose = false;
	f.onTabClose.set(r1Alpha.tab_id!, async () => {
		if (!allowAlphaClose) throw new Error("host close refused while agent may still run");
		markReadyExited(run1.session_dir, r1Alpha.instance_id);
	});

	const alpha1 = workerFromConfig(t, join(run1.session_dir, `${r1Alpha.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const beta1 = workerFromConfig(t, join(run1.session_dir, `${r1Beta.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const waiter = workerFromConfig(t, join(run1.session_dir, `${r1Waiter.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const gamma1 = workerFromConfig(t, join(run2.session_dir, `${r2Gamma.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await alpha1.start();
	await beta1.start();
	await waiter.start();
	await gamma1.start();

	// Alpha settles attempt 1 as failure.
	await alpha1.beforeStart();
	await alpha1.complete({ status: "failure", summary: "alpha try 1 failed" });

	// Beta is admitted AFTER alpha's attempt settled and BEFORE alpha's fence fails!
	assert.ok(await beta1.beforeStart(), "beta admitted in gap before alpha fence fails");

	// Now advance alpha: fencing FAILS -> needs_attention, no replacement, ownership held.
	const configsBefore = f.configs.length;
	const afterFenceFail = await f.service.statusWithCleanup(run1.task_id, f.cwd);
	const alphaState = afterFenceFail.agents.find(a => a.node_id === "alpha")!;
	assert.equal(alphaState.execution, "needs_attention");
	assert.equal(f.configs.length, configsBefore, "no replacement may start for alpha");
	assert.equal(await waiter.beforeStart(), undefined, "overlapping writer must remain blocked");
	const ownAlpha = parseOwnershipRecord(readJson(ownershipPath(run1.session_dir, r1Alpha.instance_id)), {
		run_id: run1.task_id, instance_id: r1Alpha.instance_id, node_id: "alpha", persona_name: "climber",
	});
	assert.equal(ownAlpha.state, "admitted");

	// Repeated status/cleanup must NOT clear alpha's uncertain hold or start a replacement.
	await f.service.statusWithCleanup(run1.task_id, f.cwd);
	assert.equal(f.configs.length, configsBefore);
	assert.equal(f.service.status(run1.task_id).agents.find(a => a.node_id === "alpha")?.execution, "needs_attention");

	// Another Run's compatible shared node (with short task_timeout_ms=250) must WAIT and name run1 + alpha.
	let gammaAdmitted = false;
	const gammaStartPromise = gamma1.beforeStart().then(res => { gammaAdmitted = Boolean(res); return res; });
	const gammaWait = await waitFor(() => {
		const g = f.service.status(run2.task_id).agents.find(a => a.node_id === "gamma");
		return g?.checkout_wait_reason ? g : undefined;
	}, "gamma waiting on uncertain alpha");
	assert.ok(gammaWait.checkout_wait_reason!.includes(run1.task_id), "gamma wait must name holding run");
	assert.ok(gammaWait.checkout_wait_reason!.includes("alpha"), "gamma wait must name holding node");
	assert.match(formatAgentStates([gammaWait], "graph"), new RegExp(`${run1.task_id}.*alpha`));

	// Wait longer than gamma's task_timeout_ms (250ms): wait must spend neither a try nor deadline.
	await sleep(350);
	assert.equal(gammaAdmitted, false, "gamma must remain blocked while alpha is uncertain");
	assert.equal(existsSync(join(run2.session_dir, `${r2Gamma.instance_id}.disposition.json`)), false, "gamma wait must not time out");
	assert.equal(readNodeSuccessions(run2.session_dir, run2.task_id, r2Gamma.instance_id).length, 0);

	// Beta (already admitted before fence failed) is NOT cancelled solely for alpha's fencing failure,
	// and CANNOT claim clean attribution for the overlap with uncertain alpha.
	assert.equal(existsSync(join(run1.session_dir, `${r1Beta.instance_id}.cancel.json`)), false);
	writeProjectFile(f.cwd, "src/beta/b.txt", "b1\n");
	await beta1.complete({ status: "success", summary: "beta settled despite alpha uncertainty" });
	await beta1.shutdown("quit");
	const betaAfter = f.service.status(run1.task_id).agents.find(a => a.node_id === "beta")!;
	assert.equal(betaAfter.execution, "succeeded");
	assert.equal(betaAfter.write_scope?.status, "unknown", "gap-admitted sibling must not claim clean attribution across uncertain writer");
	assert.equal(betaAfter.write_scope?.attributable, false);

	// Now prove alpha stopped and clean up run1 -> gamma must be admitted and finish without losing its try!
	allowAlphaClose = true;
	await alpha1.shutdown("quit");
	await waiter.shutdown("quit");
	markReadyExited(run1.session_dir, r1Alpha.instance_id);
	markLeaseExited(f.cwd, run1.session_dir, r1Alpha.instance_id);
	await f.service.cancel(run1.task_id, { reason: "verified stop", cwd: f.cwd, grace_ms: 50 });
	await f.service.cleanup(run1.task_id, undefined, false, f.cwd);

	assert.ok(await gammaStartPromise, "gamma must be admitted once uncertain alpha is verified stopped and cleared");
	writeProjectFile(f.cwd, "src/other/o.txt", "o1\n");
	await gamma1.complete({ status: "success", summary: "gamma completed after recovery" });
	await gamma1.shutdown("quit");
	assert.equal(f.service.status(run2.task_id).outcome.state, "succeeded");
});

test("sibling's own next rung waits while another node's fencing failure blocks the checkout", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	const run = await f.service.generate({
		topology: "graph",
		task: "Sibling next rung waits on uncertain writer",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/alpha/**"], sub_task: "Alpha" },
			{ node_id: "beta", persona: "climber", write_paths: ["src/beta/**"], sub_task: "Beta" },
		],
	}, model);
	const rAlpha = run.pane_manifest.find(e => e.node_id === "alpha")!;
	const rBeta = run.pane_manifest.find(e => e.node_id === "beta")!;

	let allowAlphaClose = false;
	f.onTabClose.set(rAlpha.tab_id!, async () => {
		if (!allowAlphaClose) throw new Error("close refused");
		markReadyExited(run.session_dir, rAlpha.instance_id);
	});

	const alpha1 = workerFromConfig(t, join(run.session_dir, `${rAlpha.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const beta1 = workerFromConfig(t, join(run.session_dir, `${rBeta.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await alpha1.start();
	await beta1.start();
	await alpha1.beforeStart();
	await beta1.beforeStart();

	await alpha1.complete({ status: "failure", summary: "alpha try 1 failed" });
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.service.status(run.task_id).agents.find(a => a.node_id === "alpha")?.execution, "needs_attention");

	// Beta fails try 1 cleanly and climbs to rung 2: beta rung 2 must WAIT on alpha's checkout hold!
	await beta1.complete({ status: "failure", summary: "beta try 1 failed" });
	await beta1.shutdown("quit");
	markReadyExited(run.session_dir, rBeta.instance_id);
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const betaRec = readNodeSuccessions(run.session_dir, run.task_id, rBeta.instance_id)[0]!;
	const beta2 = workerFromConfig(t, join(run.session_dir, `${betaRec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await beta2.start();
	let beta2Admitted = false;
	const beta2StartPromise = beta2.beforeStart(successionWake(run.session_dir, run.token, rBeta.instance_id, betaRec.successor_instance_id, betaRec.successor_attempt_id, betaRec))
		.then(res => { beta2Admitted = Boolean(res); return res; });

	const betaWait = await waitFor(() => {
		const b = f.service.status(run.task_id).agents.find(a => a.node_id === "beta");
		return b?.checkout_wait_reason ? b : undefined;
	}, "beta rung 2 waiting on uncertain alpha");
	assert.ok(betaWait.checkout_wait_reason!.includes(run.task_id));
	assert.ok(betaWait.checkout_wait_reason!.includes("alpha"));
	assert.equal(beta2Admitted, false);

	// Clear uncertain alpha -> beta rung 2 proceeds and completes.
	allowAlphaClose = true;
	await alpha1.shutdown("quit");
	markReadyExited(run.session_dir, rAlpha.instance_id);
	markLeaseExited(f.cwd, run.session_dir, rAlpha.instance_id);
	await f.service.cancel(run.task_id, { agents: ["alpha"], reason: "alpha stopped", cwd: f.cwd, grace_ms: 50 });
	await f.service.cleanup(run.task_id, [rAlpha.tab_id!], false, f.cwd);

	assert.ok(await beta2StartPromise, "beta rung 2 must admit once uncertain alpha is cleared");
	await beta2.complete({ status: "success", summary: "beta recovered on rung 2" });
	await beta2.shutdown("quit");
	assert.equal(readLadderFinal(run.session_dir, run.task_id, rBeta.instance_id)?.final_outcome, "success");
});

test("crashed attempt without after record counts as concurrent until proven stopped, then no longer poisons later non-overlapping attempts", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	writeProjectFile(f.cwd, "src/a/a.txt", "0\n");
	writeProjectFile(f.cwd, "src/b/b.txt", "0\n");
	writeProjectFile(f.cwd, "src/c/c.txt", "0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Crashed attempt stop proof clears overlap",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/a/**"], sub_task: "Alpha" },
			{ node_id: "beta", persona: "plain", write_paths: ["src/b/**"], sub_task: "Beta" },
			{ node_id: "gamma", persona: "plain", write_paths: ["src/c/**"], sub_task: "Gamma" },
		],
	}, model);
	const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));

	const alpha1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("alpha")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await alpha1.start();
	await alpha1.beforeStart();
	// Simulate a hard crash leaving write-scope-before.json with NO write-scope.json or result.json.
	rmSync(join(manifest.session_dir, `${by.get("alpha")!.instance_id}.write-scope.json`), { force: true });
	assert.equal(existsSync(join(manifest.session_dir, `${by.get("alpha")!.instance_id}.write-scope-before.json`)), true);

	// Before alpha is proven stopped, beta sees alpha as concurrent -> unknown.
	const beta = workerFromConfig(t, join(manifest.session_dir, `${by.get("beta")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await beta.start();
	await beta.beforeStart();
	writeProjectFile(f.cwd, "src/b/b.txt", "1\n");
	await beta.complete({ status: "success", summary: "beta while alpha unproved" });
	await beta.shutdown("quit");
	const betaStatus = f.service.status(manifest.task_id).agents.find(a => a.node_id === "beta")!;
	assert.equal(betaStatus.write_scope?.status, "unknown");
	assert.equal(betaStatus.write_scope?.attributable, false);

	// Now prove alpha stopped (leaving its crashed dead-PID lease in the registry, without shutdown release) and fence it.
	markReadyExited(manifest.session_dir, by.get("alpha")!.instance_id);
	markLeaseExited(f.cwd, manifest.session_dir, by.get("alpha")!.instance_id);
	await f.service.statusWithCleanup(manifest.task_id, f.cwd);

	// A later non-overlapping attempt (gamma) in the same Run must NOT be marked unknown because of crashed alpha1.
	const gamma = workerFromConfig(t, join(manifest.session_dir, `${by.get("gamma")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await gamma.start();
	await gamma.beforeStart();
	writeProjectFile(f.cwd, "src/c/c.txt", "1\n");
	await gamma.complete({ status: "success", summary: "gamma after alpha proven stopped" });
	await gamma.shutdown("quit");

	const gammaScope = readJson<WriteScopeRecord>(writeScopePath(manifest.session_dir, by.get("gamma")!.instance_id));
	assert.equal(gammaScope.assessment.status, "clean", `gamma should be clean, got ${gammaScope.assessment.reason}`);
	assert.equal(gammaScope.assessment.attributable, true);
	const gammaStatus = f.service.status(manifest.task_id).agents.find(a => a.node_id === "gamma")!;
	assert.equal(gammaStatus.write_scope?.status, "clean");
	assert.equal(gammaStatus.write_scope?.attributable, true);

	// Crashed alpha1's own replacement (alpha2) must also be clean and attributable.
	const alphaRec = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("alpha")!.instance_id)[0]!;
	const alpha2 = workerFromConfig(t, join(manifest.session_dir, `${alphaRec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await alpha2.start();
	await alpha2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("alpha")!.instance_id, alphaRec.successor_instance_id, alphaRec.successor_attempt_id, alphaRec));
	writeProjectFile(f.cwd, "src/a/a.txt", "2\n");
	await alpha2.complete({ status: "success", summary: "alpha2 clean after crashed alpha1" });
	await alpha2.shutdown("quit");
	const alpha2Scope = readJson<WriteScopeRecord>(writeScopePath(manifest.session_dir, alphaRec.successor_instance_id));
	assert.equal(alpha2Scope.assessment.status, "clean", `alpha2 should be clean, got ${alpha2Scope.assessment.reason}`);
	assert.equal(alpha2Scope.assessment.attributable, true);
});

test("sole warning_only replacement attempt is clean and does not report lost Risk-lane continuity", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	writeProjectFile(f.cwd, "src/a/a.txt", "0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Sole standalone ladder replacement attribution",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "alpha", persona: "climber", write_paths: ["src/a/**"], sub_task: "Alpha" }],
	}, model);
	const alphaEntry = manifest.pane_manifest[0]!;

	const alpha1 = workerFromConfig(t, join(manifest.session_dir, `${alphaEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await alpha1.start();
	await alpha1.beforeStart();
	writeProjectFile(f.cwd, "src/a/a.txt", "1\n");
	await alpha1.complete({ status: "failure", summary: "alpha try 1 failed" });
	await alpha1.shutdown("quit");
	markReadyExited(manifest.session_dir, alphaEntry.instance_id);
	const a1Scope = readJson<WriteScopeRecord>(writeScopePath(manifest.session_dir, alphaEntry.instance_id));
	assert.equal(a1Scope.assessment.status, "clean");
	assert.equal(a1Scope.assessment.attributable, true);

	await f.service.statusWithCleanup(manifest.task_id, f.cwd);
	const rec = readNodeSuccessions(manifest.session_dir, manifest.task_id, alphaEntry.instance_id)[0]!;
	const alpha2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await alpha2.start();
	await alpha2.beforeStart(successionWake(manifest.session_dir, manifest.token, alphaEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	writeProjectFile(f.cwd, "src/a/a.txt", "2\n");
	await alpha2.complete({ status: "success", summary: "alpha try 2 succeeded" });
	await alpha2.shutdown("quit");

	const a2Scope = readJson<WriteScopeRecord>(writeScopePath(manifest.session_dir, rec.successor_instance_id));
	assert.equal(a2Scope.assessment.status, "clean", `replacement must stay clean, got ${a2Scope.assessment.reason}`);
	assert.equal(a2Scope.assessment.attributable, true);
});

test("three-rung ladder where rung 2 crashes and rung 3 launches then fails does not poison later disjoint node", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/mid x1, test-provider/strong x1"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	writeProjectFile(f.cwd, "src/a/a.txt", "0\n");
	writeProjectFile(f.cwd, "src/after/b.txt", "0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Three-rung crash on rung 2 then failed rung 3",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/a/**"], sub_task: "Alpha" },
			{ node_id: "after", persona: "plain", write_paths: ["src/after/**"], sub_task: "After" },
		],
	}, model);
	const alphaEntry = manifest.pane_manifest.find(e => e.node_id === "alpha")!;
	const afterEntry = manifest.pane_manifest.find(e => e.node_id === "after")!;

	// Rung 1 fails cleanly.
	const a1 = workerFromConfig(t, join(manifest.session_dir, `${alphaEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await a1.start();
	await a1.beforeStart();
	await a1.complete({ status: "failure", summary: "rung 1 failed" });
	await a1.shutdown("quit");
	markReadyExited(manifest.session_dir, alphaEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id, f.cwd);

	// Rung 2 (-s2) starts and crashes without write-scope.json or result.json (leaving dead-PID lease in registry).
	const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, alphaEntry.instance_id)[0]!;
	const a2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/mid"));
	await a2.start();
	await a2.beforeStart(successionWake(manifest.session_dir, manifest.token, alphaEntry.instance_id, s1.successor_instance_id, s1.successor_attempt_id, s1));
	rmSync(writeScopePath(manifest.session_dir, s1.successor_instance_id), { force: true });
	markReadyExited(manifest.session_dir, s1.successor_instance_id);
	markLeaseExited(f.cwd, manifest.session_dir, s1.successor_instance_id);

	// Rung 2 is fenced and rung 3 launches, then fails for good (succession phase becomes "failed").
	await f.service.statusWithCleanup(manifest.task_id, f.cwd);
	const s2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, alphaEntry.instance_id).find(r => r.sequence === 2)!;
	const a3 = workerFromConfig(t, join(manifest.session_dir, `${s2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await a3.start();
	await a3.beforeStart(successionWake(manifest.session_dir, manifest.token, s1.successor_instance_id, s2.successor_instance_id, s2.successor_attempt_id, s2));
	await a3.complete({ status: "failure", summary: "rung 3 failed for good" });
	await a3.shutdown("quit");
	markReadyExited(manifest.session_dir, s2.successor_instance_id);
	assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, alphaEntry.instance_id).find(r => r.sequence === 2)?.phase, "failed");

	// Later disjoint node runs alone and must be clean and attributable.
	const after = workerFromConfig(t, join(manifest.session_dir, `${afterEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await after.start();
	await after.beforeStart();
	writeProjectFile(f.cwd, "src/after/b.txt", "1\n");
	await after.complete({ status: "success", summary: "after ran cleanly" });
	await after.shutdown("quit");

	const afterScope = readJson<WriteScopeRecord>(writeScopePath(manifest.session_dir, afterEntry.instance_id));
	assert.equal(afterScope.assessment.status, "clean", `after node must be clean, got ${afterScope.assessment.reason}`);
	assert.equal(afterScope.assessment.attributable, true);
});

test("failed succession cancelled before launch does not prove crashed predecessor stopped", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	writeProjectFile(f.cwd, "src/a/a.txt", "0\n");
	writeProjectFile(f.cwd, "src/b/b.txt", "0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Cancel before launch leaves crashed predecessor unproved",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "alpha", persona: "climber", write_paths: ["src/a/**"], sub_task: "Alpha" },
			{ node_id: "later", persona: "plain", write_paths: ["src/b/**"], sub_task: "Later" },
		],
	}, model);
	const alphaEntry = manifest.pane_manifest.find(e => e.node_id === "alpha")!;
	const laterEntry = manifest.pane_manifest.find(e => e.node_id === "later")!;

	// Rung 1 starts and crashes without write-scope.json or result.json.
	const a1 = workerFromConfig(t, join(manifest.session_dir, `${alphaEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await a1.start();
	await a1.beforeStart();
	rmSync(writeScopePath(manifest.session_dir, alphaEntry.instance_id), { force: true });
	markReadyExited(manifest.session_dir, alphaEntry.instance_id);
	markLeaseExited(f.cwd, manifest.session_dir, alphaEntry.instance_id);

	// Commit a succession record that ended failed before launch (no host handle, ready, result, or disposition).
	atomicJson(join(manifest.session_dir, `${alphaEntry.instance_id}.1.succession.json`), {
		version: 1,
		kind: "node_failure",
		run_id: manifest.task_id,
		node_id: "alpha",
		root_instance_id: alphaEntry.instance_id,
		sequence: 1,
		predecessor_instance_id: alphaEntry.instance_id,
		predecessor_attempt_id: alphaEntry.instance_id,
		predecessor_persona: "climber",
		successor_instance_id: `${alphaEntry.instance_id}-s2`,
		successor_attempt_id: `${alphaEntry.instance_id}-s2`,
		successor_persona: "climber",
		successor_model: "test-provider/strong",
		trigger_reason: "cancelled before launch",
		input_digest: "deadbeef",
		phase: "failed",
		handoff_id: "cancelled-handoff",
		committed_at: new Date().toISOString(),
		updated_at: new Date().toISOString(),
	});

	const later = workerFromConfig(t, join(manifest.session_dir, `${laterEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await later.start();
	await later.beforeStart();
	writeProjectFile(f.cwd, "src/b/b.txt", "1\n");
	await later.complete({ status: "success", summary: "later sees unproved crashed predecessor" });
	await later.shutdown("quit");

	const laterScope = readJson<WriteScopeRecord>(writeScopePath(manifest.session_dir, laterEntry.instance_id));
	assert.equal(laterScope.assessment.status, "unknown");
	assert.equal(laterScope.assessment.attributable, false);
	assert.ok(laterScope.assessment.concurrent_writers?.includes(alphaEntry.instance_id));
});

test("live process group with dead owner blocks new shared admissions and marks active peer overlapped", async t => {
	const f = serviceFixture(t, ["helper"]);
	const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
	assert.ok(orphan.pid);
	await new Promise<void>((res, rej) => { orphan.once("spawn", res); orphan.once("error", rej); });
	t.after(() => { try { process.kill(-orphan.pid!, "SIGKILL"); } catch { /* already exited */ } });

	const runnerLease = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		runId: "run-orphan",
		nodeId: "cmd_orphan",
		instanceId: "a1-cmd_orphan",
		attemptId: "a1-cmd_orphan.1",
		mode: "shared",
		waitMs: 500,
	});
	runnerLease.trackProcessGroup(orphan.pid!, processStartTime(orphan.pid!));

	const peerLease = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		runId: "run-peer",
		nodeId: "peer",
		instanceId: "a1-peer",
		attemptId: "a1-peer.1",
		mode: "shared",
		waitMs: 500,
	});

	// Simulate runner dying while its detached process group stays alive (no writer_may_survive flag set).
	const obsDir = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR!;
	const realCheckout = realpathSync(resolve(f.cwd));
	const info = statSync(realCheckout, { bigint: true });
	const regPath = join(obsDir, `${createHash("sha256").update(`${info.dev}:${info.ino}`).digest("hex")}.json`);
	const leases = readJson<Array<Record<string, unknown>>>(regPath);
	atomicJson(regPath, leases.map(l => l.instance_id === "a1-cmd_orphan" ? { ...l, pid: DEAD_PID, start_time: undefined } : l));

	// Already-admitted peer immediately reports uncertain-writer overlap even before another admission runs compact().
	assert.match(peerLease.observationError() ?? "", /uncertain writer/i);

	// New compatible shared admission must be blocked naming the orphan holder.
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: f.cwd,
			runId: "run-incoming",
			nodeId: "incoming",
			instanceId: "a1-incoming",
			attemptId: "a1-incoming.1",
			mode: "shared",
			waitMs: 150,
		}),
		/run_id=run-orphan, node_id=cmd_orphan/,
	);

	// Still reports uncertain-writer overlap after compact() persists the marker.
	assert.match(peerLease.observationError() ?? "", /uncertain writer/i);
	peerLease.release();

	// Once the orphan process group exits, new shared admission proceeds.
	process.kill(-orphan.pid!, "SIGKILL");
	await new Promise<void>(res => orphan.once("close", () => res()));
	const after = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		runId: "run-incoming",
		nodeId: "incoming",
		instanceId: "a1-incoming",
		attemptId: "a1-incoming.1",
		mode: "shared",
		waitMs: 500,
	});
	after.release();
});

test("restarted command node with unusable pgid record blocks new shared admissions and releases after verified settlement", async t => {
	// Case 1: no prior process-group lease -> cleanup refuses while corrupt .pgid.json remains,
	// then full cleanup releases the hold after the operator removes/settles the corrupt file.
	{
		const f = serviceFixture(t, ["helper"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "team",
			task: "Corrupt pgid on restart without prior lease",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "cmd_corrupt", command: process.execPath, args: ["-e", "process.exit(0)"], write_paths: ["src/a/**"] },
			],
		}, model);
		const entry = run.pane_manifest[0]!;
		const pgFile = commandProcessGroupPath(run.session_dir, entry.instance_id);
		writeFileSync(pgFile, "{corrupt-pgid");

		const drv = createCommandDriver(join(run.session_dir, `${entry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
		t.after(async () => { await drv.shutdown("reload"); });
		await drv.start();
		await drv.waitUntilSettled();

		assert.equal(f.service.status(run.task_id).agents.find(a => a.node_id === "cmd_corrupt")?.execution, "needs_attention");
		await assert.rejects(
			() => acquireCheckoutObservation({
				projectCwd: f.cwd,
				runId: "other-run",
				nodeId: "other",
				instanceId: "other-1",
				attemptId: "other-1.1",
				mode: "shared",
				waitMs: 150,
			}),
			new RegExp(`run_id=${run.task_id}, node_id=cmd_corrupt`),
		);

		// Cleanup while the corrupt .pgid.json is still present must fail and keep the checkout blocked.
		const failedClean = await f.service.cleanup(run.task_id, undefined, false, f.cwd);
		assert.equal(failedClean.status, "error");
		assert.ok(failedClean.cleanup_errors?.some(e => /unusable process group record/.test(e)));
		await assert.rejects(
			() => acquireCheckoutObservation({
				projectCwd: f.cwd,
				runId: "other-run",
				nodeId: "other",
				instanceId: "other-2",
				attemptId: "other-2.1",
				mode: "shared",
				waitMs: 150,
			}),
			new RegExp(`run_id=${run.task_id}, node_id=cmd_corrupt`),
		);

		// Once the operator settles/removes the corrupt .pgid.json and runs full cleanup, admission resumes.
		rmSync(pgFile, { force: true });
		const cleaned = await f.service.cleanup(run.task_id, undefined, false, f.cwd);
		assert.equal(cleaned.status, "cleaned");
		const after = await acquireCheckoutObservation({
			projectCwd: f.cwd,
			runId: "other-run",
			nodeId: "other",
			instanceId: "other-3",
			attemptId: "other-3.1",
			mode: "shared",
			waitMs: 500,
		});
		after.release();
	}

	// Case 2a: prior lease still names a live process group -> hold reuses its pgid, blocks while alive, clears once dead.
	{
		const f = serviceFixture(t, ["helper"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "team",
			task: "Corrupt pgid on restart with live prior lease",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "cmd_corrupt_live", command: process.execPath, args: ["-e", "process.exit(0)"], write_paths: ["src/a/**"] },
			],
		}, model);
		const entry = run.pane_manifest[0]!;
		const orphan = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
		assert.ok(orphan.pid);
		await new Promise<void>((res, rej) => { orphan.once("spawn", res); orphan.once("error", rej); });
		t.after(() => { try { process.kill(-orphan.pid!, "SIGKILL"); } catch { /* already exited */ } });

		const priorLease = await acquireCheckoutObservation({
			projectCwd: f.cwd,
			sessionDir: run.session_dir,
			runId: run.task_id,
			nodeId: entry.node_id,
			instanceId: entry.instance_id,
			attemptId: entry.attempt_id ?? entry.instance_id,
			mode: "shared",
			waitMs: 500,
		});
		priorLease.trackProcessGroup(orphan.pid!, processStartTime(orphan.pid!));
		markLeaseExited(f.cwd, run.session_dir, entry.instance_id);
		writeFileSync(commandProcessGroupPath(run.session_dir, entry.instance_id), "{corrupt-pgid");

		const drv = createCommandDriver(join(run.session_dir, `${entry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
		t.after(async () => { await drv.shutdown("reload"); });
		await drv.start();
		await drv.waitUntilSettled();
		assert.equal(f.service.status(run.task_id).agents.find(a => a.node_id === "cmd_corrupt_live")?.execution, "needs_attention");

		await assert.rejects(
			() => acquireCheckoutObservation({
				projectCwd: f.cwd,
				runId: "other-run",
				nodeId: "other",
				instanceId: "other-live-1",
				attemptId: "other-live-1.1",
				mode: "shared",
				waitMs: 150,
			}),
			new RegExp(`run_id=${run.task_id}, node_id=cmd_corrupt_live`),
		);

		process.kill(-orphan.pid!, "SIGKILL");
		await new Promise<void>(res => orphan.once("close", () => res()));
		const afterLive = await acquireCheckoutObservation({
			projectCwd: f.cwd,
			runId: "other-run",
			nodeId: "other",
			instanceId: "other-live-2",
			attemptId: "other-live-2.1",
			mode: "shared",
			waitMs: 500,
		});
		afterLive.release();
	}

	// Case 2b: prior lease names an already-dead process group -> no permanent lock after restart.
	{
		const f = serviceFixture(t, ["helper"], { independentStateRoots: true });
		const run = await f.service.generate({
			topology: "team",
			task: "Corrupt pgid on restart with dead prior lease",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ kind: "command", node_id: "cmd_corrupt_dead", command: process.execPath, args: ["-e", "process.exit(0)"], write_paths: ["src/a/**"] },
			],
		}, model);
		const entry = run.pane_manifest[0]!;
		const priorLease = await acquireCheckoutObservation({
			projectCwd: f.cwd,
			sessionDir: run.session_dir,
			runId: run.task_id,
			nodeId: entry.node_id,
			instanceId: entry.instance_id,
			attemptId: entry.attempt_id ?? entry.instance_id,
			mode: "shared",
			waitMs: 500,
		});
		priorLease.trackProcessGroup(DEAD_PID);
		markLeaseExited(f.cwd, run.session_dir, entry.instance_id);
		writeFileSync(commandProcessGroupPath(run.session_dir, entry.instance_id), "{corrupt-pgid");

		const drv = createCommandDriver(join(run.session_dir, `${entry.instance_id}.config.json`), { skipComsServer: true, pollMs: 10 });
		t.after(async () => { await drv.shutdown("reload"); });
		await drv.start();
		await drv.waitUntilSettled();
		assert.equal(f.service.status(run.task_id).agents.find(a => a.node_id === "cmd_corrupt_dead")?.execution, "needs_attention");

		const afterDead = await acquireCheckoutObservation({
			projectCwd: f.cwd,
			runId: "other-run",
			nodeId: "other",
			instanceId: "other-dead-1",
			attemptId: "other-dead-1.1",
			mode: "shared",
			waitMs: 500,
		});
		afterDead.release();
	}
});

test("cancellation between attempts prevents replacement without charging another try", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x1, test-provider/strong x1"]);
	const run = await f.service.generate({
		topology: "graph",
		task: "Cancel between attempts",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "alpha", persona: "climber", write_paths: ["src/a/**"], sub_task: "Alpha" }],
	}, model);
	const alphaEntry = run.pane_manifest[0]!;
	const alpha1 = workerFromConfig(t, join(run.session_dir, `${alphaEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await alpha1.start();
	await alpha1.beforeStart();
	await alpha1.complete({ status: "failure", summary: "try 1 failed" });
	await alpha1.shutdown("quit");
	markReadyExited(run.session_dir, alphaEntry.instance_id);

	const configsBefore = f.configs.length;
	await f.service.cancel(run.task_id, { agents: ["alpha"], reason: "operator stop", cwd: f.cwd });
	const status = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.configs.length, configsBefore, "no replacement may launch after cancel");
	const alpha = status.agents.find(a => a.node_id === "alpha")!;
	assert.equal(alpha.execution, "cancelled");
	assert.equal(alpha.ladder_history?.attempts.length, 1, "cancel between attempts must not charge another try");
});
