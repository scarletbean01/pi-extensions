/**
 * Ticket 10: A different persona takes over after the ladder.
 * Drives Direct runs through the real Bootstrap service, real workers, and fake Host.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { renderGraph } from "./graph-view.ts";
import { handoffClaimPath, handoffOfferPath } from "./handoff.ts";
import { advanceModelLadders } from "./ladder-runner.ts";
import { readLadderFinal } from "./ladder-state.ts";
import { inspectRun } from "./recovery.ts";
import { buildMarkdownReport, formatEscalationStatus, formatPlan, formatReportDigest } from "./reporting.ts";
import { ESCALATION_LADDER_VERSION, readEscalation, readFinalization, reserveRevision, reviewBudgetSummary } from "./review-loop.ts";
import { atomicJson, completionRecord, parseWorkerConfig, readJson, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
import { readNodeSuccessions } from "./succession-store.ts";
import { model, notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const DEAD_PID = 2 ** 22 + 65432;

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

function blocker(summary: string) {
	return {
		severity: "blocker" as const,
		summary,
		requirement: "Must satisfy spec",
		evidence: "Observed failure",
		resolution: "Fix it",
	};
}

const reject = (w: ReturnType<typeof workerFromConfig>, summary: string) => w.complete({
	status: "success",
	summary,
	detail: summary,
	outputs: { verdict: "changes_requested", findings: [blocker(summary)] },
});

const approve = (w: ReturnType<typeof workerFromConfig>, summary: string) => w.complete({
	status: "success",
	summary,
	detail: summary,
	outputs: { verdict: "approve", findings: [] },
});

function escalationFailureWake(sessionDir: string, token: string, sourceInstance: string, destAttemptId: string, esc: { handoff_id: string }) {
	const offerPath = join(sessionDir, `${destAttemptId}.from-${sourceInstance}.handoff-offer.json`);
	assert.ok(existsSync(offerPath), `expected escalation offer at ${offerPath}`);
	const offer = readJson<{ input_digest: string }>(offerPath);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: "dispatcher" },
			content: [
				`bootstrap-handoff:${token}:${sourceInstance}`,
				`handoff-id: ${esc.handoff_id}`,
				`input-digest: ${offer.input_digest}`,
				`destination: ${destAttemptId}`,
			].join("\n"),
		},
	};
}

function successionWake(sessionDir: string, token: string, prevInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }) {
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${prevInstanceId}` },
			content: [
				`bootstrap-handoff:${token}:${prevInstanceId}`,
				`handoff-id: ${record.handoff_id}`,
				`input-digest: ${record.input_digest}`,
				`destination: ${succAttemptId}`,
			].join("\n"),
		},
	};
}

function fallbackRejectionWake(token: string, reviewerInstance: string, fbAttemptId: string, esc: { handoff_id: string }, sessionDir: string) {
	const offerPath = join(sessionDir, `${fbAttemptId}.from-${reviewerInstance}.handoff-offer.json`);
	assert.ok(existsSync(offerPath), `expected fallback rejection offer at ${offerPath}`);
	const offer = readJson<{ input_digest: string }>(offerPath);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${reviewerInstance}` },
			content: [
				`bootstrap-handoff:${token}:${reviewerInstance}`,
				`handoff-id: ${esc.handoff_id}`,
				`input-digest: ${offer.input_digest}`,
				`destination: ${fbAttemptId}`,
			].join("\n"),
		},
	};
}

test("planning: fallback limits, explicit cap for fallback ladder, and dry-run/graph display", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder", "mid", "ord-b", "ord-r"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x2"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a x2, test-provider/fb-b"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "mid", ["model: test-provider/mid"]);
	writePersona(f.cwd, "ord-b", ["model: test-provider/ord"]);
	writePersona(f.cwd, "ord-r", ["model: test-provider/ord"]);

	// Structured-review limit still applies.
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "No structured review",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "build" },
				{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build", fallback: { persona: "fb-ladder" } } },
			],
		}, model),
		/decision\.structured_review: true/i,
	);

	// Two-agent loop limit still applies.
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Three-agent loop",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "build" },
				{ node_id: "mid", persona: "mid", sub_task: "middle" },
				{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } } },
			],
		}, model),
		/two-agent loop/i,
	);

	// One-per-run limit still applies.
	assert.throws(
		() => f.service.plan({
			topology: "graph",
			task: "Two fallbacks",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "b1", persona: "builder-l", sub_task: "b1" },
				{ node_id: "r1", persona: "reviewer", depends_on: ["b1"], sub_task: "r1", decision: { on_reject: "b1", structured_review: true, fallback: { persona: "fb-ladder" } } },
				{ node_id: "b2", persona: "ord-b", sub_task: "b2" },
				{ node_id: "r2", persona: "ord-r", depends_on: ["b2"], sub_task: "r2", decision: { on_reject: "b2", structured_review: true, fallback: { persona: "fb-ladder" } } },
			],
		}, model),
		/at most one escalating loop/i,
	);

	// Explicit cap unable to cover builder full tries (2 -> max_revisions=1) + fallback ladder tries (3 -> 6 attempts) is rejected.
	// Minimum = 2 (initial) + 1*2 (builder revision) + 3*2 (fallback pairs) = 10.
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Too low cap",
			project_cwd: f.cwd,
			max_total_attempts: 9,
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "build" },
				{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } } },
			],
		}, model),
		/cannot cover initial attempts, loop revisions, and the fallback attempts \(10 required\)/i,
	);

	// Exact minimum cap (10) succeeds and dry-run / plan graph display the fallback persona and its rungs.
	const preview = f.service.plan({
		topology: "chain",
		task: "Exact cap preview",
		project_cwd: f.cwd,
		max_total_attempts: 10,
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "build" },
			{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } } },
		],
	}, model);
	assert.equal(preview.worst_case_attempts, 10);
	assert.equal(preview.max_total_attempts, 10);
	assert.deepEqual(preview.agents[1]!.decision?.fallback?.model_ladder, [
		{ model: "test-provider/fb-a", tries: 2 },
		{ model: "test-provider/fb-b", tries: 1 },
	]);
	const formatted = formatPlan(preview, 120);
	assert.match(formatted, /fallback: persona fb-ladder \(model_ladder: 1\. test-provider\/fb-a .* x2, 2\. test-provider\/fb-b .* x1\)/);
	assert.match(formatted, /fallback fb-ladder \(test-provider\/fb-a x2, test-provider\/fb-b x1\)/);
	// Narrow graph layout still keeps node names intact.
	const narrow = renderGraph({
		mode: "plan",
		topology: "chain",
		fallbackSummary: "fallback fb-ladder (test-provider/fb-a x2, test-provider/fb-b x1)",
		nodes: [
			{ id: "build", inboundEdges: [] },
			{ id: "review", inboundEdges: ["build"] },
		],
	}, 40);
	assert.match(narrow, /build/);
	assert.match(narrow, /review/);
});

test("builder ladder exhausted by rejection hands off to fallback once (v2 escalation)", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-single"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x2"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Reject-exhausted ladder fallback",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build feature" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review feature",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-single" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => {
		await build.shutdown("quit");
		markReadyExited(run.session_dir, buildEntry.instance_id);
	});
	f.onTabClose.set(reviewEntry.tab_id!, async () => {
		await review.shutdown("quit");
		markReadyExited(run.session_dir, reviewEntry.instance_id);
	});
	await build.start();
	await review.start();

	// Attempt 1 fails (no review ran).
	await build.beforeStart();
	await build.complete({ status: "failure", summary: "first cheap failure", detail: "boom" });
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);

	const succ1 = readNodeSuccessions(run.session_dir, run.task_id, buildEntry.instance_id)[0]!;
	const build2 = workerFromConfig(t, join(run.session_dir, `${succ1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(succ1.tab_id!, async () => {
		await build2.shutdown("quit");
		markReadyExited(run.session_dir, succ1.successor_instance_id);
	});
	await build2.start();
	await build2.beforeStart(successionWake(run.session_dir, run.token, buildEntry.instance_id, succ1.successor_attempt_id, succ1));
	await build2.complete({ status: "success", summary: "try 2 built", detail: "ready" });

	// Reviewer runs review 1 on builder attempt 2 and rejects — builder ladder is now exhausted at trigger_attempt = 1!
	await review.beforeStart(notification(build2, review));
	await reject(review, "missing validation");

	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(esc.version, ESCALATION_LADDER_VERSION);
	assert.equal(esc.trigger_kind, "rejection");
	assert.equal(esc.trigger_attempt, 1);
	assert.equal(esc.fallback_attempt, 2);
	assert.equal(readLadderFinal(run.session_dir, run.task_id, buildEntry.instance_id)?.final_outcome, "exhausted");

	// Dispatcher launches fallback worker.
	await f.service.statusWithCleanup(run.task_id);
	const fbEsc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(fbEsc.phase, "launching");
	const fb = workerFromConfig(t, join(run.session_dir, `${fbEsc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	f.onTabClose.set(fbEsc.tab_id!, () => fb.shutdown("quit"));
	await fb.start();
	const fbStart = await fb.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbEsc.fallback_instance_id}.2`, fbEsc, run.session_dir));
	assert.match(String(fbStart?.message?.content ?? ""), /FALLBACK REVISION ASSIGNMENT/);
	assert.match(String(fbStart?.message?.content ?? ""), /missing validation/);
	await fb.complete({ status: "success", summary: "fixed by fallback", detail: "all good" });

	// Reviewer approves fallback attempt 2 as review 2.
	await review.beforeStart(notification(fb, review));
	await approve(review, "approved fallback work");

	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
	assert.equal(st.escalation?.trigger_kind, "rejection");
	assert.equal(st.escalation?.fallback_persona, "fb-single");
	assert.match(formatEscalationStatus(st.escalation) ?? "", /fb-single/);
	assert.match(formatReportDigest(st.results, { escalation: st.escalation }), /fb-single/);
});

test("builder ladder exhausted by failure (no review) triggers fallback from committed escalation record", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-single"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x2"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Failure-exhausted ladder fallback",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build feature" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review feature",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-single" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => {
		await build.shutdown("quit");
		markReadyExited(run.session_dir, buildEntry.instance_id);
	});
	f.onTabClose.set(reviewEntry.tab_id!, async () => {
		await review.shutdown("quit");
		markReadyExited(run.session_dir, reviewEntry.instance_id);
	});
	await build.start();
	await review.start();

	// Both builder tries fail — no review has ever run!
	await build.beforeStart();
	await build.complete({ status: "failure", summary: "cheap fail 1", detail: "err1" });
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);

	const succ1 = readNodeSuccessions(run.session_dir, run.task_id, buildEntry.instance_id)[0]!;
	const build2 = workerFromConfig(t, join(run.session_dir, `${succ1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(succ1.tab_id!, async () => {
		await build2.shutdown("quit");
		markReadyExited(run.session_dir, succ1.successor_instance_id);
	});
	await build2.start();
	await build2.beforeStart(successionWake(run.session_dir, run.token, buildEntry.instance_id, succ1.successor_attempt_id, succ1));
	await build2.complete({ status: "failure", summary: "cheap fail 2", detail: "err2" });

	// Dispatcher commits failure escalation with trigger_attempt = 0, fallback_attempt = 1.
	await advanceModelLadders(run);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(esc.version, ESCALATION_LADDER_VERSION);
	assert.equal(esc.trigger_kind, "failure");
	assert.equal(esc.trigger_attempt, 0);
	assert.equal(esc.fallback_attempt, 1);

	await f.service.statusWithCleanup(run.task_id);
	const fbEsc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(fbEsc.phase, "launching");
	const fb = workerFromConfig(t, join(run.session_dir, `${fbEsc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	f.onTabClose.set(fbEsc.tab_id!, () => fb.shutdown("quit"));
	await fb.start();
	const fbStart = await fb.beforeStart(escalationFailureWake(run.session_dir, run.token, fbEsc.trigger_instance_id!, `${fbEsc.fallback_instance_id}.1`, fbEsc));
	const fbPrompt = String(fbStart?.message?.content ?? "");
	assert.match(fbPrompt, /FALLBACK ASSIGNMENT/);
	assert.match(fbPrompt, /Earlier changes remain in the checkout/);
	assert.match(fbPrompt, /cheap fail 1/);
	assert.match(fbPrompt, /cheap fail 2/);
	await fb.complete({ status: "success", summary: "fallback fixed after builder failures", detail: "done" });

	// Reviewer receives fallback attempt 1 as review 1 and approves!
	await review.beforeStart(notification(fb, review));
	await approve(review, "looks great");
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
	assert.equal(st.escalation?.trigger_kind, "failure");
});

test("builder ladder ended unreachable triggers fallback with trigger_kind=unreachable", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-single"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/down x3"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Unreachable ladder fallback",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build feature" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review feature",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-single" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/down"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, () => build.shutdown("quit"));
	f.onTabClose.set(reviewEntry.tab_id!, () => review.shutdown("quit"));
	await build.start();
	await review.start();
	await build.beforeStart();
	// Simulate provider connection error on worker turn end (error.json + non-working progress + exited PID).
	atomicJson(join(run.session_dir, `${buildEntry.instance_id}.1.error.json`), {
		error: "Connection refused",
		model_failure_cause: "connection",
	});
	const bProgFile = join(run.session_dir, `${buildEntry.instance_id}.progress.json`);
	if (existsSync(bProgFile)) atomicJson(bProgFile, { ...readJson<Record<string, unknown>>(bProgFile), state: "failed" });
	await build.shutdown("quit");
	markLeaseExited(f.cwd, run.session_dir, buildEntry.instance_id);
	markReadyExited(run.session_dir, buildEntry.instance_id);

	await advanceModelLadders(run);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(esc.version, ESCALATION_LADDER_VERSION);
	assert.equal(esc.trigger_kind, "unreachable");
	assert.equal(esc.trigger_attempt, 0);
	assert.equal(esc.fallback_attempt, 1);
	const bFinal = readLadderFinal(run.session_dir, run.task_id, buildEntry.instance_id)!;
	assert.equal(bFinal.ended_unreachable, true);
	assert.deepEqual(bFinal.unreachable_models, ["test-provider/down"]);

	await f.service.statusWithCleanup(run.task_id);
	const fbEsc = readEscalation(run.session_dir, run.task_id, loop)!;
	const fb = workerFromConfig(t, join(run.session_dir, `${fbEsc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await fb.start();
	const fbStart = await fb.beforeStart(escalationFailureWake(run.session_dir, run.token, fbEsc.trigger_instance_id!, `${fbEsc.fallback_instance_id}.1`, fbEsc));
	assert.match(String(fbStart?.message?.content ?? ""), /model unreachable/);
	await fb.complete({ status: "success", summary: "fallback recovered from outage", detail: "ok" });
	await review.beforeStart(notification(fb, review));
	await approve(review, "approved");

	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
	assert.equal(st.escalation?.trigger_kind, "unreachable");
});

test("fallback persona with its own ladder climbs failures and rejections, then applies on_exhausted with no second fallback", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a x2, test-provider/fb-b x1"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Fallback ladder climb and exhaustion",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build feature" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review feature",
				decision: { on_reject: "build", structured_review: true, on_exhausted: "needs_attention", fallback: { persona: "fb-ladder" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => {
		await build.shutdown("quit");
		markReadyExited(run.session_dir, buildEntry.instance_id);
	});
	f.onTabClose.set(reviewEntry.tab_id!, async () => {
		await review.shutdown("quit");
		markReadyExited(run.session_dir, reviewEntry.instance_id);
	});
	await build.start();
	await review.start();

	// Builder rejected on try 1 -> escalation commits for fallback ladder (3 tries reserved = 6 attempts).
	await build.beforeStart();
	await build.complete({ status: "success", summary: "weak build", detail: "draft" });
	await review.beforeStart(notification(build, review));
	await reject(review, "builder blocker");

	await f.service.statusWithCleanup(run.task_id);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(esc.fallback_tries, 3);
	const fbRoot = esc.fallback_instance_id;
	const fb1 = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/fb-a"));
	f.onTabClose.set(esc.tab_id!, async () => {
		await fb1.shutdown("quit");
		markReadyExited(run.session_dir, fbRoot);
	});
	await fb1.start();
	await fb1.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.2`, esc, run.session_dir));

	// Fallback try 1 (fb-a) fails -> climbs to try 2 (fb-a)!
	await fb1.complete({ status: "failure", summary: "fb-a fail 1", detail: "oops" });
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);
	const fbSucc1 = readNodeSuccessions(run.session_dir, run.task_id, fbRoot)[0]!;
	assert.equal(fbSucc1.successor_model, "test-provider/fb-a");

	const fb2 = workerFromConfig(t, join(run.session_dir, `${fbSucc1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/fb-a"));
	f.onTabClose.set(fbSucc1.tab_id!, async () => {
		await fb2.shutdown("quit");
		markReadyExited(run.session_dir, fbSucc1.successor_instance_id);
	});
	await fb2.start();
	await fb2.beforeStart(successionWake(run.session_dir, run.token, fbRoot, fbSucc1.successor_attempt_id, fbSucc1));
	await fb2.complete({ status: "success", summary: "fb-a try 2 built", detail: "attempt" });

	// Reviewer rejects fallback try 2 -> fb-a is exhausted (x2), climbs to rung 2 (fb-b)!
	await review.beforeStart(notification(fb2, review));
	await reject(review, "fb-a blocker");
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);
	const fbSucc2 = readNodeSuccessions(run.session_dir, run.task_id, fbRoot)[1]!;
	assert.equal(fbSucc2.successor_model, "test-provider/fb-b");

	const fb3 = workerFromConfig(t, join(run.session_dir, `${fbSucc2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/fb-b"));
	f.onTabClose.set(fbSucc2.tab_id!, () => fb3.shutdown("quit"));
	await fb3.start();
	await fb3.beforeStart(successionWake(run.session_dir, run.token, fbSucc1.successor_instance_id, fbSucc2.successor_attempt_id, fbSucc2));
	await fb3.complete({ status: "success", summary: "fb-b last try", detail: "final" });

	// Reviewer rejects last fallback try -> on_exhausted (needs_attention) applies, NO second fallback!
	await review.beforeStart(notification(fb3, review));
	await reject(review, "still broken after fb-b");
	assert.ok(readFinalization(run.session_dir, run.task_id, loop, loop.reviewer)?.exhausted?.state === "needs_attention");
	assert.equal(readNodeSuccessions(run.session_dir, run.task_id, fbRoot).length, 2);
	assert.equal(readLadderFinal(run.session_dir, run.task_id, fbRoot)?.final_outcome, "exhausted");

	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "needs_attention");
	const reportText = formatReportDigest(st.results, { escalation: st.escalation });
	const md = buildMarkdownReport(st.results, { runId: run.task_id, escalation: st.escalation });
	assert.match(reportText, /fb-ladder/);
	assert.match(reportText, /test-provider\/fb-a x2/);
	assert.match(reportText, /test-provider\/fb-b x1/);
	assert.match(md, /fb-ladder/);
});

test("reserved capacity protects one pair per fallback try from competing loops and releases it on approval", async t => {
	const f = serviceFixture(t, ["esc-b", "esc-r", "fb-ladder", "ord-b", "ord-r"]);
	writePersona(f.cwd, "esc-b", ["models: test-provider/cheap x2"]);
	writePersona(f.cwd, "esc-r", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a x2, test-provider/fb-b"]);
	writePersona(f.cwd, "ord-b", ["model: test-provider/ord"]);
	writePersona(f.cwd, "ord-r", ["model: test-provider/ord"]);

	// esc-loop: 2 initial + 2 (1 builder rev) + 6 (3 fallback pairs) = 10 minimum.
	// ord-loop: 2 initial + 2 (1 ordinary rev) = 4.
	// Explicit cap = 12 => only 2 unreserved attempts (1 ordinary rev) remain? No: 12 - 2 (ord initial) - 2 (esc initial) - 2 (esc rev) - 6 (protected fb) = 0!
	const run = await f.service.generate({
		topology: "graph",
		task: "Reserved fallback ladder pairs",
		project_cwd: f.cwd,
		cleanup: "manual",
		max_total_attempts: 12,
		agents: [
			{ node_id: "esc-build", persona: "esc-b", sub_task: "esc build" },
			{
				node_id: "esc-review", persona: "esc-r", depends_on: ["esc-build"], sub_task: "esc review",
				decision: { on_reject: "esc-build", structured_review: true, fallback: { persona: "fb-ladder" } },
			},
			{ node_id: "ord-build", persona: "ord-b", sub_task: "ord build" },
			{
				node_id: "ord-review", persona: "ord-r", depends_on: ["ord-build"], sub_task: "ord review",
				decision: { on_reject: "ord-build", max_revisions: 2 },
			},
		],
	}, model);
	const plan = run.review_plan!;
	const before = reviewBudgetSummary(run.session_dir, run.task_id, plan);
	assert.equal(before.protected_fallback_attempts, 6);
	assert.equal(before.committed_fallback_attempts, 0);

	// Competing ordinary loop cannot spend ANY of the 6 protected fallback attempts!
	const ordBuildEntry = run.pane_manifest.find(e => e.node_id === "ord-build")!;
	const ordRevEntry = run.pane_manifest.find(e => e.node_id === "ord-review")!;
	const ordB = workerFromConfig(t, join(run.session_dir, `${ordBuildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/ord"));
	const ordR = workerFromConfig(t, join(run.session_dir, `${ordRevEntry.instance_id}.config.json`), makeModelOverrides("test-provider/ord"));
	await ordB.start();
	await ordR.start();
	await ordB.beforeStart();
	await ordB.complete({ status: "success", summary: "ord draft", detail: "draft" });
	await ordR.beforeStart(notification(ordB, ordR));
	await ordR.complete({ status: "success", summary: "ord reject", detail: "nope", outputs: { verdict: "changes_requested" } });
	assert.equal(reviewBudgetSummary(run.session_dir, run.task_id, plan).protected_fallback_attempts, 6);

	// Approving the escalating loop releases all 6 protected fallback attempts!
	const escBuildEntry = run.pane_manifest.find(e => e.node_id === "esc-build")!;
	const escRevEntry = run.pane_manifest.find(e => e.node_id === "esc-review")!;
	const escB = workerFromConfig(t, join(run.session_dir, `${escBuildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const escR = workerFromConfig(t, join(run.session_dir, `${escRevEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	await escB.start();
	await escR.start();
	await escB.beforeStart();
	await escB.complete({ status: "success", summary: "esc good", detail: "good" });
	await escR.beforeStart(notification(escB, escR));
	await approve(escR, "approved early");

	const after = reviewBudgetSummary(run.session_dir, run.task_id, plan);
	assert.equal(after.protected_fallback_attempts, 0);
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.escalation?.phase, "not_needed");
	assert.equal(st.escalation?.released_attempts, 6);
});

test("fallback ladder skips unreachable rungs immediately and single-model builder still never escalates on failure", async t => {
	// Part A: fallback ladder rung 1 unreachable -> skips directly to rung 2 without burning tries!
	{
		const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
		writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x1"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-ladder", ["models: test-provider/down x3, test-provider/up x1"]);
		const run = await f.service.generate({
			topology: "chain",
			task: "Fallback unreachable skip",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "Build feature" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review feature",
					decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
		const loop = run.review_plan!.loops[0]!;
		const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		f.onTabClose.set(buildEntry.tab_id!, async () => {
			await build.shutdown("quit");
			markReadyExited(run.session_dir, buildEntry.instance_id);
		});
		await build.start();
		await review.start();
		await build.beforeStart();
		await build.complete({ status: "success", summary: "weak", detail: "weak" });
		await review.beforeStart(notification(build, review));
		await reject(review, "blocker");

		await f.service.statusWithCleanup(run.task_id);
		const esc = readEscalation(run.session_dir, run.task_id, loop)!;
		const fbRoot = esc.fallback_instance_id;
		const fb1 = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/down"));
		f.onTabClose.set(esc.tab_id!, async () => {
			await fb1.shutdown("quit");
			markReadyExited(run.session_dir, fbRoot);
		});
		await fb1.start();
		await fb1.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.2`, esc, run.session_dir));
		atomicJson(join(run.session_dir, `${fbRoot}.2.error.json`), {
			error: "Auth failed",
			model_failure_cause: "authentication",
		});
		const fbProgFile = join(run.session_dir, `${fbRoot}.progress.json`);
		if (existsSync(fbProgFile)) atomicJson(fbProgFile, { ...readJson<Record<string, unknown>>(fbProgFile), state: "failed" });
		await fb1.shutdown("quit");
		markLeaseExited(f.cwd, run.session_dir, fbRoot);
		markReadyExited(run.session_dir, fbRoot);
		await advanceModelLadders(run);
		await f.service.statusWithCleanup(run.task_id);

		const fbSucc = readNodeSuccessions(run.session_dir, run.task_id, fbRoot);
		assert.equal(fbSucc.length, 1);
		assert.equal(fbSucc[0]!.successor_model, "test-provider/up");
		const fb2 = workerFromConfig(t, join(run.session_dir, `${fbSucc[0]!.successor_instance_id}.config.json`), makeModelOverrides("test-provider/up"));
		await fb2.start();
		await fb2.beforeStart(successionWake(run.session_dir, run.token, fbRoot, fbSucc[0]!.successor_attempt_id, fbSucc[0]!));
		await fb2.complete({ status: "success", summary: "fixed on rung 2", detail: "ok" });
		await review.beforeStart(notification(fb2, review));
		await approve(review, "approved");

		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.outcome.state, "succeeded");
		assert.deepEqual(st.escalation?.fallback_skipped_rungs?.map(r => r.model), ["test-provider/down"]);
		const escLine = formatEscalationStatus(st.escalation) ?? "";
		assert.match(escLine, /skipped as unavailable:.*test-provider\/down/);
	}

	// Part B: single-model builder + ladder fallback still does NOT fire on builder failure!
	{
		const f = serviceFixture(t, ["single-b", "reviewer", "fb-ladder"]);
		writePersona(f.cwd, "single-b", ["model: test-provider/cheap"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a x2, test-provider/fb-b x1"]);
		const run = await f.service.generate({
			topology: "chain",
			task: "Single builder failure no fallback",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "single-b", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "fb-ladder" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
		const loop = run.review_plan!.loops[0]!;
		const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await build.start();
		await review.start();
		await build.beforeStart();
		await build.complete({ status: "failure", summary: "builder failed", detail: "err" });
		markReadyExited(run.session_dir, buildEntry.instance_id);
		await f.service.statusWithCleanup(run.task_id);
		assert.equal(readEscalation(run.session_dir, run.task_id, loop), undefined);
		assert.equal(readFinalization(run.session_dir, run.task_id, loop, loop.reviewer)?.instance_id, loop.reviewer);
	}
});

test("regression (1a/1b/10): parked ladder successor closes via onTabClose into fallback ladder, fallback successor wins with accurate counts", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/a x1, test-provider/b x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/f x1, test-provider/g x1"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Close parked agents via onTabClose",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build1 = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	const closed: string[] = [];
	f.onTabClose.set(buildEntry.tab_id!, async () => {
		closed.push(buildEntry.instance_id);
		await build1.shutdown("quit");
		markReadyExited(run.session_dir, buildEntry.instance_id);
	});
	f.onTabClose.set(reviewEntry.tab_id!, async () => {
		await review.shutdown("quit");
		markReadyExited(run.session_dir, reviewEntry.instance_id);
	});
	await build1.start();
	await review.start();

	await build1.beforeStart();
	await build1.complete({ status: "success", summary: "b1", detail: "b1" });
	await review.beforeStart(notification(build1, review));
	await reject(review, "r1");
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);
	assert.ok(closed.includes(buildEntry.instance_id));

	// Finding 1a: second builder agent is parked alive after rejection; only onTabClose ends it.
	const bSucc = readNodeSuccessions(run.session_dir, run.task_id, buildEntry.instance_id)[0]!;
	const build2 = workerFromConfig(t, join(run.session_dir, `${bSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/b"));
	f.onTabClose.set(bSucc.tab_id!, async () => {
		closed.push(bSucc.successor_instance_id);
		await build2.shutdown("quit");
		markReadyExited(run.session_dir, bSucc.successor_instance_id);
	});
	await build2.start();
	await build2.beforeStart(successionWake(run.session_dir, run.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
	await build2.complete({ status: "success", summary: "b2", detail: "b2" });
	await review.beforeStart(notification(build2, review));
	await reject(review, "r2");

	await f.service.statusWithCleanup(run.task_id);
	assert.ok(closed.includes(bSucc.successor_instance_id), "dispatcher must close parked builder successor via its host handles");
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(esc.phase, "launching");

	// Finding 1b: first fallback agent fails and stays alive; only onTabClose ends it.
	const fbRoot = esc.fallback_instance_id;
	const fb1 = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/f"));
	f.onTabClose.set(esc.tab_id!, async () => {
		closed.push(fbRoot);
		await fb1.shutdown("quit");
		markReadyExited(run.session_dir, fbRoot);
	});
	await fb1.start();
	await fb1.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.${esc.fallback_attempt}`, esc, run.session_dir));
	await fb1.complete({ status: "failure", summary: "f failed", detail: "boom" });
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);
	assert.ok(closed.includes(fbRoot), "dispatcher must close first fallback agent via escalation host handles");

	const fbSucc = readNodeSuccessions(run.session_dir, run.task_id, fbRoot)[0]!;
	assert.equal(fbSucc.successor_model, "test-provider/g");
	const fb2 = workerFromConfig(t, join(run.session_dir, `${fbSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/g"));
	f.onTabClose.set(fbSucc.tab_id!, async () => {
		closed.push(fbSucc.successor_instance_id);
		await fb2.shutdown("quit");
		markReadyExited(run.session_dir, fbSucc.successor_instance_id);
	});
	await fb2.start();
	await fb2.beforeStart(successionWake(run.session_dir, run.token, fbRoot, fbSucc.successor_attempt_id, fbSucc));
	await fb2.complete({ status: "success", summary: "g succeeded", detail: "done" });
	await review.beforeStart(notification(fb2, review));
	await approve(review, "approved g");

	// Finding 10: accurate started/committed/released counts and phase=completed when fallback successor wins.
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
	assert.equal(st.escalation?.phase, "completed");
	assert.equal(st.escalation?.started_attempts, 3); // 2 fallback builder tries + 1 review
	assert.equal(st.escalation?.committed_attempts, 3); // 1 initial pair (2) + 1 failure succession (1)
	assert.equal(st.escalation?.released_attempts, 1); // 4 reserved (2 pairs) - 3 committed
});

test("regression (2): rejecting single-model fallback after early failure or unreachable trigger exhausts immediately", async t => {
	for (const kind of ["failure", "unreachable"] as const) {
		const f = serviceFixture(t, ["builder-l", "reviewer", "fb-single"]);
		writePersona(f.cwd, "builder-l", [kind === "unreachable" ? "models: test-provider/down x3" : "models: test-provider/a x4"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `Single fallback reject after ${kind}`,
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					decision: { on_reject: "build", structured_review: true, on_exhausted: "needs_attention", fallback: { persona: "fb-single" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
		const loop = run.review_plan!.loops[0]!;
		const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await review.start();

		if (kind === "unreachable") {
			const b = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/down"));
			await b.start();
			await b.beforeStart();
			atomicJson(join(run.session_dir, `${buildEntry.instance_id}.1.error.json`), { error: "Connection refused", model_failure_cause: "connection" });
			const pFile = join(run.session_dir, `${buildEntry.instance_id}.progress.json`);
			if (existsSync(pFile)) atomicJson(pFile, { ...readJson<Record<string, unknown>>(pFile), state: "failed" });
			await b.shutdown("quit");
			markLeaseExited(f.cwd, run.session_dir, buildEntry.instance_id);
			markReadyExited(run.session_dir, buildEntry.instance_id);
		} else {
			let cur = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
			let curId = buildEntry.instance_id;
			let curTab = buildEntry.tab_id!;
			f.onTabClose.set(curTab, async () => { await cur.shutdown("quit"); markReadyExited(run.session_dir, curId); });
			await cur.start();
			await cur.beforeStart();
			await cur.complete({ status: "failure", summary: "fail 1", detail: "fail 1" });
			for (let seq = 1; seq <= 3; seq++) {
				await advanceModelLadders(run);
				await f.service.statusWithCleanup(run.task_id);
				const rec = readNodeSuccessions(run.session_dir, run.task_id, buildEntry.instance_id)[seq - 1]!;
				const prevId = curId;
				curId = rec.successor_instance_id;
				curTab = rec.tab_id!;
				cur = workerFromConfig(t, join(run.session_dir, `${curId}.config.json`), makeModelOverrides("test-provider/a"));
				const captured = cur;
				const capturedId = curId;
				f.onTabClose.set(curTab, async () => { await captured.shutdown("quit"); markReadyExited(run.session_dir, capturedId); });
				await cur.start();
				await cur.beforeStart(successionWake(run.session_dir, run.token, prevId, rec.successor_attempt_id, rec));
				await cur.complete({ status: "failure", summary: `fail ${seq + 1}`, detail: `fail ${seq + 1}` });
			}
		}

		await advanceModelLadders(run);
		await f.service.statusWithCleanup(run.task_id);
		const esc = readEscalation(run.session_dir, run.task_id, loop)!;
		assert.equal(esc.trigger_kind, kind);
		const fb = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await fb.start();
		await fb.beforeStart(escalationFailureWake(run.session_dir, run.token, esc.trigger_instance_id!, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc));
		await fb.complete({ status: "success", summary: "fb attempt", detail: "attempt" });

		await review.beforeStart(notification(fb, review));
		await reject(review, "fb still broken");
		assert.equal(existsSync(join(run.session_dir, `${reviewEntry.instance_id}.${esc.fallback_attempt + 1}.revision.json`)), false);
		assert.equal(readFinalization(run.session_dir, run.task_id, loop, loop.reviewer)?.exhausted?.state, "needs_attention");
		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.outcome.state, "needs_attention");
	}
});

test("regression (3): startup failure before launch of first agent in a fallback ladder climbs to next rung across rejection, failure, and unreachable triggers", async t => {
	for (const kind of ["rejection", "failure", "unreachable"] as const) {
		const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"], { neverAcknowledgeFallback: true });
		writePersona(f.cwd, "builder-l", [kind === "unreachable" ? "models: test-provider/down x1" : "models: test-provider/cheap x1"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-ladder", ["models: test-provider/down x2, test-provider/up x1"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `Fallback ladder startup failure (${kind})`,
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
		const loop = run.review_plan!.loops[0]!;
		const buildCfgPath = join(run.session_dir, `${buildEntry.instance_id}.config.json`);
		atomicJson(buildCfgPath, { ...readJson<WorkerConfig>(buildCfgPath), ready_timeout_ms: 100 });
		const build = workerFromConfig(t, buildCfgPath, makeModelOverrides(kind === "unreachable" ? "test-provider/down" : "test-provider/cheap"));
		const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
		await build.start();
		await review.start();
		await build.beforeStart();
		if (kind === "rejection") {
			await build.complete({ status: "success", summary: "weak", detail: "weak" });
			await review.beforeStart(notification(build, review));
			await reject(review, "blocker");
		} else if (kind === "failure") {
			await build.complete({ status: "failure", summary: "b fail", detail: "fail" });
			await advanceModelLadders(run);
		} else {
			atomicJson(join(run.session_dir, `${buildEntry.instance_id}.1.error.json`), { error: "Connection refused", model_failure_cause: "connection" });
			const pFile = join(run.session_dir, `${buildEntry.instance_id}.progress.json`);
			if (existsSync(pFile)) atomicJson(pFile, { ...readJson<Record<string, unknown>>(pFile), state: "failed" });
			await build.shutdown("quit");
			markLeaseExited(f.cwd, run.session_dir, buildEntry.instance_id);
			markReadyExited(run.session_dir, buildEntry.instance_id);
			await advanceModelLadders(run);
		}

		const esc = readEscalation(run.session_dir, run.task_id, loop)!;
		const fbRoot = esc.fallback_instance_id;
		// Write the startup error BEFORE the status call that launches the fallback, so recordFallbackStartupFailure actually executes!
		atomicJson(join(run.session_dir, `${fbRoot}.${esc.fallback_attempt}.error.json`), {
			error: "Connection refused during startup",
			model_failure_cause: "connection",
		});
		const duringStartup = await f.service.statusWithCleanup(run.task_id, f.cwd, undefined, AbortSignal.timeout(1_500));
		// Finding 3: must NOT finalize the loop as failed.
		assert.equal(readFinalization(run.session_dir, run.task_id, loop, loop.reviewer), undefined);
		// Finding 8 & r3 Finding 3: while the fallback ladder is still open, no fallback startup error is pushed
		// (and never attributed to the reviewer), and both build and review remain pending.
		if (kind === "unreachable") {
			assert.ok(
				!duringStartup.worker_errors.some(err => err.includes("during startup") || err.startsWith(`${reviewEntry.node_id} (persona reviewer):`)),
				`unexpected fallback/reviewer error while open: ${JSON.stringify(duringStartup.worker_errors)}`,
			);
		} else {
			assert.deepEqual(duringStartup.worker_errors, []);
		}
		assert.ok(duringStartup.pending.includes("build"), `expected build pending, got ${JSON.stringify(duringStartup.pending)}`);
		assert.ok(duringStartup.pending.includes("review"), `expected review pending, got ${JSON.stringify(duringStartup.pending)}`);
		assert.equal(readEscalation(run.session_dir, run.task_id, loop)?.phase, "failed");

		// Blocking 1: next status/advance must skip the unadmitted dependency check for the fallback root and climb to test-provider/up!
		await advanceModelLadders(run);
		const afterAdvance = await f.service.statusWithCleanup(run.task_id);
		const fbSuccs = readNodeSuccessions(run.session_dir, run.task_id, fbRoot);
		const upSucc = fbSuccs.find(s => s.successor_model === "test-provider/up");
		assert.ok(upSucc, `[${kind}] expected skip to test-provider/up, got ${JSON.stringify(fbSuccs)}`);
		assert.equal(upSucc.phase, "launching", `[${kind}] expected upSucc launching, got ${JSON.stringify(fbSuccs)}`);
		// Finding 7: while the next rung is launching, escalation shows the next rung's phase and clears the old startup error.
		assert.equal(afterAdvance.escalation?.phase, "launching");
		assert.equal(afterAdvance.escalation?.error, undefined);

		const fbUp = workerFromConfig(t, join(run.session_dir, `${upSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/up"));
		await fbUp.start();
		await fbUp.beforeStart(successionWake(run.session_dir, run.token, upSucc.predecessor_instance_id, upSucc.successor_attempt_id, upSucc));
		await fbUp.complete({ status: "success", summary: "up fixed it", detail: "ok" });
		await review.beforeStart(notification(fbUp, review));
		await approve(review, "approved up");

		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.outcome.state, "succeeded");
		assert.equal(st.escalation?.phase, "completed");
		assert.equal(st.escalation?.error, undefined);
	}
});

test("regression (4): dispatcher committing rejection escalation before reviewer produces identical handoff_id and offer", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-single"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Rejection escalation race",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-single" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "weak", detail: "weak" });
	await review.beforeStart(notification(build, review));

	// Simulate the race window: reviewer saves its rejection result JSON before committing escalation.
	const revCfg = parseWorkerConfig(readJson<unknown>(join(run.session_dir, `${reviewEntry.instance_id}.config.json`)));
	const revResultFile = resultPath(run.session_dir, `${reviewEntry.instance_id}.1`);
	atomicJson(revResultFile, completionRecord(
		{ ...revCfg, attempt_id: `${reviewEntry.instance_id}.1` },
		{ status: "success", summary: "race blocker", detail: "race blocker", outputs: { verdict: "changes_requested", findings: [blocker("race blocker")] } },
		"pending",
		new Date().toISOString(),
	));

	// Dispatcher runs first and commits the escalation + publishes the matching offer!
	await advanceModelLadders(run);
	const escByDispatcher = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.ok(escByDispatcher);
	assert.equal(escByDispatcher.trigger_kind, "rejection");
	const offerFile = handoffOfferPath(run.session_dir, `${escByDispatcher.fallback_instance_id}.2`, reviewEntry.instance_id);
	assert.ok(existsSync(offerFile), "dispatcher must publish matching offer for rejection race");

	// Reviewer now runs its own commit path — must NOT throw conflicting escalation record!
	await reject(review, "race blocker");
	const escAfterReviewer = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(escAfterReviewer.handoff_id, escByDispatcher.handoff_id);

	await f.service.statusWithCleanup(run.task_id);
	const fb = workerFromConfig(t, join(run.session_dir, `${escAfterReviewer.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await fb.start();
	await fb.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${escAfterReviewer.fallback_instance_id}.2`, escAfterReviewer, run.session_dir));
	await fb.complete({ status: "success", summary: "fixed after race", detail: "ok" });
	await review.beforeStart(notification(fb, review));
	await approve(review, "approved");
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
});

test("regression (5): replaced reviewer rejecting review 1 before builder fails computes trigger_attempt=1, fallback_attempt=2", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer-l", "fb-single"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/a x2"]);
	writePersona(f.cwd, "reviewer-l", ["models: test-provider/r x2"]);
	writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Replaced reviewer trigger numbering",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer-l", sub_task: "Review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-single" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build1 = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const rev1 = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/r"));
	f.onTabClose.set(buildEntry.tab_id!, async () => { await build1.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
	f.onTabClose.set(reviewEntry.tab_id!, async () => { await rev1.shutdown("quit"); markReadyExited(run.session_dir, reviewEntry.instance_id); });
	await build1.start();
	await rev1.start();

	await build1.beforeStart();
	await build1.complete({ status: "success", summary: "b1", detail: "b1" });
	await rev1.beforeStart(notification(build1, rev1));
	// Crash rev1 WITHOUT writing a result file (retryable crash, not unreachable), so only the replacement reviewer (a2-review-s2.1) saves review 1!
	atomicJson(join(run.session_dir, `${reviewEntry.instance_id}.1.error.json`), {
		error: "Worker crashed mid-review",
	});
	const revProgFile = join(run.session_dir, `${reviewEntry.instance_id}.progress.json`);
	if (existsSync(revProgFile)) atomicJson(revProgFile, { ...readJson<Record<string, unknown>>(revProgFile), state: "failed" });
	await rev1.shutdown("quit");
	markLeaseExited(f.cwd, run.session_dir, reviewEntry.instance_id);
	markReadyExited(run.session_dir, reviewEntry.instance_id);
	assert.equal(existsSync(resultPath(run.session_dir, `${reviewEntry.instance_id}.1`)), false);
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);

	const rSucc = readNodeSuccessions(run.session_dir, run.task_id, reviewEntry.instance_id)[0]!;
	const rev2 = workerFromConfig(t, join(run.session_dir, `${rSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/r"));
	await rev2.start();
	await rev2.beforeStart(successionWake(run.session_dir, run.token, reviewEntry.instance_id, rSucc.successor_attempt_id, rSucc));
	await reject(rev2, "rev2 rejects b1");

	// Builder try 2 revises in-session on the same rung (tp/a x2) and fails after rev2 already rejected review 1!
	await build1.beforeStart(notification(rev2, build1));
	await build1.complete({ status: "failure", summary: "b2 failed", detail: "fail" });

	await advanceModelLadders(run);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(esc.trigger_attempt, 1);
	assert.equal(esc.fallback_attempt, 2);

	await f.service.statusWithCleanup(run.task_id);
	const fb = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await fb.start();
	await fb.beforeStart(escalationFailureWake(run.session_dir, run.token, esc.trigger_instance_id!, `${esc.fallback_instance_id}.2`, esc));
	await fb.complete({ status: "success", summary: "fb fixed", detail: "ok" });
	await rev2.beforeStart(notification(fb, rev2));
	await approve(rev2, "rev2 approves fb as review 2");
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
});

test("regression (6): bootstrap_recover retries unclaimed failure-triggered fallback offer and fallback-ladder succession offer", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/a x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/f x1, test-provider/g x1"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Recovery for failure trigger and fallback succession",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "failure", summary: "b fail", detail: "fail" });

	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	assert.equal(esc.trigger_attempt, 0);
	const fbRoot = esc.fallback_instance_id;
	const fb1 = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/f"));
	f.onTabClose.set(esc.tab_id!, async () => { await fb1.shutdown("quit"); markReadyExited(run.session_dir, fbRoot); });
	await fb1.start();

	// Fallback is live and ready but has NOT claimed its offer yet.
	// Finding 6: enforce RETRY_WINDOW_MS and MAX_RETRIES on failure-triggered fallback redelivery.
	let clock = Date.now() - 200_000;
	const inspected1 = await f.service.recover(run.task_id, { action: "inspect" });
	assert.ok(inspected1.assessments.some(e => e.destination.instance_id === fbRoot && e.verdict === "retry_delivery"));
	let fbWakes = 0;
	for (let i = 1; i <= 5; i++) {
		const retried = await f.service.recover(
			run.task_id,
			{ action: "retry_delivery", agent: "build" },
			{ senderSession: "dispatcher", wake: async () => { fbWakes++; }, now: () => clock },
		);
		assert.equal(retried.action, "retry_delivery");
		assert.equal(fbWakes, i);
		const tooSoon = inspectRun(run, [buildEntry], clock + 5_000);
		const fbAssess = tooSoon.assessments.find(e => e.destination.instance_id === fbRoot)!;
		assert.equal(fbAssess.stage, "awaiting_destination");
		assert.equal(fbAssess.verdict, "wait");
		clock += 31_000;
	}
	const exhaustedRetry = inspectRun(run, [buildEntry], clock);
	const fbExhausted = exhaustedRetry.assessments.find(e => e.destination.instance_id === fbRoot)!;
	assert.equal(fbExhausted.stage, "retries_exhausted");
	assert.equal(fbExhausted.verdict, "needs_attention");

	// Now claim and fail fb1 -> dispatcher launches fb2; leave fb2 unclaimed and verify recovery retries succession offer!
	await fb1.beforeStart(escalationFailureWake(run.session_dir, run.token, esc.trigger_instance_id!, `${fbRoot}.1`, esc));
	await fb1.complete({ status: "failure", summary: "fb1 fail", detail: "fail" });
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);
	const fbSucc = readNodeSuccessions(run.session_dir, run.task_id, fbRoot)[0]!;
	const fb2 = workerFromConfig(t, join(run.session_dir, `${fbSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/g"));
	await fb2.start();
	const inspected2 = await f.service.recover(run.task_id, { action: "inspect" });
	assert.ok(inspected2.assessments.some(e => e.destination.instance_id === fbSucc.successor_instance_id && e.verdict === "retry_delivery"));
	let succWakes = 0;
	const retried2 = await f.service.recover(
		run.task_id,
		{ action: "retry_delivery", agent: "build" },
		{ senderSession: "dispatcher", wake: async () => { succWakes++; } },
	);
	assert.equal(retried2.action, "retry_delivery");
	assert.equal(succWakes, 1);
	assert.equal(existsSync(handoffClaimPath(run.session_dir, fbSucc.successor_attempt_id, fbRoot)), false);

	// Blocking 2: claim fb2 and save a successful result, leaving the reviewer wake-up unclaimed;
	// bootstrap_recover retry_delivery for agent "review" must re-send it instead of waiting for the ladder to finish!
	await fb2.beforeStart(successionWake(run.session_dir, run.token, fbRoot, fbSucc.successor_attempt_id, fbSucc));
	await fb2.complete({ status: "success", summary: "fb2 fixed it", detail: "done" });
	const revInspect = await f.service.recover(run.task_id, { action: "inspect" });
	const fbToRev = revInspect.assessments.find(e => e.destination.node_id === "review" && (e.source.instance_id === fbSucc.successor_instance_id || e.source.instance_id === fbRoot));
	assert.ok(fbToRev, `expected fallback->review assessment, got ${JSON.stringify(revInspect.assessments)}`);
	assert.equal(fbToRev.verdict, "retry_delivery");
	let revWakes = 0;
	const revRetried = await f.service.recover(
		run.task_id,
		{ action: "retry_delivery", agent: "review" },
		{ senderSession: "dispatcher", wake: async () => { revWakes++; } },
	);
	assert.equal(revRetried.refused, undefined);
	assert.equal(revWakes, 1);

	// Finish review and verify Finding 5: finished failure-triggered fallback reports completed/none, not claimed_unfinished/needs_attention.
	await review.beforeStart(notification(fb2, review));
	await approve(review, "approved fb2");
	const afterDone = await f.service.recover(run.task_id, { action: "inspect" });
	const fbDone = afterDone.assessments.find(e => e.destination.instance_id === fbRoot)!;
	assert.equal(fbDone.stage, "completed");
	assert.equal(fbDone.verdict, "none");
});

test("regression (Blocking 2 - rejection trigger): lost wake-up from fallback ladder to reviewer can be recovered", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/a x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/f x1, test-provider/g x1"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Recover rejection-triggered fallback ladder to reviewer",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "weak", detail: "weak" });
	await review.beforeStart(notification(build, review));
	await reject(review, "blocker");

	await f.service.statusWithCleanup(run.task_id);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	const fbRoot = esc.fallback_instance_id;
	const fb1 = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/f"));
	await fb1.start();
	await fb1.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.${esc.fallback_attempt}`, esc, run.session_dir));
	await fb1.complete({ status: "success", summary: "fb1 fixed it", detail: "done" });

	const revInspect = await f.service.recover(run.task_id, { action: "inspect" });
	const fbToRev = revInspect.assessments.find(e => e.destination.node_id === "review" && e.source.instance_id === fbRoot);
	assert.ok(fbToRev, `expected fallback->review assessment, got ${JSON.stringify(revInspect.assessments)}`);
	assert.equal(fbToRev.verdict, "retry_delivery");
	let revWakes = 0;
	const revRetried = await f.service.recover(
		run.task_id,
		{ action: "retry_delivery", agent: "review" },
		{ senderSession: "dispatcher", wake: async () => { revWakes++; } },
	);
	assert.equal(revRetried.refused, undefined);
	assert.equal(revWakes, 1);
	await review.beforeStart(notification(fb1, review));
	await approve(review, "approved fb1");
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
});

test("regression (7/8): budget counts builder attempt spent after rejection before escalation, and competing loop hits run_budget on protected pairs", async t => {
	const f = serviceFixture(t, ["esc-b", "esc-r", "fb-ladder", "ord-b", "ord-r"]);
	writePersona(f.cwd, "esc-b", ["models: test-provider/cheap x3"]);
	writePersona(f.cwd, "esc-r", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a x2, test-provider/fb-b x1"]);
	writePersona(f.cwd, "ord-b", ["model: test-provider/ord"]);
	writePersona(f.cwd, "ord-r", ["model: test-provider/ord"]);

	// Minimum for esc-loop: 2 initial + 2*2 (2 builder revs) + 3*2 (6 fallback pairs) = 12.
	// Minimum for ord-loop: 2 initial. Total = 14 (no room for an ordinary revision while protected pairs are held!).
	const run = await f.service.generate({
		topology: "graph",
		task: "Budget accounting and protected pairs post-escalation",
		project_cwd: f.cwd,
		cleanup: "manual",
		max_total_attempts: 14,
		agents: [
			{ node_id: "esc-build", persona: "esc-b", sub_task: "esc build" },
			{
				node_id: "esc-review", persona: "esc-r", depends_on: ["esc-build"], sub_task: "esc review",
				decision: { on_reject: "esc-build", structured_review: true, fallback: { persona: "fb-ladder" } },
			},
			{ node_id: "ord-build", persona: "ord-b", sub_task: "ord build" },
			{
				node_id: "ord-review", persona: "ord-r", depends_on: ["ord-build"], sub_task: "ord review",
				decision: { on_reject: "ord-build", max_revisions: 2 },
			},
		],
	}, model);
	const plan = run.review_plan!;
	const escBuildEntry = run.pane_manifest.find(e => e.node_id === "esc-build")!;
	const escRevEntry = run.pane_manifest.find(e => e.node_id === "esc-review")!;
	const escLoop = plan.loops.find(l => l.reviewer === escRevEntry.instance_id)!;
	const ordBuildEntry = run.pane_manifest.find(e => e.node_id === "ord-build")!;
	const ordRevEntry = run.pane_manifest.find(e => e.node_id === "ord-review")!;

	const escB1 = workerFromConfig(t, join(run.session_dir, `${escBuildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const escR = workerFromConfig(t, join(run.session_dir, `${escRevEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(escBuildEntry.tab_id!, async () => { await escB1.shutdown("quit"); markReadyExited(run.session_dir, escBuildEntry.instance_id); });
	await escB1.start();
	await escR.start();

	// Reject try 1 (reserves rev 2).
	await escB1.beforeStart();
	await escB1.complete({ status: "success", summary: "try1", detail: "try1" });
	await escR.beforeStart(notification(escB1, escR));
	await reject(escR, "reject try 1");
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);

	// Try 2 revises in-session under rev 2 and fails; try 3 runs as a successor and fails -> escalates into 3-try fallback ladder!
	await escB1.beforeStart(notification(escR, escB1));
	await escB1.complete({ status: "failure", summary: "try2 fail", detail: "fail" });
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);

	const s1 = readNodeSuccessions(run.session_dir, run.task_id, escBuildEntry.instance_id)[0]!;
	const escB3 = workerFromConfig(t, join(run.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(s1.tab_id!, async () => { await escB3.shutdown("quit"); markReadyExited(run.session_dir, s1.successor_instance_id); });
	await escB3.start();
	await escB3.beforeStart(successionWake(run.session_dir, run.token, escBuildEntry.instance_id, s1.successor_attempt_id, s1));
	await escB3.complete({ status: "failure", summary: "try3 fail", detail: "fail" });
	await advanceModelLadders(run);

	const esc = readEscalation(run.session_dir, run.task_id, escLoop)!;
	assert.equal(esc.fallback_attempt, 2);
	const mid = reviewBudgetSummary(run.session_dir, run.task_id, plan);
	// Finding 7: 4 initial + 1 builder attempt spent under esc rev 2 + 2 committed fallback + 1 failure succession (s1) = 8 reserved, 4 protected, 2 unreserved (no undercount!).
	assert.equal(mid.reserved_attempts, 8);
	assert.equal(mid.protected_fallback_attempts, 4);
	assert.equal(mid.available_attempts, 2);

	// Finding 8: competing ordinary loop can spend the 2 unreserved attempts (rev 2),
	// but requesting another revision (rev 3) that only the 4 protected fallback pairs could pay for returns run_budget!
	const ordLoop = plan.loops.find(l => l.reviewer === ordRevEntry.instance_id)!;
	assert.equal(await reserveRevision(run.session_dir, run.task_id, plan, ordLoop, 2, false), undefined);
	assert.equal(reviewBudgetSummary(run.session_dir, run.task_id, plan).available_attempts, 0);
	assert.equal(reviewBudgetSummary(run.session_dir, run.task_id, plan).protected_fallback_attempts, 4);
	const blocked = await reserveRevision(run.session_dir, run.task_id, plan, ordLoop, 3, false);
	assert.match(blocked ?? "", /run_budget|budget/i);

	// Fallback approves on first try -> releases the remaining 4 protected fallback attempts!
	await f.service.statusWithCleanup(run.task_id);
	const fbEsc = readEscalation(run.session_dir, run.task_id, escLoop)!;
	const fb = workerFromConfig(t, join(run.session_dir, `${fbEsc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/fb-a"));
	await fb.start();
	await fb.beforeStart(escalationFailureWake(run.session_dir, run.token, fbEsc.trigger_instance_id!, `${fbEsc.fallback_instance_id}.2`, fbEsc));
	await fb.complete({ status: "success", summary: "fb fixed", detail: "done" });
	await escR.beforeStart(notification(fb, escR));
	await approve(escR, "approved fb");
	const after = reviewBudgetSummary(run.session_dir, run.task_id, plan);
	assert.equal(after.protected_fallback_attempts, 0);
});

test("regression (11): in-session revision prompt on fallback agent uses ordinary revision text, not revision-limit fallback wording", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a x2"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Fallback in-session revision prompt",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "weak", detail: "weak" });
	await review.beforeStart(notification(build, review));
	await reject(review, "builder rejected");

	await f.service.statusWithCleanup(run.task_id);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	const fbRoot = esc.fallback_instance_id;
	const fb = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/fb-a"));
	await fb.start();

	const firstWake = await fb.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.2`, esc, run.session_dir));
	const firstPrompt = String(firstWake?.message?.content ?? "");
	assert.match(firstPrompt, /after the original builder's model ladder was used up/);
	assert.doesNotMatch(firstPrompt, /at the ordinary revision limit/);

	await fb.complete({ status: "success", summary: "fb try 1", detail: "try 1" });
	await review.beforeStart(notification(fb, review));
	await reject(review, "fb try 1 blocker");

	const secondWake = await fb.beforeStart(notification(review, fb));
	const secondPrompt = String(secondWake?.message?.content ?? "");
	assert.match(secondPrompt, /NEW REVISION ASSIGNMENT/);
	assert.doesNotMatch(secondPrompt, /planned escalation pass/);
	assert.doesNotMatch(secondPrompt, /at the ordinary revision limit/);

	await fb.complete({ status: "success", summary: "fb try 2", detail: "try 2" });
	await review.beforeStart(notification(fb, review));
	await approve(review, "approved");
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
});

test("r4 Blocking 1: lost wake-up from reviewer back to a parked same-rung fallback agent can be recovered", async t => {
	for (const kind of ["rejection", "failure"] as const) {
		const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
		writePersona(f.cwd, "builder-l", ["models: test-provider/a x1"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-ladder", ["models: test-provider/f x3"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `Recover reviewer->fallback same-rung (${kind})`,
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
		const loop = run.review_plan!.loops[0]!;
		const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
		const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
		await build.start();
		await review.start();
		await build.beforeStart();
		if (kind === "rejection") {
			await build.complete({ status: "success", summary: "weak", detail: "weak" });
			await review.beforeStart(notification(build, review));
			await reject(review, "builder blocker");
		} else {
			await build.complete({ status: "failure", summary: "b fail", detail: "fail" });
			await advanceModelLadders(run);
		}

		await f.service.statusWithCleanup(run.task_id);
		const esc = readEscalation(run.session_dir, run.task_id, loop)!;
		const fbRoot = esc.fallback_instance_id;
		const fb = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/f"));
		await fb.start();
		const firstWake = kind === "rejection"
			? fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.${esc.fallback_attempt}`, esc, run.session_dir)
			: escalationFailureWake(run.session_dir, run.token, esc.trigger_instance_id!, `${fbRoot}.${esc.fallback_attempt}`, esc);
		await fb.beforeStart(firstWake);
		await fb.complete({ status: "success", summary: "fb try 1", detail: "try 1" });

		// Reviewer rejects fb try 1; wake-up back to parked fb is lost.
		await review.beforeStart(notification(fb, review));
		await reject(review, "fb try 1 blocker");

		const inspected = await f.service.recover(run.task_id, { action: "inspect" });
		const nextFbAttempt = `${fbRoot}.${esc.fallback_attempt + 1}`;
		const revToFb = inspected.assessments.find(e => e.source.node_id === "review" && e.destination.attempt_id === nextFbAttempt);
		assert.ok(revToFb, `[${kind}] expected review->${nextFbAttempt} assessment, got ${JSON.stringify(inspected.assessments)}`);
		assert.equal(revToFb.verdict, "retry_delivery");

		let wakes = 0;
		const retried = await f.service.recover(
			run.task_id,
			{ action: "retry_delivery", agent: "build" },
			{ senderSession: "dispatcher", wake: async () => { wakes++; } },
		);
		assert.equal(retried.refused, undefined);
		assert.equal(wakes, 1);

		await fb.beforeStart(notification(review, fb));
		await fb.complete({ status: "success", summary: "fb try 2", detail: "try 2" });
		await review.beforeStart(notification(fb, review));
		await approve(review, "approved fb2");
		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.outcome.state, "succeeded");
	}
});

test("r4 Finding 2: ordinary builder ladder omits stale root feedback edge when a successor owns the revision attempt", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/a x1, test-provider/b x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Ordinary ladder new-rung recovery",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build", structured_review: true } },
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const build1 = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => { await build1.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
	await build1.start();
	await review.start();
	await build1.beforeStart();
	await build1.complete({ status: "success", summary: "b1", detail: "b1" });
	await review.beforeStart(notification(build1, review));
	await reject(review, "r1");
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);

	const succ = readNodeSuccessions(run.session_dir, run.task_id, buildEntry.instance_id)[0]!;
	const build2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/b"));
	await build2.start();

	const inspected = await f.service.recover(run.task_id, { action: "inspect" });
	const staleRootEdge = inspected.assessments.find(e => e.destination.instance_id === buildEntry.instance_id && e.destination.attempt_id === `${buildEntry.instance_id}.2`);
	assert.equal(staleRootEdge, undefined, `expected no stale closed-root feedback edge, got ${JSON.stringify(inspected.assessments)}`);
	let wakes = 0;
	const retried = await f.service.recover(
		run.task_id,
		{ action: "retry_delivery", agent: "build" },
		{ senderSession: "dispatcher", wake: async () => { wakes++; } },
	);
	assert.equal(retried.refused, undefined);
	assert.equal(wakes, 1);
});

test("r5 Blocking 1 & Finding 3: replacement fallback agent skips duplicate handoff on new rung and recovers lost same-rung feedback wake-up", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/a x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/f x1, test-provider/g x2"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "Replacement fallback same-rung recovery",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", sub_task: "Review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
	const loop = run.review_plan!.loops[0]!;
	const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
	const review = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "weak", detail: "weak" });
	await review.beforeStart(notification(build, review));
	await reject(review, "builder blocker");

	await f.service.statusWithCleanup(run.task_id);
	const esc = readEscalation(run.session_dir, run.task_id, loop)!;
	const fbRoot = esc.fallback_instance_id;
	const fb1 = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/f"));
	f.onTabClose.set(esc.tab_id!, async () => { await fb1.shutdown("quit"); markReadyExited(run.session_dir, fbRoot); });
	await fb1.start();
	await fb1.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.${esc.fallback_attempt}`, esc, run.session_dir));
	await fb1.complete({ status: "success", summary: "fb1 try", detail: "try" });
	await review.beforeStart(notification(fb1, review));
	await reject(review, "fb1 blocker");

	// New rung starts as replacement agent fb2.
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);
	const fbSucc = readNodeSuccessions(run.session_dir, run.task_id, fbRoot)[0]!;
	const fb2 = workerFromConfig(t, join(run.session_dir, `${fbSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/g"));
	await fb2.start();

	// Finding 3: exactly one unclaimed handoff exists for fb2's attempt (no duplicate reviewer->fallback edge).
	const newRungInspect = await f.service.recover(run.task_id, { action: "inspect" });
	const newRungEdges = newRungInspect.assessments.filter(e =>
		e.destination.attempt_id === fbSucc.successor_attempt_id ||
		e.destination.attempt_id === `${fbRoot}.${esc.fallback_attempt + 1}`,
	);
	assert.equal(newRungEdges.length, 1, `expected exactly 1 edge for new rung attempt, got ${JSON.stringify(newRungEdges)}`);
	assert.equal(newRungEdges[0]!.destination.instance_id, fbSucc.successor_instance_id);

	// fb2 succeeds, then gets rejected on the same rung (in-session revision fb2.(next)); wake-up back to fb2 is lost!
	await fb2.beforeStart(successionWake(run.session_dir, run.token, fbRoot, fbSucc.successor_attempt_id, fbSucc));
	await fb2.complete({ status: "success", summary: "fb2 try 1", detail: "try 1" });
	await review.beforeStart(notification(fb2, review));
	await reject(review, "fb2 try 1 blocker");

	const nextAttemptId = `${fbSucc.successor_instance_id}.${esc.fallback_attempt + 2}`;
	const revInspect = await f.service.recover(run.task_id, { action: "inspect" });
	const revToFb2 = revInspect.assessments.find(e => e.source.node_id === "review" && e.destination.attempt_id === nextAttemptId);
	assert.ok(revToFb2, `expected review->${nextAttemptId} assessment, got ${JSON.stringify(revInspect.assessments)}`);
	assert.equal(revToFb2.verdict, "retry_delivery");
	let wakes = 0;
	const revRetried = await f.service.recover(
		run.task_id,
		{ action: "retry_delivery", agent: "build" },
		{ senderSession: "dispatcher", wake: async () => { wakes++; } },
	);
	assert.equal(revRetried.refused, undefined);
	assert.equal(wakes, 1);

	await fb2.beforeStart(notification(review, fb2));
	await fb2.complete({ status: "success", summary: "fb2 try 2", detail: "try 2" });
	await review.beforeStart(notification(fb2, review));
	await approve(review, "approved fb2 try 2");
	const st = await f.service.statusWithCleanup(run.task_id);
	assert.equal(st.outcome.state, "succeeded");
});

test("r5 Blocking 2: ladder reviewer failing or crashing during a later fallback review is replaced", async t => {
	for (const mode of ["crash", "failure"] as const) {
		const f = serviceFixture(t, ["builder-l", "reviewer-l", "fb-ladder"]);
		writePersona(f.cwd, "builder-l", ["models: test-provider/a x1"]);
		writePersona(f.cwd, "reviewer-l", ["models: test-provider/r x1, test-provider/s x1"]);
		writePersona(f.cwd, "fb-ladder", ["models: test-provider/f x2"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `Reviewer ${mode} on later fallback review`,
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer-l", sub_task: "Review",
					decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-ladder" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
		const reviewEntry = run.pane_manifest.find(e => e.node_id === "review")!;
		const loop = run.review_plan!.loops[0]!;
		const build = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/a"));
		const rev1 = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/r"));
		f.onTabClose.set(buildEntry.tab_id!, async () => { await build.shutdown("quit"); markReadyExited(run.session_dir, buildEntry.instance_id); });
		f.onTabClose.set(reviewEntry.tab_id!, async () => { await rev1.shutdown("quit"); markReadyExited(run.session_dir, reviewEntry.instance_id); });
		await build.start();
		await rev1.start();

		// Review 1 rejects builder -> escalates to fallback.
		await build.beforeStart();
		await build.complete({ status: "success", summary: "weak", detail: "weak" });
		await rev1.beforeStart(notification(build, rev1));
		await reject(rev1, "builder blocker");

		await f.service.statusWithCleanup(run.task_id);
		const esc = readEscalation(run.session_dir, run.task_id, loop)!;
		const fbRoot = esc.fallback_instance_id;
		const fb = workerFromConfig(t, join(run.session_dir, `${fbRoot}.config.json`), makeModelOverrides("test-provider/f"));
		await fb.start();
		await fb.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${fbRoot}.2`, esc, run.session_dir));
		await fb.complete({ status: "success", summary: "fb try 1", detail: "try 1" });

		// Review 2 rejects fallback try 1 -> fb revises in-session for attempt 3.
		await rev1.beforeStart(notification(fb, rev1));
		await reject(rev1, "fb try 1 blocker");
		await fb.beforeStart(notification(rev1, fb));
		await fb.complete({ status: "success", summary: "fb try 2", detail: "try 2" });

		// Review 3 (beyond max_revisions + 2 = 2!) crashes or reports failure -> reviewer must be replaced by tp/s!
		await rev1.beforeStart(notification(fb, rev1));
		if (mode === "crash") {
			atomicJson(join(run.session_dir, `${reviewEntry.instance_id}.3.error.json`), { error: "Worker crashed on review 3" });
			const pFile = join(run.session_dir, `${reviewEntry.instance_id}.progress.json`);
			if (existsSync(pFile)) atomicJson(pFile, { ...readJson<Record<string, unknown>>(pFile), state: "failed" });
			await rev1.shutdown("quit");
			markLeaseExited(f.cwd, run.session_dir, reviewEntry.instance_id);
			markReadyExited(run.session_dir, reviewEntry.instance_id);
		} else {
			await rev1.complete({ status: "failure", summary: "rev1 failed on review 3", detail: "fail" });
		}

		await advanceModelLadders(run);
		await f.service.statusWithCleanup(run.task_id);
		const rSucc = readNodeSuccessions(run.session_dir, run.task_id, reviewEntry.instance_id)[0];
		assert.ok(rSucc, `[${mode}] expected reviewer replacement on review 3`);
		assert.equal(rSucc.successor_model, "test-provider/s");
		assert.equal(rSucc.successor_attempt_id, `${rSucc.successor_instance_id}.3`);

		const rev2 = workerFromConfig(t, join(run.session_dir, `${rSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/s"));
		await rev2.start();
		await rev2.beforeStart(successionWake(run.session_dir, run.token, reviewEntry.instance_id, rSucc.successor_attempt_id, rSucc));
		await approve(rev2, "rev2 approved fb try 2");
		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.outcome.state, "succeeded");
	}
});

test("r1 Finding 1: escalated builder keeps full climb history, fallback attempts, token usage, and live badge across failure, rejection, and unreachable triggers", async t => {
	for (const trigger of ["failure", "rejection", "unreachable"] as const) {
		const f = serviceFixture(t, ["builder-l", "reviewer", "fb-single"]);
		writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x2"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `Finding 1 escalation history (${trigger})`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "build" },
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "review",
					decision: { on_reject: "build", structured_review: true, fallback: { persona: "fb-single" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest[0]!;
		const reviewEntry = run.pane_manifest[1]!;

		const b1 = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await b1.start();
		await b1.beforeStart();
		if (trigger === "failure") {
			b1.hooks.get("message_end")!({
				type: "message_end",
				message: { role: "assistant", provider: "test-provider", model: "cheap", usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 } },
			});
			await b1.complete({ status: "failure", summary: "cheap failure 1" });
			await b1.shutdown("quit");
			markReadyExited(run.session_dir, buildEntry.instance_id);
			await advanceModelLadders(run);
			await f.service.statusWithCleanup(run.task_id);
			const s1 = readNodeSuccessions(run.session_dir, run.task_id, buildEntry.instance_id)[0]!;
			const b2 = workerFromConfig(t, join(run.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
			await b2.start();
			await b2.beforeStart(successionWake(run.session_dir, run.token, buildEntry.instance_id, s1.successor_attempt_id, s1));
			b2.hooks.get("message_end")!({
				type: "message_end",
				message: { role: "assistant", provider: "test-provider", model: "cheap", usage: { input: 110, cacheRead: 0, cacheWrite: 0, output: 25 } },
			});
			await b2.complete({ status: "failure", summary: "cheap failure 2" });
			await b2.shutdown("quit");
			markReadyExited(run.session_dir, s1.successor_instance_id);
		} else if (trigger === "unreachable") {
			await b1.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
			await b1.hooks.get("agent_settled")!({ aborted: false });
			const bProgFile = join(run.session_dir, `${buildEntry.instance_id}.progress.json`);
			if (existsSync(bProgFile)) atomicJson(bProgFile, { ...readJson<Record<string, unknown>>(bProgFile), state: "failed" });
			await b1.shutdown("quit");
			markLeaseExited(f.cwd, run.session_dir, buildEntry.instance_id);
			markReadyExited(run.session_dir, buildEntry.instance_id);
		} else {
			// rejection trigger
			const rev = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
			await rev.start();
			b1.hooks.get("message_end")!({
				type: "message_end",
				message: { role: "assistant", provider: "test-provider", model: "cheap", usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 } },
			});
			await b1.complete({ status: "success", summary: "cheap try 1" });
			await rev.beforeStart(notification(b1, rev));
			await reject(rev, "blocker 1");
			await b1.beforeStart(notification(rev, b1));
			b1.hooks.get("message_end")!({
				type: "message_end",
				message: { role: "assistant", provider: "test-provider", model: "cheap", usage: { input: 110, cacheRead: 0, cacheWrite: 0, output: 25 } },
			});
			await b1.complete({ status: "success", summary: "cheap try 2" });
			await rev.beforeStart(notification(b1, rev));
			await reject(rev, "blocker 2");
			await rev.shutdown("quit");
			await b1.shutdown("quit");
			markReadyExited(run.session_dir, buildEntry.instance_id);
			markReadyExited(run.session_dir, reviewEntry.instance_id);
		}

		await advanceModelLadders(run);
		const stBeforeFb = await f.service.statusWithCleanup(run.task_id);
		const esc = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!);
		assert.ok(esc, `[${trigger}] expected escalation`);
		const buildBeforeFb = stBeforeFb.agents.find(a => a.node_id === "build")!;
		assert.equal(buildBeforeFb.current_model, "test-provider/strong", `[${trigger}] graph badge must show fallback model`);
		assert.equal(buildBeforeFb.ladder_rung, 1);
		assert.equal(buildBeforeFb.ladder_total_rungs, 1);

		const revFinal = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await revFinal.start();
		const fb = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await fb.start();
		const fbWake = trigger === "rejection"
			? fallbackRejectionWake(run.token, reviewEntry.instance_id, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc, run.session_dir)
			: escalationFailureWake(run.session_dir, run.token, esc.trigger_instance_id!, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc);
		await fb.beforeStart(fbWake);
		fb.hooks.get("message_end")!({
			type: "message_end",
			message: { role: "assistant", provider: "test-provider", model: "strong", usage: { input: 300, cacheRead: 0, cacheWrite: 0, output: 60 } },
		});
		await fb.complete({ status: "success", summary: "fallback fixed it", detail: "done" });
		await revFinal.beforeStart(notification(fb, revFinal));
		await approve(revFinal, "approved fallback");
		await fb.shutdown("quit");
		await revFinal.shutdown("quit");
		markReadyExited(run.session_dir, esc.fallback_instance_id);
		markReadyExited(run.session_dir, reviewEntry.instance_id);

		await f.service.statusWithCleanup(run.task_id);
		const report = await f.service.report(run.task_id, undefined, true, buildMarkdownReport, f.cwd);
		const buildReport = report.results.find(r => r.node_id === "build")!;
		assert.ok(buildReport.ladder_history, `[${trigger}] expected ladder_history on escalated build`);
		assert.ok(buildReport.ladder_history.attempts.some(a => a.fallback_persona === "fb-single"),
			`[${trigger}] expected fallback attempt in ladder_history`);
		if (trigger === "unreachable") {
			assert.equal(buildReport.ladder_history.attempts[0]!.outcome, "unreachable");
			assert.match(buildReport.ladder_history.attempts[0]!.next_reason ?? "", /persona fallback/);
			assert.deepEqual(buildReport.ladder_history.usage_by_model, [
				{ model: "test-provider/strong", input: 300, cache_read: 0, cache_write: 0, output: 60, attempts: 1 },
			]);
		} else {
			assert.equal(buildReport.ladder_history.attempts.length, 3, `[${trigger}] expected 2 cheap + 1 fallback attempt`);
			assert.match(buildReport.ladder_history.attempts[1]!.next_reason ?? "", /persona fallback/);
			assert.deepEqual(buildReport.ladder_history.usage_by_model, [
				{ model: "test-provider/cheap", input: 210, cache_read: 0, cache_write: 0, output: 45, attempts: 2 },
				{ model: "test-provider/strong", input: 300, cache_read: 0, cache_write: 0, output: 60, attempts: 1 },
			]);
		}
		const digest = formatReportDigest(report.results);
		assert.match(digest, /fallback fb-single/);
	}
});

test("r2 Finding 4: rejected single-model fallback attempt is reported as rejected (not success)", async t => {
	const f = serviceFixture(t, ["builder-l", "reviewer", "fb-single"]);
	writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x1"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-single", ["model: test-provider/strong"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "r2 Finding 4 rejected single-model fallback",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder-l", sub_task: "build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "review",
				decision: { on_reject: "build", structured_review: true, on_exhausted: "needs_attention", fallback: { persona: "fb-single" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest[0]!;
	const reviewEntry = run.pane_manifest[1]!;

	const b1 = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rev = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	await b1.start();
	await rev.start();
	await b1.beforeStart();
	await b1.complete({ status: "failure", summary: "cheap failed" });
	await b1.shutdown("quit");
	markLeaseExited(f.cwd, run.session_dir, buildEntry.instance_id);
	markReadyExited(run.session_dir, buildEntry.instance_id);
	await advanceModelLadders(run);
	await f.service.statusWithCleanup(run.task_id);

	const esc = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!)!;
	const fb = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await fb.start();
	await fb.beforeStart(escalationFailureWake(run.session_dir, run.token, esc.trigger_instance_id!, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc));
	await fb.complete({ status: "success", summary: "fallback fixed after builder failures", detail: "done" });

	await rev.beforeStart(notification(fb, rev));
	await reject(rev, "fallback still broken");
	await fb.shutdown("quit");
	await rev.shutdown("quit");
	markReadyExited(run.session_dir, esc.fallback_instance_id);
	markReadyExited(run.session_dir, reviewEntry.instance_id);

	const st = await f.service.statusWithCleanup(run.task_id);
	const buildAgent = st.agents.find(a => a.node_id === "build")!;
	const fbHistAtt = buildAgent.ladder_history?.attempts.find(a => a.fallback_persona === "fb-single")!;
	assert.ok(fbHistAtt, "expected fallback attempt in ladder_history");
	assert.equal(fbHistAtt.outcome, "rejected");
	const report = await f.service.report(run.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const digest = formatReportDigest(report.results);
	const md = readFileSync(report.report_md!, "utf8");
	for (const text of [digest, md]) {
		assert.match(text, /fallback fb-single, test-provider\/strong, .*\): rejected — fallback still broken/);
		assert.doesNotMatch(text, /fallback fb-single, .*\): success/);
	}
});

test("r2 #6: single-model builder falling back to a ladder persona keeps ladder_history, per-model usage, and live node badge", async t => {
	const f = serviceFixture(t, ["builder-s", "reviewer", "fb-ladder"]);
	writePersona(f.cwd, "builder-s", ["model: test-provider/cheap"]);
	writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
	writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a, test-provider/fb-b"]);

	const run = await f.service.generate({
		topology: "chain",
		task: "r2 #6 single-model builder with fallback ladder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder-s", sub_task: "build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "review",
				decision: { on_reject: "build", structured_review: true, max_revisions: 1, fallback: { persona: "fb-ladder" } },
			},
		],
	}, model);
	const buildEntry = run.pane_manifest[0]!;
	const reviewEntry = run.pane_manifest[1]!;

	const b = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const rev = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
	await b.start();
	await rev.start();
	await b.beforeStart();
	await b.complete({ status: "success", summary: "single try 1" });
	await rev.beforeStart(notification(b, rev));
	await reject(rev, "reject 1");
	await b.beforeStart(notification(rev, b));
	await b.complete({ status: "success", summary: "single try 2" });
	await rev.beforeStart(notification(b, rev));
	await reject(rev, "reject 2");
	await b.shutdown("quit");
	markLeaseExited(f.cwd, run.session_dir, buildEntry.instance_id);
	markReadyExited(run.session_dir, buildEntry.instance_id);
	await f.service.statusWithCleanup(run.task_id);

	const esc = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!)!;
	const fb = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/fb-a"));
	await fb.start();
	await fb.beforeStart(fallbackRejectionWake(run.token, reviewEntry.instance_id, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc, run.session_dir));
	fb.hooks.get("message_end")!({
		type: "message_end",
		message: { role: "assistant", provider: "test-provider", model: "fb-a", usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 40 } },
	});
	await fb.complete({ status: "success", summary: "fb-a fixed it", detail: "done" });
	await rev.beforeStart(notification(fb, rev));
	await approve(rev, "approved fb-a");
	await fb.shutdown("quit");
	await rev.shutdown("quit");
	markReadyExited(run.session_dir, esc.fallback_instance_id);
	markReadyExited(run.session_dir, reviewEntry.instance_id);

	const st = await f.service.statusWithCleanup(run.task_id);
	const buildAgent = st.agents.find(a => a.node_id === "build")!;
	assert.equal(buildAgent.current_model, "test-provider/fb-a");
	assert.equal(buildAgent.ladder_rung, 1);
	assert.equal(buildAgent.ladder_total_rungs, 2);
	assert.ok(buildAgent.ladder_history, "expected ladder_history for single-model builder with fallback ladder");
	assert.equal(buildAgent.ladder_history.attempts.length, 3, "expected 2 single-model builder attempts + 1 fallback attempt");
	assert.equal(buildAgent.ladder_history.attempts[0]!.outcome, "rejected", "attempt 1 must be marked rejected");
	assert.match(buildAgent.ladder_history.attempts[0]!.reason ?? "", /reject 1/);
	assert.equal(buildAgent.ladder_history.attempts[1]!.outcome, "rejected", "attempt 2 must be marked rejected");
	assert.match(buildAgent.ladder_history.attempts[1]!.reason ?? "", /reject 2/);
	assert.ok(buildAgent.ladder_history.attempts.some(a => a.fallback_persona === "fb-ladder"));
	assert.deepEqual(buildAgent.ladder_history.usage_by_model, [
		{ model: "test-provider/fb-a", input: 200, cache_read: 0, cache_write: 0, output: 40, attempts: 1 },
	]);
	const report = await f.service.report(run.task_id, undefined, true, buildMarkdownReport, f.cwd);
	const digest = formatReportDigest(report.results);
	const md = readFileSync(report.report_md!, "utf8");
	for (const text of [digest, md]) {
		assert.match(text, /Attempt 1 \(test-provider\/cheap, .*\): rejected — reject 1/);
		assert.match(text, /Attempt 2 \(test-provider\/cheap, .*\): rejected — reject 2/);
		assert.doesNotMatch(text, /Attempt 1 \(test-provider\/cheap, .*\): success/);
	}
});

test("r3 Finding 1: fallback ladder ending partial then unreachable waits for allow_partial review and settles cleanly on approve and reject", async t => {
	for (const action of ["approve", "reject"] as const) {
		const f = serviceFixture(t, ["builder-l", "reviewer", "fb-ladder"]);
		writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x1"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-ladder", ["models: test-provider/fb-a, test-provider/fb-b"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `r3 Finding 1 fallback partial unreachable (${action})`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "build" },
				{
					node_id: "review",
					persona: "reviewer",
					dependency_policy: "allow_partial",
					sub_task: "review",
					decision: { on_reject: "build", structured_review: true, on_exhausted: "needs_attention", fallback: { persona: "fb-ladder" } },
				},
			],
		}, model);
		const buildEntry = run.pane_manifest[0]!;
		const reviewEntry = run.pane_manifest[1]!;

		const b1 = workerFromConfig(t, join(run.session_dir, `${buildEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(run.session_dir, `${reviewEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await b1.start();
		await rev.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "cheap failed" });
		await b1.shutdown("quit");
		markLeaseExited(f.cwd, run.session_dir, buildEntry.instance_id);
		markReadyExited(run.session_dir, buildEntry.instance_id);
		await advanceModelLadders(run);
		await f.service.statusWithCleanup(run.task_id);

		const esc = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!)!;
		// Fallback attempt 1 (fb-a): partial.
		const fb1 = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/fb-a"));
		await fb1.start();
		await fb1.beforeStart(escalationFailureWake(run.session_dir, run.token, esc.trigger_instance_id!, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc));
		await fb1.complete({ status: "partial", summary: "fb-a partial work", detail: "usable subset" });
		const fb1Prog = join(run.session_dir, `${esc.fallback_instance_id}.progress.json`);
		if (existsSync(fb1Prog)) atomicJson(fb1Prog, { ...readJson<Record<string, unknown>>(fb1Prog), state: "failed" });
		await fb1.shutdown("quit");
		markLeaseExited(f.cwd, run.session_dir, esc.fallback_instance_id);
		markReadyExited(run.session_dir, esc.fallback_instance_id);
		await advanceModelLadders(run);
		await f.service.statusWithCleanup(run.task_id);

		// Fallback attempt 2 (fb-b): unreachable.
		const s1 = readNodeSuccessions(run.session_dir, run.task_id, esc.fallback_instance_id)[0]!;
		assert.equal(s1.successor_model, "test-provider/fb-b");
		const fb2 = workerFromConfig(t, join(run.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/fb-b"));
		await fb2.start();
		await fb2.beforeStart(successionWake(run.session_dir, run.token, esc.fallback_instance_id, s1.successor_attempt_id, s1));
		await fb2.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
		await fb2.hooks.get("agent_settled")!({ aborted: false });
		const fb2Prog = join(run.session_dir, `${s1.successor_instance_id}.progress.json`);
		if (existsSync(fb2Prog)) atomicJson(fb2Prog, { ...readJson<Record<string, unknown>>(fb2Prog), state: "failed" });
		await fb2.shutdown("quit");
		markLeaseExited(f.cwd, run.session_dir, s1.successor_instance_id);
		markReadyExited(run.session_dir, s1.successor_instance_id);
		await advanceModelLadders(run);

		// While waiting for allow_partial review, build shows waiting on fb-a's rung with no outage error.
		const stWait = await f.service.statusWithCleanup(run.task_id);
		const buildWait = stWait.agents.find(a => a.node_id === "build")!;
		assert.equal(buildWait.execution, "waiting", `[${action}] expected waiting while partial awaits review`);
		assert.match(buildWait.execution_reason ?? "", /waiting for review of partial result/);
		assert.equal(buildWait.current_model, "test-provider/fb-a");
		assert.equal(buildWait.ladder_rung, 1);
		assert.equal(buildWait.error, undefined);

		const offerPath = handoffOfferPath(run.session_dir, `${reviewEntry.instance_id}.1`, esc.fallback_instance_id);
		assert.equal(existsSync(offerPath), true, `[${action}] expected review offer for fallback partial`);
		const offer = readJson<{ handoff_id: string; input_digest: string }>(offerPath);
		await rev.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: {
				customType: "coms-inbound",
				details: { sender_session: `session-${esc.fallback_instance_id}` },
				content: [
					`bootstrap-handoff:${run.token}:${esc.fallback_instance_id}`,
					`handoff-id: ${offer.handoff_id}`,
					`input-digest: ${offer.input_digest}`,
					`destination: ${reviewEntry.instance_id}.1`,
				].join("\n"),
			},
		});
		if (action === "approve") {
			await approve(rev, "approved fallback partial");
		} else {
			await reject(rev, "rejected fallback partial");
		}
		await rev.shutdown("quit");
		markReadyExited(run.session_dir, reviewEntry.instance_id);

		const stDone = await f.service.statusWithCleanup(run.task_id);
		const buildDone = stDone.agents.find(a => a.node_id === "build")!;
		assert.equal(buildDone.current_model, "test-provider/fb-a", `[${action}] model must come from final record (fb-a)`);
		assert.equal(buildDone.ladder_rung, 1, `[${action}] rung must come from final record (1)`);
		assert.equal(buildDone.ladder_total_rungs, 2);
		assert.equal(stDone.pending.includes("build"), false, `[${action}] build must not stay pending`);
		const fbFinal = readLadderFinal(run.session_dir, run.task_id, esc.fallback_instance_id)!;
		assert.equal(fbFinal.last_key, `${esc.fallback_instance_id}.${esc.fallback_attempt}`);
		if (action === "approve") {
			assert.equal(buildDone.execution, "succeeded");
			assert.equal(fbFinal.final_outcome, "success");
			assert.equal(stDone.outcome.state, "succeeded");
			assert.equal(stDone.escalation?.phase, "completed");
		} else {
			assert.equal(buildDone.execution, "needs_attention");
			assert.equal(fbFinal.final_outcome, "exhausted");
			assert.equal(stDone.outcome.state, "needs_attention");
			assert.equal(stDone.outcome.terminal, true, "exhausted fallback ladder must be terminal");
		}
		const report = await f.service.report(run.task_id);
		assert.ok(report.results.some(r => r.node_id === "build"), `[${action}] report must be produced`);
	}
});

test("r4 Finding 1 & #2: rejected single-model fallback preserves build succeeded and terminal; exhausted fallback ladder and exhausted ladder builder are terminal", async t => {
	// (a) Single-model builder + single-model fallback (no ladders at all), both on_exhausted values.
	for (const onExhausted of ["needs_attention", "failed"] as const) {
		const f = serviceFixture(t, ["builder-s", "reviewer", "fb-s"]);
		writePersona(f.cwd, "builder-s", ["model: test-provider/cheap"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-s", ["model: test-provider/strong"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `r4 single-model fallback (${onExhausted})`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-s", sub_task: "build" },
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "review",
					decision: { on_reject: "build", structured_review: true, max_revisions: 1, on_exhausted: onExhausted, fallback: { persona: "fb-s" } },
				},
			],
		}, model);
		const bEntry = run.pane_manifest[0]!;
		const rEntry = run.pane_manifest[1]!;
		const b = workerFromConfig(t, join(run.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(run.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await b.start();
		await rev.start();
		await b.beforeStart();
		await b.complete({ status: "success", summary: "try 1" });
		await rev.beforeStart(notification(b, rev));
		await reject(rev, "reject 1");
		await b.beforeStart(notification(rev, b));
		await b.complete({ status: "success", summary: "try 2" });
		await rev.beforeStart(notification(b, rev));
		await reject(rev, "reject 2");
		await b.shutdown("quit");
		markLeaseExited(f.cwd, run.session_dir, bEntry.instance_id);
		markReadyExited(run.session_dir, bEntry.instance_id);
		await f.service.statusWithCleanup(run.task_id);

		const esc = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!)!;
		const fb = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await fb.start();
		await fb.beforeStart(fallbackRejectionWake(run.token, rEntry.instance_id, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc, run.session_dir));
		await fb.complete({ status: "success", summary: "fb try", detail: "done" });
		await rev.beforeStart(notification(fb, rev));
		await reject(rev, "reject fb");
		await fb.shutdown("quit");
		await rev.shutdown("quit");
		markReadyExited(run.session_dir, esc.fallback_instance_id);
		markReadyExited(run.session_dir, rEntry.instance_id);

		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "succeeded", `single-model fallback (${onExhausted}): build must stay succeeded`);
		assert.equal(st.outcome.state, onExhausted, `single-model fallback (${onExhausted}): unexpected outcome state`);
		assert.equal(st.outcome.terminal, true, `single-model fallback (${onExhausted}): run must be terminal`);
	}

	// (b) One-rung fallback ladder, both on_exhausted values.
	for (const onExhausted of ["needs_attention", "failed"] as const) {
		const f = serviceFixture(t, ["builder-s", "reviewer", "fb-l"]);
		writePersona(f.cwd, "builder-s", ["model: test-provider/cheap"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(f.cwd, "fb-l", ["models: test-provider/strong"]);

		const run = await f.service.generate({
			topology: "chain",
			task: `r4 fallback ladder (${onExhausted})`,
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-s", sub_task: "build" },
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "review",
					decision: { on_reject: "build", structured_review: true, max_revisions: 1, on_exhausted: onExhausted, fallback: { persona: "fb-l" } },
				},
			],
		}, model);
		const bEntry = run.pane_manifest[0]!;
		const rEntry = run.pane_manifest[1]!;
		const b = workerFromConfig(t, join(run.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(run.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await b.start();
		await rev.start();
		await b.beforeStart();
		await b.complete({ status: "success", summary: "try 1" });
		await rev.beforeStart(notification(b, rev));
		await reject(rev, "reject 1");
		await b.beforeStart(notification(rev, b));
		await b.complete({ status: "success", summary: "try 2" });
		await rev.beforeStart(notification(b, rev));
		await reject(rev, "reject 2");
		await b.shutdown("quit");
		markLeaseExited(f.cwd, run.session_dir, bEntry.instance_id);
		markReadyExited(run.session_dir, bEntry.instance_id);
		await f.service.statusWithCleanup(run.task_id);

		const esc = readEscalation(run.session_dir, run.task_id, run.review_plan!.loops[0]!)!;
		const fb = workerFromConfig(t, join(run.session_dir, `${esc.fallback_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await fb.start();
		await fb.beforeStart(fallbackRejectionWake(run.token, rEntry.instance_id, `${esc.fallback_instance_id}.${esc.fallback_attempt}`, esc, run.session_dir));
		await fb.complete({ status: "success", summary: "fb try", detail: "done" });
		await rev.beforeStart(notification(fb, rev));
		await reject(rev, "reject fb");
		await fb.shutdown("quit");
		await rev.shutdown("quit");
		markReadyExited(run.session_dir, esc.fallback_instance_id);
		markReadyExited(run.session_dir, rEntry.instance_id);

		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, onExhausted, `fallback ladder (${onExhausted}): build state`);
		assert.equal(st.outcome.state, onExhausted, `fallback ladder (${onExhausted}): outcome state`);
		assert.equal(st.outcome.terminal, true, `fallback ladder (${onExhausted}): run must be terminal`);
	}

	// (c) Exhausted ladder builder (no fallback), on_exhausted: needs_attention -> terminal: true (r4 #2).
	{
		const f = serviceFixture(t, ["builder-l", "reviewer"]);
		writePersona(f.cwd, "builder-l", ["models: test-provider/cheap x1"]);
		writePersona(f.cwd, "reviewer", ["model: test-provider/rev"]);

		const run = await f.service.generate({
			topology: "chain",
			task: "r4 #2 exhausted ladder builder terminal",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder-l", sub_task: "build" },
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "review",
					decision: { on_reject: "build", on_exhausted: "needs_attention" },
				},
			],
		}, model);
		const bEntry = run.pane_manifest[0]!;
		const rEntry = run.pane_manifest[1]!;
		const b = workerFromConfig(t, join(run.session_dir, `${bEntry.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const rev = workerFromConfig(t, join(run.session_dir, `${rEntry.instance_id}.config.json`), makeModelOverrides("test-provider/rev"));
		await b.start();
		await rev.start();
		await b.beforeStart();
		await b.complete({ status: "success", summary: "try 1" });
		await rev.beforeStart(notification(b, rev));
		await rev.complete({ status: "success", summary: "reject 1", outputs: { verdict: "changes_requested" } });
		await b.shutdown("quit");
		await rev.shutdown("quit");
		markReadyExited(run.session_dir, bEntry.instance_id);
		markReadyExited(run.session_dir, rEntry.instance_id);

		const st = await f.service.statusWithCleanup(run.task_id);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		assert.equal(st.agents.find(a => a.node_id === "review")?.execution, "needs_attention");
		assert.equal(st.outcome.state, "needs_attention");
		assert.equal(st.outcome.terminal, true, "exhausted ladder builder must be terminal");
	}
});
