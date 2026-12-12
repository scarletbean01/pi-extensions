import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { buildMarkdownReport, formatReportDigest, formatRunOutcome } from "./reporting.ts";
import { escalationPath, readEscalation, reviewBudgetSummary, revisionCapacity } from "./review-loop.ts";
import { lockHeld, readJson, type WorkerConfig } from "./session-store.ts";
import { model, notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

type Fixture = ReturnType<typeof serviceFixture>;
type Worker = ReturnType<typeof workerFromConfig>;

const strongerOverrides = {
	model: { provider: "test-provider", id: "stronger-model" },
	tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
};

const deliver = (sender: Worker, recipient: Worker) => recipient.beforeStart(notification(sender, recipient));

const blocker = (summary: string) => ({
	severity: "blocker" as const, summary, requirement: "Must satisfy spec", evidence: "Observed failure", resolution: "Fix it",
});

function writeStronger(f: Fixture) {
	writeFileSync(join(f.cwd, ".pi", "agents", "stronger.md"), [
		"---", "name: stronger", "description: Strong fallback builder",
		"model: test-provider/stronger-model", "thinking: high", "tools: read, bash, edit, write", "---",
		"Inspect current work carefully and fix verified issues.", "",
	].join("\n"));
}

/** One escalating loop (esc-build -> esc-review, one ordinary revision) beside an ordinary loop (ord-build -> ord-review). */
async function mixedRun(t: Parameters<typeof serviceFixture>[0], options: { cap: number; ordinaryRevisions: number; name: string }) {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "auditor", "reporter"]);
	writeStronger(f);
	const run = await f.service.generate({
		topology: "graph",
		task: options.name,
		project_cwd: f.cwd,
		cleanup: "manual",
		max_total_attempts: options.cap,
		agents: [
			{ node_id: "esc-build", persona: "implementer", sub_task: "Build the escalating part" },
			{
				node_id: "esc-review", persona: "reviewer", depends_on: ["esc-build"], sub_task: "Review the escalating part",
				decision: { on_reject: "esc-build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
			{ node_id: "ord-build", persona: "auditor", sub_task: "Build the ordinary part" },
			{
				node_id: "ord-review", persona: "reporter", depends_on: ["ord-build"], sub_task: "Review the ordinary part",
				decision: { on_reject: "ord-build", max_revisions: options.ordinaryRevisions },
			},
		],
	}, model);
	const workers = new Map<string, Worker>();
	const entries = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	for (const [node, entry] of entries) {
		const w = workerFromConfig(t, join(run.session_dir, `${entry.instance_id}.config.json`));
		f.onTabClose.set(entry.tab_id!, () => w.shutdown("quit"));
		await w.start();
		workers.set(node, w);
	}
	const plan = run.review_plan!;
	const loopOf = (reviewNode: string) => plan.loops.find(l => l.reviewer === entries.get(reviewNode)!.instance_id)!;
	const budget = () => reviewBudgetSummary(run.session_dir, run.task_id, plan);
	return { f, run, plan, entries, workers, esc: loopOf("esc-review"), ord: loopOf("ord-review"), budget };
}

const reject = (w: Worker, summary: string) => w.complete({
	status: "success", summary, detail: summary, outputs: { verdict: "changes_requested", findings: [blocker(summary)] },
});
const ordinaryReject = (w: Worker, summary: string) => w.complete({ status: "success", summary, detail: summary, outputs: { verdict: "changes_requested" } });

test("a fallback that never acknowledges readiness times out, reports needs_attention, and releases the run lock", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger"], { neverAcknowledgeFallback: true });
	writeStronger(f);
	const run = await f.service.generate({
		topology: "chain",
		task: "Fallback readiness timeout",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(entry => entry.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(entry => entry.node_id === "review")!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`));
	f.onTabClose.set(buildEntry.tab_id!, () => build.shutdown("quit"));
	f.onTabClose.set(reviewEntry.tab_id!, () => review.shutdown("quit"));
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "Build", detail: "Build" });
	await deliver(build, review);
	await reject(review, "Still blocked");
	await deliver(review, build);
	await build.complete({ status: "success", summary: "Revision", detail: "Revision" });
	await deliver(build, review);
	await reject(review, "Still blocked after revision");

	const targetConfigPath = join(run.session_dir, `${buildEntry.instance_id}.config.json`);
	const targetConfig = readJson<WorkerConfig>(targetConfigPath);
	writeFileSync(targetConfigPath, JSON.stringify({ ...targetConfig, ready_timeout_ms: 100 }));
	const startedAt = Date.now();
	const status = await f.service.statusWithCleanup(run.task_id, f.cwd, undefined, AbortSignal.timeout(1_000));

	const escalation = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!);
	assert.equal(escalation?.phase, "uncertain");
	assert.match(escalation?.error ?? "", /Fallback readiness timeout/);
	assert.equal(status.outcome.state, "needs_attention");
	assert.ok(Date.now() - startedAt < 1_000, "fallback readiness deadline must fire promptly");
	assert.equal(lockHeld(join(f.service.store.indexRoot, run.task_id)), false, "run lock is released after uncertain startup is recorded");
});

test("a competing ordinary loop cannot consume the protected pair; budget exhaustion before loop_limit reports run_budget and launches no fallback", async t => {
	const x = await mixedRun(t, { cap: 10, ordinaryRevisions: 3, name: "Competing loop vs protected fallback capacity" });
	const w = (n: string) => x.workers.get(n)!;
	assert.deepEqual(
		{ protected: x.budget().protected_fallback_attempts, committed: x.budget().committed_fallback_attempts, available: x.budget().available_attempts },
		{ protected: 2, committed: 0, available: 4 },
	);
	await w("ord-build").beforeStart();
	// The ordinary loop takes every unreserved revision it can (two of its three) and then hits the shared run budget.
	for (let n = 1; n <= 3; n++) {
		await w("ord-build").complete({ status: "success", summary: `ord build ${n}`, detail: "b" });
		await deliver(w("ord-build"), w("ord-review"));
		await ordinaryReject(w("ord-review"), `ord reject ${n}`);
		if (n < 3) await deliver(w("ord-review"), w("ord-build"));
	}
	assert.equal(revisionCapacity(x.run.session_dir, x.run.task_id, x.plan, x.ord, 3).blocked_by, "run_budget");
	assert.equal(x.budget().available_attempts, 0);
	assert.equal(x.budget().protected_fallback_attempts, 2, "the protected pair is still held");

	// The escalating loop cannot reserve its own revision before reaching loop_limit: run_budget, not a fallback.
	await w("esc-build").beforeStart();
	await w("esc-build").complete({ status: "success", summary: "esc build 1", detail: "b" });
	await deliver(w("esc-build"), w("esc-review"));
	await reject(w("esc-review"), "esc reject 1");
	const status = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(readEscalation(x.run.session_dir, x.run.task_id, x.esc), undefined);
	assert.equal(existsSync(escalationPath(x.run.session_dir, x.esc.reviewer)), false);
	assert.equal(existsSync(join(x.run.session_dir, `${x.esc.fallback!.instance_id}.config.json`)), false);
	assert.equal(status.escalation?.phase, "not_needed");
	assert.equal(status.escalation?.started_attempts, 0);
	assert.equal(status.escalation?.committed_attempts, 0);
	assert.equal(status.agents.find(a => a.node_id === "esc-review")?.finalized, true);
	assert.match(JSON.stringify(status.agents.filter(a => a.node_id.startsWith("esc-"))), /Run attempt budget exhausted/);
});

test("a valid rejection at loop_limit gets the full fallback pass while a competing loop holds only unreserved capacity", async t => {
	const x = await mixedRun(t, { cap: 10, ordinaryRevisions: 3, name: "Fallback pass beside a competing loop" });
	const w = (n: string) => x.workers.get(n)!;
	// Ordinary loop revises once, then approves: 4 initial + 2 = 6 reserved.
	await w("ord-build").beforeStart();
	await w("ord-build").complete({ status: "success", summary: "ord build 1", detail: "b" });
	await deliver(w("ord-build"), w("ord-review"));
	await ordinaryReject(w("ord-review"), "ord reject 1");
	await deliver(w("ord-review"), w("ord-build"));
	await w("ord-build").complete({ status: "success", summary: "ord build 2", detail: "b" });
	await deliver(w("ord-build"), w("ord-review"));
	await w("ord-review").complete({ status: "success", summary: "ord approve", detail: "ok", outputs: { verdict: "approve" } });
	// The escalating loop spends its one revision (8 reserved); the competitor can no longer fit even one more revision.
	await w("esc-build").beforeStart();
	await w("esc-build").complete({ status: "success", summary: "esc build 1", detail: "b" });
	await deliver(w("esc-build"), w("esc-review"));
	await reject(w("esc-review"), "esc reject 1");
	await deliver(w("esc-review"), w("esc-build"));
	await w("esc-build").complete({ status: "success", summary: "esc build 2", detail: "b" });
	await deliver(w("esc-build"), w("esc-review"));
	assert.equal(revisionCapacity(x.run.session_dir, x.run.task_id, x.plan, x.ord, 2).blocked_by, "run_budget");
	await reject(w("esc-review"), "esc reject 2 at loop_limit");

	const esc = readEscalation(x.run.session_dir, x.run.task_id, x.esc);
	assert.equal(esc?.phase, "committed");
	assert.equal(x.budget().committed_fallback_attempts, 2);
	assert.equal(x.budget().protected_fallback_attempts, 0);
	const committed = x.f.service.status(x.run.task_id);
	assert.equal(committed.escalation?.committed_attempts, 2);
	assert.equal(committed.escalation?.reserved_attempts, 0);
	assert.equal(committed.escalation?.started_attempts, 0, "committed capacity is not an Attempt that started");

	await x.f.service.statusWithCleanup(x.run.task_id);
	const fb = workerFromConfig(t, join(x.run.session_dir, `${x.esc.fallback!.instance_id}.config.json`), strongerOverrides);
	await fb.start();
	await fb.deliverFollowUps();
	await fb.complete({ status: "success", summary: "fallback fix", detail: "fixed" });
	await deliver(fb, w("esc-review"));
	await w("esc-review").complete({ status: "success", summary: "fallback approved", detail: "ok", outputs: { verdict: "approve", findings: [] } });
	const done = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(done.escalation?.phase, "completed");
	assert.equal(done.escalation?.started_attempts, 2);
	assert.equal(done.escalation?.committed_attempts, 2);
});

test("ordinary approval durably rules out escalation and releases the unused reserve to another loop; status and reports separate released capacity from Attempts", async t => {
	const x = await mixedRun(t, { cap: 10, ordinaryRevisions: 3, name: "Approval releases fallback reserve" });
	const w = (n: string) => x.workers.get(n)!;
	assert.equal(x.budget().protected_fallback_attempts, 2);
	await w("esc-build").beforeStart();
	await w("esc-build").complete({ status: "success", summary: "esc build 1", detail: "b" });
	await deliver(w("esc-build"), w("esc-review"));
	await w("esc-review").complete({ status: "success", summary: "approved", detail: "ok", outputs: { verdict: "approve", findings: [] } });
	assert.equal(x.budget().protected_fallback_attempts, 0);
	assert.equal(x.budget().available_attempts, 6);
	const released = x.f.service.status(x.run.task_id);
	assert.equal(released.escalation?.phase, "not_needed");
	assert.equal(released.escalation?.released_attempts, 2);
	assert.equal(released.escalation?.reserved_attempts, 0);
	assert.equal(released.escalation?.committed_attempts, 0);
	assert.equal(released.escalation?.started_attempts, 0);

	// The ordinary loop can now use all three revisions, which the protected pair would otherwise have blocked.
	await w("ord-build").beforeStart();
	for (let n = 1; n <= 4; n++) {
		await w("ord-build").complete({ status: "success", summary: `ord build ${n}`, detail: "b" });
		await deliver(w("ord-build"), w("ord-review"));
		if (n < 4) { await ordinaryReject(w("ord-review"), `ord reject ${n}`); await deliver(w("ord-review"), w("ord-build")); }
	}
	assert.equal(x.budget().reserved_attempts, 10);
	await w("ord-review").complete({ status: "success", summary: "ord approve", detail: "ok", outputs: { verdict: "approve" } });
	assert.equal(existsSync(escalationPath(x.run.session_dir, x.esc.reviewer)), false);
	assert.equal(existsSync(join(x.run.session_dir, `${x.esc.fallback!.instance_id}.config.json`)), false);

	const final = await x.f.service.statusWithCleanup(x.run.task_id);
	const report = await x.f.service.report(x.run.task_id, undefined, true, buildMarkdownReport);
	const digest = formatReportDigest(report.results, { runOutcome: formatRunOutcome(final.outcome, final.agents, final.escalation), escalation: final.escalation });
	assert.match(digest, /phase=not_needed/);
	assert.match(digest, /0 started \(capacity: 0 committed, 0 reserved, 2 released\)/);
});
