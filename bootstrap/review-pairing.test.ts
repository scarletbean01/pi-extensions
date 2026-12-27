import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { delegateRevisionAttempts } from "./delegate-inputs.ts";
import { claimHandoff, handoffClaimPath } from "./handoff.ts";
import { assessRiskLane, captureLaneSnapshot, laneBeforePath, parseLaneConfig, verifyLoopRequiredChecks } from "./lanes.ts";
import { suspicionsForLoop } from "./non-convergence.ts";
import { chainEdges } from "./recovery.ts";
import { recordReviewedBuilderAttempt, reviewedBuilderAttempt, reviewAttemptForBuilder } from "./review-pairing.ts";
import { readLoopTransition, reserveRevision, revisionCapacity, revisionSourceForAttempt } from "./review-loop.ts";
import type { ReviewLoop, ReviewPlan } from "./review-plan.ts";
import { atomicJson, completionRecord, dispositionPath, readJson, resultPath, type WorkerConfig } from "./session-store.ts";
import { runFixture } from "./test-support/chain-fixture.ts";
import { beginVerificationCheck, finishVerificationCheck } from "./verification.ts";

const loop: ReviewLoop = {
	reviewer: "reviewer", target: "builder", members: ["builder", "reviewer"], loop_body: ["builder", "reviewer"],
	field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "builder",
	max_revisions: 3, max_revisions_source: "request", on_exhausted: "needs_attention",
};

const planFor = (reviewLoop = loop): ReviewPlan => ({ loops: [reviewLoop], node_count: 2, max_total_attempts: 8, max_total_attempts_source: "request" });
const runId = "run";

function pairingFixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "review-pairing-fixture-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const dir = join(root, "session");
	const cwd = join(root, "project");
	mkdirSync(dir);
	mkdirSync(cwd);
	return { dir, cwd };
}

function verifyBuilder(dir: string, cwd: string, attempt: number, result: "pass" | "fail") {
	const attemptId = `builder.${attempt}`;
	finishVerificationCheck(dir, {
		run_id: runId, instance_id: "builder", node_id: "builder", persona_name: "builder", attempt_id: attemptId,
	}, beginVerificationCheck(cwd, "unit", ["main.ts"]), { result }, attemptId);
}

const twoNodeReview = (t: TestContext) => runFixture(t, {
	topology: "chain", task: "Review a builder",
	agents: [
		{ node_id: "build", persona: "builder", sub_task: "Build" },
		{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build" } },
	],
});

test("a saved review judges the recorded builder attempt, not the attempt with its own number", t => {
	const dir = mkdtempSync(join(tmpdir(), "review-pairing-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const builder = { instance: "builder", attempt: 3 };
	recordReviewedBuilderAttempt(dir, "run", loop, 2, builder);
	assert.deepEqual(reviewedBuilderAttempt(dir, "run", loop, 2), builder);
	assert.throws(() => recordReviewedBuilderAttempt(dir, "run", loop, 2, { ...builder, attempt: 2 }), /Conflicting review pairing/);
	assert.throws(() => reviewedBuilderAttempt(dir, "another-run", loop, 2), /Invalid review pairing/);
	assert.deepEqual(revisionSourceForAttempt(dir, "run", loop, "reviewer", 2, "builder"), {
		predecessor: "builder", predecessor_attempt: 3,
	});
	assert.deepEqual(revisionSourceForAttempt(dir, "run", loop, "builder", 4, "reviewer"), {
		predecessor: "reviewer", predecessor_attempt: 2,
	});
});

test("old runs still pair ordinary and fallback reviews by their shared number", t => {
	const dir = mkdtempSync(join(tmpdir(), "review-pairing-legacy-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const escalating = { ...loop, fallback: { persona: "expert", instance_id: "builder-fallback" } };
	assert.deepEqual(reviewedBuilderAttempt(dir, "old", escalating, 2), { instance: "builder", attempt: 2 });
	assert.deepEqual(reviewedBuilderAttempt(dir, "old", escalating, 5), { instance: "builder-fallback", attempt: 5 });
});

test("a reviewer records the builder across a middle node before it starts work", async t => {
	const fixture = await runFixture(t, {
		topology: "chain", task: "Exercise a three-node review loop",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{ node_id: "test", persona: "tester", sub_task: "Test" },
			{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build" } },
		],
	});
	const build = fixture.nodes.get("build")!;
	const middle = fixture.nodes.get("test")!;
	const review = fixture.nodes.get("review")!;
	await build.complete({ status: "success", summary: "Built", detail: "Built" });
	await middle.deliverNotification(build);
	await middle.complete({ status: "success", summary: "Tested", detail: "Tested" });
	await review.deliverNotification(middle);
	const saved = JSON.parse(readFileSync(join(fixture.run.session_dir, `${review.config.instance_id}.1.review-pairing.json`), "utf8"));
	assert.deepEqual(saved.builder, { instance: build.config.instance_id, attempt: 1 });
	assert.equal(saved.review_attempt, 1);
});

test("strict budget can reserve review 2 after review 1 judged builder 2", async t => {
	const { dir } = pairingFixture(t);
	const plan = planFor();
	recordReviewedBuilderAttempt(dir, runId, loop, 1, { instance: loop.target, attempt: 2 });
	for (const key of ["builder.1", "builder.2", "reviewer.1"]) writeFileSync(resultPath(dir, key), "{}");
	assert.equal(revisionCapacity(dir, runId, plan, loop, 1, true).remaining_iterations, 3);
	assert.equal(await reserveRevision(dir, runId, plan, loop, 2, true), undefined);
	writeFileSync(resultPath(dir, "builder.3"), "{}");
	assert.equal(revisionCapacity(dir, runId, plan, loop, 2, true).remaining_iterations, 2);
	assert.equal(reviewedBuilderAttempt(dir, runId, loop, 2), undefined);
	assert.equal(reviewAttemptForBuilder(dir, runId, loop, { instance: "builder", attempt: 2 }), 1);
});

test("recovery follows the review assignment on both the forward and feedback edges", async t => {
	const f = await twoNodeReview(t);
	const manifest = f.status().manifest;
	const plan = manifest.review_plan!;
	const [builder, reviewer] = manifest.pane_manifest;
	const [loop] = plan.loops;
	const { session_dir: dir, task_id: runId } = manifest;
	recordReviewedBuilderAttempt(dir, runId, loop, 1, { instance: builder.instance_id, attempt: 2 });
	writeFileSync(resultPath(dir, `${builder.instance_id}.2`), "{}");
	await reserveRevision(dir, runId, plan, loop, 2);
	const problems = new Map<string, string>();
	const edges = chainEdges(manifest, [builder, reviewer], problems).map(({ source, destination }) => [source.attempt_id, destination.attempt_id]);
	assert.deepEqual([...problems], []);
	assert.deepEqual(edges, [[`${reviewer.instance_id}.1`, `${builder.instance_id}.3`], [`${builder.instance_id}.2`, `${reviewer.instance_id}.1`]]);
});

for (const revised of [false, true]) {
	test(`cancellation repair blocks the follower of a failed builder on ${revised ? "a reserved revision" : "its first review"}`, async t => {
		const f = await runFixture(t, {
			topology: "graph", task: "Repair a blocked review edge",
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "review", persona: "reviewer", sub_task: "Review", depends_on: ["build"], decision: { on_reject: "build" } },
				{ node_id: "other", persona: "other", sub_task: "Independent work" },
			],
		});
		const builder = f.nodes.get("build")!.config;
		const reviewer = f.nodes.get("review")!.config;
		const [loop] = reviewer.review_plan!.loops;
		const { session_dir: dir, task_id: runId } = reviewer;
		recordReviewedBuilderAttempt(dir, runId, loop, 1, { instance: builder.instance_id, attempt: 2 });
		const writeResult = (config: WorkerConfig, number: number, status: "success" | "failure", outputs?: Record<string, string>) => {
			const key = `${config.instance_id}.${number}`;
			atomicJson(resultPath(dir, key), completionRecord({ ...config, attempt_id: key }, {
				agent_name: config.persona_name, node_id: config.node_id, status, summary: status, detail: status, outputs,
			}, "sent"));
		};
		writeResult(builder, 2, revised ? "success" : "failure");
		if (revised) {
			writeResult(reviewer, 1, "success", { verdict: "changes_requested" });
			await reserveRevision(dir, runId, reviewer.review_plan!, loop, 2);
			writeResult(builder, 3, "failure");
		}
		await f.service.cancel(runId, { agents: ["other"], reason: "Cancel the independent node" });
		const key = `${reviewer.instance_id}.${revised ? 2 : 1}`;
		assert.equal(readJson<{ state: string }>(dispositionPath(dir, key)).state, "blocked");
		assert.equal(existsSync(dispositionPath(dir, `${reviewer.instance_id}.${revised ? 3 : 2}`)), false);
	});
}

test("non-convergence compares the verification from the builders actually judged", t => {
	const { dir, cwd } = pairingFixture(t);
	const structured = { ...loop, structured_review: true };
	const plan = planFor(structured);
	writeFileSync(join(cwd, "main.ts"), "const value = 1;\n");
	verifyBuilder(dir, cwd, 2, "fail");
	verifyBuilder(dir, cwd, 3, "fail");
	for (const [review, attempt] of [[1, 2], [2, 3]]) recordReviewedBuilderAttempt(dir, runId, structured, review, { instance: loop.target, attempt });
	const finding = { severity: "blocker" as const, summary: "unit fails", requirement: "unit passes", evidence: "unit failure", resolution: "fix it", file: "main.ts" };
	const attempts = [1, 2].map(number => ({ number, verdict: loop.reject, findings: [finding] }));
	assert.equal(suspicionsForLoop({ sessionDir: dir, runId, plan, loop: structured, attempts }).length, 1);
});

test("loop required checks use the paired builder's passing evidence, not the review number", t => {
	const { dir, cwd } = pairingFixture(t);
	writeFileSync(join(cwd, "main.ts"), "const value = 1;\n");
	verifyBuilder(dir, cwd, 1, "fail");
	verifyBuilder(dir, cwd, 2, "pass");
	recordReviewedBuilderAttempt(dir, runId, loop, 1, { instance: loop.target, attempt: 2 });
	const actual = verifyLoopRequiredChecks({
		sessionDir: dir, projectCwd: cwd, taskId: runId, loopMembers: loop.members, reviewPlan: planFor(),
		attempt: 1, selfInstanceId: loop.reviewer, upstreamContracts: { builder: { required_checks: ["unit"] } },
	});
	assert.deepEqual(actual.blockers, []);
	assert.equal(actual.checks[0]?.status, "passing");
});

test("Risk lane assessment validates the before-snapshot of the paired builder", t => {
	const { dir, cwd } = pairingFixture(t);
	const lane = parseLaneConfig({ contained: ["**"] });
	const common = { sessionDir: dir, runId, projectCwd: cwd };
	writeFileSync(join(cwd, "main.ts"), "const value = 1;\n");
	captureLaneSnapshot({ ...common, reviewer: loop.reviewer, nodeId: loop.target, kind: "before", attempt: 1 });
	captureLaneSnapshot({ ...common, reviewer: loop.reviewer, nodeId: loop.reviewer, kind: "after", attempt: 2 });
	writeFileSync(laneBeforePath(dir, loop.reviewer, 3), "{}");
	recordReviewedBuilderAttempt(dir, runId, loop, 2, { instance: loop.target, attempt: 3 });
	const result = assessRiskLane({ ...common, lanes: lane, reviewerInstance: loop.reviewer, reviewerNodeId: loop.reviewer, attempt: 2, liveIfNoAfterSnapshot: false, reviewPlan: planFor() });
	assert.equal(result.unknown_scope, true);
	assert.match(result.error ?? "", /before lane snapshot \(reviewer\.3\)/);
});

test("delegate revision history names the builder rejected by the accepted review", t => {
	const { dir } = pairingFixture(t);
	recordReviewedBuilderAttempt(dir, runId, loop, 2, { instance: loop.target, attempt: 3 });
	const config = { session_dir: dir, task_id: runId, instance_id: loop.target, attempt_id: "builder.5", review_plan: planFor() } as WorkerConfig;
	const result = { status: "success", agent_name: "reviewer", summary: "Rejected", detail: "Rejected" } as const;
	assert.deepEqual(delegateRevisionAttempts(config, loop, { instanceId: loop.reviewer, nodeId: loop.reviewer, attemptId: "reviewer.2", path: "", result }), {
		prevAttemptId: "builder.3", feedbackAttemptId: "reviewer.2",
	});
});

test("a worker records a damaged pairing when feedback arrives", async t => {
	const f = await twoNodeReview(t);
	const builder = f.nodes.get("build")!;
	const reviewer = f.nodes.get("review")!;
	await builder.complete({ status: "success", summary: "Built", detail: "Built" });
	await reviewer.deliverNotification(builder);
	await reviewer.complete({ status: "success", summary: "Rejected", detail: "Retry", outputs: { verdict: "changes_requested" } });
	writeFileSync(join(f.run.session_dir, `${reviewer.config.instance_id}.1.review-pairing.json`), "{}");
	await builder.deliverNotification(reviewer);
	assert.match(readFileSync(join(f.run.session_dir, `${builder.config.instance_id}.2.error.json`), "utf8"), /Invalid review pairing/);
	assert.equal(existsSync(join(f.run.session_dir, `${builder.config.instance_id}.2.${reviewer.config.instance_id}.handoff.json`)), false);
});

test("a pane wake-up on builder attempt 2 records a damaged pairing instead of throwing", async t => {
	const f = await twoNodeReview(t);
	const builder = f.nodes.get("build")!;
	const reviewer = f.nodes.get("review")!;
	const dir = f.run.session_dir;
	const attempt = `${builder.config.instance_id}.2`;
	await builder.complete({ status: "success", summary: "Built", detail: "Built" });
	await reviewer.deliverNotification(builder);
	await reviewer.complete({ status: "success", summary: "Rejected", detail: "Retry", outputs: { verdict: "changes_requested" } });
	await builder.deliverNotification(reviewer);
	const { handoff_id } = readJson<{ handoff_id: string }>(handoffClaimPath(dir, attempt, reviewer.config.instance_id));
	writeFileSync(join(dir, `${reviewer.config.instance_id}.1.review-pairing.json`), "{}");
	const input = await builder.hooks.get("input")!({ text: `[BOOTSTRAP_WAKE handoff=${handoff_id}]` });
	assert.deepEqual(input, { action: "handled" });
	assert.match(readJson<{ error: string }>(join(dir, `${attempt}.error.json`)).error, /Invalid review pairing/);
	assert.equal(builder.aborts, 1, "the live builder turn is aborted");
	assert.equal((await builder.hooks.get("tool_call")!({ toolName: "write" }))?.block, true, "the builder cannot write after the failure");
});

test("a mismatched builder handoff does not publish a review revision transition", async t => {
	const f = await twoNodeReview(t);
	const builder = f.nodes.get("build")!.config;
	const reviewer = f.nodes.get("review")!.config;
	const loop = reviewer.review_plan!.loops[0];
	const { session_dir: dir, task_id: runId } = reviewer;
	recordReviewedBuilderAttempt(dir, runId, loop, 2, { instance: builder.instance_id, attempt: 2 });
	const predecessor = completionRecord({ ...builder, attempt_id: `${builder.instance_id}.3` }, {
		agent_name: builder.persona_name, status: "success", summary: "Wrong attempt", detail: "Wrong attempt",
	}, "sent");
	const claim = claimHandoff({ ...reviewer, attempt_id: `${reviewer.instance_id}.2`, handoff_protocol: undefined }, { outcome: "proceed", predecessor, input_digest: "digest" }, "source-session");
	assert.equal(claim.outcome, "rejected");
	assert.equal(readLoopTransition(dir, runId, reviewer.instance_id, 1), undefined);
});
