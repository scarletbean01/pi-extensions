import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { factoryOperations } from "../factory/operations.ts";
import { handoffClaimPath, handoffId, handoffOfferPath, handoffRejectionsPath, inputDigest, parseHandoffOffer } from "./handoff.ts";
import { buildMarkdownReport, formatAgentStates, formatPlan, formatReportDigest } from "./reporting.ts";
import { attemptKey } from "./review-loop.ts";
import { parseCompletion, readJson, resultPath } from "./session-store.ts";
import { notification, runFixture, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const model = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

test("direct-run dry-run and launch bind structured_review, reject invalid opt-ins and collisions, and Factory publication validates it", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer"]);
	const baseBuild = { node_id: "build", persona: "implementer", sub_task: "Build the feature" };

	// 1. Valid opted-in Agent Decision node with custom Verdict field and values (direct-run dry-run + stage + launch)
	const customRequest = {
		topology: "chain" as const,
		task: "Structured review custom verdict",
		project_cwd: f.cwd,
		agents: [
			baseBuild,
			{
				node_id: "review",
				persona: "reviewer",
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
	const preview = f.service.plan(customRequest, model);
	const reviewNode = preview.agents.find(a => a.node_id === "review")!;
	assert.equal(reviewNode.decision?.structured_review, true);
	assert.equal(reviewNode.decision?.field, "gate_outcome");
	assert.deepEqual(reviewNode.output_contract, {
		required_fields: ["gate_outcome"],
		properties: { gate_outcome: { type: "string", enum: ["ship", "rework"] } },
	});
	assert.match(formatPlan(preview), /structured_review:\s*true/);

	const staged = f.service.stagePlan(customRequest, model);
	assert.equal(staged.plan.agents[1].decision?.structured_review, true);
	const launched = await f.service.generateFromPlanId(staged.plan_id, "req-structured-custom", model);
	assert.equal(launched.status, "applied");
	assert.equal(launched.review_plan?.loops[0]?.structured_review, true);
	assert.equal(launched.review_plan?.loops[0]?.field, "gate_outcome");
	await f.service.cleanup(launched.task_id);

	// 2. Rejects malformed opt-ins, non-agent nodes, and collisions with reserved "findings" key
	assert.throws(
		() => f.service.plan({
			...customRequest,
			agents: [
				baseBuild,
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "Review",
					decision: { on_reject: "build", structured_review: "yes" as unknown as boolean },
				},
			],
		}, model),
		/review.*structured_review must be a boolean/i,
	);
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Command decision cannot opt into structured_review",
			project_cwd: f.cwd,
			agents: [
				baseBuild,
				{
					kind: "command",
					node_id: "cmd-gate",
					command: process.execPath,
					args: ["-e", "process.exit(0)"],
					decision: { on_reject: "build", structured_review: true },
				},
			],
		}, model),
		/cmd-gate.*structured_review is only supported on agent decision nodes/i,
	);
	assert.throws(
		() => f.service.plan({
			...customRequest,
			agents: [
				{ ...baseBuild, structured_review: true } as unknown as typeof baseBuild,
				{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build" } },
			],
		}, model),
		/build.*structured_review/i,
	);
	assert.throws(
		() => f.service.plan({
			...customRequest,
			agents: [
				baseBuild,
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "Review",
					decision: { field: "findings", on_reject: "build", structured_review: true },
				},
			],
		}, model),
		/review.*findings/i,
	);
	assert.throws(
		() => f.service.plan({
			...customRequest,
			agents: [
				baseBuild,
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "Review",
					output_contract: {
						required_fields: ["verdict", "findings"],
						properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
					},
					decision: { on_reject: "build", structured_review: true },
				},
			],
		}, model),
		/review.*findings/i,
	);
	assert.throws(
		() => f.service.plan({
			...customRequest,
			agents: [
				baseBuild,
				{
					node_id: "review",
					persona: "reviewer",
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
		}, model),
		/review.*findings/i,
	);

	// 3. Non-opted-in Agent and Command decisions keep existing contracts, including using "findings"
	const legacyFindingsPreview = f.service.plan({
		topology: "chain",
		task: "Legacy findings key allowed without structured_review",
		project_cwd: f.cwd,
		agents: [
			baseBuild,
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				output_contract: {
					required_fields: ["findings"],
					properties: { findings: { type: "string", enum: ["ok", "bad"] } },
				},
				decision: { field: "findings", approve: "ok", reject: "bad", on_reject: "build" },
			},
		],
	}, model);
	assert.equal(legacyFindingsPreview.agents[1].decision?.structured_review, undefined);
	assert.doesNotMatch(formatPlan(legacyFindingsPreview), /structured_review/);

	// 4. Fingerprint distinguishes structured_review from non-opted-in, while explicit false matches omitted
	const plainLoop = {
		topology: "chain" as const,
		task: "Fingerprint test",
		project_cwd: f.cwd,
		agents: [
			baseBuild,
			{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build" } },
		],
	};
	const plainPlan = f.service.plan(plainLoop, model);
	const explicitFalsePlan = f.service.plan({
		...plainLoop,
		agents: [
			baseBuild,
			{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build", structured_review: false } },
		],
	}, model);
	const optedInPlan = f.service.plan({
		...plainLoop,
		agents: [
			baseBuild,
			{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build", structured_review: true } },
		],
	}, model);
	assert.equal(explicitFalsePlan.fingerprint, plainPlan.fingerprint);
	assert.notEqual(optedInPlan.fingerprint, plainPlan.fingerprint);

	// 5. Factory publication accepts valid structured_review opt-ins (and normalizes false), while rejecting invalid ones
	const statePath = join(f.root, "factories.sqlite");
	const coordPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath: coordPath });
	const factoryPublished = ops({ action: "publish", name: "sr-accepted", draft: customRequest, sessionModel: model });
	assert.equal(factoryPublished.current_version, "v1");
	const preparedFalse = f.service.prepareDefinition({
		...plainLoop,
		agents: [
			baseBuild,
			{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build", structured_review: false } },
		],
	}, model);
	assert.equal(preparedFalse.agents[1]?.decision?.structured_review, undefined);
	assert.throws(
		() => f.service.prepareDefinition({
			...customRequest,
			agents: [
				baseBuild,
				{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { field: "findings", on_reject: "build", structured_review: true } },
			],
		}, model),
		/review.*findings/i,
	);
});

test("structured review approves with empty or advisory-only findings without spending a revision", async t => {
	for (const findings of [
		[],
		[{ severity: "advisory", summary: "Optional rename: consider parseToken instead of parse", file: "src/parser.ts", line: 14 }],
	]) {
		const f = await runFixture(t, {
			topology: "chain",
			task: "Advisory approval test",
			project_cwd: "/unused",
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					node_id: "review",
					persona: "second",
					sub_task: "Review",
					decision: { on_reject: "build", max_revisions: 2, structured_review: true },
				},
				{ node_id: "publish", persona: "publisher", sub_task: "Publish" },
			],
		});
		const build = f.nodes.get("build")!;
		const review = f.nodes.get("review")!;
		const publish = f.nodes.get("publish")!;

		await build.complete({ status: "success", summary: "Built", detail: "Implemented" });
		await review.deliverNotification(build);
		const res = await review.complete({
			status: "success",
			summary: "Approved with optional note",
			detail: "Looks good",
			outputs: { verdict: "approve", findings },
		});
		assert.equal(res.isError, undefined);
		assert.equal(existsSync(join(f.run.session_dir, `${review.config.instance_id}.2.revision.json`)), false);
		await publish.deliverNotification(review);
		await publish.complete({ status: "success", summary: "Published", detail: "Done" });
		assert.equal(f.status().outcome.state, "succeeded");
		assert.match(formatAgentStates(f.status().agents, f.run.topology), /a2-review .*attempt 1\/3, finalized/);
	}
});

test("structured review rejects malformed findings and verdict mismatches in same attempt with no retry cap, and allows explicit failure", async t => {
	const f = await runFixture(t, {
		topology: "chain",
		task: "Validation and retry test",
		project_cwd: "/unused",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				node_id: "review",
				persona: "second",
				sub_task: "Review",
				decision: { field: "gate", approve: "pass", reject: "fail", on_reject: "build", max_revisions: 2, structured_review: true },
			},
			{ node_id: "publish", persona: "publisher", sub_task: "Publish" },
		],
	});
	const build = f.nodes.get("build")!;
	const review = f.nodes.get("review")!;
	const publish = f.nodes.get("publish")!;

	await build.complete({ status: "success", summary: "Built", detail: "Implemented" });
	await review.deliverNotification(build);

	const validBlocker = {
		severity: "blocker",
		summary: "Missing error check",
		requirement: "Must handle null input",
		evidence: "parse(null) throws TypeError",
		resolution: "Return error on null input",
	};
	const validAdvisory = { severity: "advisory", summary: "Rename tmp variable" };

	const invalidCases: Array<{ name: string; outputs: Record<string, unknown>; match: RegExp }> = [
		{ name: "missing findings", outputs: { gate: "pass" }, match: /findings/i },
		{ name: "non-array findings", outputs: { gate: "pass", findings: "none" }, match: /array/i },
		{ name: "approve with blocker", outputs: { gate: "pass", findings: [validBlocker] }, match: /blocker/i },
		{ name: "reject with empty findings", outputs: { gate: "fail", findings: [] }, match: /blocker/i },
		{ name: "reject with advisory only", outputs: { gate: "fail", findings: [validAdvisory] }, match: /blocker/i },
		{ name: "unknown field", outputs: { gate: "pass", findings: [{ ...validAdvisory, extra: true }] }, match: /extra|unknown/i },
		{ name: "blank summary", outputs: { gate: "pass", findings: [{ severity: "advisory", summary: "   " }] }, match: /summary/i },
		{ name: "whitespace blocker requirement", outputs: { gate: "fail", findings: [{ ...validBlocker, requirement: " \t " }] }, match: /requirement/i },
		{ name: "missing blocker evidence", outputs: { gate: "fail", findings: [{ severity: "blocker", summary: "x", requirement: "r", resolution: "fix" }] }, match: /evidence/i },
		{ name: "whitespace advisory evidence", outputs: { gate: "pass", findings: [{ ...validAdvisory, evidence: "  " }] }, match: /evidence/i },
		{ name: "line without file", outputs: { gate: "pass", findings: [{ ...validAdvisory, line: 5 }] }, match: /file/i },
		{ name: "non-positive line", outputs: { gate: "pass", findings: [{ ...validAdvisory, file: "src/a.ts", line: 0 }] }, match: /line/i },
		{ name: "absolute file path", outputs: { gate: "pass", findings: [{ ...validAdvisory, file: "/etc/passwd" }] }, match: /file|relative/i },
		{ name: "parent traversal file path", outputs: { gate: "pass", findings: [{ ...validAdvisory, file: "../outside.ts" }] }, match: /file|relative/i },
		{
			name: "over 32 findings",
			outputs: { gate: "pass", findings: Array.from({ length: 33 }, (_, i) => ({ severity: "advisory", summary: `Note ${i}` })) },
			match: /32/,
		},
		{
			name: "over 16 KiB serialized JSON",
			outputs: {
				gate: "pass",
				findings: [
					{ severity: "advisory", summary: "a".repeat(9000) },
					{ severity: "advisory", summary: "b".repeat(9000) },
				],
			},
			match: /16\s*KiB|16384/i,
		},
	];

	const reviewResultFile = resultPath(f.run.session_dir, `${review.config.instance_id}.1`);
	const revisionFile = join(f.run.session_dir, `${review.config.instance_id}.2.revision.json`);
	const forwardOffer = handoffOfferPath(f.run.session_dir, `${publish.config.instance_id}.1`, review.config.instance_id);
	const feedbackOffer = handoffOfferPath(f.run.session_dir, `${build.config.instance_id}.2`, review.config.instance_id);

	for (const tc of invalidCases) {
		const attemptRes = await review.complete({
			status: "success",
			summary: `Invalid: ${tc.name}`,
			detail: "Test",
			outputs: tc.outputs,
		});
		assert.equal(attemptRes.isError, true, `expected error for ${tc.name}`);
		assert.match(attemptRes.content.map((p: { text?: string }) => p.text ?? "").join("\n"), tc.match, tc.name);
		assert.equal(existsSync(reviewResultFile), false, `no result saved for ${tc.name}`);
		assert.equal(existsSync(revisionFile), false, `no revision reserved for ${tc.name}`);
		assert.equal(existsSync(forwardOffer), false, `no forward offer for ${tc.name}`);
		assert.equal(existsSync(feedbackOffer), false, `no feedback offer for ${tc.name}`);
	}

	// Still on attempt 1 after 16 rejected submissions (no retry cap) — corrected submission routes once!
	const fixed = await review.complete({
		status: "success",
		summary: "Valid rejection after corrections",
		detail: "Needs null check",
		outputs: { gate: "fail", findings: [validBlocker, validAdvisory] },
	});
	assert.equal(fixed.isError, undefined);
	assert.equal(existsSync(reviewResultFile), true);
	assert.equal(existsSync(revisionFile), true);
	assert.equal(existsSync(feedbackOffer), true);
	assert.equal(existsSync(forwardOffer), false);

	// On attempt 2, explicit failure without verdict or findings routes neither way
	await build.deliverNotification(review);
	await build.complete({ status: "success", summary: "Rebuilt", detail: "Fixed" });
	await review.deliverNotification(build);
	const failRes = await review.complete({
		status: "failure",
		summary: "Cannot complete review due to tooling error",
		detail: "Irreconcilable environment failure",
	});
	assert.equal(failRes.isError, undefined);
	assert.equal(existsSync(join(f.run.session_dir, `${review.config.instance_id}.3.revision.json`)), false);
	assert.equal(existsSync(forwardOffer), false);
	assert.equal(f.status().outcome.state, "failed");
});

test("advisory-only approval remains subject to required_checks and Risk lane gates", async t => {
	// 1. Verification gate: wide lane requires loop body required_checks to pass
	const f = serviceFixture(t, ["first", "second", "publisher"]);
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		lanes: { contained: ["docs/**"], closed: ["auth/**"] },
	}));
	mkdirSync(join(f.cwd, "src"), { recursive: true });
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const x = 1;\n");
	const run = await f.service.generate({
		topology: "chain",
		task: "Gate enforcement on advisory approval",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build", required_checks: ["tests"] },
			{
				node_id: "review",
				persona: "second",
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true },
			},
			{ node_id: "publish", persona: "publisher", sub_task: "Publish" },
		],
	}, model);
	const build = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest[0].instance_id}.config.json`), { model });
	const review = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest[1].instance_id}.config.json`), { model });
	const publish = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest[2].instance_id}.config.json`), { model });
	await build.start();
	await review.start();
	await publish.start();
	await build.beforeStart();

	// Builder edits src/app.ts (wide lane) and records passing check before completing
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const x = 2;\n");
	const checkStart = await build.verify({ action: "start", check_id: "tests" });
	assert.equal(checkStart.isError, undefined);
	const checkFinish = await build.verify({ action: "finish", check_id: "tests", result: "pass" });
	assert.equal(checkFinish.isError, undefined);
	await build.complete({ status: "success", summary: "Built", detail: "Changed src/app.ts" });

	await review.beforeStart(notification(build, review));
	// Make check stale by modifying repo before review approval
	writeFileSync(join(f.cwd, "src", "app.ts"), "export const x = 3;\n");
	const staleApprove = await review.complete({
		status: "success",
		summary: "Advisory only",
		detail: "Rename suggestion",
		outputs: { verdict: "approve", findings: [{ severity: "advisory", summary: "Rename x" }] },
	});
	assert.equal(staleApprove.isError, true);
	assert.match(staleApprove.content.map((p: { text?: string }) => p.text ?? "").join("\n"), /tests|stale|wide/i);

	// 2. Closed lane blocks direct-run advisory approval without human approval
	const fClosed = serviceFixture(t, ["first", "second", "publisher"]);
	mkdirSync(join(fClosed.cwd, ".pi"), { recursive: true });
	writeFileSync(join(fClosed.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		lanes: { contained: ["docs/**"], closed: ["auth/**"] },
	}));
	mkdirSync(join(fClosed.cwd, "auth"), { recursive: true });
	writeFileSync(join(fClosed.cwd, "auth", "token.ts"), "export const t = 1;\n");
	const runClosed = await fClosed.service.generate({
		topology: "chain",
		task: "Closed lane blocks direct advisory approval",
		project_cwd: fClosed.cwd,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				node_id: "review",
				persona: "second",
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true },
			},
			{ node_id: "publish", persona: "publisher", sub_task: "Publish" },
		],
	}, model);
	const buildC = workerFromConfig(t, join(runClosed.session_dir, `${runClosed.pane_manifest[0].instance_id}.config.json`), { model });
	const reviewC = workerFromConfig(t, join(runClosed.session_dir, `${runClosed.pane_manifest[1].instance_id}.config.json`), { model });
	const publishC = workerFromConfig(t, join(runClosed.session_dir, `${runClosed.pane_manifest[2].instance_id}.config.json`), { model });
	await buildC.start();
	await reviewC.start();
	await publishC.start();
	await buildC.beforeStart();
	await buildC.complete({ status: "success", summary: "Built", detail: "Touched auth" });
	await reviewC.beforeStart(notification(buildC, reviewC));
	writeFileSync(join(fClosed.cwd, "auth", "token.ts"), "export const t = 2;\n");
	const closedRes = await reviewC.complete({
		status: "success",
		summary: "Approve with advisory",
		detail: "Looks fine",
		outputs: { verdict: "approve", findings: [{ severity: "advisory", summary: "Rename t" }] },
	});
	assert.equal(closedRes.details?.status, "blocked");
	assert.equal(existsSync(handoffOfferPath(runClosed.session_dir, `${publishC.config.instance_id}.1`, reviewC.config.instance_id)), false);
});

test("revision guidance separates required blockers from optional advisories, clips bounded preview with pointer, and preserves per-attempt findings in report and result reader", async t => {
	const f = await runFixture(t, {
		topology: "chain",
		task: "Revision preview and report history test",
		project_cwd: "/unused",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Implement module" },
			{
				node_id: "review",
				persona: "second",
				sub_task: "Review module",
				decision: { on_reject: "build", max_revisions: 2, structured_review: true },
			},
		],
	});
	const build = f.nodes.get("build")!;
	const review = f.nodes.get("review")!;

	await build.complete({ status: "success", summary: "Initial build", detail: "v1" });
	const revStart1 = await review.deliverNotification(build);
	const manyAdvisories = Array.from({ length: 18 }, (_, i) => ({
		severity: "advisory" as const,
		summary: `Optional polish #${i}: ${"detail ".repeat(40)}`,
		file: `src/file-${i}.ts`,
		line: i + 1,
	}));
	const blocker = {
		severity: "blocker" as const,
		summary: "Missing input validation",
		requirement: "Must reject negative counts",
		evidence: "parse(-1) returns -1 instead of throwing",
		resolution: "Throw RangeError when count < 0",
		file: "src/parser.ts",
		line: 42,
	};
	await review.complete({
		status: "success",
		summary: "Needs validation fix",
		detail: "One blocker and optional polish",
		outputs: { verdict: "changes_requested", findings: [...manyAdvisories, blocker] },
	});

	// Handoff offer must NOT contain a copy of findings
	const offer = readJson<Record<string, unknown>>(
		handoffOfferPath(f.run.session_dir, `${build.config.instance_id}.2`, review.config.instance_id),
	);
	assert.equal("findings" in offer, false);
	assert.equal("outputs" in offer, false);

	const revisionTurn = await build.deliverNotification(review);
	const revContent = String(revisionTurn?.message?.content ?? "");
	const blockerIdx = revContent.indexOf("Missing input validation");
	const advisoryIdx = revContent.indexOf("Optional polish #0");
	assert.ok(blockerIdx >= 0, "revision message should include required blocker");
	assert.ok(advisoryIdx > blockerIdx, "blockers must appear before advisories");
	assert.match(revContent, /Required.*blocker/i);
	assert.match(revContent, /Optional.*advisory|not part of the required fix/i);
	assert.match(revContent, /clipped/i);
	assert.match(revContent, /bootstrap_read_input\(\s*\{\s*kind:\s*"result",\s*node_id:\s*"review",\s*attempt_id:\s*"a2-review\.1"/);

	// Full findings (all 19) remain accessible via result reader for attempt 1
	const fullAttempt1 = await build.readInput({ kind: "result", node_id: "review", attempt_id: "a2-review.1" });
	const parsedAttempt1 = JSON.parse(fullAttempt1.details.text);
	assert.equal(parsedAttempt1.result.outputs.findings.length, 19);

	await build.complete({ status: "success", summary: "Added validation", detail: "Fixed RangeError" });
	const revStart2 = await review.deliverNotification(build);
	assert.equal(revStart2?.systemPrompt, revStart1?.systemPrompt, "reviewer systemPrompt must remain byte-identical across revisions");

	// Attempt 2 omits the resolved blocker and records only a current advisory
	await review.complete({
		status: "success",
		summary: "Approved after fix",
		detail: "Validation fixed",
		outputs: {
			verdict: "approve",
			findings: [{ severity: "advisory", summary: "Consider extracting helper" }],
		},
	});

	const report = await f.report();
	const reviewReport = report.results.find(r => r.node_id === "review")!;
	assert.equal(reviewReport.outputs?.findings && (reviewReport.outputs.findings as unknown[]).length, 1);
	assert.equal((reviewReport.outputs!.findings as Array<{ summary: string }>)[0].summary, "Consider extracting helper");
	assert.equal(reviewReport.review_history?.attempts.length, 2);
	assert.equal(reviewReport.review_history?.attempts[0]?.findings?.length, 19);
	assert.equal(reviewReport.review_history?.attempts[1]?.findings?.length, 1);

	const md = buildMarkdownReport(report.results);
	assert.match(md, /Missing input validation/);
	assert.match(md, /Consider extracting helper/);
	const digest = formatReportDigest(report.results);
	assert.match(digest, /1 blocker/i);
});

test("valid rejection reserves one revision and one attempt per loop-body node, and exhausted run budget starts no partial revision", async t => {
	// 3-node loop body (build -> lint -> review); max_total_attempts = 5 leaves only 2 attempts after initial 3,
	// so rejecting on attempt 1 cannot fit 3 attempts and must start no partial revision.
	const f = await runFixture(t, {
		topology: "chain",
		task: "Partial revision budget guard",
		project_cwd: "/unused",
		max_total_attempts: 5,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{ node_id: "lint", persona: "second", sub_task: "Lint" },
			{
				node_id: "review",
				persona: "third",
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 2, structured_review: true },
			},
		],
	});
	const build = f.nodes.get("build")!;
	const lint = f.nodes.get("lint")!;
	const review = f.nodes.get("review")!;

	await build.complete({ status: "success", summary: "Built", detail: "v1" });
	await lint.deliverNotification(build);
	await lint.complete({ status: "success", summary: "Linted", detail: "ok" });
	await review.deliverNotification(lint);

	await review.complete({
		status: "success",
		summary: "Rejected at tight run budget",
		detail: "Needs fix",
		outputs: {
			verdict: "changes_requested",
			findings: [{
				severity: "blocker",
				summary: "Broken invariant",
				requirement: "Invariant X",
				evidence: "Observed Y",
				resolution: "Fix X",
			}],
		},
	});
	assert.equal(existsSync(join(f.run.session_dir, `${review.config.instance_id}.2.revision.json`)), false);
	assert.equal(existsSync(handoffOfferPath(f.run.session_dir, `${build.config.instance_id}.2`, review.config.instance_id)), false);
	assert.equal(f.status().outcome.state, "needs_attention");
});

test("bound policy persists across reload and revisions, blocks invalid/contradictory unclaimed offers even with matching digests, and keeps recovery idempotent", async t => {
	let reviewFailDelivery = true;
	let lastReviewComsPrompt: string | undefined;
	const f = await runFixture(
		t,
		{
			topology: "chain",
			task: "Reload and recovery structured review safety",
			project_cwd: "/unused",
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					node_id: "review",
					persona: "second",
					sub_task: "Review",
					decision: { on_reject: "build", max_revisions: 2, structured_review: true },
				},
				{ node_id: "publish", persona: "third", sub_task: "Publish" },
			],
		},
		new Map([["review", {
			executeTool: async (name: string, params: unknown) => {
				if (reviewFailDelivery) return { isError: true, content: [] };
				if (name === "coms_send" && params && typeof params === "object" && "prompt" in params) {
					lastReviewComsPrompt = String((params as { prompt: unknown }).prompt);
				}
				return { isError: false, content: [] };
			},
		}]]),
	);
	let build = f.nodes.get("build")!;
	let review = f.nodes.get("review")!;
	const publish = f.nodes.get("publish")!;

	// Reload workers before delivering; bound structured_review policy must survive reload and revisions
	await build.complete({ status: "success", summary: "Built v1", detail: "Initial build" });
	const buildToReview1 = review.notificationFrom(build);
	// Re-launch review without throwing comsSend when testing reload
	reviewFailDelivery = false;
	review = await f.reload("review");
	build = await f.reload("build");
	await review.beforeStart(buildToReview1);

	const missingAfterReload = await review.complete({
		status: "success",
		summary: "Missing findings after reload",
		detail: "No findings",
		outputs: { verdict: "approve" },
	});
	assert.equal(missingAfterReload.isError, true);

	// Fail Coms delivery once on the feedback edge so recovery owns delivery
	reviewFailDelivery = true;
	const rejectAttempt1 = await review.complete({
		status: "success",
		summary: "Rejected v1",
		detail: "Needs fix",
		outputs: {
			verdict: "changes_requested",
			findings: [{
				severity: "blocker",
				summary: "Null dereference",
				requirement: "Must check null",
				evidence: "foo.ts crashed",
				resolution: "Guard null",
			}],
		},
	});
	assert.equal(rejectAttempt1.isError, true);
	assert.match(JSON.stringify(rejectAttempt1.content), /Result retained.*delivery failed/);
	reviewFailDelivery = false;

	// Valid unclaimed feedback offer recovers once without replaying reviewer work
	const inspectValidFeedback = await f.service.recover(f.run.task_id, { action: "inspect", agent: "build" });
	assert.equal(inspectValidFeedback.assessments[0]?.verdict, "retry_delivery");
	const recoveredPrompts: string[] = [];
	const recoveredFeedback = await f.service.recover(
		f.run.task_id,
		{ action: "retry_delivery", agent: "build", source: "review" },
		{ wake: async (_target: string, prompt: string) => { recoveredPrompts.push(prompt); }, senderSession: "dispatcher" },
	);
	assert.equal(recoveredFeedback.delivery?.transport, "acknowledged");
	assert.equal(recoveredFeedback.assessments[0]?.verdict, "wait");
	assert.equal(recoveredPrompts.length, 1);

	// Builder claims recovered feedback once; already-claimed work is not undone or replayed by recovery
	const buildAttempt2Id = attemptKey(f.run.review_plan, build.config.instance_id, 2);
	await build.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: { customType: "coms-inbound", details: { sender_session: "dispatcher" }, content: recoveredPrompts[0] },
	});
	assert.equal(existsSync(handoffClaimPath(f.run.session_dir, buildAttempt2Id, review.config.instance_id)), true);
	const inspectAfterClaim = await f.service.recover(f.run.task_id, { action: "inspect", agent: "build" });
	assert.notEqual(inspectAfterClaim.assessments[0]?.verdict, "retry_delivery");

	await build.complete({ status: "success", summary: "Fixed v2", detail: "Guarded null" });
	review = await f.reload("review");
	await review.deliverNotification(build);
	const reviewApprove = await review.complete({
		status: "success",
		summary: "Approved v2",
		detail: "Only an optional note remains",
		outputs: { verdict: "approve", findings: [{ severity: "advisory", summary: "Consider adding a comment" }] },
	});
	assert.equal(reviewApprove.isError, undefined);
	assert.equal(reviewApprove.content !== undefined, true);
	// Reviewer stayed at attempt 2 (no replay occurred during recovery)
	assert.equal(existsSync(resultPath(f.run.session_dir, attemptKey(f.run.review_plan, review.config.instance_id, 3))), false);

	await publish.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${review.config.instance_id}` },
			content: lastReviewComsPrompt!,
		},
	});
	const publishAttempt1Id = publish.config.attempt_id!;
	assert.equal(existsSync(handoffClaimPath(f.run.session_dir, publishAttempt1Id, review.config.instance_id)), true);
	const inspectClaimedForward = await f.service.recover(f.run.task_id, { action: "inspect", agent: "publish" });
	assert.notEqual(inspectClaimedForward.assessments[0]?.verdict, "retry_delivery");
	await publish.complete({ status: "success", summary: "Published", detail: "Done" });
	assert.equal(f.status().outcome.state, "succeeded");
});

test("missing/contradictory findings or conflicting review_plan block unclaimed offers even with matching digests", async t => {
	const baseSpec = {
		topology: "chain" as const,
		task: "Unclaimed tampered structured review offer checks",
		project_cwd: "/unused",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build" },
			{
				node_id: "review",
				persona: "second",
				sub_task: "Review",
				decision: { on_reject: "build", max_revisions: 2, structured_review: true },
			},
			{ node_id: "publish", persona: "third", sub_task: "Publish" },
		],
	};

	// 1. Feedback edge: missing outputs.findings with recomputed matching digest + handoff_id
	const f1 = await runFixture(t, baseSpec);
	const build1 = f1.nodes.get("build")!;
	const review1 = f1.nodes.get("review")!;
	await build1.complete({ status: "success", summary: "Built v1", detail: "Initial" });
	await review1.deliverNotification(build1);
	await review1.complete({
		status: "success",
		summary: "Rejected v1",
		detail: "Needs fix",
		outputs: {
			verdict: "changes_requested",
			findings: [{ severity: "blocker", summary: "B1", requirement: "R1", evidence: "E1", resolution: "Fix 1" }],
		},
	});
	const rev1Attempt1Id = attemptKey(f1.run.review_plan, review1.config.instance_id, 1);
	const rev1ResultFile = resultPath(f1.run.session_dir, rev1Attempt1Id);
	const origRev1 = parseCompletion(readJson<unknown>(rev1ResultFile), { instance_id: review1.config.instance_id, attempt_id: rev1Attempt1Id });
	const tamperedRev1 = { ...origRev1, result: { ...origRev1.result, outputs: { verdict: "changes_requested" } } };
	writeFileSync(rev1ResultFile, JSON.stringify(tamperedRev1, null, 2));

	const build1Attempt2Id = attemptKey(f1.run.review_plan, build1.config.instance_id, 2);
	const feedbackOfferFile = handoffOfferPath(f1.run.session_dir, build1Attempt2Id, review1.config.instance_id);
	const origFeedbackOffer = parseHandoffOffer(readJson<unknown>(feedbackOfferFile));
	const tamperedDigest = inputDigest(tamperedRev1.result);
	const tamperedFeedbackId = handoffId({
		run_id: f1.run.task_id,
		source_attempt_id: rev1Attempt1Id,
		destination_node_id: build1.config.node_id,
		destination_attempt_id: build1Attempt2Id,
		input_digest: tamperedDigest,
	});
	const tamperedFeedbackOffer = { ...origFeedbackOffer, input_digest: tamperedDigest, handoff_id: tamperedFeedbackId };
	writeFileSync(feedbackOfferFile, JSON.stringify(tamperedFeedbackOffer, null, 2));

	// Recovery reports needs_attention and refuses retry_delivery BEFORE receiver runs
	let woke = 0;
	const inspectFeedback = await f1.service.recover(f1.run.task_id, { action: "inspect", agent: "build" });
	assert.equal(inspectFeedback.assessments[0]?.verdict, "needs_attention");
	const retryTamperedFeedback = await f1.service.recover(
		f1.run.task_id,
		{ action: "retry_delivery", agent: "build", source: "review" },
		{ wake: async () => { woke++; }, senderSession: "dispatcher" },
	);
	assert.equal(retryTamperedFeedback.assessments[0]?.verdict, "needs_attention");
	assert.equal(woke, 0);

	// Receiver ALSO refuses to claim the unclaimed feedback offer with matching digest
	const origFeedbackNotif = build1.notificationFrom(review1);
	await build1.beforeStart({
		...origFeedbackNotif,
		message: {
			...origFeedbackNotif.message,
			content: String(origFeedbackNotif.message.content)
				.replaceAll(origFeedbackOffer.handoff_id, tamperedFeedbackId)
				.replaceAll(origFeedbackOffer.input_digest, tamperedDigest),
		},
	});
	assert.equal(existsSync(handoffClaimPath(f1.run.session_dir, build1Attempt2Id, review1.config.instance_id)), false);
	assert.match(JSON.stringify(readJson(handoffRejectionsPath(f1.run.session_dir, build1Attempt2Id, review1.config.instance_id))), /findings|structured review/i);

	// 2. Conflicting retained review_plan on unclaimed feedback offer
	const f2 = await runFixture(t, baseSpec);
	const build2 = f2.nodes.get("build")!;
	const review2 = f2.nodes.get("review")!;
	await build2.complete({ status: "success", summary: "Built v1", detail: "Initial" });
	await review2.deliverNotification(build2);
	await review2.complete({
		status: "success",
		summary: "Rejected v1",
		detail: "Needs fix",
		outputs: {
			verdict: "changes_requested",
			findings: [{ severity: "blocker", summary: "B1", requirement: "R1", evidence: "E1", resolution: "Fix 1" }],
		},
	});
	const rev2Attempt1Id = attemptKey(f2.run.review_plan, review2.config.instance_id, 1);
	const rev2ResultFile = resultPath(f2.run.session_dir, rev2Attempt1Id);
	const origRev2 = parseCompletion(readJson<unknown>(rev2ResultFile), { instance_id: review2.config.instance_id, attempt_id: rev2Attempt1Id });
	writeFileSync(rev2ResultFile, JSON.stringify({
		...origRev2,
		review_plan: { ...origRev2.review_plan!, loops: [{ ...origRev2.review_plan!.loops[0], structured_review: false }] },
	}, null, 2));
	assert.equal((await f2.service.recover(f2.run.task_id, { action: "inspect", agent: "build" })).assessments[0]?.verdict, "needs_attention");
	await build2.deliverNotification(review2);
	const build2Attempt2Id = attemptKey(f2.run.review_plan, build2.config.instance_id, 2);
	assert.equal(existsSync(handoffClaimPath(f2.run.session_dir, build2Attempt2Id, review2.config.instance_id)), false);

	// 3. Forward edge: approve + blocker contradiction with recomputed matching digest + handoff_id
	const f3 = await runFixture(t, baseSpec);
	const build3 = f3.nodes.get("build")!;
	const review3 = f3.nodes.get("review")!;
	const publish3 = f3.nodes.get("publish")!;
	await build3.complete({ status: "success", summary: "Built v1", detail: "Clean" });
	await review3.deliverNotification(build3);
	await review3.complete({
		status: "success",
		summary: "Approved v1",
		detail: "Advisory only",
		outputs: { verdict: "approve", findings: [{ severity: "advisory", summary: "Minor polish" }] },
	});
	const rev3Attempt1Id = attemptKey(f3.run.review_plan, review3.config.instance_id, 1);
	const rev3File = resultPath(f3.run.session_dir, rev3Attempt1Id);
	const origRev3 = parseCompletion(readJson<unknown>(rev3File), { instance_id: review3.config.instance_id, attempt_id: rev3Attempt1Id });
	const badForward = {
		...origRev3,
		result: {
			...origRev3.result,
			outputs: {
				verdict: "approve",
				findings: [{ severity: "blocker", summary: "Contradictory blocker", requirement: "R", evidence: "E", resolution: "Fix" }],
			},
		},
	};
	writeFileSync(rev3File, JSON.stringify(badForward, null, 2));
	const publish3Attempt1Id = publish3.config.attempt_id!;
	const forwardOfferFile = handoffOfferPath(f3.run.session_dir, publish3Attempt1Id, review3.config.instance_id);
	const origForwardOffer = parseHandoffOffer(readJson<unknown>(forwardOfferFile));
	const badForwardDigest = inputDigest(badForward.result);
	const badForwardId = handoffId({
		run_id: f3.run.task_id,
		source_attempt_id: rev3Attempt1Id,
		destination_node_id: publish3.config.node_id,
		destination_attempt_id: publish3Attempt1Id,
		input_digest: badForwardDigest,
	});
	writeFileSync(forwardOfferFile, JSON.stringify({ ...origForwardOffer, input_digest: badForwardDigest, handoff_id: badForwardId }, null, 2));

	assert.equal((await f3.service.recover(f3.run.task_id, { action: "inspect", agent: "publish" })).assessments[0]?.verdict, "needs_attention");
	const retryBadForward = await f3.service.recover(
		f3.run.task_id,
		{ action: "retry_delivery", agent: "publish", source: "review" },
		{ wake: async () => { woke++; }, senderSession: "dispatcher" },
	);
	assert.equal(retryBadForward.assessments[0]?.verdict, "needs_attention");
	assert.equal(woke, 0);

	const origForwardNotif = publish3.notificationFrom(review3);
	await publish3.beforeStart({
		...origForwardNotif,
		message: {
			...origForwardNotif.message,
			content: String(origForwardNotif.message.content)
				.replaceAll(origForwardOffer.handoff_id, badForwardId)
				.replaceAll(origForwardOffer.input_digest, badForwardDigest),
		},
	});
	assert.equal(existsSync(handoffClaimPath(f3.run.session_dir, publish3Attempt1Id, review3.config.instance_id)), false);
	assert.match(JSON.stringify(readJson(handoffRejectionsPath(f3.run.session_dir, publish3Attempt1Id, review3.config.instance_id))), /blocker|findings|structured review/i);
});

test("contained Risk lane permits advisory-only direct-run approval without blocking", async t => {
	const f = serviceFixture(t, ["first", "second"]);
	mkdirSync(join(f.cwd, ".pi"), { recursive: true });
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		lanes: { contained: ["docs/**"], closed: ["auth/**"] },
	}));
	mkdirSync(join(f.cwd, "docs"), { recursive: true });
	writeFileSync(join(f.cwd, "docs", "guide.md"), "# Guide v1\n");
	const run = await f.service.generate({
		topology: "chain",
		task: "Contained lane allows advisory approval",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Edit docs" },
			{
				node_id: "review",
				persona: "second",
				sub_task: "Review docs",
				decision: { on_reject: "build", max_revisions: 1, structured_review: true },
			},
		],
	}, model);
	const build = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest[0].instance_id}.config.json`), { model });
	const review = workerFromConfig(t, join(run.session_dir, `${run.pane_manifest[1].instance_id}.config.json`), { model });
	await build.start();
	await review.start();
	await build.beforeStart();
	writeFileSync(join(f.cwd, "docs", "guide.md"), "# Guide v2\n");
	await build.complete({ status: "success", summary: "Updated docs", detail: "Changed docs/guide.md" });
	await review.beforeStart(notification(build, review));
	const approved = await review.complete({
		status: "success",
		summary: "Approved contained doc edit",
		detail: "Minor wording note only",
		outputs: { verdict: "approve", findings: [{ severity: "advisory", summary: "Tighten heading capitalization" }] },
	});
	assert.equal(approved.isError, undefined);
	assert.equal(f.service.status(run.task_id).outcome.state, "succeeded");
});
