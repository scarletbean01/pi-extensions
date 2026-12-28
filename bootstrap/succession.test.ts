import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { acquireCheckoutObservation } from "./checkout-observation.ts";
import { sha256Text } from "./contracts.ts";
import {
	evaluateNodeSuccessionOffer, handoffClaimPath, handoffOfferPath,
} from "./handoff.ts";
import {
	commitNodeSuccessionWithHold, needsAnySuccessionAdvance,
} from "./succession.ts";
import {
	BOUND_SUCCESSION_VERSION, commitNodeSuccession, readNodeSuccession, successionCooperationGroupForRoot,
	successionRecordPath, successorInstanceForAttempt, updateNodeSuccession,
	writeBoundSuccessionSpec, type BoundSuccessionSpec,
} from "./succession-store.ts";
import { atomicJson, lockHeld, readJson, readyPath, type WorkerConfig } from "./session-store.ts";
import { readEscalation, updateEscalation } from "./review-loop.ts";
import { model, notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const DEAD_PID = 2 ** 22 + 12345;
const strongerModel = "test-provider/stronger-model";
const strongerOverrides = {
	model: { provider: "test-provider", id: "stronger-model" },
	tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
};
const topModel = "test-provider/top-model";
const topOverrides = {
	model: { provider: "test-provider", id: "top-model" },
	tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
};

function writePersona(cwd: string, name: string, targetModel: string, body = `Inspect checkout and finish work as ${name}.`) {
	writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), [
		"---",
		`name: ${name}`,
		`description: ${name} persona`,
		`model: ${targetModel}`,
		"tools: read, bash, edit, write",
		"---",
		body,
		"",
	].join("\n"));
}

function makeBoundSpec(params: {
	runId: string;
	token: string;
	nodeId: string;
	rootInstanceId: string;
	sequence: number;
	predecessorInstanceId: string;
	predecessorAttemptId: string;
	successorInstanceId: string;
	successorAttemptId: string;
	personaName: string;
	cwd: string;
	targetModel: string;
	prompt: string;
}): BoundSuccessionSpec {
	return {
		version: BOUND_SUCCESSION_VERSION,
		run_id: params.runId,
		token: params.token,
		node_id: params.nodeId,
		root_instance_id: params.rootInstanceId,
		sequence: params.sequence,
		predecessor_instance_id: params.predecessorInstanceId,
		predecessor_attempt_id: params.predecessorAttemptId,
		successor_instance_id: params.successorInstanceId,
		successor_attempt_id: params.successorAttemptId,
		persona_name: params.personaName,
		persona_file: join(params.cwd, ".pi", "agents", `${params.personaName}.md`),
		persona_content_sha256: sha256Text(params.prompt),
		system_prompt: params.prompt,
		system_prompt_sha256: sha256Text(params.prompt),
		model: params.targetModel,
		tools: ["read", "bash", "edit", "write"],
		extensions: [],
		inherit_extensions: false,
		inherit_mcp: false,
		inherit_skills: false,
		context_files: false,
		coms_extension: join(params.cwd, "extensions", "coms.ts"),
	};
}

function markAgentExited(sessionDir: string, instanceId: string) {
	const rdyPath = readyPath(sessionDir, instanceId);
	if (existsSync(rdyPath)) {
		const rdy = readJson<Record<string, unknown>>(rdyPath);
		atomicJson(rdyPath, { ...rdy, pid: DEAD_PID });
	}
}

async function setupNoReviewerRun(t: test.TestContext, options: { writeScopeMode?: "blocking" | "warning_only"; retainHold?: boolean } = {}) {
	const f = serviceFixture(t, ["implementer", "stronger", "top", "docwriter"]);
	writePersona(f.cwd, "stronger", strongerModel, "Bound stronger prompt.");
	writePersona(f.cwd, "top", topModel, "Bound top prompt.");
	mkdirSync(join(f.cwd, "src"), { recursive: true });
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const v = 0;\n");
	const run = await f.service.generate({
		topology: "graph",
		task: "Node-failure succession without a reviewer",
		project_cwd: f.cwd,
		cleanup: "manual",
		...(options.writeScopeMode ? { write_scope_mode: options.writeScopeMode } : {}),
		agents: [
			{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "Build module" },
			{ node_id: "docs", persona: "docwriter", write_paths: ["src/**"], sub_task: "Update overlapping docs" },
		],
	}, model);
	const byNode = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const buildEntry = byNode.get("build")!;
	const docsEntry = byNode.get("docs")!;
	const buildCfgPath = join(run.session_dir, `${buildEntry.instance_id}.config.json`);
	if (options.retainHold !== false) {
		atomicJson(buildCfgPath, { ...readJson<WorkerConfig>(buildCfgPath), retain_hold_on_failure: true });
	}
	const build = workerFromConfig(t, buildCfgPath);
	const docs = workerFromConfig(t, join(run.session_dir, `${docsEntry.instance_id}.config.json`));
	f.onTabClose.set(buildEntry.tab_id!, async () => {
		await build.shutdown("quit");
		markAgentExited(run.session_dir, buildEntry.instance_id);
	});
	f.onTabClose.set(docsEntry.tab_id!, () => docs.shutdown("quit"));
	await build.start();
	await docs.start();
	const docsOwnership = () => f.service.status(run.task_id).agents.find(a => a.node_id === "docs")?.ownership_status;
	return { f, run, buildEntry, docsEntry, build, docs, docsOwnership };
}

test("node-failure succession with no reviewer: committed record is the offer source, successor claims once before working, and holds stay active until final completion", async t => {
	const x = await setupNoReviewerRun(t);
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true);
	assert.equal(x.docsOwnership(), "waiting");

	// Attempt 1 fails with no reviewer.
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "First agent failed", detail: "boom" });

	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	const s2AttemptId = `${s2Id}.2`;
	const spec = makeBoundSpec({
		runId: x.run.task_id,
		token: x.run.token,
		nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id,
		sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id,
		predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id,
		successorAttemptId: s2AttemptId,
		personaName: "stronger",
		cwd: x.f.cwd,
		targetModel: strongerModel,
		prompt: "Bound stronger prompt.",
	});
	writeBoundSuccessionSpec(x.run.session_dir, spec);

	const { record, offer } = commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir,
			run_id: x.run.task_id,
			node_id: "build",
			root_instance_id: x.buildEntry.instance_id,
			sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id,
			predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: x.buildEntry.persona_name,
			successor_instance_id: s2Id,
			successor_attempt_id: s2AttemptId,
			successor_persona: "stronger",
			successor_model: strongerModel,
			trigger_reason: "First agent failed",
		},
	});

	// Offer's source is the committed succession record itself.
	assert.equal(offer.offered_by, "dispatcher");
	assert.equal(offer.handoff_id, record.handoff_id);
	assert.equal(offer.input_digest, record.input_digest);
	assert.equal(offer.result_path, successionRecordPath(x.run.session_dir, x.buildEntry.instance_id, 1));

	// Live-edit the persona after commit: bound spec must win.
	writePersona(x.f.cwd, "stronger", "other/wrong-model", "Live-edited prompt must be ignored.");

	// Overlapping writer AND unrelated checkout observer stay blocked while succession is committed.
	await x.docs.beforeStart();
	assert.equal(x.docsOwnership(), "waiting");
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: x.f.cwd,
			sessionDir: x.run.session_dir,
			runId: "unrelated-run",
			nodeId: "other",
			instanceId: "other-1",
			attemptId: "other-1",
			mode: "exclusive",
			waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);

	// Dispatcher advances: fences a1-build, launches a1-build-s2 from bound spec, confirms identity & model, delivers offer.
	const afterLaunch = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(afterLaunch.manifest.pane_manifest.find(e => e.node_id === "build")?.status, "closed");
	const launchingRec = readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1);
	assert.equal(launchingRec?.phase, "launching", `succession error: ${launchingRec?.error}`);
	assert.equal(afterLaunch.outcome.terminal, false);
	assert.equal(afterLaunch.agents.filter(a => a.node_id === "build").length, 1);

	const s2ConfigPath = join(x.run.session_dir, `${s2Id}.config.json`);
	const s2Config = readJson<WorkerConfig>(s2ConfigPath);
	assert.equal(s2Config.expected_model, strongerModel);
	assert.equal(s2Config.persona, "Bound stronger prompt.");
	assert.equal(s2Config.succession?.handoff_id, record.handoff_id);

	// Still blocked between original close and successor admission.
	await x.docs.beforeStart();
	assert.equal(x.docsOwnership(), "waiting");
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: x.f.cwd,
			sessionDir: x.run.session_dir,
			runId: "unrelated-run",
			nodeId: "other",
			instanceId: "other-1",
			attemptId: "other-1",
			mode: "exclusive",
			waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);

	const s2 = workerFromConfig(t, s2ConfigPath, strongerOverrides);
	await s2.start();
	const claimPath = handoffClaimPath(x.run.session_dir, s2Id, x.buildEntry.instance_id);
	assert.equal(existsSync(claimPath), false, "starting the successor alone must not claim or start work");

	// A non-handoff message cannot start work before claiming the offer.
	await s2.beforeStart({ type: "message", customType: "user", content: "Do work without claim" });
	assert.equal(existsSync(claimPath), false);

	// Claiming the offer happens exactly once before working.
	await s2.deliverFollowUps();
	assert.equal(existsSync(claimPath), true);
	const claimContent = readFileSync(claimPath, "utf8");
	const claim = readJson<{ handoff_id: string; input_digest: string; state: string; offer: string }>(claimPath);
	assert.equal(claim.handoff_id, record.handoff_id);
	assert.equal(claim.input_digest, record.input_digest);
	assert.equal(claim.state, "accepted");
	assert.equal(claim.offer, "matched");
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "admitted");

	// Duplicate wake-up does not overwrite the claim or restart work.
	await s2.beforeStart({
		type: "message",
		customType: "bootstrap-pane-wake",
		content: `bootstrap-handoff:${x.run.token}:${x.buildEntry.instance_id}\nhandoff-id: ${record.handoff_id}\ninput-digest: ${record.input_digest}\n`,
	});
	assert.equal(readFileSync(claimPath, "utf8"), claimContent);

	// Successor completes successfully -> single node reflects success -> holds release!
	await s2.complete({ status: "success", summary: "Successor fixed it", detail: "done" });
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "completed");

	const settledBuild = x.f.service.status(x.run.task_id);
	assert.equal(settledBuild.agents.filter(a => a.node_id === "build").length, 1);
	assert.equal(settledBuild.agents.find(a => a.node_id === "build")?.attempt_id, s2AttemptId);
	assert.equal(settledBuild.agents.find(a => a.node_id === "build")?.result_status, "success");

	// Now overlapping writer AND unrelated checkout observer can acquire.
	await x.docs.beforeStart();
	await x.docs.complete({ status: "success", summary: "Docs updated", detail: "ok" });
	const lease = await acquireCheckoutObservation({
		projectCwd: x.f.cwd,
		sessionDir: x.run.session_dir,
		runId: "unrelated-run",
		nodeId: "other",
		instanceId: "other-1",
		attemptId: "other-1",
		mode: "exclusive",
		waitMs: 500,
	});
	lease.release();
});

test("supports several successions in a row under one node with distinct instances and continuous holds", async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "Attempt 1 failed", detail: "fail 1" });

	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	const s3Id = successorInstanceForAttempt(x.buildEntry.instance_id, 3);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "Bound stronger prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: x.buildEntry.persona_name,
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Attempt 1 failed",
		},
	});

	await x.f.service.statusWithCleanup(x.run.task_id);
	const s2 = workerFromConfig(t, join(x.run.session_dir, `${s2Id}.config.json`), strongerOverrides);
	await s2.start();
	await s2.deliverFollowUps();

	// Cannot chain seq 2 while seq 1 is still admitted.
	assert.throws(() => commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 2,
			predecessor_instance_id: s2Id, predecessor_attempt_id: `${s2Id}.2`,
			predecessor_persona: "stronger",
			successor_instance_id: s3Id, successor_attempt_id: `${s3Id}.3`,
			successor_persona: "top", successor_model: topModel,
			trigger_reason: "Should fail while admitted",
		},
	}), /Cannot chain succession after phase admitted/);

	// s2 fails: holds MUST stay active (both ownership AND checkout observation)!
	await s2.complete({ status: "failure", summary: "Attempt 2 failed", detail: "fail 2" });
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "failed");
	await x.docs.beforeStart();
	assert.notEqual(x.docsOwnership(), "admitted");
	assert.notEqual(x.docsOwnership(), "released");
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: x.f.cwd, sessionDir: x.run.session_dir,
			runId: "unrelated-run", nodeId: "other", instanceId: "other-1", attemptId: "other-1",
			mode: "exclusive", waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);

	// Register close handler for s2's fake tab, then commit seq 2 -> launch s3.
	const seq1 = readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)!;
	if (seq1.tab_id) {
		x.f.onTabClose.set(seq1.tab_id, async () => {
			await s2.shutdown("quit");
			markAgentExited(x.run.session_dir, s2Id);
		});
	}
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 2,
		predecessorInstanceId: s2Id, predecessorAttemptId: `${s2Id}.2`,
		successorInstanceId: s3Id, successorAttemptId: `${s3Id}.3`,
		personaName: "top", cwd: x.f.cwd, targetModel: topModel, prompt: "Bound top prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 2,
			predecessor_instance_id: s2Id, predecessor_attempt_id: `${s2Id}.2`,
			predecessor_persona: "stronger",
			successor_instance_id: s3Id, successor_attempt_id: `${s3Id}.3`,
			successor_persona: "top", successor_model: topModel,
			trigger_reason: "Attempt 2 failed",
		},
	});

	await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 2)?.phase, "launching");

	// Still held before s3 claims.
	await x.docs.beforeStart();
	assert.equal(x.docsOwnership(), "waiting");

	const s3 = workerFromConfig(t, join(x.run.session_dir, `${s3Id}.config.json`), topOverrides);
	await s3.start();
	await s3.deliverFollowUps();
	await s3.complete({ status: "success", summary: "Attempt 3 succeeded", detail: "fixed" });

	const finalStatus = x.f.service.status(x.run.task_id);
	const buildAgents = finalStatus.agents.filter(a => a.node_id === "build");
	assert.equal(buildAgents.length, 1);
	assert.equal(buildAgents[0]!.attempt_id, `${s3Id}.3`);
	assert.equal(buildAgents[0]!.result_status, "success");
	assert.equal(new Set([x.buildEntry.instance_id, s2Id, s3Id]).size, 3);

	// Now docs and unrelated checkout observer can proceed.
	await x.docs.beforeStart();
	await x.docs.complete({ status: "success", summary: "Docs done", detail: "ok" });
	const lease = await acquireCheckoutObservation({
		projectCwd: x.f.cwd, sessionDir: x.run.session_dir,
		runId: "unrelated-run", nodeId: "other", instanceId: "other-1", attemptId: "other-1",
		mode: "exclusive", waitMs: 500,
	});
	lease.release();
});

test("fail closed when previous agent cannot be proven stopped: no second agent starts, needs_attention, write paths and checkout hold stay locked", async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	// Previous agent detached without recording an outcome (cannot prove stopped).
	atomicJson(join(x.run.session_dir, `${x.buildEntry.instance_id}.detached.json`), {
		task_id: x.run.task_id, token: x.run.token, reason: "new", detached_at: new Date().toISOString(), outcome_recorded: false,
	});

	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "Bound stronger prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: x.buildEntry.persona_name,
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Crashed without outcome",
		},
	});

	const baselineConfigs = x.f.configs.length;
	const status = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.equal(status.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
	assert.equal(status.outcome.state, "needs_attention");
	assert.equal(x.f.configs.length, baselineConfigs, "no second agent launched");
	assert.equal(existsSync(join(x.run.session_dir, `${s2Id}.config.json`)), false);
	assert.equal(x.docsOwnership(), "held_uncertain");
	await x.docs.beforeStart();
	assert.equal(x.docs.aborts > 0, true);

	// Checkout hold has writer_may_survive: even a SAME-GROUP successor AND an unrelated writer are blocked!
	const group = successionCooperationGroupForRoot(x.run.task_id, x.buildEntry.instance_id);
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: x.f.cwd, sessionDir: x.run.session_dir,
			runId: x.run.task_id, nodeId: "build", instanceId: s2Id, attemptId: `${s2Id}.2`,
			mode: "exclusive", cooperationGroup: group, waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: x.f.cwd, sessionDir: x.run.session_dir,
			runId: "unrelated-run", nodeId: "other", instanceId: "other-1", attemptId: "other-1",
			mode: "exclusive", waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);
});

test("interruption at each node-failure succession step fails closed without starting a second agent", async t => {
	// 1) Interrupted during fencing_original
	const a = await setupNoReviewerRun(t);
	const aS2 = successorInstanceForAttempt(a.buildEntry.instance_id, 2);
	commitNodeSuccessionWithHold({
		manifest: a.run,
		commit: {
			dir: a.run.session_dir, run_id: a.run.task_id, node_id: "build",
			root_instance_id: a.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: a.buildEntry.instance_id, predecessor_attempt_id: `${a.buildEntry.instance_id}.1`,
			predecessor_persona: a.buildEntry.persona_name,
			successor_instance_id: aS2, successor_attempt_id: `${aS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Failed",
		},
	});
	updateNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1, () => ({ phase: "fencing_original" }));
	const aBase = a.f.configs.length;
	const aStatus = await a.f.service.statusWithCleanup(a.run.task_id);
	assert.equal(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.equal(aStatus.outcome.state, "needs_attention");
	assert.equal(a.docsOwnership(), "held_uncertain");
	assert.equal(a.f.configs.length, aBase);
	assert.equal(lockHeld(join(a.f.service.store.indexRoot, a.run.task_id)), false);

	// 2) Interrupted during launching before ready.json
	const b = await setupNoReviewerRun(t);
	const bS2 = successorInstanceForAttempt(b.buildEntry.instance_id, 2);
	commitNodeSuccessionWithHold({
		manifest: b.run,
		commit: {
			dir: b.run.session_dir, run_id: b.run.task_id, node_id: "build",
			root_instance_id: b.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: b.buildEntry.instance_id, predecessor_attempt_id: `${b.buildEntry.instance_id}.1`,
			predecessor_persona: b.buildEntry.persona_name,
			successor_instance_id: bS2, successor_attempt_id: `${bS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Failed",
		},
	});
	updateNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1, () => ({ phase: "launching" }));
	const bBase = b.f.configs.length;
	const bStatus = await b.f.service.statusWithCleanup(b.run.task_id);
	assert.equal(readNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.equal(bStatus.outcome.state, "needs_attention");
	assert.equal(b.docsOwnership(), "held_uncertain");
	assert.equal(b.f.configs.length, bBase);

	// 3) Interrupted during launching after ready.json written with dead pid before claim
	const c = await setupNoReviewerRun(t);
	const cS2 = successorInstanceForAttempt(c.buildEntry.instance_id, 2);
	commitNodeSuccessionWithHold({
		manifest: c.run,
		commit: {
			dir: c.run.session_dir, run_id: c.run.task_id, node_id: "build",
			root_instance_id: c.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: c.buildEntry.instance_id, predecessor_attempt_id: `${c.buildEntry.instance_id}.1`,
			predecessor_persona: c.buildEntry.persona_name,
			successor_instance_id: cS2, successor_attempt_id: `${cS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Failed",
		},
	});
	updateNodeSuccession(c.run.session_dir, c.run.task_id, c.buildEntry.instance_id, 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(c.run.session_dir, c.run.task_id, c.buildEntry.instance_id, 1, () => ({ phase: "launching" }));
	atomicJson(readyPath(c.run.session_dir, cS2), {
		task_id: c.run.task_id, token: c.run.token, instance_id: cS2, name: cS2,
		pid: DEAD_PID, session_id: `session-${cS2}`, endpoint: "/tmp/fake", model: strongerModel,
	});
	const cStatus = await c.f.service.statusWithCleanup(c.run.task_id);
	assert.equal(readNodeSuccession(c.run.session_dir, c.run.task_id, c.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.equal(cStatus.outcome.state, "needs_attention");
	assert.equal(c.docsOwnership(), "held_uncertain");

	// 4) Contradictory offer evidence at committed step fails closed with no launch
	const d = await setupNoReviewerRun(t);
	const dS2 = successorInstanceForAttempt(d.buildEntry.instance_id, 2);
	commitNodeSuccessionWithHold({
		manifest: d.run,
		commit: {
			dir: d.run.session_dir, run_id: d.run.task_id, node_id: "build",
			root_instance_id: d.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: d.buildEntry.instance_id, predecessor_attempt_id: `${d.buildEntry.instance_id}.1`,
			predecessor_persona: d.buildEntry.persona_name,
			successor_instance_id: dS2, successor_attempt_id: `${dS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Failed",
		},
	});
	const dOfferPath = handoffOfferPath(d.run.session_dir, dS2, d.buildEntry.instance_id);
	atomicJson(dOfferPath, { ...readJson<Record<string, unknown>>(dOfferPath), handoff_id: "forged-handoff-id" });
	const dBase = d.f.configs.length;
	const dStatus = await d.f.service.statusWithCleanup(d.run.task_id);
	assert.equal(readNodeSuccession(d.run.session_dir, d.run.task_id, d.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.match(readNodeSuccession(d.run.session_dir, d.run.task_id, d.buildEntry.instance_id, 1)?.error ?? "", /contradictory/);
	assert.equal(dStatus.outcome.state, "needs_attention");
	assert.equal(d.docsOwnership(), "held_uncertain");
	assert.equal(d.f.configs.length, dBase);

	// 5) Interrupted after admitted (worker vanished without recording an outcome)
	const e = await setupNoReviewerRun(t);
	await e.build.beforeStart();
	await e.build.complete({ status: "failure", summary: "Fail 1", detail: "fail" });
	const eS2 = successorInstanceForAttempt(e.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(e.run.session_dir, makeBoundSpec({
		runId: e.run.task_id, token: e.run.token, nodeId: "build",
		rootInstanceId: e.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: e.buildEntry.instance_id, predecessorAttemptId: `${e.buildEntry.instance_id}.1`,
		successorInstanceId: eS2, successorAttemptId: `${eS2}.2`,
		personaName: "stronger", cwd: e.f.cwd, targetModel: strongerModel, prompt: "Bound stronger prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: e.run,
		commit: {
			dir: e.run.session_dir, run_id: e.run.task_id, node_id: "build",
			root_instance_id: e.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: e.buildEntry.instance_id, predecessor_attempt_id: `${e.buildEntry.instance_id}.1`,
			predecessor_persona: e.buildEntry.persona_name,
			successor_instance_id: eS2, successor_attempt_id: `${eS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Fail 1",
		},
	});
	await e.f.service.statusWithCleanup(e.run.task_id);
	const eWorker = workerFromConfig(t, join(e.run.session_dir, `${eS2}.config.json`), strongerOverrides);
	await eWorker.start();
	await eWorker.deliverFollowUps();
	eWorker.vanish();
	markAgentExited(e.run.session_dir, eS2);
	const eBase = e.f.configs.length;
	const eStatus = await e.f.service.statusWithCleanup(e.run.task_id);
	assert.equal(eStatus.outcome.state, "needs_attention");
	assert.equal(e.docsOwnership(), "held_uncertain");
	assert.equal(e.f.configs.length, eBase, "never launches a replacement after an admitted crash");
});

test("evaluateNodeSuccessionOffer enforces ADR 0003 against forged notifications, tampered offers, and terminal succession records", async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "Fail", detail: "fail" });
	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	const { record, offer } = commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: x.buildEntry.persona_name,
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Fail",
		},
	});
	const cfg: WorkerConfig = {
		...readJson<WorkerConfig>(join(x.run.session_dir, `${x.buildEntry.instance_id}.config.json`)),
		instance_id: s2Id,
		attempt_id: `${s2Id}.2`,
		persona_name: "stronger",
		predecessor: undefined,
		handoff_protocol: 1,
		succession: {
			version: 1,
			kind: "node_failure",
			root_instance_id: x.buildEntry.instance_id,
			sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id,
			predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			handoff_id: record.handoff_id,
			input_digest: record.input_digest,
			record_path: successionRecordPath(x.run.session_dir, x.buildEntry.instance_id, 1),
		},
	};
	const goodContent = `bootstrap-handoff:${cfg.token}:${x.buildEntry.instance_id}\nhandoff-id: ${offer.handoff_id}\ninput-digest: ${offer.input_digest}\n`;
	assert.equal(evaluateNodeSuccessionOffer({ config: cfg, content: goodContent }).outcome, "proceed");

	// Wrong token
	assert.equal(evaluateNodeSuccessionOffer({ config: cfg, content: `bootstrap-handoff:bad-token:${x.buildEntry.instance_id}\n` }).outcome, "reject");
	// Wrong handoff_id in notification
	const wrongHid = evaluateNodeSuccessionOffer({
		config: cfg,
		content: `bootstrap-handoff:${cfg.token}:${x.buildEntry.instance_id}\nhandoff-id: h-wrong\ninput-digest: ${offer.input_digest}\n`,
	});
	assert.equal(wrongHid.outcome, "reject");
	// Wrong digest in notification
	const wrongDigest = evaluateNodeSuccessionOffer({
		config: cfg,
		content: `bootstrap-handoff:${cfg.token}:${x.buildEntry.instance_id}\nhandoff-id: ${offer.handoff_id}\ninput-digest: ${"0".repeat(64)}\n`,
	});
	assert.equal(wrongDigest.outcome, "reject");
	// Terminal succession record cannot be claimed
	updateNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1, () => ({ phase: "uncertain", error: "lost" }));
	const terminal = evaluateNodeSuccessionOffer({ config: cfg, content: goodContent });
	assert.equal(terminal.outcome, "reject");
	assert.equal(terminal.outcome === "reject" ? terminal.rejection.severity : undefined, "integrity");
});

test("node-failure succession fails closed on close error, in-progress trigger, readiness timeout, and cancellation before launch", async t => {
	// 1) host.closeNode throws -> uncertain, needs_attention, no second agent, writer_may_survive hold
	const a = await setupNoReviewerRun(t);
	a.f.onTabClose.set(a.buildEntry.tab_id!, async () => { throw new Error("host unreachable"); });
	const aS2 = successorInstanceForAttempt(a.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(a.run.session_dir, makeBoundSpec({
		runId: a.run.task_id, token: a.run.token, nodeId: "build",
		rootInstanceId: a.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: a.buildEntry.instance_id, predecessorAttemptId: `${a.buildEntry.instance_id}.1`,
		successorInstanceId: aS2, successorAttemptId: `${aS2}.2`,
		personaName: "stronger", cwd: a.f.cwd, targetModel: strongerModel, prompt: "Bound stronger prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: a.run,
		commit: {
			dir: a.run.session_dir, run_id: a.run.task_id, node_id: "build",
			root_instance_id: a.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: a.buildEntry.instance_id, predecessor_attempt_id: `${a.buildEntry.instance_id}.1`,
			predecessor_persona: a.buildEntry.persona_name,
			successor_instance_id: aS2, successor_attempt_id: `${aS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Failed",
		},
	});
	const aBase = a.f.configs.length;
	const aStatus = await a.f.service.statusWithCleanup(a.run.task_id);
	assert.equal(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.equal(aStatus.outcome.state, "needs_attention");
	assert.equal(a.docsOwnership(), "held_uncertain");
	assert.equal(a.f.configs.length, aBase);
	assert.equal(existsSync(join(a.run.session_dir, `${aS2}.config.json`)), false);
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: a.f.cwd, sessionDir: a.run.session_dir,
			runId: "unrelated-run", nodeId: "other", instanceId: "other-1", attemptId: "other-1",
			mode: "exclusive", waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);

	// 2) previous agent progress.json still working on trigger attempt without result/disposition -> uncertain
	const b = await setupNoReviewerRun(t);
	await b.build.beforeStart();
	const bS2 = successorInstanceForAttempt(b.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(b.run.session_dir, makeBoundSpec({
		runId: b.run.task_id, token: b.run.token, nodeId: "build",
		rootInstanceId: b.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: b.buildEntry.instance_id, predecessorAttemptId: `${b.buildEntry.instance_id}.1`,
		successorInstanceId: bS2, successorAttemptId: `${bS2}.2`,
		personaName: "stronger", cwd: b.f.cwd, targetModel: strongerModel, prompt: "Bound stronger prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: b.run,
		commit: {
			dir: b.run.session_dir, run_id: b.run.task_id, node_id: "build",
			root_instance_id: b.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: b.buildEntry.instance_id, predecessor_attempt_id: `${b.buildEntry.instance_id}.1`,
			predecessor_persona: b.buildEntry.persona_name,
			successor_instance_id: bS2, successor_attempt_id: `${bS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Timed out",
		},
	});
	// Write an in-progress marker for the trigger attempt right after closing/exiting.
	atomicJson(join(b.run.session_dir, `${b.buildEntry.instance_id}.progress.json`), {
		token: b.run.token, state: "working", attempt_id: b.buildEntry.instance_id, updated_at: Date.now(),
	});
	const bBase = b.f.configs.length;
	const bStatus = await b.f.service.statusWithCleanup(b.run.task_id);
	assert.equal(readNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.equal(bStatus.outcome.state, "needs_attention");
	assert.equal(b.docsOwnership(), "held_uncertain");
	assert.equal(b.f.configs.length, bBase);

	// 3) Cancelled run while committed -> failed, no second agent launched
	const c = await setupNoReviewerRun(t);
	await c.build.beforeStart();
	await c.build.complete({ status: "failure", summary: "Fail", detail: "fail" });
	const cS2 = successorInstanceForAttempt(c.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(c.run.session_dir, makeBoundSpec({
		runId: c.run.task_id, token: c.run.token, nodeId: "build",
		rootInstanceId: c.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: c.buildEntry.instance_id, predecessorAttemptId: `${c.buildEntry.instance_id}.1`,
		successorInstanceId: cS2, successorAttemptId: `${cS2}.2`,
		personaName: "stronger", cwd: c.f.cwd, targetModel: strongerModel, prompt: "Bound stronger prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: c.run,
		commit: {
			dir: c.run.session_dir, run_id: c.run.task_id, node_id: "build",
			root_instance_id: c.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: c.buildEntry.instance_id, predecessor_attempt_id: `${c.buildEntry.instance_id}.1`,
			predecessor_persona: c.buildEntry.persona_name,
			successor_instance_id: cS2, successor_attempt_id: `${cS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Fail",
		},
	});
	await c.f.service.cancel(c.run.task_id, { reason: "Operator stop before successor launch" });
	const cBase = c.f.configs.length;
	await c.f.service.statusWithCleanup(c.run.task_id);
	assert.equal(readNodeSuccession(c.run.session_dir, c.run.task_id, c.buildEntry.instance_id, 1)?.phase, "failed");
	assert.match(readNodeSuccession(c.run.session_dir, c.run.task_id, c.buildEntry.instance_id, 1)?.error ?? "", /Cancelled before successor launch/);
	assert.equal(c.f.configs.length, cBase);
	assert.equal(existsSync(join(c.run.session_dir, `${cS2}.config.json`)), false);
});

test("node-failure succession keeps checkout hold and reports needs_attention on readiness timeout", async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "Fail", detail: "fail" });
	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "Bound stronger prompt.",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: x.buildEntry.persona_name,
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel,
			trigger_reason: "Fail",
		},
	});
	// Drop readiness timeout to 100ms, mark previous agent exited, and make host never write ready.json for s2.
	const targetConfigPath = join(x.run.session_dir, `${x.buildEntry.instance_id}.config.json`);
	atomicJson(targetConfigPath, { ...readJson<WorkerConfig>(targetConfigPath), ready_timeout_ms: 100 });
	markAgentExited(x.run.session_dir, x.buildEntry.instance_id);
	const rdyPath = readyPath(x.run.session_dir, s2Id);
	const origStatus = x.f.service.statusWithCleanup.bind(x.f.service);
	// Simulate the launcher writing an error-free launching state with no ready file; test timeout via direct advanceSuccession.
	const { advanceSuccession, createNodeFailureAdapter } = await import("./succession.ts");
	const { hostBackendOf } = await import("./host.ts");
	const silentHost = {
		backend: "herdr" as const,
		preflight: async () => ({ backend: "herdr" as const, workspace_id: "origin-workspace" }),
		launchNode: async (params: { onUpdate?: (p: any) => void }) => {
			params.onUpdate?.({ tab_id: "t-silent", pane_id: "p-silent", terminal_id: "term-silent" });
			return { host_ref: { backend: "herdr" as const, tab_id: "t-silent", pane_id: "p-silent", terminal_id: "term-silent" }, tab_id: "t-silent", pane_id: "p-silent", terminal_id: "term-silent" };
		},
		closeNode: async () => ({ outcome: "closed" as const }),
		sendWakeUp: async () => ({ outcome: "skipped" as const, reason: "test" }),
		inspectSession: async () => ({ exists: false }),
	};
	const manifest = x.f.service.store.load(x.run.task_id, x.f.cwd);
	await advanceSuccession({
		store: x.f.service.store,
		hostForManifest: () => silentHost as any,
		dispatcher: () => undefined,
		hostBackendOf,
		now: () => Date.now(),
		pollMs: 10,
		extensionDir: join(import.meta.dirname, ".."),
		env: { PATH: join(x.f.root, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		home: x.f.home,
	}, manifest, createNodeFailureAdapter(x.buildEntry.instance_id, 1), AbortSignal.timeout(1_000));
	assert.equal(existsSync(rdyPath), false);
	const rec = readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1);
	assert.equal(rec?.phase, "uncertain");
	assert.match(rec?.error ?? "", /Successor readiness timeout/);
	const status = await origStatus(x.run.task_id);
	assert.equal(status.outcome.state, "needs_attention");
	assert.equal(x.docsOwnership(), "held_uncertain");
	assert.equal(lockHeld(join(x.f.service.store.indexRoot, x.run.task_id)), false);
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: x.f.cwd, sessionDir: x.run.session_dir,
			runId: "unrelated-run", nodeId: "other", instanceId: "other-1", attemptId: "other-1",
			mode: "exclusive", waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);
});

const blocker = (summary: string) => ({
	severity: "blocker" as const,
	summary,
	requirement: "Must satisfy spec requirement",
	evidence: "Observed failing verification",
	resolution: "Inspect checkout and fix blocker",
});

async function setupFallbackRun(t: test.TestContext, options: { lanes?: boolean } = {}) {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "docwriter"]);
	writePersona(f.cwd, "stronger", strongerModel, "Strong fallback prompt.");
	if (options.lanes) {
		mkdirSync(join(f.cwd, ".pi"), { recursive: true });
		writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({
			lanes: { contained: ["src/**"], closed: ["auth/**"] },
		}));
	}
	const run = await f.service.generate({
		topology: "graph",
		task: "Fallback regression check",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "Build" },
			{
				node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true, fallback: { persona: "stronger" } },
			},
			...(options.lanes ? [] : [{ node_id: "docs", persona: "docwriter", write_paths: ["src/**"], sub_task: "Docs" }]),
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const build = workerFromConfig(t, join(run.session_dir, `${by.get("build")!.instance_id}.config.json`));
	const review = workerFromConfig(t, join(run.session_dir, `${by.get("review")!.instance_id}.config.json`));
	f.onTabClose.set(by.get("build")!.tab_id!, async () => {
		await build.shutdown("quit");
		markAgentExited(run.session_dir, by.get("build")!.instance_id);
	});
	await build.start();
	await review.start();
	const send = (a: typeof build, b: typeof build) => b.beforeStart(notification(a, b));
	await build.beforeStart();
	await build.complete({ status: "success", summary: "b1", detail: "b1" });
	await send(build, review);
	await review.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [blocker("Fix 1")] } });
	await send(review, build);
	await build.complete({ status: "success", summary: "b2", detail: "b2" });
	await send(build, review);
	await review.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [blocker("Fix 2")] } });
	return { f, run, loop: run.review_plan!.loops[0]!, by, build, review };
}

test("Finding 1: decision.fallback fails closed when the review pairing is unreadable", async t => {
	const x = await setupFallbackRun(t);
	const reviewId = x.by.get("review")!.instance_id;
	writeFileSync(join(x.run.session_dir, `${reviewId}.2.review-pairing.json`), "{ torn");
	const before = x.f.configs.length;
	await assert.rejects(() => x.f.service.statusWithCleanup(x.run.task_id), /SyntaxError|Expected property name|Invalid review pairing/);
	assert.equal(x.f.configs.length, before, "must not launch a fallback agent");
	assert.equal(readEscalation(x.run.session_dir, x.run.task_id, x.loop)?.phase, "fencing_original");
	const next = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(readEscalation(x.run.session_dir, x.run.task_id, x.loop)?.phase, "uncertain");
	assert.equal(next.outcome.state, "needs_attention");
	assert.equal(x.f.configs.length, before);
});

test("Finding 2: uncertain fallback with lanes and uncertain node_failure both release the checkout after verified full cleanup", async t => {
	// (a) review_fallback with Risk lanes
	const fb = await setupFallbackRun(t, { lanes: true });
	updateEscalation(fb.run.session_dir, fb.run.task_id, fb.loop, () => ({ phase: "launching" }));
	await fb.f.service.statusWithCleanup(fb.run.task_id);
	assert.equal(readEscalation(fb.run.session_dir, fb.run.task_id, fb.loop)?.phase, "uncertain");
	await fb.review.shutdown("quit");
	markAgentExited(fb.run.session_dir, fb.by.get("build")!.instance_id);
	markAgentExited(fb.run.session_dir, fb.by.get("review")!.instance_id);
	await fb.f.service.cleanup(fb.run.task_id);
	const fbManifest = fb.f.service.store.load(fb.run.task_id, fb.f.cwd, true);
	assert.equal(fbManifest.status, "cleaned");
	assert.deepEqual(fbManifest.cleanup_errors ?? [], []);
	const fbLease = await acquireCheckoutObservation({
		projectCwd: fb.f.cwd, sessionDir: fb.run.session_dir,
		runId: "unrelated-after-fb", nodeId: "o", instanceId: "o", attemptId: "o",
		mode: "exclusive", waitMs: 300,
	});
	fbLease.release();

	// (b) node_failure uncertain then verified full cleanup
	const nf = await setupNoReviewerRun(t);
	await nf.build.beforeStart();
	await nf.build.complete({ status: "failure", summary: "fail", detail: "fail" });
	const s2Id = successorInstanceForAttempt(nf.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(nf.run.session_dir, makeBoundSpec({
		runId: nf.run.task_id, token: nf.run.token, nodeId: "build",
		rootInstanceId: nf.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: nf.buildEntry.instance_id, predecessorAttemptId: `${nf.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: nf.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: nf.run,
		commit: {
			dir: nf.run.session_dir, run_id: nf.run.task_id, node_id: "build",
			root_instance_id: nf.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: nf.buildEntry.instance_id, predecessor_attempt_id: `${nf.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "fail",
		},
	});
	updateNodeSuccession(nf.run.session_dir, nf.run.task_id, nf.buildEntry.instance_id, 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(nf.run.session_dir, nf.run.task_id, nf.buildEntry.instance_id, 1, () => ({ phase: "launching" }));
	await nf.build.shutdown("quit");
	await nf.docs.shutdown("quit");
	markAgentExited(nf.run.session_dir, nf.buildEntry.instance_id);
	markAgentExited(nf.run.session_dir, nf.docsEntry.instance_id);
	await nf.f.service.statusWithCleanup(nf.run.task_id);
	assert.equal(readNodeSuccession(nf.run.session_dir, nf.run.task_id, nf.buildEntry.instance_id, 1)?.phase, "uncertain");
	await nf.f.service.cleanup(nf.run.task_id);
	const nfManifest = nf.f.service.store.load(nf.run.task_id, nf.f.cwd, true);
	assert.equal(nfManifest.status, "cleaned");
	assert.deepEqual(nfManifest.cleanup_errors ?? [], []);
	const nfLease = await acquireCheckoutObservation({
		projectCwd: nf.f.cwd, sessionDir: nf.run.session_dir,
		runId: "unrelated-after-nf", nodeId: "o", instanceId: "o", attemptId: "o",
		mode: "exclusive", waitMs: 300,
	});
	nfLease.release();
});

test("Finding 3: crash between saving result and updating phase reconciles from the durable result", async t => {
	// (a) success result
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "f", detail: "f" });
	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	await x.f.service.statusWithCleanup(x.run.task_id);
	const s2 = workerFromConfig(t, join(x.run.session_dir, `${s2Id}.config.json`), strongerOverrides);
	await s2.start();
	await s2.deliverFollowUps();
	await s2.complete({ status: "success", summary: "ok", detail: "ok" });
	// Simulate crash between saving result.json and updating phase from admitted -> completed.
	const succFile = successionRecordPath(x.run.session_dir, x.buildEntry.instance_id, 1);
	atomicJson(succFile, { ...readJson<Record<string, unknown>>(succFile), phase: "admitted" });
	const { holdCheckoutObservationForSuccession } = await import("./checkout-observation.ts");
	holdCheckoutObservationForSuccession({
		projectCwd: x.f.cwd, sessionDir: x.run.session_dir, runId: x.run.task_id,
		nodeId: "build", instanceId: s2Id, attemptId: `${s2Id}.2`,
		cooperationGroup: successionCooperationGroupForRoot(x.run.task_id, x.buildEntry.instance_id),
	});
	markAgentExited(x.run.session_dir, s2Id);

	const reconciled = await x.f.service.statusWithCleanup(x.run.task_id);
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "completed");
	assert.equal(reconciled.agents.find(a => a.node_id === "build")?.execution, "succeeded");
	const lease = await acquireCheckoutObservation({
		projectCwd: x.f.cwd, sessionDir: x.run.session_dir,
		runId: "unrelated-reconciled", nodeId: "o", instanceId: "o", attemptId: "o",
		mode: "exclusive", waitMs: 300,
	});
	lease.release();
	await x.docs.beforeStart();
	assert.notEqual(x.docsOwnership(), "waiting");

	// (b) failure result reconciles to failed and permits chaining sequence 2
	const y = await setupNoReviewerRun(t);
	await y.build.beforeStart();
	await y.build.complete({ status: "failure", summary: "f1", detail: "f1" });
	const yS2 = successorInstanceForAttempt(y.buildEntry.instance_id, 2);
	const yS3 = successorInstanceForAttempt(y.buildEntry.instance_id, 3);
	writeBoundSuccessionSpec(y.run.session_dir, makeBoundSpec({
		runId: y.run.task_id, token: y.run.token, nodeId: "build",
		rootInstanceId: y.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: y.buildEntry.instance_id, predecessorAttemptId: `${y.buildEntry.instance_id}.1`,
		successorInstanceId: yS2, successorAttemptId: `${yS2}.2`,
		personaName: "stronger", cwd: y.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: y.run,
		commit: {
			dir: y.run.session_dir, run_id: y.run.task_id, node_id: "build",
			root_instance_id: y.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: y.buildEntry.instance_id, predecessor_attempt_id: `${y.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: yS2, successor_attempt_id: `${yS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f1",
		},
	});
	await y.f.service.statusWithCleanup(y.run.task_id);
	const yWorker = workerFromConfig(t, join(y.run.session_dir, `${yS2}.config.json`), strongerOverrides);
	await yWorker.start();
	await yWorker.deliverFollowUps();
	await yWorker.complete({ status: "failure", summary: "f2", detail: "f2" });
	const ySuccFile = successionRecordPath(y.run.session_dir, y.buildEntry.instance_id, 1);
	atomicJson(ySuccFile, { ...readJson<Record<string, unknown>>(ySuccFile), phase: "admitted" });
	markAgentExited(y.run.session_dir, yS2);
	await y.f.service.statusWithCleanup(y.run.task_id);
	assert.equal(readNodeSuccession(y.run.session_dir, y.run.task_id, y.buildEntry.instance_id, 1)?.phase, "failed");
	commitNodeSuccession({
		dir: y.run.session_dir, run_id: y.run.task_id, node_id: "build",
		root_instance_id: y.buildEntry.instance_id, sequence: 2,
		predecessor_instance_id: yS2, predecessor_attempt_id: `${yS2}.2`,
		predecessor_persona: "stronger",
		successor_instance_id: yS3, successor_attempt_id: `${yS3}.3`,
		successor_persona: "top", successor_model: topModel, trigger_reason: "f2",
	});
});

test("Finding 4: refuses commit if conflicting writer admitted, re-asserts hold after crash, and retains hold on failure when opted in", { timeout: 10_000 }, async t => {
	// (a) Conflicting writer admitted after predecessor failed -> commit refused
	const a = await setupNoReviewerRun(t, { retainHold: false });
	await a.build.beforeStart();
	await a.build.complete({ status: "failure", summary: "f", detail: "f" });
	await a.docs.beforeStart();
	assert.equal(a.docsOwnership(), "admitted");
	const aS2 = successorInstanceForAttempt(a.buildEntry.instance_id, 2);
	assert.throws(() => commitNodeSuccessionWithHold({
		manifest: a.run,
		commit: {
			dir: a.run.session_dir, run_id: a.run.task_id, node_id: "build",
			root_instance_id: a.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: a.buildEntry.instance_id, predecessor_attempt_id: `${a.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: aS2, successor_attempt_id: `${aS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	}), /already admitted on overlapping write paths/);
	assert.equal(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1), undefined);

	// (b) Crash between commitNodeSuccession and hold -> advance re-asserts hold idempotently
	const b = await setupNoReviewerRun(t);
	await b.build.beforeStart();
	await b.build.complete({ status: "failure", summary: "f", detail: "f" });
	const bS2 = successorInstanceForAttempt(b.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(b.run.session_dir, makeBoundSpec({
		runId: b.run.task_id, token: b.run.token, nodeId: "build",
		rootInstanceId: b.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: b.buildEntry.instance_id, predecessorAttemptId: `${b.buildEntry.instance_id}.1`,
		successorInstanceId: bS2, successorAttemptId: `${bS2}.2`,
		personaName: "stronger", cwd: b.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccession({
		dir: b.run.session_dir, run_id: b.run.task_id, node_id: "build",
		root_instance_id: b.buildEntry.instance_id, sequence: 1,
		predecessor_instance_id: b.buildEntry.instance_id, predecessor_attempt_id: `${b.buildEntry.instance_id}.1`,
		predecessor_persona: "implementer",
		successor_instance_id: bS2, successor_attempt_id: `${bS2}.2`,
		successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
	});
	await b.f.service.statusWithCleanup(b.run.task_id);
	assert.equal(readNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1)?.phase, "launching");
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: b.f.cwd, sessionDir: b.run.session_dir,
			runId: "unrelated-b", nodeId: "o", instanceId: "o", attemptId: "o",
			mode: "exclusive", waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);

	// (c) Opt-in retain_hold_on_failure keeps ownership and checkout held even BEFORE succession is committed
	const c = serviceFixture(t, ["implementer", "stronger", "docwriter"]);
	writePersona(c.cwd, "stronger", strongerModel, "p");
	const cRun = await c.service.generate({
		topology: "graph",
		task: "Retain hold before commit",
		project_cwd: c.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "b" },
			{ node_id: "docs", persona: "docwriter", write_paths: ["src/**"], sub_task: "d" },
		],
	}, model);
	const cBy = new Map(cRun.pane_manifest.map(e => [e.node_id, e]));
	const cBuildCfgPath = join(cRun.session_dir, `${cBy.get("build")!.instance_id}.config.json`);
	atomicJson(cBuildCfgPath, { ...readJson<WorkerConfig>(cBuildCfgPath), retain_hold_on_failure: true });
	const cBuild = workerFromConfig(t, cBuildCfgPath);
	const cDocs = workerFromConfig(t, join(cRun.session_dir, `${cBy.get("docs")!.instance_id}.config.json`));
	await cBuild.start();
	await cDocs.start();
	await cBuild.beforeStart();
	await cBuild.complete({ status: "failure", summary: "failed with retained hold", detail: "fail" });
	assert.equal(c.service.status(cRun.task_id).agents.find(a => a.node_id === "docs")?.ownership_status, "waiting");
	await cDocs.beforeStart();
	assert.equal(c.service.status(cRun.task_id).agents.find(a => a.node_id === "docs")?.ownership_status, "waiting");
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: c.cwd, sessionDir: cRun.session_dir,
			runId: "unrelated-c", nodeId: "o", instanceId: "o", attemptId: "o",
			mode: "exclusive", waitMs: 80,
		}),
		/Timed out waiting for checkout observation window/,
	);
});

test("Finding 5: node-failure succession does not deadlock against its own hold when Risk lanes are configured", async t => {
	const f = serviceFixture(t, ["implementer", "stronger", "reviewer", "docwriter"]);
	writePersona(f.cwd, "stronger", strongerModel, "p");
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({ lanes: { contained: ["src/**"], closed: ["auth/**"] } }));
	const run = await f.service.generate({
		topology: "graph",
		task: "Node succession with Risk lanes",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "implementer", write_paths: ["src/**"], sub_task: "b" },
			{ node_id: "docs", persona: "docwriter", sub_task: "d" },
			{ node_id: "review", persona: "reviewer", depends_on: ["docs"], sub_task: "r", decision: { on_reject: "docs", max_revisions: 1 } },
		],
	}, model);
	const buildEntry = run.pane_manifest.find(e => e.node_id === "build")!;
	const buildCfgPath = join(run.session_dir, `${buildEntry.instance_id}.config.json`);
	atomicJson(buildCfgPath, { ...readJson<WorkerConfig>(buildCfgPath), retain_hold_on_failure: true });
	const build = workerFromConfig(t, buildCfgPath);
	f.onTabClose.set(buildEntry.tab_id!, async () => {
		await build.shutdown("quit");
		markAgentExited(run.session_dir, buildEntry.instance_id);
	});
	await build.start();
	await build.beforeStart();
	await build.complete({ status: "failure", summary: "f", detail: "f" });
	const s2Id = successorInstanceForAttempt(buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(run.session_dir, makeBoundSpec({
		runId: run.task_id, token: run.token, nodeId: "build",
		rootInstanceId: buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: buildEntry.instance_id, predecessorAttemptId: `${buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.1`,
		personaName: "stronger", cwd: f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: run,
		commit: {
			dir: run.session_dir, run_id: run.task_id, node_id: "build",
			root_instance_id: buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: buildEntry.instance_id, predecessor_attempt_id: `${buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.1`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	await f.service.statusWithCleanup(run.task_id);
	const s2 = workerFromConfig(t, join(run.session_dir, `${s2Id}.config.json`), strongerOverrides);
	await s2.start();
	await Promise.race([
		s2.deliverFollowUps(),
		new Promise((_, reject) => setTimeout(() => reject(new Error("successor deadlocked against its own hold")), 2_000)),
	]);
	assert.equal(readNodeSuccession(run.session_dir, run.task_id, buildEntry.instance_id, 1)?.phase, "admitted");
	await s2.complete({ status: "success", summary: "done with lanes", detail: "ok" });
	assert.equal(readNodeSuccession(run.session_dir, run.task_id, buildEntry.instance_id, 1)?.phase, "completed");
});

test("Findings 6, 7, 8: uncertain is sticky, corrupt chain does not block others, and digest covers persona/model", async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "f", detail: "f" });
	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	const s3Id = successorInstanceForAttempt(x.buildEntry.instance_id, 3);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	const commit1 = {
		dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
		root_instance_id: x.buildEntry.instance_id, sequence: 1,
		predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
		predecessor_persona: "implementer",
		successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
		successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
	};
	commitNodeSuccessionWithHold({ manifest: x.run, commit: commit1 });

	// Finding 8: committing same sequence with different model or persona throws Conflicting succession record
	assert.throws(() => commitNodeSuccession({ ...commit1, successor_model: topModel }), /Conflicting succession record/);
	assert.throws(() => commitNodeSuccession({ ...commit1, successor_persona: "top" }), /Conflicting succession record/);

	// Finding 7: corrupt earlier root does not hide committed succession on another root
	assert.equal(needsAnySuccessionAdvance(x.run), true);
	writeFileSync(join(x.run.session_dir, "a0-x.1.succession.json"), "{");
	assert.equal(needsAnySuccessionAdvance(x.run), true);

	// Finding 6: uncertain is sticky against late successor failure and updateNodeSuccession
	await x.f.service.statusWithCleanup(x.run.task_id);
	updateNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1, () => ({ phase: "uncertain", error: "Successor readiness timeout" }));
	assert.throws(() => updateNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1, () => ({ phase: "failed" })), /Cannot transition/);
	assert.throws(() => updateNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1, () => ({ phase: "admitted" })), /Cannot transition/);
	const s2 = workerFromConfig(t, join(x.run.session_dir, `${s2Id}.config.json`), strongerOverrides);
	await s2.start();
	await s2.deliverFollowUps();
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.throws(() => commitNodeSuccession({
		dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
		root_instance_id: x.buildEntry.instance_id, sequence: 2,
		predecessor_instance_id: s2Id, predecessor_attempt_id: `${s2Id}.2`,
		predecessor_persona: "stronger",
		successor_instance_id: s3Id, successor_attempt_id: `${s3Id}.3`,
		successor_persona: "top", successor_model: topModel, trigger_reason: "f",
	}), /Cannot chain succession after phase uncertain/);
});

test("Finding 9: kills mutations for live previous pid, readiness model mismatch, and closing successor terminal on cleanup", async t => {
	// (a) Live previous PID with NO detached.json and NO progress.json must fail closed
	const a = await setupNoReviewerRun(t);
	a.f.onTabClose.set(a.buildEntry.tab_id!, async () => { /* intentionally leave process alive after host close */ });
	const aS2 = successorInstanceForAttempt(a.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(a.run.session_dir, makeBoundSpec({
		runId: a.run.task_id, token: a.run.token, nodeId: "build",
		rootInstanceId: a.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: a.buildEntry.instance_id, predecessorAttemptId: `${a.buildEntry.instance_id}.1`,
		successorInstanceId: aS2, successorAttemptId: `${aS2}.2`,
		personaName: "stronger", cwd: a.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: a.run,
		commit: {
			dir: a.run.session_dir, run_id: a.run.task_id, node_id: "build",
			root_instance_id: a.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: a.buildEntry.instance_id, predecessor_attempt_id: `${a.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: aS2, successor_attempt_id: `${aS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	const aBase = a.f.configs.length;
	const aStatus = await a.f.service.statusWithCleanup(a.run.task_id);
	assert.equal(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.match(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1)?.error ?? "", /still alive after close/);
	assert.equal(aStatus.outcome.state, "needs_attention");
	assert.equal(a.f.configs.length, aBase);

	// (b) Readiness model mismatch fails closed without substitution
	const b = await setupNoReviewerRun(t);
	await b.build.beforeStart();
	await b.build.complete({ status: "failure", summary: "f", detail: "f" });
	const bS2 = successorInstanceForAttempt(b.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(b.run.session_dir, makeBoundSpec({
		runId: b.run.task_id, token: b.run.token, nodeId: "build",
		rootInstanceId: b.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: b.buildEntry.instance_id, predecessorAttemptId: `${b.buildEntry.instance_id}.1`,
		successorInstanceId: bS2, successorAttemptId: `${bS2}.2`,
		personaName: "stronger", cwd: b.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: b.run,
		commit: {
			dir: b.run.session_dir, run_id: b.run.task_id, node_id: "build",
			root_instance_id: b.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: b.buildEntry.instance_id, predecessor_attempt_id: `${b.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: bS2, successor_attempt_id: `${bS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	markAgentExited(b.run.session_dir, b.buildEntry.instance_id);
	const { advanceSuccession, createNodeFailureAdapter } = await import("./succession.ts");
	const { hostBackendOf } = await import("./host.ts");
	const mismatchHost = {
		backend: "herdr" as const,
		preflight: async () => ({ backend: "herdr" as const, workspace_id: "origin-workspace" }),
		launchNode: async (params: { onUpdate?: (p: any) => void }) => {
			params.onUpdate?.({ tab_id: "t-mm", pane_id: "p-mm", terminal_id: "term-mm" });
			atomicJson(readyPath(b.run.session_dir, bS2), {
				task_id: b.run.task_id, token: b.run.token, instance_id: bS2, name: bS2,
				pid: process.pid, session_id: `session-${bS2}`, endpoint: "/tmp/fake", model: "other/wrong-model",
			});
			return { host_ref: { backend: "herdr" as const, tab_id: "t-mm", pane_id: "p-mm", terminal_id: "term-mm" }, tab_id: "t-mm", pane_id: "p-mm", terminal_id: "term-mm" };
		},
		closeNode: async (target: { instance_id: string }) => {
			if (target.instance_id === bS2) markAgentExited(b.run.session_dir, bS2);
			return { outcome: "closed" as const };
		},
		sendWakeUp: async () => ({ outcome: "skipped" as const, reason: "test" }),
		inspectSession: async () => ({ exists: false }),
	};
	const bManifest = b.f.service.store.load(b.run.task_id, b.f.cwd);
	await advanceSuccession({
		store: b.f.service.store,
		hostForManifest: () => mismatchHost as any,
		dispatcher: () => undefined,
		hostBackendOf,
		now: () => Date.now(),
		pollMs: 10,
		extensionDir: join(import.meta.dirname, ".."),
		env: { PATH: join(b.f.root, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		home: b.f.home,
	}, bManifest, createNodeFailureAdapter(b.buildEntry.instance_id, 1), AbortSignal.timeout(1_000));
	const bRec = readNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1);
	assert.equal(bRec?.phase, "failed");
	assert.match(bRec?.error ?? "", /model mismatch/i);
	assert.equal(existsSync(handoffClaimPath(b.run.session_dir, bS2, b.buildEntry.instance_id)), false);

	// (c) Full cleanup closes the successor's terminal
	const c = await setupNoReviewerRun(t);
	await c.build.beforeStart();
	await c.build.complete({ status: "failure", summary: "f", detail: "f" });
	const cS2 = successorInstanceForAttempt(c.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(c.run.session_dir, makeBoundSpec({
		runId: c.run.task_id, token: c.run.token, nodeId: "build",
		rootInstanceId: c.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: c.buildEntry.instance_id, predecessorAttemptId: `${c.buildEntry.instance_id}.1`,
		successorInstanceId: cS2, successorAttemptId: `${cS2}.2`,
		personaName: "stronger", cwd: c.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: c.run,
		commit: {
			dir: c.run.session_dir, run_id: c.run.task_id, node_id: "build",
			root_instance_id: c.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: c.buildEntry.instance_id, predecessor_attempt_id: `${c.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: cS2, successor_attempt_id: `${cS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	await c.f.service.statusWithCleanup(c.run.task_id);
	const cRec = readNodeSuccession(c.run.session_dir, c.run.task_id, c.buildEntry.instance_id, 1)!;
	assert.ok(cRec.tab_id);
	let closedSuccessor = false;
	c.f.onTabClose.set(cRec.tab_id!, async () => { closedSuccessor = true; });
	await c.f.service.cleanup(c.run.task_id);
	assert.equal(closedSuccessor, true, "cleanup must close the successor's terminal");
});

test("Round 2 Finding 1: cleanup keeps hold while recorded writer is alive and records surviving successor pid", { timeout: 10_000 }, async t => {
	// (a) Real surviving child process survives host close -> uncertain -> cleanup MUST keep checkout blocked while alive,
	// and release it once the real process actually exits and cleanup runs again.
	const { spawn } = await import("node:child_process");
	const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
	await new Promise<void>((resolve, reject) => {
		sleeper.once("spawn", () => resolve());
		sleeper.once("error", reject);
	});
	t.after(() => { try { sleeper.kill("SIGKILL"); } catch { /* already exited */ } });
	const a = await setupNoReviewerRun(t);
	await a.build.beforeStart();
	await a.build.complete({ status: "failure", summary: "f", detail: "f" });
	const aRdyPath = readyPath(a.run.session_dir, a.buildEntry.instance_id);
	const { start_time: _oldStart, ...aRdyBase } = readJson<Record<string, unknown>>(aRdyPath);
	atomicJson(aRdyPath, { ...aRdyBase, pid: sleeper.pid });
	a.f.onTabClose.set(a.buildEntry.tab_id!, async () => { /* host closes terminal; sleeper process survives */ });
	const aS2 = successorInstanceForAttempt(a.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(a.run.session_dir, makeBoundSpec({
		runId: a.run.task_id, token: a.run.token, nodeId: "build",
		rootInstanceId: a.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: a.buildEntry.instance_id, predecessorAttemptId: `${a.buildEntry.instance_id}.1`,
		successorInstanceId: aS2, successorAttemptId: `${aS2}.2`,
		personaName: "stronger", cwd: a.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: a.run,
		commit: {
			dir: a.run.session_dir, run_id: a.run.task_id, node_id: "build",
			root_instance_id: a.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: a.buildEntry.instance_id, predecessor_attempt_id: `${a.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: aS2, successor_attempt_id: `${aS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	await a.f.service.statusWithCleanup(a.run.task_id);
	assert.equal(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1)?.phase, "uncertain");
	await a.docs.shutdown("quit");
	markAgentExited(a.run.session_dir, a.docsEntry.instance_id);
	const firstClean = await a.f.service.cleanup(a.run.task_id);
	assert.ok(
		(firstClean.cleanup_notes ?? []).some(note => note.includes(String(sleeper.pid)) && /cleanup again/i.test(note)),
		`expected kept-hold cleanup note naming pid ${sleeper.pid}, got ${JSON.stringify(firstClean.cleanup_notes)}`,
	);
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: a.f.cwd, sessionDir: a.run.session_dir,
			runId: "unrelated-live-pid", nodeId: "o", instanceId: "o", attemptId: "o",
			mode: "exclusive", waitMs: 120,
		}),
		/Timed out waiting for checkout observation window/,
	);
	// Once the real surviving process actually exits, cleanup releases the hold and clears the kept-hold note.
	const exited = new Promise<void>(resolve => sleeper.once("exit", () => resolve()));
	sleeper.kill("SIGKILL");
	await exited;
	const secondClean = await a.f.service.cleanup(a.run.task_id);
	assert.equal((secondClean.cleanup_notes ?? []).some(note => note.includes(String(sleeper.pid))), false);
	const released = await acquireCheckoutObservation({
		projectCwd: a.f.cwd, sessionDir: a.run.session_dir,
		runId: "unrelated-after-exit", nodeId: "o", instanceId: "o", attemptId: "o",
		mode: "exclusive", waitMs: 300,
	});
	released.release();

	// (c) Same live-process scenario when the first cleanup passes delete_session_files: true.
	const sleeperDel = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
	await new Promise<void>((resolve, reject) => {
		sleeperDel.once("spawn", () => resolve());
		sleeperDel.once("error", reject);
	});
	t.after(() => { try { sleeperDel.kill("SIGKILL"); } catch { /* already exited */ } });
	const c = await setupNoReviewerRun(t);
	await c.build.beforeStart();
	await c.build.complete({ status: "failure", summary: "f", detail: "f" });
	const cRdyPath = readyPath(c.run.session_dir, c.buildEntry.instance_id);
	const { start_time: _oldDelStart, ...cRdyBase } = readJson<Record<string, unknown>>(cRdyPath);
	atomicJson(cRdyPath, { ...cRdyBase, pid: sleeperDel.pid });
	c.f.onTabClose.set(c.buildEntry.tab_id!, async () => { /* host closes terminal; sleeperDel survives */ });
	const cS2 = successorInstanceForAttempt(c.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(c.run.session_dir, makeBoundSpec({
		runId: c.run.task_id, token: c.run.token, nodeId: "build",
		rootInstanceId: c.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: c.buildEntry.instance_id, predecessorAttemptId: `${c.buildEntry.instance_id}.1`,
		successorInstanceId: cS2, successorAttemptId: `${cS2}.2`,
		personaName: "stronger", cwd: c.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: c.run,
		commit: {
			dir: c.run.session_dir, run_id: c.run.task_id, node_id: "build",
			root_instance_id: c.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: c.buildEntry.instance_id, predecessor_attempt_id: `${c.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: cS2, successor_attempt_id: `${cS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	await c.f.service.statusWithCleanup(c.run.task_id);
	await c.docs.shutdown("quit");
	markAgentExited(c.run.session_dir, c.docsEntry.instance_id);
	const delClean1 = await c.f.service.cleanup(c.run.task_id, undefined, true);
	assert.equal(delClean1.session_dir_removed, true);
	assert.ok(
		(delClean1.cleanup_notes ?? []).some(note => note.includes(String(sleeperDel.pid)) && /cleanup again/i.test(note)),
		`expected kept-hold cleanup note naming pid ${sleeperDel.pid}, got ${JSON.stringify(delClean1.cleanup_notes)}`,
	);
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: c.f.cwd, sessionDir: c.run.session_dir,
			runId: "unrelated-del-live", nodeId: "o", instanceId: "o", attemptId: "o",
			mode: "exclusive", waitMs: 120,
		}),
		/Timed out waiting for checkout observation window/,
	);
	const delExited = new Promise<void>(resolve => sleeperDel.once("exit", () => resolve()));
	sleeperDel.kill("SIGKILL");
	await delExited;
	const delClean2 = await c.f.service.cleanup(c.run.task_id);
	assert.equal((delClean2.cleanup_notes ?? []).some(note => note.includes(String(sleeperDel.pid))), false);
	const delReleased = await acquireCheckoutObservation({
		projectCwd: c.f.cwd, sessionDir: c.run.session_dir,
		runId: "unrelated-del-after-exit", nodeId: "o", instanceId: "o", attemptId: "o",
		mode: "exclusive", waitMs: 300,
	});
	delReleased.release();

	// (b) Fresh launch with dead predecessor and surviving wrong-model successor whose close throws -> records LIVE successor pid.
	const b = await setupNoReviewerRun(t);
	await b.build.beforeStart();
	await b.build.complete({ status: "failure", summary: "f", detail: "f" });
	const bS2 = successorInstanceForAttempt(b.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(b.run.session_dir, makeBoundSpec({
		runId: b.run.task_id, token: b.run.token, nodeId: "build",
		rootInstanceId: b.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: b.buildEntry.instance_id, predecessorAttemptId: `${b.buildEntry.instance_id}.1`,
		successorInstanceId: bS2, successorAttemptId: `${bS2}.2`,
		personaName: "stronger", cwd: b.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: b.run,
		commit: {
			dir: b.run.session_dir, run_id: b.run.task_id, node_id: "build",
			root_instance_id: b.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: b.buildEntry.instance_id, predecessor_attempt_id: `${b.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: bS2, successor_attempt_id: `${bS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	markAgentExited(b.run.session_dir, b.buildEntry.instance_id);
	const { advanceSuccession, createNodeFailureAdapter } = await import("./succession.ts");
	const { hostBackendOf } = await import("./host.ts");
	const survivingHost = {
		backend: "herdr" as const,
		preflight: async () => ({ backend: "herdr" as const, workspace_id: "w" }),
		launchNode: async (params: { onUpdate?: (p: any) => void }) => {
			params.onUpdate?.({ tab_id: "t9", pane_id: "p9", terminal_id: "m9" });
			atomicJson(readyPath(b.run.session_dir, bS2), {
				task_id: b.run.task_id, token: b.run.token, instance_id: bS2, name: bS2,
				pid: process.pid, session_id: "s", endpoint: "/tmp/f", model: "other/wrong",
			});
			return { host_ref: { backend: "herdr" as const, tab_id: "t9", pane_id: "p9", terminal_id: "m9" }, tab_id: "t9", pane_id: "p9", terminal_id: "m9" };
		},
		closeNode: async (n: { instance_id: string }) => {
			if (n.instance_id === bS2) throw new Error("host down");
			return { outcome: "closed" as const };
		},
		sendWakeUp: async () => ({ outcome: "skipped" as const, reason: "t" }),
		inspectSession: async () => ({ exists: false }),
	};
	await advanceSuccession({
		store: b.f.service.store, hostForManifest: () => survivingHost as any, dispatcher: () => undefined,
		hostBackendOf, now: () => Date.now(), pollMs: 10, extensionDir: join(import.meta.dirname, ".."),
		env: { PATH: join(b.f.root, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: "caller" }, home: b.f.home,
	}, b.f.service.store.load(b.run.task_id, b.f.cwd), createNodeFailureAdapter(b.buildEntry.instance_id, 1), AbortSignal.timeout(5_000));
	assert.equal(readNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1)?.phase, "uncertain");
	await b.docs.shutdown("quit");
	markAgentExited(b.run.session_dir, b.docsEntry.instance_id);
	await b.f.service.cleanup(b.run.task_id);
	// Cleanup MUST still block because the surviving successor's pid (process.pid) is alive!
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: b.f.cwd, sessionDir: b.run.session_dir,
			runId: "unrelated-surviving-succ", nodeId: "o", instanceId: "o", attemptId: "o",
			mode: "exclusive", waitMs: 120,
		}),
		/Timed out waiting for checkout observation window/,
	);
});

test("Round 2 Finding 2: never-became-ready hold releases on verified full cleanup while unreadable readiness stays blocked", { timeout: 10_000 }, async t => {
	// (a) Sequence 1 failed before writing ready.json, sequence 2 interrupted while launching (no ready.json for either) -> full cleanup frees checkout
	const a = await setupNoReviewerRun(t);
	await a.build.beforeStart();
	await a.build.complete({ status: "failure", summary: "f", detail: "f" });
	const aS2 = successorInstanceForAttempt(a.buildEntry.instance_id, 2);
	const aS3 = successorInstanceForAttempt(a.buildEntry.instance_id, 3);
	writeBoundSuccessionSpec(a.run.session_dir, makeBoundSpec({
		runId: a.run.task_id, token: a.run.token, nodeId: "build",
		rootInstanceId: a.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: a.buildEntry.instance_id, predecessorAttemptId: `${a.buildEntry.instance_id}.1`,
		successorInstanceId: aS2, successorAttemptId: `${aS2}.2`,
		personaName: "stronger", cwd: a.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: a.run,
		commit: {
			dir: a.run.session_dir, run_id: a.run.task_id, node_id: "build",
			root_instance_id: a.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: a.buildEntry.instance_id, predecessor_attempt_id: `${a.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: aS2, successor_attempt_id: `${aS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	markAgentExited(a.run.session_dir, a.buildEntry.instance_id);
	const { advanceSuccession, createNodeFailureAdapter } = await import("./succession.ts");
	const { hostBackendOf } = await import("./host.ts");
	const failStartupHost = {
		backend: "herdr" as const,
		preflight: async () => ({ backend: "herdr" as const, workspace_id: "w" }),
		launchNode: async (params: { onUpdate?: (p: any) => void }) => {
			params.onUpdate?.({ tab_id: "t9", pane_id: "p9", terminal_id: "m9" });
			atomicJson(join(a.run.session_dir, `${aS2}.error.json`), { error: "model missing" });
			return { host_ref: { backend: "herdr" as const, tab_id: "t9", pane_id: "p9", terminal_id: "m9" }, tab_id: "t9", pane_id: "p9", terminal_id: "m9" };
		},
		closeNode: async () => ({ outcome: "closed" as const }),
		sendWakeUp: async () => ({ outcome: "skipped" as const, reason: "t" }),
		inspectSession: async () => ({ exists: false }),
	};
	await advanceSuccession({
		store: a.f.service.store, hostForManifest: () => failStartupHost as any, dispatcher: () => undefined,
		hostBackendOf, now: () => Date.now(), pollMs: 10, extensionDir: join(import.meta.dirname, ".."),
		env: { PATH: join(a.f.root, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: "caller" }, home: a.f.home,
	}, a.f.service.store.load(a.run.task_id, a.f.cwd), createNodeFailureAdapter(a.buildEntry.instance_id, 1), AbortSignal.timeout(5_000));
	assert.equal(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 1)?.phase, "failed");

	commitNodeSuccessionWithHold({
		manifest: a.run,
		commit: {
			dir: a.run.session_dir, run_id: a.run.task_id, node_id: "build",
			root_instance_id: a.buildEntry.instance_id, sequence: 2,
			predecessor_instance_id: aS2, predecessor_attempt_id: `${aS2}.2`,
			predecessor_persona: "stronger",
			successor_instance_id: aS3, successor_attempt_id: `${aS3}.3`,
			successor_persona: "top", successor_model: topModel, trigger_reason: "f2",
		},
	});
	updateNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 2, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 2, () => ({ phase: "launching" }));
	await a.f.service.statusWithCleanup(a.run.task_id);
	assert.equal(readNodeSuccession(a.run.session_dir, a.run.task_id, a.buildEntry.instance_id, 2)?.phase, "uncertain");
	await a.build.shutdown("quit");
	await a.docs.shutdown("quit");
	markAgentExited(a.run.session_dir, a.docsEntry.instance_id);
	await a.f.service.cleanup(a.run.task_id);
	const m = a.f.service.store.load(a.run.task_id, a.f.cwd, true);
	assert.equal(m.status, "cleaned");
	assert.deepEqual(m.cleanup_errors ?? [], []);
	const lease = await acquireCheckoutObservation({
		projectCwd: a.f.cwd, sessionDir: a.run.session_dir,
		runId: "unrelated-after-never-ready", nodeId: "o", instanceId: "o", attemptId: "o",
		mode: "exclusive", waitMs: 300,
	});
	lease.release();

	// (b) Unreadable readiness file stays fail-closed even after full cleanup
	const b = await setupNoReviewerRun(t);
	await b.build.beforeStart();
	await b.build.complete({ status: "failure", summary: "f", detail: "f" });
	const bS2 = successorInstanceForAttempt(b.buildEntry.instance_id, 2);
	commitNodeSuccessionWithHold({
		manifest: b.run,
		commit: {
			dir: b.run.session_dir, run_id: b.run.task_id, node_id: "build",
			root_instance_id: b.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: b.buildEntry.instance_id, predecessor_attempt_id: `${b.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: bS2, successor_attempt_id: `${bS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	updateNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1, () => ({ phase: "fencing_original" }));
	updateNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1, () => ({ phase: "launching" }));
	writeFileSync(readyPath(b.run.session_dir, bS2), "{ torn");
	await b.f.service.statusWithCleanup(b.run.task_id);
	assert.equal(readNodeSuccession(b.run.session_dir, b.run.task_id, b.buildEntry.instance_id, 1)?.phase, "uncertain");
	await b.build.shutdown("quit");
	await b.docs.shutdown("quit");
	markAgentExited(b.run.session_dir, b.docsEntry.instance_id);
	await b.f.service.cleanup(b.run.task_id);
	await assert.rejects(
		() => acquireCheckoutObservation({
			projectCwd: b.f.cwd, sessionDir: b.run.session_dir,
			runId: "unrelated-after-corrupt-ready", nodeId: "o", instanceId: "o", attemptId: "o",
			mode: "exclusive", waitMs: 120,
		}),
		/Timed out waiting for checkout observation window/,
	);
});

test("Round 2 Finding 3: self-reported failed followed by failing closeNode tightens to uncertain without throwing", { timeout: 10_000 }, async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "f", detail: "f" });
	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	const s3Id = successorInstanceForAttempt(x.buildEntry.instance_id, 3);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	markAgentExited(x.run.session_dir, x.buildEntry.instance_id);
	const { advanceSuccession, createNodeFailureAdapter } = await import("./succession.ts");
	const { hostBackendOf } = await import("./host.ts");
	const host = {
		backend: "herdr" as const,
		preflight: async () => ({ backend: "herdr" as const, workspace_id: "w" }),
		launchNode: async (params: { onUpdate?: (p: any) => void }) => {
			params.onUpdate?.({ tab_id: "t9", pane_id: "p9", terminal_id: "m9" });
			updateNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1, () => ({ phase: "failed", error: "startup" }));
			atomicJson(join(x.run.session_dir, `${s2Id}.error.json`), { error: "startup" });
			return { host_ref: { backend: "herdr" as const, tab_id: "t9", pane_id: "p9", terminal_id: "m9" }, tab_id: "t9", pane_id: "p9", terminal_id: "m9" };
		},
		closeNode: async (n: { instance_id: string }) => {
			if (n.instance_id === s2Id) throw new Error("host down");
			return { outcome: "closed" as const };
		},
		sendWakeUp: async () => ({ outcome: "skipped" as const, reason: "t" }),
		inspectSession: async () => ({ exists: false }),
	};
	await advanceSuccession({
		store: x.f.service.store, hostForManifest: () => host as any, dispatcher: () => undefined,
		hostBackendOf, now: () => Date.now(), pollMs: 10, extensionDir: join(import.meta.dirname, ".."),
		env: { PATH: join(x.f.root, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: "caller" }, home: x.f.home,
	}, x.f.service.store.load(x.run.task_id, x.f.cwd), createNodeFailureAdapter(x.buildEntry.instance_id, 1), AbortSignal.timeout(5_000));
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "uncertain");
	assert.equal(x.f.service.status(x.run.task_id).outcome.state, "needs_attention");
	assert.throws(() => commitNodeSuccession({
		dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
		root_instance_id: x.buildEntry.instance_id, sequence: 2,
		predecessor_instance_id: s2Id, predecessor_attempt_id: `${s2Id}.2`,
		predecessor_persona: "stronger",
		successor_instance_id: s3Id, successor_attempt_id: `${s3Id}.3`,
		successor_persona: "top", successor_model: topModel, trigger_reason: "f",
	}), /Cannot chain succession after phase uncertain/);
});

test("Round 2 Findings 4 & 5: unreadable retained-hold evidence fails closed and commit requires retain_hold_on_failure", { timeout: 10_000 }, async t => {
	// Finding 4: corrupt root config or ownership keeps overlapping writer blocked (held_uncertain)
	for (const which of ["config", "ownership"] as const) {
		const x = await setupNoReviewerRun(t);
		await x.build.beforeStart();
		await x.build.complete({ status: "failure", summary: "f", detail: "f" });
		assert.equal(x.docsOwnership(), "waiting");
		await x.docs.beforeStart();
		assert.equal(x.docsOwnership(), "waiting");
		writeFileSync(join(x.run.session_dir, `${x.buildEntry.instance_id}.${which}.json`), "{");
		assert.equal(x.docsOwnership(), "held_uncertain");
		await x.docs.beforeStart();
		assert.equal(readJson<{ state: string }>(join(x.run.session_dir, `${x.docsEntry.instance_id}.ownership.json`)).state, "waiting");
		assert.equal(x.docsOwnership(), "held_uncertain");
	}

	// Finding 5: commitNodeSuccessionWithHold refuses sequence 1 without retain_hold_on_failure
	const y = await setupNoReviewerRun(t, { retainHold: false });
	const yS2 = successorInstanceForAttempt(y.buildEntry.instance_id, 2);
	assert.throws(() => commitNodeSuccessionWithHold({
		manifest: y.run,
		commit: {
			dir: y.run.session_dir, run_id: y.run.task_id, node_id: "build",
			root_instance_id: y.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: y.buildEntry.instance_id, predecessor_attempt_id: `${y.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: yS2, successor_attempt_id: `${yS2}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	}), /retain_hold_on_failure: true/);
});

test("Round 3 Finding 3: advanceSuccession rethrows non-transition errors in failure catch blocks", { timeout: 10_000 }, async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "f", detail: "f" });
	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	markAgentExited(x.run.session_dir, x.buildEntry.instance_id);
	const { advanceSuccession, createNodeFailureAdapter } = await import("./succession.ts");
	const { hostBackendOf } = await import("./host.ts");
	const baseAdapter = createNodeFailureAdapter(x.buildEntry.instance_id, 1);
	const brokenAdapter = {
		...baseAdapter,
		recordStartupFailure() {
			throw new Error("simulated disk failure");
		},
	};
	const throwingHost = {
		backend: "herdr" as const,
		preflight: async () => ({ backend: "herdr" as const, workspace_id: "w" }),
		launchNode: async () => { throw new Error("launch exploded before handle"); },
		closeNode: async () => ({ outcome: "closed" as const }),
		sendWakeUp: async () => ({ outcome: "skipped" as const, reason: "t" }),
		inspectSession: async () => ({ exists: false }),
	};
	await assert.rejects(
		() => advanceSuccession({
			store: x.f.service.store, hostForManifest: () => throwingHost as any, dispatcher: () => undefined,
			hostBackendOf, now: () => Date.now(), pollMs: 10, extensionDir: join(import.meta.dirname, ".."),
			env: { PATH: join(x.f.root, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: "caller" }, home: x.f.home,
		}, x.f.service.store.load(x.run.task_id, x.f.cwd), brokenAdapter, AbortSignal.timeout(5_000)),
		/simulated disk failure/,
	);
});

test("Round 4 Finding 1: late dispatcher error after successor already completed swallows transition error and leaves checkout free", { timeout: 10_000 }, async t => {
	const x = await setupNoReviewerRun(t);
	await x.build.beforeStart();
	await x.build.complete({ status: "failure", summary: "f", detail: "f" });
	const s2Id = successorInstanceForAttempt(x.buildEntry.instance_id, 2);
	writeBoundSuccessionSpec(x.run.session_dir, makeBoundSpec({
		runId: x.run.task_id, token: x.run.token, nodeId: "build",
		rootInstanceId: x.buildEntry.instance_id, sequence: 1,
		predecessorInstanceId: x.buildEntry.instance_id, predecessorAttemptId: `${x.buildEntry.instance_id}.1`,
		successorInstanceId: s2Id, successorAttemptId: `${s2Id}.2`,
		personaName: "stronger", cwd: x.f.cwd, targetModel: strongerModel, prompt: "p",
	}));
	commitNodeSuccessionWithHold({
		manifest: x.run,
		commit: {
			dir: x.run.session_dir, run_id: x.run.task_id, node_id: "build",
			root_instance_id: x.buildEntry.instance_id, sequence: 1,
			predecessor_instance_id: x.buildEntry.instance_id, predecessor_attempt_id: `${x.buildEntry.instance_id}.1`,
			predecessor_persona: "implementer",
			successor_instance_id: s2Id, successor_attempt_id: `${s2Id}.2`,
			successor_persona: "stronger", successor_model: strongerModel, trigger_reason: "f",
		},
	});
	markAgentExited(x.run.session_dir, x.buildEntry.instance_id);
	const { advanceSuccession, createNodeFailureAdapter } = await import("./succession.ts");
	const { hostBackendOf } = await import("./host.ts");
	const lateErrorHost = {
		backend: "herdr" as const,
		preflight: async () => ({ backend: "herdr" as const, workspace_id: "w" }),
		launchNode: async (params: { onUpdate?: (p: any) => void }) => {
			params.onUpdate?.({ tab_id: "t9", pane_id: "p9", terminal_id: "m9" });
			const s2Cfg = readJson<WorkerConfig>(join(x.run.session_dir, `${s2Id}.config.json`));
			const ready = {
				task_id: x.run.task_id, token: x.run.token, instance_id: s2Id, name: s2Id,
				pid: process.pid, session_id: `session-${s2Id}`, endpoint: "/tmp/f", model: strongerModel, steering: 1,
			};
			atomicJson(readyPath(x.run.session_dir, s2Id), ready);
			const regDir = join(s2Cfg.coms_dir, "projects", s2Cfg.coms_project, "agents");
			mkdirSync(regDir, { recursive: true });
			atomicJson(join(regDir, `${s2Id}.json`), ready);
			return { host_ref: { backend: "herdr" as const, tab_id: "t9", pane_id: "p9", terminal_id: "m9" }, tab_id: "t9", pane_id: "p9", terminal_id: "m9" };
		},
		closeNode: async () => ({ outcome: "closed" as const }),
		sendWakeUp: async () => {
			// Successor claims, finishes, and releases its hold before wake-up returns an error.
			const s2 = workerFromConfig(t, join(x.run.session_dir, `${s2Id}.config.json`), strongerOverrides);
			await s2.start();
			await s2.deliverFollowUps();
			await s2.complete({ status: "success", summary: "finished before wake error", detail: "ok" });
			assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "completed");
			await s2.shutdown("quit");
			markAgentExited(x.run.session_dir, s2Id);
			throw new Error("late wake-up transport error");
		},
		inspectSession: async () => ({ exists: false }),
	};
	await advanceSuccession({
		store: x.f.service.store, hostForManifest: () => lateErrorHost as any, dispatcher: () => undefined,
		hostBackendOf, now: () => Date.now(), pollMs: 10, extensionDir: join(import.meta.dirname, ".."),
		env: { PATH: join(x.f.root, "bin"), HERDR_ENV: "1", HERDR_PANE_ID: "caller" }, home: x.f.home,
	}, x.f.service.store.load(x.run.task_id, x.f.cwd), createNodeFailureAdapter(x.buildEntry.instance_id, 1), AbortSignal.timeout(5_000));
	assert.equal(readNodeSuccession(x.run.session_dir, x.run.task_id, x.buildEntry.instance_id, 1)?.phase, "completed");
	const lease = await acquireCheckoutObservation({
		projectCwd: x.f.cwd, sessionDir: x.run.session_dir,
		runId: "unrelated-after-late-error", nodeId: "o", instanceId: "o", attemptId: "o",
		mode: "exclusive", waitMs: 300,
	});
	lease.release();
});
