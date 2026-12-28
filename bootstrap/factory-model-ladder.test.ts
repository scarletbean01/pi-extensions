import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	createManagerAuthority,
	factoryOperations,
	revokeManagerAuthority,
} from "../factory/operations.ts";
import { createFactoryQueueScheduler } from "../factory/scheduler.ts";
import { listTemplates, materializeTemplate } from "../factory/templates.ts";
import { LADDER_VERSION } from "./delegate-evidence.ts";
import { managerRecordDigest } from "./factory-records.ts";
import { handoffOfferPath } from "./handoff.ts";
import { ladderFinalPath, ladderSpecsPath } from "./ladder-state.ts";
import { evaluateDependentWait, readInstanceProgress } from "./node-admission.ts";
import { ownershipPath, ownershipRecord } from "./ownership.ts";
import { clearLaunchOwner, readNodeSuccessions, successionRecordPath, updateNodeSuccession, writeLaunchOwner } from "./succession-store.ts";
import {
	atomicJson,
	dispositionPath,
	dispositionRecord,
	readyPath,
	readJson,
	resultPath,
	type WorkerConfig,
} from "./session-store.ts";
import { serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const SESSION_MODEL = { provider: "test-provider", id: "strong-model", thinkingLevel: "high" as const };

function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }, offerDestKey = succInstanceId) {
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

function makeFactoryLadderFixture(t: test.TestContext, personas: string[] = ["climber", "builder2", "reviewer", "after"]) {
	const base = serviceFixture(t, personas);
	const agentDir = join(base.home, ".pi", "agent");
	const agentsDir = join(base.cwd, ".pi", "agents");
	const coms = join(base.cwd, "extensions", "coms.ts");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			cheap: { model: "test-provider/cheap-model", thinking: "low" },
			strong: { model: "test-provider/strong-model", thinking: "high" },
			rev: { model: "test-provider/review-model", thinking: "medium" },
		},
	}, null, 2));
	if (personas.includes("climber")) {
		writeFileSync(join(agentsDir, "climber.md"), `---\nname: climber\ndescription: Ladder builder\nmodels: cheap x1, strong x1\n---\nClimb carefully.\n`);
	}
	if (personas.includes("builder2")) {
		writeFileSync(join(agentsDir, "builder2.md"), `---\nname: builder2\ndescription: Ladder builder x2+1\nmodels: cheap x2, strong x1\n---\nBuild carefully.\n`);
	}
	if (personas.includes("reviewer")) {
		writeFileSync(join(agentsDir, "reviewer.md"), `---\nname: reviewer\ndescription: Reviewer\nmodel: rev\n---\nReview strictly.\n`);
	}
	if (personas.includes("after")) {
		writeFileSync(join(agentsDir, "after.md"), `---\nname: after\ndescription: Dependent\nmodel: strong\n---\nFollow up.\n`);
	}
	const dbPath = join(base.root, "factories.sqlite");
	const coordinationPath = join(base.root, "coord.sqlite");
	const factory = factoryOperations(dbPath, base.service, { coordinationPath });
	return { ...base, agentDir, agentsDir, coms, dbPath, coordinationPath, factory };
}

function writeAttemptResult(cfg: WorkerConfig, status: "success" | "failure" | "partial", summary: string, attemptId?: string, extra?: Record<string, unknown>) {
	const attId = attemptId ?? cfg.attempt_id!;
	const key = cfg.review_plan ? attId : cfg.instance_id;
	atomicJson(resultPath(cfg.session_dir, key), {
		version: LADDER_VERSION,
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

function writeProgress(cfg: WorkerConfig, instanceId: string, state: "working" | "waiting", extra?: Record<string, unknown>) {
	atomicJson(join(cfg.session_dir, `${instanceId}.progress.json`), {
		token: cfg.token,
		instance_id: instanceId,
		attempt_id: cfg.attempt_id,
		state,
		updated_at: Date.now(),
		started_at: Date.now(),
		...(extra ?? {}),
	});
}

function markAdmittedOwnership(cfg: WorkerConfig, instanceId = cfg.instance_id, attemptId = cfg.attempt_id!) {
	atomicJson(ownershipPath(cfg.session_dir, instanceId), ownershipRecord({
		identity: {
			run_id: cfg.task_id,
			instance_id: instanceId,
			node_id: cfg.node_id,
			persona_name: cfg.persona_name,
			attempt_id: cfg.review_plan ? `${instanceId}.1` : attemptId,
		},
		state: "admitted",
		write_paths: cfg.write_paths ?? ["src/**"],
		read_paths: cfg.read_paths ?? [],
		waiting_for: [],
		startup_seen: true,
		admitted_at: new Date().toISOString(),
	}));
}

function releaseOwnership(cfg: WorkerConfig, instanceId = cfg.instance_id, attemptId = cfg.attempt_id!) {
	atomicJson(ownershipPath(cfg.session_dir, instanceId), ownershipRecord({
		identity: {
			run_id: cfg.task_id,
			instance_id: instanceId,
			node_id: cfg.node_id,
			persona_name: cfg.persona_name,
			attempt_id: cfg.review_plan ? `${instanceId}.1` : attemptId,
		},
		state: "released",
		write_paths: cfg.write_paths ?? ["src/**"],
		read_paths: cfg.read_paths ?? [],
		waiting_for: [],
		startup_seen: false,
		admitted_at: new Date().toISOString(),
		released_at: new Date().toISOString(),
	}));
}

test("inline and file personas share ladder validation, freeze resolved rungs into published versions, and ignore later edits", async t => {
	const f = makeFactoryLadderFixture(t);
	assert.throws(() => f.factory({
		action: "publish", name: "bad-conflict", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Conflict", project_cwd: f.cwd, coms_extension: f.coms,
			personas: { bad: { system_prompt: "hi", model: "cheap", models: "cheap x2" } },
			agents: [{ node_id: "w", persona: "bad", sub_task: "work" }],
		},
	}), /inline:bad.*cannot declare both/i);
	assert.throws(() => f.factory({
		action: "publish", name: "bad-empty", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Empty", project_cwd: f.cwd, coms_extension: f.coms,
			personas: { bad: { system_prompt: "hi", models: "   " } },
			agents: [{ node_id: "w", persona: "bad", sub_task: "work" }],
		},
	}), /inline:bad.*cannot be empty/i);
	assert.throws(() => f.factory({
		action: "publish", name: "bad-zero", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Zero", project_cwd: f.cwd, coms_extension: f.coms,
			personas: { bad: { system_prompt: "hi", models: "cheap x0" } },
			agents: [{ node_id: "w", persona: "bad", sub_task: "work" }],
		},
	}), /inline:bad.*at least 1/i);
	assert.throws(() => f.factory({
		action: "publish", name: "bad-alias", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Unknown alias", project_cwd: f.cwd, coms_extension: f.coms,
			personas: { bad: { system_prompt: "hi", models: "nope x2" } },
			agents: [{ node_id: "w", persona: "bad", sub_task: "work" }],
		},
	}), /Unknown model alias "nope"/i);
	assert.throws(() => f.factory({
		action: "publish", name: "bad-ceiling", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Max revisions conflict", project_cwd: f.cwd, coms_extension: f.coms,
			agents: [
				{ node_id: "build", persona: "climber", sub_task: "build" },
				{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build", max_revisions: 2 } },
			],
		},
	}), /max_revisions/i);

	const published = f.factory({
		action: "publish", name: "frozen-ladders", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Frozen ladder test", project_cwd: f.cwd, coms_extension: f.coms,
			personas: {
				inlineClimber: { system_prompt: "Original inline prompt.", models: "cheap x2, strong:medium" },
			},
			agents: [
				{ node_id: "file-node", persona: "climber", sub_task: "File climb" },
				{ node_id: "inline-node", persona: "inlineClimber", sub_task: "Inline climb" },
			],
		},
	});
	const inspected = f.factory({ action: "inspect", factory_id: published.factory_id });
	const v1Policies = inspected.node_policies!;
	const filePolicy = v1Policies["file-node"];
	const inlinePolicy = v1Policies["inline-node"];
	assert.deepEqual(filePolicy && filePolicy.kind !== "command" && filePolicy.kind !== "delegate" ? filePolicy.model_ladder : undefined, [
		{ model: "test-provider/cheap-model", thinking: "low", tries: 1 },
		{ model: "test-provider/strong-model", thinking: "high", tries: 1 },
	]);
	assert.deepEqual(inlinePolicy && inlinePolicy.kind !== "command" && inlinePolicy.kind !== "delegate" ? inlinePolicy.model_ladder : undefined, [
		{ model: "test-provider/cheap-model", thinking: "low", tries: 2 },
		{ model: "test-provider/strong-model", thinking: "medium", tries: 1 },
	]);

	// Edit aliases and persona file after publication.
	writeFileSync(join(f.agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			cheap: { model: "test-provider/edited-cheap", thinking: "max" },
			strong: { model: "test-provider/edited-strong", thinking: "off" },
		},
	}, null, 2));
	writeFileSync(join(f.agentsDir, "climber.md"), `---\nname: climber\nmodel: strong\n---\nEdited prompt.\n`);

	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: published.factory_id, authority: auth });
	const submitted = f.factory({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "in-1", brief: "Run v1" });
	const launched = await f.factory({ action: "launch", factory_id: published.factory_id, input_id: submitted.input_id, authority: auth });
	assert.equal(launched.manifest.version, LADDER_VERSION);
	assert.equal(launched.manifest.ladder_budget?.max_total_attempts, 5);
	const fileEntry = launched.manifest.pane_manifest.find(e => e.node_id === "file-node")!;
	const inlineEntry = launched.manifest.pane_manifest.find(e => e.node_id === "inline-node")!;
	assert.deepEqual(fileEntry.model_ladder, [
		{ model: "test-provider/cheap-model", thinking: "low", tries: 1 },
		{ model: "test-provider/strong-model", thinking: "high", tries: 1 },
	]);
	assert.deepEqual(inlineEntry.model_ladder, [
		{ model: "test-provider/cheap-model", thinking: "low", tries: 2 },
		{ model: "test-provider/strong-model", thinking: "medium", tries: 1 },
	]);
	const specs = readJson<{ system_prompt: string; rungs: unknown }>(ladderSpecsPath(launched.manifest.session_dir, fileEntry.instance_id));
	assert.equal(specs.system_prompt, "Climb carefully.");
	assert.deepEqual(specs.rungs, fileEntry.model_ladder);

	// Live maxRevisions ceiling check applies when launching a retained version.
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({ graph: { ceilings: { maxRevisions: 1 } } }, null, 2));
	const defRow = new DatabaseSync(f.dbPath).prepare("SELECT definition FROM factory_versions WHERE factory_id = ? AND version = 'v1'").get(published.factory_id) as { definition: string };
	assert.throws(
		() => f.service.prepareFromDefinition(JSON.parse(defRow.definition), { checkHerdrEnv: false }),
		/exceeding live configured maxRevisions ceiling/i,
	);
});

test("bundled templates keep single models with no model_ladder fields", t => {
	const f = makeFactoryLadderFixture(t, []);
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
		assert.equal(loaded.source, "bundled");
		const draft = { ...loaded.draft, project_cwd: f.cwd, coms_extension: f.coms };
		for (const persona of Object.values((draft.personas ?? {}) as Record<string, Record<string, unknown>>)) {
			assert.equal(persona.models, undefined, `${entry.name} persona must not declare models`);
		}
		const prepared = f.service.prepareDefinition(draft, SESSION_MODEL);
		for (const agent of prepared.agents) {
			assert.equal("model_ladder" in agent, false, `${entry.name} published agent must omit model_ladder`);
		}
	}
});

test("managing session drives ladder succession under authority checks; unmanaged waits and resumes/takes over; stopped factory continues in-flight run", async t => {
	const f = makeFactoryLadderFixture(t);
	const pub = f.factory({
		action: "publish", name: "managed-ladder", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Managed ladder", project_cwd: f.cwd, coms_extension: f.coms,
			agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
		},
	});
	const auth1 = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth1 });
	const inp1 = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth1, reference: "in-1", brief: "First" });
	const inp2 = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth1, reference: "in-2", brief: "Second" });
	const launch1 = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp1.input_id, authority: auth1 });
	const rootCfg = f.configs[0]!;
	assert.equal(rootCfg.expected_model, "test-provider/cheap-model");

	markAdmittedOwnership(rootCfg);
	markExitedReady(rootCfg);
	writeAttemptResult(rootCfg, "failure", "cheap model failed");

	// Passive status / direct statusWithCleanup does NOT advance a factory-managed ladder.
	const statusBefore = f.service.readPassiveStatus(launch1.task_id, f.cwd);
	assert.equal(statusBefore.agents[0]?.waiting_for_next_agent, true);
	await f.service.statusWithCleanup(launch1.task_id, f.cwd);
	assert.equal(readNodeSuccessions(launch1.manifest.session_dir, launch1.task_id, rootCfg.instance_id).length, 0);

	// A foreign authority cannot advance the ladder.
	const foreignAuth = createManagerAuthority();
	await assert.rejects(
		() => f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: foreignAuth }),
		/authority/i,
	);
	assert.equal(readNodeSuccessions(launch1.manifest.session_dir, launch1.task_id, rootCfg.instance_id).length, 0);

	// Stop the factory: queued input 2 must NOT launch, but in-flight input 1 MUST keep climbing!
	f.factory({ action: "stop", factory_id: pub.factory_id, authority: auth1 });

	// Simulate losing authority right before Host launch: reverts cleanly to committed without launching.
	const sched1 = createFactoryQueueScheduler({
		factory: f.factory,
		factoryId: pub.factory_id,
		authority: auth1,
		assertAuthority: () => {
			const chain = readNodeSuccessions(launch1.manifest.session_dir, launch1.task_id, rootCfg.instance_id);
			if (chain.length === 1 && chain[0]!.phase === "fencing_original") {
				throw new Error("Simulated lost authority before launch");
			}
		},
	});
	await assert.rejects(() => sched1.advance(), /Simulated lost authority/);
	const afterInterrupt = readNodeSuccessions(launch1.manifest.session_dir, launch1.task_id, rootCfg.instance_id);
	assert.equal(afterInterrupt.length, 1);
	assert.equal(afterInterrupt[0]!.phase, "committed", "lost authority before launch reverts cleanly to committed without launching");
	assert.equal(f.configs.length, 1, "no second agent launched when authority was lost");

	// Take over as a new manager after the old session's authority is revoked.
	revokeManagerAuthority(auth1);
	const auth2 = createManagerAuthority();
	f.factory({ action: "takeover", factory_id: pub.factory_id, authority: auth2, confirmed_manager_incarnation_id: auth1.incarnation_id });

	// Old revoked authority still cannot advance.
	await assert.rejects(
		() => f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth1 }),
		/closed or replaced|authority/i,
	);

	// New manager continues cleanly while factory is stopped!
	const sched2 = createFactoryQueueScheduler({ factory: f.factory, factoryId: pub.factory_id, authority: auth2 });
	await sched2.advance();
	assert.equal(f.configs.length, 2);
	const succCfg = f.configs[1]!;
	assert.equal(succCfg.expected_model, "test-provider/strong-model");
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).attempts.length, 1, "stopped factory did not launch input 2");

	// Settlement stays blocked while rung 2 is running.
	const midSettle = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth2 });
	assert.equal(midSettle.settled, false);
	assert.ok(midSettle.settlement?.resume_risk.length);

	// Rung 2 claims its succession offer via the real worker, completes cleanly, and exits.
	const succRec = readNodeSuccessions(launch1.manifest.session_dir, launch1.task_id, rootCfg.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await w2.start();
	await w2.beforeStart(successionWake(launch1.manifest.session_dir, launch1.manifest.token, rootCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec));
	await w2.complete({ status: "success", summary: "strong model fixed it", detail: "Fixed on rung 2" });
	markExitedReady(succCfg);
	await sched2.advance();
	assert.ok(existsSync(ladderFinalPath(launch1.manifest.session_dir, rootCfg.instance_id)));
	const afterDone = f.factory({ action: "inspect", factory_id: pub.factory_id });
	assert.equal(afterDone.queue.find(i => i.input_id === inp1.input_id)?.disposition, "settled");
	assert.equal(afterDone.queue.find(i => i.input_id === inp2.input_id)?.disposition, "queued", "stopped factory still holds input 2 queued");
	assert.equal(afterDone.capacity.factory_slot, "free");
});

test("settlement keeps capacity holds while any ladder agent (root or successor) may still act", async t => {
	const f = makeFactoryLadderFixture(t);
	const pub = f.factory({
		action: "publish", name: "settle-guards", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Settlement guards", project_cwd: f.cwd, coms_extension: f.coms,
			agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "s-1", brief: "Settle" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const rootCfg = f.configs[0]!;
	const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed", detail: "failed" });
	markExitedReady(rootCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succCfg = f.configs[1]!;
	assert.equal(succCfg.expected_model, "test-provider/strong-model");

	const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await w2.start();
	await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec));
	await w2.complete({ status: "success", summary: "attempt 2 succeeded", detail: "Fixed" });
	markExitedReady(succCfg);
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	assert.ok(existsSync(ladderFinalPath(launch.manifest.session_dir, rootCfg.instance_id)));

	// 1. Root still alive & working -> blocked!
	markAliveReady(rootCfg);
	writeProgress(rootCfg, rootCfg.instance_id, "working");
	let obs = f.service.settlementObservations(launch.task_id, f.cwd);
	assert.notEqual(obs.execution_settlement.state, "settled");
	assert.ok(obs.resume_risk.some(r => r.includes(rootCfg.instance_id)));
	markExitedReady(rootCfg);
	rmSync(join(rootCfg.session_dir, `${rootCfg.instance_id}.progress.json`), { force: true });

	// 2. Root detached without outcome -> blocked even though rung 2 won!
	atomicJson(join(rootCfg.session_dir, `${rootCfg.instance_id}.detached.json`), { outcome_recorded: false });
	obs = f.service.settlementObservations(launch.task_id, f.cwd);
	assert.equal(obs.execution_settlement.state, "unknown");
	assert.ok(obs.resume_risk.some(r => r.includes(rootCfg.instance_id)));
	rmSync(join(rootCfg.session_dir, `${rootCfg.instance_id}.detached.json`), { force: true });

	// 3. Successor ownership still admitted -> blocked!
	markAdmittedOwnership(succCfg);
	obs = f.service.settlementObservations(launch.task_id, f.cwd);
	assert.notEqual(obs.execution_settlement.state, "settled");
	assert.ok(obs.resume_risk.some(r => r.includes(succCfg.instance_id)));
	releaseOwnership(succCfg);

	// 4. Successor detached without outcome -> blocked!
	atomicJson(join(succCfg.session_dir, `${succCfg.instance_id}.detached.json`), { outcome_recorded: false });
	obs = f.service.settlementObservations(launch.task_id, f.cwd);
	assert.equal(obs.execution_settlement.state, "unknown");
	assert.ok(obs.resume_risk.some(r => r.includes(succCfg.instance_id)));
	rmSync(join(succCfg.session_dir, `${succCfg.instance_id}.detached.json`), { force: true });

	// 5. All verified stopped & released -> settled and capacity hold frees!
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
	assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");
});

test("cancelling a factory run stops the ladder between attempts and during an active successor", async t => {
	// Case A: cancel between attempts.
	{
		const f = makeFactoryLadderFixture(t);
		const pub = f.factory({
			action: "publish", name: "cancel-between", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Cancel between", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "cb-1", brief: "Cancel" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		markAdmittedOwnership(rootCfg);
		markExitedReady(rootCfg);
		writeAttemptResult(rootCfg, "failure", "attempt 1 failed");

		const res = await f.factory({
			action: "cancel_run", factory_id: pub.factory_id, input_id: inp.input_id,
			attempt_id: launch.attempt_id, task_id: launch.task_id, authority: auth,
			confirm: async () => true,
		});
		assert.equal(res.cancelled, true);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(f.configs.length, 1, "no second rung starts after cancel");
		const finalRec = readJson<{ final_outcome: string }>(ladderFinalPath(launch.manifest.session_dir, rootCfg.instance_id));
		assert.equal(finalRec.final_outcome, "cancelled");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
	}

	// Case B: cancel while rung 2 is working.
	{
		const f = makeFactoryLadderFixture(t);
		const pub = f.factory({
			action: "publish", name: "cancel-active-succ", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Cancel active succ", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ca-1", brief: "Cancel" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		markAdmittedOwnership(rootCfg);
		markExitedReady(rootCfg);
		writeAttemptResult(rootCfg, "failure", "attempt 1 failed");

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const succCfg = f.configs[1]!;
		const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec));
		markAliveReady(succCfg);
		writeProgress(succCfg, succCfg.instance_id, "working");

		await f.factory({
			action: "cancel_run", factory_id: pub.factory_id, input_id: inp.input_id,
			attempt_id: launch.attempt_id, task_id: launch.task_id, authority: auth,
			confirm: async () => true,
		});
		const midSettle = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(midSettle.settled, false);

		atomicJson(dispositionPath(succCfg.session_dir, succCfg.instance_id), dispositionRecord({
			...succCfg, task_id: launch.task_id,
		}, "cancelled", "Cancelled by operator", [], new Date().toISOString()));
		releaseOwnership(succCfg);
		markExitedReady(succCfg);
		rmSync(join(succCfg.session_dir, `${succCfg.instance_id}.progress.json`), { force: true });

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const finalRec = readJson<{ final_outcome: string }>(ladderFinalPath(launch.manifest.session_dir, rootCfg.instance_id));
		assert.equal(finalRec.final_outcome, "cancelled");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
	}
});

test("human wait in a factory chain is read from the ladder's current agent", async t => {
	const f = makeFactoryLadderFixture(t);
	const pub = f.factory({
		action: "publish", name: "chain-human-wait", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Human wait chain", project_cwd: f.cwd, coms_extension: f.coms,
			agents: [
				{
					node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build",
					intervention: { choices: [{ choice_id: "continue", label: "Continue" }] },
				},
				{ node_id: "after", persona: "after", sub_task: "After" },
			],
		},
	});
	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "hw-1", brief: "Wait" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const rootCfg = f.configs[0]!;
	const afterCfg = f.configs[1]!;

	markAdmittedOwnership(rootCfg);
	markExitedReady(rootCfg);
	writeAttemptResult(rootCfg, "failure", "attempt 1 failed");
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succCfg = f.configs[2]!;
	assert.equal(succCfg.node_id, "build");
	assert.equal(succCfg.expected_model, "test-provider/strong-model");
	assert.ok(succCfg.intervention, "intervention policy is preserved on ladder successor");

	const waitStart = Date.now() - 60_000;
	writeProgress(succCfg, succCfg.instance_id, "waiting", {
		updated_at: Date.now(),
		human_wait_started_at: waitStart,
		human_wait_request_id: "req-1",
	});
	const prog = readInstanceProgress(afterCfg, rootCfg.instance_id);
	assert.equal(prog.snapshot?.human_wait_started_at, waitStart, "human wait is read from the current ladder agent");
	const decision = evaluateDependentWait({
		config: afterCfg,
		inboundSources: [rootCfg.instance_id],
		predecessors: new Map([[afterCfg.instance_id, [rootCfg.instance_id]]]),
		waitingSince: waitStart - 300_000,
		dependencyWaitMs: 120_000,
		nowMs: Date.now(),
	});
	assert.equal(decision.action, "wait", "dependent waits while current ladder agent is in human wait");
});

test("factory review loop with a ladder builder climbs on failure and settles cleanly after approval", async t => {
	const f = makeFactoryLadderFixture(t, ["builder2", "reviewer"]);
	const pub = f.factory({
		action: "publish", name: "loop-ladder", sessionModel: SESSION_MODEL,
		draft: {
			topology: "chain", task: "Loop ladder", project_cwd: f.cwd, coms_extension: f.coms,
			agents: [
				{ node_id: "build", persona: "builder2", write_paths: ["src/**"], sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", sub_task: "Review",
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" },
				},
			],
		},
	});
	const defRow = new DatabaseSync(f.dbPath).prepare("SELECT definition FROM factory_versions WHERE factory_id = ? AND version = 'v1'").get(pub.factory_id) as { definition: string };
	const revDef = JSON.parse(defRow.definition);
	assert.equal(revDef.max_total_attempts, 6);
	assert.equal(revDef.agents[1]?.decision?.builder_ladder_tries, 3);
	assert.equal(revDef.agents[1]?.decision?.max_revisions, 2);

	const auth = createManagerAuthority();
	f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
	const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "loop-1", brief: "Build and review" });
	const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
	const buildCfg = f.configs[0]!;
	const revCfg = f.configs[1]!;

	// Builder attempt 1 fails on cheap model -> stays on rung 1 (try 2/2).
	const w1 = workerFromConfig(t, join(buildCfg.session_dir, `${buildCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed", detail: "err" });
	markExitedReady(buildCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succ1Cfg = f.configs[2]!;
	assert.equal(succ1Cfg.expected_model, "test-provider/cheap-model");
	const succ1Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, buildCfg.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(succ1Cfg.session_dir, `${succ1Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await w2.start();
	await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, buildCfg.instance_id, succ1Cfg.instance_id, succ1Rec.successor_attempt_id, succ1Rec, succ1Rec.successor_attempt_id));
	await w2.complete({ status: "failure", summary: "attempt 2 failed", detail: "err2" });
	markExitedReady(succ1Cfg);

	// Advance climbs to rung 2 (strong model).
	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	const succ2Cfg = f.configs[3]!;
	assert.equal(succ2Cfg.expected_model, "test-provider/strong-model");
	const succ2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, buildCfg.instance_id)[1]!;
	const w3 = workerFromConfig(t, join(succ2Cfg.session_dir, `${succ2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
	await w3.start();
	await w3.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, succ1Cfg.instance_id, succ2Cfg.instance_id, succ2Rec.successor_attempt_id, succ2Rec, succ2Rec.successor_attempt_id));
	await w3.complete({ status: "success", summary: "strong model solved it", detail: "done" });

	// Reviewer approves builder attempt 3.
	const wRev = workerFromConfig(t, join(revCfg.session_dir, `${revCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
	const revMsg = w3.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${revCfg.instance_id}`);
	assert.ok(revMsg, "expected builder successor to wake reviewer");
	await wRev.start();
	await wRev.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${succ2Cfg.instance_id}` },
			content: revMsg.params.prompt,
		},
	});
	await wRev.complete({ status: "success", summary: "LGTM", detail: "Approved", outputs: { verdict: "approve" } });
	markExitedReady(succ2Cfg);
	markExitedReady(revCfg);

	await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
	assert.ok(existsSync(ladderFinalPath(launch.manifest.session_dir, buildCfg.instance_id)));
	const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
	assert.equal(settled.settled, true, settled.reason);
});

test("r1 Blocking 1: factory review loops settle cleanly when builder fails all tries, rejects then fails, or fails then rejects", async t => {
	// Helper: read ownership state for an instance.
	const ownState = (sessionDir: string, instId: string): string | undefined => {
		const p = ownershipPath(sessionDir, instId);
		return existsSync(p) ? readJson<{ state: string }>(p).state : undefined;
	};

	// Case 1: cheap x1, strong x1 — both tries fail (no review ever ran).
	{
		const f = makeFactoryLadderFixture(t, ["climber", "reviewer"]);
		const pub = f.factory({
			action: "publish", name: "loop-all-fail", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "All fail", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [
					{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" },
					{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" } },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "af-1", brief: "Fail all" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const buildCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(buildCfg.session_dir, `${buildCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err1" });
		markExitedReady(buildCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const succCfg = f.configs[2]!;
		const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, buildCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, buildCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec, succRec.successor_attempt_id));
		await w2.complete({ status: "failure", summary: "fail 2", detail: "err2" });
		markExitedReady(succCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(ownState(launch.manifest.session_dir, buildCfg.instance_id), "released");
		assert.equal(ownState(launch.manifest.session_dir, succCfg.instance_id), "released");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.settlement?.outcome, "failed");
	}

	// Case 2: cheap x2, strong x1 — attempt 1 rejected, attempts 2 and 3 fail.
	{
		const f = makeFactoryLadderFixture(t, ["builder2", "reviewer"]);
		const pub = f.factory({
			action: "publish", name: "loop-rej-fail", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Reject then fail", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [
					{ node_id: "build", persona: "builder2", write_paths: ["src/**"], sub_task: "Build" },
					{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" } },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "rf-1", brief: "Reject then fail" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const buildCfg = f.configs[0]!;
		const revCfg = f.configs[1]!;
		const w1 = workerFromConfig(t, join(buildCfg.session_dir, `${buildCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "success", summary: "try 1", detail: "draft 1" });

		const wRev = workerFromConfig(t, join(revCfg.session_dir, `${revCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		const revWake1 = w1.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${revCfg.instance_id}`);
		assert.ok(revWake1);
		await wRev.start();
		await wRev.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${buildCfg.instance_id}` }, content: revWake1.params.prompt } });
		await wRev.complete({ status: "success", summary: "Needs work", detail: "Fix it", outputs: { verdict: "reject" } });

		// Builder continues in session on attempt 2 and fails.
		const rejWake = wRev.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${buildCfg.instance_id}`);
		assert.ok(rejWake);
		await w1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${revCfg.instance_id}` }, content: rejWake.params.prompt } });
		await w1.complete({ status: "failure", summary: "fail 2", detail: "err2" });
		markExitedReady(buildCfg);

		// Advance climbs to strong model (s3.3), which also fails.
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const succCfg = f.configs[2]!;
		const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, buildCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, buildCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec, succRec.successor_attempt_id));
		await w2.complete({ status: "failure", summary: "fail 3", detail: "err3" });
		markExitedReady(succCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(ownState(launch.manifest.session_dir, buildCfg.instance_id), "released");
		assert.equal(ownState(launch.manifest.session_dir, succCfg.instance_id), "released");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.settlement?.outcome, "failed");
	}

	// Case 3: cheap x1, strong x1 — attempt 1 fails, attempt 2 succeeds then is rejected (exhausted).
	{
		const f = makeFactoryLadderFixture(t, ["climber", "reviewer"]);
		const pub = f.factory({
			action: "publish", name: "loop-fail-rej", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Fail then reject", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [
					{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" },
					{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", on_exhausted: "failed" } },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "fr-1", brief: "Fail then reject" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const buildCfg = f.configs[0]!;
		const revCfg = f.configs[1]!;
		const w1 = workerFromConfig(t, join(buildCfg.session_dir, `${buildCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err1" });
		markExitedReady(buildCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const succCfg = f.configs[2]!;
		const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, buildCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, buildCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec, succRec.successor_attempt_id));
		await w2.complete({ status: "success", summary: "try 2", detail: "draft 2" });

		const wRev = workerFromConfig(t, join(revCfg.session_dir, `${revCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "review-model" } });
		const revWake = w2.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${revCfg.instance_id}`);
		assert.ok(revWake);
		await wRev.start();
		await wRev.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${succCfg.instance_id}` }, content: revWake.params.prompt } });
		await wRev.complete({ status: "success", summary: "Still wrong", detail: "Reject final try", outputs: { verdict: "reject" } });
		markExitedReady(succCfg);
		markExitedReady(revCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(ownState(launch.manifest.session_dir, buildCfg.instance_id), "released");
		assert.equal(ownState(launch.manifest.session_dir, succCfg.instance_id), "released");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
	}
});

test("r1 Blocking 2: replacement ladder agents can ask, receive, and consume human direction (plain and review loop)", async t => {
	const ASK = { question: "Which path?", reason: "Two options", evidence: ["e1"], choices: ["opt_a", "opt_b"] };

	// Case A: non-loop ladder node successor asks, receives, and consumes direction.
	{
		const f = makeFactoryLadderFixture(t, ["climber"]);
		const pub = f.factory({
			action: "publish", name: "dir-plain-succ", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Dir plain", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{
					node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build",
					intervention: { choices: [{ choice_id: "opt_a", label: "Option A" }, { choice_id: "opt_b", label: "Option B" }] },
				}],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "dp-1", brief: "Ask on s2" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err1" });
		markExitedReady(rootCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const succCfg = f.configs[1]!;
		const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec));

		const askPromise = w2.tools.get("bootstrap_request_direction").execute("ask-1", ASK, AbortSignal.timeout(5000), undefined, w2.context);
		let pending: any;
		for (let i = 0; i < 40; i++) {
			const list = f.factory({ action: "requests", factory_id: pub.factory_id });
			pending = list.find(r => r.node_attempt_id === succCfg.instance_id);
			if (pending) break;
			await new Promise(r => setTimeout(r, 10));
		}
		assert.ok(pending, "expected direction request from successor");
		assert.equal(pending.can_respond, true, `expected can_respond=true, got: ${JSON.stringify(pending)}`);
		assert.equal(pending.reconciliation, "pending");

		const answered = f.factory({ action: "respond_request", factory_id: pub.factory_id, authority: auth, request_id: pending.request_id, response: { kind: "choice", choice_id: "opt_a" } });
		assert.equal(answered.request.response_recorded, true);
		const askResult = await askPromise;
		assert.match(askResult.content[0].text, /opt_a/i);

		await w2.complete({ status: "success", summary: "done after direction", detail: "ok" });
		markExitedReady(succCfg);
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
	}

	// Case B: review-loop ladder reviewer successor asks with approval route, receives, consumes, and routes.
	{
		const f = makeFactoryLadderFixture(t, ["after", "climber"]);
		const pub = f.factory({
			action: "publish", name: "dir-rev-succ", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Dir rev", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [
					{ node_id: "build", persona: "after", sub_task: "Build" },
					{
						node_id: "review", persona: "climber", sub_task: "Review",
						decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" },
						intervention: {
							require_route: true,
							choices: [
								{ choice_id: "ship", label: "Approve", route: "approve" },
								{ choice_id: "fix", label: "Reject", route: "reject" },
							],
						},
					},
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "dr-1", brief: "Approve on s2" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const buildCfg = f.configs[0]!;
		const revCfg = f.configs[1]!;

		const wBuild = workerFromConfig(t, join(buildCfg.session_dir, `${buildCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await wBuild.start();
		await wBuild.beforeStart();
		await wBuild.complete({ status: "success", summary: "built", detail: "ok" });

		const revWake = wBuild.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${revCfg.instance_id}`);
		assert.ok(revWake);
		const wRev1 = workerFromConfig(t, join(revCfg.session_dir, `${revCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await wRev1.start();
		await wRev1.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${buildCfg.instance_id}` }, content: revWake.params.prompt } });
		await wRev1.complete({ status: "failure", summary: "rev 1 crashed", detail: "err" });
		markExitedReady(revCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const revSuccCfg = f.configs[2]!;
		const revSuccRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, revCfg.instance_id)[0]!;
		const wRev2 = workerFromConfig(t, join(revSuccCfg.session_dir, `${revSuccCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await wRev2.start();
		await wRev2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, revCfg.instance_id, revSuccCfg.instance_id, revSuccRec.successor_attempt_id, revSuccRec, revSuccRec.successor_attempt_id));

		const revAsk = { question: "Approve?", reason: "Gate", evidence: ["diff"], choices: ["ship", "fix"] };
		const askPromise = wRev2.tools.get("bootstrap_request_direction").execute("ask-rev", revAsk, AbortSignal.timeout(5000), undefined, wRev2.context);
		let pending: any;
		for (let i = 0; i < 40; i++) {
			const list = f.factory({ action: "requests", factory_id: pub.factory_id });
			pending = list.find(r => r.node_attempt_id === revSuccRec.successor_attempt_id);
			if (pending) break;
			await new Promise(r => setTimeout(r, 10));
		}
		assert.ok(pending, "expected direction request from reviewer successor");
		assert.equal(pending.can_respond, true, `expected can_respond=true, got: ${JSON.stringify(pending)}`);
		f.factory({ action: "respond_request", factory_id: pub.factory_id, authority: auth, request_id: pending.request_id, response: { kind: "choice", choice_id: "ship" } });
		const askResult = await askPromise;
		assert.match(askResult.content[0].text, /ship/i);
		await wRev2.hooks.get("tool_result")!({ toolName: "bootstrap_request_direction", toolCallId: "ask-rev", input: revAsk, ...askResult });

		const revComp = await wRev2.complete({ status: "success", summary: "Approved", detail: "ok", outputs: { verdict: "approve" } });
		assert.equal(revComp.isError, undefined, revComp.content?.[0]?.text);
		markExitedReady(revSuccCfg);
		const afterList = f.factory({ action: "requests", factory_id: pub.factory_id });
		const resolved = afterList.find(r => r.request_id === pending.request_id);
		assert.equal(resolved?.verdict?.state, "recorded");
		assert.equal(resolved?.verdict?.value, "approve");

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
	}
});

test("r1 Blocking 3 & NB 4: preflight failure and lost authority during preflight revert to committed; interrupted fencing_original/launching are clearable once stopped and refused while alive", async t => {
	// 1. Preflight failure reverts cleanly to committed, and authority lost during preflight launches no agent.
	{
		const f = makeFactoryLadderFixture(t, ["climber"]);
		const auth = createManagerAuthority();

		const pub = f.factory({
			action: "publish", name: "preflight-atomic", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Preflight", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
			},
		});
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "pf-1", brief: "pf" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err" });
		markExitedReady(rootCfg);

		// Directly exercise advanceSuccession with a controllable host preflight (failing once, then revoking authority during preflight).
		const { advanceModelLadders } = await import("./ladder-runner.ts");
		const { advanceAllSuccessions } = await import("./succession.ts");
		const manifest = f.service.store.load(launch.task_id, f.cwd);
		await advanceModelLadders(manifest);
		assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]?.phase, "committed");

		let authValid = true;
		const makeDeps = (preflightFn: () => Promise<any>) => ({
			store: f.service.store,
			hostForManifest: () => ({
				backend: "herdr" as const,
				preflight: preflightFn,
				launchNode: async () => { throw new Error("must not launch"); },
				closeNode: async () => ({ outcome: "closed" as const }),
				sendWakeUp: async () => ({ outcome: "failed" as const, error: "unused" }),
				listNodes: async () => [],
			}),
			dispatcher: () => undefined,
			hostBackendOf: () => "herdr" as const,
			now: () => Date.now(),
			extensionDir: join(import.meta.dirname, ".."),
			env: { PATH: join(f.root, "bin"), HOME: f.home, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
			home: f.home,
			assertAuthority: () => { if (!authValid) throw new Error("Authority lost during preflight"); },
		});
		// Fail preflight -> does not throw, stays committed, records the error in cleanup_notes and succession record.
		await advanceAllSuccessions(makeDeps(async () => { throw new Error("Herdr busy"); }), manifest);
		const afterPreflightFail = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		assert.equal(afterPreflightFail.phase, "committed");
		assert.match(afterPreflightFail.error ?? "", /Herdr busy/);
		assert.ok(manifest.cleanup_notes?.some(n => /Herdr busy/.test(n)), "cleanup_notes must record preflight failure");
		// Lose authority during preflight -> reverts cleanly to committed, never launches.
		await assert.rejects(
			() => advanceAllSuccessions(makeDeps(async () => { authValid = false; return { workspace_id: "origin-workspace" }; }), manifest),
			/Authority lost during preflight/,
		);
		assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]?.phase, "committed");
	}

	// 2. Interrupted at fencing_original and launching: refused while a process is alive, clearable once stopped.
	for (const interruptedPhase of ["fencing_original", "launching"] as const) {
		const f = makeFactoryLadderFixture(t, ["climber"]);
		const pub = f.factory({
			action: "publish", name: `clear-${interruptedPhase}`, sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: `Clear ${interruptedPhase}`, project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: `cl-${interruptedPhase}`, brief: "cl" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err" });
		markExitedReady(rootCfg);

		const { advanceModelLadders } = await import("./ladder-runner.ts");
		await advanceModelLadders(f.service.store.load(launch.task_id, f.cwd));
		updateNodeSuccession(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id, 1, () => ({ phase: "fencing_original" }));
		if (interruptedPhase === "launching") {
			updateNodeSuccession(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id, 1, () => ({ phase: "launching" }));
		}
		// Advance transitions interrupted phase to uncertain with dead launch owner (no agent started).
		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]?.phase, "uncertain");

		// While root is alive, clearance must be refused.
		markAliveReady(rootCfg);
		const liveObs = f.service.settlementObservations(launch.task_id, f.cwd);
		assert.ok(liveObs.resume_risk.length > 0, `${interruptedPhase}: live root must block clearance`);
		markExitedReady(rootCfg);

		// Once every agent is stopped/absent, settlement stays unknown (no auto-settle) AND clearance succeeds!
		const stoppedObs = f.service.settlementObservations(launch.task_id, f.cwd);
		assert.equal(stoppedObs.execution_settlement.state, "unknown");
		assert.deepEqual(stoppedObs.resume_risk, []);
		const cleared = await f.factory({
			action: "clear_hold", factory_id: pub.factory_id, input_id: inp.input_id,
			attempt_id: launch.attempt_id, task_id: launch.task_id, authority: auth,
			confirm: async () => ({
				reason: "Manager crashed mid-succession",
				evidence: "All PIDs checked dead",
				acknowledged_unknown_effects: true,
			}),
		});
		assert.equal(cleared.cleared, true);
		assert.equal(f.factory({ action: "inspect", factory_id: pub.factory_id }).capacity.factory_slot, "free");
	}
});

test("r1 NB 6: isolated guard tests for pre-fence authority, pre-commit authority, and each settlement guard", async t => {
	const { advanceModelLadders } = await import("./ladder-runner.ts");
	const { advanceAllSuccessions } = await import("./succession.ts");
	const { writeLadderFinal } = await import("./ladder-state.ts");

	// Guard 1 & 2: authority check before commit (ladder-runner.ts) and before fencing (succession.ts step 2).
	{
		const f = makeFactoryLadderFixture(t, ["climber"]);
		const pub = f.factory({
			action: "publish", name: "guard-auth", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Guard auth", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ga-1", brief: "ga" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err" });
		markExitedReady(rootCfg);

		const manifest = f.service.store.load(launch.task_id, f.cwd);
		// Pre-commit authority check stops before writing a succession record.
		await assert.rejects(
			() => advanceModelLadders(manifest, { assertAuthority: () => { throw new Error("No commit auth"); } }),
			/No commit auth/,
		);
		assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id).length, 0);

		// Commit without authority check, then pre-fence authority check stops before transitioning to fencing_original.
		await advanceModelLadders(manifest);
		assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]?.phase, "committed");
		await assert.rejects(
			() => advanceAllSuccessions({
				store: f.service.store,
				hostForManifest: () => { throw new Error("must not call host"); },
				dispatcher: () => undefined,
				hostBackendOf: () => "herdr",
				now: () => Date.now(),
				assertAuthority: () => { throw new Error("No fence auth"); },
			}, manifest),
			/No fence auth/,
		);
		assert.equal(readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]?.phase, "committed");
	}

	// Guards 3–6: observeLadderSettlementAgents guards acting as sole blocker after ladder-final.json exists.
	{
		const f = makeFactoryLadderFixture(t, ["climber"]);
		const pub = f.factory({
			action: "publish", name: "guard-settle", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "Guard settle", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "gs-1", brief: "gs" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err" });
		markExitedReady(rootCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const succCfg = f.configs[1]!;
		const succRec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(succCfg.session_dir, `${succCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, succCfg.instance_id, succRec.successor_attempt_id, succRec));
		await w2.complete({ status: "success", summary: "ok", detail: "ok" });
		markExitedReady(succCfg);

		// Sanity: settled baseline once both finished and exited.
		assert.equal(f.service.settlementObservations(launch.task_id, f.cwd).execution_settlement.state, "settled");

		// Live launch owner alone blocks settlement and adds resume_risk.
		writeLaunchOwner(launch.manifest.session_dir, rootCfg.instance_id);
		const ownerObs = f.service.settlementObservations(launch.task_id, f.cwd);
		assert.equal(ownerObs.execution_settlement.state, "unsettled");
		assert.ok(ownerObs.resume_risk.some(r => r.includes("launch owner")));
		clearLaunchOwner(launch.manifest.session_dir, rootCfg.instance_id);

		// Live working successor alone after ladder-final.json blocks settlement and adds resume_risk.
		markAliveReady(succCfg);
		writeProgress(succCfg, succCfg.instance_id, "working");
		const liveSuccObs = f.service.settlementObservations(launch.task_id, f.cwd);
		assert.notEqual(liveSuccObs.execution_settlement.state, "settled");
		assert.ok(liveSuccObs.resume_risk.some(r => r.includes(succCfg.instance_id)));
		markExitedReady(succCfg);
		rmSync(join(succCfg.session_dir, `${succCfg.instance_id}.progress.json`), { force: true });

		// Missing ladder-final.json alone blocks settlement.
		const finalPath = ladderFinalPath(launch.manifest.session_dir, rootCfg.instance_id);
		const savedFinal = readJson<Parameters<typeof writeLadderFinal>[1]>(finalPath);
		rmSync(finalPath);
		const noFinalObs = f.service.settlementObservations(launch.task_id, f.cwd);
		assert.notEqual(noFinalObs.execution_settlement.state, "settled");
		assert.ok(noFinalObs.execution_settlement.reason.includes("ladder"));
		writeLadderFinal(launch.manifest.session_dir, savedFinal);

		// A non-terminal succession phase (committed) alone blocks settlement even with ladder-final.json present.
		const succPath = successionRecordPath(launch.manifest.session_dir, rootCfg.instance_id, 1);
		const savedSucc = readJson<Record<string, unknown>>(succPath);
		atomicJson(succPath, { ...savedSucc, phase: "committed" });
		const committedObs = f.service.settlementObservations(launch.task_id, f.cwd);
		assert.equal(committedObs.execution_settlement.state, "unsettled");
		assert.ok(committedObs.execution_settlement.reason.includes(succCfg.instance_id));

		// r2 NB 4: an uncertain succession alone (with ladder-final.json present and all agents exited/released)
		// keeps settlement unknown and names the uncertain successor in the reason without adding resume risk.
		atomicJson(succPath, { ...savedSucc, phase: "uncertain", error: "simulated uncertain" });
		const uncertainObs = f.service.settlementObservations(launch.task_id, f.cwd);
		assert.equal(uncertainObs.execution_settlement.state, "unknown");
		assert.ok(uncertainObs.execution_settlement.reason.includes(succCfg.instance_id), `expected ${succCfg.instance_id} in reason: ${uncertainObs.execution_settlement.reason}`);
		assert.deepEqual(uncertainObs.resume_risk, []);
		atomicJson(succPath, savedSucc);

		// Baseline restored.
		assert.equal(f.service.settlementObservations(launch.task_id, f.cwd).execution_settlement.state, "settled");
	}
});

test("r2 Blocking 1: three-try factory ladder ending in a crash releases every succession's ownership and settles (plain and review loop)", async t => {
	const ownState = (sessionDir: string, instId: string): string | undefined => {
		const p = ownershipPath(sessionDir, instId);
		return existsSync(p) ? readJson<{ state: string }>(p).state : undefined;
	};

	// Case A: plain node (builder2: cheap x2, strong x1) — failure, failure, crash.
	{
		const f = makeFactoryLadderFixture(t, ["builder2"]);
		const pub = f.factory({
			action: "publish", name: "ffc-plain", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "FFC plain", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [{ node_id: "build", persona: "builder2", write_paths: ["src/**"], sub_task: "Build" }],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ffc-p1", brief: "FFC plain" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err1" });
		markExitedReady(rootCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Cfg = f.configs[1]!;
		const s2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(s2Cfg.session_dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, s2Cfg.instance_id, s2Rec.successor_attempt_id, s2Rec));
		await w2.complete({ status: "failure", summary: "fail 2", detail: "err2" });
		markExitedReady(s2Cfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s3Cfg = f.configs[2]!;
		const s3Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[1]!;
		const w3 = workerFromConfig(t, join(s3Cfg.session_dir, `${s3Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w3.start();
		await w3.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, s2Cfg.instance_id, s3Cfg.instance_id, s3Rec.successor_attempt_id, s3Rec));
		// Try 3 crashes without completing.
		markExitedReady(s3Cfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.ok(existsSync(ladderFinalPath(launch.manifest.session_dir, rootCfg.instance_id)));
		assert.equal(ownState(launch.manifest.session_dir, rootCfg.instance_id), "released");
		assert.equal(ownState(launch.manifest.session_dir, s2Cfg.instance_id), "released");
		assert.equal(ownState(launch.manifest.session_dir, s3Cfg.instance_id), "released");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.settlement?.outcome, "failed");
	}

	// Case B: review loop (builder2: cheap x2, strong x1 + reviewer) — failure, failure, crash.
	{
		const f = makeFactoryLadderFixture(t, ["builder2", "reviewer"]);
		const pub = f.factory({
			action: "publish", name: "ffc-loop", sessionModel: SESSION_MODEL,
			draft: {
				topology: "chain", task: "FFC loop", project_cwd: f.cwd, coms_extension: f.coms,
				agents: [
					{ node_id: "build", persona: "builder2", write_paths: ["src/**"], sub_task: "Build" },
					{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" } },
				],
			},
		});
		const auth = createManagerAuthority();
		f.factory({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const inp = f.factory({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ffc-l1", brief: "FFC loop" });
		const launch = await f.factory({ action: "launch", factory_id: pub.factory_id, input_id: inp.input_id, authority: auth });
		const rootCfg = f.configs[0]!;
		const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "fail 1", detail: "err1" });
		markExitedReady(rootCfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s2Cfg = f.configs[2]!;
		const s2Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(s2Cfg.session_dir, `${s2Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
		await w2.start();
		await w2.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, rootCfg.instance_id, s2Cfg.instance_id, s2Rec.successor_attempt_id, s2Rec, s2Rec.successor_attempt_id));
		await w2.complete({ status: "failure", summary: "fail 2", detail: "err2" });
		markExitedReady(s2Cfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		const s3Cfg = f.configs[3]!;
		const s3Rec = readNodeSuccessions(launch.manifest.session_dir, launch.task_id, rootCfg.instance_id)[1]!;
		const w3 = workerFromConfig(t, join(s3Cfg.session_dir, `${s3Cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "strong-model" } });
		await w3.start();
		await w3.beforeStart(successionWake(launch.manifest.session_dir, launch.manifest.token, s2Cfg.instance_id, s3Cfg.instance_id, s3Rec.successor_attempt_id, s3Rec, s3Rec.successor_attempt_id));
		// Try 3 crashes without completing.
		markExitedReady(s3Cfg);

		await f.factory({ action: "advance_run", factory_id: pub.factory_id, authority: auth });
		assert.ok(existsSync(ladderFinalPath(launch.manifest.session_dir, rootCfg.instance_id)));
		assert.equal(ownState(launch.manifest.session_dir, rootCfg.instance_id), "released");
		assert.equal(ownState(launch.manifest.session_dir, s2Cfg.instance_id), "released");
		assert.equal(ownState(launch.manifest.session_dir, s3Cfg.instance_id), "released");
		const settled = await f.factory({ action: "settle_run", factory_id: pub.factory_id, authority: auth });
		assert.equal(settled.settled, true, settled.reason);
		assert.equal(settled.settlement?.outcome, "failed");
	}
});

test("r2 NB 3: Direct ladder run returns status normally during a Host preflight outage and retries when Host recovers", async t => {
	const f = makeFactoryLadderFixture(t, ["climber"]);
	let hostOutage = false;
	const { BootstrapService } = await import("./lifecycle.ts");
	const { createFakeHost } = {
		createFakeHost: () => ({
			backend: "herdr" as const,
			preflight: async () => {
				if (hostOutage) throw new Error("Herdr unavailable");
				return { workspace_id: "origin-workspace" };
			},
			launchNode: async () => { throw new Error("unexpected launch during outage"); },
			closeNode: async () => ({ outcome: "closed" as const }),
			sendWakeUp: async () => ({ outcome: "failed" as const, error: "unused" }),
			listNodes: async () => [],
		}),
	};
	const run = await f.service.generate({
		topology: "chain", task: "Direct outage", project_cwd: f.cwd, cleanup: "manual",
		agents: [{ node_id: "build", persona: "climber", write_paths: ["src/**"], sub_task: "Build" }],
	}, { provider: "test-provider", id: "strong-model" });
	const rootCfg = f.configs[0]!;
	const w1 = workerFromConfig(t, join(rootCfg.session_dir, `${rootCfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "cheap-model" } });
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "fail 1", detail: "err1" });
	markExitedReady(rootCfg);

	const { advanceModelLadders } = await import("./ladder-runner.ts");
	const { advanceAllSuccessions } = await import("./succession.ts");
	const manifest = f.service.store.load(run.task_id, f.cwd);
	await advanceModelLadders(manifest);
	hostOutage = true;
	await advanceAllSuccessions({
		store: f.service.store,
		hostForManifest: () => createFakeHost(),
		dispatcher: () => undefined,
		hostBackendOf: () => "herdr",
		now: () => Date.now(),
		extensionDir: join(import.meta.dirname, ".."),
		env: { PATH: join(f.root, "bin"), HOME: f.home, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		home: f.home,
	}, manifest);
	const duringOutage = readNodeSuccessions(run.session_dir, run.task_id, rootCfg.instance_id)[0]!;
	assert.equal(duringOutage.phase, "committed");
	assert.match(duringOutage.error ?? "", /Herdr unavailable/);
	assert.ok(manifest.cleanup_notes?.some(n => /Herdr unavailable/.test(n)));
	// Status still succeeds normally (read-only observation).
	const st = f.service.readPassiveStatus(run.task_id, f.cwd);
	assert.equal(st.agents[0]?.waiting_for_next_agent, true);
	// Once Host recovers, statusWithCleanup succeeds and launches the replacement agent.
	void BootstrapService;
	hostOutage = false;
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.configs.length, 2);
	assert.equal(f.configs[1]?.expected_model, "test-provider/strong-model");
});
