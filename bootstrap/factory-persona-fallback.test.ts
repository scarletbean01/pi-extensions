import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { createViewerDirectionReader } from "../factory/viewer/requests.ts";
import { verifyBoundReviewPlan } from "./factory-requests.ts";
import { handoffOfferPath } from "./handoff.ts";
import { fallbackSpecPath } from "./launch.ts";
import { ladderFinalPath } from "./ladder-state.ts";
import { ownershipPath, ownershipRecord } from "./ownership.ts";
import type { RetainedFactoryDefinition } from "./planning.ts";
import { escalationPath, readEscalation, updateEscalation } from "./review-loop.ts";
import {
	atomicJson,
	dispositionPath,
	dispositionRecord,
	readyPath,
	readJson,
	resultPath,
	type BootstrapManifest,
	type WorkerConfig,
} from "./session-store.ts";
import { clearLaunchOwner, readNodeSuccessions, updateNodeSuccession, writeLaunchOwner } from "./succession-store.ts";
import { serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const SESSION_MODEL = { provider: "test-provider", id: "strong-model", thinkingLevel: "high" as const };

function makeFallbackFixture(t: test.TestContext) {
	const base = serviceFixture(t, ["builder", "climber", "reviewer", "fallbackSingle", "fallbackLadder", "mid", "after"]);
	const agentDir = join(base.home, ".pi", "agent");
	const agentsDir = join(base.cwd, ".pi", "agents");
	const coms = join(base.cwd, "extensions", "coms.ts");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			cheap: { model: "test-provider/cheap-model", thinking: "low" },
			mid: { model: "test-provider/mid-model", thinking: "medium" },
			strong: { model: "test-provider/strong-model", thinking: "high" },
			rev: { model: "test-provider/review-model", thinking: "medium" },
			fb1: { model: "test-provider/fb-first", thinking: "medium" },
			fb2: { model: "test-provider/fb-second", thinking: "high" },
		},
	}, null, 2));
	writeFileSync(join(agentsDir, "builder.md"), "---\nname: builder\ndescription: Single builder\nmodel: cheap\n---\nBuild once.\n");
	writeFileSync(join(agentsDir, "climber.md"), "---\nname: climber\ndescription: Ladder builder\nmodels: cheap x1, mid x1\n---\nClimb.\n");
	writeFileSync(join(agentsDir, "reviewer.md"), "---\nname: reviewer\ndescription: Structured reviewer\nmodel: rev\n---\nReview strictly.\n");
	writeFileSync(join(agentsDir, "fallbackSingle.md"), "---\nname: fallbackSingle\ndescription: Single fallback\nmodel: strong\n---\nTake over with strong prompt.\n");
	writeFileSync(join(agentsDir, "fallbackLadder.md"), "---\nname: fallbackLadder\ndescription: Ladder fallback\nmodels: fb1 x1, fb2 x1\n---\nTake over and climb.\n");
	writeFileSync(join(agentsDir, "mid.md"), "---\nname: mid\ndescription: Middle node\nmodel: mid\n---\nCheck.\n");
	writeFileSync(join(agentsDir, "after.md"), "---\nname: after\ndescription: Downstream node\nmodel: strong\n---\nDeploy.\n");
	const dbPath = join(base.root, "factories.sqlite");
	const coordinationPath = join(base.root, "coord.sqlite");
	const factory = factoryOperations(dbPath, base.service, { coordinationPath });
	return { ...base, agentDir, agentsDir, coms, dbPath, coordinationPath, factory };
}

function readDefinition(dbPath: string, factoryId: string, version = "v1"): RetainedFactoryDefinition {
	const db = new DatabaseSync(dbPath);
	try {
		const row = db.prepare("SELECT definition FROM factory_versions WHERE factory_id = ? AND version = ?").get(factoryId, version) as { definition: string } | undefined;
		assert.ok(row, `missing version ${version} for ${factoryId}`);
		return JSON.parse(row.definition) as RetainedFactoryDefinition;
	} finally {
		db.close();
	}
}

function splitModel(modelId: string): { provider: string; id: string } {
	const idx = modelId.indexOf("/");
	return { provider: modelId.slice(0, idx), id: modelId.slice(idx + 1) };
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

function markAliveReady(cfg: WorkerConfig, instanceId = cfg.instance_id, model = cfg.expected_model) {
	markExitedReady(cfg, instanceId, model, process.pid);
}

function writeAttemptResult(cfg: WorkerConfig, status: "success" | "failure" | "partial", summary: string, attemptId?: string, extra?: Record<string, unknown>) {
	const attId = attemptId ?? cfg.attempt_id!;
	const key = cfg.review_plan ? attId : cfg.instance_id;
	atomicJson(resultPath(cfg.session_dir, key), {
		version: cfg.version,
		identity: {
			run_id: cfg.task_id,
			instance_id: cfg.instance_id,
			node_id: cfg.node_id,
			persona_name: cfg.persona_name,
			attempt_id: attId,
		},
		completed_at: new Date().toISOString(),
		delivery: "not_required",
		result: {
			node_id: cfg.node_id,
			agent_name: cfg.persona_name,
			status,
			summary,
			detail: summary,
			...(extra ?? {}),
		},
	});
}

function offerWake(sessionDir: string, taskToken: string, sourceInst: string, destInst: string, destAttemptKey: string) {
	const offerPath = handoffOfferPath(sessionDir, destAttemptKey, sourceInst);
	assert.ok(existsSync(offerPath), `expected handoff offer at ${offerPath}`);
	const offer = readJson<{ handoff_id: string; input_digest: string }>(offerPath);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${sourceInst}` },
			content: [
				`bootstrap-handoff:${taskToken}:${sourceInst}`,
				`handoff-id: ${offer.handoff_id}`,
				`input-digest: ${offer.input_digest}`,
				`destination: ${destAttemptKey}`,
			].join("\n"),
		},
	};
}

function rejectFindings(id: string) {
	return [
		{ severity: "blocker", summary: `Blocker ${id}`, requirement: `AC-${id}`, evidence: `Found in src/app.ts (${id})`, resolution: `Fix blocker ${id} in src/app.ts` },
	];
}

function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succAttemptKey: string, record: { handoff_id: string; input_digest: string }, offerDestKey = succAttemptKey) {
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
				`destination: ${succAttemptKey}`,
			].join("\n"),
		},
	};
}

async function runLadderFailureViaWorker(
	t: test.TestContext,
	cfg: WorkerConfig,
	summary: string,
	wake?: ReturnType<typeof successionWake>,
) {
	const worker = workerFromConfig(t, configPathFor(cfg.session_dir, cfg.instance_id), { model: splitModel(cfg.expected_model) });
	await worker.start();
	await worker.beforeStart(wake);
	const res = await worker.complete({ status: "failure", summary, detail: summary });
	assert.equal(res.isError, undefined, `expected failure completion to save: ${JSON.stringify(res)}`);
	markExitedReady(cfg, cfg.instance_id, cfg.expected_model);
}

function pendingRequests(f: ReturnType<typeof makeFallbackFixture>, factoryId: string) {
	const view = f.factory({ action: "requests", factory_id: factoryId }) as Array<{
		node_id: string; reason: string; evidence: string[]; state: string; exhaustion?: { blocked_by: string };
	}>;
	return view.filter(r => r.state === "pending");
}

function configPathFor(sessionDir: string, instanceId: string): string {
	return join(sessionDir, `${instanceId}.config.json`);
}

test("publication freezes fallback persona and its resolved ladder independent of later edits or deletions", async t => {
	const f = makeFallbackFixture(t);
	const auth = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Freeze fallback ladder",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "Build feature" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review feature",
				decision: {
					on_reject: "build",
					structured_review: true,
					fallback: { persona: "fallbackLadder" },
				},
			},
		],
	};

	const pub = f.factory({ action: "publish", name: "frozen-fb", draft, sessionModel: SESSION_MODEL });
	assert.equal(pub.current_version, "v1");
	const def = readDefinition(f.dbPath, pub.factory_id, "v1");
	const revDef = def.agents.find(a => a.node.node_id === "review") as {
		decision?: { fallback?: { persona: string; model?: string; thinking?: string; model_ladder?: Array<{ model: string; thinking: string; tries: number }> } };
		fallback_spec?: { persona_name: string; system_prompt: string; model: string; thinking: string; model_ladder?: Array<{ model: string; thinking: string; tries: number }> };
	};
	assert.equal(revDef.decision?.fallback?.persona, "fallbackLadder");
	assert.deepEqual(revDef.decision?.fallback?.model_ladder, [
		{ model: "test-provider/fb-first", thinking: "medium", tries: 1 },
		{ model: "test-provider/fb-second", thinking: "high", tries: 1 },
	]);
	assert.equal(revDef.fallback_spec?.system_prompt, "Take over and climb.");
	assert.equal(revDef.fallback_spec?.model, "test-provider/fb-first");
	assert.equal(revDef.fallback_spec?.thinking, "medium");
	assert.deepEqual(revDef.fallback_spec?.model_ladder, [
		{ model: "test-provider/fb-first", thinking: "medium", tries: 1 },
		{ model: "test-provider/fb-second", thinking: "high", tries: 1 },
	]);

	// Tampering with retained fallback_spec fails closed in prepareFromDefinition.
	const tampered = structuredClone(def);
	const tamperedRev = tampered.agents.find(a => a.node.node_id === "review") as { fallback_spec?: { system_prompt: string } };
	tamperedRev.fallback_spec!.system_prompt = "Tampered prompt.";
	assert.throws(() => f.service.prepareFromDefinition(tampered, { checkHerdrEnv: false }), /system_prompt_sha256/i);

	// Tampering with retained decision.fallback limits also fails closed.
	const noStructured = structuredClone(def);
	const noStructRev = noStructured.agents.find(a => a.node.node_id === "review") as { decision?: { structured_review?: boolean } };
	noStructRev.decision!.structured_review = false;
	assert.throws(() => f.service.prepareFromDefinition(noStructured, { checkHerdrEnv: false }), /structured_review/i);

	// Deleting fallback persona and editing aliases after publication does not affect launching the frozen version.
	rmSync(join(f.agentsDir, "fallbackLadder.md"));
	writeFileSync(join(f.agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			cheap: { model: "test-provider/other-model", thinking: "low" },
			mid: { model: "test-provider/other-model", thinking: "medium" },
			strong: { model: "test-provider/other-model", thinking: "high" },
			rev: { model: "test-provider/other-model", thinking: "medium" },
			fb1: { model: "test-provider/other-model", thinking: "low" },
			fb2: { model: "test-provider/other-model", thinking: "low" },
		},
	}, null, 2));

	const prepared = f.service.prepareFromDefinition(def, { checkHerdrEnv: false });
	const spec = prepared.fallbackSpecs?.get("review");
	assert.ok(spec);
	assert.equal(spec.def.systemPrompt, "Take over and climb.");
	assert.deepEqual(spec.modelLadder, [
		{ model: "test-provider/fb-first", thinking: "medium", tries: 1 },
		{ model: "test-provider/fb-second", thinking: "high", tries: 1 },
	]);
	assert.equal(spec.resolvedModel.model, "test-provider/fb-first");

	// Still launches cleanly and binds the frozen fallback spec into the run.
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ref-frozen", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const fbLoop = launched.manifest.review_plan!.loops[0]!;
	assert.equal(fbLoop.fallback?.persona, "fallbackLadder");
	assert.deepEqual(fbLoop.fallback?.model_ladder, [
		{ model: "test-provider/fb-first", thinking: "medium", tries: 1 },
		{ model: "test-provider/fb-second", thinking: "high", tries: 1 },
	]);
	assert.equal(existsSync(fallbackSpecPath(launched.manifest.session_dir, fbLoop.target)), true);
});

test("single-model fallback in a factory enforces authority, blocks settlement while active/uncertain, and raises exhaustion after rejection", async t => {
	const f = makeFallbackFixture(t);
	const auth1 = createManagerAuthority();
	const foreignAuth = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Single fallback lifecycle",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		restart: { max_restarts: 2 },
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					max_revisions: 1,
					on_exhausted: "failed",
					fallback: { persona: "fallbackSingle" },
				},
			},
		],
	};
	const pub = f.factory({ action: "publish", name: "single-fb", draft, sessionModel: SESSION_MODEL });
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth1 });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth1, reference: "ref-single", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth1 });
	const taskId = launched.task_id;
	const manifest = launched.manifest;
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
	const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));
	const fbInst = `${buildEntry.instance_id}-fallback`;

	// Attempt 1 build -> reject; attempt 2 build -> reject (commits escalation to fallbackSingle).
	const buildWorker = workerFromConfig(t, configPathFor(manifest.session_dir, buildEntry.instance_id), { model: splitModel(buildCfg.expected_model) });
	const revWorker = workerFromConfig(t, configPathFor(manifest.session_dir, revEntry.instance_id), { model: splitModel(revCfg.expected_model) });
	await buildWorker.start();
	await buildWorker.beforeStart();
	await revWorker.start();
	await revWorker.beforeStart();

	await buildWorker.complete({ status: "success", summary: "try 1", detail: "try 1" });
	await revWorker.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.1`));
	await revWorker.complete({ status: "success", summary: "reject 1", detail: "reject 1", outputs: { verdict: "changes_requested", findings: rejectFindings("F1") } });

	await buildWorker.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, buildEntry.instance_id, `${buildEntry.instance_id}.2`));
	await buildWorker.complete({ status: "success", summary: "try 2", detail: "try 2" });
	await revWorker.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.2`));
	await revWorker.complete({ status: "success", summary: "reject 2", detail: "reject 2", outputs: { verdict: "changes_requested", findings: rejectFindings("F2") } });
	markExitedReady(buildCfg, buildEntry.instance_id);

	assert.equal(existsSync(escalationPath(manifest.session_dir, revEntry.instance_id)), true, "escalation record committed on loop_limit rejection");

	// While fallback is still possible/committed, NO exhaustion request is raised and settlement refuses.
	assert.equal(pendingRequests(f, pub.factory_id).length, 0);
	assert.notEqual(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");

	// Foreign authority cannot launch fallback.
	await assert.rejects(
		() => f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: foreignAuth }),
		/authority/i,
	);
	assert.equal(existsSync(configPathFor(manifest.session_dir, fbInst)), false);

	// Authorized managing session launches fallback via advance_run.
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth1 });
	const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
	assert.equal(fbCfg.expected_model, "test-provider/strong-model");
	assert.equal(fbCfg.persona_name, "fallbackSingle");

	// While fallback is live without result, settlement stays blocked with resume_risk.
	markAliveReady(fbCfg, fbInst, "test-provider/strong-model");
	updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "admitted" }));
	const obsLive = f.service.settlementObservations(taskId, f.cwd);
	assert.notEqual(obsLive.execution_settlement.state, "settled");
	assert.ok(obsLive.resume_risk.length > 0, "live fallback must report resume_risk");

	// If fallback is uncertain and exited, execution settlement is unknown with no fallback resume_risk.
	updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "uncertain", error: "sim" }));
	markExitedReady(fbCfg, fbInst, "test-provider/strong-model", 999999);
	const obsUncertain = f.service.settlementObservations(taskId, f.cwd);
	assert.equal(obsUncertain.execution_settlement.state, "unknown");
	assert.equal(obsUncertain.resume_risk.some(r => r.includes("fallback")), false);

	// Complete fallback, then reviewer rejects -> exhaustion request raised!
	updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "admitted" }));
	const fbWorker = workerFromConfig(t, configPathFor(manifest.session_dir, fbInst), { model: splitModel("test-provider/strong-model") });
	await fbWorker.start();
	await fbWorker.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, fbInst, `${fbInst}.3`));
	await fbWorker.complete({ status: "success", summary: "fallback attempt", detail: "fallback attempt" });

	const fbR3 = await revWorker.beforeStart(offerWake(manifest.session_dir, manifest.token, fbInst, revEntry.instance_id, `${revEntry.instance_id}.3`));
	assert.match(String(fbR3?.message?.content ?? ""), /a2-review\.3/, `expected revWorker to admit a2-review.3, got: ${JSON.stringify(fbR3)}`);
	await revWorker.complete({ status: "success", summary: "reject fb", detail: "reject fb", outputs: { verdict: "changes_requested", findings: rejectFindings("F3") } });
	markExitedReady(fbCfg, fbInst, "test-provider/strong-model");
	markExitedReady(revCfg, revEntry.instance_id);

	const pendingAfter = pendingRequests(f, pub.factory_id);
	assert.equal(pendingAfter.length, 1);
	assert.equal(pendingAfter[0]!.exhaustion?.blocked_by, "loop_limit");

	// Settlement commits with restart skipped because exhaustion request was raised.
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth1 }) as { settled: boolean; reason?: string; restart_unavailable_reason?: string };
	assert.equal(settled.settled, true, settled.reason);
	assert.ok(settled.restart_unavailable_reason, "restart must be skipped when exhaustion request is raised");
});

test("builder ladder failure before any review hands off to single-model fallback; rejection on fallback raises exhaustion", async t => {
	const f = makeFallbackFixture(t);
	const auth = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Builder ladder failure then single fallback rejected",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		restart: { max_restarts: 2 },
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					on_exhausted: "failed",
					fallback: { persona: "fallbackSingle" },
				},
			},
		],
	};
	const pub = f.factory({ action: "publish", name: "ladder-fail-single-fb", draft, sessionModel: SESSION_MODEL });
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ref-lf-sf", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const taskId = launched.task_id;
	const manifest = launched.manifest;
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
	const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));
	const fbInst = `${buildEntry.instance_id}-fallback`;

	// Fail try 1 (cheap) -> spawns s2 (mid).
	await runLadderFailureViaWorker(t, buildCfg, "cheap failed");
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
	assert.equal(s2Cfg.expected_model, "test-provider/mid-model");

	// Fail try 2 (mid) -> commits escalation (trigger_kind: "failure", trigger_attempt: 0, fallback_attempt: 1).
	const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
	await runLadderFailureViaWorker(t, s2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	const esc = readEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!);
	assert.ok(esc);
	assert.equal(esc.trigger_kind, "failure");
	assert.equal(esc.trigger_attempt, 0);
	assert.equal(esc.fallback_attempt, 1);

	// No exhaustion request yet while fallback is still running!
	assert.equal(pendingRequests(f, pub.factory_id).length, 0);

	// Complete fallback as success, then reviewer rejects attempt 1.
	const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
	const fbWorker = workerFromConfig(t, configPathFor(manifest.session_dir, fbInst), { model: splitModel("test-provider/strong-model") });
	await fbWorker.start();
	await fbWorker.beforeStart(offerWake(manifest.session_dir, manifest.token, s2Cfg.instance_id, fbInst, `${fbInst}.1`));
	await fbWorker.complete({ status: "success", summary: "fallback succeeded", detail: "fallback succeeded" });
	markExitedReady(fbCfg, fbInst, "test-provider/strong-model");

	const revWorker = workerFromConfig(t, configPathFor(manifest.session_dir, revEntry.instance_id), { model: splitModel(revCfg.expected_model) });
	await revWorker.start();
	await revWorker.beforeStart(offerWake(manifest.session_dir, manifest.token, fbInst, revEntry.instance_id, `${revEntry.instance_id}.1`));
	const rejRes = await revWorker.complete({ status: "success", summary: "reject fb", detail: "reject fb", outputs: { verdict: "changes_requested", findings: rejectFindings("FB1") } });
	assert.equal(rejRes.isError, undefined, `reviewer rejection failed: ${JSON.stringify(rejRes)}`);
	markExitedReady(revCfg, revEntry.instance_id);

	// Exhaustion request MUST now be raised (exercises revisionCapacity fix for fallback_attempt = 1).
	const pendingAfter = pendingRequests(f, pub.factory_id);
	assert.equal(pendingAfter.length, 1);
	assert.equal(pendingAfter[0]!.exhaustion?.blocked_by, "loop_limit");

	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth }) as { settled: boolean; reason?: string; restart_unavailable_reason?: string };
	assert.equal(settled.settled, true, settled.reason);
	assert.ok(settled.restart_unavailable_reason);
});

test("ladder builder + ladder fallback in a factory climbs fallback rungs, keeps holds, and raises exhaustion only after fallback is used up", async t => {
	const f = makeFallbackFixture(t);
	const auth1 = createManagerAuthority();
	const auth2 = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Ladder builder then ladder fallback exhausted",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		restart: { max_restarts: 2 },
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					fallback: { persona: "fallbackLadder" },
				},
			},
		],
	};
	const pub = f.factory({ action: "publish", name: "ladder-ladder-fb", draft, sessionModel: SESSION_MODEL });
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth1 });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth1, reference: "ref-ll-ex", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth1 });
	const taskId = launched.task_id;
	const manifest = launched.manifest;
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
	const fbInst = `${buildEntry.instance_id}-fallback`;
	const fbS2Inst = `${fbInst}-s2`;

	// Exhaust builder ladder by failures (cheap -> mid).
	await runLadderFailureViaWorker(t, buildCfg, "cheap failed");
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth1 });
	const bS2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
	const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
	await runLadderFailureViaWorker(t, bS2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));

	// Revoke auth1 and resume with auth2 to prove takeover works for fallback launch too.
	revokeManagerAuthority(auth1);
	await assert.rejects(
		() => f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth1 }),
		/authority/i,
	);
	assert.equal(existsSync(configPathFor(manifest.session_dir, fbInst)), false);
	f.factory({ action: "takeover", factory_id: pub.factory_id, authority: auth2, confirmed_manager_incarnation_id: auth1.incarnation_id });

	// Takeover with auth2 launches fallback rung 1 (fb-first).
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth2 });
	const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
	assert.equal(fbCfg.expected_model, "test-provider/fb-first");

	// Fail fallback rung 1 -> advances to fallback rung 2 (fb-second).
	atomicJson(ownershipPath(manifest.session_dir, fbInst), ownershipRecord({
		identity: { run_id: taskId, node_id: "build", persona_name: "fallbackLadder", instance_id: fbInst, attempt_id: `${fbInst}.1` },
		state: "admitted",
		write_paths: [],
		read_paths: [],
		waiting_for: [],
		startup_seen: false,
		admitted_at: new Date().toISOString(),
	}));
	await runLadderFailureViaWorker(t, fbCfg, "fb1 failed", offerWake(manifest.session_dir, manifest.token, bS2Cfg.instance_id, fbInst, `${fbInst}.1`));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth2 });
	const fbS2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbS2Inst));
	assert.equal(fbS2Cfg.expected_model, "test-provider/fb-second");
	assert.equal(readNodeSuccessions(manifest.session_dir, taskId, fbInst).length, 1);

	// While fallback rung 2 is still running, NO exhaustion request and settlement is blocked.
	assert.equal(pendingRequests(f, pub.factory_id).length, 0);
	assert.notEqual(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");

	// Fail fallback rung 2 -> fallback ladder exhausted!
	const fbSucc = readNodeSuccessions(manifest.session_dir, taskId, fbInst)[0]!;
	await runLadderFailureViaWorker(t, fbS2Cfg, "fb2 failed", successionWake(manifest.session_dir, manifest.token, fbInst, fbSucc.successor_attempt_id, fbSucc));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth2 });
	assert.equal(existsSync(ladderFinalPath(manifest.session_dir, fbInst)), true);

	// Exhaustion request raised naming build and summarizing fallback rungs (fb-first / fb-second).
	const pending = pendingRequests(f, pub.factory_id);
	assert.equal(pending.length, 1);
	assert.equal(pending[0]!.node_id, "build");
	const detailText = `${pending[0]!.reason}\n${pending[0]!.evidence.join("\n")}`;
	assert.match(detailText, /fb-first/i);
	assert.match(detailText, /fb-second/i);

	// Settlement succeeds cleanly (retained ownership on fallback root released) and skips Restart.
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth2 }) as { settled: boolean; reason?: string; restart_unavailable_reason?: string };
	assert.equal(settled.settled, true, settled.reason);
	assert.ok(settled.restart_unavailable_reason);
});

test("ladder fallback ending only unreachable raises no exhaustion request and leaves Restart eligible", async t => {
	const f = makeFallbackFixture(t);
	const auth = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Fallback ladder ends unreachable",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		restart: { max_restarts: 2 },
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					fallback: { persona: "fallbackLadder" },
				},
			},
		],
	};
	const pub = f.factory({ action: "publish", name: "ll-unreachable", draft, sessionModel: SESSION_MODEL });
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ref-ll-unreach", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const taskId = launched.task_id;
	const manifest = launched.manifest;
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
	const fbInst = `${buildEntry.instance_id}-fallback`;
	const fbS2Inst = `${fbInst}-s2`;

	// Fail builder ladder (cheap -> mid) -> hands off to fallbackLadder.
	await runLadderFailureViaWorker(t, buildCfg, "cheap failed");
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const bS2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
	const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
	await runLadderFailureViaWorker(t, bS2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	// Mark both fallback rungs unreachable (exited with connection error).
	const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
	markExitedReady(fbCfg, fbInst, "test-provider/fb-first");
	atomicJson(join(manifest.session_dir, `${fbInst}.1.error.json`), {
		error: "connection refused",
		model_failure_cause: "connection",
	});
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const fbS2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbS2Inst));
	const fbSucc = readNodeSuccessions(manifest.session_dir, taskId, fbInst)[0]!;
	// Simulate rung 2 exiting with a connection error (failed startup/unreachable).
	atomicJson(join(manifest.session_dir, `${fbS2Inst}.2.error.json`), {
		error: "connection refused",
		model_failure_cause: "connection",
	});
	markExitedReady(fbS2Cfg, fbS2Inst, "test-provider/fb-second");
	updateNodeSuccession(manifest.session_dir, taskId, fbInst, fbSucc.sequence, () => ({ phase: "failed", error: "connection refused" }));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	// No exhaustion request raised; Restart IS created on settlement.
	assert.equal(pendingRequests(f, pub.factory_id).length, 0);
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth }) as {
		settled: boolean;
		reason?: string;
		restart_pending?: { restart_id: string; restart_seq: number; max_restarts: number; trigger: string };
		restart_unavailable_reason?: string;
	};
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(settled.restart_pending?.trigger, "run_failed");
	assert.equal(settled.restart_pending?.restart_seq, 1);
	assert.equal(settled.restart_unavailable_reason, undefined);
});

function viewerRequests(f: ReturnType<typeof makeFallbackFixture>, factoryId: string) {
	const viewerReader = createViewerDirectionReader(f.service.store.indexRoot);
	const viewerOps = factoryOperations(f.dbPath, viewerReader as never, { coordinationPath: f.coordinationPath });
	return viewerOps({ action: "requests", factory_id: factoryId }) as Array<{
		request_id: string; node_id: string; reason: string; state: string; exhaustion?: { blocked_by: string };
	}>;
}

function readLatestRestartReport(dbPath: string, factoryId: string): string {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = db.prepare("SELECT report_text FROM factory_restart_reports WHERE factory_id = ? ORDER BY rowid DESC LIMIT 1").get(factoryId) as { report_text: string } | undefined;
		assert.ok(row, `expected saved restart report for ${factoryId}`);
		return row.report_text;
	} finally {
		db.close();
	}
}

test("Finding 1: single-model fallback failing to start raises an exhaustion request in factory and viewer and skips Restart", async t => {
	for (const builderPersona of ["builder", "climber"] as const) {
		await t.test(`builder=${builderPersona}`, async st => {
			const f = makeFallbackFixture(st);
			const auth = createManagerAuthority();
			const draft = {
				topology: "graph" as const,
				task: `Fallback startup fail (${builderPersona})`,
				project_cwd: f.cwd,
				coms_extension: f.coms,
				restart: { max_restarts: 2 },
				agents: [
					{ node_id: "build", persona: builderPersona, sub_task: "Build" },
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						decision: {
							on_reject: "build",
							structured_review: true,
							...(builderPersona === "builder" ? { max_revisions: 1 } : {}),
							on_exhausted: "failed",
							fallback: { persona: "fallbackSingle" },
						},
					},
				],
			};
			const pub = f.factory({ action: "publish", name: `fb-start-fail-${builderPersona}`, draft, sessionModel: SESSION_MODEL });
			f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
			const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `ref-sf-${builderPersona}`, brief: "Go" });
			const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
			const taskId = launched.task_id;
			const manifest = launched.manifest;
			const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
			const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
			const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
			const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));

			if (builderPersona === "builder") {
				const bw = workerFromConfig(st, configPathFor(manifest.session_dir, buildEntry.instance_id), { model: splitModel(buildCfg.expected_model) });
				const rw = workerFromConfig(st, configPathFor(manifest.session_dir, revEntry.instance_id), { model: splitModel(revCfg.expected_model) });
				await bw.start(); await bw.beforeStart();
				await rw.start(); await rw.beforeStart();
				await bw.complete({ status: "success", summary: "t1", detail: "t1" });
				await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.1`));
				await rw.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: rejectFindings("S1") } });
				await bw.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, buildEntry.instance_id, `${buildEntry.instance_id}.2`));
				await bw.complete({ status: "success", summary: "t2", detail: "t2" });
				await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.2`));
				await rw.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: rejectFindings("S2") } });
				markExitedReady(buildCfg, buildEntry.instance_id);
				markExitedReady(revCfg, revEntry.instance_id);
			} else {
				await runLadderFailureViaWorker(st, buildCfg, "cheap failed");
				await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
				const s2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
				const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
				await runLadderFailureViaWorker(st, s2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
				markExitedReady(revCfg, revEntry.instance_id);
			}

			// Corrupt the bound fallback spec so startup fails cleanly via recordFallbackStartupFailure without spawning a tab.
			const specFile = fallbackSpecPath(manifest.session_dir, buildEntry.instance_id);
			const badSpec = readJson<Record<string, unknown>>(specFile);
			badSpec.system_prompt = "Corrupted prompt.";
			atomicJson(specFile, badSpec);

			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

			const factoryReqs = pendingRequests(f, pub.factory_id);
			const vReqs = viewerRequests(f, pub.factory_id).filter(r => r.state === "pending");
			assert.equal(factoryReqs.length, 1, `expected 1 factory exhaustion request, got ${JSON.stringify(factoryReqs)}`);
			assert.equal(vReqs.length, 1, `expected 1 viewer exhaustion request, got ${JSON.stringify(vReqs)}`);
			assert.equal(vReqs[0]!.request_id, factoryReqs[0]!.request_id);
			assert.equal(vReqs[0]!.reason, factoryReqs[0]!.reason);
			assert.equal(factoryReqs[0]!.exhaustion?.blocked_by, "loop_limit");

			const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth }) as {
				settled: boolean; reason?: string; restart_pending?: unknown; restart_unavailable_reason?: string;
			};
			assert.equal(settled.settled, true, settled.reason);
			assert.equal(settled.restart_pending, undefined, "Restart must NOT run when fallback failed to start");
			assert.ok(settled.restart_unavailable_reason);
		});
	}
});

test("Finding 2: Restart report reflects the fallback outcome (single-model and ladder fallback) when a later node fails", async t => {
	for (const fbPersona of ["fallbackSingle", "fallbackLadder"] as const) {
		await t.test(`fallback=${fbPersona}`, async st => {
			const f = makeFallbackFixture(st);
			const auth = createManagerAuthority();
			const draft = {
				topology: "graph" as const,
				task: `Restart report with ${fbPersona}`,
				project_cwd: f.cwd,
				coms_extension: f.coms,
				restart: { max_restarts: 2 },
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						decision: {
							on_reject: "build",
							structured_review: true,
							on_exhausted: "failed",
							fallback: { persona: fbPersona },
						},
					},
					{ node_id: "after", persona: "after", depends_on: ["review"], sub_task: "Deploy" },
				],
			};
			const pub = f.factory({ action: "publish", name: `rst-rep-${fbPersona}`, draft, sessionModel: SESSION_MODEL });
			f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
			const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `ref-rr-${fbPersona}`, brief: "Go" });
			const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
			const taskId = launched.task_id;
			const manifest = launched.manifest;
			const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
			const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
			const afterEntry = manifest.pane_manifest.find(e => e.node_id === "after")!;
			const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
			const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));
			const afterCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, afterEntry.instance_id));
			const fbInst = `${buildEntry.instance_id}-fallback`;

			await runLadderFailureViaWorker(st, buildCfg, "cheap failed");
			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
			const s2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
			const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
			await runLadderFailureViaWorker(st, s2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

			let fbFinalInst = fbInst;
			const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
			if (fbPersona === "fallbackLadder") {
				await runLadderFailureViaWorker(st, fbCfg, "fb1 failed", offerWake(manifest.session_dir, manifest.token, s2Cfg.instance_id, fbInst, `${fbInst}.1`));
				await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
				fbFinalInst = `${fbInst}-s2`;
				const fbS2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbFinalInst));
				const fbSucc = readNodeSuccessions(manifest.session_dir, taskId, fbInst)[0]!;
				const fbS2W = workerFromConfig(st, configPathFor(manifest.session_dir, fbFinalInst), { model: splitModel(fbS2Cfg.expected_model) });
				await fbS2W.start();
				await fbS2W.beforeStart(successionWake(manifest.session_dir, manifest.token, fbInst, fbSucc.successor_attempt_id, fbSucc));
				await fbS2W.complete({ status: "success", summary: "fallback fixed build", detail: "fallback fixed build" });
			} else {
				const fbW = workerFromConfig(st, configPathFor(manifest.session_dir, fbInst), { model: splitModel(fbCfg.expected_model) });
				await fbW.start();
				await fbW.beforeStart(offerWake(manifest.session_dir, manifest.token, s2Cfg.instance_id, fbInst, `${fbInst}.1`));
				await fbW.complete({ status: "success", summary: "fallback fixed build", detail: "fallback fixed build" });
			}

			const rw = workerFromConfig(st, configPathFor(manifest.session_dir, revEntry.instance_id), { model: splitModel(revCfg.expected_model) });
			await rw.start(); await rw.beforeStart();
			const revWake = offerWake(manifest.session_dir, manifest.token, fbInst, revEntry.instance_id, `${revEntry.instance_id}.1`);
			revWake.message.details.sender_session = `session-${fbFinalInst}`;
			const rwClaim = await rw.beforeStart(revWake);
			assert.match(String(rwClaim?.message?.content ?? ""), /a2-review\.1/, `expected review to claim fallbackLadder offer, got: ${JSON.stringify(rwClaim)}`);
			await rw.complete({ status: "success", summary: "approved", detail: "approved", outputs: { verdict: "approve", findings: [] } });

			const aw = workerFromConfig(st, configPathFor(manifest.session_dir, afterEntry.instance_id), { model: splitModel(afterCfg.expected_model) });
			await aw.start(); await aw.beforeStart();
			await aw.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, afterEntry.instance_id, `${afterEntry.instance_id}.1`));
			await aw.complete({ status: "failure", summary: "deploy broke", detail: "deploy broke" });

			markExitedReady(readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbFinalInst)), fbFinalInst);
			markExitedReady(revCfg, revEntry.instance_id);
			markExitedReady(afterCfg, afterEntry.instance_id);

			const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth }) as {
				settled: boolean; reason?: string; restart_pending?: { restart_id: string };
			};
			assert.equal(settled.settled, true, settled.reason);
			assert.ok(settled.restart_pending, "Restart should apply when after failed");

			const report = readLatestRestartReport(f.dbPath, pub.factory_id);
			assert.match(report, /Why it restarted: after failed: deploy broke/);
			assert.match(report, /build \(succeeded; reported success\): fallback fixed build/);
			assert.doesNotMatch(report, /build \(failed.*cheap failed/);
		});
	}
});

test("Finding 3: uncertain single-model fallback suppresses exhaustion request while live", async t => {
	const f = makeFallbackFixture(t);
	const auth = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Uncertain fallback suppresses request",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					on_exhausted: "failed",
					fallback: { persona: "fallbackSingle" },
				},
			},
		],
	};
	const pub = f.factory({ action: "publish", name: "uncertain-fb-no-req", draft, sessionModel: SESSION_MODEL });
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ref-unc", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const taskId = launched.task_id;
	const manifest = launched.manifest;
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
	const fbInst = `${buildEntry.instance_id}-fallback`;

	await runLadderFailureViaWorker(t, buildCfg, "cheap failed");
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const s2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
	const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
	await runLadderFailureViaWorker(t, s2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

	const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
	markAliveReady(fbCfg, fbInst, "test-provider/strong-model");
	updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "uncertain", error: "tab close refused" }));

	assert.equal(pendingRequests(f, pub.factory_id).length, 0, "factory must not raise exhaustion while uncertain fallback may still run");
	assert.equal(viewerRequests(f, pub.factory_id).filter(r => r.state === "pending").length, 0, "viewer must not raise exhaustion while uncertain fallback may still run");
});

test("Finding 4: isolated settlement guards for single-model and ladder fallbacks", async t => {
	const f = makeFallbackFixture(t);
	const auth = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Settlement guard matrix",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					max_revisions: 1,
					on_exhausted: "failed",
					fallback: { persona: "fallbackSingle" },
				},
			},
		],
	};
	const pub = f.factory({ action: "publish", name: "fb-guards", draft, sessionModel: SESSION_MODEL });
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ref-guards", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const taskId = launched.task_id;
	const manifest = launched.manifest;
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
	const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
	const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));
	const fbInst = `${buildEntry.instance_id}-fallback`;
	const fbKey = `${fbInst}.3`;

	// Reach a cleanly completed escalation baseline where fallback exited with result & released ownership.
	const bw = workerFromConfig(t, configPathFor(manifest.session_dir, buildEntry.instance_id), { model: splitModel(buildCfg.expected_model) });
	const rw = workerFromConfig(t, configPathFor(manifest.session_dir, revEntry.instance_id), { model: splitModel(revCfg.expected_model) });
	await bw.start(); await bw.beforeStart();
	await rw.start(); await rw.beforeStart();
	await bw.complete({ status: "success", summary: "t1", detail: "t1" });
	await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.1`));
	await rw.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: rejectFindings("G1") } });
	await bw.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, buildEntry.instance_id, `${buildEntry.instance_id}.2`));
	await bw.complete({ status: "success", summary: "t2", detail: "t2" });
	await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.2`));
	await rw.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: rejectFindings("G2") } });
	markExitedReady(buildCfg, buildEntry.instance_id);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
	const fw = workerFromConfig(t, configPathFor(manifest.session_dir, fbInst), { model: splitModel(fbCfg.expected_model) });
	await fw.start();
	await fw.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, fbInst, fbKey));
	await fw.complete({ status: "success", summary: "fb ok", detail: "fb ok" });
	await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, fbInst, revEntry.instance_id, `${revEntry.instance_id}.3`));
	await rw.complete({ status: "success", summary: "approved", detail: "approved", outputs: { verdict: "approve", findings: [] } });
	markExitedReady(fbCfg, fbInst);
	markExitedReady(revCfg, revEntry.instance_id);

	// Baseline is settled!
	assert.equal(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");

	// 1. Live launch owner on loop.target blocks settlement with resume_risk.
	writeLaunchOwner(manifest.session_dir, buildEntry.instance_id);
	let obs = f.service.settlementObservations(taskId, f.cwd);
	assert.notEqual(obs.execution_settlement.state, "settled");
	assert.ok(obs.resume_risk.some(r => r.includes("launch owner")));
	clearLaunchOwner(manifest.session_dir, buildEntry.instance_id);
	assert.equal(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");

	// 2. Detached marker on single-model fallback blocks settlement with resume_risk.
	const detachedFile = join(manifest.session_dir, `${fbInst}.detached.json`);
	atomicJson(detachedFile, { outcome_recorded: false });
	obs = f.service.settlementObservations(taskId, f.cwd);
	assert.equal(obs.execution_settlement.state, "unknown");
	assert.ok(obs.resume_risk.some(r => r.includes(fbInst)));
	rmSync(detachedFile);
	assert.equal(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");

	// 3. Retained admitted ownership on single-model fallback blocks settlement with resume_risk.
	const fbOwnFile = ownershipPath(manifest.session_dir, fbInst);
	atomicJson(fbOwnFile, ownershipRecord({
		identity: { run_id: taskId, node_id: "build", persona_name: "fallbackSingle", instance_id: fbInst, attempt_id: `${fbInst}.1` },
		state: "admitted",
		write_paths: ["src/**"],
		read_paths: [],
		waiting_for: [],
		startup_seen: false,
		admitted_at: new Date().toISOString(),
	}));
	obs = f.service.settlementObservations(taskId, f.cwd);
	assert.notEqual(obs.execution_settlement.state, "settled");
	assert.ok(obs.resume_risk.some(r => r.includes("write ownership")));
	rmSync(fbOwnFile);
	assert.equal(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");

	// 4. Active escalation phases (committed / fencing_original / launching) block settlement while loop is unfinalized.
	const revFinFile = join(manifest.session_dir, `${revEntry.instance_id}.finalize.json`);
	const revTransFile = join(manifest.session_dir, `${revEntry.instance_id}.3.transition.json`);
	const savedRevFin = readJson<unknown>(revFinFile);
	const hasRevTrans = existsSync(revTransFile);
	const savedRevTrans = hasRevTrans ? readJson<unknown>(revTransFile) : undefined;
	rmSync(revFinFile);
	if (hasRevTrans) rmSync(revTransFile);
	for (const phase of ["committed", "fencing_original", "launching"] as const) {
		updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase }));
		obs = f.service.settlementObservations(taskId, f.cwd);
		assert.notEqual(obs.execution_settlement.state, "settled", `phase ${phase} must block settlement`);
	}
	atomicJson(revFinFile, savedRevFin);
	if (hasRevTrans) atomicJson(revTransFile, savedRevTrans);

	// 5. Admitted escalation phase without outcome blocks settlement.
	const fbResFile = resultPath(manifest.session_dir, fbKey);
	const savedFbRes = readJson<unknown>(fbResFile);
	rmSync(fbResFile);
	updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "admitted" }));
	obs = f.service.settlementObservations(taskId, f.cwd);
	assert.notEqual(obs.execution_settlement.state, "settled");
	atomicJson(fbResFile, savedFbRes);
	updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "completed" }));
	assert.equal(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");

	// 6. Corrupt escalation record blocks settlement as unknown.
	const escFile = escalationPath(manifest.session_dir, revEntry.instance_id);
	const savedEsc = readJson<unknown>(escFile);
	writeFileSync(escFile, "{not json");
	obs = f.service.settlementObservations(taskId, f.cwd);
	assert.equal(obs.execution_settlement.state, "unknown");
	atomicJson(escFile, savedEsc);
	assert.equal(f.service.settlementObservations(taskId, f.cwd).execution_settlement.state, "settled");
});

test("Finding 4: fallback-ladder live successor, verifyBoundReviewPlan, and retained definition tampering checks", async t => {
	const f = makeFallbackFixture(t);
	const auth = createManagerAuthority();
	const draft = {
		topology: "graph" as const,
		task: "Tamper and fallback ladder guards",
		project_cwd: f.cwd,
		coms_extension: f.coms,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					on_exhausted: "failed",
					fallback: { persona: "fallbackLadder" },
				},
			},
		],
	};
	const pub = f.factory({ action: "publish", name: "tamper-guards", draft, sessionModel: SESSION_MODEL });
	const def = readDefinition(f.dbPath, pub.factory_id, "v1");

	// verifyBoundReviewPlan rejects tampered fallback persona, model, thinking, and model_ladder.
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ref-tg", brief: "Go" });
	const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const manifest = launched.manifest;
	const boundDef = def as unknown as Parameters<typeof verifyBoundReviewPlan>[0];
	assert.doesNotThrow(() => verifyBoundReviewPlan(boundDef, manifest.review_plan, manifest.pane_manifest));
	for (const mutate of [
		(p: NonNullable<typeof manifest.review_plan>) => { p.loops[0]!.fallback!.persona = "other"; },
		(p: NonNullable<typeof manifest.review_plan>) => { p.loops[0]!.fallback!.model = "test-provider/other"; },
		(p: NonNullable<typeof manifest.review_plan>) => { p.loops[0]!.fallback!.thinking = "off"; },
		(p: NonNullable<typeof manifest.review_plan>) => { p.loops[0]!.fallback!.model_ladder![0]!.tries = 2; },
	]) {
		const copy = structuredClone(manifest.review_plan!);
		mutate(copy);
		assert.throws(() => verifyBoundReviewPlan(boundDef, copy, manifest.pane_manifest), /does not match the bound definition/i);
	}

	// prepareFromDefinition rejects tampered two-agent loop, one-per-run, budget floor, and model/ladder mismatch.
	const cloneAndCheck = (mutate: (d: RetainedFactoryDefinition) => void, pattern: RegExp) => {
		const copy = structuredClone(def);
		mutate(copy);
		assert.throws(() => f.service.prepareFromDefinition(copy, { checkHerdrEnv: false }), pattern);
	};
	cloneAndCheck(d => {
		d.agents.find(a => a.node.node_id === "review")!.decision!.loop_body = ["build", "mid", "review"];
	}, /two-agent loop/i);
	cloneAndCheck(d => {
		d.agents.push({
			...structuredClone(d.agents[0]!),
			node: { ...structuredClone(d.agents[0]!.node), node_id: "build2", inbound_edges: [] },
		});
		d.agents.push({
			...structuredClone(d.agents[1]!),
			node: { ...structuredClone(d.agents[1]!.node), node_id: "review2", inbound_edges: ["build2"] },
			decision: { ...structuredClone(d.agents[1]!.decision!), on_reject: "build2", loop_body: ["build2", "review2"] },
		});
	}, /at most one escalating loop/i);
	cloneAndCheck(d => { d.max_total_attempts = 2; }, /cannot cover initial attempts, loop revisions, and the fallback attempts/i);
	cloneAndCheck(d => {
		(d.agents.find(a => a.node.node_id === "review")!.decision!.fallback as { model?: string }).model = "test-provider/wrong";
	}, /decision\.fallback\.model does not match/i);
	cloneAndCheck(d => {
		(d.agents.find(a => a.node.node_id === "review")!.decision!.fallback as { thinking?: string }).thinking = "off";
	}, /decision\.fallback\.thinking does not match/i);
	cloneAndCheck(d => {
		(d.agents.find(a => a.node.node_id === "review")!.decision!.fallback as { model_ladder?: Array<{ tries: number }> }).model_ladder![0]!.tries = 2;
	}, /decision\.fallback\.model_ladder does not match/i);

	// Fallback-ladder live successor blocks settlement with resume_risk even when esc.phase is completed.
	const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
	const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
	const fbInst = `${buildEntry.instance_id}-fallback`;
	const fbS2Inst = `${fbInst}-s2`;
	await runLadderFailureViaWorker(t, buildCfg, "cheap failed");
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const bS2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
	const bSucc = readNodeSuccessions(manifest.session_dir, launched.task_id, buildEntry.instance_id)[0]!;
	await runLadderFailureViaWorker(t, bS2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
	await runLadderFailureViaWorker(t, fbCfg, "fb1 failed", offerWake(manifest.session_dir, manifest.token, bS2Cfg.instance_id, fbInst, `${fbInst}.1`));
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const fbS2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbS2Inst));
	markAliveReady(fbS2Cfg, fbS2Inst, "test-provider/fb-second");
	updateEscalation(manifest.session_dir, launched.task_id, manifest.review_plan!.loops[0]!, () => ({ phase: "completed" }));
	const obs = f.service.settlementObservations(launched.task_id, f.cwd);
	assert.notEqual(obs.execution_settlement.state, "settled");
	assert.ok(obs.resume_risk.some(r => r.includes(fbS2Inst)), `expected resume_risk for live ${fbS2Inst}, got: ${JSON.stringify(obs.resume_risk)}`);
});

test("Round 2 Finding 1: cancelling before the fallback claims settles when stopped/cancelled and stays clearable when exited without outcome", async t => {
	for (const fbPersona of ["fallbackSingle", "fallbackLadder"] as const) {
		await t.test(`committed cancel (${fbPersona})`, async st => {
			const f = makeFallbackFixture(st);
			const auth = createManagerAuthority();
			const draft = {
				topology: "graph" as const,
				task: `Cancel committed ${fbPersona}`,
				project_cwd: f.cwd,
				coms_extension: f.coms,
				restart: { max_restarts: 2 },
				agents: [
					{ node_id: "build", persona: "builder", sub_task: "Build" },
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						decision: {
							on_reject: "build",
							structured_review: true,
							max_revisions: 1,
							on_exhausted: "failed",
							fallback: { persona: fbPersona },
						},
					},
				],
			};
			const pub = f.factory({ action: "publish", name: `r2-cc-${fbPersona}`, draft, sessionModel: SESSION_MODEL });
			f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
			const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `r2-cc-${fbPersona}`, brief: "Go" });
			const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
			const taskId = launched.task_id;
			const manifest = launched.manifest;
			const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
			const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
			const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
			const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));

			const bw = workerFromConfig(st, configPathFor(manifest.session_dir, buildEntry.instance_id), { model: splitModel(buildCfg.expected_model) });
			const rw = workerFromConfig(st, configPathFor(manifest.session_dir, revEntry.instance_id), { model: splitModel(revCfg.expected_model) });
			await bw.start(); await bw.beforeStart();
			await rw.start(); await rw.beforeStart();
			await bw.complete({ status: "success", summary: "t1", detail: "t1" });
			await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.1`));
			await rw.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: rejectFindings("CC1") } });
			await bw.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, buildEntry.instance_id, `${buildEntry.instance_id}.2`));
			await bw.complete({ status: "success", summary: "t2", detail: "t2" });
			await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.2`));
			await rw.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: rejectFindings("CC2") } });
			markExitedReady(buildCfg, buildEntry.instance_id);
			// Escalation is committed, not yet launched.
			assert.equal(readEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!)?.phase, "committed");

			// Cancel run while escalation is still committed.
			const cancelled = await f.factory({ action: "cancel_run", factory_id: pub.factory_id, input_id: inp.input_id, attempt_id: launched.attempt_id, task_id: taskId, authority: auth, confirm: async () => true }) as { cancelled: boolean };
			assert.equal(cancelled.cancelled, true);
			markExitedReady(revCfg, revEntry.instance_id);
			const revDispKey = `${revEntry.instance_id}.3`;
			if (!existsSync(dispositionPath(manifest.session_dir, revDispKey)) && !existsSync(resultPath(manifest.session_dir, revDispKey))) {
				atomicJson(dispositionPath(manifest.session_dir, revDispKey), dispositionRecord(
					{ ...revEntry, task_id: taskId, attempt_id: revDispKey },
					"cancelled",
					"Cancelled before fallback launch",
					[{ node_id: "review", state: "cancelled", reason: "Cancelled before fallback launch" }],
					new Date().toISOString(),
				));
			}
			// Finalize loop as cancelled (as cancel handler does).
			atomicJson(join(manifest.session_dir, `${revEntry.instance_id}.finalize.json`), {
				version: 1,
				run_id: taskId,
				instance_id: revEntry.instance_id,
				attempt_id: revDispKey,
				finalized_by: "dispatcher",
			});
			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

			assert.equal(pendingRequests(f, pub.factory_id).length, 0);
			assert.equal(viewerRequests(f, pub.factory_id).filter(r => r.state === "pending").length, 0);
			const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth }) as {
				settled: boolean; reason?: string; restart_pending?: unknown;
			};
			assert.equal(settled.settled, true, settled.reason);
			assert.equal(settled.restart_pending, undefined);
		});

		await t.test(`launching cancel (${fbPersona})`, async st => {
			const f = makeFallbackFixture(st);
			const auth = createManagerAuthority();
			const draft = {
				topology: "graph" as const,
				task: `Cancel launching ${fbPersona}`,
				project_cwd: f.cwd,
				coms_extension: f.coms,
				restart: { max_restarts: 2 },
				agents: [
					{ node_id: "build", persona: "climber", sub_task: "Build" },
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						decision: {
							on_reject: "build",
							structured_review: true,
							on_exhausted: "failed",
							fallback: { persona: fbPersona },
						},
					},
				],
			};
			const pub = f.factory({ action: "publish", name: `r2-lc-${fbPersona}`, draft, sessionModel: SESSION_MODEL });
			f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
			const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `r2-lc-${fbPersona}`, brief: "Go" });
			const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
			const taskId = launched.task_id;
			const manifest = launched.manifest;
			const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
			const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
			const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
			const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));
			const fbInst = `${buildEntry.instance_id}-fallback`;

			await runLadderFailureViaWorker(st, buildCfg, "cheap failed");
			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
			const s2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
			const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
			await runLadderFailureViaWorker(st, s2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

			const fbCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, fbInst));
			const fbKey = `${fbInst}.1`;
			assert.equal(readEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!)?.phase, "launching");

			// Cancel while escalation is launching.
			await f.factory({ action: "cancel_run", factory_id: pub.factory_id, input_id: inp.input_id, attempt_id: launched.attempt_id, task_id: taskId, authority: auth, confirm: async () => true });
			markExitedReady(revCfg, revEntry.instance_id);
			const revDispKey = `${revEntry.instance_id}.1`;
			if (!existsSync(dispositionPath(manifest.session_dir, revDispKey)) && !existsSync(resultPath(manifest.session_dir, revDispKey))) {
				atomicJson(dispositionPath(manifest.session_dir, revDispKey), dispositionRecord(
					{ ...revEntry, task_id: taskId, attempt_id: revDispKey },
					"cancelled",
					"Cancelled while fallback launching",
					[{ node_id: "review", state: "cancelled", reason: "Cancelled while fallback launching" }],
					new Date().toISOString(),
				));
			}
			atomicJson(join(manifest.session_dir, `${revEntry.instance_id}.finalize.json`), {
				version: 1,
				run_id: taskId,
				instance_id: revEntry.instance_id,
				attempt_id: revDispKey,
				finalized_by: "dispatcher",
			});

			// While fallback is still alive, settlement MUST stay blocked with resume_risk.
			markAliveReady(fbCfg, fbInst, fbCfg.expected_model);
			const obsAlive = f.service.settlementObservations(taskId, f.cwd);
			assert.notEqual(obsAlive.execution_settlement.state, "settled");
			assert.ok(obsAlive.resume_risk.length > 0, "live launching fallback after cancel must report resume_risk");

			// Exited WITHOUT a saved outcome -> unknown (clearable, no resume_risk), NOT stuck waiting.
			markExitedReady(fbCfg, fbInst, fbCfg.expected_model);
			const obsNoOutcome = f.service.settlementObservations(taskId, f.cwd);
			assert.equal(obsNoOutcome.execution_settlement.state, "unknown");
			assert.equal(obsNoOutcome.resume_risk.length, 0);

			// Once fallback saves its cancelled disposition and exits, run settles cleanly!
			atomicJson(dispositionPath(manifest.session_dir, fbKey), dispositionRecord(
				{ ...buildEntry, instance_id: fbInst, persona_name: fbPersona, task_id: taskId, attempt_id: fbKey },
				"cancelled",
				"Cancelled before claim",
				[{ node_id: "build", state: "cancelled", reason: "Cancelled before claim" }],
				new Date().toISOString(),
			));
			await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
			assert.equal(pendingRequests(f, pub.factory_id).length, 0);
			assert.equal(viewerRequests(f, pub.factory_id).filter(r => r.state === "pending").length, 0);
			const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth }) as {
				settled: boolean; reason?: string; restart_pending?: unknown;
			};
			assert.equal(settled.settled, true, settled.reason);
			assert.equal(settled.restart_pending, undefined);
		});
	}
});

test("Round 2 Finding 5: finalized uncertain fallback, fallbackStartupFailed guards, and corrupt escalation reason", async t => {
	// 1. Finalized uncertain fallback MUST raise the builder's ladder exhaustion request in both factory and viewer.
	{
		const f = makeFallbackFixture(t);
		const auth = createManagerAuthority();
		const draft = {
			topology: "graph" as const,
			task: "Finalized uncertain fallback raises request",
			project_cwd: f.cwd,
			coms_extension: f.coms,
			agents: [
				{ node_id: "build", persona: "climber", sub_task: "Build" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					sub_task: "Review",
					decision: {
						on_reject: "build",
						structured_review: true,
						on_exhausted: "failed",
						fallback: { persona: "fallbackSingle" },
					},
				},
			],
		};
		const pub = f.factory({ action: "publish", name: "r2-unc-fin", draft, sessionModel: SESSION_MODEL });
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "r2-unc-fin", brief: "Go" });
		const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const taskId = launched.task_id;
		const manifest = launched.manifest;
		const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));

		await runLadderFailureViaWorker(t, buildCfg, "cheap failed");
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Cfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, `${buildEntry.instance_id}-s2`));
		const bSucc = readNodeSuccessions(manifest.session_dir, taskId, buildEntry.instance_id)[0]!;
		await runLadderFailureViaWorker(t, s2Cfg, "mid failed", successionWake(manifest.session_dir, manifest.token, buildEntry.instance_id, bSucc.successor_attempt_id, bSucc));
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });

		updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "uncertain", error: "tab close refused" }));
		// Unfinalized: suppressed.
		assert.equal(pendingRequests(f, pub.factory_id).length, 0);
		assert.equal(viewerRequests(f, pub.factory_id).filter(r => r.state === "pending").length, 0);

		// Finalize the reviewer attempt: request MUST appear in both factory and viewer.
		const revKey = `${revEntry.instance_id}.1`;
		atomicJson(dispositionPath(manifest.session_dir, revKey), dispositionRecord(
			{ ...revEntry, task_id: taskId, attempt_id: revKey },
			"blocked",
			"Fallback uncertain after stop",
			[{ node_id: "build", state: "failed", reason: "Fallback uncertain" }],
			new Date().toISOString(),
		));
		atomicJson(join(manifest.session_dir, `${revEntry.instance_id}.finalize.json`), {
			version: 1,
			run_id: taskId,
			instance_id: revEntry.instance_id,
			attempt_id: revKey,
			finalized_by: "dispatcher",
			exhausted: { state: "failed", reason: "Fallback uncertain after stop" },
		});

		const fReqs = pendingRequests(f, pub.factory_id);
		const vReqs = viewerRequests(f, pub.factory_id).filter(r => r.state === "pending");
		assert.equal(fReqs.length, 1);
		assert.equal(vReqs.length, 1);
		assert.equal(vReqs[0]!.request_id, fReqs[0]!.request_id);
	}

	// 2. fallbackStartupFailed rejects non-dispatcher finalization, wrong attempt, missing exhausted, and cancelled disposition.
	{
		const f = makeFallbackFixture(t);
		const auth = createManagerAuthority();
		const draft = {
			topology: "graph" as const,
			task: "fallbackStartupFailed guards",
			project_cwd: f.cwd,
			coms_extension: f.coms,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					sub_task: "Review",
					decision: {
						on_reject: "build",
						structured_review: true,
						max_revisions: 1,
						on_exhausted: "failed",
						fallback: { persona: "fallbackSingle" },
					},
				},
			],
		};
		const pub = f.factory({ action: "publish", name: "r2-fsf-guards", draft, sessionModel: SESSION_MODEL });
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "r2-fsf-guards", brief: "Go" });
		const launched = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const taskId = launched.task_id;
		const manifest = launched.manifest;
		const buildEntry = manifest.pane_manifest.find(e => e.node_id === "build")!;
		const revEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const buildCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, buildEntry.instance_id));
		const revCfg = readJson<WorkerConfig>(configPathFor(manifest.session_dir, revEntry.instance_id));

		const bw = workerFromConfig(t, configPathFor(manifest.session_dir, buildEntry.instance_id), { model: splitModel(buildCfg.expected_model) });
		const rw = workerFromConfig(t, configPathFor(manifest.session_dir, revEntry.instance_id), { model: splitModel(revCfg.expected_model) });
		await bw.start(); await bw.beforeStart();
		await rw.start(); await rw.beforeStart();
		await bw.complete({ status: "success", summary: "t1", detail: "t1" });
		await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.1`));
		await rw.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: rejectFindings("FG1") } });
		await bw.beforeStart(offerWake(manifest.session_dir, manifest.token, revEntry.instance_id, buildEntry.instance_id, `${buildEntry.instance_id}.2`));
		await bw.complete({ status: "success", summary: "t2", detail: "t2" });
		await rw.beforeStart(offerWake(manifest.session_dir, manifest.token, buildEntry.instance_id, revEntry.instance_id, `${revEntry.instance_id}.2`));
		await rw.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: rejectFindings("FG2") } });

		updateEscalation(manifest.session_dir, taskId, manifest.review_plan!.loops[0]!, () => ({ phase: "failed", error: "tab create failed" }));
		const finFile = join(manifest.session_dir, `${revEntry.instance_id}.finalize.json`);
		const rev3Key = `${revEntry.instance_id}.3`;
		const writeDisp = (state: "blocked" | "cancelled") => atomicJson(dispositionPath(manifest.session_dir, rev3Key), dispositionRecord(
			{ ...revEntry, task_id: taskId, attempt_id: rev3Key },
			state,
			state === "cancelled" ? "Cancelled" : "tab create failed",
			[{ node_id: "build", state: state === "cancelled" ? "cancelled" : "failed", reason: "test" }],
			new Date().toISOString(),
		));
		const assertNoRequests = (label: string) => {
			assert.equal(pendingRequests(f, pub.factory_id).length, 0, `${label}: factory`);
			assert.equal(viewerRequests(f, pub.factory_id).filter(r => r.state === "pending").length, 0, `${label}: viewer`);
		};

		writeDisp("blocked");
		// Non-dispatcher finalizer.
		atomicJson(finFile, { version: 1, run_id: taskId, instance_id: revEntry.instance_id, attempt_id: rev3Key, finalized_by: revEntry.instance_id, exhausted: { state: "failed", reason: "tab create failed" } });
		assertNoRequests("non-dispatcher finalizer");

		// Wrong attempt number (2 instead of fallback_attempt 3).
		atomicJson(finFile, { version: 1, run_id: taskId, instance_id: revEntry.instance_id, attempt_id: `${revEntry.instance_id}.2`, finalized_by: "dispatcher", exhausted: { state: "failed", reason: "tab create failed" } });
		assert.equal(pendingRequests(f, pub.factory_id).filter(r => r.state === "pending").length, 0, "wrong attempt: factory");
		assert.equal(viewerRequests(f, pub.factory_id).filter(r => r.state === "pending").length, 0, "wrong attempt: viewer");

		// Missing exhausted block.
		atomicJson(finFile, { version: 1, run_id: taskId, instance_id: revEntry.instance_id, attempt_id: rev3Key, finalized_by: "dispatcher" });
		assertNoRequests("missing exhausted");

		// Cancelled disposition even with exhausted block.
		writeDisp("cancelled");
		atomicJson(finFile, { version: 1, run_id: taskId, instance_id: revEntry.instance_id, attempt_id: rev3Key, finalized_by: "dispatcher", exhausted: { state: "failed", reason: "tab create failed" } });
		assertNoRequests("cancelled disposition");

		// Corrupt escalation record surfaces fallback escalation in settlementObservations reason.
		const escFile = escalationPath(manifest.session_dir, revEntry.instance_id);
		writeFileSync(escFile, "{bad json");
		const corruptObs = f.service.settlementObservations(taskId, f.cwd);
		assert.equal(corruptObs.execution_settlement.state, "unknown");
		assert.match(corruptObs.execution_settlement.reason ?? "", /fallback escalation/i);
	}
});
