import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { contradictoryAdmissionReason, handoffClaimPath, handoffOfferPath } from "./handoff.ts";
import { formatReportDigest, formatRunOutcome } from "./reporting.ts";
import { readEscalation, reviewBudgetSummary, updateEscalation } from "./review-loop.ts";
import { atomicJson, readJson } from "./session-store.ts";
import { model, notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const strongerOverrides = {
	model: { provider: "test-provider", id: "stronger-model" },
	tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
};

const finding = (summary: string) => ({
	severity: "blocker" as const,
	summary,
	requirement: "Must satisfy spec requirement",
	evidence: "Observed failing verification",
	resolution: "Inspect checkout and fix blocker",
});

/** Drive a Direct graph with an opted-in loop plus an overlapping unrelated writer to the committed (pre-launch-acknowledged) fallback. */
async function interruptedRun(t: test.TestContext, options: { launchFallback?: boolean } = {}) {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "docwriter"]);
	writeFileSync(join(f.cwd, ".pi", "agents", "stronger.md"), [
		"---", "name: stronger", "description: Strong fallback builder",
		"model: test-provider/stronger-model", "thinking: high", "tools: read, bash, edit, write", "---",
		"Inspect current work carefully and fix verified issues.", "",
	].join("\n"));
	const run = await f.service.generate({
		topology: "graph",
		task: "Recover an interrupted fallback",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
			{ node_id: "docs", persona: "docwriter", write_paths: ["src/**"], sub_task: "Docs" },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const mk = (node: string) => workerFromConfig(t, join(run.session_dir, `${by.get(node)!.instance_id}.config.json`));
	const build = mk("build"); const review = mk("review"); const docs = mk("docs");
	f.onTabClose.set(by.get("build")!.tab_id!, () => build.shutdown("quit"));
	f.onTabClose.set(by.get("docs")!.tab_id!, () => docs.shutdown("quit"));
	await build.start(); await review.start(); await docs.start();
	const send = (a: typeof build, b: typeof build) => b.beforeStart(notification(a, b));
	await build.beforeStart(); await build.complete({ status: "success", summary: "b1", detail: "b1" });
	await send(build, review);
	await review.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [finding("Fix 1")] } });
	await send(review, build);
	await build.complete({ status: "success", summary: "b2", detail: "b2" });
	await send(build, review);
	await review.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [finding("Fix 2")] } });
	const loop = run.review_plan!.loops[0]!;
	if (options.launchFallback !== false) await f.service.statusWithCleanup(run.task_id); // dispatcher launches the bound fallback and delivers the offer
	const reviewId = by.get("review")!.instance_id;
	const offerPath = handoffOfferPath(run.session_dir, "a1-build-fallback.3", reviewId);
	const claimPath = handoffClaimPath(run.session_dir, "a1-build-fallback.3", reviewId);
	const sessionFiles = () => readdirSync(run.session_dir).sort();
	const docsOwnership = () => f.service.status(run.task_id).agents.find(a => a.node_id === "docs")?.ownership_status;
	const recover = (action: "inspect" | "retry_delivery", wake?: () => Promise<void>) => f.service.recover(
		run.task_id,
		action === "inspect" ? { action } : { action, agent: "build" },
		wake ? { senderSession: "session-dispatcher", wake } : undefined,
	);
	return { f, run, loop, by, build, review, docs, offerPath, claimPath, sessionFiles, docsOwnership, recover, send, reviewId };
}

test("pre-claim recovery redelivers the same offer to the bound live fallback; only the matching claim admits, with no new Agent, claim or charge", async t => {
	const x = await interruptedRun(t);
	const launchesBefore = x.f.configs.length;
	const offer = readJson<{ handoff_id: string }>(x.offerPath);
	const escBefore = readEscalation(x.run.session_dir, x.run.task_id, x.loop)!;
	assert.equal(escBefore.handoff_id, offer.handoff_id);
	const filesBefore = x.sessionFiles().filter(n => !n.includes("handoff-retries") && !n.includes("recovery"));

	// Repeated inspection is read-only and shows an unclaimed, retryable offer.
	for (let i = 0; i < 2; i++) {
		const inspected = await x.recover("inspect");
		const edge = inspected.assessments.find(a => a.destination.attempt_id === "a1-build-fallback.3");
		assert.equal(edge?.verdict, "retry_delivery");
	}
	assert.equal(existsSync(x.claimPath), false, "inspection never claims");

	// The first retry re-sends the same offer; an immediate second retry is refused. Neither launches, claims or charges.
	let wakes = 0;
	const retried = await x.recover("retry_delivery", async () => { wakes++; });
	assert.equal(retried.delivery?.handoff_id, offer.handoff_id);
	const repeated = await x.recover("retry_delivery", async () => { wakes++; });
	assert.ok(repeated.refused);
	assert.equal(wakes, 1);
	assert.equal(x.f.configs.length, launchesBefore, "recovery starts no Agent");
	assert.equal(existsSync(x.claimPath), false, "redelivery is not a claim");
	assert.deepEqual(readJson<{ handoff_id: string }>(x.offerPath), offer, "the offer is never replaced");
	const escAfter = readEscalation(x.run.session_dir, x.run.task_id, x.loop)!;
	assert.equal(escAfter.handoff_id, offer.handoff_id);
	assert.equal(escAfter.fallback_instance_id, escBefore.fallback_instance_id);
	assert.equal(reviewBudgetSummary(x.run.session_dir, x.run.task_id, x.run.review_plan!).committed_fallback_attempts, 2);
	assert.deepEqual(x.sessionFiles().filter(n => !n.includes("handoff-retries") && !n.includes("recovery") && !n.includes("retr")), filesBefore.filter(n => !n.includes("retr")));

	// Pending admission is visible and the overlapping writer stays blocked until the fallback claims.
	const pending = x.f.service.status(x.run.task_id);
	assert.equal(pending.escalation?.admitted, false);
	assert.equal(pending.escalation?.started_attempts, 0);
	assert.notEqual(pending.outcome.state, "failed");
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true);
	assert.notEqual(x.docsOwnership(), "released");

	// A wake-up alone admits nothing; the fallback's matching claim does, once.
	const fbWorker = workerFromConfig(t, join(x.run.session_dir, "a1-build-fallback.config.json"), strongerOverrides);
	await fbWorker.start();
	await fbWorker.deliverFollowUps();
	const claim = readJson<{ handoff_id: string }>(x.claimPath);
	assert.equal(claim.handoff_id, offer.handoff_id);
	const claimed = x.f.service.status(x.run.task_id);
	assert.equal(claimed.escalation?.admitted, true);
	assert.equal(claimed.escalation?.started_attempts, 1);

	// After the claim retry is refused, never replays, and still charges nothing.
	const after = await x.recover("retry_delivery", async () => { wakes++; });
	assert.ok(after.refused);
	assert.equal(wakes, 1);
	assert.deepEqual(readJson(x.claimPath), claim);
	assert.equal(x.f.configs.length, launchesBefore);
	assert.equal(reviewBudgetSummary(x.run.session_dir, x.run.task_id, x.run.review_plan!).committed_fallback_attempts, 2);
});

test("pre-claim recovery with a destination that is no longer the bound live fallback starts no replacement and surfaces needs_attention", async t => {
	const x = await interruptedRun(t);
	const launchesBefore = x.f.configs.length;
	const offerBefore = readJson<{ handoff_id: string }>(x.offerPath);
	// The fallback's recorded process is gone: it is no longer a verified live destination.
	const readyFile = join(x.run.session_dir, "a1-build-fallback.ready.json");
	atomicJson(readyFile, { ...readJson<Record<string, unknown>>(readyFile), pid: 2 ** 22 + 12345 });
	let wakes = 0;
	const retried = await x.recover("retry_delivery", async () => { wakes++; });
	assert.equal(wakes, 0, "no wake-up goes to an unverified destination");
	assert.ok(retried.refused);
	const inspected = await x.recover("inspect");
	const edge = inspected.assessments.find(a => a.destination.attempt_id === "a1-build-fallback.3");
	assert.equal(edge?.verdict, "needs_attention");
	assert.equal(x.f.configs.length, launchesBefore, "no replacement Agent is launched");
	assert.equal(existsSync(x.claimPath), false);
	assert.deepEqual(readJson(x.offerPath), offerBefore);
	assert.equal(reviewBudgetSummary(x.run.session_dir, x.run.task_id, x.run.review_plan!).committed_fallback_attempts, 2);
	assert.notEqual(x.docsOwnership(), "released");
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true, "the overlapping writer stays blocked through unresolved ownership");
});

test("after a claim, a lost acknowledgement or missing result never replays and fails closed; history stays visible", async t => {
	const x = await interruptedRun(t);
	const launchesBefore = x.f.configs.length;
	const fbWorker = workerFromConfig(t, join(x.run.session_dir, "a1-build-fallback.config.json"), strongerOverrides);
	await fbWorker.start();
	await fbWorker.deliverFollowUps();
	assert.equal(existsSync(x.claimPath), true);
	const claimBefore = readFileSync(x.claimPath, "utf8");
	// The fallback dies with no result recorded, and nothing recorded the acknowledgement of the wake-up.
	fbWorker.vanish();
	let wakes = 0;
	for (let i = 0; i < 2; i++) {
		const retried = await x.recover("retry_delivery", async () => { wakes++; });
		assert.ok(retried.refused);
	}
	assert.equal(wakes, 0);
	const inspected = await x.recover("inspect");
	assert.equal(inspected.assessments.find(a => a.destination.attempt_id === "a1-build-fallback.3")?.verdict, "needs_attention");
	assert.equal(readFileSync(x.claimPath, "utf8"), claimBefore, "the claim is never reset");
	assert.equal(x.f.configs.length, launchesBefore);
	const status = x.f.service.status(x.run.task_id);
	assert.equal(status.outcome.state, "needs_attention");
	assert.equal(status.escalation?.admitted, true);
	assert.equal(status.escalation?.started_attempts, 1);
	assert.equal(status.escalation?.committed_attempts, 2);
	assert.equal(x.docsOwnership(), "held_uncertain");
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true);
	const outcome = formatRunOutcome(status.outcome, status.agents, status.escalation);
	assert.match(outcome, /admitted=yes/);
	const digest = formatReportDigest([], { runOutcome: outcome, escalation: status.escalation });
	assert.match(digest, /admitted=yes/);
	assert.match(digest, /phase=/);
	// Earlier attempts stay on record: nothing is rewritten, reset or dropped.
	for (const key of ["a1-build.1", "a1-build.2", "a2-review.1", "a2-review.2"]) {
		assert.equal(existsSync(join(x.run.session_dir, `${key}.result.json`)), true, `${key} history is kept`);
	}
});

test("contradictory admission evidence fails closed without a writer or released ownership", async t => {
	const x = await interruptedRun(t);
	const launchesBefore = x.f.configs.length;
	// A claim for a different handoff than the escalation committed is contradictory evidence.
	const offer = readJson<{ handoff_id: string }>(x.offerPath);
	atomicJson(x.claimPath, {
		handoff_id: "someone-elses-handoff", input_digest: "x".repeat(8), offer: "matched", accepted_at: new Date().toISOString(),
	});
	let wakes = 0;
	const retried = await x.recover("retry_delivery", async () => { wakes++; });
	assert.ok(retried.refused);
	assert.equal(wakes, 0);
	const inspected = await x.recover("inspect");
	assert.equal(inspected.assessments.find(a => a.destination.attempt_id === "a1-build-fallback.3")?.verdict, "needs_attention");
	const status = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(status.escalation?.phase, "uncertain");
	assert.match(status.escalation?.error ?? "", /contradictory/);
	assert.equal(status.outcome.state, "needs_attention");
	assert.equal(x.docsOwnership(), "held_uncertain");
	assert.equal(x.f.configs.length, launchesBefore);
	assert.equal(readJson<{ handoff_id: string }>(x.offerPath).handoff_id, offer.handoff_id);
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true);
});

test("interrupted startup with unknown execution and an unprovable old-writer stop surface uncertainty without a second writer", async t => {
	// Interrupted startup: the dispatcher died after recording launching, before the fallback confirmed readiness.
	const x = await interruptedRun(t, { launchFallback: false });
	const baseline = x.f.configs.length;
	updateEscalation(x.run.session_dir, x.run.task_id, x.loop, () => ({ phase: "launching" }));
	const status = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(status.escalation?.phase, "uncertain");
	assert.equal(status.escalation?.admitted, false);
	assert.equal(status.outcome.state, "needs_attention");
	assert.equal(x.f.configs.length, baseline, "recovery and cleanup never launch a replacement writer");
	assert.equal(x.docsOwnership(), "held_uncertain");
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true);

	// An unprovable old-writer stop: the original builder detached without an outcome, so the fallback is never launched.
	const y = await interruptedRun(t, { launchFallback: false });
	const yBaseline = y.f.configs.length;
	atomicJson(join(y.run.session_dir, `${y.by.get("build")!.instance_id}.detached.json`), {
		task_id: y.run.task_id, token: y.run.token, reason: "new", detached_at: new Date().toISOString(), outcome_recorded: false,
	});
	const unproven = await y.f.service.statusWithCleanup(y.run.task_id);
	assert.equal(unproven.escalation?.phase, "uncertain");
	assert.equal(unproven.outcome.state, "needs_attention");
	assert.equal(y.f.configs.length, yBaseline);
	assert.equal(y.docsOwnership(), "held_uncertain");
	let wakes = 0;
	const retried = await y.recover("retry_delivery", async () => { wakes++; });
	assert.ok(retried.refused);
	assert.equal(wakes, 0);
	assert.equal(existsSync(join(y.run.session_dir, "a1-build-fallback.config.json")), false);
});

test("cancellation during recovery fences unadmitted fallback and the overlapping writer; no claim or launch follows", async t => {
	const x = await interruptedRun(t);
	const launchesBefore = x.f.configs.length;
	await x.recover("inspect");
	await x.f.service.cancel(x.run.task_id, { reason: "Operator stop during recovery" });
	let wakes = 0;
	const retried = await x.recover("retry_delivery", async () => { wakes++; });
	assert.ok(retried.refused);
	assert.equal(wakes, 0);
	const fbWorker = workerFromConfig(t, join(x.run.session_dir, "a1-build-fallback.config.json"), strongerOverrides);
	await fbWorker.start();
	await fbWorker.deliverFollowUps();
	assert.equal(existsSync(x.claimPath), false, "a cancelled run admits no fallback work");
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true);
	assert.equal(x.f.configs.length, launchesBefore);
	const status = x.f.service.status(x.run.task_id);
	assert.notEqual(status.outcome.state, "completed");
});

test("an offer for another handoff or an unreadable acceptance is contradictory; a matching claim and offer are not", async t => {
	const x = await interruptedRun(t);
	const esc = readEscalation(x.run.session_dir, x.run.task_id, x.loop)!;
	assert.equal(contradictoryAdmissionReason(x.run.session_dir, x.run.review_plan, esc), undefined);
	const offer = readJson<Record<string, unknown>>(x.offerPath);
	atomicJson(x.offerPath, { ...offer, handoff_id: "replaced-offer" });
	assert.match(contradictoryAdmissionReason(x.run.session_dir, x.run.review_plan, esc) ?? "", /offer is for handoff replaced-offer/);
	atomicJson(x.offerPath, offer);
	writeFileSync(x.claimPath, "{not json");
	assert.match(contradictoryAdmissionReason(x.run.session_dir, x.run.review_plan, esc) ?? "", /acceptance record is invalid/);
	const status = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(status.escalation?.phase, "uncertain");
	assert.equal(status.outcome.state, "needs_attention");
	assert.equal(x.docsOwnership(), "held_uncertain");
});

test("same-ID but malformed, foreign-identity, legacy or wrong-digest evidence never counts as valid admission", async t => {
	const x = await interruptedRun(t);
	const esc = readEscalation(x.run.session_dir, x.run.task_id, x.loop)!;
	const offer = readJson<Record<string, unknown>>(x.offerPath);
	const reason = () => contradictoryAdmissionReason(x.run.session_dir, x.run.review_plan, esc);
	assert.equal(reason(), undefined);
	// Same handoff_id, but the record is malformed by the protocol's own parser.
	atomicJson(x.offerPath, { ...offer, input_digest: "not-a-digest" });
	assert.match(reason() ?? "", /offer record is invalid/);
	atomicJson(x.offerPath, { ...offer, destination: { ...(offer.destination as object), instance_id: "someone-else" } });
	assert.match(reason() ?? "", /offer record is invalid/);
	atomicJson(x.offerPath, offer);
	const claimBase = {
		version: 1, handoff_id: offer.handoff_id, run_id: offer.run_id, state: "accepted", offer: "matched",
		source: { ...(offer.source as Record<string, unknown>), session_id: "s" }, destination: offer.destination,
		input_digest: offer.input_digest, accepted_at: new Date().toISOString(),
	};
	atomicJson(x.claimPath, claimBase);
	assert.equal(reason(), undefined, "a well-formed matching acceptance is not a contradiction");
	atomicJson(x.claimPath, { ...claimBase, input_digest: "f".repeat(64) });
	assert.match(reason() ?? "", /input digest differs/);
	atomicJson(x.claimPath, { ...claimBase, state: "pending" });
	assert.match(reason() ?? "", /acceptance record is invalid/);
	atomicJson(x.claimPath, { task_id: x.run.task_id, token: x.run.token, predecessor: x.reviewId, sender_session: "s" });
	assert.match(reason() ?? "", /legacy receipt/);

	// End to end: the wrong-digest acceptance fails closed, with no launch and ownership held.
	const launches = x.f.configs.length;
	atomicJson(x.claimPath, { ...claimBase, input_digest: "f".repeat(64) });
	const status = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(status.escalation?.phase, "uncertain");
	assert.equal(status.outcome.state, "needs_attention");
	assert.equal(x.docsOwnership(), "held_uncertain");
	assert.equal(x.f.configs.length, launches);
});

test("cancellation versus contradictory evidence: the cancel fence stands, no fallback is launched or admitted and no writer is admitted", async t => {
	const x = await interruptedRun(t, { launchFallback: false });
	const baseline = x.f.configs.length;
	atomicJson(x.claimPath, { handoff_id: "someone-elses-handoff" });
	await x.f.service.cancel(x.run.task_id, { reason: "Operator stop with contradictory evidence" });
	await x.f.service.statusWithCleanup(x.run.task_id).catch(() => undefined);
	assert.equal(x.f.configs.length, baseline, "a cancelled run never launches the fallback");
	assert.notEqual(readEscalation(x.run.session_dir, x.run.task_id, x.loop)?.phase, "admitted");
	assert.equal(existsSync(join(x.run.session_dir, "a1-build-fallback.ready.json")), false);
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true, "the cancelled run admits no overlapping writer");
});
