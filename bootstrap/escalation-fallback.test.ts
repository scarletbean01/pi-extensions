import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { evaluateDecisionApprovalRiskLane } from "./lanes.ts";
import { handoffClaimPath, handoffOfferPath } from "./handoff.ts";
import { readBoundFallbackSpec } from "./launch.ts";
import {
	buildMarkdownReport, formatPlan, formatReportDigest, formatRunOutcome,
} from "./reporting.ts";
import {
	attemptKey, commitEscalation, escalationPath, readEscalation, readFinalization,
	reserveRevision, reviewBudgetSummary, reviewRoutes, reviewVerdict, revisionCapacity,
	updateEscalation,
} from "./review-loop.ts";
import { atomicJson, readJson } from "./session-store.ts";
import {
	model, notification, serviceFixture, workerFromConfig,
} from "./test-support/chain-fixture.ts";

const strongerWorkerOverrides = {
	model: { provider: "test-provider", id: "stronger-model" },
	tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
};

function deliver(sender: ReturnType<typeof workerFromConfig>, recipient: ReturnType<typeof workerFromConfig>) {
	return recipient.beforeStart(notification(sender, recipient));
}

function writeStrongerPersona(cwd: string, body = "Inspect current work carefully and fix verified issues.", extra = "model: test-provider/stronger-model\nthinking: high\n") {
	writeFileSync(join(cwd, ".pi", "agents", "stronger.md"), [
		"---",
		"name: stronger",
		"description: Strong fallback builder",
		`${extra}tools: read, bash, edit, write`,
		"---",
		body,
		"",
	].join("\n"));
}

function blockerFinding(summary: string) {
	return {
		severity: "blocker" as const,
		summary,
		requirement: "Must satisfy spec requirement",
		evidence: "Observed failing verification",
		resolution: "Inspect checkout and fix blocker",
	};
}

test("ordinary approval frees protected fallback capacity and launches no fallback", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "reporter"]);
	writeStrongerPersona(f.cwd);
	const request = {
		topology: "chain" as const,
		task: "Ordinary approval frees fallback capacity",
		project_cwd: f.cwd,
		cleanup: "on_success" as const,
		cleanup_settle_ms: 0,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build initial implementation" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review implementation",
				decision: {
					on_reject: "build",
					max_revisions: 1,
					structured_review: true,
					fallback: { persona: "stronger" },
				},
			},
			{ node_id: "publish", persona: "reporter", sub_task: "Publish" },
		],
	};
	const preview = f.service.plan(request, model);
	assert.equal(preview.max_total_attempts, 7);
	assert.match(formatPlan(preview), /fallback: persona stronger \(model test-provider\/stronger-model; thinking high\)/);

	const run = await f.service.generate(request, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const pubEntry = run.pane_manifest.find(e => e.node_id === "publish")!;

	// Protected capacity cannot be borrowed before the loop settles.
	const initialBudget = reviewBudgetSummary(run.session_dir, run.task_id, run.review_plan!);
	assert.equal(initialBudget.protected_fallback_attempts, 2);
	assert.equal(initialBudget.committed_fallback_attempts, 0);
	assert.equal(initialBudget.available_attempts, 2);
	const preStatus = f.service.status(run.task_id);
	assert.equal(preStatus.escalation?.phase, "reserved");
	assert.equal(preStatus.escalation?.reserved_attempts, 2);
	assert.equal(preStatus.escalation?.committed_attempts, 0);
	assert.equal(preStatus.escalation?.started_attempts, 0);

	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`));
	const pub = workerFromConfig(t, join(run.session_dir, `${pubEntry.instance_id}.config.json`));
	f.onTabClose.set(buildEntry.tab_id!, () => build.shutdown("quit"));
	f.onTabClose.set(reviewEntry.tab_id!, () => review.shutdown("quit"));
	f.onTabClose.set(pubEntry.tab_id!, () => pub.shutdown("quit"));

	await build.start();
	await review.start();
	await pub.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "Built v1 cleanly", detail: "done" });
	await deliver(build, review);
	await review.complete({
		status: "success",
		summary: "Approved v1 immediately",
		detail: "clean",
		outputs: { verdict: "approve", findings: [] },
	});

	assert.equal(existsSync(escalationPath(run.session_dir, reviewEntry.instance_id)), false);
	assert.equal(existsSync(join(run.session_dir, "a1-build-fallback.ready.json")), false);

	const afterApproveBudget = reviewBudgetSummary(run.session_dir, run.task_id, run.review_plan!);
	assert.equal(afterApproveBudget.protected_fallback_attempts, 0);
	assert.equal(afterApproveBudget.available_attempts, 4);

	await deliver(review, pub);
	await pub.complete({ status: "success", summary: "Published", detail: "ok" });

	const settled = await f.service.statusWithCleanup(run.task_id);
	assert.equal(settled.outcome.state, "succeeded");
	assert.equal(settled.escalation?.phase, "not_needed");
	assert.equal(settled.escalation?.reserved_attempts, 0);
	assert.equal(settled.escalation?.started_attempts, 0);

	const report = await f.service.report(run.task_id, undefined, true, buildMarkdownReport);
	const digest = formatReportDigest(report.results, { runOutcome: formatRunOutcome(settled.outcome, settled.agents, settled.escalation), escalation: settled.escalation });
	assert.match(digest, /phase=not_needed/);
	assert.match(digest, /0 started \(capacity: 0 committed, 0 reserved, 2 released\)/);
});

test("loop_limit structured rejection runs one bound fallback, holds overlapping ownership, honors live-edited immunity & required_checks, and approves downstream", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "reporter", "docwriter"]);
	writeStrongerPersona(f.cwd, "Original bound prompt: inspect before editing.");
	mkdirSync(join(f.cwd, "src"), { recursive: true });
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const v = 0;\n");
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		lanes: { contained: ["src/**"], closed: ["auth/**"] },
	}));

	const run = await f.service.generate({
		topology: "graph",
		task: "Escalate build loop to bound fallback and approve",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{
				node_id: "build",
				persona: "implementer",
				write_paths: ["src/**"],
				required_checks: ["tests"],
				sub_task: "Build the src/app module safely",
			},
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				required_checks: ["audit"],
				sub_task: "Review src/app implementation",
				decision: {
					on_reject: "build",
					max_revisions: 1,
					structured_review: true,
					fallback: { persona: "stronger" },
				},
			},
			{
				node_id: "publish",
				persona: "reporter",
				depends_on: ["review"],
				sub_task: "Publish verified output",
			},
			{
				node_id: "docs",
				persona: "docwriter",
				write_paths: ["src/**"],
				sub_task: "Update overlapping src/ docs after loop finalizes",
			},
		],
	}, model);

	// Edit persona and bootstrap.json AFTER launch to prove bound policy immunity.
	writeStrongerPersona(f.cwd, "Live-edited persona must be ignored.", "model: other/wrong-model\nthinking: low\n");
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		modelAliases: { stronger: "other/wrong-model" },
		lanes: { contained: ["src/**"], closed: ["auth/**"] },
	}));

	const byNode = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const buildEntry = byNode.get("build")!;
	const reviewEntry = byNode.get("review")!;
	const pubEntry = byNode.get("publish")!;
	const docsEntry = byNode.get("docs")!;

	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`));
	const pub = workerFromConfig(t, join(run.session_dir, `${pubEntry.instance_id}.config.json`));
	const docs = workerFromConfig(t, join(run.session_dir, `${docsEntry.instance_id}.config.json`));
	f.onTabClose.set(buildEntry.tab_id!, () => build.shutdown("quit"));
	f.onTabClose.set(reviewEntry.tab_id!, () => review.shutdown("quit"));
	f.onTabClose.set(pubEntry.tab_id!, () => pub.shutdown("quit"));
	f.onTabClose.set(docsEntry.tab_id!, () => docs.shutdown("quit"));

	await build.start();
	await review.start();
	await pub.start();
	await docs.start();

	// Overlapping writer cannot enter while build loop is open.
	await docs.beforeStart();
	assert.equal(docs.aborts > 0, true);
	let midStatus = f.service.status(run.task_id);
	assert.equal(midStatus.agents.find(a => a.node_id === "docs")?.ownership_status, "waiting");

	// Attempt 1 build -> reject
	await build.beforeStart();
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const v = 1; // partial fix\n");
	await build.verify({ action: "start", check_id: "tests" });
	await build.verify({ action: "finish", check_id: "tests", result: "pass" });
	await build.complete({ status: "success", summary: "Partial fix v1", detail: "v1" });
	await deliver(build, review);
	await review.verify({ action: "start", check_id: "audit" });
	await review.verify({ action: "finish", check_id: "audit", result: "pass" });
	await review.complete({
		status: "success",
		summary: "Reject v1",
		detail: "Blocker remains",
		outputs: { verdict: "changes_requested", findings: [blockerFinding("Exported value must be 2")] },
	});

	// Attempt 2 (ordinary max_revisions=1) -> reject triggers escalation commit!
	await deliver(review, build);
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const v = 1; // still partial\n");
	await build.verify({ action: "start", check_id: "tests" });
	await build.verify({ action: "finish", check_id: "tests", result: "pass" });
	await build.complete({ status: "success", summary: "Partial fix v2", detail: "v2" });
	await deliver(build, review);
	await review.verify({ action: "start", check_id: "audit" });
	await review.verify({ action: "finish", check_id: "audit", result: "pass" });
	await review.complete({
		status: "success",
		summary: "Reject v2 at loop_limit",
		detail: "Blocker still present",
		outputs: { verdict: "changes_requested", findings: [blockerFinding("Exported value still not 2")] },
	});

	const esc = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!);
	assert.ok(esc);
	assert.equal(esc.phase, "committed");
	assert.equal(esc.fallback_instance_id, "a1-build-fallback");
	assert.equal(esc.fallback_attempt, 3);
	assert.equal(esc.trigger_attempt, 2);
	assert.equal(build.shutdowns, 0);

	// Downstream publish and overlapping docs stay blocked during committed escalation.
	await pub.beforeStart();
	await docs.beforeStart();
	midStatus = f.service.status(run.task_id);
	assert.equal(midStatus.outcome.terminal, false);
	assert.equal(midStatus.escalation?.phase, "committed");
	assert.equal(midStatus.escalation?.committed_attempts, 2);
	assert.equal(midStatus.escalation?.started_attempts, 0);
	assert.equal(midStatus.agents.find(a => a.node_id === "docs")?.ownership_status, "waiting");

	// Dispatcher statusWithCleanup fences original builder and launches bound fallback!
	const postLaunch = await f.service.statusWithCleanup(run.task_id);
	// Verify build process was fenced and fallback launched
	assert.equal(postLaunch.manifest.pane_manifest.find(e => e.node_id === "build")?.status, "closed");
	assert.equal(postLaunch.escalation?.phase, "launching", `escalation: ${JSON.stringify(postLaunch.escalation)}`);
	const boundSpec = readBoundFallbackSpec(run.session_dir, run.review_plan!.loops[0]!, run.task_id, run.token);
	assert.equal(boundSpec.model, "test-provider/stronger-model");
	assert.match(boundSpec.system_prompt, /Original bound prompt/);

	const fbConfigPath = join(run.session_dir, "a1-build-fallback.config.json");
	assert.equal(existsSync(fbConfigPath), true);
	const fbConfig = readJson<{ expected_model: string; persona: string }>(fbConfigPath);
	assert.equal(fbConfig.expected_model, "test-provider/stronger-model");
	assert.match(fbConfig.persona, /Original bound prompt/);

	// Even AFTER original builder closed and BEFORE fallback finishes, docs CANNOT acquire ownership!
	await docs.beforeStart();
	assert.equal(f.service.status(run.task_id).agents.find(a => a.node_id === "docs")?.ownership_status, "waiting");

	const fb = workerFromConfig(t, fbConfigPath, strongerWorkerOverrides);
	let fbBefore: { systemPrompt?: string; message?: { content?: string } } | undefined;
	const origFbBefore = fb.hooks.get("before_agent_start")!;
	fb.hooks.set("before_agent_start", async (...args: unknown[]) => {
		fbBefore = await origFbBefore(...args) as typeof fbBefore;
		return fbBefore;
	});
	await fb.start();
	await fb.deliverFollowUps();

	// Fallback inherits original assignment, checkout state, blocker findings, and earlier attempts.
	assert.match(readFileSync(join(f.cwd, "src", "app.ts"), "utf8"), /partial/);
	assert.match(fbBefore?.systemPrompt ?? "", /Build the src\/app module safely/);
	assert.match(fbBefore?.message?.content ?? "", /Exported value still not 2/);
	assert.match(fbBefore?.message?.content ?? "", /a1-build\.1/);
	assert.match(fbBefore?.message?.content ?? "", /a2-review\.1/);

	const admittedStatus = f.service.status(run.task_id);
	assert.equal(admittedStatus.escalation?.phase, "admitted");
	assert.equal(admittedStatus.escalation?.admitted, true);
	assert.equal(admittedStatus.escalation?.started_attempts, 1);
	assert.equal(admittedStatus.outcome.terminal, false);

	// Fallback cannot complete without passing its required check, nor can reviewer approve when evidence goes stale.
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const v = 2;\n");
	const fbBlockedMissingCheck = await fb.complete({ status: "success", summary: "Missing check", detail: "no verify" }) as { isError?: boolean; content: Array<{ text: string }> };
	assert.equal(fbBlockedMissingCheck.isError, true);
	assert.match(fbBlockedMissingCheck.content[0].text, /tests|verification|missing/i);

	await fb.verify({ action: "start", check_id: "tests" });
	await fb.verify({ action: "finish", check_id: "tests", result: "pass" });
	await fb.complete({ status: "success", summary: "Fixed v = 2", detail: "fixed by stronger" });
	await deliver(fb, review);

	// Reviewer cannot reuse attempt 1/2 check evidence on fallback attempt 3.
	const blockedApprove = await review.complete({
		status: "success",
		summary: "Try approving without fresh fallback-attempt review check",
		detail: "bad",
		outputs: { verdict: "approve", findings: [] },
	}) as { isError?: boolean; content: Array<{ text: string }> };
	assert.equal(blockedApprove.isError, true);
	assert.match(blockedApprove.content[0].text, /audit|verification|missing/i);

	// Record fresh passing check on reviewer attempt 3 -> approval proceeds and finalizes!
	await review.verify({ action: "start", check_id: "audit" });
	await review.verify({ action: "finish", check_id: "audit", result: "pass" });
	await review.complete({
		status: "success",
		summary: "Approved fallback v = 2",
		detail: "all checks pass",
		outputs: { verdict: "approve", findings: [] },
	});

	// Now downstream publish and waiting overlapping docs can execute and complete!
	await deliver(review, pub);
	await pub.complete({ status: "success", summary: "Published", detail: "done" });
	await docs.beforeStart();
	await docs.complete({ status: "success", summary: "Updated docs", detail: "ok" });

	const finalStatus = await f.service.statusWithCleanup(run.task_id);
	assert.equal(finalStatus.outcome.state, "succeeded");
	assert.equal(finalStatus.escalation?.phase, "completed");
	assert.equal(finalStatus.escalation?.started_attempts, 2);
	assert.equal(finalStatus.escalation?.committed_attempts, 2);
	assert.equal(finalStatus.escalation?.reserved_attempts, 0);

	const report = await f.service.report(run.task_id, undefined, true, buildMarkdownReport);
	const buildRep = report.results.find(r => r.node_id === "build")!;
	const revRep = report.results.find(r => r.node_id === "review")!;
	assert.equal(buildRep.agent_name, "stronger");
	assert.deepEqual(buildRep.review_history?.attempts.map(a => a.number), [1, 2, 3]);
	assert.equal(buildRep.review_history?.attempts[2]?.escalation, true);
	assert.equal(buildRep.review_history?.attempts[2]?.persona_name, "stronger");
	assert.deepEqual(revRep.review_history?.attempts.map(a => a.verdict), ["changes_requested", "changes_requested", "approve"]);

	const digest = formatReportDigest(report.results, {
		runOutcome: formatRunOutcome(finalStatus.outcome, finalStatus.agents, finalStatus.escalation),
		escalation: finalStatus.escalation,
	});
	assert.match(digest, /phase=completed/);
	assert.match(digest, /2 started \(capacity: 2 committed, 0 reserved\)/);
	assert.match(digest, /Verdict history: 1\/2 changes_requested → 2\/2 changes_requested → fallback 3 \(reviewer\) approve/);
	assert.equal(digest.match(/Escalation \(build → review\):/g)?.length, 1);
});

test("status projects a persona fallback's model failure, with or without its failed escalation phase", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger"]);
	writeStrongerPersona(f.cwd);
	const run = await f.service.generate({
		topology: "chain", task: "Fallback model fails", project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } } },
		],
	}, model);
	const [buildEntry, reviewEntry] = run.pane_manifest;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`));
	f.onTabClose.set(buildEntry.tab_id!, () => build.shutdown("quit"));
	await build.start();
	await review.start();
	await build.beforeStart();
	for (const revision of [1, 2]) {
		await build.complete({ status: "success", summary: `Build ${revision}`, detail: "Done" });
		await deliver(build, review);
		await review.complete({ status: "success", summary: `Review ${revision}`, detail: "Fix", outputs: { verdict: "changes_requested", findings: [blockerFinding("Needs work")] } });
		if (revision === 1) await deliver(review, build);
	}
	assert.equal((await f.service.statusWithCleanup(run.task_id)).escalation?.phase, "launching");
	const fallback = workerFromConfig(t, join(run.session_dir, "a1-build-fallback.config.json"), strongerWorkerOverrides);
	await fallback.start();
	await fallback.deliverFollowUps();
	const status = () => f.service.status(run.task_id);
	assert.equal(status().escalation?.phase, "admitted");
	const fallbackError = { error: "Model provider authentication failed", model_failure_cause: "authentication" };
	// The error file can survive an unsuccessful escalation-record update.
	atomicJson(join(run.session_dir, "a1-build-fallback.3.error.json"), fallbackError);
	assert.equal(status().agents.find(agent => agent.node_id === "build")?.model_failure_cause, "authentication");
	await fallback.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: '401 {"type":"error","error":{"type":"authentication_error"}}' }] });
	await fallback.hooks.get("agent_settled")!({ aborted: false });
	const failed = status();
	assert.equal(failed.escalation?.phase, "failed");
	assert.equal(failed.agents.find(agent => agent.node_id === "build")?.model_failure_cause, "authentication");
});

test("fallback rejection applies on_exhausted without starting a second fallback", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "reporter"]);
	writeStrongerPersona(f.cwd);
	const run = await f.service.generate({
		topology: "chain",
		task: "Fallback rejection exhausts under on_exhausted failed",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				decision: {
					on_reject: "build",
					max_revisions: 1,
					on_exhausted: "failed",
					structured_review: true,
					fallback: { persona: "stronger" },
				},
			},
			{ node_id: "publish", persona: "reporter", sub_task: "Publish" },
		],
	}, model);
	const byNode = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const build = workerFromConfig(t, join(run.session_dir, `${byNode.get("build")!.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${byNode.get("review")!.instance_id}.config.json`));
	const pub = workerFromConfig(t, join(run.session_dir, `${byNode.get("publish")!.instance_id}.config.json`));
	f.onTabClose.set(byNode.get("build")!.tab_id!, () => build.shutdown("quit"));
	f.onTabClose.set(byNode.get("review")!.tab_id!, () => review.shutdown("quit"));

	await build.start();
	await review.start();
	await pub.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "b1", detail: "b1" });
	await deliver(build, review);
	await review.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 1")] } });
	await deliver(review, build);
	await build.complete({ status: "success", summary: "b2", detail: "b2" });
	await deliver(build, review);
	await review.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 2")] } });

	const r3Status = await f.service.statusWithCleanup(run.task_id);
	assert.equal(r3Status.escalation?.phase, "launching", `Test 3 escalation: ${JSON.stringify(r3Status.escalation)}`);
	const fb = workerFromConfig(t, join(run.session_dir, "a1-build-fallback.config.json"), strongerWorkerOverrides);
	await fb.start();
	await fb.deliverFollowUps();
	await fb.complete({ status: "success", summary: "fb done", detail: "fb" });
	await deliver(fb, review);
	await review.complete({
		status: "success",
		summary: "Fallback rejected too",
		detail: "Still broken",
		outputs: { verdict: "changes_requested", findings: [blockerFinding("Still failing after fallback")] },
	});

	// No second fallback offer created.
	assert.equal(existsSync(handoffOfferPath(run.session_dir, "a1-build-fallback.4", byNode.get("review")!.instance_id)), false);
	assert.equal(existsSync(handoffOfferPath(run.session_dir, "a1-build.4", byNode.get("review")!.instance_id)), false);

	const finalStatus = f.service.status(run.task_id);
	assert.equal(finalStatus.outcome.state, "failed");
	assert.equal(finalStatus.outcome.terminal, true);
	assert.equal(finalStatus.agents.find(a => a.node_id === "review")?.finalized, true);
	assert.equal(finalStatus.agents.find(a => a.node_id === "publish")?.execution, "blocked");
});

test("run_budget, invalid completion, worker failure, and cancellation never trigger escalation", async t => {
	// 1. Tight run_budget hits run_budget before loop_limit -> no escalation
	const tight = serviceFixture(t, ["implementer", "reviewer", "stronger"]);
	writeStrongerPersona(tight.cwd);
	const tightPlan = {
		max_total_attempts: 3, // 2 initial + 1 remaining: insufficient for both ordinary revision and 2-attempt fallback
		max_total_attempts_source: "request" as const,
		node_count: 2,
		loops: [{
			field: "verdict",
			approve: "approve",
			reject: "changes_requested",
			on_reject: "build",
			max_revisions: 1,
			on_exhausted: "needs_attention" as const,
			max_revisions_source: "request" as const,
			loop_body: ["build", "review"],
			structured_review: true,
			fallback: { persona: "stronger", instance_id: "a1-build-fallback" },
			reviewer: "a2-review",
			target: "a1-build",
			members: ["a1-build", "a2-review"],
		}],
	};
	const capDir = join(tight.root, "cap-session");
	mkdirSync(capDir, { recursive: true });
	const cap = revisionCapacity(capDir, "run-tight", tightPlan, tightPlan.loops[0]!, 1, false);
	assert.equal(cap.remaining_iterations, 0);
	assert.equal(cap.blocked_by, "run_budget");
	const revErr = await reserveRevision(capDir, "run-tight", tightPlan, tightPlan.loops[0]!, 2, false);
	assert.match(revErr ?? "", /Run attempt budget exhausted/);
	const escCommit = await commitEscalation(capDir, "run-tight", tightPlan, tightPlan.loops[0]!, 2, "h-123", false);
	assert.match(escCommit.exhausted ?? "", /Run attempt budget exhausted/);
	assert.equal(existsSync(escalationPath(capDir, "a2-review")), false);

	// 2. Invalid completion, worker failure, and cancel never trigger fallback
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger"]);
	writeStrongerPersona(f.cwd);
	const run = await f.service.generate({
		topology: "chain",
		task: "Non-triggers must never escalate",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
		],
	}, model);
	const byNode = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const build = workerFromConfig(t, join(run.session_dir, `${byNode.get("build")!.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${byNode.get("review")!.instance_id}.config.json`));
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "b1", detail: "b1" });
	await deliver(build, review);
	// Invalid structured completion on attempt 1 (missing findings) -> refused, no escalation
	const invalid = await review.complete({ status: "success", summary: "bad", detail: "bad", outputs: { verdict: "changes_requested" } }) as { isError?: boolean };
	assert.equal(invalid.isError, true);
	assert.equal(existsSync(escalationPath(run.session_dir, byNode.get("review")!.instance_id)), false);

	// Valid rejection on 1 -> build 2 -> cancel review before completing -> no escalation
	await review.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix")] } });
	await deliver(review, build);
	await build.complete({ status: "success", summary: "b2", detail: "b2" });
	await deliver(build, review);
	await f.service.cancel(run.task_id, { reason: "Operator stop before review 2" });
	await f.service.statusWithCleanup(run.task_id);
	assert.equal(existsSync(escalationPath(run.session_dir, byNode.get("review")!.instance_id)), false);
	assert.equal(existsSync(join(run.session_dir, "a1-build-fallback.ready.json")), false);
});

test("missing prerequisite fails explicitly without substitution; uncertain termination and claimed crash fail closed holding ownership; recovery avoids replay and double charge", async t => {
	// 1. Missing bound extension fails explicitly without substitution
	const fMissing = serviceFixture(t, ["implementer", "reviewer", "stronger"]);
	const extPath = join(fMissing.cwd, "extensions", "fb-ext.ts");
	writeFileSync(extPath, "export default function () {}\n");
	writeFileSync(join(fMissing.cwd, ".pi", "agents", "stronger.md"), [
		"---",
		"name: stronger",
		"extensions: extensions/fb-ext.ts",
		"tools: read, bash",
		"---",
		"Bound extension agent",
		"",
	].join("\n"));
	const runMissing = await fMissing.service.generate({
		topology: "chain",
		task: "Missing bound prerequisite at escalation",
		project_cwd: fMissing.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
		],
	}, model);
	const mByNode = new Map(runMissing.pane_manifest.map(e => [e.node_id, e]));
	const mBuild = workerFromConfig(t, join(runMissing.session_dir, `${mByNode.get("build")!.instance_id}.config.json`));
	const mReview = workerFromConfig(t, join(runMissing.session_dir, `${mByNode.get("review")!.instance_id}.config.json`));
	fMissing.onTabClose.set(mByNode.get("build")!.tab_id!, () => mBuild.shutdown("quit"));
	await mBuild.start(); await mReview.start();
	await mBuild.beforeStart(); await mBuild.complete({ status: "success", summary: "b1", detail: "b1" });
	await deliver(mBuild, mReview);
	await mReview.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 1")] } });
	await deliver(mReview, mBuild);
	await mBuild.complete({ status: "success", summary: "b2", detail: "b2" });
	await deliver(mBuild, mReview);
	await mReview.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 2")] } });

	// Delete bound extension before escalation launch
	rmSync(extPath, { force: true });
	const failedStart = await fMissing.service.statusWithCleanup(runMissing.task_id);
	assert.equal(failedStart.escalation?.phase, "failed", `Test 5 escalation: ${JSON.stringify(failedStart.escalation)}`);
	assert.match(failedStart.escalation?.error ?? "", /fb-ext\.ts|ENOENT|no such file/i);
	assert.equal(existsSync(join(runMissing.session_dir, "a1-build-fallback.ready.json")), false);
	assert.deepEqual(failedStart.worker_errors, []);
	assert.deepEqual(failedStart.pending, []);
	assert.equal(failedStart.outcome.state, "failed");
	assert.equal(failedStart.outcome.terminal, true);
	assert.equal(failedStart.agents.every(a => a.finalized), true);
	const failedFinalization = readFinalization(runMissing.session_dir, runMissing.task_id, runMissing.review_plan!.loops[0]!, mByNode.get("review")!.instance_id);
	assert.equal(failedFinalization?.finalized_by, "dispatcher");
	assert.equal(failedFinalization?.exhausted?.state, "failed");
	assert.match(failedFinalization?.exhausted?.reason ?? "", /fb-ext\.ts|ENOENT|no such file/i);
	const failedOutcomeText = formatRunOutcome(failedStart.outcome, failedStart.agents, failedStart.escalation);
	assert.equal(failedStart.escalation?.admitted, false);
	assert.equal(failedStart.escalation?.started_attempts, 0);
	assert.match(failedOutcomeText, /Run outcome: failed/);
	assert.match(failedOutcomeText, /phase=failed;.*admitted=no; attempts=0 started.*error=Fallback startup rejected without substitution/i);

	const failedReport = await fMissing.service.report(runMissing.task_id, undefined, true, buildMarkdownReport);
	const failedDigest = formatReportDigest(failedReport.results, { runOutcome: failedOutcomeText, escalation: failedStart.escalation });
	assert.match(failedDigest, /Run outcome: failed/);
	assert.match(failedDigest, /phase=failed/);
	assert.match(failedDigest, /fb-ext\.ts|ENOENT|no such file|Fallback startup rejected without substitution/i);
	const failedMd = readFileSync(failedReport.report_md!, "utf8");
	assert.match(failedMd, /phase=failed/);
	assert.match(failedMd, /run outcome: failed/);
	assert.match(failedMd, /fb-ext\.ts|ENOENT|no such file|Fallback startup rejected without substitution/i);

	// 2. Uncertain original builder termination keeps ownership held and fails closed as needs_attention
	const fUncertain = serviceFixture(t, ["implementer", "reviewer", "stronger", "docwriter"]);
	writeStrongerPersona(fUncertain.cwd);
	const runUnc = await fUncertain.service.generate({
		topology: "graph",
		task: "Uncertain old builder fail-closed",
		project_cwd: fUncertain.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
			{ node_id: "docs", persona: "docwriter", write_paths: ["src/**"], sub_task: "Docs" },
		],
	}, model);
	const uByNode = new Map(runUnc.pane_manifest.map(e => [e.node_id, e]));
	const uBuild = workerFromConfig(t, join(runUnc.session_dir, `${uByNode.get("build")!.instance_id}.config.json`));
	const uReview = workerFromConfig(t, join(runUnc.session_dir, `${uByNode.get("review")!.instance_id}.config.json`));
	const uDocs = workerFromConfig(t, join(runUnc.session_dir, `${uByNode.get("docs")!.instance_id}.config.json`));
	fUncertain.onTabClose.set(uByNode.get("build")!.tab_id!, () => uBuild.shutdown("quit"));
	await uBuild.start(); await uReview.start(); await uDocs.start();
	await uBuild.beforeStart(); await uBuild.complete({ status: "success", summary: "b1", detail: "b1" });
	await deliver(uBuild, uReview);
	await uReview.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 1")] } });
	await deliver(uReview, uBuild);
	await uBuild.complete({ status: "success", summary: "b2", detail: "b2" });
	await deliver(uBuild, uReview);
	await uReview.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 2")] } });

	// Simulate detached original session without outcome before escalation close.
	atomicJson(join(runUnc.session_dir, `${uByNode.get("build")!.instance_id}.detached.json`), {
		task_id: runUnc.task_id,
		token: runUnc.token,
		reason: "new",
		detached_at: new Date().toISOString(),
		outcome_recorded: false,
	});
	const uncStatus = await fUncertain.service.statusWithCleanup(runUnc.task_id);
	assert.equal(uncStatus.escalation?.phase, "uncertain");
	assert.equal(uncStatus.outcome.state, "needs_attention");
	assert.equal(existsSync(join(runUnc.session_dir, "a1-build-fallback.ready.json")), false);
	await uDocs.beforeStart();
	assert.equal(fUncertain.service.status(runUnc.task_id).agents.find(a => a.node_id === "docs")?.ownership_status, "held_uncertain");

	// 3. Interruption around fallback admission: unclaimed redelivery vs claimed non-replay
	const fRec = serviceFixture(t, ["implementer", "reviewer", "stronger", "docwriter"]);
	writeStrongerPersona(fRec.cwd);
	const runRec = await fRec.service.generate({
		topology: "graph",
		task: "Recovery of interrupted fallback admission",
		project_cwd: fRec.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
			{ node_id: "docs", persona: "docwriter", write_paths: ["src/**"], sub_task: "Docs" },
		],
	}, model);
	const rByNode = new Map(runRec.pane_manifest.map(e => [e.node_id, e]));
	const rBuild = workerFromConfig(t, join(runRec.session_dir, `${rByNode.get("build")!.instance_id}.config.json`));
	const rReview = workerFromConfig(t, join(runRec.session_dir, `${rByNode.get("review")!.instance_id}.config.json`));
	const rDocs = workerFromConfig(t, join(runRec.session_dir, `${rByNode.get("docs")!.instance_id}.config.json`));
	fRec.onTabClose.set(rByNode.get("build")!.tab_id!, () => rBuild.shutdown("quit"));
	await rBuild.start(); await rReview.start(); await rDocs.start();
	await rBuild.beforeStart(); await rBuild.complete({ status: "success", summary: "b1", detail: "b1" });
	await deliver(rBuild, rReview);
	await rReview.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 1")] } });
	await deliver(rReview, rBuild);
	await rBuild.complete({ status: "success", summary: "b2", detail: "b2" });
	await deliver(rBuild, rReview);
	await rReview.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 2")] } });

	await fRec.service.statusWithCleanup(runRec.task_id);
	const rOffer = readJson<{ handoff_id: string }>(handoffOfferPath(runRec.session_dir, "a1-build-fallback.3", rByNode.get("review")!.instance_id));

	// Inspect and retry unclaimed fallback handoff: re-sends exact handoff_id without double charging budget.
	const inspectUnclaimed = await fRec.service.recover(runRec.task_id, { action: "inspect" });
	const escEdge = inspectUnclaimed.assessments.find(a => a.destination.attempt_id === "a1-build-fallback.3");
	assert.equal(escEdge?.verdict, "retry_delivery");
	let wakes = 0;
	const retried = await fRec.service.recover(runRec.task_id, { action: "retry_delivery", agent: "build" }, {
		senderSession: "session-dispatcher",
		wake: async () => { wakes++; },
	});
	assert.equal(wakes, 1);
	assert.equal(retried.delivery?.handoff_id, rOffer.handoff_id);
	assert.equal(reviewBudgetSummary(runRec.session_dir, runRec.task_id, runRec.review_plan!).committed_fallback_attempts, 2);

	// Once fallback claims and vanishes before saving result, recovery refuses replay and ownership stays held!
	const fbRec = workerFromConfig(t, join(runRec.session_dir, "a1-build-fallback.config.json"), strongerWorkerOverrides);
	await fbRec.start();
	await fbRec.deliverFollowUps();
	assert.equal(existsSync(handoffClaimPath(runRec.session_dir, "a1-build-fallback.3", rByNode.get("review")!.instance_id)), true);
	fbRec.vanish();

	const afterClaimRetry = await fRec.service.recover(runRec.task_id, { action: "retry_delivery", agent: "build" }, {
		senderSession: "session-dispatcher",
		wake: async () => { wakes++; },
	});
	assert.equal(wakes, 1);
	assert.ok(afterClaimRetry.refused);
	const crashStatus = fRec.service.status(runRec.task_id);
	assert.equal(crashStatus.outcome.state, "needs_attention");
	await rDocs.beforeStart();
	assert.equal(fRec.service.status(runRec.task_id).agents.find(a => a.node_id === "docs")?.ownership_status, "held_uncertain");
});

test("interrupted escalation during fencing_original or launching before ready file surfaces as needs_attention without starting a second writer", async t => {
	for (const interruptedPhase of ["fencing_original", "launching"] as const) {
		const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "docwriter"]);
		writeStrongerPersona(f.cwd);
		const run = await f.service.generate({
			topology: "graph",
			task: `Interrupted escalation at ${interruptedPhase}`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "Build" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					sub_task: "Review",
					decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
				},
				{ node_id: "docs", persona: "docwriter", write_paths: ["src/**"], sub_task: "Docs" },
			],
		}, model);
		const byNode = new Map(run.pane_manifest.map(e => [e.node_id, e]));
		const build = workerFromConfig(t, join(run.session_dir, `${byNode.get("build")!.instance_id}.config.json`));
		const review = workerFromConfig(t, join(run.session_dir, `${byNode.get("review")!.instance_id}.config.json`));
		const docs = workerFromConfig(t, join(run.session_dir, `${byNode.get("docs")!.instance_id}.config.json`));
		await build.start(); await review.start(); await docs.start();
		await build.beforeStart(); await build.complete({ status: "success", summary: "b1", detail: "b1" });
		await deliver(build, review);
		await review.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 1")] } });
		await deliver(review, build);
		await build.complete({ status: "success", summary: "b2", detail: "b2" });
		await deliver(build, review);
		await review.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix 2")] } });

		const loop = run.review_plan!.loops[0]!;
		updateEscalation(run.session_dir, run.task_id, loop, () => ({ phase: interruptedPhase }));
		assert.equal(existsSync(join(run.session_dir, "a1-build-fallback.ready.json")), false);

		// Passive status immediately surfaces uncertainty as needs_attention and holds overlapping ownership.
		const passive = f.service.status(run.task_id);
		assert.equal(passive.escalation?.phase, "uncertain", `${interruptedPhase} passive escalation`);
		assert.equal(passive.outcome.state, "needs_attention", `${interruptedPhase} passive outcome`);
		assert.equal(passive.agents.find(a => a.node_id === "docs")?.ownership_status, "held_uncertain");

		// statusWithCleanup transitions durable escalation phase to uncertain and never starts a fallback writer.
		const cleaned = await f.service.statusWithCleanup(run.task_id);
		assert.equal(cleaned.escalation?.phase, "uncertain");
		assert.equal(cleaned.outcome.state, "needs_attention");
		assert.equal(cleaned.agents.find(a => a.node_id === "docs")?.ownership_status, "held_uncertain");
		assert.equal(readEscalation(run.session_dir, run.task_id, loop)?.phase, "uncertain");
		assert.equal(existsSync(join(run.session_dir, "a1-build-fallback.config.json")), false);
		assert.equal(existsSync(join(run.session_dir, "a1-build-fallback.ready.json")), false);
		assert.equal(reviewBudgetSummary(run.session_dir, run.task_id, run.review_plan!).committed_fallback_attempts, 2);

		await docs.beforeStart();
		assert.equal(docs.aborts > 0, true);
		let wakes = 0;
		const rec = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "build" }, {
			senderSession: "session-dispatcher",
			wake: async () => { wakes++; },
		});
		assert.equal(wakes, 0);
		assert.ok(rec.refused);
	}
});

test("closed risk lane in Direct run blocks fallback approval without waiving checks or inheriting approval; unit-level rejection routing and lane evaluation enforce fresh approval", async t => {
	// 1. Direct-run closed-lane + required_checks: rejection at loop_limit starts fallback with no extra confirmation,
	//    and fallback reviewer approval cannot bypass closed lane or missing checks.
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "reporter"]);
	writeStrongerPersona(f.cwd);
	mkdirSync(join(f.cwd, "auth"), { recursive: true });
	writeFileSync(join(f.cwd, "auth", "token.ts"), "export const secret = 1;\n");
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		lanes: { contained: ["src/**"], closed: ["auth/**"] },
	}));

	const run = await f.service.generate({
		topology: "graph",
		task: "Closed risk lane on fallback review attempt",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", required_checks: ["tests"], sub_task: "Update auth token" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				required_checks: ["audit"],
				sub_task: "Review auth token",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
			{ node_id: "publish", persona: "reporter", depends_on: ["review"], sub_task: "Publish" },
		],
	}, model);
	const byNode = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const build = workerFromConfig(t, join(run.session_dir, `${byNode.get("build")!.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${byNode.get("review")!.instance_id}.config.json`));
	const pub = workerFromConfig(t, join(run.session_dir, `${byNode.get("publish")!.instance_id}.config.json`));
	f.onTabClose.set(byNode.get("build")!.tab_id!, () => build.shutdown("quit"));
	await build.start(); await review.start(); await pub.start();

	await build.beforeStart();
	writeFileSync(join(f.cwd, "auth", "token.ts"), "export const secret = 2;\n");
	await build.verify({ action: "start", check_id: "tests" });
	await build.verify({ action: "finish", check_id: "tests", result: "pass" });
	await build.complete({ status: "success", summary: "b1 closed edit", detail: "b1" });
	await deliver(build, review);
	await review.verify({ action: "start", check_id: "audit" });
	await review.verify({ action: "finish", check_id: "audit", result: "pass" });
	await review.complete({ status: "success", summary: "r1 reject", detail: "r1", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix auth 1")] } });
	await deliver(review, build);
	await build.verify({ action: "start", check_id: "tests" });
	await build.verify({ action: "finish", check_id: "tests", result: "pass" });
	await build.complete({ status: "success", summary: "b2", detail: "b2" });
	await deliver(build, review);
	await review.verify({ action: "start", check_id: "audit" });
	await review.verify({ action: "finish", check_id: "audit", result: "pass" });
	await review.complete({ status: "success", summary: "r2 reject at loop_limit", detail: "r2", outputs: { verdict: "changes_requested", findings: [blockerFinding("Fix auth 2")] } });

	const postLaunch = await f.service.statusWithCleanup(run.task_id);
	assert.equal(postLaunch.escalation?.phase, "launching");
	const fb = workerFromConfig(t, join(run.session_dir, "a1-build-fallback.config.json"), strongerWorkerOverrides);
	await fb.start();
	await fb.deliverFollowUps();
	await fb.verify({ action: "start", check_id: "tests" });
	await fb.verify({ action: "finish", check_id: "tests", result: "pass" });
	await fb.complete({ status: "success", summary: "fb fixed auth", detail: "fb" });
	await deliver(fb, review);
	await review.verify({ action: "start", check_id: "audit" });
	await review.verify({ action: "finish", check_id: "audit", result: "pass" });

	// Closed-lane approval in Direct run (not intervention-enabled) settles blocked rather than waiving closed lane.
	const blockedClose = await review.complete({
		status: "success",
		summary: "Try approving closed-lane fallback change",
		detail: "clean",
		outputs: { verdict: "approve", findings: [] },
	}) as { details?: { status?: string }; content: Array<{ text: string }> };
	assert.equal(blockedClose.details?.status, "blocked");
	assert.match(blockedClose.content[0].text, /closed risk lane/i);
	const finalStatus = f.service.status(run.task_id);
	assert.equal(finalStatus.agents.find(a => a.node_id === "review")?.execution, "blocked");
	assert.equal(finalStatus.agents.find(a => a.node_id === "publish")?.execution, "blocked");

	// 2. Existing supported seams:
	//    (a) A human-bound rejection with a Blocker finding at loop_limit triggers fallback routing & commit.
	const loop = run.review_plan!.loops[0]!;
	const humanBoundRejection = {
		agent_name: "reviewer",
		status: "success" as const,
		summary: "Human requested revision",
		detail: "Human revision guidance (dir_1): Harden token check\n\nReviewer detail:\nAuth guard still weak",
		outputs: { verdict: "changes_requested", findings: [blockerFinding("Auth guard still weak")] },
	};
	assert.equal(reviewVerdict(loop, humanBoundRejection), "reject");
	const capDir = join(f.root, "human-seam-cap");
	mkdirSync(capDir, { recursive: true });
	const escCommit = await commitEscalation(capDir, run.task_id, run.review_plan!, loop, loop.max_revisions + 1, "h-human-1", false);
	assert.ok(escCommit.record);
	assert.deepEqual(
		reviewRoutes(
			capDir,
			{ run_id: run.task_id, node_id: "review", persona_name: "reviewer", instance_id: loop.reviewer, attempt_id: `${loop.reviewer}.${loop.max_revisions + 1}` },
			run.review_plan!,
			humanBoundRejection,
			[byNode.get("publish")!.instance_id],
		),
		[{ instance: loop.fallback!.instance_id!, attempt: 3 }],
	);

	//    (b) On the fallback reviewer attempt (attempt 3), evaluateDecisionApprovalRiskLane requires fresh
	//        human approval (cannot inherit attempt 1/2 approval) and never waives fallback/reviewer required checks.
	const intervention = {
		choices: [
			{ choice_id: "ship", label: "Approve", route: "approve" as const },
			{ choice_id: "revise", label: "Revise", route: "reject" as const },
		],
	};
	const upstreamContracts = {
		[loop.target]: { required_checks: ["tests"] },
		[loop.reviewer]: { required_checks: ["audit"] },
	};
	const commonLaneParams = {
		sessionDir: run.session_dir,
		runId: run.task_id,
		projectCwd: f.cwd,
		lanes: run.lanes!,
		reviewPlan: run.review_plan,
		loopMembers: loop.members,
		reviewerInstance: loop.reviewer,
		nodeId: "review",
		instanceId: loop.reviewer,
		attempt: 3,
		factoryManaged: true,
		intervention,
		requiredChecks: ["audit"],
		upstreamContracts,
	};
	// Without fresh human approval on attempt 3 -> needs_human (no inherited approval).
	const noInheritedApproval = evaluateDecisionApprovalRiskLane({ ...commonLaneParams, decisionApprovedByHuman: false });
	assert.equal(noInheritedApproval.outcome, "needs_human");

	// Fresh human approval on attempt 3 still cannot waive missing/stale required checks on fallback builder!
	rmSync(join(run.session_dir, "a1-build-fallback.3.verification.json"), { force: true });
	const noWaivedChecks = evaluateDecisionApprovalRiskLane({ ...commonLaneParams, decisionApprovedByHuman: true });
	assert.equal(noWaivedChecks.outcome, "check_blockers");
	if (noWaivedChecks.outcome === "check_blockers") {
		assert.match(noWaivedChecks.message, /tests.*a1-build-fallback/i);
	}
});
