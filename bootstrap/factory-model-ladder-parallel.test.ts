import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createManagerAuthority, revokeManagerAuthority } from "../factory/operations.ts";
import { createFactoryQueueScheduler } from "../factory/scheduler.ts";
import { listTemplates, materializeTemplate } from "../factory/templates.ts";
import {
	acquireCheckoutObservation,
	checkoutObservationModeFor,
	FACTORY_TERMINALS_CLOSED_FILE,
	holdCheckoutObservationForSuccession,
	holdCheckoutObservationForUnusableProcessGroup,
	nodeCooperationGroupForRoot,
} from "./checkout-observation.ts";
import { resolveBuilderAttemptRecord } from "./ladder-speaker.ts";
import { SHARED_CHECKOUT_REWRITE_NOTE } from "./model-ladder.ts";
import { ownershipPath, ownershipRecord, parseOwnershipRecord } from "./ownership.ts";
import { requireReviewedBuilderAttempt } from "./review-pairing.ts";
import {
	atomicJson,
	commandProcessGroupPath,
	dispositionPath,
	dispositionRecord,
	parseDisposition,
	parseWorkerConfig,
	readJson,
	readyPath,
} from "./session-store.ts";
import { readNodeSuccessions, updateNodeSuccession } from "./succession-store.ts";
import { workerFromConfig } from "./test-support/chain-fixture.ts";
import {
	ageProgressHeartbeat,
	DEAD_PID,
	FACTORY_LADDER_SESSION_MODEL,
	makeFactoryParallelFixture,
	makeModelOverrides,
	markAliveReady,
	markExitedReady,
	markLeaseExited,
	parallelLoopDraft,
	publishAndLaunch,
	registryLeases,
	successionWake,
	wakeFrom,
	writeProjectConfig,
	writeProjectFile,
} from "./test-support/factory-ladder-helpers.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("factory warning_only parallel review loops overlap across replacement, pair reviews accurately, report unknown overlap, and gate join", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub, auth, launch } = await publishAndLaunch(f, {
		name: "parallel-loops-warn",
		draft: parallelLoopDraft(f.cwd, f.coms, "warning_only"),
		reference: "pl-1",
		brief: "Run parallel review loops",
	});
	assert.equal(launch.manifest.write_scope_mode, "warning_only");
	assert.equal(launch.manifest.lanes, undefined);

	const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));
	const loopA = launch.manifest.review_plan!.loops.find(l => l.target === by.get("build_a")!.instance_id)!;
	const loopB = launch.manifest.review_plan!.loops.find(l => l.target === by.get("build_b")!.instance_id)!;

	const ba1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const ra = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("review_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const bb1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rb = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("review_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const joiner = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("join")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [ba1, ra, bb1, rb, joiner]) await w.start();

	assert.equal(checkoutObservationModeFor(ba1.config), "shared");
	assert.equal(checkoutObservationModeFor(bb1.config), "shared");

	// Both branch builders enter before either exits.
	assert.ok(await ba1.beforeStart(), "build_a rung 1 must enter");
	assert.ok(await bb1.beforeStart(), "build_b rung 1 must enter while build_a is active");

	// Hold build_b active while loop A finishes attempt 1, gets rejected, stops predecessor, and climbs to rung 2.
	writeProjectFile(f.cwd, "src/a/mod.ts", "export const a = 1;\n");
	await ba1.verify({ action: "run", check_id: "check_a", scope: ["src/a/**"], command: "true" });
	await ba1.complete({ status: "success", summary: "build_a attempt 1" });

	// Parked build_a ends its shared observation window while keeping write-path ownership.
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("build_a")!.instance_id), false, "parked build_a must release shared observation");
	const ownA = parseOwnershipRecord(readJson(ownershipPath(launch.manifest.session_dir, by.get("build_a")!.instance_id)), {
		run_id: launch.task_id,
		instance_id: by.get("build_a")!.instance_id,
		node_id: "build_a",
		persona_name: "builder",
		attempt_id: `${by.get("build_a")!.instance_id}.1`,
	});
	assert.equal(ownA.state, "admitted");

	// review_a rejects attempt 1 while build_b stays active.
	assert.ok(await ra.beforeStart(wakeFrom(ba1, by.get("review_a")!.instance_id)), "review_a must enter while build_b is active");
	await ra.complete({ status: "success", summary: "needs rung 2", outputs: { verdict: "reject" } });
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("review_a")!.instance_id), false);

	// Foreign authority cannot advance the factory ladder.
	const foreignAuth = createManagerAuthority();
	await assert.rejects(
		() => f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: foreignAuth }),
		/authority/i,
	);
	assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id).length, 0);

	// Predecessor stopped -> authorized manager launches rung 2 replacement while build_b is still executing!
	markExitedReady(ba1.config);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succA2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id)[0]!;
	assert.equal(succA2Rec.phase, "launching");
	const ba2 = workerFromConfig(t, join(launch.manifest.session_dir, `${succA2Rec.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await ba2.start();
	const ba2Start = await ba2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, by.get("build_a")!.instance_id, succA2Rec.successor_attempt_id, succA2Rec));
	assert.ok(ba2Start, "build_a rung 2 must enter while build_b is still active");
	assert.ok(String(ba2Start?.message?.content ?? "").includes(SHARED_CHECKOUT_REWRITE_NOTE), "replacement prompt must note shared checkout changes");
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("build_b")!.instance_id), true, "build_b must still hold active shared lease when build_a rung 2 starts");
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === succA2Rec.successor_instance_id), true, "build_a rung 2 must hold active shared lease concurrently");

	// Downstream join MUST wait before both branches settle.
	assert.equal(await joiner.beforeStart(), undefined, "join must not start before both loops settle");

	// Now settle build_a rung 2 and review_a (while build_b is still active).
	writeProjectFile(f.cwd, "src/a/mod.ts", "export const a = 2;\n");
	await ba2.verify({ action: "run", check_id: "check_a", scope: ["src/a/**"], command: "true" });
	await ba2.complete({ status: "success", summary: "build_a rung 2" });
	assert.ok(await ra.beforeStart(wakeFrom(ba2, by.get("review_a")!.instance_id)));
	await ra.complete({ status: "success", summary: "approve rung 2", outputs: { verdict: "approve" } });
	assert.deepEqual(
		requireReviewedBuilderAttempt(launch.manifest.session_dir, launch.task_id, loopA, 2),
		{ instance: by.get("build_a")!.instance_id, attempt: 2 },
		"review_a iteration 2 must pair with logical builder build_a attempt 2",
	);
	const pairedA2 = resolveBuilderAttemptRecord(launch.manifest.session_dir, launch.task_id, loopA.target, 2, true);
	assert.equal(pairedA2.instance_id, succA2Rec.successor_instance_id, "attempt 2 record must belong to build_a rung 2 replacement");

	// Join still waits because loop B has not settled.
	assert.equal(await joiner.beforeStart(), undefined, "join must still wait for loop B");

	// Now complete build_b and review_b.
	writeProjectFile(f.cwd, "src/b/mod.ts", "export const b = 1;\n");
	await bb1.verify({ action: "run", check_id: "check_b", scope: ["src/b/**"], command: "true" });
	await bb1.complete({ status: "success", summary: "build_b attempt 1" });
	assert.ok(await rb.beforeStart(wakeFrom(bb1, by.get("review_b")!.instance_id)));
	await rb.complete({ status: "success", summary: "approve loop B", outputs: { verdict: "approve" } });
	assert.deepEqual(
		requireReviewedBuilderAttempt(launch.manifest.session_dir, launch.task_id, loopB, 1),
		{ instance: by.get("build_b")!.instance_id, attempt: 1 },
		"review_b iteration 1 must pair with build_b attempt 1",
	);

	// Overlapping shared observation windows report unknown attribution without failing warning_only work.
	const wsA2 = readJson<{ assessment: { status: string } }>(join(launch.manifest.session_dir, `${succA2Rec.successor_attempt_id}.write-scope.json`));
	const wsB1 = readJson<{ assessment: { status: string } }>(join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.1.write-scope.json`));
	assert.equal(wsA2.assessment.status, "unknown", "overlapping build_a rung 2 must report unknown attribution");
	assert.equal(wsB1.assessment.status, "unknown", "overlapping build_b must report unknown attribution");

	// Join enters once after both loops settle.
	assert.ok(await joiner.beforeStart(wakeFrom(rb, by.get("join")!.instance_id)), "join must enter once both loops settle");
	await joiner.complete({ status: "success", summary: "joined both settled loops" });

	for (const w of [ba2, ra, bb1, rb, joiner]) markExitedReady(w.config);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.settlement?.outcome, "succeeded");
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");
});

test("factory manager loss before replacement leaves work waiting; verified takeover advances exact released run and version without duplicating attempts", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub: pubV1, auth: auth1, inp, launch } = await publishAndLaunch(f, {
		name: "takeover-parallel",
		draft: parallelLoopDraft(f.cwd, f.coms, "warning_only"),
		reference: "tk-1",
		brief: "Takeover mid-escalation",
	});
	assert.equal(launch.manifest.factory_managed?.bound_version, "v1");

	// Publish v2 after input 1 was released: takeover MUST keep advancing v1.
	f.factory({
		action: "update",
		factory_id: pubV1.factory_id,
		authority: auth1,
		expected_version: "v1",
		draft: { ...parallelLoopDraft(f.cwd, f.coms, "blocking"), task: "Factory v2 blocking" },
	});

	const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));
	const ba1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const bb1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await ba1.start();
	await bb1.start();
	assert.ok(await ba1.beforeStart());
	assert.ok(await bb1.beforeStart());

	// build_a fails attempt 1 and stops; build_b stays active.
	await ba1.complete({ status: "failure", summary: "attempt 1 failed" });
	markExitedReady(ba1.config);

	// Manager loses authority right before Host launch -> reverts cleanly to committed with zero duplicate attempt.
	const sched1 = createFactoryQueueScheduler({
		factory: f.factory,
		factoryId: pubV1.factory_id,
		authority: auth1,
		assertAuthority: () => {
			const chain = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id);
			if (chain.length === 1 && chain[0]!.phase === "fencing_original") {
				throw new Error("Simulated manager loss before replacement launch");
			}
		},
	});
	await assert.rejects(() => sched1.advance(), /Simulated manager loss/);
	const afterLoss = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id);
	assert.equal(afterLoss.length, 1);
	assert.equal(afterLoss[0]!.phase, "committed");
	assert.equal(f.configs.filter(c => c.node_id === "build_a").length, 1, "no duplicate attempt launched during manager loss");

	// Old manager is revoked; new manager takes over.
	revokeManagerAuthority(auth1);
	const auth2 = createManagerAuthority();
	f.factory({ action: "takeover", factory_id: pubV1.factory_id, authority: auth2, confirmed_manager_incarnation_id: auth1.incarnation_id });

	await assert.rejects(
		() => f.factory({ action: "advance_run", factory_id: pubV1.factory_id, authority: auth1 }),
		/closed or replaced|authority/i,
	);

	// New manager advances the EXACT released v1 run (warning_only!) while build_b stays active.
	const sched2 = createFactoryQueueScheduler({ factory: f.factory, factoryId: pubV1.factory_id, authority: auth2 });
	await sched2.advance();
	const succChain = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id);
	assert.equal(succChain.length, 1, "takeover must not duplicate the succession record");
	assert.equal(succChain[0]!.phase, "launching");
	assert.equal(f.configs.filter(c => c.node_id === "build_a").length, 2, "exactly one replacement agent launched");

	const succCfg = parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${succChain[0]!.successor_instance_id}.config.json`)));
	assert.equal(succCfg.factory_managed?.bound_version, "v1", "takeover must preserve v1 bound version");
	assert.equal(succCfg.write_scope_mode, "warning_only", "takeover must not substitute v2 blocking mode");
	assert.equal(succCfg.expected_model, "test-provider/strong");

	const ba2 = workerFromConfig(t, join(launch.manifest.session_dir, `${succChain[0]!.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await ba2.start();
	assert.ok(await ba2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, by.get("build_a")!.instance_id, succChain[0]!.successor_attempt_id, succChain[0]!)), "replacement enters while sibling build_b stays active");
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("build_b")!.instance_id), true);

	const ra = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("review_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const rb = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("review_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	const joiner = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("join")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [ra, rb, joiner]) await w.start();

	writeProjectFile(f.cwd, "src/a/mod.ts", "export const a = 1;\n");
	await ba2.verify({ action: "run", check_id: "check_a", scope: ["src/a/**"], command: "true" });
	await ba2.complete({ status: "success", summary: "a ok" });
	assert.ok(await ra.beforeStart(wakeFrom(ba2, by.get("review_a")!.instance_id)));
	await ra.complete({ status: "success", summary: "a approved", outputs: { verdict: "approve" } });

	writeProjectFile(f.cwd, "src/b/mod.ts", "export const b = 1;\n");
	await bb1.verify({ action: "run", check_id: "check_b", scope: ["src/b/**"], command: "true" });
	await bb1.complete({ status: "success", summary: "b ok" });
	assert.ok(await rb.beforeStart(wakeFrom(bb1, by.get("review_b")!.instance_id)));
	await rb.complete({ status: "success", summary: "b approved", outputs: { verdict: "approve" } });

	assert.ok(await joiner.beforeStart(wakeFrom(rb, by.get("join")!.instance_id)));
	await joiner.complete({ status: "success", summary: "joined" });

	for (const w of [ba2, ra, bb1, rb, joiner]) markExitedReady(w.config);
	await sched2.advance();
	const afterDone = f.factory({ action: "inspect", factory_id: pubV1.factory_id });
	assert.equal(afterDone.queue.find(i => i.input_id === inp.input_id)?.disposition, "settled");
	assert.equal(afterDone.capacity.factory_slot, "free");
});

test("second Factory Run cannot reserve the same physical checkout while the first holds it", async t => {
	const f = makeFactoryParallelFixture(t);
	await publishAndLaunch(f, {
		name: "fac-one",
		draft: parallelLoopDraft(f.cwd, f.coms, "warning_only"),
		reference: "r1",
		brief: "first",
	});
	const pub2 = f.factory({ action: "publish", name: "fac-two", sessionModel: FACTORY_LADDER_SESSION_MODEL, draft: parallelLoopDraft(f.cwd, f.coms, "warning_only") });
	const auth2 = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub2.factory_id, authority: auth2 });
	const inp2 = f.factory({ action: "submit", factory_id: pub2.factory_id, authority: auth2, reference: "r2", brief: "second" });

	await assert.rejects(
		() => f.factory({ action: "launch", factory_id: pub2.factory_id, input_id: inp2.input_id, authority: auth2 }),
		/checkout|capacity|held/i,
	);
	assert.equal(f.factory({ action: "inspect", factory_id: pub2.factory_id }).attempts.length, 0, "second factory must not create an attempt while checkout is reserved");
});

test("bound blocking and live-strengthened blocking serialize real sibling workers including through a rung change", async t => {
	for (const mode of ["bound_blocking", "live_strengthened"] as const) {
		const f = makeFactoryParallelFixture(t);
		if (mode === "live_strengthened") {
			writeProjectConfig(f.cwd, { writeScope: { mode: "blocking" } });
		}
		const { pub, auth, launch } = await publishAndLaunch(f, {
			name: `serial-${mode}`,
			draft: parallelLoopDraft(f.cwd, f.coms, mode === "bound_blocking" ? "blocking" : "warning_only"),
			reference: `b-${mode}`,
			brief: "Must serialize",
		});
		assert.equal(launch.manifest.write_scope_mode, "blocking", `${mode}: effective mode must be blocking`);

		const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));
		const ba1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const bb1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await ba1.start();
		await bb1.start();
		assert.equal(checkoutObservationModeFor(ba1.config), "exclusive");
		assert.equal(checkoutObservationModeFor(bb1.config), "exclusive");

		assert.ok(await ba1.beforeStart(), `${mode}: build_a acquires exclusive checkout`);

		// Real build_b worker must wait while build_a holds attempt 1.
		let bbAdmitted = false;
		const bbPromise = bb1.beforeStart().then(res => {
			bbAdmitted = Boolean(res);
			return res;
		});
		await sleep(150);
		assert.equal(bbAdmitted, false, `${mode}: real build_b worker must wait during build_a attempt 1`);

		// build_a fails attempt 1 and advances to rung 2: real build_b MUST STILL wait across the rung transition!
		await ba1.complete({ status: "failure", summary: "climb to rung 2" });
		markExitedReady(ba1.config);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const succA = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id)[0]!;
		const succCfg = parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${succA.successor_instance_id}.config.json`)));
		assert.equal(succCfg.write_scope_mode, "blocking", `${mode}: replacement must preserve blocking mode`);
		assert.equal(checkoutObservationModeFor(succCfg), "exclusive");
		await sleep(150);
		assert.equal(bbAdmitted, false, `${mode}: real build_b worker must still wait during build_a rung transition`);

		// Rung 2 enters, completes, and its loop finalizes/parks? Finish review_a so loop A exits and unblocks build_b.
		const ba2 = workerFromConfig(t, join(launch.manifest.session_dir, `${succA.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await ba2.start();
		assert.ok(await ba2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, by.get("build_a")!.instance_id, succA.successor_attempt_id, succA)));
		await sleep(150);
		assert.equal(bbAdmitted, false, `${mode}: real build_b worker must still wait while build_a rung 2 runs`);

		await ba2.complete({ status: "failure", summary: "end loop A" });
		markExitedReady(ba2.config);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.ok(await bbPromise, `${mode}: real build_b worker proceeds once loop A releases exclusive hold`);
	}
});

test("bundled factory templates keep blocking write_scope_mode unchanged", t => {
	const f = makeFactoryParallelFixture(t);
	writeFileSync(join(f.agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			fast: { model: "test-provider/fast", thinking: "low" },
			build: { model: "test-provider/build", thinking: "medium" },
			reason: { model: "test-provider/reason", thinking: "high" },
		},
	}, null, 2));
	const templates = listTemplates({ projectCwd: f.cwd, agentDir: f.agentDir });
	assert.ok(templates.length > 0);
	for (const entry of templates) {
		const loaded = materializeTemplate(entry.name, { projectCwd: f.cwd, agentDir: f.agentDir });
		const prepared = f.service.prepareDefinition({ ...loaded.draft, project_cwd: f.cwd, coms_extension: f.coms }, FACTORY_LADDER_SESSION_MODEL);
		assert.equal(prepared.write_scope_mode, "blocking", `bundled template ${entry.name} must stay blocking`);
	}
});

test("unfenced writer retains capacity, blocks real sibling reviewer worker without cancelling sibling, refuses fresh heartbeat, and clears after heartbeat ages", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "unfenced-parallel",
		draft: parallelLoopDraft(f.cwd, f.coms, "warning_only"),
		reference: "uf-1",
		brief: "Unfenced writer test",
	});
	const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));

	const ba1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const bb1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rb = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("review_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [ba1, bb1, rb]) await w.start();
	assert.ok(await ba1.beforeStart());
	assert.ok(await bb1.beforeStart());

	// build_a fails attempt 1 while its PID remains alive (unfenced writer). build_b stays active.
	await ba1.complete({ status: "failure", summary: "attempt 1 failed" });
	markAliveReady(ba1.config);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id)[0]!;
	assert.equal(succRec.phase, "uncertain");
	assert.equal(f.configs.filter(c => c.node_id === "build_a").length, 1, "no replacement may start while writer is unfenced");

	// Factory retains capacity and refuses unsafe settlement.
	const unsafeSettle = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(unsafeSettle.settled, false);
	assert.ok(unsafeSettle.settlement?.resume_risk.some(r => r.includes(by.get("build_a")!.instance_id)), "resume_risk must name live unfenced build_a");
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "held");

	// Previously admitted sibling build_b is NOT cancelled solely for fencing failure and completes with unknown attribution.
	assert.equal(existsSync(dispositionPath(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.1`)), false, "fencing failure must not cancel already-admitted sibling");
	writeProjectFile(f.cwd, "src/b/mod.ts", "export const b = 1;\n");
	await bb1.verify({ action: "run", check_id: "check_b", scope: ["src/b/**"], command: "true" });
	const bb1Done = await bb1.complete({ status: "success", summary: "sibling finished despite fencing failure" });
	assert.equal(bb1Done.isError, undefined, bb1Done.content?.[0]?.text);
	const wsB = readJson<{ assessment: { status: string; reason?: string } }>(join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.1.write-scope.json`));
	assert.equal(wsB.assessment.status, "unknown", "admitted sibling overlapping unfenced writer must not claim clean attribution");
	assert.match(wsB.assessment.reason ?? "", /uncertain writer/i, "overlap reason must name uncertain writer");

	// Real review_b worker waits while unfenced build_a holds the checkout.
	let reviewBAdmitted = false;
	const reviewBPromise = rb.beforeStart(wakeFrom(bb1, by.get("review_b")!.instance_id)).then(res => {
		reviewBAdmitted = Boolean(res);
		return res;
	});
	await sleep(150);
	assert.equal(reviewBAdmitted, false, "real review_b worker must wait while unfenced writer holds checkout");

	// Verified recovery: cancel run and exit all processes; fresh heartbeat (< 30s) temporarily blocks clearance,
	// and once aged (> 30s) clear_hold succeeds, releases capacity, and lets new work admit cleanly.
	await f.factory({
		action: "cancel_run",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		authority: auth,
		confirm: async () => true,
	});
	markExitedReady(ba1.config);
	markLeaseExited(f.cwd, launch.manifest.session_dir, by.get("build_a")!.instance_id);
	markExitedReady(bb1.config);
	markLeaseExited(f.cwd, launch.manifest.session_dir, by.get("build_b")!.instance_id);
	for (const nodeId of ["review_a", "review_b", "join"] as const) {
		const entry = by.get(nodeId)!;
		markExitedReady(parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${entry.instance_id}.config.json`))));
	}
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	// Fresh working heartbeat temporarily blocks clear_hold without deleting evidence by hand.
	const freshObs = f.service.settlementObservations(launch.task_id, f.cwd);
	if (freshObs.resume_risk.some(r => /reported working recently/i.test(r))) {
		await assert.rejects(
			() => f.factory({
				action: "clear_hold",
				factory_id: pub.factory_id,
				input_id: inp.input_id,
				attempt_id: launch.attempt_id,
				task_id: launch.task_id,
				authority: auth,
				confirm: async () => ({ reason: "Too early", evidence: "Fresh heartbeat", acknowledged_unknown_effects: true }),
			}),
			/reported working recently/i,
		);
	}

	// Age the heartbeat instead of deleting the file.
	ageProgressHeartbeat(launch.manifest.session_dir, by.get("build_a")!.instance_id, 60_000);
	ageProgressHeartbeat(launch.manifest.session_dir, by.get("build_b")!.instance_id, 60_000);
	const clearedObs = f.service.settlementObservations(launch.task_id, f.cwd);
	assert.equal(clearedObs.execution_settlement.state, "unknown");
	assert.deepEqual(clearedObs.resume_risk, []);

	const cleared = await f.factory({
		action: "clear_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		authority: auth,
		confirm: async () => ({
			reason: "Verified unfenced writer exited",
			evidence: "Process confirmed dead and heartbeat aged",
			acknowledged_unknown_effects: true,
		}),
	});
	assert.equal(cleared.cleared, true);
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");

	// Shut down the waiting review_b worker cleanly so it doesn't hold a timer after test exit.
	await rb.shutdown("quit");
	await reviewBPromise.catch(() => undefined);

	const recoveredLease = await acquireCheckoutObservation({
		projectCwd: f.cwd,
		runId: "post-recovery-run",
		nodeId: "after",
		instanceId: "a1-after",
		attemptId: "a1-after.1",
		mode: "shared",
		waitMs: 500,
	});
	assert.equal(recoveredLease.valid(), true);
	recoveredLease.release();
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === by.get("build_a")!.instance_id), false, "retired hold must be cleared from registry");
});

test("clear_hold retires never_ready and unusable_pgid holds only with verified terminal closure and removed corrupt pgid record", async t => {
	// Case A: never_ready hold stays blocked while terminal closure fails, and retires once verified closed.
	for (const closeShouldFail of [true, false] as const) {
		const f = makeFactoryParallelFixture(t);
		const { pub, auth, inp, launch } = await publishAndLaunch(f, {
			name: `never-ready-${closeShouldFail ? "live" : "closed"}`,
			draft: {
				topology: "chain",
				task: "Never-ready hold clearance",
				project_cwd: f.cwd,
				coms_extension: f.coms,
				write_scope_mode: "warning_only",
				agents: [{ node_id: "build", persona: "builder", write_paths: ["src/a/**"], sub_task: "Build" }],
			},
			reference: "nr-1",
			brief: "Never ready",
		});
		const root = launch.manifest.pane_manifest[0]!;
		const rootCfg = parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${root.instance_id}.config.json`)));

		const w1 = workerFromConfig(t, join(launch.manifest.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "attempt 1 failed" });
		markExitedReady(rootCfg);

		holdCheckoutObservationForSuccession({
			projectCwd: f.cwd,
			sessionDir: launch.manifest.session_dir,
			runId: launch.task_id,
			nodeId: root.node_id,
			instanceId: `${root.instance_id}-s2`,
			attemptId: `${root.instance_id}-s2.2`,
			cooperationGroup: nodeCooperationGroupForRoot(launch.task_id, root.instance_id, launch.manifest),
			writerMaySurvive: true,
			neverReady: true,
		});
		const heldBefore = registryLeases(f.cwd).find(l => l.run_id === launch.task_id && l.never_ready === true);
		assert.ok(heldBefore);
		assert.equal(heldBefore.pid, undefined);
		assert.equal(heldBefore.process_group_id, undefined);

		await assert.rejects(
			() => acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 120 }),
			new RegExp(`holder:.*run_id=${launch.task_id}`),
		);

		if (closeShouldFail) {
			f.onTabClose.set(root.tab_id!, async () => { throw new Error("terminal still open"); });
		}
		await f.factory({
			action: "cancel_run",
			factory_id: pub.factory_id,
			input_id: inp.input_id,
			attempt_id: launch.attempt_id,
			task_id: launch.task_id,
			authority: auth,
			confirm: async () => true,
		});
		ageProgressHeartbeat(launch.manifest.session_dir, root.instance_id, 60_000);
		const cleared = await f.factory({
			action: "clear_hold",
			factory_id: pub.factory_id,
			input_id: inp.input_id,
			attempt_id: launch.attempt_id,
			task_id: launch.task_id,
			authority: auth,
			confirm: async () => ({
				reason: "No readiness recorded",
				evidence: "Verified host state",
				acknowledged_unknown_effects: true,
			}),
		});
		assert.equal(cleared.cleared, true);
		assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");

		if (closeShouldFail) {
			assert.ok(registryLeases(f.cwd).some(l => l.run_id === launch.task_id && l.never_ready === true), "unverified close must keep never_ready hold");
			await assert.rejects(
				() => acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe-after", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 120 }),
				new RegExp(`holder:.*run_id=${launch.task_id}`),
			);
		} else {
			assert.equal(cleared.retirement_diagnostics, undefined, `unexpected retirement diagnostics: ${JSON.stringify(cleared.retirement_diagnostics)}`);
			assert.equal(registryLeases(f.cwd).some(l => l.run_id === launch.task_id), false, "verified close after clear_hold must retire never_ready hold");
			const inp2 = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "nr-2", brief: "Next run" });
			const launch2 = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp2.input_id, authority: auth });
			const nextW = workerFromConfig(t, join(launch2.manifest.session_dir, `${launch2.manifest.pane_manifest[0]!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
			await nextW.start();
			assert.ok(await nextW.beforeStart(), "next Factory run's first Attempt must admit cleanly after never_ready hold retires");
		}
	}

	// Case B: unusable_pgid hold stays blocked while corrupt .pgid.json exists, and retires once removed and terminals closed.
	{
		const f = makeFactoryParallelFixture(t);
		const { pub, auth, inp, launch } = await publishAndLaunch(f, {
			name: "unusable-pgid-clear",
			draft: {
				topology: "chain",
				task: "Unusable pgid hold clearance",
				project_cwd: f.cwd,
				coms_extension: f.coms,
				write_scope_mode: "warning_only",
				agents: [{ node_id: "build", persona: "builder", write_paths: ["src/a/**"], sub_task: "Build" }],
			},
			reference: "up-1",
			brief: "Unusable pgid",
		});
		const root = launch.manifest.pane_manifest[0]!;
		const rootCfg = parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${root.instance_id}.config.json`)));
		const pgidFile = commandProcessGroupPath(launch.manifest.session_dir, root.instance_id);
		writeFileSync(pgidFile, "{corrupt");

		holdCheckoutObservationForUnusableProcessGroup({
			projectCwd: f.cwd,
			sessionDir: launch.manifest.session_dir,
			runId: launch.task_id,
			nodeId: root.node_id,
			instanceId: root.instance_id,
			attemptId: root.attempt_id ?? `${root.instance_id}.1`,
		});
		markExitedReady(rootCfg);
		await f.factory({
			action: "cancel_run",
			factory_id: pub.factory_id,
			input_id: inp.input_id,
			attempt_id: launch.attempt_id,
			task_id: launch.task_id,
			authority: auth,
			confirm: async () => true,
		});
		ageProgressHeartbeat(launch.manifest.session_dir, root.instance_id, 60_000);

		const cleared = await f.factory({
			action: "clear_hold",
			factory_id: pub.factory_id,
			input_id: inp.input_id,
			attempt_id: launch.attempt_id,
			task_id: launch.task_id,
			authority: auth,
			confirm: async () => ({
				reason: "Corrupt pgid verified dead",
				evidence: "Process group gone",
				acknowledged_unknown_effects: true,
			}),
		});
		assert.equal(cleared.cleared, true);

		await assert.rejects(
			() => acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe-pgid", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 120 }),
			new RegExp(`holder:.*run_id=${launch.task_id}`),
		);

		rmSync(pgidFile, { force: true });
		const admitted = await acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe-pgid-after", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 500 });
		assert.equal(admitted.valid(), true);
		admitted.release();
	}
});

test("manager-authorised recover_node_hold settles one stopped node's uncertain hold on rung 2 so an independent real reviewer worker finishes and settles without restart", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "recover-node-parallel",
		draft: { ...parallelLoopDraft(f.cwd, f.coms, "warning_only"), restart: true },
		reference: "rn-1",
		brief: "Per-node recovery",
	});
	const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));
	const loopB = launch.manifest.review_plan!.loops.find(l => l.target === by.get("build_b")!.instance_id)!;

	const ba1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const bb1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rb = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("review_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	for (const w of [ba1, bb1, rb]) await w.start();

	assert.ok(await ba1.beforeStart());
	assert.ok(await bb1.beforeStart());

	// build_a fails attempt 1 -> climbs to rung 2, then rung 2 fails fencing -> uncertain on rung 2 (index 1)!
	await ba1.complete({ status: "failure", summary: "attempt 1 failed" });
	markExitedReady(ba1.config);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succ2 = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id)[0]!;
	const ba2 = workerFromConfig(t, join(launch.manifest.session_dir, `${succ2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await ba2.start();
	await ba2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, by.get("build_a")!.instance_id, succ2.successor_attempt_id, succ2));
	markAliveReady(ba2.config);
	updateNodeSuccession(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id, succ2.sequence, () => ({ phase: "uncertain", error: "unproven stop on rung 2" }));
	holdCheckoutObservationForSuccession({
		projectCwd: f.cwd,
		sessionDir: launch.manifest.session_dir,
		runId: launch.task_id,
		nodeId: "build_a",
		instanceId: succ2.successor_instance_id,
		attemptId: succ2.successor_attempt_id,
		cooperationGroup: nodeCooperationGroupForRoot(launch.task_id, by.get("build_a")!.instance_id, launch.manifest),
		writerMaySurvive: true,
		pid: process.pid,
	});

	// Sibling build_b completes attempt 1 without being cancelled, and real review_b worker waits on build_a's hold.
	writeProjectFile(f.cwd, "src/b/mod.ts", "export const b = 1;\n");
	await bb1.verify({ action: "run", check_id: "check_b", scope: ["src/b/**"], command: "true" });
	await bb1.complete({ status: "success", summary: "build_b completed" });
	let reviewBAdmitted = false;
	const reviewBPromise = rb.beforeStart(wakeFrom(bb1, by.get("review_b")!.instance_id)).then(res => {
		reviewBAdmitted = Boolean(res);
		return res;
	});
	await sleep(150);
	assert.equal(reviewBAdmitted, false, "real review_b worker must wait while build_a holds uncertain checkout");

	// Foreign authority cannot recover the node hold.
	const foreignAuth = createManagerAuthority();
	await assert.rejects(
		() => f.factory({
			action: "recover_node_hold",
			factory_id: pub.factory_id,
			input_id: inp.input_id,
			attempt_id: launch.attempt_id,
			task_id: launch.task_id,
			node_id: "build_a",
			authority: foreignAuth,
		}),
		/authority/i,
	);

	// While build_a rung 2 is still alive, recover_node_hold refuses and keeps the hold.
	const whileLive = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_a",
		authority: auth,
	});
	assert.equal(whileLive.recovered, false);
	assert.ok(whileLive.kept_holds.length > 0);
	assert.equal(reviewBAdmitted, false);

	// Once build_a rung 2 stops, manager-authorised recover_node_hold settles its hold and records rung 2 (BUG-215).
	markExitedReady(ba2.config);
	markLeaseExited(f.cwd, launch.manifest.session_dir, succ2.successor_instance_id);
	const recovered = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_a",
		authority: auth,
	});
	assert.equal(recovered.recovered, true, recovered.reason);
	assert.equal(recovered.settled_successions, 1);
	assert.deepEqual(recovered.kept_holds, []);
	assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id)[0]?.checkout_hold_settled, true);
	const finalA = readJson<{ last_rung_index: number; last_try_in_rung: number; last_model: string }>(join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.ladder-final.json`));
	assert.equal(finalA.last_rung_index, 1, "recovered final record must reflect rung 2 index");
	assert.equal(finalA.last_try_in_rung, 1, "recovered final record must reflect rung 2 try count");
	assert.equal(finalA.last_model, "test-provider/strong");

	// Real review_b worker unblocks automatically and approves loop B (without cancelling loop B).
	assert.ok(await reviewBPromise, "real review_b worker must proceed after build_a hold recovery");
	await rb.complete({ status: "success", summary: "approve loop B", outputs: { verdict: "approve" } });
	assert.deepEqual(
		requireReviewedBuilderAttempt(launch.manifest.session_dir, launch.task_id, loopB, 1),
		{ instance: by.get("build_b")!.instance_id, attempt: 1 },
	);
	assert.equal(existsSync(dispositionPath(launch.manifest.session_dir, `${by.get("review_b")!.instance_id}.1`)), false, "review_b must not be cancelled");

	// Re-running advance_run must NOT re-place the settled hold.
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(registryLeases(f.cwd).some(l => l.instance_id === succ2.successor_instance_id && l.writer_may_survive === true), false);

	// Real joiner observes loop A failed/blocked and settles as blocked without starting.
	const joiner = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("join")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await joiner.start();
	assert.equal(await joiner.beforeStart(wakeFrom(rb, by.get("join")!.instance_id)), undefined, "join must not run when loop A failed/blocked");

	for (const nodeId of ["build_b", "review_a", "review_b", "join"] as const) {
		const entry = by.get(nodeId)!;
		markExitedReady(parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${entry.instance_id}.config.json`))));
		ageProgressHeartbeat(launch.manifest.session_dir, entry.instance_id, 60_000);
	}
	ageProgressHeartbeat(launch.manifest.session_dir, by.get("build_a")!.instance_id, 60_000);
	ageProgressHeartbeat(launch.manifest.session_dir, succ2.successor_instance_id, 60_000);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.ok(settled.settlement?.outcome === "failed" || settled.settlement?.outcome === "blocked", `expected failed/blocked outcome, got ${settled.settlement?.outcome}`);
	assert.equal(settled.restart_pending, undefined, "recovered unknown-effects run must never queue an automatic Restart");
	assert.match(settled.restart_unavailable_reason ?? "", /unknown effects/i);
	const inspected = f.factory({ action: "inspect", factory_id: pub.factory_id });
	assert.equal(inspected.capacity.factory_slot, "free");
	assert.equal(inspected.queue.find(i => i.input_id === inp.input_id)?.pending_restart, undefined);
	assert.equal(registryLeases(f.cwd).some(l => l.run_id === launch.task_id), false);
});

test("clear_hold keeps never_ready hold while replacement terminal stays open across failing retries, and retires once host recovers during Run 2", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "never-ready-replacement-retry",
		draft: {
			topology: "chain",
			task: "Replacement close failure retry",
			project_cwd: f.cwd,
			coms_extension: f.coms,
			write_scope_mode: "warning_only",
			agents: [{ node_id: "build", persona: "builder", write_paths: ["src/a/**"], sub_task: "Build" }],
		},
		reference: "nr-rep-1",
		brief: "Replacement close retry",
	});
	const root = launch.manifest.pane_manifest[0]!;
	const rootCfg = parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${root.instance_id}.config.json`)));

	const w1 = workerFromConfig(t, join(launch.manifest.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed" });
	markExitedReady(rootCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succ = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, root.instance_id)[0]!;
	assert.ok(succ.tab_id, "expected replacement succession to record tab_id");

	rmSync(readyPath(launch.manifest.session_dir, succ.successor_instance_id), { force: true });
	const liveManifest = f.service.store.load(launch.task_id, f.cwd);
	liveManifest.pane_manifest[0]!.status = "closed";
	f.service.store.save(liveManifest);
	updateNodeSuccession(launch.manifest.session_dir, launch.task_id, root.instance_id, succ.sequence, () => ({ phase: "uncertain", error: "never became ready" }));
	holdCheckoutObservationForSuccession({
		projectCwd: f.cwd,
		sessionDir: launch.manifest.session_dir,
		runId: launch.task_id,
		nodeId: root.node_id,
		instanceId: succ.successor_instance_id,
		attemptId: succ.successor_attempt_id,
		cooperationGroup: nodeCooperationGroupForRoot(launch.task_id, root.instance_id, launch.manifest),
		writerMaySurvive: true,
		neverReady: true,
	});
	ageProgressHeartbeat(launch.manifest.session_dir, root.instance_id, 60_000);

	let failReplacementClose = true;
	f.onTabClose.set(succ.tab_id!, async () => {
		if (failReplacementClose) throw new Error("replacement terminal busy");
	});

	const cleared = await f.factory({
		action: "clear_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		authority: auth,
		confirm: async () => ({
			reason: "Cleared after host outage",
			evidence: "Operator will retry terminal close",
			acknowledged_unknown_effects: true,
		}),
	});
	assert.equal(cleared.cleared, true);
	assert.ok(cleared.retirement_diagnostics?.some(d => /replacement terminal busy/i.test(d.reason)), "clear_hold must report replacement close failure");
	assert.equal(existsSync(join(launch.manifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE)), false, "closure marker must not be written on failed close");

	// Retrying settle_run while Host is STILL failing MUST keep Run 1's hold (BUG-216)!
	const stillFailing = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.ok(stillFailing.retirement_diagnostics?.some(d => /replacement terminal busy/i.test(d.reason)), "retry against still-failing Host must still report failure");
	assert.equal(registryLeases(f.cwd).some(l => l.run_id === launch.task_id), true, "tab must stay open and hold must stay locked while close fails");

	// Run 2 launches while Run 1's hold is still unretired; launch surfaces retirement_diagnostics (BUG-217).
	const inp2 = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "nr-rep-2", brief: "Second run while host failing" });
	const launch2 = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp2.input_id, authority: auth });
	assert.ok(launch2.retirement_diagnostics?.some(d => /replacement terminal busy/i.test(d.reason)), "launch must propagate pre-launch retirement diagnostics");
	const root2 = launch2.manifest.pane_manifest[0]!;
	const root2Cfg = parseWorkerConfig(readJson(join(launch2.manifest.session_dir, `${root2.instance_id}.config.json`)));

	// Restore Host while Run 2 is still active and held; scheduler.advance() retries Run 1's hold automatically (BUG-217)!
	failReplacementClose = false;
	const sched = createFactoryQueueScheduler({ factory: f.factory, factoryId: pub.factory_id, authority: auth });
	await sched.advance();
	assert.equal(existsSync(join(launch.manifest.session_dir, FACTORY_TERMINALS_CLOSED_FILE)), true);
	assert.equal(registryLeases(f.cwd).some(l => l.run_id === launch.task_id), false);

	markExitedReady(root2Cfg);
	ageProgressHeartbeat(launch2.manifest.session_dir, root2.instance_id, 60_000);
	const cleared2 = await f.factory({
		action: "clear_hold",
		factory_id: pub.factory_id,
		input_id: inp2.input_id,
		attempt_id: launch2.attempt_id,
		task_id: launch2.task_id,
		authority: auth,
		confirm: async () => ({ reason: "Clean up Run 2", evidence: "Exited", acknowledged_unknown_effects: true }),
	});
	assert.equal(cleared2.cleared, true);

	const admitted = await acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe-rep-ok", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 500 });
	assert.equal(admitted.valid(), true);
	admitted.release();
});

test("recover_node_hold checks and closes review-loop fallback persona before releasing hold and settles without Restart", async t => {
	const f = makeFactoryParallelFixture(t);
	writeFileSync(join(f.agentsDir, "specialist.md"), [
		"---",
		"name: specialist",
		"description: Fallback specialist",
		"tools: read, bash, edit, write",
		"model: m2",
		"---",
		"Fix escalated work.",
		"",
	].join("\n"));
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "recover-fallback-guard",
		draft: {
			topology: "graph",
			task: "Fallback recovery guard",
			project_cwd: f.cwd,
			coms_extension: f.coms,
			write_scope_mode: "warning_only",
			restart: true,
			agents: [
				{ node_id: "build_a", persona: "builder", write_paths: ["src/a/**"], sub_task: "Build A" },
				{
					node_id: "review_a",
					persona: "reviewer",
					depends_on: ["build_a"],
					sub_task: "Review A",
					decision: {
						on_reject: "build_a",
						field: "verdict",
						approve: "approve",
						reject: "reject",
						structured_review: true,
						fallback: { persona: "specialist" },
					},
				},
			],
		},
		reference: "fb-rec-1",
		brief: "Fallback guard",
	});
	const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));
	const loopA = launch.manifest.review_plan!.loops.find(l => l.target === by.get("build_a")!.instance_id)!;
	const fbId = loopA.fallback!.instance_id!;

	const ba1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await ba1.start();
	await ba1.beforeStart();
	await ba1.complete({ status: "failure", summary: "attempt 1 failed" });
	markExitedReady(ba1.config);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succ2 = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id)[0]!;
	const ba2 = workerFromConfig(t, join(launch.manifest.session_dir, `${succ2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await ba2.start();
	await ba2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, by.get("build_a")!.instance_id, succ2.successor_attempt_id, succ2));
	await ba2.complete({ status: "failure", summary: "attempt 2 failed" });
	markExitedReady(ba2.config);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	const esc = readJson<{ tab_id?: string; fallback_instance_id: string }>(join(launch.manifest.session_dir, `${loopA.reviewer}.escalation.json`));
	assert.equal(esc.fallback_instance_id, fbId);
	assert.ok(esc.tab_id, "expected fallback escalation to record tab_id");
	holdCheckoutObservationForSuccession({
		projectCwd: f.cwd,
		sessionDir: launch.manifest.session_dir,
		runId: launch.task_id,
		nodeId: "build_a",
		instanceId: by.get("build_a")!.instance_id,
		attemptId: `${by.get("build_a")!.instance_id}.1`,
		cooperationGroup: nodeCooperationGroupForRoot(launch.task_id, by.get("build_a")!.instance_id, launch.manifest),
		writerMaySurvive: true,
		pid: DEAD_PID,
	});

	// Case A: fallback is live -> recover_node_hold refuses.
	markAliveReady(ba1.config, fbId, "test-provider/strong");
	const liveFallback = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_a",
		authority: auth,
	});
	assert.equal(liveFallback.recovered, false);
	assert.ok(liveFallback.kept_holds.some(h => h.instance_id === fbId));

	// Case B: fallback exits, but its terminal cannot be closed -> recover_node_hold refuses and keeps hold.
	markExitedReady(ba1.config, fbId, "test-provider/strong");
	let failFbClose = true;
	f.onTabClose.set(esc.tab_id!, async () => {
		if (failFbClose) throw new Error("fallback terminal still open");
	});
	const unclosedFallback = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_a",
		authority: auth,
	});
	assert.equal(unclosedFallback.recovered, false);
	assert.match(unclosedFallback.reason, /fallback terminal still open/i);
	await assert.rejects(
		() => acquireCheckoutObservation({ projectCwd: f.cwd, runId: "probe-fb", nodeId: "probe", instanceId: "probe", attemptId: "probe.1", mode: "shared", waitMs: 120 }),
		new RegExp(`holder:.*run_id=${launch.task_id}`),
	);

	// Case C: fallback terminal closes cleanly -> recover_node_hold succeeds, releases hold, and settles failed without Restart.
	failFbClose = false;
	const closedFallback = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_a",
		authority: auth,
	});
	assert.equal(closedFallback.recovered, true, closedFallback.reason);
	assert.equal(registryLeases(f.cwd).some(l => l.run_id === launch.task_id && l.writer_may_survive === true), false);

	markExitedReady(parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${by.get("review_a")!.instance_id}.config.json`))));
	ageProgressHeartbeat(launch.manifest.session_dir, by.get("review_a")!.instance_id, 60_000);
	ageProgressHeartbeat(launch.manifest.session_dir, fbId, 60_000);
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.ok(settled.settlement?.outcome === "failed" || settled.settlement?.outcome === "blocked", `expected failed/blocked outcome, got ${settled.settlement?.outcome}`);
	assert.equal(settled.restart_pending, undefined, "recovered fallback with unknown effects must not queue an automatic Restart");
	assert.match(settled.restart_unavailable_reason ?? "", /unknown effects/i);
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");
});

test("recover_node_hold settles a never-ready uncertain fallback without queuing automatic Restart", async t => {
	const f = makeFactoryParallelFixture(t);
	writeFileSync(join(f.agentsDir, "specialist.md"), [
		"---",
		"name: specialist",
		"description: Fallback specialist",
		"tools: read, bash, edit, write",
		"model: m2",
		"---",
		"Fix escalated work.",
		"",
	].join("\n"));
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "recover-never-ready-fallback",
		draft: {
			topology: "graph",
			task: "Never-ready fallback settle",
			project_cwd: f.cwd,
			coms_extension: f.coms,
			write_scope_mode: "warning_only",
			restart: true,
			agents: [
				{ node_id: "build_a", persona: "builder", write_paths: ["src/a/**"], sub_task: "Build A" },
				{
					node_id: "review_a",
					persona: "reviewer",
					depends_on: ["build_a"],
					sub_task: "Review A",
					decision: {
						on_reject: "build_a",
						field: "verdict",
						approve: "approve",
						reject: "reject",
						structured_review: true,
						fallback: { persona: "specialist" },
					},
				},
			],
		},
		reference: "fb-nr-1",
		brief: "Never ready fallback",
	});
	const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));
	const loopA = launch.manifest.review_plan!.loops.find(l => l.target === by.get("build_a")!.instance_id)!;
	const fbId = loopA.fallback!.instance_id!;

	const ba1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_a")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await ba1.start();
	await ba1.beforeStart();
	await ba1.complete({ status: "failure", summary: "attempt 1 failed" });
	markExitedReady(ba1.config);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succ2 = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, by.get("build_a")!.instance_id)[0]!;
	const ba2 = workerFromConfig(t, join(launch.manifest.session_dir, `${succ2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await ba2.start();
	await ba2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, by.get("build_a")!.instance_id, succ2.successor_attempt_id, succ2));
	await ba2.complete({ status: "failure", summary: "attempt 2 failed" });
	markExitedReady(ba2.config);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	rmSync(readyPath(launch.manifest.session_dir, fbId), { force: true });
	const escPath = join(launch.manifest.session_dir, `${loopA.reviewer}.escalation.json`);
	const esc = readJson<Record<string, unknown>>(escPath);
	atomicJson(escPath, { ...esc, phase: "uncertain", error: "fallback never became ready" });
	holdCheckoutObservationForSuccession({
		projectCwd: f.cwd,
		sessionDir: launch.manifest.session_dir,
		runId: launch.task_id,
		nodeId: "build_a",
		instanceId: fbId,
		attemptId: `${fbId}.3`,
		cooperationGroup: nodeCooperationGroupForRoot(launch.task_id, by.get("build_a")!.instance_id, launch.manifest),
		writerMaySurvive: true,
		neverReady: true,
	});

	const recovered = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_a",
		authority: auth,
	});
	assert.equal(recovered.recovered, true, recovered.reason);
	markExitedReady(parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${by.get("review_a")!.instance_id}.config.json`))));
	ageProgressHeartbeat(launch.manifest.session_dir, by.get("review_a")!.instance_id, 60_000);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.ok(settled.settlement?.outcome === "failed" || settled.settlement?.outcome === "blocked", `expected failed/blocked outcome, got ${settled.settlement?.outcome}`);
	assert.equal(settled.restart_pending, undefined, "never-ready fallback recovery must not queue an automatic Restart");
	assert.match(settled.restart_unavailable_reason ?? "", /unknown effects/i);
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");
});

test("recover_node_hold refuses healthy succeeded or starting nodes without modifying state", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "recover-wrong-node",
		draft: parallelLoopDraft(f.cwd, f.coms, "warning_only"),
		reference: "wn-1",
		brief: "Wrong node guard",
	});
	const by = new Map(launch.manifest.pane_manifest.map(e => [e.node_id, e]));

	const bb1 = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await bb1.start();
	await bb1.beforeStart();
	writeProjectFile(f.cwd, "src/b/mod.ts", "export const b = 1;\n");
	await bb1.verify({ action: "run", check_id: "check_b", scope: ["src/b/**"], command: "true" });
	await bb1.complete({ status: "success", summary: "build_b succeeded" });
	markExitedReady(bb1.config);

	const onSucceeded = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_b",
		authority: auth,
	});
	assert.equal(onSucceeded.recovered, false);
	assert.match(onSucceeded.reason, /no uncertain/i);
	assert.equal(existsSync(join(launch.manifest.session_dir, `${by.get("build_b")!.instance_id}.ladder-final.json`)), false);
	const rb = workerFromConfig(t, join(launch.manifest.session_dir, `${by.get("review_b")!.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await rb.start();
	assert.ok(await rb.beforeStart(wakeFrom(bb1, by.get("review_b")!.instance_id)), "reviewer for healthy build_b must still admit");

	rmSync(readyPath(launch.manifest.session_dir, by.get("build_a")!.instance_id), { force: true });
	const onStarting = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "build_a",
		authority: auth,
	});
	assert.equal(onStarting.recovered, false);
	assert.match(onStarting.reason, /no uncertain/i);
	assert.equal(f.service.store.load(launch.task_id, f.cwd).pane_manifest.find(e => e.node_id === "build_a")?.status, "released");
});

test("recover_node_hold records failed outcome for command node, preserves command_evidence, releases ownership, and settles without Restart", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "recover-command-outcome",
		draft: {
			topology: "chain",
			task: "Command recovery outcome",
			project_cwd: f.cwd,
			coms_extension: f.coms,
			write_scope_mode: "warning_only",
			restart: { max_restarts: 1 },
			agents: [{ node_id: "check", kind: "command", command: "true", args: [], write_paths: ["src/a/**"], sub_task: "Run check" }],
		},
		reference: "cmd-rec-1",
		brief: "Recover stopped command node",
	});
	const cmd = launch.manifest.pane_manifest[0]!;
	const cmdCfg = parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${cmd.instance_id}.config.json`)));
	markExitedReady(cmdCfg);
	const pgFile = commandProcessGroupPath(launch.manifest.session_dir, cmd.instance_id);
	rmSync(pgFile, { force: true });

	const nowIso = new Date().toISOString();
	const commandEvidence = {
		version: 1 as const,
		command: "true",
		args: [],
		working_directory: f.cwd,
		exit_code: 1,
		signal: null,
		termination_error: "unconfirmed process group stop",
		started_at: nowIso,
		finished_at: nowIso,
		duration_ms: 10,
		stdout_bytes: 0,
		stderr_bytes: 0,
	};
	const identity = {
		run_id: launch.task_id,
		node_id: cmd.node_id,
		persona_name: cmd.persona_name,
		instance_id: cmd.instance_id,
		...(cmd.attempt_id !== undefined ? { attempt_id: cmd.attempt_id } : {}),
	};
	atomicJson(
		dispositionPath(launch.manifest.session_dir, cmd.instance_id),
		dispositionRecord(
			{ task_id: launch.task_id, node_id: cmd.node_id, persona_name: cmd.persona_name, instance_id: cmd.instance_id, ...(cmd.attempt_id !== undefined ? { attempt_id: cmd.attempt_id } : {}) },
			"needs_attention",
			"unconfirmed command termination",
			[],
			nowIso,
			commandEvidence,
		),
	);
	atomicJson(
		ownershipPath(launch.manifest.session_dir, cmd.instance_id),
		ownershipRecord({
			identity,
			state: "admitted",
			write_paths: ["src/a/**"],
			read_paths: [],
			waiting_for: [],
			startup_seen: true,
			admitted_at: nowIso,
		}),
	);
	holdCheckoutObservationForUnusableProcessGroup({
		projectCwd: f.cwd,
		sessionDir: launch.manifest.session_dir,
		runId: launch.task_id,
		nodeId: cmd.node_id,
		instanceId: cmd.instance_id,
		attemptId: cmd.attempt_id ?? `${cmd.instance_id}.1`,
	});

	const recovered = await f.factory({
		action: "recover_node_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		node_id: "check",
		authority: auth,
	});
	assert.equal(recovered.recovered, true, recovered.reason);

	const own = parseOwnershipRecord(readJson(ownershipPath(launch.manifest.session_dir, cmd.instance_id)), identity);
	assert.equal(own.state, "released");

	const disp = parseDisposition(readJson(dispositionPath(launch.manifest.session_dir, cmd.instance_id)), identity);
	assert.equal(disp.state, "blocked");
	assert.deepEqual(disp.command_evidence, commandEvidence);
	assert.equal(existsSync(join(launch.manifest.session_dir, `${cmd.instance_id}.hold-recovered.json`)), true);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.settlement?.outcome, "blocked");
	assert.equal(settled.restart_pending, undefined, "recovered command node must not queue automatic Restart");
	assert.match(settled.restart_unavailable_reason ?? "", /unknown effects/i);
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");
});

test("scheduler skips settle_run when no prior attempt has a kept checkout hold and reports diagnostics while one does", async t => {
	const f = makeFactoryParallelFixture(t);
	const { pub, auth, inp, launch } = await publishAndLaunch(f, {
		name: "kept-hold-scheduler-gating",
		draft: {
			topology: "chain",
			task: "Kept hold gating",
			project_cwd: f.cwd,
			coms_extension: f.coms,
			write_scope_mode: "warning_only",
			agents: [{ node_id: "build", persona: "builder", write_paths: ["src/a/**"], sub_task: "Build" }],
		},
		reference: "kh-1",
		brief: "Run 1 kept hold",
	});
	const root = launch.manifest.pane_manifest[0]!;
	const rootCfg = parseWorkerConfig(readJson(join(launch.manifest.session_dir, `${root.instance_id}.config.json`)));
	const w1 = workerFromConfig(t, join(launch.manifest.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed" });
	markExitedReady(rootCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succ = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, root.instance_id)[0]!;
	rmSync(readyPath(launch.manifest.session_dir, succ.successor_instance_id), { force: true });
	const liveManifest = f.service.store.load(launch.task_id, f.cwd);
	liveManifest.pane_manifest[0]!.status = "closed";
	f.service.store.save(liveManifest);
	updateNodeSuccession(launch.manifest.session_dir, launch.task_id, root.instance_id, succ.sequence, () => ({ phase: "uncertain", error: "never ready" }));
	holdCheckoutObservationForSuccession({
		projectCwd: f.cwd,
		sessionDir: launch.manifest.session_dir,
		runId: launch.task_id,
		nodeId: root.node_id,
		instanceId: succ.successor_instance_id,
		attemptId: succ.successor_attempt_id,
		cooperationGroup: nodeCooperationGroupForRoot(launch.task_id, root.instance_id, launch.manifest),
		writerMaySurvive: true,
		neverReady: true,
	});
	ageProgressHeartbeat(launch.manifest.session_dir, root.instance_id, 60_000);

	let failClose = true;
	f.onTabClose.set(succ.tab_id!, async () => {
		if (failClose) throw new Error("still busy");
	});
	await f.factory({
		action: "clear_hold",
		factory_id: pub.factory_id,
		input_id: inp.input_id,
		attempt_id: launch.attempt_id,
		task_id: launch.task_id,
		authority: auth,
		confirm: async () => ({ reason: "Cleared", evidence: "Retry later", acknowledged_unknown_effects: true }),
	});

	const inp2 = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "kh-2", brief: "Run 2 active" });
	await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp2.input_id, authority: auth });

	const inspectedWithHold = f.factory({ action: "inspect", factory_id: pub.factory_id });
	assert.equal(inspectedWithHold.attempts.find(a => a.task_id === launch.task_id)?.kept_checkout_hold, true);

	const actions: string[] = [];
	const diagnosticBatches: Array<Array<{ task_id: string; reason: string }>> = [];
	const spyFactory = ((req: Parameters<typeof f.factory>[0]) => {
		actions.push(req.action);
		return f.factory(req);
	}) as typeof f.factory;
	const sched = createFactoryQueueScheduler({
		factory: spyFactory,
		factoryId: pub.factory_id,
		authority: auth,
		onRetirementDiagnostics: diags => diagnosticBatches.push(diags),
	});

	// While Host still fails, scheduler retries settle_run and forwards diagnostics.
	await sched.advance();
	assert.ok(actions.includes("settle_run"), "scheduler must retry settle_run when a prior attempt has kept_checkout_hold");
	assert.ok(diagnosticBatches.some(batch => batch.some(d => /still busy/i.test(d.reason))));

	// Restore Host: next tick retires the hold and emits empty diagnostics to clear dedup state.
	failClose = false;
	actions.length = 0;
	diagnosticBatches.length = 0;
	await sched.advance();
	assert.ok(actions.includes("settle_run"));
	assert.deepEqual(diagnosticBatches, [[]]);
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).attempts.find(a => a.task_id === launch.task_id)?.kept_checkout_hold, undefined);

	// Once hold is retired, subsequent ticks while Run 2 is active must NOT call settle_run (BUG-219).
	actions.length = 0;
	diagnosticBatches.length = 0;
	await sched.advance();
	assert.equal(actions.includes("settle_run"), false, "scheduler must skip settle_run when no prior attempt has a kept hold");
	assert.deepEqual(diagnosticBatches, []);
});
