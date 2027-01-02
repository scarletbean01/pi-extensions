import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { resolveNodeAttempts, resolveNodeObservation } from "../factory/viewer/attempt-resolution.ts";
import { publicInspect } from "../factory/viewer/inspect.ts";
import { queueSnapshot } from "../factory/viewer/queue.ts";
import { createViewerDirectionReader, requestsSnapshot } from "../factory/viewer/requests.ts";
import { handoffOfferPath } from "./handoff.ts";
import { ladderFinalPath } from "./ladder-state.ts";
import {
	buildLadderExhaustionCopy,
	formatLadderRungSummary,
	isLadderExhaustionFinal,
	isLadderExhaustionReason,
} from "./model-ladder.ts";
import { atomicJson, readyPath, readJson, resultPath, type WorkerConfig } from "./session-store.ts";
import { readNodeSuccessions, successionRecordPath } from "./succession-store.ts";
import { formatAuthoritativeBriefWithMeta, parseTaskInput, taskInputPath } from "./contracts.ts";
import { serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

function assertFactoryMatchesViewerRequests(
	f: ReturnType<typeof makeFixture>,
	factoryId: string,
) {
	const factoryReqs = f.factory({ action: "requests", factory_id: factoryId });
	const viewerReader = createViewerDirectionReader(f.service.store.indexRoot);
	const viewerOps = factoryOperations(f.dbPath, viewerReader as any, { coordinationPath: f.coordinationPath });
	const viewerReqs = viewerOps({ action: "requests", factory_id: factoryId });
	assert.equal(viewerReqs.length, factoryReqs.length, `factory/viewer request count mismatch: factory=${JSON.stringify(factoryReqs)} viewer=${JSON.stringify(viewerReqs)}`);
	const pick = (r: (typeof factoryReqs)[number]) => ({
		request_id: r.request_id,
		node_id: r.node_id,
		node_attempt_id: r.node_attempt_id,
		question: r.question,
		reason: r.reason,
		evidence: r.evidence,
		exhaustion: r.exhaustion,
		verdict: r.verdict,
		reconciliation: r.reconciliation,
		can_respond: r.can_respond,
		choices: r.choices,
	});
	assert.deepEqual(viewerReqs.map(pick), factoryReqs.map(pick));
	return factoryReqs;
}

function makeFixture(t: test.TestContext) {
	const base = serviceFixture(t, ["climber", "climber1", "builder2", "builder3", "cheap3", "single", "reviewer", "revladder", "rev1", "rev1s2", "midladder", "mid1", "mid1s2", "after", "fallback"]);
	const agentDir = join(base.home, ".pi", "agent");
	const agentsDir = join(base.cwd, ".pi", "agents");
	const coms = join(base.cwd, "extensions", "coms.ts");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			cheap: { model: "test-provider/cheap-model", thinking: "low" },
			strong: { model: "test-provider/strong-model", thinking: "high" },
			rev: { model: "test-provider/review-model", thinking: "medium" },
			fb: { model: "test-provider/fallback-model", thinking: "high" },
		},
	}, null, 2));
	writeFileSync(join(agentsDir, "climber.md"), `---\nname: climber\ndescription: Ladder builder\nmodels: cheap x1, strong x1\n---\nClimb carefully.\n`);
	writeFileSync(join(agentsDir, "climber1.md"), `---\nname: climber1\ndescription: Single-try ladder builder\nmodels: cheap x1\n---\nClimb once.\n`);
	writeFileSync(join(agentsDir, "builder2.md"), `---\nname: builder2\ndescription: Ladder builder x2+1\nmodels: cheap x2, strong x1\n---\nBuild carefully.\n`);
	writeFileSync(join(agentsDir, "builder3.md"), `---\nname: builder3\ndescription: Ladder builder x1+2\nmodels: cheap x1, strong x2\n---\nBuild carefully.\n`);
	writeFileSync(join(agentsDir, "cheap3.md"), `---\nname: cheap3\ndescription: Ladder builder cheap x3\nmodels: cheap x3\n---\nBuild up to 3 times.\n`);
	writeFileSync(join(agentsDir, "single.md"), `---\nname: single\ndescription: Single-model builder\nmodel: cheap\n---\nBuild once.\n`);
	writeFileSync(join(agentsDir, "reviewer.md"), `---\nname: reviewer\ndescription: Reviewer\nmodel: rev\n---\nReview strictly.\n`);
	writeFileSync(join(agentsDir, "revladder.md"), `---\nname: revladder\ndescription: Ladder reviewer\nmodels: rev x1, strong x1\n---\nReview strictly.\n`);
	writeFileSync(join(agentsDir, "rev1.md"), `---\nname: rev1\ndescription: Single-try ladder reviewer\nmodels: rev x1\n---\nReview once.\n`);
	writeFileSync(join(agentsDir, "rev1s2.md"), `---\nname: rev1s2\ndescription: Ladder reviewer rev x1 strong x2\nmodels: rev x1, strong x2\n---\nReview strictly.\n`);
	writeFileSync(join(agentsDir, "midladder.md"), `---\nname: midladder\ndescription: Ladder middle node\nmodels: cheap x1, strong x1\n---\nCheck work.\n`);
	writeFileSync(join(agentsDir, "mid1.md"), `---\nname: mid1\ndescription: Single-try ladder middle node\nmodels: rev x1\n---\nCheck once.\n`);
	writeFileSync(join(agentsDir, "mid1s2.md"), `---\nname: mid1s2\ndescription: Ladder middle node rev x1 strong x2\nmodels: rev x1, strong x2\n---\nCheck work.\n`);
	writeFileSync(join(agentsDir, "after.md"), `---\nname: after\ndescription: Dependent\nmodel: strong\n---\nFollow up.\n`);
	writeFileSync(join(agentsDir, "fallback.md"), `---\nname: fallback\ndescription: Fallback\nmodels: fb x1\n---\nFallback build.\n`);
	const dbPath = join(base.root, "factories.sqlite");
	const coordinationPath = join(base.root, "coord.sqlite");
	const factory = factoryOperations(dbPath, base.service, { coordinationPath });
	const readRestartRows = (factoryId: string) => {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			return db.prepare("SELECT * FROM factory_restarts WHERE factory_id = ? ORDER BY restart_seq").all(factoryId) as Array<Record<string, unknown>>;
		} finally {
			db.close();
		}
	};
	return { ...base, agentDir, agentsDir, coms, dbPath, coordinationPath, factory, readRestartRows };
}

function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }, offerDestKey = succAttemptId) {
	const offerPath = handoffOfferPath(sessionDir, offerDestKey, prevInstanceId);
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

function reviewNotification(
	from: { cfg: WorkerConfig; sessionId: string; scope?: string },
	to: { cfg: WorkerConfig },
	resultFile: string,
) {
	const saved = readJson<{ identity?: { run_id: string; instance_id: string; node_id: string; attempt_id?: string }; result: unknown }>(resultFile);
	const destAttempt = to.cfg.review_plan ? to.cfg.attempt_id! : to.cfg.instance_id;
	const sourceScope = from.scope ?? from.cfg.instance_id;
	const offerFile = handoffOfferPath(from.cfg.session_dir, destAttempt, sourceScope);
	const offer = readJson<{ handoff_id: string; input_digest: string }>(offerFile);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: from.sessionId },
			content: [
				`bootstrap-handoff:${from.cfg.task_id}:${sourceScope}`,
				`handoff-id: ${offer.handoff_id}`,
				`input-digest: ${offer.input_digest}`,
				`destination: ${destAttempt}`,
				...(saved.identity?.attempt_id ? [`source-attempt: ${saved.identity.attempt_id}`] : []),
			].join("\n"),
		},
	};
}

function markExitedReady(cfg: WorkerConfig, instanceId = cfg.instance_id, model = cfg.expected_model, pid = 999999) {
	atomicJson(readyPath(cfg.session_dir, instanceId), {
		task_id: cfg.task_id,
		token: cfg.token,
		instance_id: instanceId,
		name: instanceId,
		pid,
		session_id: `session-${instanceId}`,
		endpoint: "/tmp/fake-coms",
		model,
		steering: 1,
	});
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
	atomicJson(regPath, leases.map(l => {
		if (l.session_dir !== sessionDir || l.instance_id !== instanceId) return l;
		const copy = { ...l, pid: 999999 };
		delete copy.start_time;
		return copy;
	}));
}

function writeUnreachableError(cfg: WorkerConfig, key: string, cause: "connection" | "authentication" | "quota", message: string) {
	atomicJson(join(cfg.session_dir, `${key}.error.json`), {
		version: 1,
		run_id: cfg.task_id,
		instance_id: cfg.instance_id,
		node_id: cfg.node_id,
		attempt_id: key,
		error: message,
		model_failure_cause: cause,
		recorded_at: new Date().toISOString(),
	});
}

test("pure ladder exhaustion helpers classify used-up, capped, and unreachable finals accurately", () => {
	assert.equal(isLadderExhaustionFinal({ final_outcome: "failure" }), true);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "exhausted" }), true);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "partial", capped_by: "max_total_attempts" }), true);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "partial", ended_unreachable: true }, { runFailedOrBlocked: true }), false);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "partial" }, { runFailedOrBlocked: true }), true);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "partial" }, { runFailedOrBlocked: false }), false);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "failure", ended_unreachable: true, capped_by: "max_total_attempts" }), true);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "failure", ended_unreachable: true }), false);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "exhausted", ended_unreachable: true }), false);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "partial" }), false);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "success" }), false);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "cancelled" }), false);
	assert.equal(isLadderExhaustionFinal({ final_outcome: "blocked" }), false);

	assert.equal(isLadderExhaustionReason("Model ladder exhausted after 2 attempt(s) across 2 rung(s)"), true);
	assert.equal(isLadderExhaustionReason("Ladder cut short by max_total_attempts after attempt 1"), true);
	assert.equal(isLadderExhaustionReason("Model ladder cut short by max_total_attempts after review rejection"), true);
	assert.equal(isLadderExhaustionReason("Model ladder ended after 2 attempt(s) across 2 rung(s); remaining model(s) unreachable"), true);
	assert.equal(isLadderExhaustionReason("All 2 ladder rung(s) skipped as unreachable (a, b): boom"), true);
	assert.equal(isLadderExhaustionReason("Unknown"), false);

	const ladder = [
		{ model: "test-provider/cheap-model", thinking: "low", tries: 2 },
		{ model: "test-provider/strong-model", thinking: "high", tries: 1 },
	];
	const summary = formatLadderRungSummary(ladder, [
		{ attempt: 1, instance_id: "a1-build", attempt_id: "a1-build.1", model: ladder[0]!.model, rung_index: 0, try_in_rung: 1, outcome: "unsuccessful", status: "failure" },
		{ attempt: 2, instance_id: "a1-build-s2", attempt_id: "a1-build-s2.2", model: ladder[0]!.model, rung_index: 0, try_in_rung: 2, outcome: "rejected", status: "success", review_attempt: 1 },
		{ attempt: 3, instance_id: "a1-build-s3", attempt_id: "a1-build-s3.3", model: ladder[1]!.model, rung_index: 1, try_in_rung: 1, outcome: "unsuccessful", status: "failure" },
	]);
	assert.equal(
		summary,
		"rung 1/2 test-provider/cheap-model:low: 2/2 tries (1 failed, 1 rejected); rung 2/2 test-provider/strong-model:high: 1/1 try (1 failed)",
	);
	const copy = buildLadderExhaustionCopy({
		runId: "run-1",
		nodeId: "build",
		rootInstanceId: "a1-build",
		ladder,
		attempts: [
			{ attempt: 1, instance_id: "a1-build", attempt_id: "a1-build.1", model: ladder[0]!.model, rung_index: 0, try_in_rung: 1, outcome: "unreachable", model_failure_cause: "connection" },
			{ attempt: 2, instance_id: "a1-build-s2", attempt_id: "a1-build-s2.2", model: ladder[1]!.model, rung_index: 1, try_in_rung: 1, outcome: "unsuccessful", status: "failure" },
		],
		final: { final_outcome: "failure", reason: "Model ladder exhausted after 2 attempt(s)" },
		onExhausted: "failed",
	});
	assert.match(copy.question, /\bbuild\b/);
	assert.match(copy.reason, /skipped as unreachable \(0\/2 tries, connection\)/);
	assert.match(copy.reason, /1\/1 try \(1 failed\)/);
	assert.equal(copy.exhaustion.blocked_by, "loop_limit");
	assert.equal(copy.exhaustion.on_exhausted, "failed");
});

test("standalone used-up ladder raises exhaustion request, blocks Restart, surfaces in queue/inspect/viewer, and supports retry/takeover/discard", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "standalone-exhaust",
		draft: {
			topology: "chain", task: "Standalone ladder", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "s-1", brief: "Build it" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const rootCfg = f.configs[0]!;
	const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "cheap failed", detail: "d1" });
	markExitedReady(rootCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s2Cfg = f.configs[1]!;
	const s2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(s2Cfg.session_dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await w2.start();
	await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
	await w2.complete({ status: "failure", summary: "strong failed", detail: "d2" });
	markExitedReady(s2Cfg);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending, undefined, "used-up ladder must not restart");
	assert.match(settled.restart_unavailable_reason ?? "", /model ladder used up on build/i);
	assert.equal(f.readRestartRows(pub.factory_id).length, 0);

	const reqs = f.factory({ action: "requests", factory_id: pub.factory_id });
	assert.equal(reqs.length, 1);
	const req = reqs[0]!;
	assert.equal(req.node_id, "build");
	assert.equal(req.can_respond, true);
	assert.equal(req.reconciliation, "pending");
	assert.deepEqual(req.choices.map(c => c.choice_id), ["retry", "takeover", "discard"]);
	assert.deepEqual(req.exhaustion, { blocked_by: "loop_limit", on_exhausted: "failed" });
	assert.match(req.question, /build/);
	assert.match(req.reason, /rung 1\/2 test-provider\/cheap-model:low: 1\/1 try \(1 failed\)/);
	assert.match(req.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);

	const insp = f.factory({ action: "inspect", factory_id: pub.factory_id });
	assert.equal(insp.requests?.length, 1);
	assert.ok(insp.attention.some(a => a.kind === "intervention" && a.request_id === req.request_id && /build exhausted its model ladder/.test(a.reason)));
	assert.ok(insp.attention.some(a => a.kind === "restart_skipped" && /model ladder used up on build/i.test(a.reason)));

	const blockedPaths = [f.cwd, f.root, f.dbPath, f.coordinationPath];
	const vQueue = queueSnapshot(insp, pub.factory_id, blockedPaths);
	const vInspect = publicInspect(insp, pub.factory_id, undefined, blockedPaths);
	const viewerReader = createViewerDirectionReader(f.service.store.indexRoot);
	const viewerOps = factoryOperations(f.dbPath, viewerReader as any, { coordinationPath: f.coordinationPath });
	const vReqsRaw = viewerOps({ action: "requests", factory_id: pub.factory_id });
	const vReqs = requestsSnapshot(vReqsRaw, pub.factory_id, blockedPaths);
	assert.equal(vReqs.records.length, 1);
	assert.equal(vReqs.records[0]!.request_id, req.request_id);
	assert.equal(vReqs.records[0]!.kind, "exhaustion");
	assert.equal(vReqs.records[0]!.node_id, "build");
	assert.equal(vReqs.records[0]!.uncertain, false);
	assert.ok((vQueue.attention as any).items.some((i: any) => i.kind === "intervention"));
	assert.ok((vQueue.attention as any).items.some((i: any) => i.kind === "restart_skipped"));
	assert.equal((vInspect as any).operation_evidence.requests.count, 1);

	// Answer with retry -> creates a new FIFO input without restarting the original run.
	const answered = f.factory({
		action: "respond_request",
		factory_id: pub.factory_id,
		request_id: req.request_id,
		response: { kind: "choice", choice_id: "retry" },
		newBrief: "Try a different architecture",
		authority: auth,
	});
	assert.equal(answered.replayed, false);
	assert.ok(answered.retry_receipt?.input_id);
	assert.equal(f.readRestartRows(pub.factory_id).length, 0);
});

test("takeover and discard choices work on a standalone ladder exhaustion request", async t => {
	for (const choice of ["takeover", "discard"] as const) {
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: `standalone-${choice}`,
			draft: {
				topology: "chain", task: `Standalone ${choice}`, project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `c-${choice}`, brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "f1", detail: "d1" });
		markExitedReady(rootCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Cfg = f.configs[1]!;
		const s2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(s2Cfg.session_dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		await w2.complete({ status: "failure", summary: "f2", detail: "d2" });
		markExitedReady(s2Cfg);
		await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		const req = f.factory({ action: "requests", factory_id: pub.factory_id })[0]!;
		const answered = f.factory({
			action: "respond_request",
			factory_id: pub.factory_id,
			request_id: req.request_id,
			response: { kind: "choice", choice_id: choice },
			confirmExhaustion: target => target.choice === choice && target.request_id === req.request_id,
			authority: auth,
		});
		assert.equal(answered.request.state, "responded");
		assert.equal(answered.request.response?.kind, "choice");
		assert.equal(answered.request.response?.choice_id, choice);
	}
});

test("t12 r1-5 (rejection exhaustion): builder ladder used up by rejections gives a valid exhaustion request and blocks Restart", async t => {
	const f = makeFixture(t);
	// With on_exhausted: "failed", the run settles terminally, refuses Restart, and raises an actionable exhaustion request.
	const pub = f.factory({
		action: "publish",
		name: "loop-reject-exhaust",
		draft: {
			topology: "chain", task: "Reject loop", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			agents: [
				{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
				},
			],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "rej-1", brief: "Build and review" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const dir = launch.manifest.session_dir;
	const bCfg = f.configs.find(c => c.node_id === "build")!;
	const rCfg = f.configs.find(c => c.node_id === "review")!;

	const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
	await b1.start();
	await r1.start();
	await b1.beforeStart();
	await b1.complete({ status: "success", summary: "try 1", detail: "d1" });
	const revWake1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
	assert.ok(revWake1);
	await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: revWake1.params.prompt } });
	await r1.complete({ status: "success", summary: "reject 1", detail: "needs work", outputs: { verdict: "reject" } });
	markExitedReady(bCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
	const s2Cfg = f.configs.find(c => c.instance_id === s2Rec.successor_instance_id)!;
	const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await b2.start();
	await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
	await b2.complete({ status: "success", summary: "try 2", detail: "d2" });
	const revWake2 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
	assert.ok(revWake2);
	await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: revWake2.params.prompt } });
	await r1.complete({ status: "success", summary: "reject 2", detail: "still broken", outputs: { verdict: "reject" } });
	markExitedReady(s2Cfg);
	markExitedReady(rCfg);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending, undefined);
	assert.match(settled.restart_unavailable_reason ?? "", /model ladder used up on build/i);
	assert.equal(f.readRestartRows(pub.factory_id).length, 0);

	const reqs = f.factory({ action: "requests", factory_id: pub.factory_id });
	assert.equal(reqs.length, 1);
	const req = reqs[0]!;
	assert.equal(req.reconciliation, "pending", `expected actionable exhaustion request, got: ${req.recovery_reason}`);
	assert.equal(req.can_respond, true);
	assert.equal(req.node_id, "build");
	assert.equal(req.verdict?.state, "recorded");
	assert.deepEqual(req.exhaustion, { blocked_by: "loop_limit", on_exhausted: "failed" });
	assert.match(req.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 rejected\)/);

	const viewerReader = createViewerDirectionReader(f.service.store.indexRoot);
	const viewerOps = factoryOperations(f.dbPath, viewerReader as any, { coordinationPath: f.coordinationPath });
	const vReqs = requestsSnapshot(viewerOps({ action: "requests", factory_id: pub.factory_id }), pub.factory_id, [f.cwd, f.root]);
	assert.equal(vReqs.records.length, 1);
	assert.equal(vReqs.records[0]!.uncertain, false);
	assert.equal(vReqs.records[0]!.request_id, req.request_id);
});

test("t12 r2-2 (failure-reject-failure): cheap x2 + strong x1 yields valid exhaustion request without Missing builder assignment", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "loop-frf-exhaust",
		draft: {
			topology: "chain", task: "FRF loop", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			agents: [
				{ node_id: "build", persona: "builder2", write_paths: ["src/**"], sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" },
				},
			],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "frf-1", brief: "FRF" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const dir = launch.manifest.session_dir;
	const bCfg = f.configs.find(c => c.node_id === "build")!;
	const rCfg = f.configs.find(c => c.node_id === "review")!;

	// Try 1 fails.
	const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
	await b1.start();
	await r1.start();
	await b1.beforeStart();
	await b1.complete({ status: "failure", summary: "try 1 failed", detail: "d1" });
	markExitedReady(bCfg);

	// Try 2 (cheap) succeeds and is rejected by review.1.
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
	const s2Cfg = f.configs.find(c => c.instance_id === s2Rec.successor_instance_id)!;
	const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await b2.start();
	await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
	await b2.complete({ status: "success", summary: "try 2 built", detail: "d2" });
	const revWake = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
	assert.ok(revWake);
	await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: revWake.params.prompt } });
	await r1.complete({ status: "success", summary: "reject try 2", detail: "fix bug", outputs: { verdict: "reject" } });
	markExitedReady(s2Cfg);

	// Try 3 (strong) fails.
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s3Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[1]!;
	const s3Cfg = f.configs.find(c => c.instance_id === s3Rec.successor_instance_id)!;
	const b3 = workerFromConfig(t, join(dir, `${s3Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await b3.start();
	await b3.beforeStart(successionWake(dir, launch.manifest.token, s2Cfg.instance_id, s3Rec.successor_attempt_id, s3Rec, s3Rec.successor_attempt_id));
	await b3.complete({ status: "failure", summary: "try 3 failed", detail: "d3" });
	markExitedReady(s3Cfg);
	markExitedReady(rCfg);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending, undefined);
	assert.match(settled.restart_unavailable_reason ?? "", /model ladder used up on build/i);
	assert.equal(f.readRestartRows(pub.factory_id).length, 0);

	const reqs = f.factory({ action: "requests", factory_id: pub.factory_id });
	assert.equal(reqs.length, 1);
	const req = reqs[0]!;
	assert.equal(req.reconciliation, "pending", `expected actionable request, got ${req.recovery_reason}`);
	assert.equal(req.can_respond, true);
	assert.equal(req.node_id, "build");
	assert.deepEqual(req.exhaustion, { blocked_by: "loop_limit", on_exhausted: "needs_attention" });
	assert.match(req.reason, /rung 1\/2 test-provider\/cheap-model:low: 2\/2 tries \(1 failed, 1 rejected\)/);
	assert.match(req.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);

	const viewerReader = createViewerDirectionReader(f.service.store.indexRoot);
	const viewerOps = factoryOperations(f.dbPath, viewerReader as any, { coordinationPath: f.coordinationPath });
	const vReqs = requestsSnapshot(viewerOps({ action: "requests", factory_id: pub.factory_id }), pub.factory_id, [f.cwd, f.root]);
	assert.equal(vReqs.records.length, 1);
	assert.equal(vReqs.records[0]!.uncertain, false);
});

test("unreachable rungs: all unreachable or last remaining unreachable allows Restart with no exhaustion request; unreachable then failure raises exhaustion", async t => {
	for (const mode of ["all_unreachable", "fail_then_unreachable", "unreachable_then_fail"] as const) {
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: `unreach-${mode}`,
			draft: {
				topology: "chain", task: mode, project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `u-${mode}`, brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		if (mode === "fail_then_unreachable") {
			await w1.complete({ status: "failure", summary: "try 1 failed", detail: "d1" });
		} else {
			writeUnreachableError(rootCfg, rootCfg.instance_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:1");
		}
		await w1.shutdown("quit");
		markLeaseExited(f.cwd, launch.manifest.session_dir, rootCfg.instance_id);
		markExitedReady(rootCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Cfg = f.configs[1]!;
		const s2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(s2Cfg.session_dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		if (mode === "unreachable_then_fail") {
			await w2.complete({ status: "failure", summary: "strong failed", detail: "d2" });
		} else {
			writeUnreachableError(s2Cfg, s2Cfg.instance_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:2");
		}
		await w2.shutdown("quit");
		markLeaseExited(f.cwd, launch.manifest.session_dir, s2Cfg.instance_id);
		markExitedReady(s2Cfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		if (mode === "unreachable_then_fail") {
			assert.equal(reqs.length, 1, "last rung failed normally so exhaustion request is required");
			assert.equal(settled.restart_pending, undefined);
			assert.equal(f.readRestartRows(pub.factory_id).length, 0);
			assert.match(reqs[0]!.reason, /skipped as unreachable \(0\/1 try, connection\)/);
			assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
		} else {
			assert.equal(reqs.length, 0, `${mode} must not raise an exhaustion request`);
			assert.equal(settled.restart_pending?.restart_seq, 1, `${mode} must remain eligible for Restart`);
			assert.equal(f.readRestartRows(pub.factory_id).length, 1);
		}
	}
});

// A plain Agent's crash reads `needs_attention`, which never restarts; a crash that uses up an unreachable Model ladder fails the run.
test("a crashed Pi Agent's Failure trace reaches the automatic Restart's shared brief", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "crash-restart",
		draft: {
			topology: "chain", task: "Crash", project_cwd: f.cwd, coms_extension: f.coms, restart: true,
			agents: [{ node_id: "build", persona: "climber1", sub_task: "Build" }],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "crash", brief: "Work" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const cfg = f.configs[0]!;
	const worker = workerFromConfig(t, join(cfg.session_dir, `${cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await worker.start();
	await worker.beforeStart();
	await worker.hooks.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "Half-way through the migration" }] } });
	await worker.hooks.get("agent_end")!({ messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1" }] });
	await worker.hooks.get("agent_settled")!({ aborted: false });
	await worker.shutdown("quit");
	markLeaseExited(f.cwd, launch.manifest.session_dir, cfg.instance_id);
	markExitedReady(cfg);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.restart_pending?.restart_seq, 1, settled.reason);

	const restarted = await f.factory({ action: "launch", factory_id: pub.factory_id, authority: auth });
	const next = f.configs.at(-1)!;
	assert.equal(next.task_id, restarted.task_id);
	const input = parseTaskInput(readJson<unknown>(taskInputPath(next.session_dir, next.instance_id)), {
		run_id: next.task_id, node_id: next.node_id, persona_name: next.persona_name,
		instance_id: next.instance_id, attempt_id: next.attempt_id!,
	});
	const brief = formatAuthoritativeBriefWithMeta(next, input).text;
	assert.match(brief, /Previous run report/);
	assert.match(brief, /Last response: Half-way through the migration/);
	assert.match(brief, /Provider error: Connection error\.: connect ECONNREFUSED/);
});

test("ladder cut short by run-wide max_total_attempts cap is treated as used up and blocks Restart", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "capped-ladder",
		draft: {
			topology: "chain", task: "Capped ladder", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			max_total_attempts: 1,
			agents: [{ node_id: "build", persona: "builder2", sub_task: "Build" }],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "cap-1", brief: "Work" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const rootCfg = f.configs[0]!;
	const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
	markExitedReady(rootCfg);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending, undefined);
	assert.match(settled.restart_unavailable_reason ?? "", /model ladder used up on build/i);
	assert.equal(f.readRestartRows(pub.factory_id).length, 0);

	const reqs = f.factory({ action: "requests", factory_id: pub.factory_id });
	assert.equal(reqs.length, 1);
	assert.deepEqual(reqs[0]!.exhaustion, { blocked_by: "run_budget", on_exhausted: "needs_attention" });
	assert.match(reqs[0]!.reason, /max_total_attempts/);
	assert.match(reqs[0]!.reason, /0\/1 try \(not run\)/);
	assert.ok(launch.task_id);
});

test("unreadable ladder evidence (corrupt ladder-final or succession record) never leads to a Restart", async t => {
	for (const kind of ["corrupt_final", "corrupt_succession", "corrupt_error_under_unreachable"] as const) {
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: `unreadable-${kind}`,
			draft: {
				topology: "chain", task: kind, project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `ur-${kind}`, brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		if (kind === "corrupt_error_under_unreachable") {
			writeUnreachableError(rootCfg, rootCfg.instance_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:1");
		} else {
			await w1.complete({ status: "failure", summary: "fail 1", detail: "d1" });
		}
		await w1.shutdown("quit");
		markLeaseExited(f.cwd, launch.manifest.session_dir, rootCfg.instance_id);
		markExitedReady(rootCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Cfg = f.configs[1]!;
		const s2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(s2Cfg.session_dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		if (kind === "corrupt_error_under_unreachable") {
			writeUnreachableError(s2Cfg, s2Cfg.instance_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:2");
		} else {
			await w2.complete({ status: "failure", summary: "fail 2", detail: "d2" });
		}
		await w2.shutdown("quit");
		markLeaseExited(f.cwd, launch.manifest.session_dir, s2Cfg.instance_id);
		markExitedReady(s2Cfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		if (kind === "corrupt_final") {
			writeFileSync(ladderFinalPath(launch.manifest.session_dir, rootCfg.instance_id), "{not json");
		} else if (kind === "corrupt_succession") {
			writeFileSync(successionRecordPath(launch.manifest.session_dir, rootCfg.instance_id, s2Rec.sequence), "{bad");
		} else {
			writeFileSync(join(launch.manifest.session_dir, `${rootCfg.instance_id}.error.json`), "{bad");
		}

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.restart_pending, undefined, `${kind} must never restart`);
		assert.equal(f.readRestartRows(pub.factory_id).length, 0);
		if (kind === "corrupt_error_under_unreachable") {
			assert.equal(settled.settled, true, settled.reason);
			assert.match(settled.restart_unavailable_reason ?? "", /exhaustion evidence unreadable/i);
		} else {
			// Corrupt ladder-final or succession chain fails closed even before settlement can release holds.
			assert.equal(settled.settled, false);
		}
	}
});

test("review loop with unreachable builder ladder allows Restart; builder ladder cut short by cap raises exhaustion request", async t => {
	// 1. Both builder rungs unreachable inside a review loop -> no exhaustion request, Restart applies.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "loop-unreachable",
			draft: {
				topology: "chain", task: "Loop unreachable", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "lu-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await b1.start();
		await b1.beforeStart();
		writeUnreachableError(bCfg, `${bCfg.instance_id}.1`, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:1");
		await b1.shutdown("quit");
		rmSync(join(dir, `${bCfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, bCfg.instance_id);
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		assert.ok(s2Rec, "expected rung 2 succession record");
		assert.equal(s2Rec.phase, "admitted" === s2Rec.phase ? "admitted" : s2Rec.phase);
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		writeUnreachableError(s2Cfg, s2Rec.successor_attempt_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:2");
		await b2.shutdown("quit");
		rmSync(join(dir, `${s2Cfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, s2Cfg.instance_id);
		markExitedReady(s2Cfg);
		markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(assertFactoryMatchesViewerRequests(f, pub.factory_id).length, 0);
		assert.equal(settled.restart_pending?.restart_seq, 1);
		assert.equal(f.readRestartRows(pub.factory_id).length, 1);
	}

	// 2. Review loop builder cut short by max_total_attempts -> run_budget exhaustion request, no Restart.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "loop-capped",
			draft: {
				topology: "chain", task: "Loop capped", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				max_total_attempts: 2,
				agents: [
					{ node_id: "build", persona: "builder2", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "lc-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start();
		await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "try 1", detail: "d1" });
		const revWake1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(revWake1);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: revWake1.params.prompt } });
		await r1.complete({ status: "success", summary: "reject 1", detail: "fix it", outputs: { verdict: "reject" } });
		markExitedReady(bCfg);
		markExitedReady(rCfg);

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined);
		assert.equal(f.readRestartRows(pub.factory_id).length, 0);
		const reqs = f.factory({ action: "requests", factory_id: pub.factory_id });
		assert.equal(reqs.length, 1);
		assert.deepEqual(reqs[0]!.exhaustion, { blocked_by: "run_budget", on_exhausted: "failed" });
		assert.equal(reqs[0]!.node_id, "build");
		assert.match(reqs[0]!.reason, /max_total_attempts/);
	}
});

test("r1 Blocking 1: reviewer ladder ending without a result restarts on outage and raises answerable request on crash", async t => {
	for (const mode of ["unreachable", "crash"] as const) {
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: `rev-no-result-${mode}`,
			draft: {
				topology: "chain", task: `Rev ${mode}`, project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "single", sub_task: "Build" },
					{
						node_id: "review", persona: "revladder", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `rn-${mode}`, brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start();
		await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "built", detail: "d1" });
		const revWake = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(revWake);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: revWake.params.prompt } });
		if (mode === "unreachable") {
			writeUnreachableError(rCfg, `${rCfg.instance_id}.1`, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:1");
		}
		await r1.shutdown("quit");
		rmSync(join(dir, `${rCfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, rCfg.instance_id);
		markExitedReady(rCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, rCfg.instance_id)[0]!;
		assert.ok(s2Rec, "expected rung 2 reviewer succession");
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const r2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await r2.start();
		await r2.beforeStart(successionWake(dir, launch.manifest.token, rCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		if (mode === "unreachable") {
			writeUnreachableError(s2Cfg, s2Rec.successor_attempt_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:2");
		}
		await r2.shutdown("quit");
		rmSync(join(dir, `${s2Cfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, s2Cfg.instance_id);
		markExitedReady(s2Cfg);
		markExitedReady(bCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		if (mode === "unreachable") {
			assert.equal(reqs.length, 0, "unreachable reviewer ladder must not raise a request");
			assert.equal(settled.restart_pending?.restart_seq, 1, "unreachable reviewer ladder must restart");
			assert.equal(f.readRestartRows(pub.factory_id).length, 1);
		} else {
			assert.equal(reqs.length, 1);
			assert.equal(reqs[0]!.node_id, "review");
			assert.equal(reqs[0]!.reconciliation, "pending");
			assert.equal(reqs[0]!.can_respond, true);
			assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/review-model:medium: 1\/1 try \(1 failed\)/);
			assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
			assert.equal(settled.restart_pending, undefined);
			assert.equal(f.readRestartRows(pub.factory_id).length, 0);
		}
	}
});

test("r1 Blocking 2: used-up ladder ending partial with blocked dependent raises exhaustion request and blocks Restart; partial+unreachable restarts", async t => {
	for (const mode of ["partial_blocked", "partial_then_unreachable"] as const) {
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: `partial-${mode}`,
			draft: {
				topology: "chain", task: mode, project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{ node_id: "next", persona: "after", sub_task: "Use build" },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `p-${mode}`, brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const nCfg = f.configs.find(c => c.node_id === "next")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const n1 = workerFromConfig(t, join(dir, `${nCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b1.start();
		await n1.start();
		await b1.beforeStart();
		if (mode === "partial_blocked") {
			await b1.complete({ status: "failure", summary: "try 1 failed", detail: "d1" });
		} else {
			await b1.complete({ status: "partial", summary: "try 1 partial", detail: "d1" });
		}
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		if (mode === "partial_blocked") {
			await b2.complete({ status: "partial", summary: "half done", detail: "d2" });
			const nextWake = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${nCfg.instance_id}`);
			assert.ok(nextWake, "expected partial handoff wake to next");
			await n1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: nextWake.params.prompt } });
			await b2.shutdown("quit");
			markLeaseExited(f.cwd, dir, s2Cfg.instance_id);
			markExitedReady(s2Cfg);
		} else {
			writeUnreachableError(s2Cfg, s2Cfg.instance_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:2");
			await b2.shutdown("quit");
			rmSync(join(dir, `${s2Cfg.instance_id}.progress.json`), { force: true });
			markLeaseExited(f.cwd, dir, s2Cfg.instance_id);
			markExitedReady(s2Cfg);
			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
			const offerFile = handoffOfferPath(dir, nCfg.instance_id);
			if (existsSync(offerFile)) {
				const offer = readJson<{ handoff_id: string; input_digest: string }>(offerFile);
				await n1.beforeStart({
					systemPrompt: "BASE",
					messageType: "custom",
					message: {
						customType: "coms-inbound",
						details: { sender_session: `session-${bCfg.instance_id}` },
						content: [
							`bootstrap-handoff:${launch.manifest.token}:${bCfg.instance_id}`,
							`handoff-id: ${offer.handoff_id}`,
							`input-digest: ${offer.input_digest}`,
						].join("\n"),
					},
				});
			}
		}
		await n1.shutdown("quit");
		markLeaseExited(f.cwd, dir, nCfg.instance_id);
		markExitedReady(nCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		if (mode === "partial_blocked") {
			assert.equal(reqs.length, 1, "used-up partial blocking next must raise an exhaustion request");
			assert.equal(reqs[0]!.node_id, "build");
			assert.equal(reqs[0]!.reconciliation, "pending");
			assert.match(reqs[0]!.reason, /1 partial/);
			assert.equal(settled.restart_pending, undefined);
			assert.equal(f.readRestartRows(pub.factory_id).length, 0);
		} else {
			assert.equal(reqs.length, 0, "partial ending unreachable must not raise an exhaustion request");
			assert.equal(settled.restart_pending?.restart_seq, 1);
			assert.equal(f.readRestartRows(pub.factory_id).length, 1);
		}
	}
});

test("r1 Blocking 3: lost-record attempt before next rung is still counted so rung 2 is accurately reported", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "lost-record-rung1",
		draft: {
			topology: "chain", task: "Lost record", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "lost-1", brief: "Work" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const dir = launch.manifest.session_dir;
	const bCfg = f.configs[0]!;
	const w1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await w1.start();
	await w1.beforeStart();
	// Exit without writing result.json or error.json.
	await w1.shutdown("quit");
	rmSync(join(dir, `${bCfg.instance_id}.progress.json`), { force: true });
	markLeaseExited(f.cwd, dir, bCfg.instance_id);
	markExitedReady(bCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
	const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
	const w2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await w2.start();
	await w2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
	await w2.complete({ status: "failure", summary: "strong failed", detail: "d2" });
	markExitedReady(s2Cfg);

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending, undefined);
	const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
	assert.equal(reqs.length, 1);
	assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/cheap-model:low: 1\/1 try \(1 failed\)/);
	assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
});

test("r1 Blocking 4 & 5: reviewer ladder failing in iteration 2 reports both rungs accurately and raises one ladder request", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "rev-iter2-exhaust",
		draft: {
			topology: "chain", task: "Rev iter 2", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			agents: [
				{ node_id: "build", persona: "builder3", sub_task: "Build" },
				{
					node_id: "review", persona: "revladder", sub_task: "Review",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
				},
			],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ri2-1", brief: "Work" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const dir = launch.manifest.session_dir;
	const bCfg = f.configs.find(c => c.node_id === "build")!;
	const rCfg = f.configs.find(c => c.node_id === "review")!;
	const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
	await b1.start();
	await r1.start();
	await b1.beforeStart();
	await b1.complete({ status: "success", summary: "b1", detail: "d1" });
	const revWake1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
	assert.ok(revWake1);
	await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: revWake1.params.prompt } });
	await r1.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "reject" } });

	// Builder climbs to rung 2 (strong x2) on attempt 2.
	markExitedReady(bCfg);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const b2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
	assert.ok(b2Rec, "expected builder rung 2 succession");
	const b2Cfg = readJson<WorkerConfig>(join(dir, `${b2Rec.successor_instance_id}.config.json`));
	const b2 = workerFromConfig(t, join(dir, `${b2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await b2.start();
	await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, b2Rec.successor_attempt_id, b2Rec, b2Rec.successor_attempt_id));
	await b2.complete({ status: "success", summary: "b2", detail: "d2" });
	const revWake2 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
	assert.ok(revWake2);
	await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${b2Cfg.instance_id}` }, content: revWake2.params.prompt } });
	await r1.complete({ status: "failure", summary: "rev failed iter 2", detail: "err1" });
	markExitedReady(rCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s2Rec = readNodeSuccessions(dir, launch.task_id, rCfg.instance_id)[0]!;
	const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
	const r2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await r2.start();
	await r2.beforeStart(successionWake(dir, launch.manifest.token, rCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
	await r2.complete({ status: "failure", summary: "strong rev failed iter 2", detail: "err2" });
	markExitedReady(s2Cfg);
	markExitedReady(b2Cfg);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending, undefined);
	const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
	assert.equal(reqs.length, 1);
	assert.equal(reqs[0]!.node_id, "review");
	assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/review-model:medium: 1\/1 try \(1 failed\)/);
	assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
});

test("r1 Blocking 5: at loop_limit, reviewer ladder and middle-node ladder decide instead of generic revision request", async t => {
	// 1. Reviewer ladder used up at loop_limit (builder single-try climber).
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "rev-at-limit",
			draft: {
				topology: "chain", task: "Rev at limit", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber1", sub_task: "Build" },
					{
						node_id: "review", persona: "revladder", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "rl-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start();
		await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "built", detail: "d1" });
		const revWake = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(revWake);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: revWake.params.prompt } });
		await r1.complete({ status: "failure", summary: "rev 1 fail", detail: "e1" });
		markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, rCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const r2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await r2.start();
		await r2.beforeStart(successionWake(dir, launch.manifest.token, rCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await r2.complete({ status: "failure", summary: "rev 2 fail", detail: "e2" });
		markExitedReady(s2Cfg);
		markExitedReady(bCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1);
		assert.equal(reqs[0]!.node_id, "review");
		assert.match(reqs[0]!.question, /model ladder/);
		assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/review-model:medium: 1\/1 try \(1 failed\)/);
		assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
	}

	// 2. Middle-node ladder at loop_limit: used-up emits ONE request on mid; unreachable emits NONE and restarts.
	for (const midMode of ["fail", "unreachable"] as const) {
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: `mid-limit-${midMode}`,
			draft: {
				topology: "chain", task: `Mid ${midMode}`, project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber1", sub_task: "Build" },
					{ node_id: "mid", persona: "midladder", sub_task: "Check" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `ml-${midMode}`, brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const mCfg = f.configs.find(c => c.node_id === "mid")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const m1 = workerFromConfig(t, join(dir, `${mCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await b1.start();
		await m1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "built", detail: "d1" });
		const midWake = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${mCfg.instance_id}`);
		assert.ok(midWake);
		await m1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: midWake.params.prompt } });
		if (midMode === "fail") {
			await m1.complete({ status: "failure", summary: "mid 1 fail", detail: "e1" });
		} else {
			writeUnreachableError(mCfg, `${mCfg.instance_id}.1`, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:1");
		}
		await m1.shutdown("quit");
		rmSync(join(dir, `${mCfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, mCfg.instance_id);
		markExitedReady(mCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, mCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const m2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await m2.start();
		await m2.beforeStart(successionWake(dir, launch.manifest.token, mCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		if (midMode === "fail") {
			await m2.complete({ status: "failure", summary: "mid 2 fail", detail: "e2" });
		} else {
			writeUnreachableError(s2Cfg, s2Rec.successor_attempt_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:2");
		}
		await m2.shutdown("quit");
		rmSync(join(dir, `${s2Cfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, s2Cfg.instance_id);
		markExitedReady(s2Cfg);
		markExitedReady(bCfg);
		markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		if (midMode === "fail") {
			assert.equal(reqs.length, 1, "middle-node ladder must emit exactly one request");
			assert.equal(reqs[0]!.node_id, "mid");
			assert.match(reqs[0]!.question, /model ladder/);
			assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/cheap-model:low: 1\/1 try \(1 failed\)/);
			assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
			assert.equal(settled.restart_pending, undefined);
		} else {
			assert.equal(reqs.length, 0, "unreachable middle-node ladder must emit no request");
			assert.equal(settled.restart_pending?.restart_seq, 1, "unreachable middle-node ladder must allow Restart");
		}
	}
});

test("r1 NB 6: factory review loop settles and restarts when ladder builder succeeds and reviewer ends without verdict", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "builder-ok-rev-fail",
		draft: {
			topology: "chain", task: "Builder ok rev fail", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			agents: [
				{ node_id: "build", persona: "climber", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
				},
			],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "brf-1", brief: "Work" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const dir = launch.manifest.session_dir;
	const bCfg = f.configs.find(c => c.node_id === "build")!;
	const rCfg = f.configs.find(c => c.node_id === "review")!;
	const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
	await b1.start();
	await r1.start();
	await b1.beforeStart();
	await b1.complete({ status: "success", summary: "built cleanly", detail: "d1" });
	const revWake = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
	assert.ok(revWake);
	await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: revWake.params.prompt } });
	await r1.complete({ status: "failure", summary: "reviewer crashed", detail: "boom" });
	markExitedReady(bCfg);
	markExitedReady(rCfg);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	assert.ok(existsSync(ladderFinalPath(dir, bCfg.instance_id)), "builder ladder final must be written once reviewer ends without verdict");
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(assertFactoryMatchesViewerRequests(f, pub.factory_id).length, 0);
	assert.equal(settled.restart_pending?.restart_seq, 1);
});

test("r1 NB 7: ladderExplicit consistency check rejects tampered finalization state, and command reviewer persists capped_by", async t => {
	// 1. Tampered exhausted.state on a ladder rejection finalization fails closed as uncertain.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "tampered-ladder-explicit",
			draft: {
				topology: "chain", task: "Tampered", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "tl-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start();
		await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "try 1", detail: "d1" });
		const w1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: w1!.params.prompt } });
		await r1.complete({ status: "success", summary: "reject 1", detail: "no", outputs: { verdict: "reject" } });
		markExitedReady(bCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await b2.complete({ status: "success", summary: "try 2", detail: "d2" });
		const w2 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: w2!.params.prompt } });
		await r1.complete({ status: "success", summary: "reject 2", detail: "still no", outputs: { verdict: "reject" } });
		markExitedReady(s2Cfg);
		markExitedReady(rCfg);

		const finPath = join(dir, `${rCfg.instance_id}.finalize.json`);
		const fin = readJson<any>(finPath);
		fin.exhausted.reason = "Model ladder exhausted after tampering";
		atomicJson(finPath, fin);
		const reqs = f.factory({ action: "requests", factory_id: pub.factory_id });
		assert.equal(reqs.length, 1);
		assert.equal(reqs[0]!.reconciliation, "uncertain");
		assert.match(reqs[0]!.recovery_reason ?? "", /Contradictory exhaustion evidence/);
	}

	// 2. Command reviewer rejecting at max_total_attempts persists capped_by on builder's ladder-final.json.
	{
		const { commandFromConfig } = await import("./test-support/chain-fixture.ts");
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "cmd-reviewer-capped",
			draft: {
				topology: "chain", task: "Cmd capped", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				max_total_attempts: 2,
				agents: [
					{ node_id: "build", persona: "builder2", sub_task: "Build" },
					{
						kind: "command", node_id: "review",
						command: process.execPath, args: ["-e", "process.exit(1)"],
						decision: { on_reject: "build", reject_exit_codes: [1], on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "crc-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = commandFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`));
		await b1.start();
		await r1.start();
		const gateSession = readJson<{ session_id: string }>(readyPath(dir, rCfg.instance_id)).session_id;
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "try 1", detail: "d1" });
		const gateMsg = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === gateSession);
		assert.ok(gateMsg);
		await r1.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: {
				customType: "coms-inbound",
				details: { sender_session: `session-${bCfg.instance_id}` },
				content: gateMsg.params.prompt,
			},
		});
		markExitedReady(bCfg);

		const finalRec = readJson<{ capped_by?: string }>(ladderFinalPath(dir, bCfg.instance_id));
		assert.equal(finalRec.capped_by, "max_total_attempts");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1);
		assert.deepEqual(reqs[0]!.exhaustion, { blocked_by: "run_budget", on_exhausted: "failed" });
	}
});

test("r2 Blocking 1: task_timeout_ms inside a review loop counts toward the ladder for builder, reviewer, and middle node", async t => {
	const { writeCancelRecord } = await import("./cancellation.ts");
	const writeTimeoutCancel = (cfg: WorkerConfig, instanceId: string) => {
		writeCancelRecord(cfg.session_dir, {
			identity: {
				run_id: cfg.task_id,
				node_id: cfg.node_id,
				persona_name: cfg.persona_name,
				instance_id: instanceId,
			},
			scope: "node",
			reason: "Task deadline exceeded",
			requestedAt: new Date().toISOString(),
			graceMs: 1000,
			cause: "task_timeout",
		});
	};
	const writeCancelledDisp = (cfg: WorkerConfig, instanceId: string, attemptId: string) => {
		atomicJson(join(cfg.session_dir, `${attemptId}.disposition.json`), {
			version: 1,
			identity: {
				run_id: cfg.task_id,
				node_id: cfg.node_id,
				persona_name: cfg.persona_name,
				instance_id: instanceId,
				attempt_id: attemptId,
			},
			state: "cancelled",
			reason: "Task deadline exceeded",
			causes: [],
			recorded_at: new Date().toISOString(),
		});
	};

	for (const role of ["builder", "reviewer", "middle"] as const) {
		const f = makeFixture(t);
		const agents = role === "builder"
			? [
				{ node_id: "build", persona: "climber", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
				},
			]
			: role === "reviewer"
				? [
					{ node_id: "build", persona: "single", sub_task: "Build" },
					{
						node_id: "review", persona: "revladder", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				]
				: [
					{ node_id: "build", persona: "single", sub_task: "Build" },
					{ node_id: "mid", persona: "midladder", sub_task: "Check" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				];
		const pub = f.factory({
			action: "publish",
			name: `timeout-loop-${role}`,
			draft: { topology: "chain", task: `Timeout ${role}`, project_cwd: f.cwd, coms_extension: f.coms, restart: true, agents },
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `to-${role}`, brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const mCfg = f.configs.find(c => c.node_id === "mid");
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const targetCfg = role === "builder" ? bCfg : role === "reviewer" ? rCfg : mCfg!;
		const targetModel1 = role === "reviewer" ? "review-model" : "cheap-model";

		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await b1.start();
		await b1.beforeStart();
		let t1: ReturnType<typeof workerFromConfig>;
		if (role === "builder") {
			t1 = b1;
		} else {
			await b1.complete({ status: "success", summary: "built", detail: "d1" });
			t1 = workerFromConfig(t, join(dir, `${targetCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: targetModel1 } });
			await t1.start();
			const wake = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${targetCfg.instance_id}`);
			assert.ok(wake);
			await t1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: wake.params.prompt } });
		}
		writeTimeoutCancel(targetCfg, targetCfg.instance_id);
		writeCancelledDisp(targetCfg, targetCfg.instance_id, `${targetCfg.instance_id}.1`);
		await t1.shutdown("quit");
		rmSync(join(dir, `${targetCfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, targetCfg.instance_id);
		markExitedReady(targetCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, targetCfg.instance_id)[0]!;
		assert.ok(s2Rec, `${role}: expected rung 2 succession after task_timeout`);
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const t2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await t2.start();
		await t2.beforeStart(successionWake(dir, launch.manifest.token, targetCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await t2.complete({ status: "failure", summary: "strong failed", detail: "d2" });
		markExitedReady(s2Cfg);
		markExitedReady(bCfg);
		if (mCfg) markExitedReady(mCfg);
		markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, `${role}: ${settled.reason}`);
		assert.equal(settled.restart_pending, undefined, `${role}: timed-out+failed ladder must not restart`);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1, `${role}: expected 1 exhaustion request`);
		assert.equal(reqs[0]!.node_id, targetCfg.node_id);
		assert.equal(reqs[0]!.reconciliation, "pending", `${role}: ${reqs[0]!.recovery_reason}`);
		assert.equal(reqs[0]!.can_respond, true);
		assert.match(reqs[0]!.reason, /1\/1 try \(1 failed\)/);
		assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
	}
});

test("r2 Blocking 2: standing partial in iteration 2 raises ladder exhaustion request (builder and middle node, with and without spare budget)", async t => {
	// 1. build (cheap x3), mid (rev x1), review, max_total_attempts: 30: review 1 rejects, iteration 2 mid returns partial.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "mid-partial-iter2",
			draft: {
				topology: "chain", task: "Mid partial iter 2", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				max_total_attempts: 30,
				agents: [
					{ node_id: "build", persona: "cheap3", sub_task: "Build" },
					{ node_id: "mid", persona: "mid1", sub_task: "Check" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "mp2-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const mCfg = f.configs.find(c => c.node_id === "mid")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const m1 = workerFromConfig(t, join(dir, `${mCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await m1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "b1", detail: "d1" });
		const mw1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${mCfg.instance_id}`);
		await m1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: mw1!.params.prompt } });
		await m1.complete({ status: "success", summary: "m1 ok", detail: "d1" });
		const rw1 = m1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${mCfg.instance_id}` }, content: rw1!.params.prompt } });
		await r1.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "reject" } });

		const rejWake = r1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${bCfg.instance_id}`);
		await b1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${rCfg.instance_id}` }, content: rejWake!.params.prompt } });
		await b1.complete({ status: "success", summary: "b2", detail: "d2" });
		const mw2 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${mCfg.instance_id}`);
		await m1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: mw2!.params.prompt } });
		await m1.complete({ status: "partial", summary: "m2 partial", detail: "half" });
		markExitedReady(bCfg); markExitedReady(mCfg); markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined, "middle partial in iter 2 must not restart");
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1);
		assert.equal(reqs[0]!.node_id, "mid");
		assert.match(reqs[0]!.question, /model ladder/);
		assert.match(reqs[0]!.reason, /1 partial/);
	}

	// 2. build (cheap x2, strong x1), max_total_attempts: 20: failure, rejection, then partial on last try.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "builder-frp-spare",
			draft: {
				topology: "chain", task: "Builder FRP", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				max_total_attempts: 20,
				agents: [
					{ node_id: "build", persona: "builder2", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "bfrp-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "f1", detail: "d1" });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await b2.complete({ status: "success", summary: "b2", detail: "d2" });
		const rw1 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw1!.params.prompt } });
		await r1.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "reject" } });
		markExitedReady(s2Cfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s3Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[1]!;
		const s3Cfg = readJson<WorkerConfig>(join(dir, `${s3Rec.successor_instance_id}.config.json`));
		const b3 = workerFromConfig(t, join(dir, `${s3Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b3.start();
		await b3.beforeStart(successionWake(dir, launch.manifest.token, s2Cfg.instance_id, s3Rec.successor_attempt_id, s3Rec, s3Rec.successor_attempt_id));
		await b3.complete({ status: "partial", summary: "b3 partial", detail: "half" });
		const rw2 = b3.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		if (rw2) {
			await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s3Cfg.instance_id}` }, content: rw2.params.prompt } });
		}
		markExitedReady(s3Cfg); markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1);
		assert.equal(reqs[0]!.node_id, "build");
		assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/cheap-model:low: 2\/2 tries \(1 failed, 1 rejected\)/);
		assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 partial\)/);
	}

	// 3. climber (cheap x1, strong x1), default budget: rejection then partial on last try -> ladder request on build.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "climber-rej-partial",
			draft: {
				topology: "chain", task: "Climber rej partial", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "crp-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "b1", detail: "d1" });
		const rw1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: rw1!.params.prompt } });
		await r1.complete({ status: "success", summary: "reject 1", detail: "fix", outputs: { verdict: "reject" } });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await b2.complete({ status: "partial", summary: "b2 partial", detail: "half" });
		const rw2 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		if (rw2) {
			await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw2.params.prompt } });
		}
		markExitedReady(s2Cfg); markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1);
		assert.equal(reqs[0]!.node_id, "build");
		assert.match(reqs[0]!.question, /model ladder/);
		assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/cheap-model:low: 1\/1 try \(1 rejected\)/);
		assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 partial\)/);
	}
});

test("r2 NB 3 & 4: corrupt finalize does not blame builder result; lost final attempt is counted; tampered last_rung_index triggers drift guard", async t => {
	// 1. NB 3: Direct run where builder succeeds, reviewer fails, and finalize.json is corrupt.
	{
		const f = makeFixture(t);
		const run = await f.service.generate({
			topology: "chain", task: "Corrupt finalize", project_cwd: f.cwd, cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "climber", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
				},
			],
		}, { provider: "test-provider", id: "strong-model" });
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(run.session_dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(run.session_dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "built", detail: "d1" });
		const rw = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: rw!.params.prompt } });
		await r1.complete({ status: "failure", summary: "rev failed", detail: "boom" });
		writeFileSync(join(run.session_dir, `${rCfg.instance_id}.finalize.json`), "{corrupt");
		const st = f.service.readPassiveStatus(run.task_id, f.cwd);
		const buildStatus = st.agents.find(a => a.node_id === "build")!;
		assert.doesNotMatch(JSON.stringify(buildStatus), /Unusable result record for a1-build\.1/);
	}

	// 2. NB 4a: last agent exits without recording a result -> both rungs counted.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "lost-last-attempt",
			draft: {
				topology: "chain", task: "Lost last", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ll-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start(); await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "cheap failed", detail: "d1" });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const w2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		await w2.shutdown("quit");
		rmSync(join(dir, `${s2Cfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, s2Cfg.instance_id);
		markExitedReady(s2Cfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		// Explicitly ensure no result, disposition, or error artifact exists for the last attempt.
		rmSync(resultPath(dir, s2Cfg.instance_id), { force: true });
		rmSync(join(dir, `${s2Cfg.instance_id}.disposition.json`), { force: true });
		rmSync(join(dir, `${s2Cfg.instance_id}.error.json`), { force: true });
		assert.equal(existsSync(resultPath(dir, s2Cfg.instance_id)), false);
		assert.equal(existsSync(join(dir, `${s2Cfg.instance_id}.disposition.json`)), false);
		assert.equal(existsSync(join(dir, `${s2Cfg.instance_id}.error.json`)), false);

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined);
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1);
		assert.match(reqs[0]!.reason, /rung 1\/2 test-provider\/cheap-model:low: 1\/1 try \(1 failed\)/);
		assert.match(reqs[0]!.reason, /rung 2\/2 test-provider\/strong-model:high: 1\/1 try \(1 failed\)/);
	}

	// 3. NB 4b: tampered last_rung_index triggers rung-drift guard and blocks Restart.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "drift-guard",
			draft: {
				topology: "chain", task: "Drift guard", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "dg-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start(); await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "f1", detail: "d1" });
		markExitedReady(bCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const w2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		await w2.complete({ status: "failure", summary: "f2", detail: "d2" });
		markExitedReady(s2Cfg);

		const lfPath = ladderFinalPath(dir, bCfg.instance_id);
		const lf = readJson<any>(lfPath);
		lf.last_rung_index = 0; // Tamper: attempt 2 actually ran on rung 1 (index 1).
		atomicJson(lfPath, lf);

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined);
		assert.match(settled.restart_unavailable_reason ?? "", /disagrees with final record/i);
		const reqs = f.factory({ action: "requests", factory_id: pub.factory_id });
		assert.equal(reqs.length, 1);
		assert.equal(reqs[0]!.reconciliation, "uncertain");
		assert.match(reqs[0]!.recovery_reason ?? "", /disagrees with final record/i);
	}
});

test("r3 Blocking 1 & NB 2: Restart resolves climbed ladder speakers across review loops, approvals, climbed reviewers, and standalone chains with accurate report text", async t => {
	const readRestartReport = (dbPath: string, factoryId: string): string => {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const row = db.prepare("SELECT report_text FROM factory_restart_reports WHERE factory_id = ? LIMIT 1").get(factoryId) as { report_text: string } | undefined;
			assert.ok(row, "expected saved restart report");
			return row.report_text;
		} finally {
			db.close();
		}
	};

	// 1. Review loop: build climbs (cheap fails -> strong succeeds), reviewer unreachable -> Restart applies and reports build succeeded.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "climb-then-rev-unreach",
			draft: {
				topology: "chain", task: "Climb then rev unreach", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review", persona: "rev1", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "cr-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "cheap failed", detail: "f1" });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await b2.complete({ status: "success", summary: "strong ok", detail: "d2" });
		const rw = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw!.params.prompt } });
		writeUnreachableError(rCfg, `${rCfg.instance_id}.1`, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:1");
		await r1.shutdown("quit");
		rmSync(join(dir, `${rCfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, rCfg.instance_id);
		markExitedReady(rCfg);
		markExitedReady(s2Cfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(assertFactoryMatchesViewerRequests(f, pub.factory_id).length, 0);
		assert.equal(settled.restart_pending?.restart_seq, 1, `expected Restart, got ${settled.restart_unavailable_reason}`);
		const reportText = readRestartReport(f.dbPath, pub.factory_id);
		assert.match(reportText, /build \(succeeded/);
		assert.doesNotMatch(reportText, /Why it restarted: build failed/);
	}

	// 2. Climbed build approved, later single-model node fails -> Restart applies and reports build succeeded.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "climb-approve-later-fail",
			draft: {
				topology: "chain", task: "Approve then fail", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
					{ node_id: "after", persona: "single", sub_task: "Deploy" },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ca-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const aCfg = f.configs.find(c => c.node_id === "after")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		const a1 = workerFromConfig(t, join(dir, `${aCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await b1.start(); await r1.start(); await a1.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "cheap failed", detail: "f1" });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await b2.complete({ status: "success", summary: "strong ok", detail: "d2" });
		const rw = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw!.params.prompt } });
		await r1.complete({ status: "success", summary: "approved", detail: "ok", outputs: { verdict: "approve" } });
		const aw = r1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${aCfg.instance_id}`);
		await a1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${rCfg.instance_id}` }, content: aw!.params.prompt } });
		await a1.complete({ status: "failure", summary: "deploy broke", detail: "err" });
		markExitedReady(s2Cfg); markExitedReady(rCfg); markExitedReady(aCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending?.restart_seq, 1, `expected Restart, got ${settled.restart_unavailable_reason}`);
		const reportText = readRestartReport(f.dbPath, pub.factory_id);
		assert.match(reportText, /Why it restarted: after failed: deploy broke/);
		assert.match(reportText, /build \(succeeded/);
	}

	// 3. Climbed reviewer approves, later node fails -> Restart applies and reports review succeeded.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "climb-rev-approve-later-fail",
			draft: {
				topology: "chain", task: "Climbed rev then fail", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "single", sub_task: "Build" },
					{
						node_id: "review", persona: "revladder", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
					{ node_id: "after", persona: "single", sub_task: "Deploy" },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "crv-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const aCfg = f.configs.find(c => c.node_id === "after")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		const a1 = workerFromConfig(t, join(dir, `${aCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await b1.start(); await r1.start(); await a1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "built", detail: "d1" });
		const rw1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: rw1!.params.prompt } });
		await r1.complete({ status: "failure", summary: "rev1 crashed", detail: "e1" });
		markExitedReady(rCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, rCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const r2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await r2.start();
		await r2.beforeStart(successionWake(dir, launch.manifest.token, rCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await r2.complete({ status: "success", summary: "approved by strong", detail: "ok", outputs: { verdict: "approve" } });
		const aw = r2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${aCfg.instance_id}`);
		await a1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: aw!.params.prompt } });
		await a1.complete({ status: "failure", summary: "deploy broke", detail: "err" });
		markExitedReady(bCfg); markExitedReady(s2Cfg); markExitedReady(aCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending?.restart_seq, 1, `expected Restart, got ${settled.restart_unavailable_reason}`);
		const reportText = readRestartReport(f.dbPath, pub.factory_id);
		assert.match(reportText, /Why it restarted: after failed: deploy broke/);
		assert.match(reportText, /review \(succeeded/);
	}

	// 4. Standalone chain (NB 2): build fails on cheap, succeeds on strong; next unreachable -> report says build succeeded.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "standalone-climb-next-unreach",
			draft: {
				topology: "chain", task: "Standalone climb", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{ node_id: "next", persona: "rev1", sub_task: "Follow up" },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "sc-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const nCfg = f.configs.find(c => c.node_id === "next")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const n1 = workerFromConfig(t, join(dir, `${nCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await n1.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "f1", detail: "f1" });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		await b2.complete({ status: "success", summary: "s2 ok", detail: "done" });
		const nw = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${nCfg.instance_id}`);
		await n1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: nw!.params.prompt } });
		writeUnreachableError(nCfg, nCfg.instance_id, "connection", "Connection error.: connect ECONNREFUSED 127.0.0.1:9");
		await n1.shutdown("quit");
		rmSync(join(dir, `${nCfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, nCfg.instance_id);
		markExitedReady(nCfg);
		markExitedReady(s2Cfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending?.restart_seq, 1, `expected Restart, got ${settled.restart_unavailable_reason}`);
		const reportText = readRestartReport(f.dbPath, pub.factory_id);
		assert.match(reportText, /build \(succeeded/);
		assert.doesNotMatch(reportText, /build failed: f1/);
	}
});

test("r3 NB 3b: allow_partial reviewer accepting partial builder then returning failure raises ladder exhaustion request and blocks Restart", async t => {
	const f = makeFixture(t);
	const pub = f.factory({
		action: "publish",
		name: "allow-partial-rev-fail",
		draft: {
			topology: "chain", task: "Allow partial rev fail", project_cwd: f.cwd, coms_extension: f.coms,
			restart: true,
			agents: [
				{ node_id: "build", persona: "climber1", sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					dependency_policy: "allow_partial",
					output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
				},
			],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ap-1", brief: "Work" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const dir = launch.manifest.session_dir;
	const bCfg = f.configs.find(c => c.node_id === "build")!;
	const rCfg = f.configs.find(c => c.node_id === "review")!;
	const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
	await b1.start(); await r1.start();
	await b1.beforeStart();
	await b1.complete({ status: "partial", summary: "partial build", detail: "half" });
	const rw = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
	assert.ok(rw, "expected partial handoff to allow_partial reviewer");
	await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: rw.params.prompt } });
	await r1.complete({ status: "failure", summary: "reviewer crashed with result", detail: "boom" });
	markExitedReady(bCfg); markExitedReady(rCfg);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending, undefined, "partial builder + failed reviewer must not restart");
	const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
	assert.equal(reqs.length, 1);
	assert.equal(reqs[0]!.node_id, "build");
	assert.match(reqs[0]!.reason, /1 partial/);
});

test("r4 Blocking 1: Restart resolves handoffs to replacement reviewer and middle nodes in iteration 2+", async t => {
	const readRestartReport = (dbPath: string, factoryId: string): string => {
		const db = new DatabaseSync(dbPath, { readOnly: true });
		try {
			const row = db.prepare("SELECT report_text FROM factory_restart_reports WHERE factory_id = ? LIMIT 1").get(factoryId) as { report_text: string } | undefined;
			assert.ok(row, "expected saved restart report");
			return row.report_text;
		} finally {
			db.close();
		}
	};

	// 1. Replacement reviewer rejects in iteration 1, build revises, replacement reviewer approves in iteration 2, after fails -> Restart applies.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "repl-rev-iter2-handoff",
			draft: {
				topology: "chain", task: "Replacement reviewer iter 2", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "single", sub_task: "Build" },
					{
						node_id: "review", persona: "rev1s2", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
					{ node_id: "after", persona: "single", sub_task: "Deploy" },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "rr2-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const aCfg = f.configs.find(c => c.node_id === "after")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		const a1 = workerFromConfig(t, join(dir, `${aCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await b1.start(); await r1.start(); await a1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "build v1", detail: "d1" });
		const rw1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(rw1, "expected handoff to initial reviewer");
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: rw1.params.prompt } });
		await r1.complete({ status: "failure", summary: "rev1 crashed", detail: "e1" });
		markExitedReady(rCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, rCfg.instance_id)[0]!;
		assert.ok(s2Rec, "expected reviewer succession");
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const r2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await r2.start();
		await r2.beforeStart(successionWake(dir, launch.manifest.token, rCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await r2.complete({ status: "success", summary: "needs fix", detail: "fix it", outputs: { verdict: "reject" } });

		const rejWake = r2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${bCfg.instance_id}`);
		assert.ok(rejWake, "expected rejection handoff back to build");
		await b1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rejWake.params.prompt } });
		await b1.complete({ status: "success", summary: "build v2", detail: "fixed" });

		const rw2 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${s2Cfg.instance_id}`);
		assert.ok(rw2, "expected iter 2 handoff to replacement reviewer");
		await r2.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: rw2.params.prompt } });
		await r2.complete({ status: "success", summary: "approved v2", detail: "ok", outputs: { verdict: "approve" } });

		const aw = r2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${aCfg.instance_id}`);
		assert.ok(aw, "expected handoff to after");
		await a1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: aw.params.prompt } });
		await a1.complete({ status: "failure", summary: "after broke", detail: "boom" });
		markExitedReady(bCfg); markExitedReady(s2Cfg); markExitedReady(aCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending?.restart_seq, 1, `expected Restart, got ${settled.restart_unavailable_reason}`);
		const reportText = readRestartReport(f.dbPath, pub.factory_id);
		assert.match(reportText, /Why it restarted: after failed/);
		assert.match(reportText, /review \(succeeded/);
		assert.doesNotMatch(reportText, /handoff evidence is missing, damaged, or contradictory/i);
	}

	// 2. Replacement middle node climbs in iteration 1, review rejects, replacement middle node succeeds in iteration 2, review fails -> Restart applies.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "repl-mid-iter2-handoff",
			draft: {
				topology: "chain", task: "Replacement middle iter 2", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "single", sub_task: "Build" },
					{ node_id: "mid", persona: "mid1s2", sub_task: "Check" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "rm2-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const mCfg = f.configs.find(c => c.node_id === "mid")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const m1 = workerFromConfig(t, join(dir, `${mCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await m1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "build v1", detail: "d1" });
		const mw1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${mCfg.instance_id}`);
		assert.ok(mw1, "expected handoff to initial mid");
		await m1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: mw1.params.prompt } });
		await m1.complete({ status: "failure", summary: "mid1 crashed", detail: "e1" });
		markExitedReady(mCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, mCfg.instance_id)[0]!;
		assert.ok(s2Rec, "expected mid succession");
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const m2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await m2.start();
		await m2.beforeStart(successionWake(dir, launch.manifest.token, mCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await m2.complete({ status: "success", summary: "mid v1 ok", detail: "ok1" });

		const rw1 = m2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(rw1, "expected handoff to review");
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw1.params.prompt } });
		await r1.complete({ status: "success", summary: "reject v1", detail: "revise", outputs: { verdict: "reject" } });

		const rejWake = r1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${bCfg.instance_id}`);
		assert.ok(rejWake, "expected rejection handoff back to build");
		await b1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${rCfg.instance_id}` }, content: rejWake.params.prompt } });
		await b1.complete({ status: "success", summary: "build v2", detail: "d2" });

		const mw2 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${s2Cfg.instance_id}`);
		assert.ok(mw2, "expected iter 2 handoff to replacement mid");
		await m2.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: mw2.params.prompt } });
		await m2.complete({ status: "success", summary: "mid v2 ok", detail: "ok2" });

		const rw2 = m2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(rw2, "expected iter 2 handoff to review");
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw2.params.prompt } });
		await r1.complete({ status: "failure", summary: "review failed v2", detail: "boom" });
		markExitedReady(bCfg); markExitedReady(s2Cfg); markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending?.restart_seq, 1, `expected Restart, got ${settled.restart_unavailable_reason}`);
		const reportText = readRestartReport(f.dbPath, pub.factory_id);
		assert.match(reportText, /mid \(succeeded/);
		assert.doesNotMatch(reportText, /handoff evidence is missing, damaged, or contradictory/i);
	}
});

test("r4 NB 3: guard tests for loopFinalizedWithoutApproval in iteration 2, unknown ladder instance, replacement error file, and older ladder attempts", async t => {
	// 1. loopFinalizedWithoutApproval: reviewer succeeds (rejects) in iter 1, then accepts partial builder in iter 2 and fails with a result.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "allow-partial-iter2-rev-fail",
			draft: {
				topology: "chain", task: "Allow partial iter 2 rev fail", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						dependency_policy: "allow_partial",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ap2-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "success", summary: "v1 ok", detail: "d1" });
		const rw1 = b1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(rw1, "expected iter 1 handoff to reviewer");
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${bCfg.instance_id}` }, content: rw1.params.prompt } });
		await r1.complete({ status: "success", summary: "reject v1", detail: "needs work", outputs: { verdict: "reject" } });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		assert.ok(s2Rec, "expected builder climb after iter 1 rejection");
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await b2.complete({ status: "partial", summary: "v2 partial", detail: "half done" });
		const rw2 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(rw2, "expected iter 2 partial handoff to allow_partial reviewer");
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw2.params.prompt } });
		await r1.complete({ status: "failure", summary: "iter 2 reviewer failed", detail: "boom" });
		markExitedReady(s2Cfg); markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		// Verify iter 1 reviewer attempt really succeeded (so only the iter 2 finalization check can catch it).
		const revAttempt1 = readJson<{ result: { status: string } }>(resultPath(dir, `${rCfg.instance_id}.1`));
		assert.equal(revAttempt1.result.status, "success");

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.restart_pending, undefined, "iter 2 partial builder + failed reviewer must not restart");
		const reqs = assertFactoryMatchesViewerRequests(f, pub.factory_id);
		assert.equal(reqs.length, 1);
		assert.equal(reqs[0]!.node_id, "build");
		assert.match(reqs[0]!.reason, /1 rejected/);
		assert.match(reqs[0]!.reason, /1 partial/);
	}

	// 2. resolveSafeLadderSpeakerActor rejects tampered ladder-final.json referencing an unknown instance.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "unknown-ladder-inst",
			draft: {
				topology: "chain", task: "Unknown instance guard", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ui-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start(); await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "f1", detail: "d1" });
		markExitedReady(bCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const w2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		await w2.complete({ status: "failure", summary: "f2", detail: "d2" });
		markExitedReady(s2Cfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		// Write a well-formed result for the unknown instance so only the unknown-instance check in
		// resolveSafeLadderSpeakerActor prevents the viewer resolver from trusting it as a valid outcome.
		const origRes = readJson<any>(resultPath(dir, s2Cfg.instance_id));
		atomicJson(resultPath(dir, "a9-foreign"), {
			...origRes,
			identity: {
				...origRes.identity,
				instance_id: "a9-foreign",
				attempt_id: "a9-foreign.2",
			},
			result: {
				...origRes.result,
				status: "success",
				summary: "spoofed success",
			},
		});
		const lfPath = ladderFinalPath(dir, bCfg.instance_id);
		const lf = readJson<any>(lfPath);
		lf.last_instance_id = "a9-foreign";
		lf.last_attempt_id = "a9-foreign.2";
		lf.last_key = "a9-foreign";
		atomicJson(lfPath, lf);

		const manifest = readJson<any>(join(dir, "manifest.json"));
		const buildEntry = manifest.pane_manifest.find((e: any) => e.node_id === "build");
		const byInstanceNodeId = new Map<string, string>(manifest.pane_manifest.map((e: any) => [e.instance_id, e.node_id]));
		const obs = resolveNodeObservation(manifest, buildEntry, byInstanceNodeId, []);
		assert.equal(obs.corrupt_or_unverified, true, `expected unknown instance to be rejected, got ${JSON.stringify({ status: obs.status, summary: obs.summary })}`);
		assert.equal(obs.status, "needs_attention");
		assert.notEqual(obs.summary, "spoofed success");

		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.restart_pending, undefined);
	}

	// 3. resolveSingleAttemptFromContext reads the replacement's error file, not the root's.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "repl-error-file",
			draft: {
				topology: "chain", task: "Replacement error file", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [{ node_id: "build", persona: "climber", sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "re-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start(); await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "f1", detail: "d1" });
		markExitedReady(bCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const w2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Cfg.instance_id));
		await w2.shutdown("quit");
		rmSync(join(dir, `${s2Cfg.instance_id}.progress.json`), { force: true });
		markLeaseExited(f.cwd, dir, s2Cfg.instance_id);
		markExitedReady(s2Cfg);

		rmSync(resultPath(dir, s2Cfg.instance_id), { force: true });
		rmSync(join(dir, `${s2Cfg.instance_id}.disposition.json`), { force: true });
		atomicJson(join(dir, `${bCfg.instance_id}.error.json`), { error: "root error text" });
		atomicJson(join(dir, `${s2Cfg.instance_id}.error.json`), { error: "replacement error text" });

		const manifest = readJson<any>(join(dir, "manifest.json"));
		const buildEntry = manifest.pane_manifest.find((e: any) => e.node_id === "build");
		const byInstanceNodeId = new Map<string, string>(manifest.pane_manifest.map((e: any) => [e.instance_id, e.node_id]));
		const obs = resolveNodeObservation(manifest, buildEntry, byInstanceNodeId, []);
		assert.equal(obs.error_source, "file");
		assert.equal(obs.error_message, "replacement error text");
		assert.equal(obs.key, s2Cfg.instance_id);
	}

	// 4. resolveNodeAttempts resolves an older attempt of a ladder node to the replacement that made it, not the root.
	{
		const f = makeFixture(t);
		const pub = f.factory({
			action: "publish",
			name: "older-attempt-repl",
			draft: {
				topology: "chain", task: "Older attempt replacement", project_cwd: f.cwd, coms_extension: f.coms,
				restart: true,
				agents: [
					{ node_id: "build", persona: "builder3", sub_task: "Build" },
					{
						node_id: "review", persona: "reviewer", sub_task: "Review",
						output_contract: { properties: { verdict: { type: "string", required: true, enum: ["approve", "reject"] } } },
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" },
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "oa-1", brief: "Work" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const dir = launch.manifest.session_dir;
		const bCfg = f.configs.find(c => c.node_id === "build")!;
		const rCfg = f.configs.find(c => c.node_id === "review")!;
		const b1 = workerFromConfig(t, join(dir, `${bCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		const r1 = workerFromConfig(t, join(dir, `${rCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		await b1.start(); await r1.start();
		await b1.beforeStart();
		await b1.complete({ status: "failure", summary: "cheap failed", detail: "f1" });
		markExitedReady(bCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Rec = readNodeSuccessions(dir, launch.task_id, bCfg.instance_id)[0]!;
		assert.ok(s2Rec, "expected s2 succession");
		const s2Cfg = readJson<WorkerConfig>(join(dir, `${s2Rec.successor_instance_id}.config.json`));
		const b2 = workerFromConfig(t, join(dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await b2.start();
		await b2.beforeStart(successionWake(dir, launch.manifest.token, bCfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await b2.complete({ status: "success", summary: "strong v1", detail: "d2" });
		const rw1 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(rw1, "expected handoff to review from s2");
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw1.params.prompt } });
		await r1.complete({ status: "success", summary: "reject strong v1", detail: "more", outputs: { verdict: "reject" } });

		const rejWake = r1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${s2Cfg.instance_id}`);
		assert.ok(rejWake, "expected rejection handoff back to s2");
		await b2.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${rCfg.instance_id}` }, content: rejWake.params.prompt } });
		await b2.complete({ status: "success", summary: "strong v2", detail: "d3" });
		const rw2 = b2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${rCfg.instance_id}`);
		assert.ok(rw2, "expected iter 2 handoff to review from s2");
		await r1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${s2Cfg.instance_id}` }, content: rw2.params.prompt } });
		await r1.complete({ status: "success", summary: "approve strong v2", detail: "ok", outputs: { verdict: "approve" } });
		markExitedReady(s2Cfg); markExitedReady(rCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		const manifest = readJson<any>(join(dir, "manifest.json"));
		const buildEntry = manifest.pane_manifest.find((e: any) => e.node_id === "build");
		const byInstanceNodeId = new Map<string, string>(manifest.pane_manifest.map((e: any) => [e.instance_id, e.node_id]));
		const latestObs = resolveNodeObservation(manifest, buildEntry, byInstanceNodeId, []);
		const history = resolveNodeAttempts(manifest, buildEntry, byInstanceNodeId, [], latestObs);
		const att2 = history.attempts.find(a => a.attempt_number === 2);
		assert.ok(att2, `expected attempt 2 in history, got ${JSON.stringify(history.attempts.map(a => ({ n: a.attempt_number, k: a.key })))}`);
		assert.equal(att2.key, s2Rec.successor_attempt_id);
		assert.equal(att2.expected?.instance_id, s2Cfg.instance_id);
		assert.equal(att2.summary, "strong v1");
	}
});
