import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { acquireCheckoutObservation } from "./checkout-observation.ts";
import { handoffOfferPath, describeHandoff, handoffClaimPath } from "./handoff.ts";
import { advanceModelLadders } from "./ladder-runner.ts";
import { collectLadderAttempts, ladderFinalPath, readLadderFinal, runAttemptBudgetInfo } from "./ladder-state.ts";
import { createNodeRunnerDriver } from "./node-runner.ts";
import { ownershipPath, parseOwnershipRecord, readFailFast } from "./ownership.ts";
import { buildMarkdownReport, formatAgentStates, formatReportDigest } from "./reporting.ts";
import { reserveRevision } from "./review-loop.ts";
import { atomicJson, dispositionPath, LADDER_VERSION, parseManifest, readJson, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
import { readNodeSuccessions, updateNodeSuccession } from "./succession-store.ts";
import { parseManifest as parseOldV5Manifest } from "./test-support/previous-v5-session-store.ts";
import { commandFromConfig, model, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const DEAD_PID = 2 ** 22 + 54321;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function writeProjectConfig(cwd: string, config: unknown) {
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify(config, null, 2));
}

function writePersona(cwd: string, name: string, lines: string[], body = `Inspect checkout and finish work as ${name}.`) {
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

test("x3, x2 ladder keeps failing through 3 tries on model 1 and 2 on model 2, then fails and releases holds", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong", thinking: "high" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x3, m2 x2"]);
	writePersona(f.cwd, "writer", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Climb all 5 tries and fail",
		project_cwd: f.cwd,
		failure_policy: "fail_fast",
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" },
			{ node_id: "downstream", persona: "writer", depends_on: ["build"], sub_task: "Use result" },
			{ node_id: "sibling", persona: "writer", write_paths: ["src/**"], sub_task: "Overlapping writer" },
		],
	}, model);

	// Version 13 manifest refused by older readers.
	assert.equal(manifest.version, LADDER_VERSION);
	assert.throws(() => parseOldV5Manifest(manifest, manifest.task_id), /version/i);
	assert.equal(parseManifest(manifest, manifest.task_id).version, LADDER_VERSION);

	const rootEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const rootCfg = readJson<WorkerConfig>(join(manifest.session_dir, `${rootEntry.instance_id}.config.json`));
	assert.equal(rootCfg.retain_hold_on_failure, true);

	// Drive attempt 1 (m1 try 1) -> failure.
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 broke" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);

	// fail_fast must NOT have reacted yet!
	assert.equal(readFailFast(manifest.session_dir, manifest.task_id, manifest.token).record, undefined);

	// Write-path ownership stays held between attempts, while warning-only shared checkout observation ends.
	const own1 = parseOwnershipRecord(readJson(ownershipPath(manifest.session_dir, rootEntry.instance_id)), {
		run_id: manifest.task_id,
		instance_id: rootEntry.instance_id,
		node_id: "build",
		persona_name: "climber",
	});
	assert.equal(own1.state, "admitted");
	const gapLease = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		sessionDir: manifest.session_dir,
		runId: "other-run",
		nodeId: "other",
		instanceId: "other-1",
		attemptId: "other-1.1",
		mode: "exclusive",
		waitMs: 500,
	});
	gapLease.release();

	// Passive status before advancing shows waiting for next agent on m1.
	const beforeAdv = f.service.status(manifest.task_id);
	const buildBefore = beforeAdv.agents.find(a => a.node_id === "build")!;
	assert.equal(buildBefore.current_model, "test-provider/cheap");
	assert.equal(buildBefore.waiting_for_next_agent, true);
	assert.match(formatAgentStates(beforeAdv.agents, "graph"), /test-provider\/cheap 2\/3 · rung 1\/2, waiting for next agent/);

	// Drive attempts 2, 3 (m1), 4, 5 (m2).
	const expectedSequence = [
		{ attempt: 2, model: "test-provider/cheap", summary: "attempt 2 broke" },
		{ attempt: 3, model: "test-provider/cheap", summary: "attempt 3 broke" },
		{ attempt: 4, model: "test-provider/strong", summary: "attempt 4 broke" },
		{ attempt: 5, model: "test-provider/strong", summary: "attempt 5 broke" },
	];
	let prevInst = rootEntry.instance_id;
	const seenPrompts: string[] = [];
	for (const step of expectedSequence) {
		await f.service.statusWithCleanup(manifest.task_id);
		const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
		assert.equal(chain.length, step.attempt - 1);
		const rec = chain[chain.length - 1]!;
		assert.equal(rec.successor_model, step.model);

		const succCfgPath = join(manifest.session_dir, `${rec.successor_instance_id}.config.json`);
		assert.ok(existsSync(succCfgPath), `expected successor config ${succCfgPath}`);
		const w = workerFromConfig(t, succCfgPath, makeModelOverrides(step.model));
		await w.start();
		const res = await w.beforeStart(successionWake(manifest.session_dir, manifest.token, prevInst, rec.successor_instance_id, rec.successor_attempt_id, rec));
		const promptText = String((res as { message?: { content?: unknown } } | undefined)?.message?.content ?? "");
		seenPrompts.push(promptText);
		assert.match(promptText, /Earlier attempts on this node:/);
		assert.match(promptText, /Earlier changes remain in the checkout and may be rewritten/);

		await w.complete({ status: "failure", summary: step.summary });
		await w.shutdown("quit");
		markReadyExited(manifest.session_dir, rec.successor_instance_id);
		prevInst = rec.successor_instance_id;

		if (step.attempt < 5) {
			assert.equal(readFailFast(manifest.session_dir, manifest.task_id, manifest.token).record, undefined, `fail_fast must wait after attempt ${step.attempt}`);
			assert.equal(existsSync(ladderFinalPath(manifest.session_dir, rootEntry.instance_id)), false);
		}
	}

	// After attempt 5 fails, ladder finalizes, releases ownership + checkout hold, and triggers fail_fast.
	const finalStatus = await f.service.statusWithCleanup(manifest.task_id);
	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.ok(finalRec);
	assert.equal(finalRec.final_outcome, "failure");
	assert.equal(finalRec.last_attempt, 5);
	assert.equal(finalRec.last_model, "test-provider/strong");

	const buildFinal = finalStatus.agents.find(a => a.node_id === "build")!;
	assert.equal(buildFinal.execution, "failed");

	// fail_fast fired ONLY now.
	const ff = readFailFast(manifest.session_dir, manifest.task_id, manifest.token);
	assert.ok(ff.record);
	assert.equal(ff.record.cause.node_id, "build");

	// Checkout hold is released for disjoint/overlapping siblings!
	const leaseAfter = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		sessionDir: manifest.session_dir,
		runId: "other-run",
		nodeId: "other",
		instanceId: "other-2",
		attemptId: "other-2.1",
		mode: "exclusive",
		waitMs: 500,
	});
	leaseAfter.release();

	// Later prompt includes earlier attempts' reports.
	assert.match(seenPrompts[3]!, /attempt 1 broke/);
	assert.match(seenPrompts[3]!, /attempt 4 broke/);
});

test("partial uses up a try while retaining hold; last-try partial stands", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1, m2"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Partial climbs then stands on last try",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" },
			{ node_id: "next", persona: "helper", depends_on: ["build"], dependency_policy: "allow_partial", sub_task: "Consume partial" },
		],
	}, model);
	const rootEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;

	// Attempt 1 ends partial -> must retain hold and climb to m2.
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "partial", summary: "half done on cheap" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);

	const own1 = parseOwnershipRecord(readJson(ownershipPath(manifest.session_dir, rootEntry.instance_id)), {
		run_id: manifest.task_id,
		instance_id: rootEntry.instance_id,
		node_id: "build",
		persona_name: "climber",
	});
	assert.equal(own1.state, "admitted", "partial with tries left must keep ownership held");
	const gapLease = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		sessionDir: manifest.session_dir,
		runId: "other-run",
		nodeId: "other",
		instanceId: "other-1",
		attemptId: "other-1.1",
		mode: "exclusive",
		waitMs: 500,
	});
	gapLease.release();

	// Advance to rung 2 (m2) and finish partial -> last try partial stands and releases hold.
	await f.service.statusWithCleanup(manifest.task_id);
	const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain.length, 1);
	const rec = chain[0]!;
	assert.equal(rec.successor_model, "test-provider/strong");

	const w2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	await w2.complete({ status: "partial", summary: "usable partial on strong" });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, rec.successor_instance_id);

	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.ok(finalRec);
	assert.equal(finalRec.final_outcome, "partial");
	assert.equal(finalRec.last_partial_stands, true);
	assert.equal(finalRec.last_model, "test-provider/strong");

	const leaseAfter = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		sessionDir: manifest.session_dir,
		runId: "other-run",
		nodeId: "other",
		instanceId: "other-2",
		attemptId: "other-2.1",
		mode: "exclusive",
		waitMs: 500,
	});
	leaseAfter.release();
});

test("explicit max_total_attempts cuts ladder short and names the cap; real human-wait marker never spends a try", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x3, m2 x2"]);

	const manifest = await f.service.generate({
		topology: "chain",
		task: "Cap cuts ladder short",
		project_cwd: f.cwd,
		max_total_attempts: 2,
		agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
	}, model);
	const rootEntry = manifest.pane_manifest[0]!;

	// Finding 12: use the real durable `waiting_for_human_since` progress marker (no injected predicate).
	const progPath = join(manifest.session_dir, `${rootEntry.instance_id}.progress.json`);
	atomicJson(progPath, {
		token: manifest.token,
		state: "working",
		updated_at: Date.now(),
		waiting_for_human_since: Date.now(),
	});
	const waiting = collectLadderAttempts({
		sessionDir: manifest.session_dir,
		runId: manifest.task_id,
		nodeId: rootEntry.node_id,
		personaName: rootEntry.persona_name,
		rootInstanceId: rootEntry.instance_id,
		ladder: rootEntry.model_ladder!,
		hasReviewPlan: false,
		version: manifest.version,
	});
	assert.equal(waiting.waiting_for_human, true);
	assert.equal(waiting.pending, true);
	assert.equal(waiting.attempts.length, 0);

	// Attempt 1 fails -> climbs to attempt 2 (uses up cap of 2).
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "first try failed" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);

	await f.service.statusWithCleanup(manifest.task_id);
	const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain.length, 1);
	const rec = chain[0]!;

	// Attempt 2 fails -> cap reached, ladder finishes naming max_total_attempts.
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	await w2.complete({ status: "failure", summary: "second try failed" });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, rec.successor_instance_id);

	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.ok(finalRec);
	assert.equal(finalRec.final_outcome, "exhausted");
	assert.match(finalRec.reason, /max_total_attempts \(2 from request\)/);
	assert.equal(finalRec.capped_by, "max_total_attempts (2 from request)");
});

test("Finding 1 & 9: task timeout consumes a try, retains hold, does not cancel successor, and status shows strong model on last attempt", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Timeout climbs to strong",
		project_cwd: f.cwd,
		task_timeout_ms: 800,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "build" },
			{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "next" },
		],
	}, model);
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await sleep(1800);
	await w1.hooks.get("agent_settled")!({ aborted: true }, w1.context);
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, buildEntry.instance_id);

	await f.service.statusWithCleanup(manifest.task_id);
	const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id);
	assert.equal(chain.length, 1, "timeout must consume try 1 and commit rung 2");
	const rec = chain[0]!;
	assert.equal(rec.successor_model, "test-provider/strong");
	assert.equal(existsSync(ladderFinalPath(manifest.session_dir, buildEntry.instance_id)), false);

	// In warning_only without Risk lanes, checkout observation ends during the safely idle gap after timeout.
	const gapLease = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		sessionDir: manifest.session_dir,
		runId: "other-run",
		nodeId: "o",
		instanceId: "o-1",
		attemptId: "o-1.1",
		mode: "exclusive",
		waitMs: 500,
	});
	gapLease.release();

	// Rung 2 launches and is NOT cancelled by attempt 1's timeout record.
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();
	const res2 = await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	assert.ok(res2, "timeout cancel record on attempt 1 must not cancel rung 2");

	// Finding 9: while running the last attempt (remaining run budget == 0), status reports strong / rung 2.
	const liveStatus = f.service.status(manifest.task_id);
	const buildLive = liveStatus.agents.find(a => a.node_id === "build")!;
	assert.equal(buildLive.current_model, "test-provider/strong");
	assert.equal(buildLive.ladder_rung, 2);

	await w2.complete({ status: "success", summary: "recovered on strong" });
	await w2.shutdown("quit");
	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, buildEntry.instance_id);
	assert.equal(finalRec?.final_outcome, "success");
});

test("Finding 2 & 13: service.cancel during attempt 1 finalizes cancelled and releases checkout (run and node cancel)", async t => {
	for (const nodeOnly of [false, true]) {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: nodeOnly ? "Node cancel releases checkout" : "Run cancel releases checkout",
			project_cwd: f.cwd,
			agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "b" }],
		}, model);
		const buildEntry = manifest.pane_manifest[0]!;
		const b = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b.start();
		await b.beforeStart();
		const cancelPromise = f.service.cancel(manifest.task_id, {
			...(nodeOnly ? { node_id: "build" } : {}),
			reason: "operator cancelled",
			cwd: f.cwd,
		});
		await sleep(1200);
		await b.hooks.get("agent_settled")!({ aborted: true }, b.context);
		await b.shutdown("quit");
		await cancelPromise;

		await f.service.statusWithCleanup(manifest.task_id);
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, buildEntry.instance_id)?.final_outcome, "cancelled");
		const lease = await acquireCheckoutObservation({
			projectCwd: f.cwd,
			sessionDir: manifest.session_dir,
			runId: "other-run",
			nodeId: "o",
			instanceId: "o-1",
			attemptId: "o-1.1",
			mode: "exclusive",
			waitMs: 500,
		});
		lease.release();
	}
});

test("Finding 3: chain topology suppresses interim offer and delivers rung-2 winner to next step", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "chain",
		task: "Chain ladder handoff",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "b" },
			{ node_id: "next", persona: "plain", sub_task: "n" },
		],
	}, model);
	const buildEntry = manifest.pane_manifest[0]!;
	const nextEntry = manifest.pane_manifest[1]!;
	const b = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const n = workerFromConfig(t, join(manifest.session_dir, `${nextEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b.start();
	await n.start();
	await b.beforeStart();
	await b.complete({ status: "failure", summary: "interim failure" });
	await b.shutdown("quit");
	markReadyExited(manifest.session_dir, buildEntry.instance_id);

	// No interim offer must exist!
	assert.equal(existsSync(handoffOfferPath(manifest.session_dir, nextEntry.instance_id)), false);

	await f.service.statusWithCleanup(manifest.task_id);
	const rec = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id)[0]!;
	const sw = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await sw.start();
	await sw.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	assert.equal(sw.config.successor, nextEntry.instance_id);
	await sw.complete({ status: "success", summary: "CHAIN-WINNER" });
	await sw.shutdown("quit");

	const nextStart = await n.beforeStart(wakeFrom(sw, nextEntry.instance_id));
	assert.ok(nextStart, "chain follower must start after rung 2 wins");
	assert.match(JSON.stringify(nextStart), /CHAIN-WINNER/);
	await n.complete({ status: "success", summary: "next ok" });
	await n.shutdown("quit");

	const status = f.service.status(manifest.task_id);
	assert.equal(status.agents.find(a => a.node_id === "build")?.execution, "succeeded");
	assert.equal(status.agents.find(a => a.node_id === "next")?.execution, "succeeded");
});

test("Finding 4: join accepts rung-2 winner with zero rejections and clean status digest check", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Join consumes rung-2 winner",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "b" },
			{ node_id: "other", persona: "plain", sub_task: "o" },
			{ node_id: "join", persona: "plain", depends_on: ["build", "other"], sub_task: "j" },
		],
	}, model);
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const otherEntry = manifest.pane_manifest.find(e => e.node_id === "other")!;
	const joinEntry = manifest.pane_manifest.find(e => e.node_id === "join")!;

	const b = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const o = workerFromConfig(t, join(manifest.session_dir, `${otherEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const j = workerFromConfig(t, join(manifest.session_dir, `${joinEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b.start();
	await o.start();
	await j.start();
	await o.beforeStart();
	await o.complete({ status: "success", summary: "other ok" });
	await o.shutdown("quit");
	await b.beforeStart();
	await b.complete({ status: "failure", summary: "try 1 failed" });
	await b.shutdown("quit");
	markReadyExited(manifest.session_dir, buildEntry.instance_id);

	const firstWake = await j.beforeStart(wakeFrom(o, joinEntry.instance_id));
	assert.equal(firstWake, undefined, "join must wait until build rung 2 finishes");
	await f.service.statusWithCleanup(manifest.task_id);
	const rec = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id)[0]!;
	const sw = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await sw.start();
	await sw.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	await sw.complete({ status: "success", summary: "rung2 ok" });
	await sw.shutdown("quit");

	const jStart = await j.beforeStart(wakeFrom(sw, joinEntry.instance_id));
	assert.ok(jStart, "join must admit with rung-2 winner");
	const rejects = readdirSync(manifest.session_dir).filter(name => /reject/.test(name));
	assert.deepEqual(rejects, [], "join must record zero rejections");
	const live = f.service.status(manifest.task_id);
	assert.equal(live.agents.find(a => a.node_id === "join")?.execution, "running");
	assert.equal(live.agents.find(a => a.node_id === "join")?.error, undefined);
});

test("Findings 5, 6, 7: blocked upstream does not climb; pre-admission crash waits for deps; fresh agent gets upstream result", async t => {
	// Finding 5: blocked upstream finalizes as blocked, zero successions.
	const f5 = serviceFixture(t, ["helper"]);
	writePersona(f5.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f5.cwd, "plain", ["model: test-provider/helper"]);
	const m5 = await f5.service.generate({
		topology: "graph",
		task: "Upstream failure blocks ladder",
		project_cwd: f5.cwd,
		agents: [
			{ node_id: "up", persona: "plain", sub_task: "u" },
			{ node_id: "build", persona: "climber", depends_on: ["up"], sub_task: "b" },
		],
	}, model);
	const up5 = workerFromConfig(t, join(m5.session_dir, `${m5.pane_manifest[0]!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const b5 = workerFromConfig(t, join(m5.session_dir, `${m5.pane_manifest[1]!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await up5.start();
	await b5.start();
	await up5.beforeStart();
	await up5.complete({ status: "failure", summary: "upstream broke" });
	await up5.shutdown("quit");
	await sleep(1300);
	await b5.shutdown("quit");
	const s5 = await f5.service.statusWithCleanup(m5.task_id);
	assert.equal(readNodeSuccessions(m5.session_dir, m5.task_id, m5.pane_manifest[1]!.instance_id).length, 0);
	assert.equal(s5.agents.find(a => a.node_id === "build")?.execution, "blocked");

	// Finding 6: crash before admission does NOT bypass dependencies.
	const f6 = serviceFixture(t, ["helper"]);
	writePersona(f6.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f6.cwd, "plain", ["model: test-provider/helper"]);
	const m6 = await f6.service.generate({
		topology: "graph",
		task: "Crash before upstream finishes",
		project_cwd: f6.cwd,
		agents: [
			{ node_id: "up", persona: "plain", sub_task: "u" },
			{ node_id: "build", persona: "climber", depends_on: ["up"], sub_task: "b" },
		],
	}, model);
	const up6 = workerFromConfig(t, join(m6.session_dir, `${m6.pane_manifest[0]!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const b6 = workerFromConfig(t, join(m6.session_dir, `${m6.pane_manifest[1]!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await up6.start();
	await b6.start();
	await up6.beforeStart();
	await b6.shutdown("quit");
	markReadyExited(m6.session_dir, m6.pane_manifest[1]!.instance_id);
	await f6.service.statusWithCleanup(m6.task_id);
	assert.equal(readNodeSuccessions(m6.session_dir, m6.task_id, m6.pane_manifest[1]!.instance_id).length, 0);
	await up6.complete({ status: "failure", summary: "up broke later" });
	await up6.shutdown("quit");
	await f6.service.statusWithCleanup(m6.task_id);
	assert.equal(readNodeSuccessions(m6.session_dir, m6.task_id, m6.pane_manifest[1]!.instance_id).length, 0);
	assert.equal(readLadderFinal(m6.session_dir, m6.task_id, m6.pane_manifest[1]!.instance_id)?.final_outcome, "blocked");

	// Finding 7: fresh agent receives the upstream result.
	const f7 = serviceFixture(t, ["helper"]);
	writePersona(f7.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f7.cwd, "plain", ["model: test-provider/helper"]);
	const m7 = await f7.service.generate({
		topology: "graph",
		task: "Fresh agent keeps upstream result",
		project_cwd: f7.cwd,
		agents: [
			{ node_id: "up", persona: "plain", sub_task: "u" },
			{ node_id: "build", persona: "climber", depends_on: ["up"], sub_task: "b" },
		],
	}, model);
	const up7 = workerFromConfig(t, join(m7.session_dir, `${m7.pane_manifest[0]!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const b7 = workerFromConfig(t, join(m7.session_dir, `${m7.pane_manifest[1]!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await up7.start();
	await b7.start();
	await up7.beforeStart();
	await up7.complete({ status: "success", summary: "UPSTREAM-FINDING-42" });
	await b7.beforeStart(wakeFrom(up7, m7.pane_manifest[1]!.instance_id));
	await b7.complete({ status: "failure", summary: "try 1 failed" });
	await b7.shutdown("quit");
	markReadyExited(m7.session_dir, m7.pane_manifest[1]!.instance_id);
	await f7.service.statusWithCleanup(m7.task_id);
	const rec7 = readNodeSuccessions(m7.session_dir, m7.task_id, m7.pane_manifest[1]!.instance_id)[0]!;
	const sw7 = workerFromConfig(t, join(m7.session_dir, `${rec7.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await sw7.start();
	const res7 = await sw7.beforeStart(successionWake(m7.session_dir, m7.token, m7.pane_manifest[1]!.instance_id, rec7.successor_instance_id, rec7.successor_attempt_id, rec7));
	assert.match(JSON.stringify(res7), /UPSTREAM-FINDING-42/);
	await sw7.shutdown("quit");
});

test("Findings 8, 10, 11: dependent waits past timeout; cancel keeps uncertain hold; shared cap counts loop + ladder", async t => {
	// Finding 8: dependent does not time out while successor works past dependency_wait_timeout_ms.
	const f8 = serviceFixture(t, ["helper"]);
	writePersona(f8.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f8.cwd, "plain", ["model: test-provider/helper"]);
	const m8 = await f8.service.generate({
		topology: "graph",
		task: "Dependent waits through ladder",
		project_cwd: f8.cwd,
		dependency_wait_timeout_ms: 1500,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "b" },
			{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "n" },
		],
	}, model);
	const b8 = workerFromConfig(t, join(m8.session_dir, `${m8.pane_manifest[0]!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const n8 = workerFromConfig(t, join(m8.session_dir, `${m8.pane_manifest[1]!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b8.start();
	await n8.start();
	await b8.beforeStart();
	await b8.complete({ status: "failure", summary: "try 1 failed" });
	await b8.shutdown("quit");
	markReadyExited(m8.session_dir, m8.pane_manifest[0]!.instance_id);
	await f8.service.statusWithCleanup(m8.task_id);
	const rec8 = readNodeSuccessions(m8.session_dir, m8.task_id, m8.pane_manifest[0]!.instance_id)[0]!;
	const sw8 = workerFromConfig(t, join(m8.session_dir, `${rec8.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await sw8.start();
	await sw8.beforeStart(successionWake(m8.session_dir, m8.token, m8.pane_manifest[0]!.instance_id, rec8.successor_instance_id, rec8.successor_attempt_id, rec8));
	// Keep the successor actively working past dependency_wait_timeout_ms (idle hung successors time out under r3 Finding 3).
	for (let i = 0; i < 6; i++) {
		await sleep(450);
		await sw8.hooks.get("tool_execution_start")?.({ toolName: "read" }, sw8.context);
		await sw8.hooks.get("tool_execution_end")?.({ toolName: "read" }, sw8.context);
	}
	assert.equal(existsSync(dispositionPath(m8.session_dir, m8.pane_manifest[1]!.instance_id)), false);
	await sw8.shutdown("quit");
	await n8.shutdown("quit");

	// Finding 10: cancelling when a successor is uncertain keeps holds even when another ladder needs advancing.
	const f10 = serviceFixture(t, ["helper"]);
	writePersona(f10.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	const m10 = await f10.service.generate({
		topology: "graph",
		task: "Cancel keeps uncertain holds",
		project_cwd: f10.cwd,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "b" },
			{ node_id: "other", persona: "climber", write_paths: ["lib/**"], sub_task: "a" },
		],
	}, model);
	const build10 = m10.pane_manifest[0]!;
	const other10 = m10.pane_manifest[1]!;
	const b10 = workerFromConfig(t, join(m10.session_dir, `${build10.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b10.start();
	await b10.beforeStart();
	await b10.complete({ status: "failure", summary: "try 1 failed" });
	await b10.shutdown("quit");
	markReadyExited(m10.session_dir, build10.instance_id);
	await f10.service.statusWithCleanup(m10.task_id);
	const rec10 = readNodeSuccessions(m10.session_dir, m10.task_id, build10.instance_id)[0]!;
	updateNodeSuccession(m10.session_dir, m10.task_id, rec10.root_instance_id, rec10.sequence, () => ({ phase: "uncertain", error: "cannot prove stopped" }));
	const ownSuccFile = ownershipPath(m10.session_dir, rec10.successor_instance_id);
	atomicJson(ownSuccFile, {
		version: 1,
		identity: { run_id: m10.task_id, node_id: "build", persona_name: "climber", attempt_id: rec10.successor_attempt_id, instance_id: rec10.successor_instance_id },
		state: "admitted",
		write_paths: ["src/**"],
		read_paths: [],
		waiting_for: [],
		startup_seen: false,
		admitted_at: new Date().toISOString(),
	});
	const otherW = workerFromConfig(t, join(m10.session_dir, `${other10.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await otherW.start();
	await otherW.shutdown("quit");
	markReadyExited(m10.session_dir, other10.instance_id);
	await f10.service.cancel(m10.task_id, { reason: "operator cancel", cwd: f10.cwd });
	await f10.service.statusWithCleanup(m10.task_id);
	await advanceModelLadders(readJson(join(m10.session_dir, "manifest.json")));
	assert.equal(readLadderFinal(m10.session_dir, m10.task_id, build10.instance_id), undefined);
	assert.equal(readJson<{ state: string }>(ownershipPath(m10.session_dir, build10.instance_id)).state, "admitted");
	assert.equal(readJson<{ state: string }>(ownSuccFile).state, "admitted");

	// Finding 11: shared run-wide cap counts loop revisions and ladder successions together.
	const f11 = serviceFixture(t, ["helper"]);
	writePersona(f11.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f11.cwd, "plain", ["model: test-provider/helper"]);
	const m11 = await f11.service.generate({
		topology: "graph",
		task: "Shared cap across loop and ladder",
		project_cwd: f11.cwd,
		max_total_attempts: 5,
		agents: [
			{ node_id: "lad", persona: "climber", sub_task: "l" },
			{ node_id: "dev", persona: "plain", sub_task: "d" },
			{ node_id: "rev", persona: "plain", depends_on: ["dev"], sub_task: "r", decision: { on_reject: "dev", max_revisions: 1 } },
		],
	}, model);
	const plan = m11.review_plan!;
	const loop = plan.loops[0]!;
	assert.equal(runAttemptBudgetInfo(m11).remaining, 2);
	const reserved = await reserveRevision(m11.session_dir, m11.task_id, plan, loop, 2);
	assert.equal(reserved, undefined);
	assert.equal(runAttemptBudgetInfo(m11).remaining, 0);
});

test("dispatcher-finalized standing partial under shared cap publishes durable offer to dependent", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	const manifest = await f.service.generate({
		topology: "graph",
		task: "Standing partial under real cap",
		project_cwd: f.cwd,
		max_total_attempts: 2,
		agents: [
			{ node_id: "b", persona: "climber", sub_task: "b" },
			{ node_id: "next", persona: "plain", depends_on: ["b"], dependency_policy: "allow_partial", sub_task: "n" },
		],
	}, model);
	const bEntry = manifest.pane_manifest[0]!;
	const nEntry = manifest.pane_manifest[1]!;
	const b = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const n = workerFromConfig(t, join(manifest.session_dir, `${nEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b.start();
	await n.start();
	await b.beforeStart();
	await b.complete({ status: "partial", summary: "usable partial under cap" });
	await b.shutdown("quit");
	markReadyExited(manifest.session_dir, bEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);
	const finalB = readLadderFinal(manifest.session_dir, manifest.task_id, bEntry.instance_id);
	assert.equal(finalB?.final_outcome, "partial");
	assert.equal(finalB?.last_partial_stands, true);
	assert.match(finalB?.reason ?? "", /max_total_attempts \(2 from request\)/);
	assert.equal(existsSync(handoffOfferPath(manifest.session_dir, nEntry.instance_id, bEntry.instance_id)), true);
	const nStart = await n.beforeStart(wakeFrom(b, nEntry.instance_id));
	assert.ok(nStart, "dependent with allow_partial must run with standing partial result");
	assert.match(JSON.stringify(nStart), /usable partial under cap/);
});

test("Finding A: uncertain ladder does not defer single or join dependents past wait timeout", async t => {
	for (const joinMode of [false, true]) {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const agents = joinMode
			? [
				{ node_id: "build", persona: "climber", sub_task: "b" },
				{ node_id: "other", persona: "plain", sub_task: "o" },
				{ node_id: "next", persona: "plain", depends_on: ["build", "other"], sub_task: "n" },
			]
			: [
				{ node_id: "build", persona: "climber", sub_task: "b" },
				{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "n" },
			];
		const m = await f.service.generate({
			topology: "graph",
			task: `Uncertain ladder (${joinMode ? "join" : "single"})`,
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 1500,
			agents,
		}, model);
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const nEntry = m.pane_manifest.find(e => e.node_id === "next")!;
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const n = workerFromConfig(t, join(m.session_dir, `${nEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b.start();
		await n.start();
		if (joinMode) {
			const oEntry = m.pane_manifest.find(e => e.node_id === "other")!;
			const o = workerFromConfig(t, join(m.session_dir, `${oEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
			await o.start();
			await o.beforeStart();
			await o.complete({ status: "success", summary: "ok" });
			await o.shutdown("quit");
		}
		await b.beforeStart();
		await b.complete({ status: "failure", summary: "try 1 failed" });
		await b.shutdown("quit");
		markReadyExited(m.session_dir, bEntry.instance_id);
		await f.service.statusWithCleanup(m.task_id);
		const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
		updateNodeSuccession(m.session_dir, m.task_id, rec.root_instance_id, rec.sequence, () => ({ phase: "uncertain", error: "cannot prove stopped" }));
		await sleep(5000);
		await f.service.statusWithCleanup(m.task_id);
		const dispFile = dispositionPath(m.session_dir, nEntry.instance_id);
		assert.equal(existsSync(dispFile), true, `dependent must settle when ladder is uncertain (${joinMode ? "join" : "single"})`);
		assert.equal(readJson<{ state: string }>(dispFile).state, "needs_attention");
		await n.shutdown("quit");
	}
});

test("Finding B: operator node cancel after task timeout prevents climb for both soft settle and force_close", async t => {
	for (const forced of [false, true]) {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const m = await f.service.generate({
			topology: "graph",
			task: `Operator cancel after timeout (${forced ? "force" : "soft"})`,
			project_cwd: f.cwd,
			task_timeout_ms: 1000,
			cancel_grace_ms: 1500,
			agents: [{ node_id: "build", persona: "climber", sub_task: "b" }],
		}, model);
		const bEntry = m.pane_manifest[0]!;
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b.start();
		await b.beforeStart();
		await sleep(2200);
		await f.service.cancel(m.task_id, { reason: "operator stop", cwd: f.cwd, agents: ["build"] });
		if (forced) {
			await sleep(2200);
			b.vanish();
			await f.service.cancel(m.task_id, { reason: "operator stop", cwd: f.cwd, agents: ["build"], force_close: true });
		} else {
			await b.hooks.get("agent_settled")!({ aborted: true }, b.context);
			await b.shutdown("quit");
			markReadyExited(m.session_dir, bEntry.instance_id);
		}
		await f.service.statusWithCleanup(m.task_id);
		assert.equal(readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id).length, 0,
			`no successor may start after operator node cancel (${forced ? "force" : "soft"})`);
	}
});

test("Finding C: command node accepts rung-2 winner for both single predecessor and join", async t => {
	for (const joinMode of [false, true]) {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const agents = joinMode
			? [
				{ node_id: "build", persona: "climber", sub_task: "b" },
				{ node_id: "other", persona: "plain", sub_task: "o" },
				{ kind: "command" as const, node_id: "cmd", command: "/bin/true", depends_on: ["build", "other"] },
			]
			: [
				{ node_id: "build", persona: "climber", sub_task: "b" },
				{ kind: "command" as const, node_id: "cmd", command: "/bin/true", depends_on: ["build"] },
			];
		const m = await f.service.generate({
			topology: "graph",
			task: `Command after rung-2 win (${joinMode ? "join" : "single"})`,
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 5000,
			agents,
		}, model);
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const cEntry = m.pane_manifest.find(e => e.node_id === "cmd")!;
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const cmd = commandFromConfig(t, join(m.session_dir, `${cEntry.instance_id}.config.json`), { pollMs: 10 });
		await b.start();
		await cmd.start();
		if (joinMode) {
			const oEntry = m.pane_manifest.find(e => e.node_id === "other")!;
			const o = workerFromConfig(t, join(m.session_dir, `${oEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
			await o.start();
			await o.beforeStart();
			await o.complete({ status: "success", summary: "ok" });
			await o.shutdown("quit");
			await cmd.beforeStart(wakeFrom(o, cEntry.instance_id));
		}
		await b.beforeStart();
		await b.complete({ status: "failure", summary: "try 1 failed" });
		await b.shutdown("quit");
		markReadyExited(m.session_dir, bEntry.instance_id);
		await f.service.statusWithCleanup(m.task_id);
		const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
		const sw = workerFromConfig(t, join(m.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await sw.start();
		await sw.beforeStart(successionWake(m.session_dir, m.token, bEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
		await sw.complete({ status: "success", summary: "WINNER-CMD" });
		await cmd.beforeStart(wakeFrom(sw, cEntry.instance_id));
		await sleep(1500);
		const resFile = resultPath(m.session_dir, cEntry.instance_id);
		assert.equal(existsSync(resFile), true, `command node must run after rung-2 win (${joinMode ? "join" : "single"})`);
		assert.equal(readJson<{ result: { status: string } }>(resFile).result.status, "success");
		await sw.shutdown("quit");
		await cmd.shutdown("quit");
	}
});

test("Finding D: required checks on rung-2 winner pass admission and status evidence for single and join", async t => {
	for (const joinMode of [false, true]) {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const agents = joinMode
			? [
				{ node_id: "build", persona: "climber", required_checks: ["unit"], sub_task: "b" },
				{ node_id: "other", persona: "plain", sub_task: "o" },
				{ node_id: "next", persona: "plain", depends_on: ["build", "other"], sub_task: "n" },
			]
			: [
				{ node_id: "build", persona: "climber", required_checks: ["unit"], sub_task: "b" },
				{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "n" },
			];
		const m = await f.service.generate({
			topology: "graph",
			task: `Required checks on rung-2 win (${joinMode ? "join" : "single"})`,
			project_cwd: f.cwd,
			agents,
		}, model);
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const nEntry = m.pane_manifest.find(e => e.node_id === "next")!;
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const n = workerFromConfig(t, join(m.session_dir, `${nEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b.start();
		await n.start();
		if (joinMode) {
			const oEntry = m.pane_manifest.find(e => e.node_id === "other")!;
			const o = workerFromConfig(t, join(m.session_dir, `${oEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
			await o.start();
			await o.beforeStart();
			await o.complete({ status: "success", summary: "ok" });
			await o.shutdown("quit");
			await n.beforeStart(wakeFrom(o, nEntry.instance_id));
		}
		await b.beforeStart();
		await b.complete({ status: "failure", summary: "try 1 failed" });
		await b.shutdown("quit");
		markReadyExited(m.session_dir, bEntry.instance_id);
		await f.service.statusWithCleanup(m.task_id);
		const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
		const sw = workerFromConfig(t, join(m.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await sw.start();
		await sw.beforeStart(successionWake(m.session_dir, m.token, bEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
		await sw.verify({ action: "run", check_id: "unit", command: "true" });
		await sw.complete({ status: "success", summary: "WINNER-CHECKED" });
		const nStart = await n.beforeStart(wakeFrom(sw, nEntry.instance_id));
		assert.ok(nStart, `dependent must be admitted with verified rung-2 winner (${joinMode ? "join" : "single"})`);
		assert.match(JSON.stringify(nStart), /WINNER-CHECKED/);
		const status = f.service.status(m.task_id, undefined, { assessCheckout: true });
		const buildStatus = status.agents.find(a => a.node_id === "build")!;
		assert.deepEqual(buildStatus.evidence, [{ check: "unit", status: "passing" }]);
		await sw.shutdown("quit");
		await n.shutdown("quit");
	}
});

test("Finding E: unadmitted root crash with partial upstream under require_success blocks without climbing", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	const m = await f.service.generate({
		topology: "graph",
		task: "Unadmitted crash with partial upstream",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "up", persona: "plain", sub_task: "u" },
			{ node_id: "build", persona: "climber", depends_on: ["up"], sub_task: "b" },
		],
	}, model);
	const upEntry = m.pane_manifest.find(e => e.node_id === "up")!;
	const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
	const up = workerFromConfig(t, join(m.session_dir, `${upEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await up.start();
	await b.start();
	await up.beforeStart();
	await b.shutdown("quit");
	markReadyExited(m.session_dir, bEntry.instance_id);
	await up.complete({ status: "partial", summary: "only half" });
	await up.shutdown("quit");
	await f.service.statusWithCleanup(m.task_id);
	assert.equal(readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id).length, 0);
	assert.equal(readLadderFinal(m.session_dir, m.task_id, bEntry.instance_id)?.final_outcome, "blocked");
});

test("Finding F: grand-dependent, join two steps down, command dependent, and overlapping sibling defer while ladder can move", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	const m = await f.service.generate({
		topology: "graph",
		task: "Deep and sibling waits defer while ladder moves",
		project_cwd: f.cwd,
		dependency_wait_timeout_ms: 1500,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "b" },
			{ node_id: "up", persona: "plain", sub_task: "u" },
			{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "n" },
			{ node_id: "last", persona: "plain", depends_on: ["next"], sub_task: "z" },
			{ node_id: "joinlast", persona: "plain", depends_on: ["next", "up"], sub_task: "jl" },
			{ kind: "command", node_id: "cmd", command: "/bin/true", depends_on: ["build"] },
			{ kind: "command", node_id: "cmdjoin", command: "/bin/true", depends_on: ["build", "up"] },
			{ node_id: "sib", persona: "plain", depends_on: ["up"], write_paths: ["src/**"], sub_task: "s" },
		],
	}, model);
	const entry = (id: string) => m.pane_manifest.find(e => e.node_id === id)!;
	const b = workerFromConfig(t, join(m.session_dir, `${entry("build").instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const up = workerFromConfig(t, join(m.session_dir, `${entry("up").instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const next = workerFromConfig(t, join(m.session_dir, `${entry("next").instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const last = workerFromConfig(t, join(m.session_dir, `${entry("last").instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const joinlast = workerFromConfig(t, join(m.session_dir, `${entry("joinlast").instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const cmd = commandFromConfig(t, join(m.session_dir, `${entry("cmd").instance_id}.config.json`), { pollMs: 10 });
	const cmdjoin = commandFromConfig(t, join(m.session_dir, `${entry("cmdjoin").instance_id}.config.json`), { pollMs: 10 });
	const sib = workerFromConfig(t, join(m.session_dir, `${entry("sib").instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await Promise.all([b.start(), up.start(), next.start(), last.start(), joinlast.start(), cmd.start(), cmdjoin.start(), sib.start()]);
	await up.beforeStart();
	await up.complete({ status: "success", summary: "up ok" });
	await up.shutdown("quit");
	await b.beforeStart();
	await sib.beforeStart(wakeFrom(up, entry("sib").instance_id));
	await b.complete({ status: "failure", summary: "try 1 failed" });
	await b.shutdown("quit");
	markReadyExited(m.session_dir, entry("build").instance_id);
	await sleep(4200);
	for (const nodeId of ["next", "last", "joinlast", "cmd", "cmdjoin", "sib"]) {
		const dispFile = dispositionPath(m.session_dir, entry(nodeId).instance_id);
		assert.equal(existsSync(dispFile), false,
			`${nodeId} must defer while upstream or write-holding ladder can still move (got ${existsSync(dispFile) ? readFileSync(dispFile, "utf8") : ""})`);
	}
	await Promise.all([next.shutdown("quit"), last.shutdown("quit"), joinlast.shutdown("quit"), cmd.shutdown("quit"), cmdjoin.shutdown("quit"), sib.shutdown("quit")]);
});

test("Findings G, H, J: read_input returns rung-2 winner (attempt 1 reachable by attempt_id); cleanup ready; describeHandoff flags premature acceptance", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	const m = await f.service.generate({
		topology: "graph",
		task: "Winner read_input, cleanup readiness, and premature handoff check",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "b" },
			{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "n" },
		],
	}, model);
	const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
	const nEntry = m.pane_manifest.find(e => e.node_id === "next")!;
	const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const n = workerFromConfig(t, join(m.session_dir, `${nEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b.start();
	await n.start();
	await b.beforeStart();
	await b.complete({ status: "failure", summary: "INTERIM-FAIL" });
	await b.shutdown("quit");
	markReadyExited(m.session_dir, bEntry.instance_id);
	await f.service.statusWithCleanup(m.task_id);

	// Finding J: describeHandoff flags an acceptance written before the source ladder finishes.
	const prematureClaimFile = handoffClaimPath(m.session_dir, nEntry.instance_id);
	atomicJson(prematureClaimFile, {
		version: 1,
		run_id: m.task_id,
		state: "accepted",
		offer: "matched",
		handoff_id: "premature-handoff",
		input_digest: "0".repeat(64),
		accepted_at: new Date().toISOString(),
		source: { node_id: "build", instance_id: bEntry.instance_id, attempt_id: `${bEntry.instance_id}.1`, session_id: `session-${bEntry.instance_id}` },
		destination: { node_id: "next", instance_id: nEntry.instance_id, attempt_id: `${nEntry.instance_id}.1` },
	});
	const view = describeHandoff(m.session_dir, bEntry.instance_id, nEntry.instance_id, { run_id: m.task_id, version: m.version });
	assert.ok(view?.problems.some(p => p.includes("before the source model ladder finished")),
		`expected premature-ladder warning, got ${JSON.stringify(view?.problems)}`);
	rmSync(prematureClaimFile, { force: true });

	// Complete on rung 2.
	const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
	const sw = workerFromConfig(t, join(m.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await sw.start();
	await sw.beforeStart(successionWake(m.session_dir, m.token, bEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	await sw.complete({ status: "success", summary: "WINNER-READ" });
	await n.beforeStart(wakeFrom(sw, nEntry.instance_id));

	// Finding G: read_input without attempt_id returns winner; explicit attempt_id returns attempt 1.
	const winnerInput = await n.readInput({ kind: "result", node_id: "build" });
	assert.match(winnerInput.content[0]!.text, /WINNER-READ/);
	assert.doesNotMatch(winnerInput.content[0]!.text, /INTERIM-FAIL/);
	const firstAttemptInput = await n.readInput({ kind: "result", node_id: "build", attempt_id: `${bEntry.instance_id}.1` });
	assert.match(firstAttemptInput.content[0]!.text, /INTERIM-FAIL/);

	// Finding H: automatic cleanup becomes ready after rung-2 win and exit.
	await n.complete({ status: "success", summary: "next done" });
	await sw.shutdown("quit");
	await n.shutdown("quit");
	markReadyExited(m.session_dir, rec.successor_instance_id);
	markReadyExited(m.session_dir, nEntry.instance_id);
	const finalStatus = await f.service.statusWithCleanup(m.task_id);
	assert.equal(finalStatus.cleanup_wait_reason, undefined,
		`automatic cleanup must not be blocked after rung-2 win, got ${finalStatus.cleanup_wait_reason}`);
});

test("r3 Finding 1: run mixing a ladder node and a delegate node launches at LADDER_VERSION and consumes rung-2 winner", async t => {
	const prevDelegate = process.env.PI_BOOTSTRAP_TEST_DELEGATE;
	const prevPath = process.env.PATH;
	t.after(() => {
		if (prevDelegate === undefined) delete process.env.PI_BOOTSTRAP_TEST_DELEGATE;
		else process.env.PI_BOOTSTRAP_TEST_DELEGATE = prevDelegate;
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
	});
	const succOk = JSON.stringify({
		type: "result", subtype: "success", summary: "delegate finished",
		session_id: "stub-1", cli_version: "0.1", usage: { input_tokens: 4, output_tokens: 2 },
	});
	for (const joinMode of [false, true]) {
		const f = serviceFixture(t, ["helper"], { delegateHarness: true });
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const agents = joinMode
			? [
				{ node_id: "build", persona: "climber", sub_task: "b" },
				{ node_id: "other", persona: "plain", sub_task: "o" },
				{ kind: "delegate" as const, node_id: "dg", sub_task: "consume", delegate: { harness: "claude" as const }, depends_on: ["build", "other"] },
			]
			: [
				{ node_id: "build", persona: "climber", sub_task: "b" },
				{ kind: "delegate" as const, node_id: "dg", sub_task: "consume", delegate: { harness: "claude" as const }, depends_on: ["build"] },
			];
		const m = await f.service.generate({
			topology: "graph",
			task: `Ladder + delegate (${joinMode ? "join" : "single"})`,
			project_cwd: f.cwd,
			ready_timeout_ms: 8000,
			agents,
		}, model);
		assert.equal(m.status, "applied");
		assert.equal(m.version, LADDER_VERSION);
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const dEntry = m.pane_manifest.find(e => e.node_id === "dg")!;
		// Stop the detached delegate runner launched by generate() and drive it in-process.
		const spawnedPid = readJson<{ pid: number }>(readyPath(m.session_dir, dEntry.instance_id)).pid;
		if (spawnedPid !== process.pid) {
			try { process.kill(spawnedPid, "SIGKILL"); } catch { /* already exited */ }
		}
		await sleep(150);
		atomicJson(join(f.root, "bin", "script.json"), { sessionDir: m.session_dir, lines: [succOk], exitCode: 0 });
		atomicJson(join(f.cwd, "script.json"), { sessionDir: m.session_dir, lines: [succOk], exitCode: 0 });
		process.env.PI_BOOTSTRAP_TEST_DELEGATE = "1";
		process.env.PATH = `${join(f.root, "bin")}:${prevPath ?? ""}`;
		const dg = createNodeRunnerDriver(join(m.session_dir, `${dEntry.instance_id}.config.json`), { skipComsServer: true, pollMs: 20 });
		t.after(() => dg.shutdown("reload"));
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b.start();
		await dg.start();
		if (joinMode) {
			const oEntry = m.pane_manifest.find(e => e.node_id === "other")!;
			const o = workerFromConfig(t, join(m.session_dir, `${oEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
			await o.start();
			await o.beforeStart();
			await o.complete({ status: "success", summary: "ok" });
			await o.shutdown("quit");
			await dg.beforeStart(wakeFrom(o, dEntry.instance_id));
		}
		await b.beforeStart();
		await b.complete({ status: "failure", summary: "try 1 failed" });
		await b.shutdown("quit");
		markReadyExited(m.session_dir, bEntry.instance_id);
		await f.service.statusWithCleanup(m.task_id);
		const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
		const sw = workerFromConfig(t, join(m.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await sw.start();
		await sw.beforeStart(successionWake(m.session_dir, m.token, bEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
		await sw.complete({ status: "success", summary: "WINNER-DELEGATE" });
		await dg.beforeStart(wakeFrom(sw, dEntry.instance_id));
		await sleep(2500);
		const resFile = resultPath(m.session_dir, dEntry.instance_id);
		assert.equal(existsSync(resFile), true, `delegate must succeed after rung-2 win (${joinMode ? "join" : "single"})`);
		assert.equal(readJson<{ result: { status: string } }>(resFile).result.status, "success");
		const prompts = [f.cwd, join(f.root, "bin")].flatMap(dir =>
			readdirSync(dir).filter(name => /prompt/.test(name)).map(name => readFileSync(join(dir, name), "utf8")),
		);
		assert.ok(prompts.some(p => p.includes(`${rec.successor_instance_id}.result`) && !p.includes(`${bEntry.instance_id}.result`)),
			"delegate prompt must reference winner result file, not failed root result file");
		await sw.shutdown("quit");
		await dg.shutdown("quit");
	}
});

test("r3 Finding 2: third step of a chain defers while an earlier ladder waits for its next agent", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	const m = await f.service.generate({
		topology: "chain",
		task: "Three-step chain with ladder",
		project_cwd: f.cwd,
		dependency_wait_timeout_ms: 1500,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "b" },
			{ node_id: "next", persona: "plain", sub_task: "n" },
			{ node_id: "last", persona: "plain", sub_task: "z" },
		],
	}, model);
	const [bEntry, nEntry, lEntry] = m.pane_manifest;
	const b = workerFromConfig(t, join(m.session_dir, `${bEntry!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const n = workerFromConfig(t, join(m.session_dir, `${nEntry!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const l = workerFromConfig(t, join(m.session_dir, `${lEntry!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await Promise.all([b.start(), n.start(), l.start()]);
	await b.beforeStart();
	await b.complete({ status: "failure", summary: "try 1 failed" });
	await b.shutdown("quit");
	markReadyExited(m.session_dir, bEntry!.instance_id);
	await sleep(4500);
	assert.equal(existsSync(dispositionPath(m.session_dir, nEntry!.instance_id)), false, "next step must defer while ladder waits for dispatcher");
	assert.equal(existsSync(dispositionPath(m.session_dir, lEntry!.instance_id)), false, "third step must defer while earlier ladder waits for dispatcher");
	await Promise.all([n.shutdown("quit"), l.shutdown("quit")]);
});

test("r3 Finding 3: hung ladder agent (attempt 1 or last) and unadmitted root with vanished upstream settle as needs_attention", async t => {
	// Case 1: hung attempt 1 -> direct dependent times out as needs_attention.
	{
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const m = await f.service.generate({
			topology: "graph",
			task: "Hung ladder attempt 1",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 1500,
			agents: [
				{ node_id: "build", persona: "climber", sub_task: "b" },
				{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "n" },
			],
		}, model);
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const nEntry = m.pane_manifest.find(e => e.node_id === "next")!;
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const n = workerFromConfig(t, join(m.session_dir, `${nEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b.start();
		await n.start();
		await b.beforeStart();
		await sleep(4500);
		const dispFile = dispositionPath(m.session_dir, nEntry.instance_id);
		assert.equal(existsSync(dispFile), true, "dependent must not wait forever on hung ladder attempt 1");
		assert.equal(readJson<{ state: string }>(dispFile).state, "needs_attention");
		await b.shutdown("quit");
		await n.shutdown("quit");
	}
	// Case 2: hung last attempt (admitted successor) -> join dependent times out as needs_attention.
	{
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const m = await f.service.generate({
			topology: "graph",
			task: "Hung ladder last attempt with join",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 1500,
			agents: [
				{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "b" },
				{ node_id: "other", persona: "plain", sub_task: "o" },
				{ node_id: "j", persona: "plain", depends_on: ["build", "other"], sub_task: "j" },
			],
		}, model);
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const oEntry = m.pane_manifest.find(e => e.node_id === "other")!;
		const jEntry = m.pane_manifest.find(e => e.node_id === "j")!;
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const o = workerFromConfig(t, join(m.session_dir, `${oEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		const j = workerFromConfig(t, join(m.session_dir, `${jEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await Promise.all([b.start(), o.start(), j.start()]);
		await o.beforeStart();
		await o.complete({ status: "success", summary: "o" });
		await o.shutdown("quit");
		await b.beforeStart();
		await b.complete({ status: "failure", summary: "try 1 failed" });
		await b.shutdown("quit");
		markReadyExited(m.session_dir, bEntry.instance_id);
		await f.service.statusWithCleanup(m.task_id);
		const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
		const sw = workerFromConfig(t, join(m.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await sw.start();
		await sw.beforeStart(successionWake(m.session_dir, m.token, bEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
		await sleep(4500);
		const dispFile = dispositionPath(m.session_dir, jEntry.instance_id);
		assert.equal(existsSync(dispFile), true, "join dependent must not wait forever on hung ladder successor");
		assert.equal(readJson<{ state: string }>(dispFile).state, "needs_attention");
		await sw.shutdown("quit");
		await j.shutdown("quit");
	}
	// Case 3: unadmitted root crash whose upstream vanished without a result -> both ladder and dependent settle as needs_attention.
	{
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const m = await f.service.generate({
			topology: "graph",
			task: "Unadmitted root with vanished upstream",
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: 1500,
			agents: [
				{ node_id: "up", persona: "plain", sub_task: "u" },
				{ node_id: "build", persona: "climber", depends_on: ["up"], sub_task: "b" },
				{ node_id: "next", persona: "plain", depends_on: ["build"], sub_task: "n" },
			],
		}, model);
		const uEntry = m.pane_manifest.find(e => e.node_id === "up")!;
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const nEntry = m.pane_manifest.find(e => e.node_id === "next")!;
		const u = workerFromConfig(t, join(m.session_dir, `${uEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const n = workerFromConfig(t, join(m.session_dir, `${nEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await Promise.all([u.start(), b.start(), n.start()]);
		await u.beforeStart();
		await b.shutdown("quit");
		markReadyExited(m.session_dir, bEntry.instance_id);
		u.vanish();
		for (let i = 0; i < 6; i++) {
			await sleep(800);
			await f.service.statusWithCleanup(m.task_id);
		}
		assert.equal(readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id).length, 0);
		assert.equal(readJson<{ state: string }>(dispositionPath(m.session_dir, bEntry.instance_id)).state, "needs_attention");
		assert.equal(readJson<{ state: string }>(dispositionPath(m.session_dir, nEntry.instance_id)).state, "needs_attention");
		await n.shutdown("quit");
	}
});

test("r4 table: shared wait evaluator agrees across graph, chain, and join for agent and command dependents", async t => {
	const WAIT_MS = 1000;
	const topologies = ["graph", "chain", "join"] as const;
	const dependents = ["agent", "command"] as const;
	const situations = [
		{ name: "working_second_agent", expect: "wait" as const, checkPlain: true },
		{ name: "slow_launch", expect: "wait" as const, checkPlain: false },
		{ name: "closed_dispatcher_then_climb", expect: "wait" as const, checkPlain: false },
		{ name: "ready_never_starts", expect: "timeout" as const, checkPlain: true },
		{ name: "hung_running_agent", expect: "timeout" as const, checkPlain: true },
		{ name: "stopped_for_attention", expect: "timeout" as const, checkPlain: false },
	] as const;

	const runCase = async (
		topology: typeof topologies[number],
		dependent: typeof dependents[number],
		situation: typeof situations[number]["name"],
		plain: boolean,
	): Promise<"wait" | "timeout"> => {
		const f = serviceFixture(t, ["helper"], situation === "slow_launch" ? { slowSuccessorLaunchMs: 1400 } : {});
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const buildPersona = plain ? "plain" : "climber";
		const depNode = dependent === "command"
			? {
				kind: "command" as const,
				node_id: "next",
				command: "/bin/true",
				...(topology === "graph" ? { depends_on: ["build"] } : topology === "join" ? { depends_on: ["build", "other"] } : {}),
			}
			: {
				node_id: "next",
				persona: "plain",
				...(topology === "graph" ? { depends_on: ["build"] } : topology === "join" ? { depends_on: ["build", "other"] } : {}),
				sub_task: "n",
			};
		const agents = [
			{ node_id: "build", persona: buildPersona, write_paths: ["src/**"], sub_task: "b" },
			...(topology === "join" ? [{ node_id: "other", persona: "plain", sub_task: "o" }] : []),
			depNode,
		];
		const m = await f.service.generate({
			topology: topology === "chain" ? "chain" : "graph",
			task: `wait-table ${topology} ${dependent} ${situation} ${plain ? "plain" : "ladder"}`,
			project_cwd: f.cwd,
			dependency_wait_timeout_ms: WAIT_MS,
			agents,
		}, model);
		const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
		const nEntry = m.pane_manifest.find(e => e.node_id === "next")!;
		const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides(plain ? "test-provider/helper" : "test-provider/cheap"));
		const next = dependent === "command"
			? commandFromConfig(t, join(m.session_dir, `${nEntry.instance_id}.config.json`), { pollMs: 10 })
			: workerFromConfig(t, join(m.session_dir, `${nEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		const disposers: Array<() => Promise<unknown>> = [() => next.shutdown("quit")];
		try {
			await b.start();
			await next.start();
			if (topology === "join") {
				const oEntry = m.pane_manifest.find(e => e.node_id === "other")!;
				const o = workerFromConfig(t, join(m.session_dir, `${oEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
				await o.start();
				await o.beforeStart();
				await o.complete({ status: "success", summary: "ok" });
				await o.shutdown("quit");
			}
			const keepBusy = async (w: ReturnType<typeof workerFromConfig>, ms: number) => {
				const end = Date.now() + ms;
				while (Date.now() < end) {
					await w.hooks.get("tool_execution_start")?.({ toolName: "read" }, w.context);
					await w.hooks.get("tool_execution_end")?.({ toolName: "read" }, w.context);
					await sleep(300);
				}
			};
			const failFirst = async () => {
				await b.beforeStart();
				await b.complete({ status: "failure", summary: "try 1 failed" });
				await b.shutdown("quit");
				markReadyExited(m.session_dir, bEntry.instance_id);
			};
			const startSecond = async () => {
				const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
				const sw = workerFromConfig(t, join(m.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
				await sw.start();
				disposers.push(() => sw.shutdown("quit"));
				await sw.beforeStart(successionWake(m.session_dir, m.token, bEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
				return sw;
			};

			if (situation === "working_second_agent") {
				if (plain) {
					await b.beforeStart();
					await keepBusy(b, 2600);
					disposers.push(() => b.shutdown("quit"));
				} else {
					await failFirst();
					await f.service.statusWithCleanup(m.task_id);
					const sw = await startSecond();
					await keepBusy(sw, 2600);
				}
			} else if (situation === "slow_launch") {
				await b.beforeStart();
				await keepBusy(b, 1400);
				await b.complete({ status: "failure", summary: "try 1 failed" });
				await b.shutdown("quit");
				markReadyExited(m.session_dir, bEntry.instance_id);
				await f.service.statusWithCleanup(m.task_id);
				const sw = await startSecond();
				await keepBusy(sw, 1200);
			} else if (situation === "closed_dispatcher_then_climb") {
				await failFirst();
				await sleep(2400);
				assert.equal(existsSync(dispositionPath(m.session_dir, nEntry.instance_id)), false,
					`${topology}/${dependent}: must defer while dispatcher is closed`);
				await f.service.statusWithCleanup(m.task_id);
				const sw = await startSecond();
				await sleep(500);
				assert.equal(sw.config.instance_id.endsWith("-s2"), true);
			} else if (situation === "ready_never_starts") {
				if (!plain) {
					await failFirst();
					await f.service.statusWithCleanup(m.task_id);
				} else {
					disposers.push(() => b.shutdown("quit"));
				}
				for (let i = 0; i < 4; i++) {
					await sleep(900);
					await f.service.statusWithCleanup(m.task_id);
				}
			} else if (situation === "hung_running_agent") {
				if (plain) {
					await b.beforeStart();
					disposers.push(() => b.shutdown("quit"));
				} else {
					await failFirst();
					await f.service.statusWithCleanup(m.task_id);
					await startSecond();
				}
				await sleep(3400);
			} else if (situation === "stopped_for_attention") {
				await failFirst();
				await f.service.statusWithCleanup(m.task_id);
				const rec = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id)[0]!;
				updateNodeSuccession(m.session_dir, m.task_id, rec.root_instance_id, rec.sequence, () => ({ phase: "uncertain", error: "cannot prove stopped" }));
				await sleep(3400);
			}

			const dispFile = dispositionPath(m.session_dir, nEntry.instance_id);
			if (!existsSync(dispFile)) return "wait";
			assert.equal(readJson<{ state: string }>(dispFile).state, "needs_attention");
			return "timeout";
		} finally {
			for (const dispose of disposers) await dispose().catch(() => undefined);
		}
	};

	const jobs: Array<{ label: string; run: () => Promise<void> }> = [];
	for (const topology of topologies) {
		for (const dependent of dependents) {
			for (const sit of situations) {
				jobs.push({
					label: `${topology}/${dependent}/${sit.name}`,
					run: async () => {
						const got = await runCase(topology, dependent, sit.name, false);
						assert.equal(got, sit.expect, `${topology}/${dependent}/${sit.name} expected ${sit.expect}, got ${got}`);
						if (sit.checkPlain) {
							const plainGot = await runCase(topology, dependent, sit.name, true);
							assert.equal(plainGot, got, `${topology}/${dependent}/${sit.name} ladder (${got}) must match plain (${plainGot})`);
						}
					},
				});
			}
		}
	}
	// Run in small parallel batches so all 36 matrix + plain control runs finish quickly without load flakes.
	for (let i = 0; i < jobs.length; i += 6) {
		await Promise.all(jobs.slice(i, i + 6).map(job => job.run()));
	}
});

test("r4 Finding 3: unadmitted root uses own start evidence (not ownership) across write_paths, single/join, and upstream outcomes", async t => {
	const outcomes = ["running", "failure", "partial", "success", "gone"] as const;
	const cases: Array<() => Promise<void>> = [];
	for (const writePaths of [false, true]) {
		for (const joinMode of [false, true]) {
			for (const outcome of outcomes) {
				cases.push(async () => {
					const f = serviceFixture(t, ["helper"]);
					writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
					writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
					const agents = [
						{ node_id: "up", persona: "plain", sub_task: "u" },
						...(joinMode ? [{ node_id: "other", persona: "plain", sub_task: "o" }] : []),
						{
							node_id: "build",
							persona: "climber",
							depends_on: joinMode ? ["up", "other"] : ["up"],
							...(writePaths ? { write_paths: ["src/**"] } : {}),
							sub_task: "b",
						},
					];
					const m = await f.service.generate({
						topology: "graph",
						task: `r4-f3 wp=${writePaths} join=${joinMode} out=${outcome}`,
						project_cwd: f.cwd,
						agents,
					}, model);
					const uEntry = m.pane_manifest.find(e => e.node_id === "up")!;
					const bEntry = m.pane_manifest.find(e => e.node_id === "build")!;
					const u = workerFromConfig(t, join(m.session_dir, `${uEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
					const b = workerFromConfig(t, join(m.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
					await u.start();
					await b.start();
					if (joinMode) {
						const oEntry = m.pane_manifest.find(e => e.node_id === "other")!;
						const o = workerFromConfig(t, join(m.session_dir, `${oEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
						await o.start();
						await o.beforeStart();
						await o.complete({ status: "success", summary: "o ok" });
						await o.shutdown("quit");
					}
					await u.beforeStart();
					await b.shutdown("quit");
					markReadyExited(m.session_dir, bEntry.instance_id);
					await f.service.statusWithCleanup(m.task_id);
					const label = `wp=${writePaths} join=${joinMode} out=${outcome}`;
					assert.equal(readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id).length, 0,
						`${label}: must not commit successor while upstream is still running`);

					if (outcome === "running") {
						await u.shutdown("quit");
						return;
					}
					if (outcome === "gone") {
						u.vanish();
						markReadyExited(m.session_dir, uEntry.instance_id);
						await f.service.statusWithCleanup(m.task_id);
						assert.equal(readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id).length, 0, label);
						assert.equal(readJson<{ state: string }>(dispositionPath(m.session_dir, bEntry.instance_id)).state, "needs_attention", label);
						return;
					}
					await u.complete({ status: outcome, summary: `UP-${outcome}` });
					await u.shutdown("quit");
					await f.service.statusWithCleanup(m.task_id);
					if (outcome === "success") {
						const chain = readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id);
						assert.equal(chain.length, 1, `${label}: must commit successor once upstream succeeds`);
						const rec = chain[0]!;
						const sw = workerFromConfig(t, join(m.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
						await sw.start();
						const started = await sw.beforeStart(successionWake(m.session_dir, m.token, bEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
						assert.match(JSON.stringify(started ?? null), /UP-success/, `${label}: successor must receive upstream result`);
						await sw.shutdown("quit");
					} else {
						assert.equal(readNodeSuccessions(m.session_dir, m.task_id, bEntry.instance_id).length, 0,
							`${label}: must not climb when upstream ended ${outcome}`);
						assert.equal(readLadderFinal(m.session_dir, m.task_id, bEntry.instance_id)?.final_outcome, "blocked", label);
					}
				});
			}
		}
	}
	await Promise.all(cases.map(run => run()));
});

const assistantError = (errorMessage: string) => ({ role: "assistant", stopReason: "error", errorMessage });

test("unreachable rungs (connection, auth, quota) skip remaining tries without counting as unsuccessful and show unavailable in status and report", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/local" },
			m2: { model: "test-provider/authbad" },
			m3: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x3, m2 x2, m3 x1"]);
	writePersona(f.cwd, "consumer", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Skip unreachable rungs and finish on rung 3",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" },
			{ node_id: "next", persona: "consumer", depends_on: ["build"], sub_task: "Consume build" },
		],
	}, model);

	const rootEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const nextEntry = manifest.pane_manifest.find(e => e.node_id === "next")!;

	// Attempt 1 (m1 try 1): ordinary failure consumes 1 try on rung 1.
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/local"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "m1 logic bug" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	// Attempt 2 (m1 try 2): connection error skips try 3 on m1 and moves straight to m2.
	const chain1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain1.length, 1);
	const r1 = chain1[0]!;
	assert.equal(r1.successor_model, "test-provider/local");
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${r1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/local"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, r1.successor_instance_id, r1.successor_attempt_id, r1));
	await w2.hooks.get("agent_end")!({ messages: [assistantError("Connection error.: connect ECONNREFUSED 127.0.0.1:1234")] });
	await w2.hooks.get("agent_settled")!({ aborted: false });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, r1.successor_instance_id);

	// Passive status before advancing shows rung 1 skipped as unavailable and waiting for m2.
	const stAfterConn = f.service.status(manifest.task_id);
	const buildAfterConn = stAfterConn.agents.find(a => a.node_id === "build")!;
	assert.equal(buildAfterConn.current_model, "test-provider/authbad");
	assert.equal(buildAfterConn.ladder_rung, 2);
	assert.equal(buildAfterConn.ladder_try, 1);
	assert.equal(buildAfterConn.waiting_for_next_agent, true);
	assert.match(formatAgentStates(stAfterConn.agents, "graph"), /skipped as unavailable: rung 1 \(test-provider\/local: connection\)/);

	// Unreachable attempt is NOT counted as an unsuccessful try on rung 1 (still only attempt 1).
	const collectedMid = collectLadderAttempts({
		sessionDir: manifest.session_dir,
		runId: manifest.task_id,
		nodeId: "build",
		personaName: "climber",
		rootInstanceId: rootEntry.instance_id,
		ladder: rootEntry.model_ladder!,
		hasReviewPlan: false,
		version: manifest.version,
	});
	assert.equal(collectedMid.attempts.filter(a => a.rung_index === 0 && a.outcome === "unsuccessful").length, 1);
	assert.equal(collectedMid.attempts.filter(a => a.rung_index === 0 && a.outcome === "unreachable").length, 1);

	await f.service.statusWithCleanup(manifest.task_id);
	const chain2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain2.length, 2);
	const r2 = chain2[1]!;
	assert.equal(r2.successor_model, "test-provider/authbad");

	// Attempt 3 (m2 try 1): authentication error at launch skips try 2 on m2 and moves straight to m3.
	const w3 = workerFromConfig(t, join(manifest.session_dir, `${r2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/authbad"));
	await w3.start();
	const wake3 = await w3.beforeStart(successionWake(manifest.session_dir, manifest.token, r1.successor_instance_id, r2.successor_instance_id, r2.successor_attempt_id, r2));
	const prompt3 = String((wake3 as { message?: { content?: unknown } } | undefined)?.message?.content ?? "");
	assert.match(prompt3, /unavailable — skipped as unreachable \(connection\)/);
	await w3.hooks.get("agent_end")!({ messages: [assistantError('401: {"message":"Invalid key test-secret-xyz","code":"invalid_api_key"}')] });
	await w3.hooks.get("agent_settled")!({ aborted: false });
	await w3.shutdown("quit");
	markReadyExited(manifest.session_dir, r2.successor_instance_id);

	await f.service.statusWithCleanup(manifest.task_id);
	const chain3 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain3.length, 3);
	const r3 = chain3[2]!;
	assert.equal(r3.successor_model, "test-provider/strong");

	// Attempt 4 (m3 try 1): succeeds.
	const w4 = workerFromConfig(t, join(manifest.session_dir, `${r3.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w4.start();
	const wake4 = await w4.beforeStart(successionWake(manifest.session_dir, manifest.token, r2.successor_instance_id, r3.successor_instance_id, r3.successor_attempt_id, r3));
	const prompt4 = String((wake4 as { message?: { content?: unknown } } | undefined)?.message?.content ?? "");
	assert.match(prompt4, /unavailable — skipped as unreachable \(authentication\)/);
	assert.doesNotMatch(prompt4, /test-secret-xyz/);
	await w4.complete({ status: "success", summary: "built on strong model" });
	await w4.shutdown("quit");
	markReadyExited(manifest.session_dir, r3.successor_instance_id);

	// Downstream consumes the winning rung 3 result.
	const wNext = workerFromConfig(t, join(manifest.session_dir, `${nextEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await wNext.start();
	await wNext.beforeStart(wakeFrom(w4, nextEntry.instance_id));
	await wNext.complete({ status: "success", summary: "consumed" });
	await wNext.shutdown("quit");

	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(finalRec?.final_outcome, "success");
	assert.equal(finalRec?.ended_unreachable, undefined);

	const finalStatus = await f.service.statusWithCleanup(manifest.task_id);
	const statusText = formatAgentStates(finalStatus.agents, "graph");
	assert.match(statusText, /skipped as unavailable: rung 1 \(test-provider\/local: connection\), rung 2 \(test-provider\/authbad: authentication\)/);
	assert.doesNotMatch(statusText, /test-secret-xyz/);

	const report = await f.service.report(manifest.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const buildReport = report.results.find(r => r.node_id === "build")!;
	assert.deepEqual(buildReport.skipped_ladder_rungs, [
		{ rung: 1, model: "test-provider/local", cause: "connection" },
		{ rung: 2, model: "test-provider/authbad", cause: "authentication" },
	]);
	assert.match(formatReportDigest(report.results), /skipped as unavailable: rung 1 \(test-provider\/local\) — Could not connect to the model provider, rung 2 \(test-provider\/authbad\) — Model provider authentication failed/);
	assert.match(readFileSync(report.report_md!, "utf8"), /Skipped rungs \(model unavailable\): rung 1 \(test-provider\/local\) — Could not connect to the model provider, rung 2 \(test-provider\/authbad\) — Model provider authentication failed/);
	assert.doesNotMatch(readFileSync(report.report_md!, "utf8"), /test-secret-xyz/);
});

test("non-unreachable and unclear provider errors consume a try as usual instead of skipping the rung", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x2, m2 x1"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Do not skip on overflow or unclear errors",
		project_cwd: f.cwd,
		agents: [{ node_id: "build", persona: "climber", sub_task: "Build feature" }],
	}, model);
	const rootEntry = manifest.pane_manifest[0]!;

	// Attempt 1: context overflow (must NOT skip try 2 on m1).
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.hooks.get("agent_end")!({ messages: [assistantError('400: {"code":"context_length_exceeded","message":"quota exceeded"}')] });
	await w1.hooks.get("agent_settled")!({ aborted: false });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	const chain1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain1.length, 1);
	assert.equal(chain1[0]!.successor_model, "test-provider/cheap", "context overflow must use a try on the same rung");

	// Attempt 2: bare HTTP 429 without structured code (unclear -> consumes try 2, then advances to m2).
	const r1 = chain1[0]!;
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${r1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, r1.successor_instance_id, r1.successor_attempt_id, r1));
	await w2.hooks.get("agent_end")!({ messages: [assistantError("429 Too Many Requests")] });
	await w2.hooks.get("agent_settled")!({ aborted: false });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, r1.successor_instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	const chain2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain2.length, 2);
	assert.equal(chain2[1]!.successor_model, "test-provider/strong");
});

test("all rungs unreachable fails naming unreachable models, sets ended_unreachable, blocks dependents, and produces a report", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/local" },
			m2: { model: "test-provider/backup" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x2, m2 x2"]);
	writePersona(f.cwd, "consumer", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Fail when every rung is unreachable",
		project_cwd: f.cwd,
		failure_policy: "fail_fast",
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" },
			{ node_id: "downstream", persona: "consumer", depends_on: ["build"], sub_task: "Consume build" },
		],
	}, model);
	const rootEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const downEntry = manifest.pane_manifest.find(e => e.node_id === "downstream")!;

	// Rung 1 fails with connection error (skips try 2).
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/local"));
	await w1.start();
	await w1.beforeStart();
	await w1.hooks.get("agent_end")!({ messages: [assistantError("Connection error.: connect ECONNREFUSED 127.0.0.1:9999")] });
	await w1.hooks.get("agent_settled")!({ aborted: false });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	// fail_fast must NOT have fired yet while rung 2 can still run.
	assert.equal(readFailFast(manifest.session_dir, manifest.task_id, manifest.token).record, undefined);

	// Rung 2 fails with quota error (skips try 2; no rung remains).
	const r1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id)[0]!;
	assert.equal(r1.successor_model, "test-provider/backup");
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${r1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/backup"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, r1.successor_instance_id, r1.successor_attempt_id, r1));
	await w2.hooks.get("agent_end")!({ messages: [assistantError('429: {"message":"Quota exceeded","code":"insufficient_quota"}')] });
	await w2.hooks.get("agent_settled")!({ aborted: false });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, r1.successor_instance_id);

	const finalStatus = await f.service.statusWithCleanup(manifest.task_id);
	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.ok(finalRec);
	assert.equal(finalRec.final_outcome, "failure");
	assert.equal(finalRec.ended_unreachable, true);
	assert.deepEqual(finalRec.unreachable_models, ["test-provider/local", "test-provider/backup"]);
	assert.match(finalRec.reason, /test-provider\/local, test-provider\/backup/);
	assert.ok(readFailFast(manifest.session_dir, manifest.task_id, manifest.token).record);

	// Downstream settles cleanly (cancelled by fail_fast or blocked).
	const wDown = workerFromConfig(t, join(manifest.session_dir, `${downEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await wDown.start();
	await wDown.beforeStart();
	await wDown.shutdown("quit");
	markReadyExited(manifest.session_dir, downEntry.instance_id);

	const stAfter = f.service.status(manifest.task_id);
	assert.match(formatAgentStates(stAfter.agents, "graph"), /skipped as unavailable: rung 1 \(test-provider\/local: connection\), rung 2 \(test-provider\/backup: quota\)/);
	assert.equal(finalStatus.agents.find(a => a.node_id === "build")?.execution, "failed");

	const report = await f.service.report(manifest.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const buildReport = report.results.find(r => r.node_id === "build")!;
	assert.equal(buildReport.status, "failure");
	assert.equal(buildReport.execution_state, "failed");
	assert.match(buildReport.summary, /test-provider\/local, test-provider\/backup/);
	assert.deepEqual(buildReport.skipped_ladder_rungs, [
		{ rung: 1, model: "test-provider/local", cause: "connection" },
		{ rung: 2, model: "test-provider/backup", cause: "quota" },
	]);
	assert.match(formatReportDigest(report.results), /skipped as unavailable: rung 1 \(test-provider\/local\) — Could not connect to the model provider, rung 2 \(test-provider\/backup\) — Model provider usage quota or rate limit reached/);
	assert.match(readFileSync(report.report_md!, "utf8"), /Skipped rungs \(model unavailable\): rung 1 \(test-provider\/local\) — Could not connect to the model provider, rung 2 \(test-provider\/backup\) — Model provider usage quota or rate limit reached/);
});

test("unreachable skip still proves the previous agent stopped before launching the next rung", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/local" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x2, m2 x1"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Do not launch rung 2 while rung 1 is still alive",
		project_cwd: f.cwd,
		agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" }],
	}, model);
	const rootEntry = manifest.pane_manifest[0]!;

	// Start rung 1 and record a connection failure, WITHOUT shutting down (process.pid is still alive in .ready.json).
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/local"));
	await w1.start();
	await w1.beforeStart();
	await w1.hooks.get("agent_end")!({ messages: [assistantError("Connection error.: connect ECONNREFUSED 127.0.0.1:1234")] });
	await w1.hooks.get("agent_settled")!({ aborted: false });

	await f.service.statusWithCleanup(manifest.task_id);
	const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain.length, 1);
	assert.equal(chain[0]!.phase, "uncertain", "must not launch rung 2 while rung 1 PID is still alive");
	assert.equal(existsSync(readyPath(manifest.session_dir, chain[0]!.successor_instance_id)), false);
	await w1.shutdown("quit");
});

test("partial followed by unreachable remaining rung ends partial with ended_unreachable, honours dependency policies, and reports accurately", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/local" },
			m2: { model: "test-provider/backup" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1:low x1, m2:high x1"]);
	writePersona(f.cwd, "consumer", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		failure_policy: "fail_fast",
		task: "Partial followed by unreachable ends partial",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" },
			{ node_id: "strict_next", persona: "consumer", depends_on: ["build"], sub_task: "Strict consumer" },
			{ node_id: "partial_next", persona: "consumer", depends_on: ["build"], dependency_policy: "allow_partial", sub_task: "Partial consumer" },
		],
	}, model);
	const rootEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const strictEntry = manifest.pane_manifest.find(e => e.node_id === "strict_next")!;
	const partialEntry = manifest.pane_manifest.find(e => e.node_id === "partial_next")!;

	// Attempt 1 (m1): partial result.
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/local"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "partial", summary: "usable partial from m1" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	// Attempt 2 (m2): unreachable connection error -> no rung left; partial from attempt 1 stands, ended_unreachable is true.
	const r1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${r1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/backup"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, r1.successor_instance_id, r1.successor_attempt_id, r1));
	await w2.hooks.get("agent_end")!({ messages: [assistantError("Connection error.: connect ECONNREFUSED 127.0.0.1:1234")] });
	await w2.hooks.get("agent_settled")!({ aborted: false });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, r1.successor_instance_id);

	const st = await f.service.statusWithCleanup(manifest.task_id);
	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id)!;
	assert.equal(finalRec.final_outcome, "partial");
	assert.equal(finalRec.last_partial_stands, true);
	assert.equal(finalRec.ended_unreachable, true);
	assert.equal(finalRec.last_key, rootEntry.instance_id);
	assert.equal(finalRec.last_instance_id, rootEntry.instance_id);
	assert.equal(finalRec.last_attempt_id, `${rootEntry.instance_id}.1`);
	assert.equal(finalRec.last_model, "test-provider/local");
	assert.equal(finalRec.last_rung_index, 0);
	assert.equal(finalRec.last_try_in_rung, 1);
	assert.deepEqual(finalRec.unreachable_models, ["test-provider/backup"]);
	assert.match(finalRec.reason, /test-provider\/backup/);
	assert.match(finalRec.reason, /partial/);
	assert.equal(readFailFast(manifest.session_dir).record, undefined, "partial must not trigger fail_fast");

	const buildAgent = st.agents.find(a => a.node_id === "build")!;
	assert.equal(buildAgent.execution, "partial");
	assert.equal(buildAgent.current_model, "test-provider/local");
	assert.equal(buildAgent.ladder_rung, 1);
	assert.equal(buildAgent.ladder_total_rungs, 2);
	assert.equal(buildAgent.ladder_try, 1);
	assert.equal(buildAgent.ladder_rung_tries, 1);
	assert.equal(buildAgent.model_failure_cause, undefined, "standing partial attempt has no model_failure_cause");

	// allow_partial dependent admits and succeeds; strict all_success dependent blocks.
	const wPartial = workerFromConfig(t, join(manifest.session_dir, `${partialEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await wPartial.start();
	await wPartial.beforeStart();
	await wPartial.complete({ status: "success", summary: "consumed partial build" });
	await wPartial.shutdown("quit");
	markReadyExited(manifest.session_dir, partialEntry.instance_id);

	const wStrict = workerFromConfig(t, join(manifest.session_dir, `${strictEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await wStrict.start();
	await wStrict.beforeStart();
	await sleep(1300);
	await wStrict.shutdown("quit");
	markReadyExited(manifest.session_dir, strictEntry.instance_id);

	const finalSt = await f.service.statusWithCleanup(manifest.task_id);
	assert.equal(finalSt.agents.find(a => a.node_id === "strict_next")?.execution, "blocked");

	const report = await f.service.report(manifest.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const buildReport = report.results.find(r => r.node_id === "build")!;
	assert.equal(buildReport.status, "partial");
	assert.equal(buildReport.execution_state, "partial");
	assert.equal(buildReport.summary, "usable partial from m1");
	assert.match((buildReport as any).execution_reason ?? "", /test-provider\/backup/);
	assert.deepEqual(buildReport.skipped_ladder_rungs, [
		{ rung: 2, model: "test-provider/backup", cause: "connection" },
	]);
	assert.equal(buildReport.ladder_history?.attempts.length, 2);
	assert.equal(buildReport.ladder_history?.attempts[0]?.status, "partial");
	assert.equal(buildReport.ladder_history?.attempts[0]?.thinking, "low");
	assert.equal(buildReport.ladder_history?.attempts[1]?.outcome, "unreachable");
	assert.equal(buildReport.ladder_history?.attempts[1]?.thinking, "high");

	// Non-ladder nodes have no ladder_history or skipped_ladder_rungs.
	const partialReport = report.results.find(r => r.node_id === "partial_next")!;
	assert.equal(partialReport.ladder_history, undefined);
	assert.equal(partialReport.skipped_ladder_rungs, undefined);
	assert.equal(report.results.find(r => r.node_id === "strict_next")?.status, "blocked");
});

test("failure followed by unreachable remaining rung reports final record outcome and reason, not stale attempt 1 result (BUG-18)", async t => {
	const f = serviceFixture(t);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/local" },
			m2: { model: "test-provider/backup" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x1, m2 x1"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Failure followed by unreachable reports final record",
		project_cwd: f.cwd,
		agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" }],
	}, model);
	const rootEntry = manifest.pane_manifest[0]!;

	// Attempt 1 (m1): ordinary failure.
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/local"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "stale summary from attempt 1" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	// Attempt 2 (m2): unreachable -> no result file.
	const r1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${r1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/backup"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, r1.successor_instance_id, r1.successor_attempt_id, r1));
	await w2.hooks.get("agent_end")!({ messages: [assistantError("Connection error.: connect ECONNREFUSED 127.0.0.1:1234")] });
	await w2.hooks.get("agent_settled")!({ aborted: false });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, r1.successor_instance_id);

	await f.service.statusWithCleanup(manifest.task_id);
	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id)!;
	assert.equal(finalRec.final_outcome, "failure");
	assert.equal(finalRec.ended_unreachable, true);

	const report = await f.service.report(manifest.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const buildReport = report.results.find(r => r.node_id === "build")!;
	assert.equal(buildReport.status, "failure");
	assert.equal(buildReport.execution_state, "failed");
	assert.equal(buildReport.summary, finalRec.reason);
	assert.match(buildReport.summary, /test-provider\/backup/);
	assert.deepEqual(buildReport.skipped_ladder_rungs, [
		{ rung: 2, model: "test-provider/backup", cause: "connection" },
	]);
	assert.equal(buildReport.ladder_history?.attempts.length, 2);
	assert.equal(buildReport.ladder_history?.attempts[0]?.reason, "stale summary from attempt 1");
	assert.equal(buildReport.ladder_history?.attempts[1]?.outcome, "unreachable");
	const digest = formatReportDigest(report.results);
	assert.match(digest, /Run outcome: failed/);
	assert.match(digest, /test-provider\/backup/);
	const md = readFileSync(report.report_md!, "utf8");
	assert.match(md, /Ladder attempts:/);
	assert.match(md, /unavailable \(skipped as unreachable: connection\)/);
});

test("first attempt unreachable followed by success or ordinary failure clears stale model_failure_cause (BUG-19)", async t => {
	for (const finalStatus of ["success", "failure"] as const) {
		const f = serviceFixture(t);
		writeProjectConfig(f.cwd, {
			modelAliases: {
				m1: { model: "test-provider/local" },
				m2: { model: "test-provider/strong" },
			},
		});
		writePersona(f.cwd, "climber", ["models: m1 x1, m2 x1"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: `Clear stale model_failure_cause on ${finalStatus}`,
			project_cwd: f.cwd,
			agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" }],
		}, model);
		const rootEntry = manifest.pane_manifest[0]!;

		// Attempt 1 (m1): unreachable.
		const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/local"));
		await w1.start();
		await w1.beforeStart();
		await w1.hooks.get("agent_end")!({ messages: [assistantError("Connection error.: connect ECONNREFUSED 127.0.0.1:1234")] });
		await w1.hooks.get("agent_settled")!({ aborted: false });
		await w1.shutdown("quit");
		markReadyExited(manifest.session_dir, rootEntry.instance_id);
		await f.service.statusWithCleanup(manifest.task_id);

		// Attempt 2 (m2): finishes on its own merits (success or ordinary failure).
		const r1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(manifest.session_dir, `${r1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await w2.start();
		await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, r1.successor_instance_id, r1.successor_attempt_id, r1));
		await w2.complete({ status: finalStatus, summary: `attempt 2 ${finalStatus}` });
		await w2.shutdown("quit");
		markReadyExited(manifest.session_dir, r1.successor_instance_id);

		const st = await f.service.statusWithCleanup(manifest.task_id);
		const buildAgent = st.agents.find(a => a.node_id === "build")!;
		assert.equal(buildAgent.model_failure_cause, undefined, `${finalStatus}: status must not carry stale model_failure_cause from rung 1`);
		const report = await f.service.report(manifest.task_id);
		const buildReport = report.results.find(r => r.node_id === "build")!;
		assert.equal(buildReport.model_failure_cause, undefined, `${finalStatus}: report.json must not carry stale model_failure_cause from rung 1`);
		assert.equal(buildReport.execution_state, finalStatus === "success" ? "succeeded" : "failed");
	}
});

test("report lists ladder attempts in order with thinking level, move reason, and per-model token usage attribution", async t => {
	const f = serviceFixture(t);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1:low x1, m2:high x1"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Attribute token usage per model across ladder",
		project_cwd: f.cwd,
		agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" }],
	}, model);
	const rootEntry = manifest.pane_manifest[0]!;

	// Attempt 1 (m1, thinking low): spends tokens on cheap model and fails.
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	w1.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "test-provider", model: "cheap", usage: { input: 120, cacheRead: 10, cacheWrite: 5, output: 30 } },
	});
	await w1.complete({ status: "failure", summary: "cheap model bug" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	// Attempt 2 (m2, thinking high): spends tokens on strong model and succeeds.
	const r1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(manifest.session_dir, `${r1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, r1.successor_instance_id, r1.successor_attempt_id, r1));
	w2.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "test-provider", model: "strong", usage: { input: 450, cacheRead: 50, cacheWrite: 0, output: 90 } },
	});
	await w2.complete({ status: "success", summary: "strong model fixed it" });
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, r1.successor_instance_id);

	await f.service.statusWithCleanup(manifest.task_id);
	const report = await f.service.report(manifest.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const buildReport = report.results.find(r => r.node_id === "build")!;
	assert.equal(buildReport.status, "success");
	assert.ok(buildReport.ladder_history, "expected ladder_history on report entry");
	assert.equal(buildReport.ladder_history.attempts.length, 2);
	assert.equal(buildReport.ladder_history.attempts[0]!.model, "test-provider/cheap");
	assert.equal(buildReport.ladder_history.attempts[0]!.thinking, "low");
	assert.match(buildReport.ladder_history.attempts[0]!.next_reason ?? "", /Escalating to test-provider\/strong/);
	assert.equal(buildReport.ladder_history.attempts[1]!.model, "test-provider/strong");
	assert.equal(buildReport.ladder_history.attempts[1]!.thinking, "high");
	assert.deepEqual(buildReport.ladder_history.usage_by_model, [
		{ model: "test-provider/cheap", input: 120, cache_read: 10, cache_write: 5, output: 30, attempts: 1 },
		{ model: "test-provider/strong", input: 450, cache_read: 50, cache_write: 0, output: 90, attempts: 1 },
	]);
	const md = readFileSync(report.report_md!, "utf8");
	assert.match(md, /Attempt 1 \(test-provider\/cheap, thinking low, rung 1\/2, try 1\/1\): failure — cheap model bug/);
	assert.match(md, /Attempt 2 \(test-provider\/strong, thinking high, rung 2\/2, try 1\/1\): success — strong model fixed it/);
	assert.match(md, /Token usage by model:/);
	assert.match(md, /test-provider\/cheap: input=120, cache_read=10, cache_write=5, output=30/);
	assert.match(md, /test-provider\/strong: input=450, cache_read=50, cache_write=0, output=90/);
	const digest = formatReportDigest(report.results);
	assert.match(digest, /Ladder attempts for build \(persona climber\):/);
	assert.match(digest, /test-provider\/cheap: input=120/);
	assert.match(digest, /test-provider\/strong: input=450/);
});

test("corrupted final result on a succeeded ladder surfaces needs_attention and is never reported as success (Finding 6)", async t => {
	const f = serviceFixture(t);
	writePersona(f.cwd, "climber", ["models: test-provider/only x1"]);
	const manifest = await f.service.generate({
		topology: "graph",
		task: "Corrupt final result must not report success",
		project_cwd: f.cwd,
		agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build feature" }],
	}, model);
	const rootEntry = manifest.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/only"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "success", summary: "GOOD" });
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);

	// Corrupt the final result file after finalization.
	writeFileSync(resultPath(manifest.session_dir, rootEntry.instance_id), "{not valid json");
	const st = f.service.status(manifest.task_id);
	const buildAgent = st.agents.find(a => a.node_id === "build")!;
	assert.equal(buildAgent.execution, "needs_attention");
	assert.ok(buildAgent.ladder_final_result_error, "expected ladder_final_result_error");
	assert.ok(st.worker_errors.some(e => e.includes("unusable final result record")));
	await assert.rejects(() => f.service.report(manifest.task_id), /Report must include exactly one result|unusable final result|Run is not complete/);
});

test("formatReportDigest and buildMarkdownReport print rejected and stopped_for_attention outcomes accurately (Finding 2)", () => {
	const entries: any[] = [{
		agent_name: "climber",
		node_id: "build",
		status: "success",
		execution_state: "succeeded",
		summary: "fixed on try 2",
		detail: "",
		ladder_history: {
			version: 1,
			attempts: [
				{
					attempt: 1, instance_id: "build-1", attempt_id: "build-1.1", model: "test-provider/a", thinking: "low",
					rung: 1, total_rungs: 2, try_in_rung: 1, rung_tries: 2, outcome: "rejected", status: "success",
					reason: "it is broken", next_reason: "Continuing in session",
				},
				{
					attempt: 2, instance_id: "build-1", attempt_id: "build-1.2", model: "test-provider/a", thinking: "low",
					rung: 1, total_rungs: 2, try_in_rung: 2, rung_tries: 2, outcome: "stopped_for_attention", status: "failure",
					reason: "write scope violation", next_reason: "Stopped for attention",
				},
				{
					attempt: 3, instance_id: "build-1-s1", attempt_id: "build-1-s1.3", model: "test-provider/b", thinking: "high",
					rung: 2, total_rungs: 2, try_in_rung: 1, rung_tries: 1, outcome: "successful", status: "success",
					reason: "fixed on try 2",
				},
			],
			skipped_rungs: [],
			usage_by_model: [],
			usage_unavailable_count: 0,
			usage_unavailable_by_reason: {},
		},
	}];
	const digest = formatReportDigest(entries);
	const md = buildMarkdownReport(entries);
	for (const text of [digest, md]) {
		assert.match(text, /Attempt 1 \(test-provider\/a, thinking low, rung 1\/2, try 1\/2\): rejected — it is broken/);
		assert.doesNotMatch(text, /Attempt 1 .*: success/);
		assert.match(text, /Attempt 2 \(test-provider\/a, thinking low, rung 1\/2, try 2\/2\): stopped_for_attention — write scope violation/);
		assert.match(text, /Attempt 3 \(test-provider\/b, thinking high, rung 2\/2, try 1\/1\): success — fixed on try 2/);
	}
});

test("story 20: completion refused for output contract consumes one try only after agent ends without an accepted result", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap x2, test-provider/strong x1"]);
	const manifest = await f.service.generate({
		topology: "team",
		task: "Output contract refusal consumes a try",
		project_cwd: f.cwd,
		agents: [{
			node_id: "build",
			persona: "climber",
			sub_task: "Provide outputs.answer",
			output_contract: { required_fields: ["answer"], properties: { answer: { type: "string" } } },
		}],
	}, model);
	const rootEntry = manifest.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(manifest.session_dir, `${rootEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();

	// Refused completion leaves the attempt active with no result and does not advance the ladder yet.
	const refused = await w1.complete({ status: "success", summary: "missing required output" });
	assert.equal(refused.isError, true, "completion violating output_contract must be refused");
	assert.equal(existsSync(resultPath(manifest.session_dir, rootEntry.instance_id)), false);
	assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id).length, 0);

	// Ending the agent without an accepted result consumes try 1/2 and starts attempt 2 on the same rung.
	await w1.shutdown("quit");
	markReadyExited(manifest.session_dir, rootEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);
	const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.equal(chain.length, 1, "expected a second attempt after refused completion and exit");
	const rec = chain[0]!;
	assert.equal(rec.successor_model, "test-provider/cheap", "must stay on the same rung while tries remain");

	const w2 = workerFromConfig(t, join(manifest.session_dir, `${rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w2.start();
	await w2.beforeStart(successionWake(manifest.session_dir, manifest.token, rootEntry.instance_id, rec.successor_instance_id, rec.successor_attempt_id, rec));
	const accepted = await w2.complete({ status: "success", summary: "valid output", outputs: { answer: "42" } });
	assert.notEqual(accepted.isError, true, "valid completion on retry must be accepted");
	await w2.shutdown("quit");
	markReadyExited(manifest.session_dir, rec.successor_instance_id);

	const finalStatus = await f.service.statusWithCleanup(manifest.task_id);
	const buildNode = finalStatus.agents.find(a => a.node_id === "build")!;
	assert.equal(buildNode.execution, "succeeded");
	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, rootEntry.instance_id);
	assert.ok(finalRec);
	assert.equal(finalRec.final_outcome, "success");
	assert.equal(finalRec.last_attempt, 2);
	assert.equal(finalRec.last_model, "test-provider/cheap");
});
