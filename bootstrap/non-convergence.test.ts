/**
 * Ticket 08: the report-only non-convergence diagnostic.
 *
 * Part 1 replays the six constructed stall-evidence histories through the pure rule over the persisted-record shape
 * (common-check after-snapshots, pass/fail-only progress). Part 2 replays the agreed genuine-stall and
 * recurring-blocker-with-progress histories through the scripted review-loop reporting seam (real workers, real verification
 * records on disk, the real report path) and asserts the Run itself is unchanged.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildMarkdownReport, formatAgentStates, formatReportDigest } from "./reporting.ts";
import { readAllPairs, type AttemptEvidence, type CheckEvidence, type StallClassification } from "./non-convergence.ts";
import { model, notification, runFixture, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

// ---- Part 1: the agreed rule over the constructed histories -------------------------------------------------------------------
const FIXTURE_DIR = new URL("./test-support/fixtures/stall-evidence/", import.meta.url);
interface FixtureCheck { check_id: string; result: "pass" | "fail" | "error"; failed_count?: number }
interface FixtureReview {
	attempt: number;
	result: { outputs: { findings: Array<{ severity: string; file?: string }> } };
	evidence: { repo_state: { complete: boolean; files: Record<string, string> } | null; checks: FixtureCheck[] };
}
interface Fixture { id: string; reviews: FixtureReview[]; expected: { pairs: StallClassification[]; flagged: boolean } }

const fixtures = readdirSync(FIXTURE_DIR).filter(name => name.endsWith(".json")).sort()
	.map(name => JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), "utf8")) as Fixture);

/** The persisted shape the runtime sees: per-check after-snapshots, pass/fail results, no structured counts. */
function evidenceOf(fixture: Fixture): AttemptEvidence[] {
	return fixture.reviews.map(review => ({
		attempt: review.attempt,
		structured_rejection: true,
		blocker_files: [...new Set(review.result.outputs.findings.flatMap(f => f.severity === "blocker" && f.file ? [f.file] : []))],
		checks: new Map(review.evidence.checks.map((check): [string, CheckEvidence] => [check.check_id, {
			result: check.result,
			scope_kind: "conservative",
			scope: undefined,
			state: review.evidence.repo_state?.complete ? review.evidence.repo_state.files : null,
		}])),
	}));
}

test("the agreed rule reproduces every constructed reading from persisted-shape evidence, except count-only progress which is undetermined in v1", () => {
	for (const fixture of fixtures) {
		const readings = readAllPairs(evidenceOf(fixture));
		const classes = readings.map(reading => reading.classification);
		if (fixture.id === "progress-12-to-1") {
			// Accepted v1 caveat: no structured failure count is persisted, and both checks still fail, so pass/fail-only progress cannot see 12 -> 1.
			assert.deepEqual(classes, ["undetermined"], fixture.id);
			continue;
		}
		assert.deepEqual(classes, fixture.expected.pairs, fixture.id);
		assert.equal(readings.some(reading => reading.suspicion !== undefined), fixture.expected.flagged, fixture.id);
	}
});

test("a stall suspicion names its attempts, repeated digest, compared checks and every check outcome", () => {
	const fixture = fixtures.find(f => f.id === "genuine-stall-oscillation")!;
	const [first, second] = readAllPairs(evidenceOf(fixture));
	assert.equal(first!.classification, "undetermined");
	assert.equal(second!.classification, "suspected_stall");
	const suspicion = second!.suspicion!;
	assert.equal(suspicion.from_attempt, 2);
	assert.equal(suspicion.to_attempt, 3);
	assert.equal(suspicion.state_relation, "returned");
	assert.equal(suspicion.matches_attempt, 1);
	assert.match(suspicion.state_digest, /^[0-9a-f]{12}$/);
	assert.deepEqual(suspicion.compared_checks, ["unit"]);
	assert.deepEqual(suspicion.check_outcomes, [{ check_id: "unit", before: "fail", after: "fail" }]);
});

test("missing, incomplete or non-comparable evidence is undetermined, never a suspicion", () => {
	const base = evidenceOf(fixtures.find(f => f.id === "genuine-stall-resubmitted")!);
	assert.equal(readAllPairs(base)[0]!.classification, "suspected_stall");
	const withState = (index: number, state: Record<string, string> | null): AttemptEvidence[] =>
		base.map((attempt, i) => i !== index ? attempt : { ...attempt, checks: new Map([...attempt.checks].map(([id, check]) => [id, { ...check, state }])) });
	assert.equal(readAllPairs(withState(1, null))[0]!.classification, "undetermined");
	const rescoped = base.map((attempt, i) => i !== 1 ? attempt : { ...attempt, checks: new Map([...attempt.checks].map(([id, check]) => [id, { ...check, scope_kind: "declared" as const, scope: ["src/**"] }])) });
	assert.equal(readAllPairs(rescoped)[0]!.classification, "undetermined", "snapshots of different scope are not comparable");
	const noCommon = base.map((attempt, i) => i !== 1 ? attempt : { ...attempt, checks: new Map([...attempt.checks].map(([id, check]) => [`${id}-other`, check])) });
	assert.equal(readAllPairs(noCommon)[0]!.classification, "undetermined", "a check recorded in only one attempt is ignored");
	const noRecurrence = base.map((attempt, i) => i !== 1 ? attempt : { ...attempt, blocker_files: ["src/other.ts"] });
	assert.equal(readAllPairs(noRecurrence)[0]!.classification, "undetermined");
	// Mixed evidence: a second shared check with no established state in one attempt must not let the narrow remaining check flag (P5/P6).
	const extra = (index: number, state: Record<string, string> | null, scope?: string[]): AttemptEvidence[] => base.map((attempt, i) => {
		const checks = new Map(attempt.checks);
		checks.set("lint", { result: "fail", scope_kind: scope && i === index ? "declared" : "conservative", scope: i === index ? scope : undefined, state: i === index ? state : { "src/parser.ts": "sha-A" } });
		return { ...attempt, checks };
	});
	assert.equal(readAllPairs(extra(-1, null))[0]!.classification, "suspected_stall", "with every shared check established it still flags");
	assert.equal(readAllPairs(extra(1, null))[0]!.classification, "undetermined", "one shared check without state is mixed evidence");
	assert.equal(readAllPairs(extra(1, { "src/parser.ts": "sha-A" }, ["src/**"]))[0]!.classification, "undetermined", "one rescoped shared check is mixed evidence");
	// A return to an earlier attempt must also rest on every shared check (P7): attempt 1 and 3 match on `unit` only because `lint` is unestablished in 1.
	const [a1, , a3] = evidenceOf(fixtures.find(f => f.id === "genuine-stall-oscillation")!);
	const withLint = (attempt: AttemptEvidence, state: Record<string, string> | null): AttemptEvidence => ({ ...attempt, checks: new Map([...attempt.checks, ["lint", { result: "fail" as const, scope_kind: "conservative" as const, scope: undefined, state }]]) });
	const a2 = evidenceOf(fixtures.find(f => f.id === "genuine-stall-oscillation")!)[1]!;
	assert.equal(readAllPairs([withLint(a1!, null), withLint(a2, { x: "1" }), withLint(a3!, { x: "1" })])[1]!.classification, "undetermined");
	assert.equal(readAllPairs([withLint(a1!, { x: "1" }), withLint(a2, { x: "2" }), withLint(a3!, { x: "1" })])[1]!.classification, "suspected_stall", "control: fully established return flags");
	// Absent (not merely unestablished) check: attempt 1 has no evidence about `u`, so attempt 3 cannot "return" to it on `a` alone.
	const mk = (attempt: number, checks: Record<string, Record<string, string>>): AttemptEvidence => ({
		attempt, structured_rejection: true, blocker_files: ["src/parser.ts"],
		checks: new Map(Object.entries(checks).map(([id, state]): [string, CheckEvidence] => [id, { result: "fail", scope_kind: "conservative", scope: undefined, state }])),
	});
	assert.equal(readAllPairs([mk(1, { a: { f: "1" } }), mk(2, { a: { f: "2" }, u: { g: "2" } }), mk(3, { a: { f: "1" }, u: { g: "3" } })])[1]!.classification, "undetermined");
	assert.equal(readAllPairs([mk(1, { a: { f: "1" }, u: { g: "3" } }), mk(2, { a: { f: "2" }, u: { g: "2" } }), mk(3, { a: { f: "1" }, u: { g: "3" } })])[1]!.classification, "suspected_stall", "control: the earlier attempt covers every shared check");
	const notRejection = base.map((attempt, i) => i !== 1 ? attempt : { ...attempt, structured_rejection: false });
	assert.equal(readAllPairs(notRejection)[0]!.classification, "undetermined");
});

// ---- Part 2: scripted review-loop reporting seam ------------------------------------------------------------------------------
const BLOCKER = {
	severity: "blocker" as const,
	summary: "parseHeader still rejects UTF-8 BOM input",
	requirement: "Header parsing accepts BOM-prefixed files.",
	evidence: "unit: 12 tests fail",
	resolution: "Strip a leading BOM before tokenizing.",
	file: "src/parser.ts",
	line: 42,
};

interface ScriptedAttempt {
	files: Record<string, string>;
	checks: Array<{ id: string; result: "pass" | "fail" }>;
	verdict: "revise" | "approve";
}

async function runScript(t: test.TestContext, script: ScriptedAttempt[], blocker = BLOCKER) {
	const f = await runFixture(t, {
		topology: "chain",
		task: "Review loop report probe",
		project_cwd: "/unused",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Implement the parser" },
			{ node_id: "review", persona: "second", sub_task: "Review the parser", decision: { on_reject: "build", max_revisions: 3, structured_review: true, field: "verdict", approve: "approve", reject: "revise" } },
		],
	});
	const build = f.nodes.get("build")!;
	const review = f.nodes.get("review")!;
	for (const [index, step] of script.entries()) {
		if (index > 0) await build.deliverNotification(review);
		mkdirSync(join(f.cwd, "src"), { recursive: true });
		for (const [path, content] of Object.entries(step.files)) writeFileSync(join(f.cwd, path), content);
		for (const check of step.checks) {
			assert.equal((await build.verify({ action: "start", check_id: check.id })).isError, undefined);
			assert.equal((await build.verify({ action: "finish", check_id: check.id, result: check.result })).isError, undefined);
		}
		assert.equal((await build.complete({ status: "success", summary: `Attempt ${index + 1}`, detail: "built" })).isError, undefined);
		await review.deliverNotification(build);
		const reviewed = await review.complete({
			status: "success",
			summary: step.verdict === "approve" ? "Approved" : "BOM input still fails",
			detail: "reviewed",
			outputs: { verdict: step.verdict, findings: step.verdict === "approve" ? [] : [blocker] },
		});
		assert.equal(reviewed.isError, undefined);
	}
	return f;
}

const STALL: ScriptedAttempt[] = [
	{ files: { "src/parser.ts": "export const a = 1;\n" }, checks: [{ id: "unit", result: "fail" }], verdict: "revise" },
	{ files: {}, checks: [{ id: "unit", result: "fail" }], verdict: "revise" },
	{ files: { "src/parser.ts": "export const a = 2;\n" }, checks: [{ id: "unit", result: "pass" }], verdict: "approve" },
];
const PROGRESS: ScriptedAttempt[] = [
	{ files: { "src/parser.ts": "export const a = 1;\n" }, checks: [{ id: "lint", result: "fail" }, { id: "unit", result: "fail" }], verdict: "revise" },
	{ files: { "src/parser.ts": "export const a = 2;\n" }, checks: [{ id: "lint", result: "pass" }, { id: "unit", result: "fail" }], verdict: "revise" },
	{ files: { "src/parser.ts": "export const a = 3;\n" }, checks: [{ id: "lint", result: "pass" }, { id: "unit", result: "pass" }], verdict: "approve" },
];

const SUSPICION_LINE = /Non-convergence suspected \(report-only suspicion, not a Verdict; the Run is unchanged\)/;

test("a genuine stall shows a non-convergence suspicion with its evidence in the report, and work continues unchanged", async t => {
	const f = await runScript(t, STALL);
	// Status carries live ages; compare only its durable decision fields.
	const stable = () => JSON.stringify({ outcome: f.status().outcome, agents: f.status().agents.map(a => [a.node_id, a.attempt_id, a.execution, a.last_verdict, a.handoff_out?.state]) });
	const before = stable();
	const report = await f.report();
	const review = report.results.find(r => r.node_id === "review")!;
	assert.equal(review.review_history?.non_convergence?.length, 1);
	const md = buildMarkdownReport(report.results);
	assert.match(md, SUSPICION_LINE);
	assert.match(md, /review attempts 1→2; Blocker area recurs in src\/parser\.ts; repository state identical to attempt 1 \(digest [0-9a-f]{12} over the after-snapshots of checks unit\); no check improved \(outcomes: unit fail → fail\)/);
	assert.match(md, /Verdict history: 1\/4 revise → 2\/4 revise → 3\/4 approve/);
	// Pair 2→3 (approved) is not a rejection pair, so only the one suspicion exists; the suspicion is not an outcome, route or Verdict.
	assert.equal(md.match(/Non-convergence suspected/g)?.length, 1);
	assert.equal(f.status().outcome.state, "succeeded");
	assert.equal(stable(), before, "producing the report changes nothing in status");
	assert.doesNotMatch(JSON.stringify(f.status()), /non_convergence|Non-convergence/);
	assert.doesNotMatch(formatAgentStates(f.status().agents), /Non-convergence/);
	assert.doesNotMatch(formatReportDigest(report.results), /stalled/);
});

test("a recurring blocker with real progress does not flag, and repeated wording alone does not flag", async t => {
	const f = await runScript(t, PROGRESS);
	const report = await f.report();
	const review = report.results.find(r => r.node_id === "review")!;
	// The Blocker is character-identical in attempts 1 and 2 (repeated wording) and still recurs by file.
	const attempts = review.review_history!.attempts;
	assert.deepEqual(attempts[0]!.findings, attempts[1]!.findings);
	assert.equal(review.review_history?.non_convergence, undefined);
	const md = buildMarkdownReport(report.results);
	assert.doesNotMatch(md, /Non-convergence/);
	assert.match(md, /Verdict history: 1\/4 revise → 2\/4 revise → 3\/4 approve/);
});

test("repeated wording with no independent evidence is not flagged", async t => {
	const f = await runScript(t, [
		{ files: { "src/parser.ts": "export const a = 1;\n" }, checks: [], verdict: "revise" },
		{ files: {}, checks: [], verdict: "revise" },
		{ files: {}, checks: [], verdict: "approve" },
	]);
	const md = buildMarkdownReport((await f.report()).results);
	assert.doesNotMatch(md, /Non-convergence/);
	assert.match(md, /Verdict history: 1\/4 revise → 2\/4 revise → 3\/4 approve/);
});

test("a changing tree with flat checks is undetermined, not a suspicion", async t => {
	const f = await runScript(t, [
		{ files: { "src/parser.ts": "export const a = 1;\n" }, checks: [{ id: "unit", result: "fail" }], verdict: "revise" },
		{ files: { "src/parser.ts": "export const a = 2;\n" }, checks: [{ id: "unit", result: "fail" }], verdict: "revise" },
		{ files: { "src/parser.ts": "export const a = 3;\n" }, checks: [{ id: "unit", result: "pass" }], verdict: "approve" },
	]);
	assert.doesNotMatch(buildMarkdownReport((await f.report()).results), /Non-convergence/);
});

test("the diagnostic leaves the Run identical: same Verdicts, attempts, outcome and node counts as a run with no evidence to read", async t => {
	const stall = await runScript(t, STALL);
	const plain = await runScript(t, STALL.map(step => ({ ...step, checks: [] })));
	const summarize = async (f: Awaited<ReturnType<typeof runScript>>) => {
		const report = await f.report();
		const review = report.results.find(r => r.node_id === "review")!;
		const status = f.status();
		return {
			outcome: status.outcome.state,
			verdicts: review.review_history!.attempts.map(a => `${a.number}:${a.state}:${a.verdict}`),
			attempts: status.agents.map(agent => `${agent.node_id}:${agent.attempt_id}:${agent.execution}`),
			handoffs: status.agents.map(agent => Object.keys(agent.handoffs_out ?? {}).length),
		};
	};
	const withSuspicion = await summarize(stall);
	assert.deepEqual(withSuspicion, await summarize(plain));
	assert.match(buildMarkdownReport((await stall.report()).results), SUSPICION_LINE);
	assert.doesNotMatch(buildMarkdownReport((await plain.report()).results), /Non-convergence/);
});

// ---- Fallback attempt pairing (real escalation seam) --------------------------------------------------------------------------
const fallbackBlocker = (summary: string) => ({ severity: "blocker" as const, summary, requirement: "r", evidence: "e", resolution: "x", file: "src/parser.ts" });

async function fallbackScenario(t: test.TestContext, fallbackChangesTree: boolean): Promise<string> {
	const f = serviceFixture(t, ["implementer", "reviewer", "stronger", "reporter"]);
	writeFileSync(join(f.cwd, ".pi", "agents", "stronger.md"), "---\nname: stronger\ndescription: s\nmodel: test-provider/stronger-model\nthinking: high\ntools: read, bash, edit, write\n---\nbody\n");
	const run = await f.service.generate({ topology: "chain", task: "Fallback pairing probe", project_cwd: f.cwd, agents: [
		{ node_id: "build", persona: "implementer", sub_task: "Build" },
		{ node_id: "review", persona: "reviewer", sub_task: "Review", decision: { on_reject: "build", max_revisions: 1, on_exhausted: "failed", structured_review: true, fallback: { persona: "stronger" } } },
		{ node_id: "publish", persona: "reporter", sub_task: "Publish" },
	] }, model);
	const byNode = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const configOf = (node: string) => join(run.session_dir, `${byNode.get(node)!.instance_id}.config.json`);
	const build = workerFromConfig(t, configOf("build"));
	const review = workerFromConfig(t, configOf("review"));
	const publish = workerFromConfig(t, configOf("publish"));
	f.onTabClose.set(byNode.get("build")!.tab_id!, () => build.shutdown("quit"));
	f.onTabClose.set(byNode.get("review")!.tab_id!, () => review.shutdown("quit"));
	await build.start(); await review.start(); await publish.start(); await build.beforeStart();
	mkdirSync(join(f.cwd, "src"), { recursive: true });
	writeFileSync(join(f.cwd, "src/parser.ts"), "v1\n");
	const unit = async (worker: typeof build) => {
		await worker.verify({ action: "start", check_id: "unit" });
		await worker.verify({ action: "finish", check_id: "unit", result: "fail" });
	};
	const handTo = (from: typeof build, to: typeof build) => to.beforeStart(notification(from, to));
	await unit(build);
	await build.complete({ status: "success", summary: "b1", detail: "b1" });
	await handTo(build, review);
	await review.complete({ status: "success", summary: "r1", detail: "r1", outputs: { verdict: "changes_requested", findings: [fallbackBlocker("Fix 1")] } });
	await handTo(review, build);
	writeFileSync(join(f.cwd, "src/parser.ts"), "v2\n");
	await unit(build);
	await build.complete({ status: "success", summary: "b2", detail: "b2" });
	await handTo(build, review);
	await review.complete({ status: "success", summary: "r2", detail: "r2", outputs: { verdict: "changes_requested", findings: [fallbackBlocker("Fix 2")] } });
	await f.service.statusWithCleanup(run.task_id);
	const fallback = workerFromConfig(t, join(run.session_dir, "a1-build-fallback.config.json"), { model: { provider: "test-provider", id: "stronger-model" }, tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"] });
	await fallback.start();
	await fallback.deliverFollowUps();
	if (fallbackChangesTree) writeFileSync(join(f.cwd, "src/parser.ts"), "v3\n");
	await unit(fallback);
	await fallback.complete({ status: "success", summary: "fb done", detail: "fb" });
	await handTo(fallback, review);
	await review.complete({ status: "success", summary: "fb rejected", detail: "x", outputs: { verdict: "changes_requested", findings: [fallbackBlocker("Still")] } });
	const report = await f.service.report(run.task_id, undefined, true, buildMarkdownReport);
	return buildMarkdownReport(report.results);
}

test("the fallback attempt pairs with the last ordinary attempt: an unchanged tree flags pair 2→3, a changed tree does not", async t => {
	const flagged = await fallbackScenario(t, false);
	assert.match(flagged, /review attempts 2→3; .*identical to attempt 2/);
	assert.equal(flagged.match(/Non-convergence suspected/g)?.length, 1);
	assert.doesNotMatch(await fallbackScenario(t, true), /Non-convergence/);
});
