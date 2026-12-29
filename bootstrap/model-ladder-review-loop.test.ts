import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { acquireCheckoutObservation, nodeCooperationGroup, nodeCooperationGroupForRoot, riskLaneCooperationGroup } from "./checkout-observation.ts";
import { readBoundedInput } from "./contracts.ts";
import { delegateRevisionAttempts } from "./delegate-inputs.ts";
import { contradictoryAdmissionReason, handoffClaimPath, handoffOfferPath, handoffRejectionsPath, reviewDeliveryClaimed } from "./handoff.ts";
import { evaluateDecisionApprovalRiskLane } from "./lanes.ts";
import { advanceModelLadders } from "./ladder-runner.ts";
import { collectLadderAttempts, readLadderFinal } from "./ladder-state.ts";
import { resolveBuilderAttemptRecord } from "./ladder-speaker.ts";
import { resolveSourceInfo, sourceRecord } from "./node-admission.ts";
import { createNodeRunnerDriver } from "./node-runner.ts";
import { reviewAttempt } from "./observation.ts";
import { ownershipPath, parseOwnershipRecord } from "./ownership.ts";
import { buildMarkdownReport, formatReportDigest } from "./reporting.ts";
import { finalizeReview, readEscalation, readFinalization, reviewBudgetSummary, revisionCapacity, revisionReserved, settleReviewFailure } from "./review-loop.ts";
import { recordReviewedBuilderAttempt, requireReviewedBuilderAttempt } from "./review-pairing.ts";
import { atomicJson, dispositionPath, LADDER_VERSION, parseManifest, readJson, readyPath, resultPath, type WorkerCompletion, type WorkerConfig } from "./session-store.ts";
import { readNodeSuccessions, updateNodeSuccession } from "./succession-store.ts";
import { commandFromConfig, model, notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const DEAD_PID = 2 ** 22 + 54321;

function writeProjectConfig(cwd: string, config: unknown) {
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify(config, null, 2));
}

function writePersona(cwd: string, name: string, lines: string[], body = `Inspect checkout and finish work as ${name}.`) {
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

function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }, hasReviewPlan = true) {
	const succInstanceId = succAttemptId.split(".")[0]!;
	const offerKey = hasReviewPlan ? succAttemptId : succInstanceId;
	const offerPath = handoffOfferPath(sessionDir, offerKey, prevInstanceId);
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

function reviewRejectOutputs(verdict: string, structured: boolean) {
	if (!structured) return { verdict };
	return {
		verdict,
		findings: [
			{
				severity: "blocker",
				summary: "Edge case missing in parser",
				requirement: "Handle empty input",
				evidence: "src/parser.ts returns undefined",
				resolution: "Return empty array on blank input",
				file: "src/parser.ts",
				line: 12,
			},
			{
				severity: "advisory",
				summary: "Consider extracting helper",
			},
		],
	};
}

test("reviewer and middle ladders retry their own iteration and retain their rung on revision", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	const manifest = await f.service.generate({
		topology: "graph", task: "Independent loop member retries", project_cwd: f.cwd, failure_policy: "fail_fast",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{ node_id: "middle", persona: "climber", depends_on: ["build"], sub_task: "Check", write_paths: ["tests/**"] },
			{ node_id: "review", persona: "climber", depends_on: ["middle"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 2, structured_review: true } },
			{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "Follow up" },
		],
	}, model);
	assert.equal(manifest.review_plan?.max_total_attempts, 12);
	const [be, me, re, ae] = manifest.pane_manifest;
	const dir = manifest.session_dir;
	const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
	const b = worker(be!.instance_id, "helper");
	const m = worker(me!.instance_id, "cheap");
	const r = worker(re!.instance_id, "cheap");
	const a = worker(ae!.instance_id, "helper");
	for (const w of [b, m, r, a]) await w.start();
	const complete = async (w: typeof b, summary: string, status = "success", outputs?: object) => {
		const result = await w.complete({ status, summary, detail: summary, ...(outputs ? { outputs } : {}) });
		assert.ok(!result.isError, JSON.stringify(result));
	};
	const replace = async (w: typeof b) => {
		markReadyExited(dir, w.config.instance_id);
		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, w.config.instance_id)[0]!;
		assert.equal(rec.successor_model, "test-provider/strong");
		await f.service.statusWithCleanup(manifest.task_id);
		const next = worker(rec.successor_instance_id, "strong");
		await next.start();
		const start = await next.beforeStart(successionWake(dir, manifest.token, w.config.instance_id, rec.successor_attempt_id, rec));
		return { next, prompt: start?.message?.content ?? "" };
	};
	await b.beforeStart();
	await complete(b, "Builder first pass");
	await m.beforeStart(wakeFrom(b, m.config.instance_id));
	await complete(m, "Middle failed", "partial");
	assert.equal(f.service.status(manifest.task_id).agents.find(node => node.node_id === "review")?.execution, "waiting");
	const { next: m2, prompt: mp } = await replace(m);
	assert.match(mp, /Builder first pass/);
	await complete(m2, "Middle first pass");
	// Finding 4: replacement middle node finishing leaves worker_errors empty.
	assert.deepEqual(f.service.status(manifest.task_id).worker_errors, []);
	await r.beforeStart(wakeFrom(m2, r.config.instance_id));
	await complete(r, "Reject first pass", "success", reviewRejectOutputs("changes_requested", true));
	await b.beforeStart(wakeFrom(r, b.config.instance_id));
	await complete(b, "Builder revised pass");
	await m2.beforeStart(wakeFrom(b, m2.config.instance_id));
	await complete(m2, "Middle revised pass");
	await r.beforeStart(wakeFrom(m2, r.config.instance_id));
	await complete(r, "Reviewer failed", "failure");
	const loop = manifest.review_plan!.loops[0]!;
	assert.equal(readFinalization(dir, manifest.task_id, loop, loop.reviewer), undefined);
	const waiting = f.service.status(manifest.task_id);
	assert.equal(waiting.agents.find(node => node.node_id === "review")?.waiting_for_next_agent, true);
	assert.equal(waiting.agents.find(node => node.node_id === "after")?.execution, "waiting");
	const { next: r2, prompt: rp } = await replace(r);
	assert.match(rp, /Middle revised pass/);
	assert.match(rp, /Edge case missing in parser/);
	assert.deepEqual(requireReviewedBuilderAttempt(dir, manifest.task_id, loop, 2), { instance: b.config.instance_id, attempt: 2 });
	await complete(r2, "Reject revised pass", "success", reviewRejectOutputs("changes_requested", true));
	// Finding 4: replacement reviewer rejecting leaves worker_errors empty and keeps review pending.
	const afterR2Reject = f.service.status(manifest.task_id);
	assert.deepEqual(afterR2Reject.worker_errors, []);
	assert.ok(afterR2Reject.pending.includes("review"), `expected review in pending: ${JSON.stringify(afterR2Reject.pending)}`);
	await b.beforeStart(wakeFrom(r2, b.config.instance_id));
	await complete(b, "Builder third pass");
	await m2.beforeStart(wakeFrom(b, m2.config.instance_id));
	await complete(m2, "Middle third pass");
	await r2.beforeStart(wakeFrom(m2, r2.config.instance_id));
	await complete(r2, "Approve third pass", "success", { verdict: "approve", findings: [] });
	const downstream = await a.beforeStart(wakeFrom(r2, a.config.instance_id));
	assert.match(downstream?.message?.content ?? "", /Approve third pass/);
	const approved = readJson<WorkerCompletion>(resultPath(dir, `${r2.config.instance_id}.3`));
	assert.ok(reviewDeliveryClaimed(dir, approved, [{ instance: a.config.instance_id, attempt: 1 }]));
	assert.equal(reviewBudgetSummary(dir, manifest.task_id, manifest.review_plan!).reserved_attempts, 12);
	await complete(a, "Finished");
	const final = await f.service.statusWithCleanup(manifest.task_id);
	assert.deepEqual(final.worker_errors, []);
	assert.deepEqual(final.agents.map(node => [node.node_id, node.execution]), [["build", "succeeded"], ["middle", "succeeded"], ["review", "succeeded"], ["after", "succeeded"]]);
	assert.equal(reviewAttempt(manifest, re!, 3, loop)?.verdict, "approve");
});

test("a loop member without a spare try settles the loop and blocks the join", async t => {
	for (const [role, source] of [["middle", "plain"], ["review", "plain"], ["middle", "capped"], ["review", "capped"], ["review", "capped-crash"]] as const) {
		await t.test(`${role}: ${source}`, async t => {
			const f = serviceFixture(t, ["helper"]);
			writePersona(f.cwd, "helper", ["model: test-provider/helper"]);
			writePersona(f.cwd, "climber", ["models: test-provider/helper, test-provider/strong"]);
			const persona = (node: string) => node === role && source !== "plain" ? "climber" : "helper";
			const manifest = await f.service.generate({
				topology: "graph", task: "Terminal loop failure", project_cwd: f.cwd,
				max_total_attempts: 5,
				agents: [
					{ node_id: "build", persona: "helper", sub_task: "Build" },
					{ node_id: "middle", persona: persona("middle"), depends_on: ["build"], sub_task: "Check" },
					{ node_id: "review", persona: persona("review"), depends_on: ["middle"], sub_task: "Review", decision: { on_reject: "build" } },
					{ node_id: "peer", persona: "helper", sub_task: "Prepare auxiliary input" },
					{ node_id: "join", persona: "helper", depends_on: ["peer", "review"], sub_task: "Join" },
				],
			}, model);
			const workers = manifest.pane_manifest.map(e => workerFromConfig(t, join(manifest.session_dir, `${e.instance_id}.config.json`), makeModelOverrides("test-provider/helper")));
			const get = (node: string) => workers.find(w => w.config.node_id === node)!;
			const [b, m, r, p, j] = [get("build"), get("middle"), get("review"), get("peer"), get("join")];
			for (const w of workers) await w.start();
			await p.beforeStart();
			await p.complete({ status: "success", summary: "Peer ready", detail: "ok" });
			await b.beforeStart();
			await b.complete({ status: "success", summary: "Builder ready", detail: "ok" });
			await m.beforeStart(wakeFrom(b, m.config.instance_id));
			if (role === "review") {
				await m.complete({ status: "success", summary: "Middle ready", detail: "ok" });
				await r.beforeStart(wakeFrom(m, r.config.instance_id));
			}
			const failed = role === "review" ? r : m;
			if (source === "capped-crash") markReadyExited(manifest.session_dir, failed.config.instance_id);
			else assert.ok(!(await failed.complete({ status: "failure", summary: "Member failed", detail: "failed" })).isError);
			assert.equal((await advanceModelLadders(manifest)).committed, 0);
			assert.deepEqual(readNodeSuccessions(manifest.session_dir, manifest.task_id, failed.config.instance_id), []);
			const loop = manifest.review_plan!.loops[0]!;
			const status = f.service.status(manifest.task_id);
			assert.ok(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer), JSON.stringify(status.agents.find(a => a.node_id === role)));
			assert.equal(status.agents.find(a => a.node_id === role)?.execution, "failed");
			assert.equal(status.agents.find(a => a.node_id === j.config.node_id)?.execution, "blocked");
			if (source !== "plain") assert.match(readLadderFinal(manifest.session_dir, manifest.task_id, failed.config.instance_id)?.reason ?? "", /max_total_attempts/);
		});
	}
});

test("planning: builder ladder replaces max_revisions, ignores defaults, respects ceilings, refuses fallback, matches worst-case budget", t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong", thinking: "high" },
		},
		graph: {
			defaults: { maxRevisions: 1 },
			ceilings: { maxRevisions: 5 },
		},
	});
	writePersona(f.cwd, "builder-ladder", ["models: m1 x3, m2 x2"]);
	writePersona(f.cwd, "builder-one", ["models: m1"]);
	writePersona(f.cwd, "plain", ["model: test-provider/helper"]);

	// 2-node loop with x3, x2 (5 tries -> max_revisions 4, NOT default 1!): worst case = 2 + 4*2 = 10.
	const twoNode = f.service.plan({
		topology: "chain",
		task: "Two node loop with ladder builder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder-ladder", sub_task: "build" },
			{ node_id: "review", persona: "plain", sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	const review = twoNode.agents.find(a => a.node_id === "review")!;
	assert.equal(review.decision?.builder_ladder_tries, 5);
	assert.equal(review.decision?.max_revisions, 4);
	assert.equal(review.decision?.max_revisions_source, "model ladder");
	assert.equal(twoNode.worst_case_attempts, 10);
	assert.equal(twoNode.max_total_attempts, 10);

	// 3-node loop with middle node: worst case = 3 + 4*3 = 15.
	const threeNode = f.service.plan({
		topology: "chain",
		task: "Three node loop with ladder builder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder-ladder", sub_task: "build" },
			{ node_id: "lint", persona: "plain", sub_task: "lint" },
			{ node_id: "review", persona: "plain", sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	assert.equal(threeNode.worst_case_attempts, 15);
	assert.equal(threeNode.max_total_attempts, 15);

	// Standalone ladder (x2) + 2-node loop (x3, x2): 1 + (2-1) + 2 + 4*2 = 12.
	writePersona(f.cwd, "prep-ladder", ["models: m1 x2"]);
	const mixed = f.service.plan({
		topology: "graph",
		task: "Standalone ladder feeding loop",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "prep", persona: "prep-ladder", sub_task: "prep" },
			{ node_id: "build", persona: "builder-ladder", depends_on: ["prep"], sub_task: "build" },
			{ node_id: "review", persona: "plain", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	assert.equal(mixed.worst_case_attempts, 12);
	assert.equal(mixed.max_total_attempts, 12);

	// 1-try ladder in loop: max_revisions 0, worst case 2.
	const oneTry = f.service.plan({
		topology: "chain",
		task: "One-try builder ladder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder-one", sub_task: "build" },
			{ node_id: "review", persona: "plain", sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	assert.equal(oneTry.agents.find(a => a.node_id === "review")?.decision?.builder_ladder_tries, 1);
	assert.equal(oneTry.agents.find(a => a.node_id === "review")?.decision?.max_revisions, 0);
	assert.equal(oneTry.worst_case_attempts, 2);

	// Explicit max_revisions is rejected.
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Explicit max_revisions",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-ladder", sub_task: "build" },
				{ node_id: "review", persona: "plain", sub_task: "review", decision: { on_reject: "build", max_revisions: 2 } },
			],
		}, model),
		/cannot set max_revisions.*model ladder/i,
	);

	// decision.fallback with ladder builder is accepted (ticket 10) and adds 2 * fallback tries to worst-case budget.
	const fbWithLadder = f.service.plan({
		topology: "chain",
		task: "Fallback with ladder builder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder-ladder", sub_task: "build" },
			{ node_id: "review", persona: "plain", sub_task: "review", decision: { on_reject: "build", structured_review: true, fallback: { persona: "plain" } } },
		],
	}, model);
	assert.equal(fbWithLadder.agents[1]!.decision?.fallback?.persona, "plain");
	// builder-ladder has 5 tries (max_revisions = 4), fallback has 1 try (2 attempts) => 2 + 4*2 + 2 = 12.
	assert.equal(fbWithLadder.worst_case_attempts, 12);
	assert.equal(fbWithLadder.max_total_attempts, 12);

	// Non-ladder loop still gets default maxRevisions (1) and exact old worst-case (2 + 1*2 = 4).
	const plainLoop = f.service.plan({
		topology: "chain",
		task: "Plain loop",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "plain", sub_task: "build" },
			{ node_id: "review", persona: "plain", sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	assert.equal(plainLoop.agents.find(a => a.node_id === "review")?.decision?.max_revisions, 1);
	assert.equal(plainLoop.agents.find(a => a.node_id === "review")?.decision?.builder_ladder_tries, undefined);
	assert.equal(plainLoop.max_total_attempts, 4);

	// maxRevisions ceiling still caps ladders (5 tries = 4 revisions > ceiling 3).
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong", thinking: "high" },
		},
		graph: { ceilings: { maxRevisions: 3 } },
	});
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Exceeds ceiling",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-ladder", sub_task: "build" },
				{ node_id: "review", persona: "plain", sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model),
		/exceeding the configured maxRevisions ceiling/i,
	);
});

test("mixed failure + 2 rejections on x3 rung escalates to rung 2 with full findings; reviewer keeps session & never sees builder model", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong", thinking: "high" },
		},
	});
	writePersona(f.cwd, "climber", ["models: m1 x3, m2 x2"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Mixed failure and rejections",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Implement parser" },
			{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review parser", decision: { on_reject: "build", structured_review: true } },
			{ node_id: "after", persona: "reviewer", depends_on: ["review"], sub_task: "Follow up" },
		],
	}, model);
	assert.equal(manifest.version, LADDER_VERSION);
	assert.equal(manifest.review_plan?.max_total_attempts, 11);

	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const loop = manifest.review_plan!.loops[0]!;

	// Builder attempt 1 (m1, try 1/3) fails.
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b1.start();
	await b1.beforeStart();
	const b1Complete = await b1.complete({ status: "failure", summary: "Syntax error on attempt 1", detail: "Missing brace" });
	assert.ok(!b1Complete.isError);
	assert.equal(existsSync(join(manifest.session_dir, `${buildEntry.instance_id}.ladder-final.json`)), false);
	assert.equal(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer), undefined);
	markReadyExited(manifest.session_dir, buildEntry.instance_id);

	// Advance ladder -> commits succession build-1-s2.2 (failure, NO review_revision -> +1 budget).
	const adv1 = await advanceModelLadders(manifest);
	assert.equal(adv1.committed, 1);
	const succ1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id)[0]!;
	assert.equal(succ1.successor_attempt_id, `${buildEntry.instance_id}-s2.2`);
	assert.equal(succ1.successor_model, "test-provider/cheap");
	assert.equal(succ1.review_revision, undefined);
	// Budget used = 3 initial nodes + 1 failure succession = 4.
	assert.equal(reviewBudgetSummary(manifest.session_dir, manifest.task_id, manifest.review_plan!).reserved_attempts, 4);

	// Drive succession build-1-s2.2 -> succeeds!
	await f.service.statusWithCleanup(manifest.task_id);
	const b2CfgPath = join(manifest.session_dir, `${succ1.successor_instance_id}.config.json`);
	const b2 = workerFromConfig(t, b2CfgPath, makeModelOverrides("test-provider/cheap"));
	await b2.start();
	const b2Start = await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, succ1.successor_attempt_id, succ1));
	assert.match(b2Start?.message?.content ?? "", /Syntax error on attempt 1/);
	assert.match(b2Start?.message?.content ?? "", /Earlier changes remain in the checkout/);

	// Start reviewer (stays in ONE session across all builder changes!).
	const rev = workerFromConfig(t, join(manifest.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await rev.start();

	const b2Complete = await b2.complete({ status: "success", summary: "Built parser v2", detail: "Implemented basic parser" });
	assert.ok(!b2Complete.isError);
	assert.equal(existsSync(join(manifest.session_dir, `${buildEntry.instance_id}.ladder-final.json`)), false);

	// Differing-number checks on converted callers:
	const srcInfo = resolveSourceInfo(rev.config, buildEntry.instance_id, 2);
	assert.equal(srcInfo?.readyInstanceId, succ1.successor_instance_id);
	assert.equal(srcInfo?.attemptId, succ1.successor_attempt_id);
	const srcRec = sourceRecord(rev.config, buildEntry.instance_id, 2);
	assert.equal(srcRec.completion?.result.summary, "Built parser v2");

	// Reviewer attempt 1 claims build-1-s2.2 and inspects its prompt & readBoundedInput: NO model leaked!
	const revStart1 = await rev.beforeStart(wakeFrom(b2, reviewEntry.instance_id));
	assert.ok(!(revStart1?.message?.content ?? "").includes("cheap"), "reviewer prompt must not name builder model");
	assert.ok(!(revStart1?.message?.content ?? "").includes("test-provider/cheap"), "reviewer prompt must not name builder provider/model");
	const paired1 = requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 1);
	assert.deepEqual(paired1, { instance: buildEntry.instance_id, attempt: 2 });

	// Finding 3: healthy status during an active review must have NO worker errors.
	const midStatus = f.service.status(manifest.task_id);
	assert.deepEqual(midStatus.worker_errors, []);
	const revMid = midStatus.agents.find(a => a.node_id === "review")!;
	assert.equal(revMid.execution, "running");

	const readByReviewer = readBoundedInput({
		config: rev.config,
		kind: "result",
		node_id: "build",
	});
	assert.ok(!readByReviewer.text.includes("test-provider/cheap"), "bootstrap_read_input must omit builder model for reviewer");
	assert.ok(!readByReviewer.text.includes("\"usage\""), "bootstrap_read_input must omit usage block for reviewer");

	// Verify delegateRevisionAttempts returns exact differing-number pair (build-1.2 & review-1.1).
	const delRev = delegateRevisionAttempts(
		{ ...b2.config, attempt_id: `${b2.config.instance_id}.3`, predecessor: reviewEntry.instance_id, predecessor_attempt: 1 },
		loop,
		{ instanceId: reviewEntry.instance_id, nodeId: "review", path: resultPath(manifest.session_dir, `${reviewEntry.instance_id}.1`), attemptId: `${reviewEntry.instance_id}.1`, result: { status: "success", summary: "Changes requested", detail: "Missing edge case", outputs: reviewRejectOutputs("changes_requested", true) } },
	);
	assert.equal(delRev.prevAttemptId, `${buildEntry.instance_id}.2`);
	assert.equal(delRev.feedbackAttemptId, `${reviewEntry.instance_id}.1`);

	// Reviewer attempt 1 rejects build-1-s2.2 -> 1 try left on m1 (1 failure + 1 rejection = 2/3) -> continue in session!
	const r1Complete = await rev.complete({
		status: "success",
		summary: "Missing empty input handling",
		detail: "Handle blank input",
		outputs: reviewRejectOutputs("changes_requested", true),
	});
	assert.ok(!r1Complete.isError);
	assert.equal(revisionReserved(manifest.session_dir, manifest.task_id, loop, 2), true);
	// No new succession committed for in-session continuation!
	assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id).length, 1);

	// Parked builder b2 continues in its own session as attempt 3 (build-1-s2.3).
	const b2RevStart = await b2.beforeStart(wakeFrom(rev, succ1.successor_instance_id));
	assert.equal(b2RevStart?.message?.customType, "bootstrap-revision-assignment");
	assert.match(b2RevStart?.message?.content ?? "", /Edge case missing in parser/);
	const b3Complete = await b2.complete({ status: "success", summary: "Fixed blank input v3", detail: "Added check" });
	assert.ok(!b3Complete.isError);

	// Reviewer attempt 2 (SAME session!) judges build-1-s2.3 and rejects -> 3/3 tries on m1 used!
	const revStart2 = await rev.beforeStart(wakeFrom(b2, reviewEntry.instance_id));
	assert.ok(!(revStart2?.message?.content ?? "").includes("cheap"));
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 2), { instance: buildEntry.instance_id, attempt: 3 });

	const r2Complete = await rev.complete({
		status: "success",
		summary: "Still fails on nested input",
		detail: "Nested arrays fail",
		outputs: {
			verdict: "changes_requested",
			findings: [
				{
					severity: "blocker",
					summary: "Nested array parse crash",
					requirement: "Support nested arrays",
					evidence: "Throws TypeError on [[1]]",
					resolution: "Recurse on nested arrays",
					file: "src/parser.ts",
					line: 28,
				},
			],
		},
	});
	assert.ok(!r2Complete.isError);
	assert.equal(revisionReserved(manifest.session_dir, manifest.task_id, loop, 3), true);
	// Reviewer parked without sending feedback to b2!
	assert.equal(rev.sent.filter(call => call.params.target === `session-${succ1.successor_instance_id}` && String(call.params.prompt).includes("review-1.3")).length, 0);
	markReadyExited(manifest.session_dir, succ1.successor_instance_id);

	// Dispatcher commits succession build-1-s4.4 on rung 2 (m2) with review_revision: 3 (NO double count!).
	const budgetBeforeEsc = reviewBudgetSummary(manifest.session_dir, manifest.task_id, manifest.review_plan!).reserved_attempts;
	const adv2 = await advanceModelLadders(manifest);
	assert.equal(adv2.committed, 1);
	const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id);
	assert.equal(chain.length, 2);
	const succ2 = chain[1]!;
	assert.equal(succ2.successor_attempt_id, `${buildEntry.instance_id}-s4.4`);
	assert.equal(succ2.successor_model, "test-provider/strong");
	assert.equal(succ2.review_revision, 3);
	// Budget did NOT increase when review_revision-covered succession was committed!
	assert.equal(reviewBudgetSummary(manifest.session_dir, manifest.task_id, manifest.review_plan!).reserved_attempts, budgetBeforeEsc);
	// Strict budget check passes with differing builder/reviewer numbers!
	assert.doesNotThrow(() => revisionCapacity(manifest.session_dir, manifest.task_id, manifest.review_plan!, loop, 2, true));

	// Fresh agent b4 on rung 2 receives ALL earlier reports AND ALL saved structured findings!
	await f.service.statusWithCleanup(manifest.task_id);
	const b4CfgPath = join(manifest.session_dir, `${succ2.successor_instance_id}.config.json`);
	const b4 = workerFromConfig(t, b4CfgPath, makeModelOverrides("test-provider/strong"));
	await b4.start();
	const b4Start = await b4.beforeStart(successionWake(manifest.session_dir, manifest.token, succ1.successor_instance_id, succ2.successor_attempt_id, succ2));
	const b4Prompt = b4Start?.message?.content ?? "";
	assert.match(b4Prompt, /Syntax error on attempt 1/);
	assert.match(b4Prompt, /Missing empty input handling/);
	assert.match(b4Prompt, /Edge case missing in parser/);
	assert.match(b4Prompt, /Consider extracting helper/);
	assert.match(b4Prompt, /Nested array parse crash/);
	assert.match(b4Prompt, /Earlier changes remain in the checkout/);

	const b4Complete = await b4.complete({ status: "success", summary: "Full recursive parser v4", detail: "All cases pass" });
	assert.ok(!b4Complete.isError);

	// Reviewer attempt 3 (SAME session!) judges build-1-s4.4, does NOT see model name "strong", and approves!
	const revStart3 = await rev.beforeStart(wakeFrom(b4, reviewEntry.instance_id));
	assert.ok(!(revStart3?.message?.content ?? "").includes("strong"));
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 3), { instance: buildEntry.instance_id, attempt: 4 });

	const r3Complete = await rev.complete({
		status: "success",
		summary: "All blockers resolved",
		detail: "Looks great",
		outputs: { verdict: "approve", findings: [] },
	});
	assert.ok(!r3Complete.isError);

	// Loop finalized, ladder-final written, and observation reads differing builder attempts cleanly!
	assert.ok(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer));
	const ladderFinal = readLadderFinal(manifest.session_dir, manifest.task_id, buildEntry.instance_id);
	assert.equal(ladderFinal?.final_outcome, "success");
	assert.equal(ladderFinal?.last_attempt_id, `${buildEntry.instance_id}-s4.4`);
	assert.equal(reviewAttempt(manifest, buildEntry, 1, loop)?.summary, "Syntax error on attempt 1");
	assert.equal(reviewAttempt(manifest, buildEntry, 2, loop)?.summary, "Built parser v2");
	assert.equal(reviewAttempt(manifest, buildEntry, 3, loop)?.summary, "Fixed blank input v3");
	assert.equal(reviewAttempt(manifest, buildEntry, 4, loop)?.summary, "Full recursive parser v4");

	// Ownership released after loop finalization for root AND all succession builders (r2 Finding 6).
	for (const instId of [buildEntry.instance_id, succ1.successor_instance_id, succ2.successor_instance_id]) {
		const own = parseOwnershipRecord(readJson<unknown>(ownershipPath(manifest.session_dir, instId)), {
			run_id: manifest.task_id,
			instance_id: instId,
			node_id: buildEntry.node_id,
			persona_name: buildEntry.persona_name,
			attempt_id: `${instId}.1`,
		});
		assert.equal(own.state, "released", `expected ownership released for ${instId}`);
	}
});

test("exhausted by rejection applies on_exhausted; exhausted by failure settles as builder failure", async t => {
	// Case 1: exhausted by rejection with on_exhausted: "needs_attention"
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x2"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "chain",
			task: "Exhaust by rejection",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", sub_task: "review", decision: { on_reject: "build", on_exhausted: "needs_attention" } },
			],
		}, model);
		const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const loop = manifest.review_plan!.loops[0]!;

		const b1 = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "Try 1 failed", detail: "err" });
		markReadyExited(manifest.session_dir, buildEntry.instance_id);

		await advanceModelLadders(manifest);
		const succ1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${succ1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b2.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, succ1.successor_attempt_id, succ1));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await rev.start();
		await b2.complete({ status: "success", summary: "Try 2 built", detail: "ok" });
		await rev.beforeStart(wakeFrom(b2, reviewEntry.instance_id));
		await rev.complete({ status: "success", summary: "Rejected on last try", detail: "Still wrong", outputs: { verdict: "changes_requested" } });

		const fin = readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer);
		assert.equal(fin?.exhausted?.state, "needs_attention");
		const lf = readLadderFinal(manifest.session_dir, manifest.task_id, buildEntry.instance_id);
		assert.equal(lf?.final_outcome, "exhausted");
		const st = f.service.status(manifest.task_id);
		assert.equal(st.agents.find(s => s.node_id === "build")?.execution, "needs_attention");
	}

	// Case 2: exhausted by failure -> loop settles as builder failure
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x2"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "chain",
			task: "Exhaust by failure",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", sub_task: "review", decision: { on_reject: "build", on_exhausted: "needs_attention" } },
			],
		}, model);
		const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const loop = manifest.review_plan!.loops[0]!;

		const b1 = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "Try 1 failed", detail: "err1" });
		markReadyExited(manifest.session_dir, buildEntry.instance_id);
		await advanceModelLadders(manifest);
		const succ1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${succ1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b2.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, succ1.successor_attempt_id, succ1));
		await b2.complete({ status: "failure", summary: "Try 2 failed", detail: "err2" });

		// Loop settled as builder failure (review blocked, NOT on_exhausted: needs_attention!).
		assert.ok(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer));
		const lf = readLadderFinal(manifest.session_dir, manifest.task_id, buildEntry.instance_id);
		assert.equal(lf?.final_outcome, "failure");
		const revDisp = readJson<{ state: string }>(join(manifest.session_dir, `${reviewEntry.instance_id}.1.disposition.json`));
		assert.equal(revDisp.state, "blocked");
	}
});

test("chain with ladder builder and middle node preserves builder pairing through a Command reviewer", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
	writePersona(f.cwd, "b", ["models: m1 x3"]);
	writePersona(f.cwd, "m", ["models: test-provider/helper, test-provider/strong"]);

	const manifest = await f.service.generate({
		topology: "chain",
		task: "Loop with middle node and command reviewer",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "b", sub_task: "build" },
			{ node_id: "middle", persona: "m", sub_task: "lint" },
			{
				node_id: "gate",
				kind: "command",
				command: "sh",
				args: ["-c", "if [ -f pass.flag ]; then exit 0; else exit 10; fi"],
				decision: { on_reject: "build", reject_exit_codes: [10] },
			},
		],
	}, model);
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const midEntry = manifest.pane_manifest.find(e => e.node_id === "middle")!;
	const gateEntry = manifest.pane_manifest.find(e => e.node_id === "gate")!;
	const loop = manifest.review_plan!.loops[0]!;

	// Builder attempt 1 fails -> succession build-1-s2.2 succeeds -> middle-1.1 -> gate-1.1 rejects (exit 10).
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b1.start();
	await b1.beforeStart();
	await b1.complete({ status: "failure", summary: "Initial failure", detail: "err" });
	markReadyExited(manifest.session_dir, buildEntry.instance_id);
	await advanceModelLadders(manifest);
	const succ1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id)[0]!;
	await f.service.statusWithCleanup(manifest.task_id);
	const b2 = workerFromConfig(t, join(manifest.session_dir, `${succ1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b2.start();
	await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, succ1.successor_attempt_id, succ1));
	const mid1 = workerFromConfig(t, join(manifest.session_dir, `${midEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await mid1.start();

	const gateCfgPath = join(manifest.session_dir, `${gateEntry.instance_id}.config.json`);
	const gateCfg = readJson<WorkerConfig>(gateCfgPath);
	const gate = commandFromConfig(t, gateCfgPath);

	await b2.complete({ status: "success", summary: "Built v2", detail: "ok" });
	await mid1.beforeStart(wakeFrom(b2, midEntry.instance_id));
	await mid1.complete({ status: "failure", summary: "Lint agent failed", detail: "cannot lint" });
	markReadyExited(manifest.session_dir, midEntry.instance_id);
	assert.equal((await advanceModelLadders(manifest)).committed, 1);
	const midSucc = readNodeSuccessions(manifest.session_dir, manifest.task_id, midEntry.instance_id)[0]!;
	await f.service.statusWithCleanup(manifest.task_id);
	const mid = workerFromConfig(t, join(manifest.session_dir, `${midSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await mid.start();
	const replacement = await mid.beforeStart(successionWake(manifest.session_dir, manifest.token, midEntry.instance_id, midSucc.successor_attempt_id, midSucc));
	assert.match(replacement?.message?.content ?? "", /Built v2/);
	await mid.complete({ status: "success", summary: "Linted v2", detail: "ok" });
	// Verify middle claimed build-1-s2.2, and command gate walks back to pair builder attempt 2!
	const midClaim = readJson<{ source: { attempt_id: string } }>(handoffClaimPath(manifest.session_dir, `${midEntry.instance_id}.1`, buildEntry.instance_id));
	assert.equal(midClaim.source.attempt_id, `${succ1.successor_instance_id}.2`);
	await gate.start();
	const gateSession = readJson<{ session_id: string }>(readyPath(manifest.session_dir, gateEntry.instance_id)).session_id;
	const gateMsg1 = mid.sent.findLast(call => call.name === "coms_send" && call.params.target === gateSession);
	assert.ok(gateMsg1);
	await gate.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${midSucc.successor_instance_id}` },
			content: gateMsg1.params.prompt,
		},
	});
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 1), { instance: buildEntry.instance_id, attempt: 2 });
	assert.equal(revisionReserved(manifest.session_dir, manifest.task_id, loop, 2), true);

	// Builder continues in session (build-1-s2.3), writes pass.flag -> middle-1.2 -> gate-1.2 approves!
	writeFileSync(join(f.cwd, "pass.flag"), "ok\n");
	await b2.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: gateSession },
			content: `bootstrap-handoff:${manifest.token}:${gateEntry.instance_id}\n` +
				`handoff-id: ${readJson<{ handoff_id: string }>(handoffOfferPath(manifest.session_dir, `${succ1.successor_instance_id}.3`, gateEntry.instance_id)).handoff_id}\n` +
				`input-digest: ${readJson<{ input_digest: string }>(handoffOfferPath(manifest.session_dir, `${succ1.successor_instance_id}.3`, gateEntry.instance_id)).input_digest}\n`,
		},
	});
	await b2.complete({ status: "success", summary: "Fixed v3", detail: "ok" });
	await mid.beforeStart(wakeFrom(b2, midSucc.successor_instance_id));
	await mid.complete({ status: "success", summary: "Linted v3", detail: "ok" });
	const gateMsg2 = mid.sent.findLast(call => call.name === "coms_send" && call.params.target === gateSession);
	assert.ok(gateMsg2);
	await gate.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${midSucc.successor_instance_id}` },
			content: gateMsg2.params.prompt,
		},
	});
	await gate.waitUntilSettled();
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 2), { instance: buildEntry.instance_id, attempt: 3 });
	assert.ok(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer));
	assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, buildEntry.instance_id)?.final_outcome, "success");
	// Check builder attempt resolution helper for multi-segment + in-session attempts.
	assert.equal(resolveBuilderAttemptRecord(manifest.session_dir, manifest.task_id, buildEntry.instance_id, 1, true).attempt_id, `${buildEntry.instance_id}.1`);
	assert.equal(resolveBuilderAttemptRecord(manifest.session_dir, manifest.task_id, buildEntry.instance_id, 2, true).attempt_id, `${succ1.successor_instance_id}.2`);
	assert.equal(resolveBuilderAttemptRecord(manifest.session_dir, manifest.task_id, buildEntry.instance_id, 3, true).attempt_id, `${succ1.successor_instance_id}.3`);
});

test("Risk-lane and succession cooperation groups reconcile without deadlocking; closed lane requires approval per attempt", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
		lanes: {
			contained: ["src/**"],
			closed: ["security/**"],
		},
	});
	writePersona(f.cwd, "b", ["models: m1 x2, m2 x1"]);
	writePersona(f.cwd, "r", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "chain",
		task: "Risk lane with ladder builder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "b", write_paths: ["security/**"], sub_task: "Edit security file" },
			{ node_id: "review", persona: "r", sub_task: "Review security file", decision: { on_reject: "build" } },
		],
	}, model);
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const loop = manifest.review_plan!.loops[0]!;

	// Root builder, successor builder, and reviewer all share the exact same risk-lane cooperation group!
	const expectedGroup = `risk-lane:${manifest.task_id}:${loop.target}:${loop.reviewer}`;
	assert.equal(nodeCooperationGroup({ task_id: manifest.task_id, instance_id: buildEntry.instance_id, retain_hold_on_failure: true, lanes: manifest.lanes, review_plan: manifest.review_plan }), expectedGroup);
	assert.equal(nodeCooperationGroup({ task_id: manifest.task_id, instance_id: `${buildEntry.instance_id}-s2`, succession: { root_instance_id: buildEntry.instance_id }, retain_hold_on_failure: true, lanes: manifest.lanes, review_plan: manifest.review_plan }), expectedGroup);
	assert.equal(nodeCooperationGroup({ task_id: manifest.task_id, instance_id: reviewEntry.instance_id, lanes: manifest.lanes, review_plan: manifest.review_plan }), expectedGroup);
	assert.equal(riskLaneCooperationGroup({ task_id: manifest.task_id, instance_id: `${buildEntry.instance_id}-s2`, succession: { root_instance_id: buildEntry.instance_id }, review_plan: manifest.review_plan }), expectedGroup);
	assert.equal(nodeCooperationGroupForRoot(manifest.task_id, buildEntry.instance_id, manifest), expectedGroup);
	// Without lanes, a ladder-builder loop still shares the risk-lane cooperation group so members never deadlock.
	assert.equal(nodeCooperationGroupForRoot(manifest.task_id, buildEntry.instance_id, { review_plan: manifest.review_plan }), expectedGroup);

	// Drive attempt 1 touching security/auth.ts and failing, then attempt 2 succeeding -> closed lane blocks approval without human decision!
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b1.start();
	await b1.beforeStart();
	mkdirSync(join(f.cwd, "security"), { recursive: true });
	writeFileSync(join(f.cwd, "security", "auth.ts"), "export const v = 1;\n");
	await b1.complete({ status: "failure", summary: "Failed after touching security", detail: "err" });
	markReadyExited(manifest.session_dir, buildEntry.instance_id);
	await advanceModelLadders(manifest);
	const succ1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, buildEntry.instance_id)[0]!;
	await f.service.statusWithCleanup(manifest.task_id);
	const b2 = workerFromConfig(t, join(manifest.session_dir, `${succ1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b2.start();
	await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, succ1.successor_attempt_id, succ1));
	const rev = workerFromConfig(t, join(manifest.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await rev.start();
	await b2.complete({ status: "success", summary: "Completed security edit", detail: "ok" });
	await rev.beforeStart(wakeFrom(b2, reviewEntry.instance_id));

	// Attempt to approve without human approval in closed lane -> blocked!
	const revRes = await rev.complete({ status: "success", summary: "Approve security edit", detail: "ok", outputs: { verdict: "approve" } });
	assert.equal(revRes.details?.status, "blocked");
	assert.match(String(revRes.content?.[0]?.text ?? ""), /closed/i);

	// Per-attempt human approval in closed lane: attempt 1 and attempt 2 each require their own approval.
	const intervention = {
		choices: [
			{ choice_id: "ship", label: "Approve", route: "approve" as const },
			{ choice_id: "revise", label: "Revise", route: "reject" as const },
		],
	};
	for (const att of [1, 2]) {
		const common = {
			sessionDir: manifest.session_dir,
			runId: manifest.task_id,
			projectCwd: f.cwd,
			lanes: manifest.lanes!,
			reviewPlan: manifest.review_plan,
			loopMembers: loop.members,
			reviewerInstance: loop.reviewer,
			nodeId: "review",
			instanceId: loop.reviewer,
			attempt: att,
			factoryManaged: true,
			intervention,
		};
		assert.equal(evaluateDecisionApprovalRiskLane({ ...common, decisionApprovedByHuman: false }).outcome, "needs_human");
		assert.equal(evaluateDecisionApprovalRiskLane({ ...common, decisionApprovedByHuman: true }).outcome, "proceed");
	}

	// Verify checkout lease acquisition: same-group reviewer succeeds without deadlock, outside exclusive writer waits until finalization.
	const competingGroup = `unrelated:${manifest.task_id}:other`;
	// Note: rev's own blocked completion settled the loop; verify acquiring on an unfinalized session using an independent session check.
	{
		const freshManifest = await f.service.generate({
			topology: "chain",
			task: "Risk lane live lease check",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", write_paths: ["src/**"], sub_task: "Edit src" },
				{ node_id: "review", persona: "r", sub_task: "Review src", decision: { on_reject: "build" } },
			],
		}, model);
		const fBuild = freshManifest.pane_manifest.find(e => e.node_id === "build")!;
		const fRev = freshManifest.pane_manifest.find(e => e.node_id === "review")!;
		const fLoop = freshManifest.review_plan!.loops[0]!;
		const fGroup = `risk-lane:${freshManifest.task_id}:${fLoop.target}:${fLoop.reviewer}`;
		const leaseHeld = await acquireCheckoutObservation({
			projectCwd: f.cwd,
			sessionDir: freshManifest.session_dir,
			runId: freshManifest.task_id,
			nodeId: "build",
			instanceId: fBuild.instance_id,
			attemptId: `${fBuild.instance_id}.1`,
			mode: "exclusive",
			cooperationGroup: fGroup,
			waitMs: 1000,
		});
		try {
			// Same-group reviewer acquires cleanly without deadlocking once the builder parks.
			leaseHeld.park();
			const sameGroupRev = await acquireCheckoutObservation({
				projectCwd: f.cwd,
				sessionDir: freshManifest.session_dir,
				runId: freshManifest.task_id,
				nodeId: "review",
				instanceId: fRev.instance_id,
				attemptId: `${fRev.instance_id}.1`,
				mode: "exclusive",
				cooperationGroup: fGroup,
				waitMs: 1000,
			});
			sameGroupRev.release();
			// Outside exclusive writer cannot slip in while the loop is open.
			await assert.rejects(
				() => acquireCheckoutObservation({
					projectCwd: f.cwd,
					sessionDir: freshManifest.session_dir,
					runId: "other-run",
					nodeId: "outside",
					instanceId: "outside-1",
					attemptId: "outside-1.1",
					mode: "exclusive",
					cooperationGroup: competingGroup,
					waitMs: 120,
				}),
				/timed out|busy|held|unavailable/i,
			);
		} finally {
			leaseHeld.releaseGroup();
		}
	}
	assert.equal(parseManifest(manifest, manifest.task_id).version, LADDER_VERSION);
});

test("r1 Finding 1: non-final builder failures at attempt >= 2 keep loop open and review the final attempt (fail/fail/success & reject/fail/success)", async t => {
	// Case A: fail, fail, success on m1 x3
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "fail fail success",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", write_paths: ["src/**"], sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const loop = manifest.review_plan!.loops[0]!;

		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;

		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b2.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "failure", summary: "fail 2", detail: "d2" });
		markReadyExited(manifest.session_dir, s1.successor_instance_id);

		// Loop MUST still be open and review-1.1 must NOT be blocked!
		assert.equal(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer), undefined);
		assert.equal(existsSync(join(manifest.session_dir, `${re.instance_id}.1.disposition.json`)), false);
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id), undefined);

		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[1]!;
		const b3 = workerFromConfig(t, join(manifest.session_dir, `${s2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b3.start();
		await b3.beforeStart(successionWake(manifest.session_dir, manifest.token, s1.successor_instance_id, s2.successor_attempt_id, s2));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await rev.start();
		await b3.complete({ status: "success", summary: "ok 3", detail: "d3" });
		await rev.beforeStart(wakeFrom(b3, re.instance_id));
		await rev.complete({ status: "success", summary: "approved 3", detail: "good", outputs: { verdict: "approve" } });
		assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 1), { instance: be.instance_id, attempt: 3 });
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id)?.final_outcome, "success");
	}

	// Case B: reject, in-session fail, success on m1 x3
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "reject fail success",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", write_paths: ["src/**"], sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const loop = manifest.review_plan!.loops[0]!;

		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b1.start(); await rev.start(); await b1.beforeStart();
		await b1.complete({ status: "success", summary: "try 1", detail: "d1" });
		await rev.beforeStart(wakeFrom(b1, re.instance_id));
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });

		// In-session attempt 2 fails -> loop MUST stay open and root ownership MUST stay admitted!
		await b1.beforeStart(wakeFrom(rev, be.instance_id));
		await b1.complete({ status: "failure", summary: "in-session fail 2", detail: "boom" });
		markReadyExited(manifest.session_dir, be.instance_id);
		assert.equal(readFinalization(manifest.session_dir, manifest.task_id, loop, loop.reviewer), undefined);
		assert.equal(parseOwnershipRecord(readJson<unknown>(ownershipPath(manifest.session_dir, be.instance_id)), {
			run_id: manifest.task_id, instance_id: be.instance_id, node_id: be.node_id, persona_name: be.persona_name, attempt_id: `${be.instance_id}.1`,
		}).state, "admitted");

		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b3 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b3.start();
		await b3.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b3.complete({ status: "success", summary: "fixed 3", detail: "d3" });
		await rev.beforeStart(wakeFrom(b3, re.instance_id));
		await rev.complete({ status: "success", summary: "approved 3", detail: "good", outputs: { verdict: "approve" } });
		assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 2), { instance: be.instance_id, attempt: 3 });
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id)?.final_outcome, "success");
	}
});

test("r1 Finding 2: dead parked builder rejected with tries left gets same-rung replacement covered by reserved revision", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
	writePersona(f.cwd, "b", ["models: m1 x3"]);
	writePersona(f.cwd, "r", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "dead parked builder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "b", sub_task: "build" },
			{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const loop = manifest.review_plan!.loops[0]!;

	const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b1.start(); await rev.start(); await b1.beforeStart();
	await b1.complete({ status: "success", summary: "try 1", detail: "d1" });
	await rev.beforeStart(wakeFrom(b1, re.instance_id));
	// Parked builder exits before review rejects.
	markReadyExited(manifest.session_dir, be.instance_id);
	await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
	assert.equal(revisionReserved(manifest.session_dir, manifest.task_id, loop, 2), true);
	const budgetBefore = reviewBudgetSummary(manifest.session_dir, manifest.task_id, manifest.review_plan!).reserved_attempts;

	// Status reports waiting_for_next_agent, and dispatcher replaces with fresh same-rung succession covered by review_revision: 2.
	const st = f.service.status(manifest.task_id);
	assert.equal(st.agents.find(a => a.node_id === "build")?.waiting_for_next_agent, true);
	const adv = await advanceModelLadders(manifest);
	assert.equal(adv.committed, 1);
	const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
	assert.equal(s1.successor_model, "test-provider/cheap");
	assert.equal(s1.review_revision, 2);
	assert.equal(reviewBudgetSummary(manifest.session_dir, manifest.task_id, manifest.review_plan!).reserved_attempts, budgetBefore);

	await f.service.statusWithCleanup(manifest.task_id);
	const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b2.start();
	await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
	await b2.complete({ status: "success", summary: "try 2", detail: "d2" });
	await rev.beforeStart(wakeFrom(b2, re.instance_id));
	await rev.complete({ status: "success", summary: "approved 2", detail: "good", outputs: { verdict: "approve" } });
	assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id)?.final_outcome, "success");
});

test("r1 Findings 4 & 9: recovery repairs all 3 unclaimed loop edges and status shows latest in-session attempt", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
	writePersona(f.cwd, "b", ["models: m1 x3"]);
	writePersona(f.cwd, "r", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "recovery all 3 edges",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "b", sub_task: "build" },
			{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const re = manifest.pane_manifest.find(e => e.node_id === "review")!;

	// Fail attempt 1, succeed on s2.2 (unclaimed offer to review-1.1).
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b1.start(); await b1.beforeStart();
	await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
	markReadyExited(manifest.session_dir, be.instance_id);
	await advanceModelLadders(manifest);
	await f.service.statusWithCleanup(manifest.task_id);
	const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
	const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b2.start(); await rev.start();
	await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
	await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });

	// Edge 1: unclaimed builder -> reviewer 1
	const insp1 = await f.service.recover(manifest.task_id, { action: "inspect", agent: "review" });
	assert.ok(insp1.assessments.some(a => a.verdict === "retry_delivery" && a.destination.attempt_id === `${re.instance_id}.1`), JSON.stringify(insp1.assessments));

	await rev.beforeStart(wakeFrom(b2, re.instance_id));
	await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });

	// Edge 2: unclaimed reviewer -> builder feedback (s2.3)
	const insp2 = await f.service.recover(manifest.task_id, { action: "inspect", agent: "build" });
	assert.ok(insp2.assessments.some(a => a.verdict === "retry_delivery" && a.destination.instance_id === s1.successor_instance_id && a.destination.attempt_id === `${s1.successor_instance_id}.3`), JSON.stringify(insp2.assessments));

	await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
	await b2.complete({ status: "success", summary: "ok 3", detail: "d3" });

	// Finding 9: status shows latest in-session attempt s2.3 (parked: true), NOT stale s2.2!
	const st = f.service.status(manifest.task_id);
	const bState = st.agents.find(a => a.node_id === "build")!;
	assert.equal(bState.attempt_id, `${s1.successor_instance_id}.3`);
	assert.equal(bState.parked, true);
	assert.deepEqual(st.worker_errors, []);

	// Edge 3: unclaimed builder -> reviewer 2
	const insp3 = await f.service.recover(manifest.task_id, { action: "inspect", agent: "review" });
	assert.ok(insp3.assessments.some(a => a.verdict === "retry_delivery" && a.destination.attempt_id === `${re.instance_id}.2`), JSON.stringify(insp3.assessments));
});

test("r1 Finding 5: reviewer or middle-node failure after builder succession leaves worker_errors empty", async t => {
	// Case A: reviewer failure after builder succession
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x2"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "reviewer fails after succession",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;

		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await rev.beforeStart(wakeFrom(b2, re.instance_id));
		await rev.complete({ status: "failure", summary: "reviewer broke", detail: "err" });

		assert.equal(existsSync(join(manifest.session_dir, `${be.instance_id}.2.disposition.json`)), false);
		const st = f.service.status(manifest.task_id);
		assert.deepEqual(st.worker_errors, []);
	}

	// Case B: middle-node failure after builder succession
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x2"]);
		writePersona(f.cwd, "m", ["model: test-provider/helper"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "middle fails after succession",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "middle", persona: "m", depends_on: ["build"], sub_task: "middle" },
				{ node_id: "review", persona: "r", depends_on: ["middle"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const me = manifest.pane_manifest.find(e => e.node_id === "middle")!;

		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const mid = workerFromConfig(t, join(manifest.session_dir, `${me.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await mid.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await mid.beforeStart(wakeFrom(b2, me.instance_id));
		await mid.complete({ status: "failure", summary: "middle broke", detail: "err" });

		assert.equal(existsSync(join(manifest.session_dir, `${be.instance_id}.2.disposition.json`)), false);
		const st = f.service.status(manifest.task_id);
		assert.deepEqual(st.worker_errors, []);
	}
});

test("r1 Findings 6, 7, 8, 12: rejected last-try partial, crash between finalize and ladder-final, non-ladder usage, parseReviewPlan guard", async t => {
	// Finding 6: rejected last-try partial under allow_partial reviewer applies on_exhausted, NOT "partial result stands".
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x1"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "rejected last partial",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], dependency_policy: "allow_partial", sub_task: "review", decision: { on_reject: "build", on_exhausted: "needs_attention" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b1.start(); await rev.start(); await b1.beforeStart();
		await b1.complete({ status: "partial", summary: "half done", detail: "d" });
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id), undefined);
		await rev.beforeStart(wakeFrom(b1, re.instance_id));
		await rev.complete({ status: "success", summary: "not enough", detail: "fix", outputs: { verdict: "changes_requested" } });
		const lf = readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id);
		assert.equal(lf?.final_outcome, "exhausted");
		assert.ok(!lf?.reason.includes("partial result stands"), lf?.reason);
	}

	// Finding 7: crash between finalize.json and ladder-final.json when run budget stops in-session revision.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: "cap crash recovery",
			project_cwd: f.cwd,
			max_total_attempts: 2,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build", on_exhausted: "needs_attention" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b1.start(); await rev.start(); await b1.beforeStart();
		await b1.complete({ status: "success", summary: "try 1", detail: "d" });
		await rev.beforeStart(wakeFrom(b1, re.instance_id));
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		// Simulate crash between finalize.json and ladder-final.json.
		const lfPath = join(manifest.session_dir, `${be.instance_id}.ladder-final.json`);
		assert.ok(existsSync(lfPath));
		(await import("node:fs")).rmSync(lfPath);
		const adv = await advanceModelLadders(manifest);
		assert.equal(adv.finalized, 1);
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id)?.final_outcome, "exhausted");
		assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "build")?.execution, "needs_attention");
	}

	// Finding 8: non-ladder loop reviewer keeps usage block in readBoundedInput.
	{
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "plain loop usage",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "plain", sub_task: "build" },
				{ node_id: "review", persona: "plain", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b1.start(); await rev.start(); await b1.beforeStart();
		await b1.complete({ status: "success", summary: "ok", detail: "d" });
		const resFile = resultPath(manifest.session_dir, `${be.instance_id}.1`);
		const saved = readJson<Record<string, unknown>>(resFile);
		atomicJson(resFile, { ...saved, usage: { model: "test-provider/helper", input_tokens: 1, output_tokens: 2 } });
		const read = readBoundedInput({ config: rev.config, kind: "result", node_id: "build" });
		assert.ok(read.text.includes("\"usage\""), "non-ladder loop reviewer must keep usage");
	}

	// Finding 12: parseReviewPlan rejects null loop with intended error instead of TypeError.
	const { parseReviewPlan } = await import("./review-plan.ts");
	assert.throws(
		() => parseReviewPlan({ max_total_attempts: 2, max_total_attempts_source: "built-in", node_count: 2, loops: [null] }),
		/Invalid persisted review loop/,
	);
});

test("r2 Finding 1: status polls while succession builder is parked keep succession admitted and let ladder advance", async t => {
	// Row 1: rejection moving to rung 2 (m1 x2, m2 x2)
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "b", ["models: m1 x2, m2 x2"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "poll parked then rung 2",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		// Poll statusWithCleanup while s2 is parked waiting for review!
		await f.service.statusWithCleanup(manifest.task_id);
		assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!.phase, "admitted");
		await rev.beforeStart(wakeFrom(b2, re.instance_id));
		await f.service.statusWithCleanup(manifest.task_id);
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await f.service.statusWithCleanup(manifest.task_id);
		await advanceModelLadders(manifest);
		const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id);
		assert.equal(chain.length, 2);
		assert.equal(chain[1]!.successor_model, "test-provider/strong");
	}

	// Row 2: parked succession agent dies then is rejected
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "poll parked then dead reject",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await f.service.statusWithCleanup(manifest.task_id);
		assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!.phase, "admitted");
		await rev.beforeStart(wakeFrom(b2, re.instance_id));
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await f.service.statusWithCleanup(manifest.task_id);
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		await f.service.statusWithCleanup(manifest.task_id);
		await advanceModelLadders(manifest);
		const chain = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id);
		assert.equal(chain.length, 2);
		assert.equal(chain[1]!.review_revision, 2);
	}

	// Row 3: parked succession agent polled, rejected, then in-session revision fails
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x4"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "poll parked then revision fails",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await f.service.statusWithCleanup(manifest.task_id);
		assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!.phase, "admitted");
		await rev.beforeStart(wakeFrom(b2, re.instance_id));
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
		await f.service.statusWithCleanup(manifest.task_id);
		await b2.complete({ status: "failure", summary: "rev fail 3", detail: "boom" });
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await f.service.statusWithCleanup(manifest.task_id);
		await advanceModelLadders(manifest);
		assert.equal(readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id).length, 2);
	}
});

test("r2 Findings 2 & 5: real retry_delivery repairs all 3 edges without creating spurious offers; status shows running during in-session revision", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
	writePersona(f.cwd, "b", ["models: m1 x3"]);
	writePersona(f.cwd, "r", ["model: test-provider/helper"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "real retry_delivery all 3 edges",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "b", sub_task: "build" },
			{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const loop = manifest.review_plan!.loops[0]!;

	const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await b1.start(); await b1.beforeStart();
	await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
	markReadyExited(manifest.session_dir, be.instance_id);
	await advanceModelLadders(manifest);
	await f.service.statusWithCleanup(manifest.task_id);
	const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
	const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
	await b2.start(); await rev.start();
	await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
	await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });

	// Edge 1: real retry_delivery builder -> reviewer 1 (must NOT create spurious review-1.2 offer!).
	const woken1: string[] = [];
	const retry1 = await f.service.recover(manifest.task_id, { action: "retry_delivery", agent: "review" }, {
		senderSession: "dispatcher",
		wake: async (_target, prompt) => { woken1.push(prompt); },
	});
	assert.equal(retry1.refused, undefined);
	assert.equal(woken1.length, 1);
	assert.equal(existsSync(handoffOfferPath(manifest.session_dir, `${re.instance_id}.2`, be.instance_id)), false);

	await rev.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: { customType: "coms-inbound", content: woken1[0]!, details: { sender_session: "dispatcher" } },
	});
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 1), { instance: be.instance_id, attempt: 2 });
	await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });

	// Edge 2: real retry_delivery reviewer -> builder feedback (s2.3).
	const woken2: string[] = [];
	const retry2 = await f.service.recover(manifest.task_id, { action: "retry_delivery", agent: "build" }, {
		senderSession: "dispatcher",
		wake: async (_target, prompt) => { woken2.push(prompt); },
	});
	assert.equal(retry2.refused, undefined);
	assert.equal(woken2.length, 1);

	await b2.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: { customType: "coms-inbound", content: woken2[0]!, details: { sender_session: "dispatcher" } },
	});

	// r2 Finding 5: while b2 is working on s2.3, status shows running / working with s2.3 (NOT succeeded/closed s2.2).
	const workingStatus = f.service.status(manifest.task_id);
	const workingBuild = workingStatus.agents.find(a => a.node_id === "build")!;
	assert.equal(workingBuild.attempt_id, `${s1.successor_instance_id}.3`);
	assert.equal(workingBuild.execution, "running");
	assert.equal(workingBuild.state, "working");
	assert.equal(workingBuild.parked, false);
	assert.ok(workingStatus.pending.includes("build"));
	assert.deepEqual(workingStatus.worker_errors, []);

	await b2.complete({ status: "success", summary: "ok 3", detail: "d3" });

	// Edge 3: real retry_delivery builder -> reviewer 2 (must NOT create spurious review-1.3 offer!).
	const woken3: string[] = [];
	const retry3 = await f.service.recover(manifest.task_id, { action: "retry_delivery", agent: "review" }, {
		senderSession: "dispatcher",
		wake: async (_target, prompt) => { woken3.push(prompt); },
	});
	assert.equal(retry3.refused, undefined);
	assert.equal(woken3.length, 1);
	assert.equal(existsSync(handoffOfferPath(manifest.session_dir, `${re.instance_id}.3`, be.instance_id)), false);

	await rev.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: { customType: "coms-inbound", content: woken3[0]!, details: { sender_session: "dispatcher" } },
	});
	assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 2), { instance: be.instance_id, attempt: 3 });
	await rev.complete({ status: "success", summary: "approved", detail: "good", outputs: { verdict: "approve" } });
	assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id)?.final_outcome, "success");
	assert.deepEqual(f.service.status(manifest.task_id).worker_errors, []);
});

test("r2 Finding 3: run cancel, node cancel, and force-close handle revising and parked succession builders cleanly", async t => {
	// Case A: run cancel while s2.3 is actively revising -> cancelling (NOT cancelled) until stopped.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "run cancel revising succession",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await rev.beforeStart(wakeFrom(b2, re.instance_id));
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
		// Ensure progress heartbeat shows working on s2.3.
		atomicJson(join(manifest.session_dir, `${s1.successor_instance_id}.progress.json`), {
			version: 1, token: manifest.token, instance_id: s1.successor_instance_id,
			attempt_id: `${s1.successor_instance_id}.3`, state: "working", updated_at: Date.now(),
		});

		const cancelRes = await f.service.cancel(manifest.task_id, { reason: "Stop run during revision", grace_ms: 5000 });
		assert.deepEqual(cancelRes.cancelling.map(c => c.node_id), ["build"], JSON.stringify(cancelRes));
		assert.equal(cancelRes.cancelled.includes("build"), false);

		// Force-close after grace period settles cleanly.
		await assert.rejects(
			() => f.service.cancel(manifest.task_id, { agents: ["build"], reason: "Too early", force_close: true, grace_ms: 5000 }),
			/grace period/i,
		);
		// Rewind cancel timestamps so grace elapsed for force_close check.
		const pastIso = new Date(Date.now() - 10_000).toISOString();
		const succCancelPath = join(manifest.session_dir, `${s1.successor_instance_id}.cancel.json`);
		const savedCancel = readJson<Record<string, unknown>>(succCancelPath);
		atomicJson(succCancelPath, { ...savedCancel, requested_at: pastIso, grace_ms: 0, force_close_after: pastIso });
		const rootCancelPath = join(manifest.session_dir, `${be.instance_id}.cancel.json`);
		if (existsSync(rootCancelPath)) {
			const savedRoot = readJson<Record<string, unknown>>(rootCancelPath);
			atomicJson(rootCancelPath, { ...savedRoot, requested_at: pastIso, grace_ms: 0, force_close_after: pastIso });
		}
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		const fcRes = await f.service.cancel(manifest.task_id, { agents: ["build"], reason: "Force stop", force_close: true, grace_ms: 0 });
		assert.ok(fcRes.cancelled.includes("build"));
		assert.ok(existsSync(join(manifest.session_dir, `${s1.successor_instance_id}.3.disposition.json`)));
	}

	// Case B: node cancel while s2.2 is parked waiting for review
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "node cancel parked succession",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b2.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await f.service.statusWithCleanup(manifest.task_id);

		const cancelRes = await f.service.cancel(manifest.task_id, { agents: ["build"], reason: "Cancel parked builder", grace_ms: 5000 });
		assert.ok(cancelRes.cancelled.includes("build"), JSON.stringify(cancelRes));
		assert.ok(existsSync(join(manifest.session_dir, `${s1.successor_instance_id}.cancel.json`)));
	}
});

test("r3 Finding 1: cancelling a loop with a replaced builder settles terminal with empty worker_errors at every stage and target", async t => {
	type Target = "run" | "build" | "review";
	const cases: Array<{ stage: string; targets: Target[] }> = [
		{ stage: "s2.2_working", targets: ["run", "build"] },
		{ stage: "s2.2_working_then_completes", targets: ["review"] },
		{ stage: "s2.2_parked", targets: ["run", "build", "review"] },
		{ stage: "s2.3_revising", targets: ["run", "build"] },
		{ stage: "s2.3_revising_then_completes", targets: ["review"] },
	];

	for (const { stage, targets } of cases) {
		for (const target of targets) {
			const label = `${stage}:${target}`;
			const f = serviceFixture(t, ["helper"]);
			writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
			writePersona(f.cwd, "b", ["models: m1 x3"]);
			writePersona(f.cwd, "r", ["model: test-provider/helper"]);
			const manifest = await f.service.generate({
				topology: "graph",
				task: `cancel ${label}`,
				project_cwd: f.cwd,
				agents: [
					{ node_id: "build", persona: "b", sub_task: "build" },
					{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
				],
			}, model);
			const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
			const re = manifest.pane_manifest.find(e => e.node_id === "review")!;

			const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
			await b1.start(); await b1.beforeStart();
			await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
			markReadyExited(manifest.session_dir, be.instance_id);
			await advanceModelLadders(manifest);
			await f.service.statusWithCleanup(manifest.task_id);
			const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
			const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
			const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
			await b2.start(); await rev.start();
			await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));

			const writeWorking = (attNum: number) => atomicJson(join(manifest.session_dir, `${s1.successor_instance_id}.progress.json`), {
				version: 1, token: manifest.token, instance_id: s1.successor_instance_id,
				attempt_id: `${s1.successor_instance_id}.${attNum}`, state: "working", updated_at: Date.now(),
			});
			const stopWithCancelledDisp = (attNum: number) => {
				atomicJson(join(manifest.session_dir, `${s1.successor_instance_id}.${attNum}.disposition.json`), {
					version: 1,
					identity: {
						run_id: manifest.task_id, node_id: "build", persona_name: "b",
						instance_id: s1.successor_instance_id, attempt_id: `${s1.successor_instance_id}.${attNum}`,
					},
					state: "cancelled",
					reason: `Cancelled ${label}`,
					causes: [],
					recorded_at: new Date().toISOString(),
				});
				markReadyExited(manifest.session_dir, s1.successor_instance_id);
			};

			if (stage === "s2.2_working" || stage === "s2.2_working_then_completes") {
				writeWorking(2);
			} else if (stage === "s2.2_parked") {
				await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
				await f.service.statusWithCleanup(manifest.task_id);
			} else if (stage === "s2.3_revising" || stage === "s2.3_revising_then_completes") {
				await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
				await rev.beforeStart(wakeFrom(b2, re.instance_id));
				await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
				await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
				writeWorking(3);
			}

			const cancelReq = target === "run"
				? { reason: `Cancel ${label}`, grace_ms: 5000 }
				: { agents: [target], reason: `Cancel ${label}`, grace_ms: 5000 };
			await f.service.cancel(manifest.task_id, cancelReq);

			if (stage === "s2.2_working") {
				stopWithCancelledDisp(2);
			} else if (stage === "s2.2_working_then_completes") {
				await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
			} else if (stage === "s2.3_revising") {
				stopWithCancelledDisp(3);
			} else if (stage === "s2.3_revising_then_completes") {
				await b2.complete({ status: "success", summary: "ok 3", detail: "d3" });
			}

			for (let poll = 0; poll < 4; poll++) {
				await f.service.statusWithCleanup(manifest.task_id);
			}
			const st = f.service.status(manifest.task_id);
			const bFin = existsSync(join(manifest.session_dir, `${be.instance_id}.finalize.json`)) ? readJson(join(manifest.session_dir, `${be.instance_id}.finalize.json`)) : undefined;
			const rFin = existsSync(join(manifest.session_dir, `${re.instance_id}.finalize.json`)) ? readJson(join(manifest.session_dir, `${re.instance_id}.finalize.json`)) : undefined;
			assert.deepEqual(st.worker_errors, [], `[${label}] unexpected worker_errors: ${JSON.stringify(st.worker_errors)} bFin=${JSON.stringify(bFin)} rFin=${JSON.stringify(rFin)} agents=${JSON.stringify(st.agents.map(a => ({ id: a.node_id, att: a.attempt_id, ex: a.execution, st: a.state })))}`);
			assert.equal(st.outcome.terminal, true, `[${label}] expected terminal outcome, got ${JSON.stringify(st.outcome)} agents=${JSON.stringify(st.agents.map(a => ({ id: a.node_id, ex: a.execution, st: a.state, att: a.attempt_id, err: a.error })))}`);
		}
	}
});

test("r3 Finding 2: recovery repairs missing builder-to-reviewer offers for review 1 and 2 with and without earlier failure", async t => {
	for (const withFailure of [false, true]) {
		const tag = withFailure ? "after_failure" : "first_agent";
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: `missing offer ${tag}`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const loop = manifest.review_plan!.loops[0]!;
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await rev.start();

		let activeBuilder = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await activeBuilder.start();
		await activeBuilder.beforeStart();
		if (withFailure) {
			await activeBuilder.complete({ status: "failure", summary: "fail 1", detail: "d1" });
			markReadyExited(manifest.session_dir, be.instance_id);
			await advanceModelLadders(manifest);
			await f.service.statusWithCleanup(manifest.task_id);
			const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
			activeBuilder = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
			await activeBuilder.start();
			await activeBuilder.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		}

		// Review 1: builder completes, delete offer file to simulate crash before offer write.
		await activeBuilder.complete({ status: "success", summary: "build rev1", detail: "d" });
		const offer1 = handoffOfferPath(manifest.session_dir, `${re.instance_id}.1`, be.instance_id);
		if (existsSync(offer1)) rmSync(offer1);
		const woken1: string[] = [];
		const retry1 = await f.service.recover(manifest.task_id, { action: "retry_delivery", agent: "review" }, {
			senderSession: "dispatcher",
			wake: async (_target, prompt) => { woken1.push(prompt); },
		});
		assert.equal(retry1.refused, undefined, `[${tag} r1] ${retry1.refused}`);
		assert.equal(woken1.length, 1, `[${tag} r1] expected wake`);
		await rev.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: { customType: "coms-inbound", content: woken1[0]!, details: { sender_session: "dispatcher" } },
		});
		assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 1), {
			instance: be.instance_id,
			attempt: withFailure ? 2 : 1,
		});
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });

		// Review 2: builder revises in session, delete offer file to simulate crash before offer write.
		await activeBuilder.beforeStart(wakeFrom(rev, activeBuilder.config.instance_id));

		// r3 Finding 3: for first_agent (root revising build-1.2), status must show attempt_id build-1.2!
		if (!withFailure) {
			const rootRevSt = f.service.status(manifest.task_id);
			const rootBuild = rootRevSt.agents.find(a => a.node_id === "build")!;
			assert.equal(rootBuild.attempt_id, `${be.instance_id}.2`);
			assert.equal(rootBuild.execution, "running");
			assert.equal(rootBuild.state, "working");
		}

		await activeBuilder.complete({ status: "success", summary: "build rev2", detail: "d" });
		const offer2 = handoffOfferPath(manifest.session_dir, `${re.instance_id}.2`, be.instance_id);
		if (existsSync(offer2)) rmSync(offer2);
		const woken2: string[] = [];
		const retry2 = await f.service.recover(manifest.task_id, { action: "retry_delivery", agent: "review" }, {
			senderSession: "dispatcher",
			wake: async (_target, prompt) => { woken2.push(prompt); },
		});
		assert.equal(retry2.refused, undefined, `[${tag} r2] ${retry2.refused}`);
		assert.equal(woken2.length, 1, `[${tag} r2] expected wake`);
		await rev.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: { customType: "coms-inbound", content: woken2[0]!, details: { sender_session: "dispatcher" } },
		});
		assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 2), {
			instance: be.instance_id,
			attempt: withFailure ? 3 : 2,
		});
		await rev.complete({ status: "success", summary: "approved", detail: "ok", outputs: { verdict: "approve" } });
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, be.instance_id)?.final_outcome, "success");
		assert.deepEqual(f.service.status(manifest.task_id).worker_errors, []);
	}
});

test("r4 Findings 1 & 4: retry_delivery never offers a failed builder attempt while a newer attempt is launching/working; status shows succession attempt_id", async t => {
	const assertNoRetryOffer = async (
		f: ReturnType<typeof serviceFixture>,
		taskId: string,
		sessionDir: string,
		revInstanceId: string,
		reviewAttempt: number,
		buildInstanceId: string,
		label: string,
	) => {
		const woken: string[] = [];
		const offerFile = handoffOfferPath(sessionDir, `${revInstanceId}.${reviewAttempt}`, buildInstanceId);
		try {
			const res = await f.service.recover(taskId, { action: "retry_delivery", agent: "review" }, {
				senderSession: "dispatcher",
				wake: async (_target, prompt) => { woken.push(prompt); },
			});
			assert.ok(res.refused, `[${label}] expected refusal, got ${JSON.stringify(res)}`);
		} catch {
			// Throwing "no inbound handoff" is also a clean refusal.
		}
		assert.equal(woken.length, 0, `[${label}] must not wake reviewer`);
		assert.equal(existsSync(offerFile), false, `[${label}] must not create offer ${offerFile}`);
	};

	// Row 1 & Row 2: attempt 1 failed + s2.2 working; then s2.2 rejected + s2.3 revising.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x4"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "r4 f1 rows 1 and 2",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));

		// r4 Finding 4: while s2.2 is working (no result yet), status shows a1-build-s2.2 (NOT a1-build.1).
		assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "build")?.attempt_id, `${s1.successor_instance_id}.2`);
		// Row 1: attempt 1 failed, s2.2 working.
		await assertNoRetryOffer(f, manifest.task_id, manifest.session_dir, re.instance_id, 1, be.instance_id, "row1_s2.2_working");

		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await rev.beforeStart(wakeFrom(b2, re.instance_id));
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));

		// Row 2: s2.2 rejected, s2.3 revising.
		await assertNoRetryOffer(f, manifest.task_id, manifest.session_dir, re.instance_id, 2, be.instance_id, "row2_s2.3_revising");

		// Row 4: s2.3 fails, s4.4 working.
		await b2.complete({ status: "failure", summary: "fail 3", detail: "d3" });
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[1]!;
		const b4 = workerFromConfig(t, join(manifest.session_dir, `${s2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b4.start();
		await b4.beforeStart(successionWake(manifest.session_dir, manifest.token, s1.successor_instance_id, s2.successor_attempt_id, s2));
		// r4 Finding 4: while s4.4 is working, status shows a1-build-s4.4 (NOT a1-build-s2.3).
		assert.equal(f.service.status(manifest.task_id).agents.find(a => a.node_id === "build")?.attempt_id, `${s2.successor_instance_id}.4`);
		await assertNoRetryOffer(f, manifest.task_id, manifest.session_dir, re.instance_id, 2, be.instance_id, "row4_s4.4_working");
	}

	// Row 3: s2.2 rejected, parked builder dead, replacement s3.3 working.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x4"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "r4 f1 row 3",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "review", persona: "r", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await rev.beforeStart(wakeFrom(b2, re.instance_id));
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[1]!;
		const b3 = workerFromConfig(t, join(manifest.session_dir, `${s2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b3.start();
		await b3.beforeStart(successionWake(manifest.session_dir, manifest.token, s1.successor_instance_id, s2.successor_attempt_id, s2));
		await assertNoRetryOffer(f, manifest.task_id, manifest.session_dir, re.instance_id, 2, be.instance_id, "row3_s3.3_working");
	}
});

test("r4 Finding 2: middle-node loop tracks revisions, failures, cancellations, and lost offers after builder failure", async t => {
	const setupAfterRejection = async () => {
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "b", ["models: m1 x3"]);
		writePersona(f.cwd, "m", ["model: test-provider/helper"]);
		writePersona(f.cwd, "r", ["model: test-provider/helper"]);
		const manifest = await f.service.generate({
			topology: "graph",
			task: "middle loop after builder failure",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "b", sub_task: "build" },
				{ node_id: "middle", persona: "m", depends_on: ["build"], sub_task: "middle" },
				{ node_id: "review", persona: "r", depends_on: ["middle"], sub_task: "review", decision: { on_reject: "build" } },
			],
		}, model);
		const be = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const me = manifest.pane_manifest.find(e => e.node_id === "middle")!;
		const re = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const loop = manifest.review_plan!.loops[0]!;
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${be.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start(); await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		markReadyExited(manifest.session_dir, be.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, be.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const mid = workerFromConfig(t, join(manifest.session_dir, `${me.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		const rev = workerFromConfig(t, join(manifest.session_dir, `${re.instance_id}.config.json`), makeModelOverrides("test-provider/helper"));
		await b2.start(); await mid.start(); await rev.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, be.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "success", summary: "ok 2", detail: "d2" });
		await mid.beforeStart(wakeFrom(b2, me.instance_id));
		await mid.complete({ status: "success", summary: "mid 1", detail: "m1" });
		await rev.beforeStart(wakeFrom(mid, re.instance_id));
		await rev.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
		return { f, manifest, be, me, re, loop, s1, b2, mid, rev };
	};

	// Row 1 & Row 5: middle working on attempt 2 (no error, middle-1.2); then lost offer middle->review 2 repaired via retry_delivery.
	{
		const { f, manifest, be, me, re, loop, s1, b2, mid, rev } = await setupAfterRejection();
		await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
		await b2.complete({ status: "success", summary: "ok 3", detail: "d3" });
		await mid.beforeStart(wakeFrom(b2, me.instance_id));

		const stWorking = f.service.status(manifest.task_id);
		assert.deepEqual(stWorking.worker_errors, []);
		const midSt = stWorking.agents.find(a => a.node_id === "middle")!;
		assert.equal(midSt.attempt_id, `${me.instance_id}.2`);
		assert.equal(midSt.execution, "running");

		await mid.complete({ status: "success", summary: "mid 2", detail: "m2" });
		const offer2 = handoffOfferPath(manifest.session_dir, `${re.instance_id}.2`, me.instance_id);
		if (existsSync(offer2)) rmSync(offer2);
		const woken: string[] = [];
		const retry = await f.service.recover(manifest.task_id, { action: "retry_delivery", agent: "review" }, {
			senderSession: "dispatcher",
			wake: async (_target, prompt) => { woken.push(prompt); },
		});
		assert.equal(retry.refused, undefined, retry.refused);
		assert.equal(woken.length, 1);
		await rev.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: { customType: "coms-inbound", content: woken[0]!, details: { sender_session: "dispatcher" } },
		});
		assert.deepEqual(requireReviewedBuilderAttempt(manifest.session_dir, manifest.task_id, loop, 2), { instance: be.instance_id, attempt: 3 });
		await rev.complete({ status: "success", summary: "approved", detail: "ok", outputs: { verdict: "approve" } });
		assert.deepEqual(f.service.status(manifest.task_id).worker_errors, []);
	}

	// Row 2: middle fails attempt 2 -> failed, terminal, empty worker_errors.
	{
		const { f, manifest, me, s1, b2, mid, rev } = await setupAfterRejection();
		await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
		await b2.complete({ status: "success", summary: "ok 3", detail: "d3" });
		await mid.beforeStart(wakeFrom(b2, me.instance_id));
		await mid.complete({ status: "failure", summary: "mid broke 2", detail: "err" });
		for (let i = 0; i < 4; i++) await f.service.statusWithCleanup(manifest.task_id);
		const st = f.service.status(manifest.task_id);
		assert.deepEqual(st.worker_errors, []);
		assert.equal(st.outcome.terminal, true);
		assert.equal(st.agents.find(a => a.node_id === "middle")?.execution, "failed");
	}

	// Row 3: run cancelled while middle works on attempt 2 -> cancelling lists middle, then settles terminal.
	{
		const { f, manifest, me, s1, b2, mid, rev } = await setupAfterRejection();
		await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
		await b2.complete({ status: "success", summary: "ok 3", detail: "d3" });
		await mid.beforeStart(wakeFrom(b2, me.instance_id));
		atomicJson(join(manifest.session_dir, `${me.instance_id}.progress.json`), {
			version: 1, token: manifest.token, instance_id: me.instance_id,
			attempt_id: `${me.instance_id}.2`, state: "working", updated_at: Date.now(),
		});
		const cancelRes = await f.service.cancel(manifest.task_id, { reason: "Stop during middle 2", grace_ms: 5000 });
		assert.ok(cancelRes.cancelling.some(c => c.node_id === "middle"), JSON.stringify(cancelRes));
		atomicJson(join(manifest.session_dir, `${me.instance_id}.2.disposition.json`), {
			version: 1,
			identity: { run_id: manifest.task_id, node_id: "middle", persona_name: "m", instance_id: me.instance_id, attempt_id: `${me.instance_id}.2` },
			state: "cancelled",
			reason: "Stop during middle 2",
			causes: [],
			recorded_at: new Date().toISOString(),
		});
		markReadyExited(manifest.session_dir, me.instance_id);
		for (let i = 0; i < 4; i++) await f.service.statusWithCleanup(manifest.task_id);
		const st = f.service.status(manifest.task_id);
		assert.deepEqual(st.worker_errors, []);
		assert.equal(st.outcome.terminal, true);
	}

	// Row 4: run / build / review / middle cancelled while s2.3 revises -> settles terminal, empty worker_errors.
	for (const target of ["run", "build", "review", "middle"] as const) {
		const { f, manifest, s1, b2, rev } = await setupAfterRejection();
		await b2.beforeStart(wakeFrom(rev, s1.successor_instance_id));
		atomicJson(join(manifest.session_dir, `${s1.successor_instance_id}.progress.json`), {
			version: 1, token: manifest.token, instance_id: s1.successor_instance_id,
			attempt_id: `${s1.successor_instance_id}.3`, state: "working", updated_at: Date.now(),
		});
		const req = target === "run" ? { reason: `Cancel ${target}`, grace_ms: 5000 } : { agents: [target], reason: `Cancel ${target}`, grace_ms: 5000 };
		await f.service.cancel(manifest.task_id, req);
		atomicJson(join(manifest.session_dir, `${s1.successor_instance_id}.3.disposition.json`), {
			version: 1,
			identity: { run_id: manifest.task_id, node_id: "build", persona_name: "b", instance_id: s1.successor_instance_id, attempt_id: `${s1.successor_instance_id}.3` },
			state: "cancelled",
			reason: `Cancel ${target}`,
			causes: [],
			recorded_at: new Date().toISOString(),
		});
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		for (let i = 0; i < 4; i++) await f.service.statusWithCleanup(manifest.task_id);
		const st = f.service.status(manifest.task_id);
		assert.deepEqual(st.worker_errors, [], `[middle:${target}] ${JSON.stringify(st.worker_errors)}`);
		assert.equal(st.outcome.terminal, true, `[middle:${target}] outcome=${JSON.stringify(st.outcome)} agents=${JSON.stringify(st.agents.map(a => ({ id: a.node_id, ex: a.execution, att: a.attempt_id })))}`);
	}
});

test("T09 r1 Finding 1 & 4: planned persona fallback runs after reviewer replacement, sees findings, and replaced reviewer judges it", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
	writePersona(f.cwd, "stronger", ["model: test-provider/top"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong, test-provider/top"]);
	const manifest = await f.service.generate({
		topology: "graph", task: "Fallback with replaced reviewer", project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
			{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "Follow up" },
		],
	}, model);
	const [be, re, ae] = manifest.pane_manifest;
	const dir = manifest.session_dir;
	const loop = manifest.review_plan!.loops[0]!;
	const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
	const b = worker(be!.instance_id, "helper");
	const r = worker(re!.instance_id, "cheap");
	const a = worker(ae!.instance_id, "helper");
	for (const w of [b, r, a]) await w.start();

	await b.beforeStart();
	assert.ok(!(await b.complete({ status: "success", summary: "Builder 1", detail: "b1" })).isError);
	await r.beforeStart(wakeFrom(b, r.config.instance_id));
	assert.ok(!(await r.complete({ status: "failure", summary: "Reviewer 1 failed", detail: "fail" })).isError);
	markReadyExited(dir, r.config.instance_id);
	assert.equal((await advanceModelLadders(manifest)).committed, 1);
	const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
	await f.service.statusWithCleanup(manifest.task_id);

	const r2 = worker(rec.successor_instance_id, "strong");
	await r2.start();
	await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
	assert.ok(!(await r2.complete({ status: "success", summary: "Reject 1", detail: "r1", outputs: reviewRejectOutputs("changes_requested", true) })).isError);
	// Finding 4: no worker_errors right after replacement reviewer rejects.
	const stAfterReject1 = f.service.status(manifest.task_id);
	assert.deepEqual(stAfterReject1.worker_errors, []);
	assert.ok(stAfterReject1.pending.includes("review"));

	await b.beforeStart(wakeFrom(r2, b.config.instance_id));
	assert.ok(!(await b.complete({ status: "success", summary: "Builder 2", detail: "b2" })).isError);
	await r2.beforeStart(wakeFrom(b, r2.config.instance_id));
	assert.ok(!(await r2.complete({ status: "success", summary: "Reject 2 at limit", detail: "r2", outputs: reviewRejectOutputs("changes_requested", true) })).isError);

	const esc = readEscalation(dir, manifest.task_id, loop);
	assert.ok(esc, "escalation must be committed at max_revisions limit");
	assert.equal(contradictoryAdmissionReason(dir, manifest.review_plan, esc), undefined);

	// Park original builder exit so fencing succeeds and fallback launches.
	markReadyExited(dir, b.config.instance_id);
	const stEscLaunch = await f.service.statusWithCleanup(manifest.task_id);
	assert.deepEqual(stEscLaunch.worker_errors, []);
	assert.notEqual(stEscLaunch.agents.find(n => n.node_id === "build")?.execution, "needs_attention");
	const escAfterLaunch = readEscalation(dir, manifest.task_id, loop)!;
	assert.equal(escAfterLaunch.phase, "launching");

	// Launch and run the real fallback worker, verifying startup release scan, recovery inspection, and admission (both layers of Finding 1).
	const fb = worker(esc.fallback_instance_id, "top");
	await fb.start();
	assert.equal(existsSync(handoffRejectionsPath(dir, `${esc.fallback_instance_id}.3`, loop.reviewer)), false, "startup offer scan must not reject fallback offer");
	const inspected = await f.service.recover(manifest.task_id, { action: "inspect", agent: "build" });
	const fbAssess = inspected.assessments.find(item => item.destination.instance_id === esc.fallback_instance_id);
	assert.ok(fbAssess, `expected fallback assessment in ${JSON.stringify(inspected.assessments)}`);
	assert.equal(fbAssess.verdict, "retry_delivery", JSON.stringify(fbAssess));
	assert.deepEqual(fbAssess.problems, []);
	const fbOffer = readJson<{ handoff_id: string; input_digest: string }>(handoffOfferPath(dir, `${esc.fallback_instance_id}.3`, loop.reviewer));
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
	assert.match(fbStart?.message?.content ?? "", /Reject 1/, "fallback sees earlier rejection from replaced reviewer");
	assert.match(fbStart?.message?.content ?? "", /Reject 2 at limit/);
	assert.ok(!(await fb.complete({ status: "success", summary: "Fallback fixed it", detail: "fb3" })).isError);

	// Replaced reviewer judges the fallback pass and approves.
	const r2FbStart = await r2.beforeStart(wakeFrom(fb, r2.config.instance_id));
	assert.match(r2FbStart?.message?.content ?? "", /Fallback fixed it/);
	// While replaced reviewer is working on fallback attempt 3, observation tracks attempt 3 as running.
	const stMidFbReview = f.service.status(manifest.task_id);
	assert.deepEqual(stMidFbReview.worker_errors, []);
	assert.equal(stMidFbReview.agents.find(n => n.node_id === "review")?.attempt_id, `${r2.config.instance_id}.3`);
	assert.equal(stMidFbReview.agents.find(n => n.node_id === "review")?.execution, "running");

	assert.ok(!(await r2.complete({ status: "success", summary: "Approved fallback", detail: "ok", outputs: { verdict: "approve", findings: [] } })).isError);
	const afterStart = await a.beforeStart(wakeFrom(r2, a.config.instance_id));
	assert.match(afterStart?.message?.content ?? "", /Approved fallback/);
	assert.ok(!(await a.complete({ status: "success", summary: "After done", detail: "done" })).isError);

	const final = await f.service.statusWithCleanup(manifest.task_id);
	assert.deepEqual(final.worker_errors, []);
	assert.equal(final.escalation?.started_attempts, 2);
	assert.deepEqual(final.agents.map(n => [n.node_id, n.execution]), [
		["build", "succeeded"],
		["review", "succeeded"],
		["after", "succeeded"],
	]);
});

test("T09 r1 Findings 2 & 7: parked member exiting before revision or fallback pass is replaced on its ladder", async t => {
	// (a) Parked middle node exits before iteration 2.
	await t.test("parked middle node exits before iteration 2", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Parked middle exits", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "middle", persona: "climber", depends_on: ["build"], sub_task: "Check" },
				{ node_id: "review", persona: "builder", depends_on: ["middle"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
			],
		}, model);
		const [be, me, re] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const m = worker(me!.instance_id, "cheap");
		const r = worker(re!.instance_id, "helper");
		for (const w of [b, m, r]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await m.beforeStart(wakeFrom(b, m.config.instance_id));
		await m.complete({ status: "success", summary: "M1", detail: "m1" });
		await r.beforeStart(wakeFrom(m, r.config.instance_id));
		await r.complete({ status: "success", summary: "Reject 1", detail: "rej1", outputs: { verdict: "changes_requested" } });

		// Middle exits while parked before builder delivers iteration 2.
		markReadyExited(dir, m.config.instance_id);
		await b.beforeStart(wakeFrom(r, b.config.instance_id));
		await b.complete({ status: "success", summary: "B2", detail: "b2" });
		assert.ok(existsSync(handoffOfferPath(dir, `${m.config.instance_id}.2`, b.config.instance_id)));

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, m.config.instance_id)[0]!;
		assert.equal(rec.successor_attempt_id, `${rec.successor_instance_id}.2`);
		assert.equal(rec.successor_model, "test-provider/strong");
		await f.service.statusWithCleanup(manifest.task_id);

		const m2 = worker(rec.successor_instance_id, "strong");
		await m2.start();
		const m2Start = await m2.beforeStart(successionWake(dir, manifest.token, m.config.instance_id, rec.successor_attempt_id, rec));
		assert.match(m2Start?.message?.content ?? "", /B2/);
		await m2.complete({ status: "success", summary: "M2", detail: "m2" });
		await r.beforeStart(wakeFrom(m2, r.config.instance_id));
		await r.complete({ status: "success", summary: "Approve 2", detail: "ok", outputs: { verdict: "approve" } });
		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.deepEqual(final.agents.map(n => [n.node_id, n.execution]), [["build", "succeeded"], ["middle", "succeeded"], ["review", "succeeded"]]);
	});

	// (b) Parked reviewer exits before iteration 2.
	await t.test("parked reviewer exits before iteration 2", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Parked reviewer exits", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
			],
		}, model);
		const [be, re] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const r = worker(re!.instance_id, "cheap");
		for (const w of [b, r]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await r.beforeStart(wakeFrom(b, r.config.instance_id));
		await r.complete({ status: "success", summary: "Reject 1", detail: "rej1", outputs: { verdict: "changes_requested" } });

		// Reviewer exits while parked.
		markReadyExited(dir, r.config.instance_id);
		await b.beforeStart(wakeFrom(r, b.config.instance_id));
		await b.complete({ status: "success", summary: "B2", detail: "b2" });
		assert.ok(existsSync(handoffOfferPath(dir, `${r.config.instance_id}.2`, b.config.instance_id)));

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
		assert.equal(rec.successor_attempt_id, `${rec.successor_instance_id}.2`);
		assert.equal(rec.successor_model, "test-provider/strong");
		await f.service.statusWithCleanup(manifest.task_id);

		const r2 = worker(rec.successor_instance_id, "strong");
		await r2.start();
		const r2Start = await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
		assert.match(r2Start?.message?.content ?? "", /B2/);
		await r2.complete({ status: "success", summary: "Approve 2", detail: "ok", outputs: { verdict: "approve" } });
		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.deepEqual(final.agents.map(n => [n.node_id, n.execution]), [["build", "succeeded"], ["review", "succeeded"]]);
	});

	// (c) Finding 2: Parked reviewer exits before the fallback iteration 3.
	await t.test("Finding 2: parked reviewer exits before fallback pass is replaced for fallback iteration", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "stronger", ["model: test-provider/top"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong, test-provider/top"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Parked reviewer exits before fallback", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{
					node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review",
					decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
				},
				{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "Follow up" },
			],
		}, model);
		const [be, re, ae] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const loop = manifest.review_plan!.loops[0]!;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const r = worker(re!.instance_id, "cheap");
		const a = worker(ae!.instance_id, "helper");
		for (const w of [b, r, a]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await r.beforeStart(wakeFrom(b, r.config.instance_id));
		await r.complete({ status: "success", summary: "Reject 1", detail: "r1", outputs: reviewRejectOutputs("changes_requested", true) });
		await b.beforeStart(wakeFrom(r, b.config.instance_id));
		await b.complete({ status: "success", summary: "B2", detail: "b2" });
		await r.beforeStart(wakeFrom(b, r.config.instance_id));
		await r.complete({ status: "success", summary: "Reject 2 at limit", detail: "r2", outputs: reviewRejectOutputs("changes_requested", true) });

		// Reviewer parks, then its process exits BEFORE fallback finishes.
		markReadyExited(dir, r.config.instance_id);
		markReadyExited(dir, b.config.instance_id);
		await f.service.statusWithCleanup(manifest.task_id);
		const esc = readEscalation(dir, manifest.task_id, loop)!;
		assert.equal(esc.phase, "launching");

		const fb = worker(esc.fallback_instance_id, "top");
		await fb.start();
		const fbOffer = readJson<{ handoff_id: string; input_digest: string }>(handoffOfferPath(dir, `${esc.fallback_instance_id}.3`, loop.reviewer));
		await fb.beforeStart({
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
		await fb.complete({ status: "success", summary: "Fallback fixed it", detail: "fb3" });
		assert.ok(existsSync(handoffOfferPath(dir, `${r.config.instance_id}.3`, esc.fallback_instance_id)));

		const collected = collectLadderAttempts({
			sessionDir: dir, runId: manifest.task_id, nodeId: re!.node_id, personaName: re!.persona_name,
			rootInstanceId: re!.instance_id, ladder: re!.model_ladder!, hasReviewPlan: true,
			reviewPlan: manifest.review_plan, version: manifest.version,
		});
		assert.equal(collected.attempts.length, 3);
		assert.equal(collected.attempts[2]!.attempt, 3);
		assert.equal(collected.attempts[2]!.outcome, "unsuccessful");

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
		assert.equal(rec.successor_attempt_id, `${rec.successor_instance_id}.3`);
		assert.equal(rec.successor_model, "test-provider/strong");
		await f.service.statusWithCleanup(manifest.task_id);

		const r2 = worker(rec.successor_instance_id, "strong");
		await r2.start();
		const r2Start = await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
		assert.match(r2Start?.message?.content ?? "", /Fallback fixed it/);
		await r2.complete({ status: "success", summary: "Approved fallback", detail: "ok", outputs: { verdict: "approve", findings: [] } });
		await a.beforeStart(wakeFrom(r2, a.config.instance_id));
		await a.complete({ status: "success", summary: "After done", detail: "done" });

		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.deepEqual(final.agents.map(n => [n.node_id, n.execution]), [
			["build", "succeeded"],
			["review", "succeeded"],
			["after", "succeeded"],
		]);
	});
});

test("T09 r1 Finding 3: cancelling an unrelated peer never blocks dependents of non-final ladder predecessors", async t => {
	// (a) middle (ladder) fails try 1 -> cancel peer -> middle climbs and loop succeeds.
	await t.test("middle ladder awaiting retry is unaffected by cancelling unrelated peer", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong, test-provider/top"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Cancel peer during middle climb", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "middle", persona: "climber", depends_on: ["build"], sub_task: "Check" },
				{ node_id: "review", persona: "climber", depends_on: ["middle"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
				{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "After" },
				{ node_id: "peer", persona: "builder", sub_task: "Peer" },
			],
		}, model);
		const [be, me, re, ae, pe] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const loop = manifest.review_plan!.loops[0]!;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const m = worker(me!.instance_id, "cheap");
		const r = worker(re!.instance_id, "cheap");
		const a = worker(ae!.instance_id, "helper");
		const p = worker(pe!.instance_id, "helper");
		for (const w of [b, m, r, a, p]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await m.beforeStart(wakeFrom(b, m.config.instance_id));
		await m.complete({ status: "failure", summary: "Middle failed try 1", detail: "err" });
		markReadyExited(dir, m.config.instance_id);

		// Cancel ONLY peer BEFORE dispatcher commits middle's replacement!
		await f.service.cancel(manifest.task_id, { agents: ["peer"], reason: "stop peer" });
		assert.equal(readFinalization(dir, manifest.task_id, loop, loop.reviewer), undefined, "loop must stay open");
		assert.equal(existsSync(dispositionPath(dir, `${re!.instance_id}.1`)), false, "review must not be blocked");
		assert.equal(existsSync(dispositionPath(dir, `${ae!.instance_id}.1`)), false, "after must not be blocked");

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, m.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const recAfter = readNodeSuccessions(dir, manifest.task_id, m.config.instance_id)[0]!;
		assert.equal(existsSync(join(dir, `${rec.successor_instance_id}.config.json`)), true, `succession=${JSON.stringify(recAfter)} final=${JSON.stringify(readFinalization(dir, manifest.task_id, loop, loop.reviewer))}`);
		const m2 = worker(rec.successor_instance_id, "strong");
		await m2.start();
		await m2.beforeStart(successionWake(dir, manifest.token, m.config.instance_id, rec.successor_attempt_id, rec));
		await m2.complete({ status: "success", summary: "M1 ok", detail: "ok" });
		await r.beforeStart(wakeFrom(m2, r.config.instance_id));
		await r.complete({ status: "success", summary: "Approve", detail: "ok", outputs: { verdict: "approve" } });
		await a.beforeStart(wakeFrom(r, a.config.instance_id));
		await a.complete({ status: "success", summary: "After done", detail: "done" });

		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.equal(final.agents.find(n => n.node_id === "middle")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "review")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "after")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "peer")?.execution, "cancelled");
	});

	// (b) reviewer (ladder) fails try 1 -> cancel peer -> after is NOT blocked, reviewer climbs and approves, after succeeds.
	await t.test("reviewer ladder awaiting retry does not block after when unrelated peer is cancelled", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong, test-provider/top"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Cancel peer during review climb", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
				{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "After" },
				{ node_id: "peer", persona: "builder", sub_task: "Peer" },
			],
		}, model);
		const [be, re, ae, pe] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const r = worker(re!.instance_id, "cheap");
		const a = worker(ae!.instance_id, "helper");
		const p = worker(pe!.instance_id, "helper");
		for (const w of [b, r, a, p]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await r.beforeStart(wakeFrom(b, r.config.instance_id));
		await r.complete({ status: "failure", summary: "Review failed try 1", detail: "err" });
		markReadyExited(dir, r.config.instance_id);

		await f.service.cancel(manifest.task_id, { agents: ["peer"], reason: "stop peer" });
		assert.equal(existsSync(dispositionPath(dir, `${ae!.instance_id}.1`)), false, "after must not be blocked");

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const r2 = worker(rec.successor_instance_id, "strong");
		await r2.start();
		await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
		await r2.complete({ status: "success", summary: "Approve", detail: "ok", outputs: { verdict: "approve" } });
		await a.beforeStart(wakeFrom(r2, a.config.instance_id));
		await a.complete({ status: "success", summary: "After done", detail: "done" });

		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.equal(final.agents.find(n => n.node_id === "review")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "after")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "peer")?.execution, "cancelled");
	});

	// (c) ladder builder fails try 1 -> cancel peer -> review and after are NOT blocked, builder climbs and succeeds.
	await t.test("ladder builder awaiting retry does not block loop when unrelated peer is cancelled", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Cancel peer during builder climb", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "climber", sub_task: "Build" },
				{ node_id: "review", persona: "builder", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build" } },
				{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "After" },
				{ node_id: "peer", persona: "builder", sub_task: "Peer" },
			],
		}, model);
		const [be, re, ae, pe] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const loop = manifest.review_plan!.loops[0]!;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "cheap");
		const r = worker(re!.instance_id, "helper");
		const a = worker(ae!.instance_id, "helper");
		const p = worker(pe!.instance_id, "helper");
		for (const w of [b, r, a, p]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "failure", summary: "Build failed try 1", detail: "err" });
		markReadyExited(dir, b.config.instance_id);

		await f.service.cancel(manifest.task_id, { agents: ["peer"], reason: "stop peer" });
		assert.equal(readFinalization(dir, manifest.task_id, loop, loop.reviewer), undefined);
		assert.equal(existsSync(dispositionPath(dir, `${re!.instance_id}.1`)), false);
		assert.equal(existsSync(dispositionPath(dir, `${ae!.instance_id}.1`)), false);

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, b.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const b2 = worker(rec.successor_instance_id, "strong");
		await b2.start();
		await b2.beforeStart(successionWake(dir, manifest.token, b.config.instance_id, rec.successor_attempt_id, rec));
		await b2.complete({ status: "success", summary: "Build 2 ok", detail: "ok" });
		await r.beforeStart(wakeFrom(b2, r.config.instance_id));
		await r.complete({ status: "success", summary: "Approve", detail: "ok", outputs: { verdict: "approve" } });
		await a.beforeStart(wakeFrom(r, a.config.instance_id));
		await a.complete({ status: "success", summary: "After done", detail: "done" });

		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.equal(final.agents.find(n => n.node_id === "build")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "review")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "after")?.execution, "succeeded");
	});

	// (d) ladder node outside a loop: both while awaiting retry AND after rung-2 succeeded before dependent claims.
	await t.test("ladder node outside loop does not block dependent on unrelated peer cancel", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Cancel peer with non-loop ladder", project_cwd: f.cwd,
			agents: [
				{ node_id: "first", persona: "climber", sub_task: "First" },
				{ node_id: "second", persona: "plain", depends_on: ["first"], sub_task: "Second" },
				{ node_id: "peer1", persona: "plain", sub_task: "Peer 1" },
				{ node_id: "peer2", persona: "plain", sub_task: "Peer 2" },
			],
		}, model);
		const [fe, se, p1e, p2e] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const w1 = worker(fe!.instance_id, "cheap");
		const w2 = worker(se!.instance_id, "helper");
		const p1 = worker(p1e!.instance_id, "helper");
		const p2 = worker(p2e!.instance_id, "helper");
		for (const w of [w1, w2, p1, p2]) await w.start();

		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "First failed try 1", detail: "err" });
		markReadyExited(dir, w1.config.instance_id);

		// Cancel peer1 while first is awaiting climb.
		await f.service.cancel(manifest.task_id, { agents: ["peer1"], reason: "stop peer1" });
		assert.equal(existsSync(dispositionPath(dir, se!.instance_id)), false, "second must not be blocked while first climbs");

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, w1.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const w1s2 = worker(rec.successor_instance_id, "strong");
		await w1s2.start();
		await w1s2.beforeStart(successionWake(dir, manifest.token, w1.config.instance_id, rec.successor_attempt_id, rec, false));
		await w1s2.complete({ status: "success", summary: "First rung 2 ok", detail: "ok" });

		// Cancel peer2 AFTER rung 2 succeeded (ladder-final exists) but BEFORE second claims — must read speaking s2, not root failure!
		await f.service.cancel(manifest.task_id, { agents: ["peer2"], reason: "stop peer2" });
		assert.equal(existsSync(dispositionPath(dir, se!.instance_id)), false, "second must not be blocked from root failure after rung 2 succeeded");

		await w2.beforeStart(wakeFrom(w1s2, w2.config.instance_id));
		await w2.complete({ status: "success", summary: "Second ok", detail: "ok" });
		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.equal(final.agents.find(n => n.node_id === "first")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "second")?.execution, "succeeded");
	});
});

test("T09 r1 Finding 5: cancelling reviewer or run after replaced reviewer rejects reports cancelled, not failed", async t => {
	for (const scope of ["node", "run"] as const) {
		await t.test(`cancel ${scope} after replacement reviewer rejects`, async t => {
			const f = serviceFixture(t, ["helper"]);
			writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
			writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
			const manifest = await f.service.generate({
				topology: "graph", task: `Cancel ${scope} after replaced reject`, project_cwd: f.cwd,
				agents: [
					{ node_id: "build", persona: "builder", sub_task: "Build" },
					{ node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 2 } },
					{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "After" },
				],
			}, model);
			const [be, re, ae] = manifest.pane_manifest;
			const dir = manifest.session_dir;
			const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
			const b = worker(be!.instance_id, "helper");
			const r = worker(re!.instance_id, "cheap");
			const a = worker(ae!.instance_id, "helper");
			for (const w of [b, r, a]) await w.start();

			await b.beforeStart();
			await b.complete({ status: "success", summary: "B1", detail: "b1" });
			await r.beforeStart(wakeFrom(b, r.config.instance_id));
			await r.complete({ status: "failure", summary: "R1 fail", detail: "err" });
			markReadyExited(dir, r.config.instance_id);
			assert.equal((await advanceModelLadders(manifest)).committed, 1);
			const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
			await f.service.statusWithCleanup(manifest.task_id);

			const r2 = worker(rec.successor_instance_id, "strong");
			await r2.start();
			await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
			await r2.complete({ status: "success", summary: "Reject 1", detail: "rej1", outputs: { verdict: "changes_requested" } });

			// Cancel before builder claims iteration 2.
			const cancelRes = await f.service.cancel(
				manifest.task_id,
				scope === "node" ? { agents: ["review"], reason: "op" } : { reason: "op" },
			);
			assert.ok(cancelRes.cancelled.includes("review"), `expected review in cancelled: ${JSON.stringify(cancelRes)}`);
			assert.ok(!cancelRes.already_completed.includes("review"), `review must not be already_completed: ${JSON.stringify(cancelRes)}`);

			const st = await f.service.statusWithCleanup(manifest.task_id);
			assert.deepEqual(st.worker_errors, []);
			const revAgent = st.agents.find(n => n.node_id === "review");
			assert.equal(revAgent?.execution, "cancelled");
			assert.equal(revAgent?.execution_reason, "op");
		});
	}
});

test("T09 r1 Finding 6: guards prevent member replacement from launching or claiming after loop finalization", async t => {
	// (a) Loop finalized after succession is committed but BEFORE launch (memberLoopClosed in succession.ts).
	await t.test("loop finalized before replacement launch aborts succession without launching", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Guard before launch", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
			],
		}, model);
		const [be, re] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const loop = manifest.review_plan!.loops[0]!;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const r = worker(re!.instance_id, "cheap");
		for (const w of [b, r]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await r.beforeStart(wakeFrom(b, r.config.instance_id));
		await r.complete({ status: "failure", summary: "R1 fail", detail: "err" });
		markReadyExited(dir, r.config.instance_id);

		// Commit succession, then close the loop BEFORE driveSuccession launches the replacement.
		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const committedRec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
		assert.equal(committedRec.phase, "committed");
		settleReviewFailure(
			{
				session_dir: dir, task_id: manifest.task_id, review_plan: manifest.review_plan,
				instance_id: r.config.instance_id, node_id: r.config.node_id, attempt_id: `${r.config.instance_id}.1`,
				roster: manifest.pane_manifest,
			},
			{ state: "failed", reason: "Loop closed before replacement launch", causes: [] },
			undefined,
			{ terminalReviewerLadder: true },
		);
		assert.ok(readFinalization(dir, manifest.task_id, loop, loop.reviewer), "loop must be finalized before launch");

		await f.service.statusWithCleanup(manifest.task_id);
		const afterRec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
		assert.equal(afterRec.phase, "failed");
		assert.match(afterRec.error ?? "", /finalized before replacement launch/i);
		assert.equal(existsSync(join(dir, `${committedRec.successor_instance_id}.config.json`)), false, "must not launch replacement once loop is finalized");
	});

	// (b) Loop finalized after launch but BEFORE replacement claims succession offer (claimLoopMemberSuccession in review-loop.ts).
	await t.test("loop finalized before replacement claim refuses admission without claiming", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Guard before claim", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
			],
		}, model);
		const [be, re] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const loop = manifest.review_plan!.loops[0]!;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const r = worker(re!.instance_id, "cheap");
		for (const w of [b, r]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await r.beforeStart(wakeFrom(b, r.config.instance_id));
		await r.complete({ status: "failure", summary: "R1 fail", detail: "err" });
		markReadyExited(dir, r.config.instance_id);

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);

		const r2 = worker(rec.successor_instance_id, "strong");
		await r2.start();
		// Finalize loop AFTER launch/start, BEFORE replacement claims succession offer.
		settleReviewFailure(
			{
				session_dir: dir, task_id: manifest.task_id, review_plan: manifest.review_plan,
				instance_id: r.config.instance_id, node_id: r.config.node_id, attempt_id: `${r.config.instance_id}.1`,
				roster: manifest.pane_manifest,
			},
			{ state: "failed", reason: "Loop closed before replacement claim", causes: [] },
			undefined,
			{ terminalReviewerLadder: true },
		);
		assert.ok(readFinalization(dir, manifest.task_id, loop, loop.reviewer), "loop must be finalized before claim");

		const wakeRes = await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
		assert.equal(wakeRes, undefined, "replacement must abort and not start work");
		assert.equal(existsSync(handoffClaimPath(dir, rec.successor_attempt_id, r.config.instance_id)), false, "must not claim succession offer on finalized loop");
		const errFile = join(dir, `${rec.successor_attempt_id}.error.json`);
		assert.ok(existsSync(errFile), "failed admission must be recorded");
		assert.match(String(readJson<{ error?: unknown }>(errFile).error ?? ""), /finalized/i);
	});
});

test("T09 r1 Finding 8: dead-member check reads memberId ladder-final record, not loop.target", async t => {
	const f = serviceFixture(t, ["helper"]);
	writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
	writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
	const manifest = await f.service.generate({
		topology: "graph", task: "Dead member ladder-final lookup", project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{ node_id: "middle", persona: "climber", depends_on: ["build"], sub_task: "Check" },
			{ node_id: "review", persona: "builder", depends_on: ["middle"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
		],
	}, model);
	const [be, me, re] = manifest.pane_manifest;
	const dir = manifest.session_dir;
	const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
	const b = worker(be!.instance_id, "helper");
	const m = worker(me!.instance_id, "cheap");
	const r = worker(re!.instance_id, "helper");
	for (const w of [b, m, r]) await w.start();

	await b.beforeStart();
	await b.complete({ status: "success", summary: "B1", detail: "b1" });
	await m.beforeStart(wakeFrom(b, m.config.instance_id));
	await m.complete({ status: "success", summary: "M1", detail: "m1" });
	await r.beforeStart(wakeFrom(m, r.config.instance_id));
	await r.complete({ status: "success", summary: "Reject 1", detail: "rej1", outputs: { verdict: "changes_requested" } });

	// Write middle's own non-cancelled ladder-final record (plain builder has none) and mark middle exited while parked.
	atomicJson(join(dir, `${me!.instance_id}.ladder-final.json`), {
		version: 1, run_id: manifest.task_id, node_id: me!.node_id, root_instance_id: me!.instance_id,
		final_outcome: "success", last_attempt: 1, last_instance_id: me!.instance_id, last_attempt_id: `${me!.instance_id}.1`,
		last_key: `${me!.instance_id}.1`, last_model: "test-provider/cheap", last_rung_index: 0, last_try_in_rung: 1,
		reason: "M1", finalized_at: new Date().toISOString(),
	});
	markReadyExited(dir, m.config.instance_id);

	const st = f.service.status(manifest.task_id);
	const revState = st.agents.find(n => n.node_id === "review");
	assert.equal(revState?.execution, "needs_attention");
	assert.match(revState?.execution_reason ?? "", /Feedback edge to build is dead: parked agent middle exited/);
});

test("T09 r2 Finding 1: cancelling an unrelated peer after a ladder timeout never blocks dependents or settles the loop", async t => {
	const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
	const triggerTimeout = async (dir: string, w: ReturnType<typeof workerFromConfig>, key: string) => {
		const cancelFile = join(dir, `${w.config.instance_id}.cancel.json`);
		const dispFile = dispositionPath(dir, key);
		const deadline = Date.now() + 5000;
		while (!existsSync(cancelFile) && !existsSync(dispFile) && Date.now() < deadline) {
			await sleep(50);
		}
		await w.hooks.get("agent_settled")!({ aborted: true }, w.context);
		assert.ok(existsSync(dispFile), `expected timeout disposition at ${dispFile}`);
		const disp = readJson<{ state?: unknown; reason?: unknown }>(dispFile);
		assert.equal(disp.state, "cancelled", JSON.stringify(disp));
		assert.match(String(disp.reason ?? ""), /Task duration deadline exceeded/i);
		await w.shutdown("quit");
		markReadyExited(dir, w.config.instance_id);
	};

	// (a) middle node (ladder, 3 rungs) times out on try 1 -> cancel peer -> middle climbs and succeeds.
	await t.test("middle ladder timeout is unaffected by cancelling unrelated peer", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong, test-provider/top"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Cancel peer during middle timeout climb", project_cwd: f.cwd,
			task_timeout_ms: 250,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "middle", persona: "climber", depends_on: ["build"], sub_task: "Check" },
				{ node_id: "review", persona: "climber", depends_on: ["middle"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
				{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "After" },
				{ node_id: "peer", persona: "builder", sub_task: "Peer" },
			],
		}, model);
		const [be, me, re, ae, pe] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const loop = manifest.review_plan!.loops[0]!;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const m = worker(me!.instance_id, "cheap");
		const r = worker(re!.instance_id, "cheap");
		const a = worker(ae!.instance_id, "helper");
		const p = worker(pe!.instance_id, "helper");
		for (const w of [b, m, r, a, p]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await m.beforeStart(wakeFrom(b, m.config.instance_id));
		await triggerTimeout(dir, m, `${me!.instance_id}.1`);

		await f.service.cancel(manifest.task_id, { agents: ["peer"], reason: "stop peer" });
		assert.equal(readFinalization(dir, manifest.task_id, loop, loop.reviewer), undefined, "loop must stay open after timeout");
		assert.equal(existsSync(dispositionPath(dir, `${re!.instance_id}.1`)), false, "review must not be blocked after middle timeout");
		assert.equal(existsSync(dispositionPath(dir, `${ae!.instance_id}.1`)), false, "after must not be blocked after middle timeout");

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, m.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const recAfter = readNodeSuccessions(dir, manifest.task_id, m.config.instance_id)[0]!;
		assert.equal(existsSync(join(dir, `${rec.successor_instance_id}.config.json`)), true, `succession=${JSON.stringify(recAfter)} final=${JSON.stringify(readFinalization(dir, manifest.task_id, loop, loop.reviewer))}`);
		const m2 = worker(rec.successor_instance_id, "strong");
		await m2.start();
		await m2.beforeStart(successionWake(dir, manifest.token, m.config.instance_id, rec.successor_attempt_id, rec));
		await m2.complete({ status: "success", summary: "M1 ok", detail: "ok" });
		await r.beforeStart(wakeFrom(m2, r.config.instance_id));
		await r.complete({ status: "success", summary: "Approve", detail: "ok", outputs: { verdict: "approve" } });
		await a.beforeStart(wakeFrom(r, a.config.instance_id));
		await a.complete({ status: "success", summary: "After done", detail: "done" });

		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.equal(final.agents.find(n => n.node_id === "middle")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "review")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "after")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "peer")?.execution, "cancelled");
	});

	// (b) reviewer (ladder, 3 rungs) times out on try 1 -> cancel peer -> after is not blocked, reviewer climbs and approves.
	await t.test("reviewer ladder timeout does not block after when unrelated peer is cancelled", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong, test-provider/top"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Cancel peer during review timeout climb", project_cwd: f.cwd,
			task_timeout_ms: 250,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 1 } },
				{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "After" },
				{ node_id: "peer", persona: "builder", sub_task: "Peer" },
			],
		}, model);
		const [be, re, ae, pe] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const b = worker(be!.instance_id, "helper");
		const r = worker(re!.instance_id, "cheap");
		const a = worker(ae!.instance_id, "helper");
		const p = worker(pe!.instance_id, "helper");
		for (const w of [b, r, a, p]) await w.start();

		await b.beforeStart();
		await b.complete({ status: "success", summary: "B1", detail: "b1" });
		await r.beforeStart(wakeFrom(b, r.config.instance_id));
		await triggerTimeout(dir, r, `${re!.instance_id}.1`);

		await f.service.cancel(manifest.task_id, { agents: ["peer"], reason: "stop peer" });
		assert.equal(existsSync(dispositionPath(dir, `${ae!.instance_id}.1`)), false, "after must not be blocked after reviewer timeout");

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const r2 = worker(rec.successor_instance_id, "strong");
		await r2.start();
		await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
		await r2.complete({ status: "success", summary: "Approve", detail: "ok", outputs: { verdict: "approve" } });
		await a.beforeStart(wakeFrom(r2, a.config.instance_id));
		await a.complete({ status: "success", summary: "After done", detail: "done" });

		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.equal(final.agents.find(n => n.node_id === "review")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "after")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "peer")?.execution, "cancelled");
	});

	// (c) ladder node outside loops times out on try 1 -> cancel peer -> dependent is not blocked, ladder climbs and succeeds.
	await t.test("ladder node outside loop timeout does not block dependent on unrelated peer cancel", async t => {
		const f = serviceFixture(t, ["helper"]);
		writePersona(f.cwd, "plain", ["model: test-provider/helper"]);
		writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
		const manifest = await f.service.generate({
			topology: "graph", task: "Cancel peer during non-loop timeout climb", project_cwd: f.cwd,
			task_timeout_ms: 250,
			agents: [
				{ node_id: "first", persona: "climber", sub_task: "First" },
				{ node_id: "second", persona: "plain", depends_on: ["first"], sub_task: "Second" },
				{ node_id: "peer", persona: "plain", sub_task: "Peer" },
			],
		}, model);
		const [fe, se, pe] = manifest.pane_manifest;
		const dir = manifest.session_dir;
		const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
		const w1 = worker(fe!.instance_id, "cheap");
		const w2 = worker(se!.instance_id, "helper");
		const p = worker(pe!.instance_id, "helper");
		for (const w of [w1, w2, p]) await w.start();

		await w1.beforeStart();
		await triggerTimeout(dir, w1, fe!.instance_id);

		await f.service.cancel(manifest.task_id, { agents: ["peer"], reason: "stop peer" });
		assert.equal(existsSync(dispositionPath(dir, se!.instance_id)), false, "second must not be blocked after first timeout");

		assert.equal((await advanceModelLadders(manifest)).committed, 1);
		const rec = readNodeSuccessions(dir, manifest.task_id, w1.config.instance_id)[0]!;
		await f.service.statusWithCleanup(manifest.task_id);
		const w1s2 = worker(rec.successor_instance_id, "strong");
		await w1s2.start();
		await w1s2.beforeStart(successionWake(dir, manifest.token, w1.config.instance_id, rec.successor_attempt_id, rec, false));
		await w1s2.complete({ status: "success", summary: "First rung 2 ok", detail: "ok" });
		await w2.beforeStart(wakeFrom(w1s2, w2.config.instance_id));
		await w2.complete({ status: "success", summary: "Second ok", detail: "ok" });

		const final = await f.service.statusWithCleanup(manifest.task_id);
		assert.deepEqual(final.worker_errors, []);
		assert.equal(final.agents.find(n => n.node_id === "first")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "second")?.execution, "succeeded");
		assert.equal(final.agents.find(n => n.node_id === "peer")?.execution, "cancelled");
	});
});

test("T09 r2 Finding 2: force-close after a replaced reviewer rejects closes the replacement tab", async t => {
	for (const scope of ["run", "node"] as const) {
		await t.test(`force-close ${scope} cancel after replacement reviewer rejects`, async t => {
			const f = serviceFixture(t, ["helper"]);
			writePersona(f.cwd, "builder", ["model: test-provider/helper"]);
			writePersona(f.cwd, "climber", ["models: test-provider/cheap, test-provider/strong"]);
			const manifest = await f.service.generate({
				topology: "graph", task: `Force-close ${scope} after replaced reject`, project_cwd: f.cwd,
				agents: [
					{ node_id: "build", persona: "builder", sub_task: "Build" },
					{ node_id: "review", persona: "climber", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", max_revisions: 2 } },
					{ node_id: "after", persona: "builder", depends_on: ["review"], sub_task: "After" },
					{ node_id: "peer", persona: "builder", sub_task: "Peer" },
				],
			}, model);
			const [be, re, ae, pe] = manifest.pane_manifest;
			const dir = manifest.session_dir;
			const worker = (id: string, modelId: string) => workerFromConfig(t, join(dir, `${id}.config.json`), makeModelOverrides(`test-provider/${modelId}`));
			const b = worker(be!.instance_id, "helper");
			const r = worker(re!.instance_id, "cheap");
			const a = worker(ae!.instance_id, "helper");
			const p = worker(pe!.instance_id, "helper");
			for (const w of [b, r, a, p]) await w.start();

			await b.beforeStart();
			await b.complete({ status: "success", summary: "B1", detail: "b1" });
			await r.beforeStart(wakeFrom(b, r.config.instance_id));
			await r.complete({ status: "failure", summary: "R1 fail", detail: "err" });
			markReadyExited(dir, r.config.instance_id);
			assert.equal((await advanceModelLadders(manifest)).committed, 1);
			await f.service.statusWithCleanup(manifest.task_id);
			const rec = readNodeSuccessions(dir, manifest.task_id, r.config.instance_id)[0]!;
			assert.ok(rec.tab_id, "replacement must have a host tab_id");

			const closedTabs: string[] = [];
			f.onTabClose.set(rec.tab_id!, () => {
				closedTabs.push(rec.tab_id!);
				markReadyExited(dir, rec.successor_instance_id);
			});

			const r2 = worker(rec.successor_instance_id, "strong");
			await r2.start();
			await r2.beforeStart(successionWake(dir, manifest.token, r.config.instance_id, rec.successor_attempt_id, rec));
			await r2.complete({ status: "success", summary: "Reject 1", detail: "rej1", outputs: { verdict: "changes_requested" } });

			// Early force-close before grace period must be refused.
			const cancelOpts = scope === "run" ? { reason: "op", grace_ms: 5000 } : { agents: ["review"], reason: "op", grace_ms: 5000 };
			const soft = await f.service.cancel(manifest.task_id, cancelOpts);
			assert.ok(soft.cancelled.includes("review"), JSON.stringify(soft));
			await assert.rejects(
				() => f.service.cancel(manifest.task_id, { ...cancelOpts, force_close: true }),
				/grace period/i,
			);

			// Rewind cancel timestamps so grace elapsed.
			const pastIso = new Date(Date.now() - 10_000).toISOString();
			for (const id of [...manifest.pane_manifest.map(e => e.instance_id), rec.successor_instance_id]) {
				const cp = join(dir, `${id}.cancel.json`);
				if (existsSync(cp)) {
					const saved = readJson<Record<string, unknown>>(cp);
					atomicJson(cp, { ...saved, requested_at: pastIso, grace_ms: 0, force_close_after: pastIso });
				}
			}

			const forced = await f.service.cancel(manifest.task_id, { ...cancelOpts, force_close: true, grace_ms: 0 });
			assert.ok(forced.force_closed.includes("review"), `expected review in force_closed: ${JSON.stringify(forced)}`);
			assert.ok(closedTabs.includes(rec.tab_id!), `expected replacement tab ${rec.tab_id} to be closed: ${JSON.stringify(closedTabs)}`);
			if (scope === "run") {
				assert.ok(forced.force_closed.includes("after"), JSON.stringify(forced));
				assert.ok(forced.force_closed.includes("peer"), JSON.stringify(forced));
			}

			const st = await f.service.statusWithCleanup(manifest.task_id);
			assert.deepEqual(st.worker_errors, []);
			const revAgent = st.agents.find(n => n.node_id === "review");
			assert.equal(revAgent?.execution, "cancelled");
			assert.equal(revAgent?.execution_reason, "op");
		});
	}
});

test("r1 Finding 3: middle node and reviewer partial followed by unreachable selects partial attempt, not earlier failed attempt", async t => {
	for (const role of ["middle", "reviewer"] as const) {
		const f = serviceFixture(t, ["builder", "middle", "reviewer"]);
		writePersona(f.cwd, "builder", ["model: test-provider/build"]);
		writePersona(f.cwd, "middle", [role === "middle" ? "models: test-provider/a, test-provider/b, test-provider/c" : "model: test-provider/mid"]);
		writePersona(f.cwd, "reviewer", [role === "reviewer" ? "models: test-provider/a, test-provider/b, test-provider/c" : "model: test-provider/rev"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: `Finding 3 ${role} partial then unreachable`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "build" },
				{ node_id: "middle", persona: "middle", depends_on: ["build"], sub_task: "middle" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["middle"],
					sub_task: "review",
					decision: { on_reject: "build", max_revisions: 2 },
				},
			],
		}, model);
		const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const mEntry = manifest.pane_manifest.find(e => e.node_id === "middle")!;
		const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const targetEntry = role === "middle" ? mEntry : rEntry;

		const b = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/build"));
		await b.start();
		await b.beforeStart();
		await b.complete({ status: "success", summary: "build ok" });

		let m1: Awaited<ReturnType<typeof workerFromConfig>> | undefined;
		const t1 = workerFromConfig(t, join(manifest.session_dir, `${targetEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
		await t1.start();
		if (role === "reviewer") {
			m1 = workerFromConfig(t, join(manifest.session_dir, `${mEntry.instance_id}.config.json`), makeModelOverrides("test-provider/mid"));
			await m1.start();
			await m1.beforeStart(notification(b, m1));
			await m1.complete({ status: "success", summary: "mid ok" });
		}

		// Attempt 1 on model a: failure.
		await t1.beforeStart(notification(role === "middle" ? b : m1!, t1));
		await t1.complete({ status: "failure", summary: `${role} failure on a` });
		await t1.shutdown("quit");
		markReadyExited(manifest.session_dir, targetEntry.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);

		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, targetEntry.instance_id)[0]!;
		assert.equal(s1.successor_model, "test-provider/b");

		// Attempt 2 on model b: partial.
		const t2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/b"));
		await t2.start();
		await t2.beforeStart(successionWake(manifest.session_dir, manifest.token, targetEntry.instance_id, s1.successor_attempt_id, s1));
		const t2Comp = await t2.complete({
			status: "partial",
			summary: `${role} partial on b`,
			...(role === "reviewer" ? { outputs: { verdict: "approve" } } : {}),
		});
		assert.equal(t2Comp.isError, undefined, `${role}: t2 complete should succeed: ${JSON.stringify(t2Comp)}`);
		const t2Prog = join(manifest.session_dir, `${s1.successor_instance_id}.progress.json`);
		if (existsSync(t2Prog)) atomicJson(t2Prog, { ...readJson<Record<string, unknown>>(t2Prog), state: "failed" });
		await t2.shutdown("quit");
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);

		const s2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, targetEntry.instance_id)[1]!;
		assert.equal(s2.successor_model, "test-provider/c");

		// Attempt 3 on model c: unreachable.
		const t3 = workerFromConfig(t, join(manifest.session_dir, `${s2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/c"));
		await t3.start();
		await t3.beforeStart(successionWake(manifest.session_dir, manifest.token, s1.successor_instance_id, s2.successor_attempt_id, s2));
		await t3.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
		await t3.hooks.get("agent_settled")!({ aborted: false });
		await t3.shutdown("quit");
		markReadyExited(manifest.session_dir, s2.successor_instance_id);
		await advanceModelLadders(manifest);

		const st = await f.service.statusWithCleanup(manifest.task_id);
		const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, targetEntry.instance_id)!;
		assert.equal(finalRec.final_outcome, "partial", `${role}: expected partial final outcome`);
		assert.equal(finalRec.last_partial_stands, true, `${role}: expected last_partial_stands`);
		assert.equal(finalRec.ended_unreachable, true, `${role}: expected ended_unreachable`);
		assert.equal(finalRec.last_instance_id, s1.successor_instance_id, `${role}: last_instance_id must be b`);
		assert.equal(finalRec.last_attempt_id, s1.successor_attempt_id, `${role}: last_attempt_id must be b`);
		assert.equal(finalRec.last_key, s1.successor_attempt_id, `${role}: last_key must be b`);
		assert.equal(finalRec.last_model, "test-provider/b", `${role}: last_model must be b`);
		assert.equal(finalRec.last_rung_index, 1, `${role}: last_rung_index must be 1 (rung 2)`);
		assert.equal(finalRec.last_try_in_rung, 1, `${role}: last_try_in_rung must be 1`);

		const targetAgent = st.agents.find(a => a.node_id === targetEntry.node_id)!;
		assert.equal(targetAgent.execution, "partial");
		assert.equal(targetAgent.result_status, "partial");
		assert.equal(targetAgent.summary, `${role} partial on b`);
		assert.equal(targetAgent.current_model, "test-provider/b");
		assert.equal(targetAgent.ladder_rung, 2);
		assert.equal(targetAgent.ladder_total_rungs, 3);
		assert.equal(targetAgent.ladder_try, 1);
		assert.equal(targetAgent.ladder_rung_tries, 1);
		if (m1) await m1.shutdown("quit");
	}
});

test("r1 Finding 4: builder partial followed by unreachable waits for allow_partial reviewer before finalizing (both reject and approve)", async t => {
	for (const verdict of ["changes_requested", "approve"] as const) {
		const f = serviceFixture(t, ["builder", "reviewer"]);
		writePersona(f.cwd, "builder", ["models: test-provider/a, test-provider/b"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: `Finding 4 allow_partial ${verdict}`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "build" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					dependency_policy: "allow_partial",
					sub_task: "review",
					decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", on_exhausted: "needs_attention" },
				},
			],
		}, model);
		const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;

		// Attempt 1 (a): partial.
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
		await b1.start();
		await b1.beforeStart();
		await b1.complete({ status: "partial", summary: "partial build on a" });
		await b1.shutdown("quit");
		markReadyExited(manifest.session_dir, bEntry.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);

		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, bEntry.instance_id)[0]!;
		// Attempt 2 (b): unreachable.
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/b"));
		await b2.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, bEntry.instance_id, s1.successor_attempt_id, s1));
		await b2.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
		await b2.hooks.get("agent_settled")!({ aborted: false });
		await b2.shutdown("quit");
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await advanceModelLadders(manifest);

		// Builder MUST NOT have written ladder-final.json before reviewer judges attempt 1!
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, bEntry.instance_id), undefined,
			`${verdict}: must wait for allow_partial reviewer before finalizing builder`);

		// Review offer for build.1 -> review.1 must exist so reviewer can judge it.
		const reviewOfferPath = handoffOfferPath(manifest.session_dir, `${rEntry.instance_id}.1`, bEntry.instance_id);
		assert.equal(existsSync(reviewOfferPath), true,
			`${verdict}: expected review offer for standing partial`);
		const reviewOffer = readJson<{ handoff_id: string; input_digest: string }>(reviewOfferPath);

		const rev = workerFromConfig(t, join(manifest.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await rev.start();
		await rev.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: {
				customType: "coms-inbound",
				details: { sender_session: `session-${bEntry.instance_id}` },
				content: [
					`bootstrap-handoff:${manifest.token}:${bEntry.instance_id}`,
					`handoff-id: ${reviewOffer.handoff_id}`,
					`input-digest: ${reviewOffer.input_digest}`,
					`destination: ${rEntry.instance_id}.1`,
				].join("\n"),
			},
		});
		await rev.complete({
			status: "success",
			summary: verdict === "approve" ? "looks good" : "missing pieces",
			outputs: { verdict },
		});
		await rev.shutdown("quit");
		markReadyExited(manifest.session_dir, rEntry.instance_id);

		const st = await f.service.statusWithCleanup(manifest.task_id);
		const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, bEntry.instance_id)!;
		assert.ok(finalRec, `${verdict}: expected ladder-final.json after review`);
		assert.equal(finalRec.last_key, `${bEntry.instance_id}.1`);
		const buildAgent = st.agents.find(a => a.node_id === "build")!;
		if (verdict === "changes_requested") {
			assert.equal(finalRec.final_outcome, "exhausted");
			assert.equal(finalRec.ended_unreachable, true, "last remaining rung was unreachable");
			assert.equal(buildAgent.execution, "needs_attention");
			assert.equal(buildAgent.ladder_history?.attempts[0]?.outcome, "rejected");
		} else {
			assert.equal(finalRec.final_outcome, "success");
			assert.equal(finalRec.ended_unreachable, undefined, "approved review must not set ended_unreachable");
			assert.equal(buildAgent.execution, "succeeded");
			assert.equal(buildAgent.ladder_history?.attempts[0]?.outcome, "successful");
		}
	}
});

test("r1 Finding 2: rejected builder attempt prints rejected (not success) in digest and Markdown", async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	writePersona(f.cwd, "builder", ["models: test-provider/a x2"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "Finding 2 rejected label",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "review",
				decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build" },
			},
		],
	}, model);
	const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;

	const b = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const r = workerFromConfig(t, join(manifest.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	await b.start();
	await r.start();
	await b.beforeStart();
	await b.complete({ status: "success", summary: "first try" });
	await r.beforeStart(notification(b, r));
	await r.complete({ status: "success", summary: "it is broken", outputs: { verdict: "changes_requested" } });
	await b.beforeStart(notification(r, b));
	await b.complete({ status: "success", summary: "fixed on try 2" });
	await r.beforeStart(notification(b, r));
	await r.complete({ status: "success", summary: "approved now", outputs: { verdict: "approve" } });
	await b.shutdown("quit");
	await r.shutdown("quit");
	markReadyExited(manifest.session_dir, bEntry.instance_id);
	markReadyExited(manifest.session_dir, rEntry.instance_id);

	await f.service.statusWithCleanup(manifest.task_id);
	const report = await f.service.report(manifest.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const digest = formatReportDigest(report.results);
	const md = readFileSync(report.report_md!, "utf8");
	for (const text of [digest, md]) {
		assert.match(text, /Attempt 1 \(test-provider\/a, .*\): rejected — it is broken/);
		assert.doesNotMatch(text, /Attempt 1 \(test-provider\/a, .*\): success/);
	}
});

test("r2 Finding 1: reviewer and middle node unreachable on pass 2 climb to rung 2 (or fail unreachable with no rung left)", async t => {
	for (const mode of ["reviewer-climbs", "reviewer-no-rung", "middle-climbs"] as const) {
		const f = serviceFixture(t, ["builder", "middle", "reviewer"]);
		writePersona(f.cwd, "builder", ["model: test-provider/build"]);
		writePersona(f.cwd, "middle", [mode === "middle-climbs" ? "models: test-provider/a, test-provider/b" : "model: test-provider/mid"]);
		writePersona(f.cwd, "reviewer", [
			mode === "reviewer-climbs" ? "models: test-provider/a, test-provider/b"
				: mode === "reviewer-no-rung" ? "models: test-provider/a x2"
				: "model: test-provider/rev",
		]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: `r2 Finding 1 ${mode}`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "build" },
				{ node_id: "middle", persona: "middle", depends_on: ["build"], sub_task: "middle" },
				{ node_id: "review", persona: "reviewer", depends_on: ["middle"], sub_task: "review", decision: { on_reject: "build", max_revisions: 2 } },
			],
		}, model);
		const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const mEntry = manifest.pane_manifest.find(e => e.node_id === "middle")!;
		const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const targetEntry = mode === "middle-climbs" ? mEntry : rEntry;

		const b = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/build"));
		const m = workerFromConfig(t, join(manifest.session_dir, `${mEntry.instance_id}.config.json`), makeModelOverrides(mode === "middle-climbs" ? "test-provider/a" : "test-provider/mid"));
		const r = workerFromConfig(t, join(manifest.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides(mode === "middle-climbs" ? "test-provider/rev" : "test-provider/a"));
		await b.start();
		await m.start();
		await r.start();

		// Pass 1: build ok -> middle ok -> review rejects!
		await b.beforeStart();
		await b.complete({ status: "success", summary: "build 1" });
		await m.beforeStart(notification(b, m));
		await m.complete({ status: "success", summary: "mid 1" });
		await r.beforeStart(notification(m, r));
		await r.complete({ status: "success", summary: "no good", outputs: { verdict: "changes_requested" } });

		// Pass 2: build revises -> middle/reviewer becomes unreachable!
		await b.beforeStart(notification(r, b));
		await b.complete({ status: "success", summary: "build 2" });
		if (mode === "middle-climbs") {
			await m.beforeStart(notification(b, m));
			await m.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
			await m.hooks.get("agent_settled")!({ aborted: false });
			const mProg = join(manifest.session_dir, `${mEntry.instance_id}.progress.json`);
			if (existsSync(mProg)) atomicJson(mProg, { ...readJson<Record<string, unknown>>(mProg), state: "failed" });
			await m.shutdown("quit");
			markReadyExited(manifest.session_dir, mEntry.instance_id);
		} else {
			await m.beforeStart(notification(b, m));
			await m.complete({ status: "success", summary: "mid 2" });
			await r.beforeStart(notification(m, r));
			await r.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
			await r.hooks.get("agent_settled")!({ aborted: false });
			const rProg = join(manifest.session_dir, `${rEntry.instance_id}.progress.json`);
			if (existsSync(rProg)) atomicJson(rProg, { ...readJson<Record<string, unknown>>(rProg), state: "failed" });
			await r.shutdown("quit");
			markReadyExited(manifest.session_dir, rEntry.instance_id);
		}

		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);
		if (mode === "reviewer-no-rung") {
			const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, targetEntry.instance_id)!;
			assert.ok(finalRec, "expected final record when no rung remains");
			assert.equal(finalRec.final_outcome, "failure");
			assert.equal(finalRec.ended_unreachable, true);
		} else {
			const succ = readNodeSuccessions(manifest.session_dir, manifest.task_id, targetEntry.instance_id)[0];
			assert.ok(succ, `${mode}: must climb to rung 2 instead of reusing pass 1`);
			assert.equal(succ.successor_model, "test-provider/b");
			assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, targetEntry.instance_id), undefined);
		}
	}
});

test("r2 Finding 2: rejection before climb followed by unreachable last rung ends failure with ended_unreachable and produces report", async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	writePersona(f.cwd, "builder", ["models: test-provider/a, test-provider/b"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "r2 Finding 2 rejection then unreachable",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "build" },
			{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;

	const b1 = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const rev = workerFromConfig(t, join(manifest.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	await b1.start();
	await rev.start();
	await b1.beforeStart();
	await b1.complete({ status: "success", summary: "first try" });
	await rev.beforeStart(notification(b1, rev));
	await rev.complete({ status: "success", summary: "needs fixes", outputs: { verdict: "changes_requested" } });
	await b1.shutdown("quit");
	markReadyExited(manifest.session_dir, bEntry.instance_id);
	await advanceModelLadders(manifest);
	await f.service.statusWithCleanup(manifest.task_id);

	const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, bEntry.instance_id)[0]!;
	const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/b"));
	await b2.start();
	await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, bEntry.instance_id, s1.successor_attempt_id, s1));
	await b2.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
	await b2.hooks.get("agent_settled")!({ aborted: false });
	const b2Prog = join(manifest.session_dir, `${s1.successor_instance_id}.progress.json`);
	if (existsSync(b2Prog)) atomicJson(b2Prog, { ...readJson<Record<string, unknown>>(b2Prog), state: "failed" });
	await b2.shutdown("quit");
	markReadyExited(manifest.session_dir, s1.successor_instance_id);
	await advanceModelLadders(manifest);

	const st = await f.service.statusWithCleanup(manifest.task_id);
	const finalRec = readLadderFinal(manifest.session_dir, manifest.task_id, bEntry.instance_id)!;
	assert.equal(finalRec.final_outcome, "failure");
	assert.equal(finalRec.ended_unreachable, true);
	assert.equal(finalRec.last_key, s1.successor_attempt_id, "last_key must be b's unreachable attempt, not a's rejected attempt");
	assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "failed");

	await rev.shutdown("quit");
	markReadyExited(manifest.session_dir, rEntry.instance_id);
	await f.service.statusWithCleanup(manifest.task_id);
	const report = await f.service.report(manifest.task_id);
	const buildReport = report.results.find(r => r.node_id === "build")!;
	assert.equal(buildReport.status, "failure");
	assert.match(buildReport.summary, /test-provider\/b/);
});

test("r2 Finding 3 & #5: partial after earlier failure or rejection offers the right review iteration and shows waiting on partial rung", async t => {
	for (const scenario of ["after-failure", "after-rejection"] as const) {
		const f = serviceFixture(t, ["builder", "reviewer"]);
		writePersona(f.cwd, "builder", ["models: test-provider/a, test-provider/b, test-provider/c"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);

		const manifest = await f.service.generate({
			topology: "graph",
			task: `r2 Finding 3 ${scenario}`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "build" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					dependency_policy: "allow_partial",
					sub_task: "review",
					decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", on_exhausted: "needs_attention" },
				},
			],
		}, model);
		const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;

		const rev = workerFromConfig(t, join(manifest.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await rev.start();
		const b1 = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
		await b1.start();
		await b1.beforeStart();
		if (scenario === "after-failure") {
			await b1.complete({ status: "failure", summary: "fail on a" });
		} else {
			await b1.complete({ status: "success", summary: "try on a" });
			await rev.beforeStart(notification(b1, rev));
			await rev.complete({ status: "success", summary: "reject try 1", outputs: { verdict: "changes_requested" } });
		}
		await b1.shutdown("quit");
		markReadyExited(manifest.session_dir, bEntry.instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);

		const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, bEntry.instance_id)[0]!;
		const b2 = workerFromConfig(t, join(manifest.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/b"));
		await b2.start();
		await b2.beforeStart(successionWake(manifest.session_dir, manifest.token, bEntry.instance_id, s1.successor_attempt_id, s1));
		await b2.complete({ status: "partial", summary: "partial on b" });
		const b2Prog = join(manifest.session_dir, `${s1.successor_instance_id}.progress.json`);
		if (existsSync(b2Prog)) atomicJson(b2Prog, { ...readJson<Record<string, unknown>>(b2Prog), state: "failed" });
		await b2.shutdown("quit");
		markReadyExited(manifest.session_dir, s1.successor_instance_id);
		await advanceModelLadders(manifest);
		await f.service.statusWithCleanup(manifest.task_id);

		const s2 = readNodeSuccessions(manifest.session_dir, manifest.task_id, bEntry.instance_id)[1]!;
		const b3 = workerFromConfig(t, join(manifest.session_dir, `${s2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/c"));
		await b3.start();
		await b3.beforeStart(successionWake(manifest.session_dir, manifest.token, s1.successor_instance_id, s2.successor_attempt_id, s2));
		await b3.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
		await b3.hooks.get("agent_settled")!({ aborted: false });
		const b3Prog = join(manifest.session_dir, `${s2.successor_instance_id}.progress.json`);
		if (existsSync(b3Prog)) atomicJson(b3Prog, { ...readJson<Record<string, unknown>>(b3Prog), state: "failed" });
		await b3.shutdown("quit");
		markReadyExited(manifest.session_dir, s2.successor_instance_id);
		await advanceModelLadders(manifest);

		const expectedRevAttempt = scenario === "after-failure" ? 1 : 2;
		const offerPath = handoffOfferPath(manifest.session_dir, `${rEntry.instance_id}.${expectedRevAttempt}`, bEntry.instance_id);
		assert.equal(existsSync(offerPath), true, `${scenario}: expected offer for review.${expectedRevAttempt}`);
		const wrongAttempt = expectedRevAttempt === 1 ? 2 : 3;
		assert.equal(existsSync(handoffOfferPath(manifest.session_dir, `${rEntry.instance_id}.${wrongAttempt}`, bEntry.instance_id)), false, `${scenario}: must not offer wrong review attempt`);

		// r2 #5: while waiting for review of partial, status shows waiting on b's rung with no outage error.
		const stWait = await f.service.statusWithCleanup(manifest.task_id);
		const buildWait = stWait.agents.find(a => a.node_id === "build")!;
		assert.equal(buildWait.execution, "waiting", `${scenario}: should show waiting for partial review`);
		assert.equal(buildWait.current_model, "test-provider/b");
		assert.equal(buildWait.ladder_rung, 2);
		assert.equal(buildWait.error, undefined);
		assert.equal(buildWait.model_failure_cause, undefined);

		const offer = readJson<{ handoff_id: string; input_digest: string }>(offerPath);
		await rev.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: {
				customType: "coms-inbound",
				details: { sender_session: `session-${s1.successor_instance_id}` },
				content: [
					`bootstrap-handoff:${manifest.token}:${bEntry.instance_id}`,
					`handoff-id: ${offer.handoff_id}`,
					`input-digest: ${offer.input_digest}`,
					`destination: ${rEntry.instance_id}.${expectedRevAttempt}`,
				].join("\n"),
			},
		});
		await rev.complete({ status: "success", summary: "approved partial on b", outputs: { verdict: "approve" } });
		await rev.shutdown("quit");
		markReadyExited(manifest.session_dir, rEntry.instance_id);

		const stDone = await f.service.statusWithCleanup(manifest.task_id);
		assert.equal(stDone.agents.find(a => a.node_id === "build")?.execution, "succeeded");
		assert.equal(readLadderFinal(manifest.session_dir, manifest.task_id, bEntry.instance_id)?.last_key, s1.successor_attempt_id);
	}
});

test("dead replacement builder with unsettled review preserves needs_attention outcome (BUG-76)", async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	writePersona(f.cwd, "builder", ["models: test-provider/a, test-provider/b"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);

	const manifest = await f.service.generate({
		topology: "graph",
		task: "BUG-76 dead replacement builder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "review",
				decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", on_exhausted: "needs_attention" },
			},
		],
	}, model);
	const bEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const b1 = workerFromConfig(t, join(manifest.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	await b1.start();
	await b1.beforeStart();
	await b1.complete({ status: "success", summary: "initial build" });
	await b1.shutdown("quit");
	markReadyExited(manifest.session_dir, bEntry.instance_id);

	// Reviewer rejects attempt 1 so review is unsettled and builder is waiting for revision.
	const rEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const rev = workerFromConfig(t, join(manifest.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	await rev.start();
	await rev.beforeStart(notification(b1, rev));
	await rev.complete({ status: "success", summary: "needs fix", outputs: { verdict: "changes_requested" } });

	// Replacement builder starts on attempt 2, then stops with an uncertain succession (e.g. dead/unproven stop).
	await advanceModelLadders(manifest);
	const s1 = readNodeSuccessions(manifest.session_dir, manifest.task_id, bEntry.instance_id)[0]!;
	updateNodeSuccession(manifest.session_dir, manifest.task_id, bEntry.instance_id, s1.sequence, () => ({
		phase: "uncertain",
		error: "replacement builder exited unexpectedly",
	}));

	const st = await f.service.statusWithCleanup(manifest.task_id);
	const buildAgent = st.agents.find(a => a.node_id === "build")!;
	assert.equal(buildAgent.execution, "needs_attention");
	assert.equal(st.outcome.state, "needs_attention", "unsettled review must not downgrade needs_attention to waiting/incomplete");
	assert.equal(st.outcome.terminal, false);
});
