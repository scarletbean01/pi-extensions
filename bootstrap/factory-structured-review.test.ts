import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { openRequestDatabase } from "./factory-requests.ts";
import { handoffClaimPath, handoffId, handoffOfferPath, handoffRejectionsPath, inputDigest, parseHandoffOffer } from "./handoff.ts";
import { attemptKey, readFinalization, revisionReserved } from "./review-loop.ts";
import { atomicJson, parseCompletion, readJson, resultPath } from "./session-store.ts";
import { notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import { writeScopePath } from "./write-scope.ts";

const model = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

test("Factory publication accepts valid Agent Decision opt-in with custom Verdict and rejects invalid policies and findings collisions", t => {
	const f = serviceFixture(t, ["implementer", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordPath = join(f.root, "factory-coordination.sqlite");
	const open = () => factoryOperations(statePath, f.service, { coordinationPath: coordPath });
	const baseBuild = { node_id: "build", persona: "implementer", sub_task: "Build the feature" };

	// 1. Valid Agent Decision opt-in with custom Verdict field and values
	const customDraft = {
		topology: "graph" as const,
		task: "Factory structured review custom verdict",
		project_cwd: f.cwd,
		agents: [
			baseBuild,
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review the feature",
				decision: {
					field: "gate_outcome",
					approve: "ship",
					reject: "rework",
					on_reject: "build",
					max_revisions: 2,
					structured_review: true,
				},
			},
		],
	};
	const published = open()({ action: "publish", name: "sr-custom", draft: customDraft, sessionModel: model });
	assert.equal(published.current_version, "v1");
	const inspected = open()({ action: "inspect", factory_id: published.factory_id });
	const reviewDef = inspected.definition?.agents.find(a => a.node.node_id === "review");
	assert.equal(reviewDef?.decision?.structured_review, true);
	assert.equal(reviewDef?.decision?.field, "gate_outcome");
	assert.equal((inspected.node_policies?.review as { structured_review?: boolean } | undefined)?.structured_review, true);

	// 2. Rejects malformed opt-ins, unsupported node kinds, top-level placement, and reserved "findings" collisions
	for (const [label, badDraft, pattern] of [
		[
			"non-boolean structured_review",
			{
				...customDraft,
				agents: [
					baseBuild,
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						decision: { on_reject: "build", structured_review: "yes" as unknown as boolean },
					},
				],
			},
			/review.*structured_review must be a boolean/i,
		],
		[
			"command decision node",
			{
				...customDraft,
				agents: [
					baseBuild,
					{
						kind: "command" as const,
						node_id: "cmd-gate",
						depends_on: ["build"],
						command: process.execPath,
						args: ["-e", "process.exit(0)"],
						decision: { on_reject: "build", structured_review: true },
					},
				],
			},
			/cmd-gate.*structured_review is only supported on agent decision nodes/i,
		],
		[
			"top-level node structured_review",
			{
				...customDraft,
				agents: [
					{ ...baseBuild, structured_review: true } as unknown as typeof baseBuild,
					{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build" } },
				],
			},
			/build.*structured_review/i,
		],
		[
			"decision.field === findings",
			{
				...customDraft,
				agents: [
					baseBuild,
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						decision: { field: "findings", on_reject: "build", structured_review: true },
					},
				],
			},
			/review.*findings/i,
		],
		[
			"output_contract.required_fields includes findings",
			{
				...customDraft,
				agents: [
					baseBuild,
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						output_contract: {
							required_fields: ["verdict", "findings"],
							properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
						},
						decision: { on_reject: "build", structured_review: true },
					},
				],
			},
			/review.*findings/i,
		],
		[
			"output_contract.properties includes findings",
			{
				...customDraft,
				agents: [
					baseBuild,
					{
						node_id: "review",
						persona: "reviewer",
						depends_on: ["build"],
						sub_task: "Review",
						output_contract: {
							required_fields: ["verdict"],
							properties: {
								verdict: { type: "string", enum: ["approve", "changes_requested"] },
								findings: { type: "array" },
							},
						},
						decision: { on_reject: "build", structured_review: true },
					},
				],
			},
			/review.*findings/i,
		],
	] as const) {
		assert.throws(
			() => open()({ action: "publish", name: `bad-${label.replace(/[^a-z0-9]+/gi, "-")}`, draft: badDraft as never, sessionModel: model }),
			pattern,
			label,
		);
	}

	// 3. Existing non-opted-in definitions and Command decisions keep legacy behavior including "findings" key
	const legacyAgent = open()({
		action: "publish",
		name: "legacy-agent-findings",
		draft: {
			topology: "graph",
			task: "Legacy agent findings field",
			project_cwd: f.cwd,
			agents: [
				baseBuild,
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					sub_task: "Review",
					output_contract: {
						required_fields: ["findings"],
						properties: { findings: { type: "string", enum: ["ok", "bad"] } },
					},
					decision: { field: "findings", approve: "ok", reject: "bad", on_reject: "build" },
				},
			],
		},
		sessionModel: model,
	});
	const legacyInspected = open()({ action: "inspect", factory_id: legacyAgent.factory_id });
	assert.equal(legacyInspected.definition?.agents[1]?.decision?.structured_review, undefined);
	assert.equal((legacyInspected.node_policies?.review as { structured_review?: boolean } | undefined)?.structured_review, undefined);

	const commandDecision = open()({
		action: "publish",
		name: "command-decision-findings",
		draft: {
			topology: "graph",
			task: "Command decision with findings field",
			project_cwd: f.cwd,
			agents: [
				baseBuild,
				{
					kind: "command",
					node_id: "cmd-gate",
					depends_on: ["build"],
					command: process.execPath,
					args: ["-e", "process.exit(0)"],
					output_contract: {
						required_fields: ["findings"],
						properties: { findings: { type: "string", enum: ["ok", "bad"] } },
					},
					decision: { field: "findings", approve: "ok", reject: "bad", on_reject: "build", reject_exit_codes: [1] },
				},
			],
		},
		sessionModel: model,
	});
	assert.equal(commandDecision.current_version, "v1");
});

test("queued inputs retain bound structured_review policy across publication updates, revisions, and recovery; conflicting or missing bound evidence never falls back to current version", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "publisher"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordPath = join(f.root, "factory-coordination.sqlite");
	const open = () => factoryOperations(statePath, f.service, { coordinationPath: coordPath });
	const authority = createManagerAuthority({ pi_session_id: "mgr", pi_session_file: join(f.root, "mgr.jsonl") });

	const makeDraft = (structuredReview: boolean) => ({
		topology: "graph" as const,
		task: "Version binding test",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					max_revisions: 2,
					...(structuredReview ? { structured_review: true } : {}),
				},
			},
			{ node_id: "publish", persona: "publisher", depends_on: ["review"], sub_task: "Publish" },
		],
	});

	// 1. Queued input bound to v1 (structured_review: true) keeps policy after v2 opts OUT
	const fac = open()({ action: "publish", name: "sr-binding", draft: makeDraft(true), sessionModel: model });
	open()({ action: "resume", factory_id: fac.factory_id, authority });
	const subV1 = open()({ action: "submit", factory_id: fac.factory_id, reference: "in-v1", brief: "Queued under v1", authority });
	assert.equal(subV1.bound_version, "v1");

	const updated = open()({ action: "update", factory_id: fac.factory_id, draft: makeDraft(false), sessionModel: model, authority });
	assert.equal(updated.version, "v2");

	const launch1 = await open()({ action: "launch", factory_id: fac.factory_id, authority });
	assert.equal(launch1.bound_version, "v1");
	assert.equal(launch1.manifest.review_plan?.loops[0]?.structured_review, true);

	const startW = (taskId: string, node: string) => {
		const dir = join(f.cwd, ".pi", "agent-sessions", taskId);
		const cfgFile = readdirSync(dir).find(name => name.endsWith(`-${node}.config.json`))!;
		return workerFromConfig(t, join(dir, cfgFile), { model });
	};
	const build1 = startW(launch1.task_id, "build");
	const review1 = startW(launch1.task_id, "review");
	const publish1 = startW(launch1.task_id, "publish");
	await build1.start();
	await review1.start();
	await publish1.start();

	await build1.beforeStart();
	await build1.complete({ status: "success", summary: "Built v1", detail: "Initial" });
	await review1.beforeStart(notification(build1, review1));
	await review1.deliverFollowUps();

	// Missing findings must fail under bound v1 even though current v2 opted out
	const missingFindings = await review1.complete({
		status: "success",
		summary: "Missing findings",
		detail: "Should be rejected",
		outputs: { verdict: "approve" },
	});
	assert.equal(missingFindings.isError, true);
	assert.match(missingFindings.content[0].text, /outputs\.findings/);

	// Reject with blocker + advisory triggers revision attempt 2
	const rejectRes = await review1.complete({
		status: "success",
		summary: "Blocker found",
		detail: "Needs guard",
		outputs: {
			verdict: "changes_requested",
			findings: [
				{
					severity: "blocker",
					summary: "Missing guard",
					requirement: "AC1",
					evidence: "Guard absent",
					resolution: "Add guard",
				},
				{ severity: "advisory", summary: "Optional rename" },
			],
		},
	});
	assert.equal(rejectRes.isError, undefined);
	const buildRevStart = await build1.beforeStart(notification(review1, build1));
	await build1.deliverFollowUps();
	const buildRevPrompt = buildRevStart?.message?.content ?? "";
	assert.match(buildRevPrompt, /Required blockers \(1/);
	assert.match(buildRevPrompt, /Optional advisories \(1/);
	await build1.complete({ status: "success", summary: "Fixed", detail: "Added guard" });
	await review1.beforeStart(notification(build1, review1));
	await review1.deliverFollowUps();

	// Attempt 2 STILL enforces bound v1 structured_review: true
	const missingAttempt2 = await review1.complete({
		status: "success",
		summary: "Missing on attempt 2",
		detail: "Should fail",
		outputs: { verdict: "approve" },
	});
	assert.equal(missingAttempt2.isError, true);
	assert.match(missingAttempt2.content[0].text, /outputs\.findings/);

	// Valid advisory-only approval on attempt 2
	const approveRes = await review1.complete({
		status: "success",
		summary: "Approved attempt 2",
		detail: "Clean",
		outputs: { verdict: "approve", findings: [{ severity: "advisory", summary: "Polish later" }] },
	});
	assert.equal(approveRes.isError, undefined);

	// Conflicting bound policy evidence (index manifest stripped structured_review, while v1 has it) must refuse managed recovery without falling back to v2
	const indexManifestPath = join(f.service.store.indexRoot, `${launch1.task_id}.json`);
	const origIndexManifest = readFileSync(indexManifestPath);
	try {
		const tamperedIndex = readJson<{ review_plan: { loops: Array<{ structured_review?: boolean }> } }>(indexManifestPath);
		tamperedIndex.review_plan.loops[0].structured_review = false;
		atomicJson(indexManifestPath, tamperedIndex);
		let woke = 0;
		const inspectConflicting = await f.service.recover(launch1.task_id, { action: "inspect", agent: "publish" });
		const forwardAssessment = inspectConflicting.assessments.find(a => a.destination.node_id === "publish");
		assert.notEqual(forwardAssessment?.verdict, "retry_delivery");
		assert.equal(inspectConflicting.closed, undefined);
		assert.ok((inspectConflicting.record_errors?.length ?? 0) > 0);
		const refusedConflicting = await open()({
			action: "redeliver_handoff",
			factory_id: fac.factory_id,
			authority,
			agent: "publish",
			source: "review",
			senderSession: "mgr",
			wake: async () => { woke++; },
		});
		assert.match(refusedConflicting.refused ?? "", /bound definition|does not match/i);
		assert.equal(woke, 0);
	} finally {
		writeFileSync(indexManifestPath, origIndexManifest);
	}

	// Missing/corrupt bound v1 in factory_versions must fail closed and never fall back to v2
	const dbBytes = readFileSync(statePath);
	try {
		const db = openRequestDatabase(statePath);
		try { db.exec("UPDATE factory_versions SET definition = '{corrupt' WHERE version = 'v1'"); }
		finally { db.close(); }
		const inspectMissingBound = await f.service.recover(launch1.task_id, { action: "inspect", agent: "publish" });
		const forwardAssessment = inspectMissingBound.assessments.find(a => a.destination.node_id === "publish");
		assert.notEqual(forwardAssessment?.verdict, "retry_delivery");
		assert.match(inspectMissingBound.closed ?? "", /uncertain|corruption/i);
		assert.ok((inspectMissingBound.record_errors?.length ?? 0) > 0);
		let woke = 0;
		const refusedMissingBound = await open()({
			action: "redeliver_handoff",
			factory_id: fac.factory_id,
			authority,
			agent: "publish",
			source: "review",
			senderSession: "mgr",
			wake: async () => { woke++; },
		});
		assert.match(refusedMissingBound.refused ?? "", /v1|corrupt|uncertain|bound/i);
		assert.equal(woke, 0);
	} finally {
		writeFileSync(statePath, dbBytes);
	}

	// Intact v1 allows managed redelivery of unclaimed valid forward offer and completes
	let redeliveredPrompt = "";
	const redelivery = await open()({
		action: "redeliver_handoff",
		factory_id: fac.factory_id,
		authority,
		agent: "publish",
		source: "review",
		senderSession: "mgr",
		wake: async (_target, prompt) => { redeliveredPrompt = prompt; },
	});
	assert.equal(redelivery.delivery?.transport, "acknowledged");
	await publish1.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: { customType: "coms-inbound", details: { sender_session: "mgr" }, content: redeliveredPrompt },
	});
	await publish1.deliverFollowUps();
	await publish1.complete({ status: "success", summary: "Published", detail: "Done" });
	const settled1 = await open()({ action: "settle_run", factory_id: fac.factory_id, authority });
	assert.equal(settled1.settled, true, settled1.reason);

	// 2. Queued input bound to v2 (structured_review: false) keeps policy even after v3 opts IN
	const subV2 = open()({ action: "submit", factory_id: fac.factory_id, reference: "in-v2", brief: "Queued under v2", authority });
	assert.equal(subV2.bound_version, "v2");
	const v3 = open()({ action: "update", factory_id: fac.factory_id, draft: makeDraft(true), sessionModel: model, authority });
	assert.equal(v3.version, "v3");

	const launch2 = await open()({ action: "launch", factory_id: fac.factory_id, authority });
	assert.equal(launch2.bound_version, "v2");
	assert.equal(launch2.manifest.review_plan?.loops[0]?.structured_review, undefined);
	const build2 = startW(launch2.task_id, "build");
	const review2 = startW(launch2.task_id, "review");
	const publish2 = startW(launch2.task_id, "publish");
	await build2.start();
	await review2.start();
	await publish2.start();
	await build2.beforeStart();
	await build2.complete({ status: "success", summary: "Built v2", detail: "Done" });
	await review2.beforeStart(notification(build2, review2));
	await review2.deliverFollowUps();
	// No findings needed under v2 even though v3 is current
	const approvedNoFindings = await review2.complete({
		status: "success",
		summary: "Approved without findings",
		detail: "Legacy contract",
		outputs: { verdict: "approve" },
	});
	assert.equal(approvedNoFindings.isError, undefined);
	await publish2.beforeStart(notification(review2, publish2));
	await publish2.deliverFollowUps();
	await publish2.complete({ status: "success", summary: "Published v2", detail: "Done" });
	const settled2 = await open()({ action: "settle_run", factory_id: fac.factory_id, authority });
	assert.equal(settled2.settled, true, settled2.reason);
});

const BLOCKER = {
	severity: "blocker" as const,
	summary: "Null token crashes verifyToken",
	requirement: "AC2: reject null/empty tokens cleanly",
	evidence: "verifyToken dereferences token.exp without null check",
	resolution: "Return invalid-token error when token is null or empty",
	file: "src/token.ts",
	line: 18,
};

async function launchStructuredInterventionFactory(
	t: test.TestContext,
	options: {
		requireRoute?: boolean;
		maxRevisions?: number;
		maxTotalAttempts?: number;
		lanes?: { contained?: string[]; closed?: string[] };
		reviewRequiredChecks?: string[];
		withPublish?: boolean;
		writeScopeMode?: "blocking" | "warning_only";
	} = {},
) {
	const f = serviceFixture(t, ["implementer", "reviewer", "publisher"]);
	if (options.lanes) {
		mkdirSync(join(f.cwd, ".pi"), { recursive: true });
		writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({ lanes: options.lanes }));
	}
	const statePath = join(f.root, "factories.sqlite");
	const coordPath = join(f.root, "factory-coordination.sqlite");
	const open = () => factoryOperations(statePath, f.service, { coordinationPath: coordPath });
	const authority = createManagerAuthority({ pi_session_id: "mgr", pi_session_file: join(f.root, "mgr.jsonl") });
	const draft = {
		topology: "graph" as const,
		task: "Factory structured review intervention",
		project_cwd: f.cwd,
		...(options.writeScopeMode ? { write_scope_mode: options.writeScopeMode } : {}),
		...(options.maxTotalAttempts !== undefined ? { max_total_attempts: options.maxTotalAttempts } : {}),
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				...(options.writeScopeMode ? { write_paths: ["review/**"] } : {}),
				...(options.reviewRequiredChecks ? { required_checks: options.reviewRequiredChecks } : {}),
				decision: {
					field: "decision",
					approve: "ship_it",
					reject: "make_changes",
					on_reject: "build",
					max_revisions: options.maxRevisions ?? 2,
					structured_review: true,
				},
				intervention: {
					choices: [
						{ choice_id: "ship", label: "Ship it", route: "approve" as const },
						{ choice_id: "revise", label: "Request revision", route: "reject" as const },
						{ choice_id: "clarify", label: "Clarify" },
					],
					...(options.requireRoute ? { require_route: true } : {}),
				},
			},
			...(options.withPublish === false ? [] : [{ node_id: "publish", persona: "publisher", depends_on: ["review"], sub_task: "Publish" }]),
		],
	};
	const factory = open()({ action: "publish", name: "sr-intervention", draft, sessionModel: model });
	open()({ action: "resume", factory_id: factory.factory_id, authority });
	open()({ action: "submit", factory_id: factory.factory_id, reference: "first", brief: "Implement feature", authority });
	const run = await open()({ action: "launch", factory_id: factory.factory_id, authority });
	const startW = (node: string) => {
		const dir = join(f.cwd, ".pi", "agent-sessions", run.task_id);
		const cfgFile = readdirSync(dir).find(name => name.endsWith(`-${node}.config.json`))!;
		return workerFromConfig(t, join(dir, cfgFile), { model });
	};
	const savedRequests = () => open()({ action: "requests", factory_id: factory.factory_id });
	const pendingRequest = async () => {
		for (let i = 0; i < 100; i++) {
			const found = savedRequests().find(r => r.state === "pending");
			if (found) return found;
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		throw new Error("no pending request appeared");
	};
	const respond = (request_id: string, response: unknown) =>
		open()({ action: "respond_request", factory_id: factory.factory_id, request_id, response, authority });
	return { f, statePath, open, authority, factory, run, startW, savedRequests, pendingRequest, respond };
}

test("a managed required-route Decision still settles a proven blocking Write scope violation", async t => {
	const fx = await launchStructuredInterventionFactory(t, { requireRoute: true, writeScopeMode: "blocking" });
	const build = fx.startW("build");
	const review = fx.startW("review");
	const publish = fx.startW("publish");
	await build.start();
	await review.start();
	await publish.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "Built", detail: "Done" });
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();
	mkdirSync(join(fx.f.cwd, "outside"), { recursive: true });
	writeFileSync(join(fx.f.cwd, "outside/secret.env"), "secret\n");

	const completed = await review.complete({
		status: "success", summary: "Proposed approval without route", detail: "Attempted approval",
		outputs: { decision: "ship_it", findings: [] },
	});
	assert.equal(completed.isError, undefined, "scope failure must settle instead of being intercepted by the missing-route check");

	const reviewKey = attemptKey(fx.run.manifest.review_plan, review.config.instance_id, 1);
	const completion = JSON.parse(readFileSync(resultPath(fx.run.manifest.session_dir, reviewKey), "utf8"));
	assert.equal(completion.result.status, "failure");
	assert.equal(completion.handoff_suppression, "write_scope");
	assert.equal(Object.hasOwn(completion.result.outputs ?? {}, "decision"), false);
	assert.equal(revisionReserved(fx.run.manifest.session_dir, fx.run.task_id, fx.run.manifest.review_plan.loops[0], 2), false);
	assert.equal(review.sent.some(call => call.name === "coms_send" && call.params.target === `session-${publish.config.instance_id}`), false);
	assert.equal(existsSync(handoffOfferPath(fx.run.manifest.session_dir, attemptKey(fx.run.manifest.review_plan, publish.config.instance_id, 1), review.config.instance_id)), false);
	assert.ok(readFinalization(fx.run.manifest.session_dir, fx.run.task_id, fx.run.manifest.review_plan.loops[0], review.config.instance_id));
	const scope = JSON.parse(readFileSync(writeScopePath(fx.run.manifest.session_dir, reviewKey), "utf8"));
	assert.equal(scope.node_id, "review");
	assert.equal(scope.attempt_id, reviewKey);
	assert.deepEqual(scope.assessment.violations, ["outside/secret.env"]);
	assert.deepEqual(scope.assessment.allowed_paths, ["review/**"]);
	assert.equal(readFileSync(join(fx.f.cwd, "outside/secret.env"), "utf8"), "secret\n");
	await publish.beforeStart();
	assert.equal(fx.f.service.status(fx.run.task_id, fx.f.cwd).agents.find(agent => agent.node_id === "publish")?.execution, "blocked");
});

test("human approval does not override a recorded blocker; reviewer can fail without a Verdict on irreconcilable conflict", async t => {
	const fx = await launchStructuredInterventionFactory(t);
	const build = fx.startW("build");
	const review = fx.startW("review");
	await build.start();
	await review.start();
	await build.beforeStart();
	await build.complete({ status: "success", summary: "Built", detail: "Done" });
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();

	const waiting = review.requestDirection({
		question: "Approve or revise?",
		reason: "Check human gate",
		choices: ["ship", "revise"],
	});
	const req = await fx.pendingRequest();
	fx.respond(req.request_id, { kind: "choice", choice_id: "ship" });
	const dirResult = await waiting;
	assert.match(dirResult.content[0].text, /binds this attempt to decision = "ship_it"/);

	// Human approval cannot override a recorded blocker finding
	const blockedApproval = await review.complete({
		status: "success",
		summary: "Found blocker despite approval choice",
		detail: "Blocker present",
		outputs: { findings: [BLOCKER] },
	});
	assert.equal(blockedApproval.isError, true);
	assert.match(blockedApproval.content[0].text, /blocker/i);
	assert.equal(review.sent.length, 0);
	assert.deepEqual(fx.savedRequests()[0].verdict, { state: "not_recorded" });
	assert.equal(existsSync(join(fx.run.manifest.session_dir, `${review.config.instance_id}.2.revision.json`)), false);
	assert.equal(existsSync(resultPath(fx.run.manifest.session_dir, attemptKey(fx.run.manifest.review_plan, review.config.instance_id, 1))), false);

	// Reviewer cannot override the bound human approval by manually supplying reject
	const conflictingReject = await review.complete({
		status: "success",
		summary: "Try reject",
		detail: "Blocker",
		outputs: { decision: "make_changes", findings: [BLOCKER] },
	});
	assert.equal(conflictingReject.isError, true);
	assert.match(conflictingReject.content[0].text, /Verdict conflicts/);

	// Reviewer who cannot reconcile the binding with findings reports failure without a Verdict
	const failedConflict = await review.complete({
		status: "failure",
		summary: "Cannot reconcile human approval with unresolved blocker",
		detail: "Blocker prevents approval",
		direction_conflict: "Human bound approve, but unresolved blocker remains",
	});
	assert.equal(failedConflict.isError, undefined, failedConflict.content[0]?.text);
	assert.equal(review.sent.length, 0);
	assert.deepEqual(fx.savedRequests()[0].verdict, { state: "not_applicable" });
	const st = fx.f.service.status(fx.run.task_id, fx.cwd);
	assert.equal(st.agents.find(a => a.node_id === "review")?.execution, "failed");
});

test("human rejection cannot route bare without a blocker, routes with independent or guidance-derived blocker, and allows failure without Verdict", async t => {
	// 1. Bare human rejection fails without routing; same attempt later routes when reviewer supplies independent blocker
	const fx1 = await launchStructuredInterventionFactory(t, { requireRoute: true });
	const build1 = fx1.startW("build");
	const review1 = fx1.startW("review");
	const publish1 = fx1.startW("publish");
	await build1.start();
	await review1.start();
	await publish1.start();
	await build1.beforeStart();
	await build1.complete({ status: "success", summary: "Built v1", detail: "Initial" });
	await review1.beforeStart(notification(build1, review1));
	await review1.deliverFollowUps();

	const wait1 = review1.requestDirection({ question: "Route?", reason: "Decision", choices: ["ship", "revise"] });
	const req1 = await fx1.pendingRequest();
	fx1.respond(req1.request_id, { kind: "choice", choice_id: "revise" });
	await wait1;

	// Bare rejection with empty or advisory-only findings cannot route and spends no revision
	for (const findings of [[], [{ severity: "advisory", summary: "Rename local variable" }]]) {
		const bareReject = await review1.complete({
			status: "success",
			summary: "No blocker",
			detail: "Only bare choice",
			outputs: { findings },
		});
		assert.equal(bareReject.isError, true);
		assert.match(bareReject.content[0].text, /blocker/i);
		assert.equal(review1.sent.length, 0);
		assert.deepEqual(fx1.savedRequests()[0].verdict, { state: "not_recorded" });
		assert.equal(existsSync(join(fx1.run.manifest.session_dir, `${review1.config.instance_id}.2.revision.json`)), false);
	}

	// Same attempt supplies an independently supported valid blocker -> routes revision once
	const independentReject = await review1.complete({
		status: "success",
		summary: "Independent blocker found",
		detail: "Found real defect",
		outputs: { findings: [BLOCKER] },
	});
	assert.equal(independentReject.isError, undefined, independentReject.content[0]?.text);
	assert.deepEqual(fx1.savedRequests()[0].verdict, { state: "recorded", value: "make_changes" });
	assert.deepEqual(fx1.savedRequests()[0].admissions, [{ node_id: "build", kind: "revision", state: "not_admitted" }]);

	await build1.beforeStart(notification(review1, build1));
	await build1.deliverFollowUps();
	await build1.complete({ status: "success", summary: "Fixed v2", detail: "Guarded null token" });
	await review1.beforeStart(notification(build1, review1));
	await review1.deliverFollowUps();

	// 2. Attempt 2: human rejection with actionable in-scope guidance turned into a valid blocker routes cleanly
	const wait2 = review1.requestDirection({ question: "Attempt 2 route?", reason: "Needs check", choices: ["ship", "revise"] });
	const req2 = await fx1.pendingRequest();
	fx1.respond(req2.request_id, {
		kind: "choice",
		choice_id: "revise",
		guidance: "Add explicit test for empty string token per AC2",
	});
	const dir2 = await wait2;
	assert.match(dir2.content[0].text, /Add explicit test for empty string token/);

	const guidanceReject = await review1.complete({
		status: "success",
		summary: "Missing AC2 boundary test",
		detail: "Human guidance turned into blocker",
		outputs: {
			findings: [{
				severity: "blocker",
				summary: "Empty string token is untested",
				requirement: "AC2: reject null/empty tokens cleanly",
				evidence: "Test suite covers null token only, not empty string",
				resolution: "Add unit test asserting empty string token is rejected",
			}],
		},
	});
	assert.equal(guidanceReject.isError, undefined, guidanceReject.content[0]?.text);
	await build1.beforeStart(notification(review1, build1));
	await build1.deliverFollowUps();
	const readRev2 = await build1.readInput({ kind: "result", node_id: "review", attempt_id: req2.node_attempt_id });
	assert.match(readRev2.content[0].text, /Human revision guidance/);
	assert.match(readRev2.content[0].text, /Reviewer detail:/);
	assert.doesNotMatch(readRev2.content[0].text, /Review findings:/);
	assert.match(readRev2.content[0].text, /Empty string token is untested/);

	// 3. Separate run: bare rejection with no blocker from either source can report failure without a Verdict
	const fx2 = await launchStructuredInterventionFactory(t, { requireRoute: true, withPublish: false });
	const build2 = fx2.startW("build");
	const review2 = fx2.startW("review");
	await build2.start();
	await review2.start();
	await build2.beforeStart();
	await build2.complete({ status: "success", summary: "Built", detail: "Clean" });
	await review2.beforeStart(notification(build2, review2));
	await review2.deliverFollowUps();
	const waitBare = review2.requestDirection({ question: "Route?", reason: "Check", choices: ["ship", "revise"] });
	const reqBare = await fx2.pendingRequest();
	fx2.respond(reqBare.request_id, { kind: "choice", choice_id: "revise" });
	await waitBare;
	const failNoVerdict = await review2.complete({
		status: "failure",
		summary: "Cannot substantiate bare human rejection",
		detail: "No acceptance criterion violated and no actionable guidance",
	});
	assert.equal(failNoVerdict.isError, undefined, failNoVerdict.content[0]?.text);
	assert.deepEqual(fx2.savedRequests()[0].verdict, { state: "not_applicable" });
	assert.equal(existsSync(join(fx2.run.manifest.session_dir, `${review2.config.instance_id}.2.revision.json`)), false);
});

test("advisory-only Factory approval honors verification and closed Risk lane human approval, invalid findings spend nothing, and exhausted budget starts no partial revision", async t => {
	// 1. Advisory-only approval honors required_checks + closed Risk lane human approval
	const fx = await launchStructuredInterventionFactory(t, {
		lanes: { contained: ["docs/**"], closed: ["auth/**"] },
		reviewRequiredChecks: ["tests"],
	});
	mkdirSync(join(fx.f.cwd, "auth"), { recursive: true });
	writeFileSync(join(fx.f.cwd, "auth", "login.ts"), "export const v = 1;\n");
	const build = fx.startW("build");
	const review = fx.startW("review");
	const publish = fx.startW("publish");
	await build.start();
	await review.start();
	await publish.start();

	await build.beforeStart();
	writeFileSync(join(fx.f.cwd, "auth", "login.ts"), "export const v = 2;\n");
	await build.complete({ status: "success", summary: "Updated auth", detail: "Changed auth/login.ts" });
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();

	// Missing required check blocks advisory-only approval without saving verdict or offer
	const missingCheck = await review.complete({
		status: "success",
		summary: "Advisory approval",
		detail: "Note",
		outputs: { decision: "ship_it", findings: [{ severity: "advisory", summary: "Optional comment" }] },
	});
	assert.equal(missingCheck.isError, true);
	assert.match(missingCheck.content[0].text, /missing.*check.*tests/i);
	assert.equal(review.sent.length, 0);

	// Passing check still blocks on closed Risk lane without recorded human approval choice
	await review.verify({ action: "start", check_id: "tests" });
	await review.verify({ action: "finish", check_id: "tests", result: "pass" });
	const missingHumanApproval = await review.complete({
		status: "success",
		summary: "Advisory approval",
		detail: "Note",
		outputs: { decision: "ship_it", findings: [{ severity: "advisory", summary: "Optional comment" }] },
	});
	assert.equal(missingHumanApproval.isError, true);
	assert.match(missingHumanApproval.content[0].text, /closed risk lane/i);
	assert.equal(review.sent.length, 0);
	assert.equal(existsSync(resultPath(fx.run.manifest.session_dir, attemptKey(fx.run.manifest.review_plan, review.config.instance_id, 1))), false);

	// Human approves closed lane -> advisory-only approval succeeds and forwards to publish
	const waitApprove = review.requestDirection({ question: "Approve auth edit?", reason: "Closed lane", choices: ["ship", "revise"] });
	const reqApprove = await fx.pendingRequest();
	fx.respond(reqApprove.request_id, { kind: "choice", choice_id: "ship" });
	await waitApprove;
	const approvedClosed = await review.complete({
		status: "success",
		summary: "Approved closed lane with advisory",
		detail: "Checks passed and human approved",
		outputs: { findings: [{ severity: "advisory", summary: "Optional comment" }] },
	});
	assert.equal(approvedClosed.isError, undefined, approvedClosed.content[0]?.text);
	await publish.beforeStart(notification(review, publish));
	await publish.deliverFollowUps();
	await publish.complete({ status: "success", summary: "Published", detail: "Done" });
	const settled = await fx.open()({ action: "settle_run", factory_id: fx.factory.factory_id, authority: fx.authority });
	assert.equal(settled.settled, true, settled.reason);

	// 2. Valid rejection at exhausted capacity (max_total_attempts = 3: 2 used, 1 left < 2-node loop body) starts no partial revision
	const fxEx = await launchStructuredInterventionFactory(t, { maxRevisions: 2, maxTotalAttempts: 3, withPublish: false });
	const buildEx = fxEx.startW("build");
	const reviewEx = fxEx.startW("review");
	await buildEx.start();
	await reviewEx.start();
	await buildEx.beforeStart();
	await buildEx.complete({ status: "success", summary: "Built", detail: "Initial" });
	await reviewEx.beforeStart(notification(buildEx, reviewEx));
	await reviewEx.deliverFollowUps();

	const waitEx = reviewEx.requestDirection({ question: "Route?", reason: "Has blocker", choices: ["ship", "revise"] });
	const reqEx = await fxEx.pendingRequest();
	fxEx.respond(reqEx.request_id, { kind: "choice", choice_id: "revise" });
	await waitEx;

	const rejectedAtBudget = await reviewEx.complete({
		status: "success",
		summary: "Valid blocker at exhausted budget",
		detail: "Cannot fit 2-node revision in 1 remaining attempt",
		outputs: { findings: [BLOCKER] },
	});
	assert.equal(rejectedAtBudget.isError, undefined, rejectedAtBudget.content[0]?.text);
	assert.equal(reviewEx.sent.length, 0);
	const buildAttempt2 = attemptKey(fxEx.run.manifest.review_plan, buildEx.config.instance_id, 2);
	assert.equal(existsSync(join(fxEx.run.manifest.session_dir, `${reviewEx.config.instance_id}.2.revision.json`)), false);
	assert.equal(existsSync(handoffOfferPath(fxEx.run.manifest.session_dir, buildAttempt2, reviewEx.config.instance_id)), false);
	assert.equal(existsSync(handoffClaimPath(fxEx.run.manifest.session_dir, buildAttempt2, reviewEx.config.instance_id)), false);
	assert.equal(existsSync(resultPath(fxEx.run.manifest.session_dir, buildAttempt2)), false);
	const escalation = fxEx.savedRequests().find(r => r.exhaustion);
	assert.ok(escalation);
	assert.deepEqual(escalation.exhaustion, { blocked_by: "run_budget", on_exhausted: "needs_attention" });
});

test("managed recovery refuses invalid saved findings on unclaimed offers even with matching digests and never replays or undoes claimed handoffs", async t => {
	// 1. Feedback edge: unclaimed offer with missing findings and matching digest/handoff_id
	const fx1 = await launchStructuredInterventionFactory(t);
	const build1 = fx1.startW("build");
	const review1 = fx1.startW("review");
	await build1.start();
	await review1.start();
	await build1.beforeStart();
	await build1.complete({ status: "success", summary: "Built", detail: "Initial" });
	await review1.beforeStart(notification(build1, review1));
	await review1.deliverFollowUps();
	await review1.complete({
		status: "success",
		summary: "Rejected with blocker",
		detail: "Needs fix",
		outputs: { decision: "make_changes", findings: [BLOCKER] },
	});

	const dir1 = fx1.run.manifest.session_dir;
	const plan1 = fx1.run.manifest.review_plan!;
	const rev1Attempt1 = attemptKey(plan1, review1.config.instance_id, 1);
	const rev1ResultFile = resultPath(dir1, rev1Attempt1);
	const origRev1 = parseCompletion(readJson<unknown>(rev1ResultFile), { instance_id: review1.config.instance_id, attempt_id: rev1Attempt1 });
	const tamperedRev1 = { ...origRev1, result: { ...origRev1.result, outputs: { decision: "make_changes" } } };
	writeFileSync(rev1ResultFile, JSON.stringify(tamperedRev1, null, 2));

	const build1Attempt2 = attemptKey(plan1, build1.config.instance_id, 2);
	const fbOfferFile = handoffOfferPath(dir1, build1Attempt2, review1.config.instance_id);
	const origFbOffer = parseHandoffOffer(readJson<unknown>(fbOfferFile));
	const fbDigest = inputDigest(tamperedRev1.result);
	const fbHandoffId = handoffId({
		run_id: fx1.run.task_id,
		source_attempt_id: rev1Attempt1,
		destination_node_id: build1.config.node_id,
		destination_attempt_id: build1Attempt2,
		input_digest: fbDigest,
	});
	writeFileSync(fbOfferFile, JSON.stringify({ ...origFbOffer, input_digest: fbDigest, handoff_id: fbHandoffId }, null, 2));

	let woke = 0;
	const inspectFb = await fx1.f.service.recover(fx1.run.task_id, { action: "inspect", agent: "build" });
	assert.equal(inspectFb.assessments.find(a => a.destination.attempt_id === build1Attempt2)?.verdict, "needs_attention");
	const redeliverFb = await fx1.open()({
		action: "redeliver_handoff",
		factory_id: fx1.factory.factory_id,
		authority: fx1.authority,
		agent: "build",
		source: "review",
		senderSession: "mgr",
		wake: async () => { woke++; },
	});
	assert.match(redeliverFb.refused ?? "", /findings|structured review/i);
	assert.equal(woke, 0);

	// Destination refuses to accept the unclaimed feedback offer even with matching digest/handoff_id
	const origFbNotif = notification(review1, build1);
	await build1.beforeStart({
		...origFbNotif,
		message: {
			...origFbNotif.message,
			content: String(origFbNotif.message.content)
				.replaceAll(origFbOffer.handoff_id, fbHandoffId)
				.replaceAll(origFbOffer.input_digest, fbDigest),
		},
	});
	assert.equal(existsSync(handoffClaimPath(dir1, build1Attempt2, review1.config.instance_id)), false);
	assert.match(JSON.stringify(readJson(handoffRejectionsPath(dir1, build1Attempt2, review1.config.instance_id))), /findings|structured review/i);

	// 2. Forward edge: unclaimed offer with blocker on approve and matching digest/handoff_id
	const fx2 = await launchStructuredInterventionFactory(t);
	const build2 = fx2.startW("build");
	const review2 = fx2.startW("review");
	const publish2 = fx2.startW("publish");
	await build2.start();
	await review2.start();
	await publish2.start();
	await build2.beforeStart();
	await build2.complete({ status: "success", summary: "Built", detail: "Clean" });
	await review2.beforeStart(notification(build2, review2));
	await review2.deliverFollowUps();
	await review2.complete({
		status: "success",
		summary: "Approved with advisory",
		detail: "Minor note",
		outputs: { decision: "ship_it", findings: [{ severity: "advisory", summary: "Rename helper" }] },
	});

	const dir2 = fx2.run.manifest.session_dir;
	const plan2 = fx2.run.manifest.review_plan!;
	const rev2Attempt1 = attemptKey(plan2, review2.config.instance_id, 1);
	const rev2ResultFile = resultPath(dir2, rev2Attempt1);
	const origRev2 = parseCompletion(readJson<unknown>(rev2ResultFile), { instance_id: review2.config.instance_id, attempt_id: rev2Attempt1 });
	const badFwd = { ...origRev2, result: { ...origRev2.result, outputs: { decision: "ship_it", findings: [BLOCKER] } } };
	writeFileSync(rev2ResultFile, JSON.stringify(badFwd, null, 2));

	const pub2Attempt1 = publish2.config.attempt_id!;
	const fwdOfferFile = handoffOfferPath(dir2, pub2Attempt1, review2.config.instance_id);
	const origFwdOffer = parseHandoffOffer(readJson<unknown>(fwdOfferFile));
	const fwdDigest = inputDigest(badFwd.result);
	const fwdHandoffId = handoffId({
		run_id: fx2.run.task_id,
		source_attempt_id: rev2Attempt1,
		destination_node_id: publish2.config.node_id,
		destination_attempt_id: pub2Attempt1,
		input_digest: fwdDigest,
	});
	writeFileSync(fwdOfferFile, JSON.stringify({ ...origFwdOffer, input_digest: fwdDigest, handoff_id: fwdHandoffId }, null, 2));

	const inspectFwd = await fx2.f.service.recover(fx2.run.task_id, { action: "inspect", agent: "publish" });
	assert.equal(inspectFwd.assessments.find(a => a.destination.node_id === "publish")?.verdict, "needs_attention");
	const redeliverFwd = await fx2.open()({
		action: "redeliver_handoff",
		factory_id: fx2.factory.factory_id,
		authority: fx2.authority,
		agent: "publish",
		source: "review",
		senderSession: "mgr",
		wake: async () => { woke++; },
	});
	assert.match(redeliverFwd.refused ?? "", /blocker|structured review/i);
	assert.equal(woke, 0);

	const origFwdNotif = notification(review2, publish2);
	await publish2.beforeStart({
		...origFwdNotif,
		message: {
			...origFwdNotif.message,
			content: String(origFwdNotif.message.content)
				.replaceAll(origFwdOffer.handoff_id, fwdHandoffId)
				.replaceAll(origFwdOffer.input_digest, fwdDigest),
		},
	});
	assert.equal(existsSync(handoffClaimPath(dir2, pub2Attempt1, review2.config.instance_id)), false);
	assert.match(JSON.stringify(readJson(handoffRejectionsPath(dir2, pub2Attempt1, review2.config.instance_id))), /blocker|structured review/i);

	// 3. Claimed Handoff is never replayed or undone by managed recovery
	const fx3 = await launchStructuredInterventionFactory(t);
	const build3 = fx3.startW("build");
	const review3 = fx3.startW("review");
	const publish3 = fx3.startW("publish");
	await build3.start();
	await review3.start();
	await publish3.start();
	await build3.beforeStart();
	await build3.complete({ status: "success", summary: "Built v1", detail: "Initial" });
	await review3.beforeStart(notification(build3, review3));
	await review3.deliverFollowUps();
	await review3.complete({
		status: "success",
		summary: "Rejected v1",
		detail: "Blocker",
		outputs: { decision: "make_changes", findings: [BLOCKER] },
	});
	await build3.beforeStart(notification(review3, build3));
	await build3.deliverFollowUps();
	const build3Attempt2 = attemptKey(fx3.run.manifest.review_plan, build3.config.instance_id, 2);
	const claimedFbPath = handoffClaimPath(fx3.run.manifest.session_dir, build3Attempt2, review3.config.instance_id);
	assert.equal(existsSync(claimedFbPath), true);
	const claimedFbBytes = readFileSync(claimedFbPath);

	const redeliverClaimedFb = await fx3.open()({
		action: "redeliver_handoff",
		factory_id: fx3.factory.factory_id,
		authority: fx3.authority,
		agent: "build",
		source: "review",
		senderSession: "mgr",
		wake: async () => { woke++; },
	});
	assert.ok(redeliverClaimedFb.refused);
	assert.equal(woke, 0);
	assert.deepEqual(readFileSync(claimedFbPath), claimedFbBytes);

	await build3.complete({ status: "success", summary: "Fixed v2", detail: "Fixed" });
	await review3.beforeStart(notification(build3, review3));
	await review3.deliverFollowUps();
	await review3.complete({
		status: "success",
		summary: "Approved v2",
		detail: "Clean",
		outputs: { decision: "ship_it", findings: [{ severity: "advisory", summary: "Minor polish" }] },
	});
	await publish3.beforeStart(notification(review3, publish3));
	await publish3.deliverFollowUps();
	const claimedFwdPath = handoffClaimPath(fx3.run.manifest.session_dir, publish3.config.attempt_id!, review3.config.instance_id);
	assert.equal(existsSync(claimedFwdPath), true);
	const claimedFwdBytes = readFileSync(claimedFwdPath);

	const redeliverClaimedFwd = await fx3.open()({
		action: "redeliver_handoff",
		factory_id: fx3.factory.factory_id,
		authority: fx3.authority,
		agent: "publish",
		source: "review",
		senderSession: "mgr",
		wake: async () => { woke++; },
	});
	assert.ok(redeliverClaimedFwd.refused);
	assert.equal(woke, 0);
	assert.deepEqual(readFileSync(claimedFwdPath), claimedFwdBytes);

	await publish3.complete({ status: "success", summary: "Published", detail: "Done" });
	const report3 = fx3.f.service.readOnlyReport(fx3.run.task_id, fx3.cwd);
	const reviewEntry = report3.results.find(r => r.node_id === "review");
	assert.equal(reviewEntry?.review_history?.attempts.length, 2);
	assert.equal(reviewEntry?.review_history?.attempts[0]?.findings?.[0]?.severity, "blocker");
	assert.equal(reviewEntry?.review_history?.attempts[1]?.findings?.[0]?.severity, "advisory");
	const settled3 = await fx3.open()({ action: "settle_run", factory_id: fx3.factory.factory_id, authority: fx3.authority });
	assert.equal(settled3.settled, true, settled3.reason);

	// 4. Source config/manifest structured_review mismatch surfaces symmetrically in inspectRun and retryDelivery
	const fx4 = await launchStructuredInterventionFactory(t);
	const build4 = fx4.startW("build");
	const review4 = fx4.startW("review");
	const publish4 = fx4.startW("publish");
	await build4.start();
	await review4.start();
	await publish4.start();
	await build4.beforeStart();
	await build4.complete({ status: "success", summary: "Built v1", detail: "Initial" });
	await review4.beforeStart(notification(build4, review4));
	await review4.deliverFollowUps();
	await review4.complete({
		status: "success",
		summary: "Approved v1",
		detail: "Clean",
		outputs: { decision: "ship_it", findings: [] },
	});
	const rev4CfgPath = join(fx4.run.manifest.session_dir, `${review4.config.instance_id}.config.json`);
	const rev4Cfg = readJson<{ review_plan: { loops: Array<{ structured_review?: boolean }> } }>(rev4CfgPath);
	rev4Cfg.review_plan.loops[0].structured_review = false;
	atomicJson(rev4CfgPath, rev4Cfg);

	const inspectSrcConflict = await fx4.f.service.recover(fx4.run.task_id, { action: "inspect", agent: "publish" });
	assert.equal(inspectSrcConflict.assessments[0]?.stage, "incompatible_plan");
	assert.equal(inspectSrcConflict.assessments[0]?.verdict, "needs_attention");
	const redeliverSrcConflict = await fx4.open()({
		action: "redeliver_handoff",
		factory_id: fx4.factory.factory_id,
		authority: fx4.authority,
		agent: "publish",
		source: "review",
		senderSession: "mgr",
		wake: async () => { woke++; },
	});
	assert.match(redeliverSrcConflict.refused ?? "", /conflicts with the bound review policy/i);
	assert.equal(woke, 0);
});

test("Factory publication accepts decision.fallback and enforces its structural limits", t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "mid"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordPath = join(f.root, "factory-coordination.sqlite");
	const open = () => factoryOperations(statePath, f.service, { coordinationPath: coordPath });
	const fallbackDraft = {
		topology: "graph" as const,
		task: "Allow fallback in Factory",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				depends_on: ["build"],
				sub_task: "Review",
				decision: {
					on_reject: "build",
					structured_review: true,
					fallback: { persona: "stronger" },
				},
			},
		],
	};

	const published = open()({ action: "publish", name: "allow-fallback", draft: fallbackDraft as never, sessionModel: model });
	assert.equal(published.current_version, "v1");
	const db = new DatabaseSync(statePath);
	try {
		const row = db.prepare("SELECT definition FROM factory_versions WHERE factory_id = ? AND version = 'v1'").get(published.factory_id) as { definition: string };
		const def = JSON.parse(row.definition) as { agents: Array<{ node: { node_id: string }; decision?: { fallback?: { persona: string; model?: string } }; fallback_spec?: { persona_name: string; system_prompt: string } }> };
		const revDef = def.agents.find(a => a.node.node_id === "review");
		assert.equal(revDef?.decision?.fallback?.persona, "stronger");
		assert.equal(revDef?.fallback_spec?.persona_name, "stronger");
		assert.ok(revDef?.fallback_spec?.system_prompt.length);
	} finally {
		db.close();
	}

	// Limits: structured_review required, two-agent loop only, one per run.
	assert.throws(
		() => open()({
			action: "publish",
			name: "no-structured-review",
			draft: {
				...fallbackDraft,
				agents: [
					{ node_id: "build", persona: "implementer", sub_task: "Build" },
					{ node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review", decision: { on_reject: "build", fallback: { persona: "stronger" } } },
				],
			} as never,
			sessionModel: model,
		}),
		/structured_review/i,
	);
	assert.throws(
		() => open()({
			action: "publish",
			name: "three-agent-loop",
			draft: {
				...fallbackDraft,
				agents: [
					{ node_id: "build", persona: "implementer", sub_task: "Build" },
					{ node_id: "mid", persona: "mid", depends_on: ["build"], sub_task: "Mid" },
					{ node_id: "review", persona: "reviewer", depends_on: ["mid"], sub_task: "Review", decision: { on_reject: "build", structured_review: true, fallback: { persona: "stronger" } } },
				],
			} as never,
			sessionModel: model,
		}),
		/two-agent loop/i,
	);
	assert.throws(
		() => open()({
			action: "publish",
			name: "two-fallbacks",
			draft: {
				...fallbackDraft,
				agents: [
					{ node_id: "build1", persona: "implementer", sub_task: "Build 1" },
					{ node_id: "review1", persona: "reviewer", depends_on: ["build1"], sub_task: "Review 1", decision: { on_reject: "build1", structured_review: true, fallback: { persona: "stronger" } } },
					{ node_id: "build2", persona: "implementer", sub_task: "Build 2" },
					{ node_id: "review2", persona: "reviewer", depends_on: ["build2"], sub_task: "Review 2", decision: { on_reject: "build2", structured_review: true, fallback: { persona: "stronger" } } },
				],
			} as never,
			sessionModel: model,
		}),
		/at most one escalating loop/i,
	);
});
