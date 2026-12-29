import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { SHARED_CHECKOUT_REWRITE_NOTE } from "./model-ladder.ts";
import { handoffOfferPath } from "./handoff.ts";
import { ownershipPath, parseOwnershipRecord } from "./ownership.ts";
import { readEscalation } from "./review-loop.ts";
import { requireReviewedBuilderAttempt } from "./review-pairing.ts";
import { resolveBuilderAttemptRecord } from "./ladder-speaker.ts";
import { atomicJson, readJson, readyPath } from "./session-store.ts";
import { readNodeSuccessions } from "./succession-store.ts";
import { model, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const DEAD_PID = 2 ** 22 + 54444;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function writeProjectConfig(cwd: string, config: unknown) {
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify(config, null, 2));
}

function writePersona(cwd: string, name: string, lines: string[], body = `Complete the task as ${name}.`) {
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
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

function registryLeases(projectCwd: string): Array<Record<string, unknown>> {
	const obsDir = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	if (!obsDir) return [];
	const realCheckout = realpathSync(resolve(projectCwd));
	const info = statSync(realCheckout, { bigint: true });
	const key = createHash("sha256").update(`${info.dev}:${info.ino}`).digest("hex");
	const regPath = join(obsDir, `${key}.json`);
	if (!existsSync(regPath)) return [];
	return readJson<Array<Record<string, unknown>>>(regPath);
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

function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }) {
	const offerPath = handoffOfferPath(sessionDir, succAttemptId, prevInstanceId);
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

async function waitFor<T>(fn: () => T | undefined | false, label: string, maxTries = 80, stepMs = 25): Promise<T> {
	for (let i = 0; i < maxTries; i++) {
		const res = fn();
		if (res) return res;
		await sleep(stepMs);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

test("two disjoint ladder review loops overlap through rejection and replacement, preserve pairing, use scoped checks, and gate join", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong", thinking: "high" },
		},
	});
	writePersona(f.cwd, "builder", ["models: m1 x1, m2 x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
	writePersona(f.cwd, "joiner", ["model: test-provider/helper"]);
	writeProjectFile(f.cwd, "src/a/mod.ts", "export const a = 0;\n");
	writeProjectFile(f.cwd, "src/b/mod.ts", "export const b = 0;\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Parallel disjoint review loops",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build_a", persona: "builder", write_paths: ["src/a/**"], required_checks: ["check_a"], sub_task: "Build A" },
			{ node_id: "review_a", persona: "reviewer", depends_on: ["build_a"], sub_task: "Review A", decision: { on_reject: "build_a", field: "verdict", approve: "approve", reject: "reject" } },
			{ node_id: "build_b", persona: "builder", write_paths: ["src/b/**"], required_checks: ["check_b"], sub_task: "Build B" },
			{ node_id: "review_b", persona: "reviewer", depends_on: ["build_b"], sub_task: "Review B", decision: { on_reject: "build_b", field: "verdict", approve: "approve", reject: "reject" } },
			{ node_id: "join", persona: "joiner", depends_on: ["review_a", "review_b"], join_policy: "all_success", sub_task: "Join both loops" },
		],
	}, model);
	assert.equal(manifest.status, "applied", manifest.error);
	const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
	const loopA = manifest.review_plan!.loops.find(l => l.target === by.get("build_a")!.instance_id)!;
	const loopB = manifest.review_plan!.loops.find(l => l.target === by.get("build_b")!.instance_id)!;

	const ba1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const ra = workerFromConfig(t, join(manifest.session_dir, `${by.get("review_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const bb1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rb = workerFromConfig(t, join(manifest.session_dir, `${by.get("review_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const joiner = workerFromConfig(t, join(manifest.session_dir, `${by.get("join")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [ba1, ra, bb1, rb, joiner]) await w.start();

	// Both loop builders must enter execution before either exits.
	assert.ok(await ba1.beforeStart(), "loop A builder attempt 1 must enter");
	assert.ok(await bb1.beforeStart(), "loop B builder attempt 1 must enter while loop A builder is active");

	// Hold build_b active while loop A finishes attempt 1, rejects, fences build_a, and launches replacement on rung 2.
	writeProjectFile(f.cwd, "src/a/mod.ts", "export const a = 1;\n");
	await ba1.verify({ action: "run", check_id: "check_a", scope: ["src/a/**"], command: "true" });
	await ba1.complete({ status: "success", summary: "build_a attempt 1" });
	// build_a parks safely and ends its shared observation window while keeping write-path ownership.
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("build_a")!.instance_id), false, "parked build_a must end its shared observation window");
	const ownA = parseOwnershipRecord(readJson(ownershipPath(manifest.session_dir, by.get("build_a")!.instance_id)), {
		run_id: manifest.task_id, instance_id: by.get("build_a")!.instance_id, node_id: "build_a", persona_name: "builder",
	});
	assert.equal(ownA.state, "admitted", "parked build_a must retain write-path ownership");

	// review_a enters while build_b is still active, judges build_a.1, and rejects it.
	assert.ok(await ra.beforeStart(wakeFrom(ba1, by.get("review_a")!.instance_id)), "review_a attempt 1 must enter while build_b is active");
	await ra.complete({ status: "success", summary: "reject build_a 1", outputs: { verdict: "reject" } });
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loopA, 1), {
		attempt: 1,
		instance: by.get("build_a")!.instance_id,
	});

	// Prove build_a is stopped before launching replacement; join stays gated.
	await ba1.shutdown("quit");
	markReadyExited(manifest.session_dir, by.get("build_a")!.instance_id);
	assert.equal(await joiner.beforeStart(), undefined, "join must wait for both loops");

	await f.service.statusWithCleanup(manifest.task_id);
	const aSucc = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("build_a")!.instance_id);
	assert.equal(aSucc.length, 1);
	assert.equal(aSucc[0]!.successor_model, "test-provider/strong");
	assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("build_b")!.instance_id).length, 0);

	const ba2 = workerFromConfig(t, join(manifest.session_dir, `${aSucc[0]!.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await ba2.start();
	const ba2Start = await ba2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("build_a")!.instance_id, aSucc[0]!.successor_attempt_id, aSucc[0]!));
	assert.ok(ba2Start, "loop A replacement builder must enter execution while loop B builder is still active");
	assert.ok(String(ba2Start?.message?.content ?? "").includes(SHARED_CHECKOUT_REWRITE_NOTE), "loop replacement must carry shared-checkout rewrite note");

	// Complete loop A attempt 2 and approve it (paired to ba2.2).
	writeProjectFile(f.cwd, "src/a/mod.ts", "export const a = 2;\n");
	await ba2.verify({ action: "run", check_id: "check_a", scope: ["src/a/**"], command: "true" });
	await ba2.complete({ status: "success", summary: "build_a attempt 2" });
	assert.ok(await ra.beforeStart(wakeFrom(ba2, by.get("review_a")!.instance_id)), "review_a attempt 2 must enter");
	await ra.complete({ status: "success", summary: "approve build_a 2", outputs: { verdict: "approve" } });
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loopA, 2), {
		attempt: 2,
		instance: by.get("build_a")!.instance_id,
	});
	const pairedA2 = resolveBuilderAttemptRecord(manifest.session_dir, manifest.task_id, loopA.target, 2, true);
	assert.equal(pairedA2.instance_id, aSucc[0]!.successor_instance_id);
	assert.equal(pairedA2.attempt_id, aSucc[0]!.successor_attempt_id);
	// Join must STILL wait for loop B.
	assert.equal(await joiner.beforeStart(wakeFrom(ra, by.get("join")!.instance_id)), undefined, "join must wait until loop B also settles");

	// Now finish loop B while verifying scoped check on A stays valid.
	writeProjectFile(f.cwd, "src/b/mod.ts", "export const b = 1;\n");
	await bb1.verify({ action: "run", check_id: "check_b", scope: ["src/b/**"], command: "true" });
	await bb1.complete({ status: "success", summary: "build_b attempt 1" });
	assert.ok(await rb.beforeStart(wakeFrom(bb1, by.get("review_b")!.instance_id)));
	await rb.complete({ status: "success", summary: "approve build_b 1", outputs: { verdict: "approve" } });
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loopB, 1), {
		attempt: 1,
		instance: by.get("build_b")!.instance_id,
	});

	// Join admits once after both loops settle.
	assert.ok(await joiner.beforeStart(wakeFrom(rb, by.get("join")!.instance_id)), "join must admit once both loops settle");
	await joiner.complete({ status: "success", summary: "joined" });
	assert.equal(await joiner.beforeStart(wakeFrom(ra, by.get("join")!.instance_id)), undefined, "join must not admit twice");

	const finalStatus = f.service.status(manifest.task_id);
	assert.equal(finalStatus.outcome.state, "succeeded");
	const baFinal = finalStatus.agents.find(a => a.node_id === "build_a")!;
	const bbFinal = finalStatus.agents.find(a => a.node_id === "build_b")!;
	const raFinal = finalStatus.agents.find(a => a.node_id === "review_a")!;
	// Overlapping warning_only attempts report unknown attribution without failing.
	assert.equal(baFinal.write_scope?.status, "unknown");
	assert.equal(baFinal.write_scope?.attributable, false);
	assert.equal(bbFinal.write_scope?.status, "unknown");
	assert.equal(bbFinal.write_scope?.attributable, false);
	// No false Risk-lane continuity error when no Risk lanes are active.
	assert.doesNotMatch(raFinal.write_scope?.reason ?? "", /continuity was lost/i);
	assert.doesNotMatch(baFinal.write_scope?.reason ?? "", /continuity was lost/i);
});

test("uncertain writer outside a loop makes the loop's next reviewer, in-session revision, and replacement wait with holder status, then resume without losing a try or pairing", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "builder", ["models: m1 x2, m2 x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
	writePersona(f.cwd, "outside", ["models: m1 x1, m2 x1"]);

	// Use a separate run for the outside uncertain writer so statusWithCleanup on `run` never re-checks an unsettled peer inside `run`.
	const outsideRun = await f.service.generate({
		topology: "graph",
		task: "Outside uncertain run",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "outside", persona: "outside", write_paths: ["src/o/**"], sub_task: "Outside" }],
	}, model);
	const outEntry = outsideRun.pane_manifest[0]!;
	const run = await f.service.generate({
		topology: "graph",
		task: "Loop waits on outside uncertain writer",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder", write_paths: ["src/b/**"], sub_task: "Build" },
			{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject" } },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const loop = run.review_plan!.loops[0]!;

	let allowOutsideClose = false;
	f.onTabClose.set(outEntry.tab_id!, async () => {
		if (!allowOutsideClose) throw new Error("cannot confirm outside stopped");
		markReadyExited(outsideRun.session_dir, outEntry.instance_id);
	});

	const b1 = workerFromConfig(t, join(run.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const r1 = workerFromConfig(t, join(run.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const out1 = workerFromConfig(t, join(outsideRun.session_dir, `${outEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b1.start();
	await r1.start();
	await out1.start();

	assert.ok(await b1.beforeStart());
	assert.ok(await out1.beforeStart(), "outside overlaps loop builder in warning_only");
	await b1.complete({ status: "success", summary: "build 1" });

	// Outside writer fails fencing -> checkout is now held by uncertain writer.
	await out1.complete({ status: "failure", summary: "outside failed" });
	await f.service.statusWithCleanup(outsideRun.task_id, f.cwd);
	assert.equal(f.service.status(outsideRun.task_id).agents.find(a => a.node_id === "outside")?.execution, "needs_attention");

	// 1. Next reviewer waits, naming holding run + node.
	const rev1Promise = r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id));
	const rev1Wait = await waitFor(() => {
		const st = f.service.status(run.task_id).agents.find(a => a.node_id === "review");
		return st?.checkout_wait_reason ? st : undefined;
	}, "reviewer waiting on uncertain outside writer");
	assert.ok(rev1Wait.checkout_wait_reason!.includes(outsideRun.task_id));
	assert.ok(rev1Wait.checkout_wait_reason!.includes("outside"));

	// Verify settlement clears hold -> reviewer proceeds and rejects build 1.
	allowOutsideClose = true;
	await out1.shutdown("quit");
	markReadyExited(outsideRun.session_dir, outEntry.instance_id);
	markLeaseExited(f.cwd, outsideRun.session_dir, outEntry.instance_id);
	const { releaseCheckoutObservationRun } = await import("./checkout-observation.ts");
	assert.deepEqual(releaseCheckoutObservationRun({
		projectCwd: f.cwd, sessionDir: outsideRun.session_dir, runId: outsideRun.task_id, instanceIds: [outEntry.instance_id], releaseGroups: true,
	}), []);
	assert.ok(await rev1Promise, "reviewer must continue after verified settlement");
	await r1.complete({ status: "success", summary: "reject 1", outputs: { verdict: "reject" } });
	assert.deepEqual(requireReviewedBuilderAttempt(run.session_dir, run.task_id, loop, 1), {
		attempt: 1,
		instance: by.get("build")!.instance_id,
	});

	// 2. Re-introduce an uncertain outside hold (from a separate Run) before the in-session revision!
	const blockerRun = await f.service.generate({
		topology: "graph",
		task: "Blocker run",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "blk", persona: "outside", write_paths: ["src/blk/**"], sub_task: "Blocker" }],
	}, model);
	const blkEntry = blockerRun.pane_manifest[0]!;
	const blk = workerFromConfig(t, join(blockerRun.session_dir, `${blkEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await blk.start();
	await blk.beforeStart();
	f.onTabClose.set(blkEntry.tab_id!, async () => { throw new Error("blk still alive"); });
	await blk.complete({ status: "failure", summary: "blk failed" });
	await f.service.statusWithCleanup(blockerRun.task_id, f.cwd);
	assert.equal(f.service.status(blockerRun.task_id).agents.find(a => a.node_id === "blk")?.execution, "needs_attention");

	// In-session revision (builder attempt 2 on same rung m1) must WAIT and status must name blockerRun + blk!
	const revBuild2Promise = b1.beforeStart(wakeFrom(r1, by.get("build")!.instance_id));
	const build2Wait = await waitFor(() => {
		const st = f.service.status(run.task_id).agents.find(a => a.node_id === "build");
		return st?.checkout_wait_reason ? st : undefined;
	}, "in-session revision waiting on uncertain blocker run");
	assert.ok(build2Wait.checkout_wait_reason!.includes(blockerRun.task_id), `expected blocker run id in ${build2Wait.checkout_wait_reason}`);
	assert.ok(build2Wait.checkout_wait_reason!.includes("blk"), `expected blocker node id in ${build2Wait.checkout_wait_reason}`);
	assert.equal(readNodeSuccessions(run.session_dir, run.task_id, by.get("build")!.instance_id).length, 0, "waiting revision must not consume a try or trigger succession");

	// Clear blockerRun -> in-session revision finishes on m1 try 2, then reviewer rejects -> replacement on rung 2!
	await blk.shutdown("quit");
	markReadyExited(blockerRun.session_dir, blkEntry.instance_id);
	markLeaseExited(f.cwd, blockerRun.session_dir, blkEntry.instance_id);
	assert.deepEqual(releaseCheckoutObservationRun({
		projectCwd: f.cwd, sessionDir: blockerRun.session_dir, runId: blockerRun.task_id, instanceIds: [blkEntry.instance_id], releaseGroups: true,
	}), []);
	assert.ok(await revBuild2Promise, "in-session revision must continue after verified settlement");
	await b1.complete({ status: "success", summary: "build 2" });
	assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
	await r1.complete({ status: "success", summary: "reject 2", outputs: { verdict: "reject" } });
	await b1.shutdown("quit");
	markReadyExited(run.session_dir, by.get("build")!.instance_id);
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const bSucc = readNodeSuccessions(run.session_dir, run.task_id, by.get("build")!.instance_id)[0]!;
	assert.equal(bSucc.successor_model, "test-provider/strong");

	// 3. Re-introduce another uncertain hold before the replacement starts!
	const { holdCheckoutObservationForSuccession } = await import("./checkout-observation.ts");
	const blocker2Id = "ext-blk-2";
	holdCheckoutObservationForSuccession({
		projectCwd: f.cwd,
		sessionDir: blockerRun.session_dir,
		runId: "run-ext-2",
		nodeId: "ext_node",
		instanceId: blocker2Id,
		attemptId: `${blocker2Id}.1`,
		cooperationGroup: "succession:run-ext-2:ext-blk-2",
		writerMaySurvive: true,
		pid: process.pid,
	});
	const b2 = workerFromConfig(t, join(run.session_dir, `${bSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await b2.start();
	const b2Promise = b2.beforeStart(successionWake(run.session_dir, run.token, by.get("build")!.instance_id, bSucc.successor_attempt_id, bSucc));
	const b2Wait = await waitFor(() => {
		const st = f.service.status(run.task_id).agents.find(a => a.node_id === "build");
		return st?.checkout_wait_reason ? st : undefined;
	}, "replacement waiting on uncertain ext_node");
	assert.ok(b2Wait.checkout_wait_reason!.includes("run-ext-2"));
	assert.ok(b2Wait.checkout_wait_reason!.includes("ext_node"));

	// Clear ext hold -> replacement runs, completes, approved with exact pairing.
	markLeaseExited(f.cwd, blockerRun.session_dir, blocker2Id);
	assert.deepEqual(releaseCheckoutObservationRun({
		projectCwd: f.cwd, sessionDir: blockerRun.session_dir, runId: "run-ext-2", instanceIds: [blocker2Id], releaseGroups: true,
	}), []);
	assert.ok(await b2Promise, "replacement must continue after verified settlement");
	await b2.complete({ status: "success", summary: "build 3" });
	assert.ok(await r1.beforeStart(wakeFrom(b2, by.get("review")!.instance_id)));
	await r1.complete({ status: "success", summary: "approve 3", outputs: { verdict: "approve" } });
	assert.deepEqual(requireReviewedBuilderAttempt(run.session_dir, run.task_id, loop, 3), {
		attempt: 3,
		instance: by.get("build")!.instance_id,
	});
	const pairedB3 = resolveBuilderAttemptRecord(run.session_dir, run.task_id, loop.target, 3, true);
	assert.equal(pairedB3.instance_id, bSucc.successor_instance_id);
	assert.equal(pairedB3.attempt_id, bSucc.successor_attempt_id);
	const finalStatus = f.service.status(run.task_id);
	assert.equal(finalStatus.agents.find(a => a.node_id === "build")?.ladder_history?.attempts.length, 3);
});

test("parked loop member and stopped replacement gap stay clean for disjoint peers while conflicting writer waits until finalization", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "builder", ["models: m1 x1, m2 x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
	writeProjectFile(f.cwd, "src/loop/a.txt", "0\n");
	writeProjectFile(f.cwd, "src/peer1/p1.txt", "0\n");
	writeProjectFile(f.cwd, "src/peer2/p2.txt", "0\n");

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Idle gaps and conflicting writer ownership",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder", write_paths: ["src/loop/**"], sub_task: "Build" },
			{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject" } },
			{ node_id: "conflict", persona: "plain", write_paths: ["src/loop/a.txt"], sub_task: "Conflicting writer" },
			{ node_id: "gap_peer_1", persona: "plain", write_paths: ["src/peer1/**"], sub_task: "Gap peer 1" },
			{ node_id: "gap_peer_2", persona: "plain", write_paths: ["src/peer2/**"], sub_task: "Gap peer 2" },
		],
	}, model);
	const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const r1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const conflict = workerFromConfig(t, join(manifest.session_dir, `${by.get("conflict")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const peer1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("gap_peer_1")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const peer2 = workerFromConfig(t, join(manifest.session_dir, `${by.get("gap_peer_2")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [b1, r1, conflict, peer1, peer2]) await w.start();

	assert.ok(await b1.beforeStart());
	assert.equal(await conflict.beforeStart(), undefined, "conflicting writer waits while builder runs");
	writeProjectFile(f.cwd, "src/loop/a.txt", "1\n");
	await b1.complete({ status: "success", summary: "build 1" });

	// Builder is safely parked: shared lease ended, write-path ownership still held.
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("build")!.instance_id), false);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(manifest.session_dir, by.get("build")!.instance_id)), {
		run_id: manifest.task_id, instance_id: by.get("build")!.instance_id, node_id: "build", persona_name: "builder",
	}).state, "admitted");
	assert.equal(await conflict.beforeStart(), undefined, "conflicting writer still waits while builder is parked");

	// Disjoint peer running solely during the parked gap stays clean.
	assert.ok(await peer1.beforeStart());
	writeProjectFile(f.cwd, "src/peer1/p1.txt", "1\n");
	await peer1.complete({ status: "success", summary: "peer1 clean" });
	await peer1.shutdown("quit");
	assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "gap_peer_1")?.write_scope?.status, "clean");

	// Reviewer does not report lost Risk-lane checkout continuity when no Risk lanes are active.
	assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
	await r1.complete({ status: "success", summary: "reject 1", outputs: { verdict: "reject" } });
	assert.doesNotMatch(f.service.status(manifest.task_id).agents.find(a => a.node_id === "review")?.write_scope?.reason ?? "", /continuity was lost/i);

	// Stop builder and commit succession (before launching replacement).
	await b1.shutdown("quit");
	markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
	await f.service.statusWithCleanup(manifest.task_id, f.cwd);
	const succ = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("build")!.instance_id)[0]!;
	assert.equal(await conflict.beforeStart(), undefined, "conflicting writer still waits during replacement gap");

	// Disjoint peer running during the replacement gap stays clean.
	assert.ok(await peer2.beforeStart());
	writeProjectFile(f.cwd, "src/peer2/p2.txt", "1\n");
	await peer2.complete({ status: "success", summary: "peer2 clean" });
	await peer2.shutdown("quit");
	assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "gap_peer_2")?.write_scope?.status, "clean");

	// Launch replacement, complete and approve (finalization) -> conflicting writer is now admitted.
	const b2 = workerFromConfig(t, join(manifest.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await b2.start();
	assert.ok(await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("build")!.instance_id, succ.successor_attempt_id, succ)));
	writeProjectFile(f.cwd, "src/loop/a.txt", "2\n");
	await b2.complete({ status: "success", summary: "build 2" });
	assert.ok(await r1.beforeStart(wakeFrom(b2, by.get("review")!.instance_id)));
	await r1.complete({ status: "success", summary: "approve 2", outputs: { verdict: "approve" } });
	assert.ok(await conflict.beforeStart(), "conflicting writer enters after loop finalization");
});

test("same-rung failure, middle/reviewer ladder replacements, and planned persona fallback share observation and carry rewrite note", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "builder", ["models: m1 x1"]);
	writePersona(f.cwd, "midrev", ["models: m1 x1, m2 x1"]);
	writePersona(f.cwd, "fallback_p", ["models: m1 x2"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Loop replacements and persona fallback in warning_only",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder", write_paths: ["src/b/**"], sub_task: "Build" },
			{ node_id: "review", persona: "midrev", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject", structured_review: true, fallback: { persona: "fallback_p" } } },
			{ node_id: "peer", persona: "plain", write_paths: ["src/p/**"], sub_task: "Disjoint peer" },
		],
	}, model);
	const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
	const loop = manifest.review_plan!.loops[0]!;
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const r1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const peer = workerFromConfig(t, join(manifest.session_dir, `${by.get("peer")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [b1, r1, peer]) await w.start();

	// Hold disjoint peer active across reviewer failure + replacement AND fallback launch + fallback revision!
	assert.ok(await b1.beforeStart());
	assert.ok(await peer.beforeStart(), "peer overlaps loop builder");
	await b1.complete({ status: "success", summary: "build 1" });

	// Reviewer rung 1 fails -> fenced and replaced on rung 2 while peer is still active.
	assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
	await r1.complete({ status: "failure", summary: "reviewer crashed" });
	await r1.shutdown("quit");
	markReadyExited(manifest.session_dir, by.get("review")!.instance_id);
	await f.service.statusWithCleanup(manifest.task_id, f.cwd);
	const rSucc = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("review")!.instance_id)[0]!;
	assert.equal(rSucc.successor_model, "test-provider/strong");

	const r2 = workerFromConfig(t, join(manifest.session_dir, `${rSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await r2.start();
	const r2Start = await r2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("review")!.instance_id, rSucc.successor_attempt_id, rSucc));
	assert.ok(r2Start, "replacement reviewer enters while peer is active");
	assert.ok(String(r2Start?.message?.content ?? "").includes(SHARED_CHECKOUT_REWRITE_NOTE), "reviewer replacement carries shared-checkout rewrite note");

	// Replacement reviewer rejects build 1 -> triggers planned persona fallback!
	await r2.complete({
		status: "success",
		summary: "reject build 1",
		outputs: { verdict: "reject", findings: [{ severity: "blocker", summary: "missing check", requirement: "add check", evidence: "src/b/x.ts", resolution: "add it" }] },
	});
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 1), {
		attempt: 1,
		instance: by.get("build")!.instance_id,
	});
	await b1.shutdown("quit");
	markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
	await f.service.statusWithCleanup(manifest.task_id, f.cwd);

	const esc = readEscalation(manifest.session_dir, manifest.task_id, loop)!;
	assert.ok(esc, "expected committed persona fallback escalation");
	const fbInstanceId = esc.fallback_instance_id;
	const fbOffer = readJson<{ handoff_id: string; input_digest: string }>(handoffOfferPath(manifest.session_dir, `${fbInstanceId}.${esc.fallback_attempt}`, loop.reviewer));
	const fbWake = {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "bootstrap-pane-wake",
			content: [
				`bootstrap-handoff:${manifest.token}:${loop.reviewer}`,
				`handoff-id: ${fbOffer.handoff_id}`,
				`input-digest: ${fbOffer.input_digest}`,
			].join("\n"),
		},
	};
	const fb = workerFromConfig(t, join(manifest.session_dir, `${fbInstanceId}.config.json`), makeModelOverrides("test-provider/cheap"));
	await fb.start();
	const fbStart = await fb.beforeStart(fbWake);
	assert.ok(fbStart, "persona fallback enters while peer is active");
	assert.ok(String(fbStart?.message?.content ?? "").includes(SHARED_CHECKOUT_REWRITE_NOTE), "fallback assignment carries shared-checkout rewrite note");

	// Fallback attempt 2 rejected -> fallback revision assignment (attempt 3) also carries rewrite note & preserves pairing!
	await fb.complete({ status: "success", summary: "fallback attempt 2" });
	assert.ok(await r2.beforeStart(wakeFrom(fb, rSucc.successor_instance_id)));
	await r2.complete({
		status: "success",
		summary: "reject fallback 2",
		outputs: { verdict: "reject", findings: [{ severity: "blocker", summary: "still missing", requirement: "add check", evidence: "src/b/x.ts", resolution: "fix it" }] },
	});
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 2), {
		attempt: 2,
		instance: fbInstanceId,
	});
	assert.ok(await fb.beforeStart(wakeFrom(r2, fbInstanceId)));
	await fb.complete({ status: "success", summary: "fallback attempt 3" });
	assert.ok(await r2.beforeStart(wakeFrom(fb, rSucc.successor_instance_id)));
	await r2.complete({ status: "success", summary: "approve fallback 3", outputs: { verdict: "approve" } });
	await peer.complete({ status: "success", summary: "peer done" });
	await peer.shutdown("quit");
	assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "peer")?.write_scope?.status, "unknown");
	assert.doesNotMatch(f.service.status(manifest.task_id).agents.find(a => a.node_id === "review")?.write_scope?.reason ?? "", /continuity was lost/i);
});

test("blocking write scope and active Risk lanes keep exclusive observation through parking and replacement, and enforce lane approval", async t => {
	const { acquireCheckoutObservation } = await import("./checkout-observation.ts");
	const { evaluateDecisionApprovalRiskLane } = await import("./lanes.ts");
	// Sub-case A: blocking Write scope
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { writeScope: { mode: "blocking" }, modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "builder", ["models: m1 x1, m2 x1"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "Blocking loop stays exclusive",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder", write_paths: ["src/a/**"], sub_task: "Build" },
				{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject" } },
			],
		}, model);
		const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const r1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b1.start();
		await r1.start();
		const outsideProbe = () => acquireCheckoutObservation({
			projectCwd: f.cwd, runId: "outside-blk", nodeId: "outside", instanceId: "outside-blk", attemptId: "outside-blk.1", mode: "shared", waitMs: 120,
		});
		assert.ok(await b1.beforeStart());
		await assert.rejects(outsideProbe, /Timed out waiting/);
		await b1.complete({ status: "success", summary: "build 1" });
		await assert.rejects(outsideProbe, /Timed out waiting/, "parked blocking loop must remain exclusive");
		assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
		await r1.complete({ status: "success", summary: "reject 1", outputs: { verdict: "reject" } });
		await b1.shutdown("quit");
		markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
		await f.service.statusWithCleanup(manifest.task_id, f.cwd);
		await assert.rejects(outsideProbe, /Timed out waiting/, "blocking loop replacement interval must remain exclusive");
		const succ = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("build")!.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await b2.start();
		assert.ok(await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("build")!.instance_id, succ.successor_attempt_id, succ)));
		await b2.complete({ status: "success", summary: "build 2" });
		assert.ok(await r1.beforeStart(wakeFrom(b2, by.get("review")!.instance_id)));
		await r1.complete({ status: "success", summary: "approve 2", outputs: { verdict: "approve" } });
		(await outsideProbe()).release();
	}

	// Sub-case B: active Risk lanes
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, {
			lanes: { closed: ["src/protected/**"] },
			modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } },
		});
		writePersona(f.cwd, "builder", ["models: m1 x1, m2 x1"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "Risk lane loop stays exclusive",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder", write_paths: ["src/**"], sub_task: "Build" },
				{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject" } },
			],
		}, model);
		const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
		const loop = manifest.review_plan!.loops[0]!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const r1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b1.start();
		await r1.start();
		const outsideProbe = () => acquireCheckoutObservation({
			projectCwd: f.cwd, runId: "outside-lane", nodeId: "outside", instanceId: "outside-lane", attemptId: "outside-lane.1", mode: "shared", waitMs: 120,
		});
		assert.ok(await b1.beforeStart());
		await assert.rejects(outsideProbe, /Timed out waiting/);
		writeProjectFile(f.cwd, "src/protected/key.txt", "secret\n");
		await b1.complete({ status: "success", summary: "build 1" });
		await assert.rejects(outsideProbe, /Timed out waiting/, "parked Risk-lane loop must remain exclusive");
		assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
		await r1.complete({ status: "success", summary: "reject 1", outputs: { verdict: "reject" } });
		await b1.shutdown("quit");
		markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
		await f.service.statusWithCleanup(manifest.task_id, f.cwd);
		await assert.rejects(outsideProbe, /Timed out waiting/, "Risk-lane replacement interval must remain exclusive");
		const succ = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("build")!.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await b2.start();
		assert.ok(await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("build")!.instance_id, succ.successor_attempt_id, succ)));
		await b2.complete({ status: "success", summary: "build 2" });
		assert.equal(evaluateDecisionApprovalRiskLane({
			sessionDir: manifest.session_dir,
			runId: manifest.task_id,
			projectCwd: f.cwd,
			lanes: manifest.lanes!,
			reviewPlan: manifest.review_plan,
			loopMembers: loop.members,
			reviewerInstance: loop.reviewer,
			nodeId: "review",
			instanceId: loop.reviewer,
			attempt: 1,
			factoryManaged: true,
			intervention: {
				choices: [
					{ choice_id: "ship", label: "Approve", route: "approve" as const },
					{ choice_id: "revise", label: "Revise", route: "reject" as const },
				],
			},
			decisionApprovedByHuman: false,
		}).outcome, "needs_human");
		assert.ok(await r1.beforeStart(wakeFrom(b2, by.get("review")!.instance_id)));
		await r1.complete({ status: "success", summary: "approve 2", outputs: { verdict: "approve" } });
		(await outsideProbe()).release();
	}
});

test("uncertain fencing on a loop replacement sets needs_attention, retains ownership, blocks new admissions, keeps running peer alive with unknown attribution, and clears after settlement", async t => {
	const { acquireCheckoutObservation, releaseCheckoutObservationRun } = await import("./checkout-observation.ts");
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f.cwd, "builder", ["models: m1 x1, m2 x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Uncertain loop replacement fencing",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder", write_paths: ["src/b/**"], sub_task: "Build" },
			{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject" } },
			{ node_id: "peer", persona: "plain", write_paths: ["src/p/**"], sub_task: "Disjoint peer" },
		],
	}, model);
	const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
	let allowBuildClose = false;
	f.onTabClose.set(by.get("build")!.tab_id!, async () => {
		if (!allowBuildClose) throw new Error("build still alive");
		markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
	});

	const b1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const r1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const peer = workerFromConfig(t, join(manifest.session_dir, `${by.get("peer")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [b1, r1, peer]) await w.start();

	assert.ok(await b1.beforeStart());
	assert.ok(await peer.beforeStart(), "disjoint peer overlaps loop builder");
	await b1.complete({ status: "success", summary: "build 1" });
	assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
	await r1.complete({ status: "success", summary: "reject 1", outputs: { verdict: "reject" } });

	const configsBefore = f.configs.length;
	const afterFail = await f.service.statusWithCleanup(manifest.task_id, f.cwd);
	assert.equal(afterFail.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
	assert.equal(f.configs.length, configsBefore, "no replacement must start when fencing fails");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(manifest.session_dir, by.get("build")!.instance_id)), {
		run_id: manifest.task_id, instance_id: by.get("build")!.instance_id, node_id: "build", persona_name: "builder",
	}).state, "admitted");
	await assert.rejects(
		() => acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 120 }),
		/Timed out waiting/,
	);

	// Already-running peer is NOT cancelled solely for uncertainty, and cannot claim clean attribution.
	assert.equal(existsSync(join(manifest.session_dir, `${by.get("peer")!.instance_id}.cancel.json`)), false);
	await peer.complete({ status: "success", summary: "peer settled" });
	await peer.shutdown("quit");
	const peerFinal = f.service.status(manifest.task_id).agents.find(a => a.node_id === "peer")!;
	assert.equal(peerFinal.execution, "succeeded");
	assert.equal(peerFinal.write_scope?.status, "unknown");
	assert.equal(peerFinal.write_scope?.attributable, false);

	// After verified settlement (even subset cleanup with releaseGroups: false), warning_only non-Risk-lane loop hold is fully cleared.
	allowBuildClose = true;
	await b1.shutdown("quit");
	markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
	markLeaseExited(f.cwd, manifest.session_dir, by.get("build")!.instance_id);
	assert.deepEqual(releaseCheckoutObservationRun({
		projectCwd: f.cwd, sessionDir: manifest.session_dir, runId: manifest.task_id, instanceIds: [by.get("build")!.instance_id], releaseGroups: false,
	}), []);
	(await acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 200 })).release();
});

test("builder same-rung failure, middle-node replacement, and fallback revision assignment share observation and carry rewrite note", async t => {
	// Sub-case A: builder same-rung failure + middle-node ladder replacement while disjoint peer runs
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "builder", ["models: m1 x2"]);
		writePersona(f.cwd, "mid", ["models: m1 x1, m2 x1"]);
		writePersona(f.cwd, "rev", ["model: test-provider/helper"]);
		writePersona(f.cwd, "peer", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "Same-rung failure and middle replacement",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder", write_paths: ["src/b/**"], sub_task: "Build" },
				{ node_id: "middle", persona: "mid", depends_on: ["build"], write_paths: ["src/m/**"], sub_task: "Check" },
				{ node_id: "review", persona: "rev", depends_on: ["middle"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject" } },
				{ node_id: "peer", persona: "peer", write_paths: ["src/p/**"], sub_task: "Peer" },
			],
		}, model);
		const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
		const loop = manifest.review_plan!.loops[0]!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const m1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("middle")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const r1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		const peer = workerFromConfig(t, join(manifest.session_dir, `${by.get("peer")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		for (const w of [b1, m1, r1, peer]) await w.start();

		assert.ok(await peer.beforeStart(), "peer held active");
		assert.ok(await b1.beforeStart());
		await b1.complete({ status: "failure", summary: "builder try 1 failed on m1" });

		// Predecessor must be proven stopped before same-rung replacement launches.
		await b1.shutdown("quit");
		markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
		await f.service.statusWithCleanup(manifest.task_id, f.cwd);
		const bSucc = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("build")!.instance_id)[0]!;
		assert.equal(bSucc.successor_model, "test-provider/cheap", "same-rung replacement stays on m1");
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${bSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b2.start();
		const b2Start = await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("build")!.instance_id, bSucc.successor_attempt_id, bSucc));
		assert.ok(b2Start, "same-rung replacement enters while peer is active");
		assert.ok(String(b2Start?.message?.content ?? "").includes(SHARED_CHECKOUT_REWRITE_NOTE));
		await b2.complete({ status: "success", summary: "builder try 2 ok" });

		// Middle node rung 1 fails -> fenced and replaced on rung 2 while peer is still active.
		assert.ok(await m1.beforeStart(wakeFrom(b2, by.get("middle")!.instance_id)));
		await m1.complete({ status: "failure", summary: "middle failed" });
		await m1.shutdown("quit");
		markReadyExited(manifest.session_dir, by.get("middle")!.instance_id);
		await f.service.statusWithCleanup(manifest.task_id, f.cwd);
		const mSucc = readNodeSuccessions(manifest.session_dir, manifest.task_id, by.get("middle")!.instance_id)[0]!;
		assert.equal(mSucc.successor_model, "test-provider/strong");
		const m2 = workerFromConfig(t, join(manifest.session_dir, `${mSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await m2.start();
		const m2Start = await m2.beforeStart(successionWake(manifest.session_dir, manifest.token, by.get("middle")!.instance_id, mSucc.successor_attempt_id, mSucc));
		assert.ok(m2Start, "middle replacement enters while peer is active");
		assert.ok(String(m2Start?.message?.content ?? "").includes(SHARED_CHECKOUT_REWRITE_NOTE));
		await m2.complete({ status: "success", summary: "middle ok on m2" });

		assert.ok(await r1.beforeStart(wakeFrom(m2, by.get("review")!.instance_id)));
		await r1.complete({ status: "success", summary: "approve", outputs: { verdict: "approve" } });
		assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 1), {
			attempt: 2,
			instance: by.get("build")!.instance_id,
		});
		const paired = resolveBuilderAttemptRecord(manifest.session_dir, manifest.task_id, loop.target, 2, true);
		assert.equal(paired.instance_id, bSucc.successor_instance_id);
		await peer.complete({ status: "success", summary: "peer done" });
		await peer.shutdown("quit");
		const st = f.service.status(manifest.task_id);
		assert.equal(st.outcome.state, "succeeded");
		assert.equal(st.agents.find(a => a.node_id === "peer")?.write_scope?.status, "unknown");
		assert.doesNotMatch(st.agents.find(a => a.node_id === "review")?.write_scope?.reason ?? "", /continuity was lost/i);
	}

	// Sub-case B: single-model builder + fallback carries SHARED_CHECKOUT_REWRITE_NOTE on FALLBACK REVISION ASSIGNMENT
	{
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "rev", ["model: test-provider/helper"]);
		writePersona(f.cwd, "fb", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "Fallback revision note in warning_only",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder", write_paths: ["src/b/**"], sub_task: "Build" },
				{ node_id: "review", persona: "rev", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1, field: "verdict", approve: "approve", reject: "reject", structured_review: true, fallback: { persona: "fb" } } },
			],
		}, model);
		const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
		const loop = manifest.review_plan!.loops[0]!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		const r1 = workerFromConfig(t, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b1.start();
		await r1.start();
		assert.ok(await b1.beforeStart());
		await b1.complete({ status: "success", summary: "build 1" });
		assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
		await r1.complete({
			status: "success",
			summary: "reject 1",
			outputs: { verdict: "reject", findings: [{ severity: "blocker", summary: "bad", requirement: "fix", evidence: "src/b/x.ts", resolution: "fix" }] },
		});
		assert.ok(await b1.beforeStart(wakeFrom(r1, by.get("build")!.instance_id)));
		await b1.complete({ status: "success", summary: "build 2" });
		assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
		await r1.complete({
			status: "success",
			summary: "reject at limit",
			outputs: { verdict: "reject", findings: [{ severity: "blocker", summary: "still bad", requirement: "fix", evidence: "src/b/x.ts", resolution: "fix" }] },
		});
		await b1.shutdown("quit");
		markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
		await f.service.statusWithCleanup(manifest.task_id, f.cwd);
		const esc = readEscalation(manifest.session_dir, manifest.task_id, loop)!;
		const fbOffer = readJson<{ handoff_id: string; input_digest: string }>(handoffOfferPath(manifest.session_dir, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, loop.reviewer));
		const fb = workerFromConfig(t, join(manifest.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await fb.start();
		const fbStart = await fb.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: {
				customType: "bootstrap-pane-wake",
				content: [
					`bootstrap-handoff:${manifest.token}:${loop.reviewer}`,
					`handoff-id: ${fbOffer.handoff_id}`,
					`input-digest: ${fbOffer.input_digest}`,
				].join("\n"),
			},
		});
		assert.ok(fbStart, "fallback revision worker admitted");
		assert.match(String(fbStart?.message?.content ?? ""), /FALLBACK REVISION ASSIGNMENT/);
		assert.ok(String(fbStart?.message?.content ?? "").includes(SHARED_CHECKOUT_REWRITE_NOTE), "FALLBACK REVISION ASSIGNMENT must carry shared-checkout rewrite note");
	}
});

test("failed fencing on loop Persona fallback blocks checkout for all three triggers and reopens after real cleanup", async t => {
	const { acquireCheckoutObservation } = await import("./checkout-observation.ts");
	const probe = (cwd: string, id: string) => acquireCheckoutObservation({
		projectCwd: cwd,
		runId: `probe-${id}`,
		nodeId: "probe",
		instanceId: `probe-${id}`,
		attemptId: `probe-${id}.1`,
		mode: "shared",
		waitMs: 150,
	});

	const cases = [
		{ name: "ladder-failure", builderLines: ["models: m1 x1"], maxRevisions: undefined, trigger: "failure" as const },
		{ name: "ladder-rejection", builderLines: ["models: m1 x1"], maxRevisions: undefined, trigger: "rejection" as const },
		{ name: "single-model-rejection", builderLines: ["model: test-provider/helper"], maxRevisions: 1, trigger: "rejection" as const },
	];

	for (const tc of cases) {
		await t.test(tc.name, async st => {
			const f = serviceFixture(st, ["helper"]);
			writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
			writePersona(f.cwd, "builder", tc.builderLines);
			writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
			writePersona(f.cwd, "fallback_p", ["model: test-provider/helper"]);

			const manifest = await f.service.generate({
				topology: "graph",
				task: `Fallback fence fail ${tc.name}`,
				project_cwd: f.cwd,
				cleanup: "manual",
				agents: [
					{ node_id: "build", persona: "builder", write_paths: ["src/b/**"], sub_task: "Build" },
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						decision: {
							on_reject: "build",
							...(tc.maxRevisions !== undefined ? { max_revisions: tc.maxRevisions } : {}),
							field: "verdict",
							approve: "approve",
							reject: "reject",
							structured_review: true,
							fallback: { persona: "fallback_p" },
						},
					},
				],
			}, model);
			const by = new Map(manifest.pane_manifest.map(e => [e.node_id, e]));
			const loop = manifest.review_plan!.loops[0]!;
			const bModel = tc.builderLines[0]!.includes("m1") ? "test-provider/cheap" : "test-provider/helper";
			const b1 = workerFromConfig(st, join(manifest.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides(bModel));
			const r1 = workerFromConfig(st, join(manifest.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
			await b1.start();
			await r1.start();

			let allowBuildClose = false;
			f.onTabClose.set(by.get("build")!.tab_id!, async () => {
				if (!allowBuildClose) throw new Error("old builder still alive");
				markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
			});

			assert.ok(await b1.beforeStart());
			if (tc.trigger === "failure") {
				await b1.complete({ status: "failure", summary: "builder failed last rung" });
			} else {
				await b1.complete({ status: "success", summary: "build 1" });
				assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
				await r1.complete({
					status: "success",
					summary: "reject 1",
					outputs: { verdict: "reject", findings: [{ severity: "blocker", summary: "bad", requirement: "fix", evidence: "src/b/x.ts", resolution: "fix" }] },
				});
				if (tc.maxRevisions === 1) {
					assert.ok(await b1.beforeStart(wakeFrom(r1, by.get("build")!.instance_id)));
					await b1.complete({ status: "success", summary: "build 2" });
					assert.ok(await r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id)));
					await r1.complete({
						status: "success",
						summary: "reject 2 at limit",
						outputs: { verdict: "reject", findings: [{ severity: "blocker", summary: "still bad", requirement: "fix", evidence: "src/b/x.ts", resolution: "fix" }] },
					});
				}
			}

			const configsBefore = f.configs.length;
			const statusAfterFence = await f.service.statusWithCleanup(manifest.task_id, f.cwd);
			assert.equal(statusAfterFence.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
			assert.equal(readEscalation(manifest.session_dir, manifest.task_id, loop)?.phase, "uncertain");
			assert.equal(f.configs.length, configsBefore, "no fallback agent started on failed fence");

			await assert.rejects(() => probe(f.cwd, `${tc.name}-blocked`), /Timed out waiting/, `failed fallback fence (${tc.name}) must block new shared admission`);

			allowBuildClose = true;
			await b1.shutdown("quit");
			await r1.shutdown("quit");
			markReadyExited(manifest.session_dir, by.get("build")!.instance_id);
			markReadyExited(manifest.session_dir, by.get("review")!.instance_id);
			markLeaseExited(f.cwd, manifest.session_dir, by.get("build")!.instance_id);
			await f.service.cleanup(manifest.task_id, undefined, false, f.cwd);
			(await probe(f.cwd, `${tc.name}-after`)).release();
		});
	}
});

test("same-run outside uncertain writer cleared by real cleanup stays settled across later loop advancement, while dead PID alone does not suppress hold", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f.cwd, "builder", ["models: m1 x1, m2 x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);
	writePersona(f.cwd, "outside", ["models: m1 x1, m2 x1"]);

	const run = await f.service.generate({
		topology: "graph",
		task: "Same-run outside uncertain writer cleanup",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder", write_paths: ["src/b/**"], sub_task: "Build" },
			{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", field: "verdict", approve: "approve", reject: "reject" } },
			{ node_id: "outside", persona: "outside", write_paths: ["src/o/**"], sub_task: "Outside" },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const loop = run.review_plan!.loops[0]!;

	let allowOutsideClose = false;
	f.onTabClose.set(by.get("outside")!.tab_id!, async () => {
		if (!allowOutsideClose) throw new Error("outside still running");
		markReadyExited(run.session_dir, by.get("outside")!.instance_id);
	});

	const b1 = workerFromConfig(t, join(run.session_dir, `${by.get("build")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const r1 = workerFromConfig(t, join(run.session_dir, `${by.get("review")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const out1 = workerFromConfig(t, join(run.session_dir, `${by.get("outside")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b1.start();
	await r1.start();
	await out1.start();

	assert.ok(await b1.beforeStart());
	assert.ok(await out1.beforeStart());
	await b1.complete({ status: "success", summary: "build 1" });
	await out1.complete({ status: "failure", summary: "outside failed" });

	await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.service.status(run.task_id).agents.find(a => a.node_id === "outside")?.execution, "needs_attention");

	// Reviewer waits on uncertain outside writer.
	const revPromise = r1.beforeStart(wakeFrom(b1, by.get("review")!.instance_id));
	const revWait = await waitFor(() => {
		const st = f.service.status(run.task_id).agents.find(a => a.node_id === "review");
		return st?.checkout_wait_reason ? st : undefined;
	}, "reviewer waiting on outside writer");
	assert.ok(revWait.checkout_wait_reason!.includes(run.task_id));
	assert.ok(revWait.checkout_wait_reason!.includes("outside"));

	// Dead PID alone (without verified cleanup) must NOT suppress re-asserting the hold on statusWithCleanup.
	markReadyExited(run.session_dir, by.get("outside")!.instance_id);
	markLeaseExited(f.cwd, run.session_dir, by.get("outside")!.instance_id);
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(
		registryLeases(f.cwd).some(l => l.instance_id === by.get("outside")!.instance_id && l.writer_may_survive === true),
		true,
		"dead PID alone without verified cleanup must still re-assert the uncertain hold",
	);

	// Now perform real verified cleanup for the outside Node -> hold clears and reviewer proceeds.
	allowOutsideClose = true;
	await out1.shutdown("quit");
	await f.service.cleanup(run.task_id, undefined, false, f.cwd, undefined, ["outside"]);
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("outside")!.instance_id && l.writer_may_survive === true), false);
	assert.ok(await revPromise, "reviewer must continue after verified cleanup");

	// Reviewer rejects -> next statusWithCleanup advances builder's replacement AND must NOT bring outside's hold back!
	await r1.complete({ status: "success", summary: "reject 1", outputs: { verdict: "reject" } });
	await b1.shutdown("quit");
	markReadyExited(run.session_dir, by.get("build")!.instance_id);
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(
		registryLeases(f.cwd).some(l => l.instance_id === by.get("outside")!.instance_id && l.writer_may_survive === true),
		false,
		"later succession advancement must not re-assert a hold settled by verified cleanup",
	);

	const bSucc = readNodeSuccessions(run.session_dir, run.task_id, by.get("build")!.instance_id)[0]!;
	const b2 = workerFromConfig(t, join(run.session_dir, `${bSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await b2.start();
	const b2Start = await Promise.race([
		b2.beforeStart(successionWake(run.session_dir, run.token, by.get("build")!.instance_id, bSucc.successor_attempt_id, bSucc)),
		sleep(1500).then(() => "STALLED"),
	]);
	assert.notEqual(b2Start, "STALLED", "builder replacement must enter without stalling on cleared outside hold");
	assert.ok(b2Start);
	await b2.complete({ status: "success", summary: "build 2" });
	assert.ok(await r1.beforeStart(wakeFrom(b2, by.get("review")!.instance_id)));
	await r1.complete({ status: "success", summary: "approve 2", outputs: { verdict: "approve" } });
	assert.deepEqual(requireReviewedBuilderAttempt(run.session_dir, run.task_id, loop, 2), {
		attempt: 2,
		instance: by.get("build")!.instance_id,
	});
});
