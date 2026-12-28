import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ladderFinalPath, readLadderFinal } from "./ladder-speaker.ts";
import { resolveModelLadder } from "./model-utils.ts";
import { buildLadderReportHistory, classifyAttemptOutcome, decideLadderStep, formatLadderAttemptHistory, skippedLadderRungs, summarizeLadder, type LadderAttemptRecord } from "./model-ladder.ts";
import { formatPlan } from "./reporting.ts";
import { model, serviceFixture } from "./test-support/chain-fixture.ts";

function writePersona(cwd: string, name: string, frontmatter: string[], body = "Complete the task."): string {
	const dir = join(cwd, ".pi", "agents");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${name}.md`);
	writeFileSync(file, ["---", `name: ${name}`, ...frontmatter, "---", body, ""].join("\n"));
	return file;
}

function writeProjectConfig(cwd: string, config: Record<string, unknown>) {
	const dir = join(cwd, ".pi");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "bootstrap.json"), JSON.stringify(config));
}

function writeGlobalConfig(home: string, config: Record<string, unknown>) {
	const dir = join(home, ".pi", "agent");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "bootstrap.json"), JSON.stringify(config));
}

test("resolveModelLadder resolves aliases, full IDs, colon tags, thinking precedence, and counts", () => {
	const aliases = new Map([
		["nemochonk", { model: "local/nemochonk", thinking: "minimal" }],
		["opus", { model: "anthropic/claude-opus-4", thinking: "medium" }],
		["plain", { model: "provider/plain" }],
	]);
	const ladder = resolveModelLadder({
		name: "climber",
		file: "/tmp/climber.md",
		models: "nemochonk x3, opus:HIGH x2, ollama/llama3:8b, ollama/llama3:70b:max x1, plain",
		thinking: "low",
	}, aliases);
	assert.deepEqual(ladder, [
		{ model: "local/nemochonk", thinking: "low", tries: 3 },
		{ model: "anthropic/claude-opus-4", thinking: "high", tries: 2 },
		{ model: "ollama/llama3:8b", thinking: "low", tries: 1 },
		{ model: "ollama/llama3:70b", thinking: "max", tries: 1 },
		{ model: "provider/plain", thinking: "low", tries: 1 },
	]);

	// Without persona thinking:, alias thinking applies; rungs without either omit thinking.
	const withoutPersonaThinking = resolveModelLadder({
		name: "climber",
		file: "/tmp/climber.md",
		models: "nemochonk x2, plain",
	}, aliases);
	assert.deepEqual(withoutPersonaThinking, [
		{ model: "local/nemochonk", thinking: "minimal", tries: 2 },
		{ model: "provider/plain", tries: 1 },
	]);

	// Boundary: exactly 5 rungs and exactly 10 tries total.
	const maxValid = resolveModelLadder({
		name: "maxed",
		file: "/tmp/maxed.md",
		models: "plain x2, plain x2, plain x2, plain x2, plain x2",
	}, aliases);
	assert.equal(maxValid?.length, 5);
	assert.equal(maxValid?.reduce((s, r) => s + r.tries, 0), 10);

	// Persona without models: returns undefined.
	assert.equal(resolveModelLadder({ name: "single", file: "/tmp/single.md", model: "plain" }, aliases), undefined);
});

test("planning rejects invalid ladders naming persona file, field, and offending entry", t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			cheap: { model: "test-provider/cheap", thinking: "low" },
			strong: { model: "test-provider/strong", thinking: "high" },
		},
	});

	const cases: Array<{ name: string; frontmatter: string[]; expectedField: RegExp; expectedEntry: RegExp }> = [
		{ name: "both-fields", frontmatter: ["model: cheap", "models: strong x2"], expectedField: /"model", "models"/, expectedEntry: /strong x2/ },
		{ name: "empty-both", frontmatter: ["model:", "models: strong x2"], expectedField: /"model", "models"/, expectedEntry: /strong x2/ },
		{ name: "empty-list", frontmatter: ["models:"], expectedField: /"models"/, expectedEntry: /""/ },
		{ name: "spaces-list", frontmatter: ['models: "   "'], expectedField: /"models"/, expectedEntry: /"   "/ },
		{ name: "empty-entry", frontmatter: ["models: cheap, , strong"], expectedField: /"models"/, expectedEntry: /entry #2/ },
		{ name: "trailing-comma", frontmatter: ["models: cheap,"], expectedField: /"models"/, expectedEntry: /entry #2/ },
		{ name: "zero-count", frontmatter: ["models: cheap x0"], expectedField: /"models"/, expectedEntry: /cheap x0/ },
		{ name: "huge-count", frontmatter: ["models: cheap x99999999999999999999"], expectedField: /"models"/, expectedEntry: /cheap x99999999999999999999.*exceeds maximum of 10 tries/ },
		{ name: "leading-zero", frontmatter: ["models: cheap x02"], expectedField: /"models"/, expectedEntry: /cheap x02/ },
		{ name: "negative-count", frontmatter: ["models: cheap x-1"], expectedField: /"models"/, expectedEntry: /cheap x-1/ },
		{ name: "decimal-count", frontmatter: ["models: cheap x2.5"], expectedField: /"models"/, expectedEntry: /cheap x2\.5/ },
		{ name: "alpha-count", frontmatter: ["models: cheap xabc"], expectedField: /"models"/, expectedEntry: /cheap xabc/ },
		{ name: "uppercase-x", frontmatter: ["models: cheap X2"], expectedField: /"models"/, expectedEntry: /cheap X2/ },
		{ name: "missing-x", frontmatter: ["models: cheap 2"], expectedField: /"models"/, expectedEntry: /cheap 2/ },
		{ name: "extra-token", frontmatter: ["models: cheap x2 extra"], expectedField: /"models"/, expectedEntry: /cheap x2 extra/ },
		{ name: "unknown-alias", frontmatter: ["models: cheap, ghost x2"], expectedField: /"models"/, expectedEntry: /ghost x2/ },
		{ name: "bad-suffix", frontmatter: ["models: cheap:bogus x2"], expectedField: /"models"/, expectedEntry: /cheap:bogus x2/ },
		{ name: "six-rungs", frontmatter: ["models: cheap, cheap, cheap, cheap, cheap, strong"], expectedField: /"models"/, expectedEntry: /strong/ },
		{ name: "eleven-tries", frontmatter: ["models: cheap x6, strong x5"], expectedField: /"models"/, expectedEntry: /cheap x6, strong x5/ },
	];

	for (const tc of cases) {
		const file = writePersona(f.cwd, tc.name, tc.frontmatter);
		assert.throws(
			() => f.service.plan({
				topology: "chain",
				task: `Validate ${tc.name}`,
				project_cwd: f.cwd,
				agents: [{ persona: tc.name, sub_task: "work" }],
			}, model),
			error => {
				const msg = error instanceof Error ? error.message : String(error);
				assert.ok(msg.includes(file), `${tc.name}: missing file path in ${msg}`);
				assert.match(msg, tc.expectedField, `${tc.name}: missing field in ${msg}`);
				assert.match(msg, tc.expectedEntry, `${tc.name}: missing entry in ${msg}`);
				return true;
			},
		);
	}
});

test("maxRevisions ceiling caps ladders counting N tries as N-1 revisions without trimming", t => {
	const f = serviceFixture(t, ["helper"]);
	writeGlobalConfig(f.home, { graph: { ceilings: { maxRevisions: 3 } } });
	writeProjectConfig(f.cwd, {
		modelAliases: {
			cheap: { model: "test-provider/cheap", thinking: "low" },
			strong: { model: "test-provider/strong", thinking: "high" },
		},
	});
	// 4 tries = 3 revisions -> exactly at ceiling, allowed.
	writePersona(f.cwd, "at-ceiling", ["models: cheap x3, strong"]);
	const ok = f.service.plan({
		topology: "chain",
		task: "At ceiling",
		project_cwd: f.cwd,
		agents: [{ persona: "at-ceiling", sub_task: "work" }],
	}, model);
	assert.equal(ok.worst_case_attempts, 4);
	assert.deepEqual(ok.agents[0]?.model_ladder, [
		{ model: "test-provider/cheap", thinking: "low", tries: 3 },
		{ model: "test-provider/strong", thinking: "high", tries: 1 },
	]);

	// 5 tries = 4 revisions -> over ceiling, error and never trimmed.
	const overFile = writePersona(f.cwd, "over-ceiling", ["models: cheap x3, strong x2"]);
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Over ceiling",
			project_cwd: f.cwd,
			agents: [{ persona: "over-ceiling", sub_task: "work" }],
		}, model),
		error => {
			const msg = error instanceof Error ? error.message : String(error);
			assert.ok(msg.includes(overFile), msg);
			assert.match(msg, /"models"/, msg);
			assert.match(msg, /5 tries.*4 revisions/, msg);
			assert.match(msg, /maxRevisions ceiling \(3 revisions/, msg);
			assert.match(msg, /never trimmed/i, msg);
			return true;
		},
	);

	// Project-only ceiling caps ladders (no global ceiling).
	writeGlobalConfig(f.home, {});
	writeProjectConfig(f.cwd, {
		modelAliases: {
			cheap: { model: "test-provider/cheap", thinking: "low" },
			strong: { model: "test-provider/strong", thinking: "high" },
		},
		graph: { ceilings: { maxRevisions: 2 } },
	});
	const projectOverFile = writePersona(f.cwd, "project-over", ["models: cheap x2, strong x2"]);
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Over project ceiling",
			project_cwd: f.cwd,
			agents: [{ persona: "project-over", sub_task: "work" }],
		}, model),
		error => {
			const msg = error instanceof Error ? error.message : String(error);
			assert.ok(msg.includes(projectOverFile), msg);
			assert.match(msg, /maxRevisions ceiling \(2 revisions/, msg);
			assert.match(msg, /never trimmed/i, msg);
			return true;
		},
	);

	// Both ceilings set: the smaller (project) wins over a higher global ceiling.
	writeGlobalConfig(f.home, { graph: { ceilings: { maxRevisions: 5 } } });
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Project smaller than global",
			project_cwd: f.cwd,
			agents: [{ persona: "project-over", sub_task: "work" }],
		}, model),
		/maxRevisions ceiling \(2 revisions/,
	);

	// Both ceilings set: the smaller (global) wins over a higher project ceiling.
	writeGlobalConfig(f.home, { graph: { ceilings: { maxRevisions: 1 } } });
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Global smaller than project",
			project_cwd: f.cwd,
			agents: [{ persona: "at-ceiling", sub_task: "work" }],
		}, model),
		/maxRevisions ceiling \(1 revisions/,
	);
});

test("dry run shows resolved ladder rungs, worst-case attempts, and accepts offline model IDs", t => {
	const f = serviceFixture(t, ["helper", "implementer", "reviewer"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			nemochonk: { model: "http-offline/nemochonk-local" },
			opus: { model: "anthropic/claude-opus-4", thinking: "medium" },
		},
	});
	// Includes a valid full model ID for a server that is offline; planning must not probe it.
	writePersona(f.cwd, "climber", [
		"models: nemochonk x3, opus:high x2, ollama/offline-model:7b",
		"thinking: low",
	]);

	// Nodes outside loops only.
	const preview = f.service.plan({
		topology: "chain",
		task: "Climb offline ladder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "build it" },
			{ node_id: "summarize", persona: "helper", sub_task: "summarize" },
		],
	}, model);
	assert.equal(preview.worst_case_attempts, 7); // 6 ladder tries + 1 single-model node
	assert.ok(preview.fingerprint);
	assert.equal(preview.agents[0]?.model, "http-offline/nemochonk-local");
	assert.equal(preview.agents[0]?.thinking, "low");
	assert.equal(preview.agents[0]?.max_attempts, 6);
	assert.deepEqual(preview.agents[0]?.model_ladder, [
		{ model: "http-offline/nemochonk-local", thinking: "low", tries: 3 },
		{ model: "anthropic/claude-opus-4", thinking: "high", tries: 2 },
		{ model: "ollama/offline-model:7b", thinking: "low", tries: 1 },
	]);
	const rendered = formatPlan(preview);
	assert.match(rendered, /worst_case_attempts: 7/);
	assert.match(rendered, /model_ladder \(6 tries max\):/);
	assert.match(rendered, /1\. http-offline\/nemochonk-local \(thinking low\) x3/);
	assert.match(rendered, /2\. anthropic\/claude-opus-4 \(thinking high\) x2/);
	assert.match(rendered, /3\. ollama\/offline-model:7b \(thinking low\) x1/);

	// Ladder node outside an unrelated single-model review loop.
	const mixed = f.service.plan({
		topology: "graph",
		task: "Outside loop plus loop",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "prep", persona: "climber", sub_task: "prepare" },
			{ node_id: "build", persona: "implementer", sub_task: "build", depends_on: ["prep"] },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "review",
				depends_on: ["build"],
				decision: { on_reject: "build", max_revisions: 2 },
			},
		],
	}, model);
	// 3 nodes + 2 revisions * 2 loop members = 7; prep adds 5 extra tries -> 12.
	// With ticket 05, max_total_attempts defaults to the worst case when a ladder is present.
	assert.equal(mixed.max_total_attempts, 12);
	assert.equal(mixed.worst_case_attempts, 12);
	assert.match(formatPlan(mixed), /worst_case_attempts: 12/);

	// Ladder outside a loop plus a loop with decision.fallback reserves the fallback's 2 attempts.
	writePersona(f.cwd, "stronger", ["model: test-provider/stronger", "thinking: high"]);
	const withFallback = f.service.plan({
		topology: "graph",
		task: "Outside ladder plus fallback loop",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "prep", persona: "climber", sub_task: "prepare" },
			{ node_id: "build", persona: "implementer", sub_task: "build", depends_on: ["prep"] },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "review",
				depends_on: ["build"],
				decision: { on_reject: "build", max_revisions: 2, structured_review: true, fallback: { persona: "stronger" } },
			},
		],
	}, model);
	// 3 nodes + 2 revisions * 2 loop members + 2 fallback = 9; prep adds 5 extra tries -> 14.
	assert.equal(withFallback.max_total_attempts, 14);
	assert.equal(withFallback.worst_case_attempts, 14);
	assert.match(formatPlan(withFallback), /worst_case_attempts: 14/);

	// Explicit request cap below the uncapped need caps worst_case_attempts.
	const capped = f.service.plan({
		topology: "graph",
		task: "Explicit cap below need",
		project_cwd: f.cwd,
		max_total_attempts: 5,
		agents: [
			{ node_id: "prep", persona: "climber", sub_task: "prepare" },
			{ node_id: "build", persona: "implementer", sub_task: "build", depends_on: ["prep"] },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "review",
				depends_on: ["build"],
				decision: { on_reject: "build", max_revisions: 2 },
			},
		],
	}, model);
	assert.equal(capped.max_total_attempts, 5);
	assert.equal(capped.max_total_attempts_source, "request");
	assert.equal(capped.worst_case_attempts, 5);
	assert.match(formatPlan(capped), /worst_case_attempts: 5/);

	// Configured default above the uncapped need never inflates worst_case_attempts.
	writeProjectConfig(f.cwd, {
		modelAliases: {
			nemochonk: { model: "http-offline/nemochonk-local" },
			opus: { model: "anthropic/claude-opus-4", thinking: "medium" },
		},
		graph: { defaults: { maxTotalAttempts: 24 } },
	});
	const highDefault = f.service.plan({
		topology: "graph",
		task: "Configured default above need",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "prep", persona: "climber", sub_task: "prepare" },
			{ node_id: "build", persona: "implementer", sub_task: "build", depends_on: ["prep"] },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "review",
				depends_on: ["build"],
				decision: { on_reject: "build", max_revisions: 2 },
			},
		],
	}, model);
	assert.equal(highDefault.max_total_attempts, 24);
	assert.equal(highDefault.max_total_attempts_source, "project");
	assert.equal(highDefault.worst_case_attempts, 12);
	assert.match(formatPlan(highDefault), /worst_case_attempts: 12/);
});

test("changed ladder changes plan fingerprint while non-ladder plans keep theirs", t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			a: { model: "test-provider/model-a", thinking: "low" },
			b: { model: "test-provider/model-b", thinking: "high" },
		},
	});
	const plainReq = {
		topology: "graph" as const,
		task: "Plain run",
		project_cwd: f.cwd,
		agents: [{ node_id: "one", persona: "helper", sub_task: "do work" }],
	};
	const plainFp1 = f.service.plan(plainReq, model).fingerprint;
	assert.ok(plainFp1);
	// Adding an unused ladder persona file must not alter non-ladder plans.
	writePersona(f.cwd, "ladder", ["models: a x2, b"]);
	assert.equal(f.service.plan(plainReq, model).fingerprint, plainFp1);

	const ladderReq = {
		topology: "graph" as const,
		task: "Ladder run",
		project_cwd: f.cwd,
		agents: [{ node_id: "one", persona: "ladder", sub_task: "do work" }],
	};
	const fpInitial = f.service.plan(ladderReq, model).fingerprint!;
	assert.ok(fpInitial);
	assert.notEqual(fpInitial, plainFp1);

	// Changing try count changes fingerprint.
	writePersona(f.cwd, "ladder", ["models: a x3, b"]);
	const fpTries = f.service.plan(ladderReq, model).fingerprint!;
	assert.notEqual(fpTries, fpInitial);

	// Changing thinking level changes fingerprint.
	writePersona(f.cwd, "ladder", ["models: a:medium x3, b"]);
	const fpThinking = f.service.plan(ladderReq, model).fingerprint!;
	assert.notEqual(fpThinking, fpTries);

	// Changing model order changes fingerprint.
	writePersona(f.cwd, "ladder", ["models: b, a:medium x3"]);
	const fpOrder = f.service.plan(ladderReq, model).fingerprint!;
	assert.notEqual(fpOrder, fpThinking);
});

test("direct review loops and Factory publication accept ladders", async t => {
	const f = serviceFixture(t, ["implementer", "reviewer", "helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			cheap: { model: "test-provider/cheap", thinking: "low" },
			strong: { model: "test-provider/strong", thinking: "high" },
		},
	});
	writePersona(f.cwd, "climber", ["models: cheap x2, strong"]);

	const directReq = {
		topology: "chain" as const,
		task: "Allow direct launch",
		project_cwd: f.cwd,
		agents: [{ node_id: "work", persona: "climber", sub_task: "work" }],
	};
	// Dry run and staging work.
	const staged = f.service.stagePlan(directReq, model);
	assert.equal(staged.plan.worst_case_attempts, 3);
	assert.equal(staged.plan.max_total_attempts, 3);

	// Direct launch succeeds on version 13 with retain_hold_on_failure.
	const launched = await f.service.generate(directReq, model);
	assert.equal(launched.version, 13);
	assert.equal(launched.ladder_budget?.max_total_attempts, 3);
	assert.deepEqual(launched.pane_manifest[0]?.model_ladder, [
		{ model: "test-provider/cheap", thinking: "low", tries: 2 },
		{ model: "test-provider/strong", thinking: "high", tries: 1 },
	]);

	// Lower explicit cap must cover every node's first attempt.
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Cap too low",
			project_cwd: f.cwd,
			max_total_attempts: 1,
			agents: [
				{ node_id: "one", persona: "climber", sub_task: "one" },
				{ node_id: "two", persona: "helper", sub_task: "two" },
			],
		}, model),
		/max_total_attempts.*cannot cover every node's first attempt/i,
	);

	// Staged-plan drift: changing a rung's alias target fails generateFromPlanId.
	const stagedForDrift = f.service.stagePlan(directReq, model);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			cheap: { model: "test-provider/cheap-v2", thinking: "low" },
			strong: { model: "test-provider/strong", thinking: "high" },
		},
	});
	await assert.rejects(
		() => f.service.generateFromPlanId(stagedForDrift.plan_id, undefined, model),
		/drifted since dry_run/i,
	);
	// Restore alias for the remaining checks.
	writeProjectConfig(f.cwd, {
		modelAliases: {
			cheap: { model: "test-provider/cheap", thinking: "low" },
			strong: { model: "test-provider/strong", thinking: "high" },
		},
	});

	// Ladder persona as review loop builder is accepted (tries replace max_revisions).
	const builderLoopPlan = f.service.plan({
		topology: "chain",
		task: "Loop builder ladder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "build" },
			{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build" } },
		],
	}, model);
	const reviewNode = builderLoopPlan.agents.find(a => a.node_id === "review")!;
	assert.equal(reviewNode.decision?.builder_ladder_tries, 3);
	assert.equal(reviewNode.decision?.max_revisions, 2);
	assert.equal(builderLoopPlan.worst_case_attempts, 6);

	// Setting max_revisions on a ladder-builder loop is a planning error.
	assert.throws(
		() => f.service.plan({
			topology: "chain",
			task: "Loop builder ladder with max_revisions",
			project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "climber", sub_task: "build" },
				{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build", max_revisions: 2 } },
			],
		}, model),
		/cannot set max_revisions.*model ladder/i,
	);

	// Combining a ladder builder with decision.fallback is accepted (ticket 10).
	const ladderWithFallback = f.service.plan({
		topology: "chain",
		task: "Loop builder ladder with fallback",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "climber", sub_task: "build" },
			{ node_id: "review", persona: "reviewer", sub_task: "review", decision: { on_reject: "build", structured_review: true, fallback: { persona: "implementer" } } },
		],
	}, model);
	assert.equal(ladderWithFallback.agents[1]!.decision?.fallback?.persona, "implementer");
	// climber has 3 tries (max_revisions = 2), single-model fallback adds 2 attempts => 2 + 2*2 + 2 = 8.
	assert.equal(ladderWithFallback.worst_case_attempts, 8);

	// A reviewer ladder adds its own extra tries without replacing the builder's revision limit.
	const reviewerLadder = f.service.plan({
		topology: "chain",
		task: "Loop reviewer ladder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "build" },
			{ node_id: "review", persona: "climber", sub_task: "review", decision: { on_reject: "build", max_revisions: 2 } },
		],
	}, model);
	assert.equal(reviewerLadder.worst_case_attempts, 8);
	assert.equal(reviewerLadder.agents[1]?.decision?.max_revisions, 2);

	// Ladder persona as fallback persona is accepted (ticket 10) and reserves 2 * fallback tries.
	const fallbackLadder = f.service.plan({
		topology: "chain",
		task: "Loop fallback ladder",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "implementer", sub_task: "build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "review",
				decision: { on_reject: "build", structured_review: true, fallback: { persona: "climber" } },
			},
		],
	}, model);
	assert.equal(fallbackLadder.agents[1]?.decision?.fallback?.model_ladder?.length, 2);
	// built-in default maxRevisions = 3, climber = 3 tries (2*3 = 6 attempts) => 2 + 3*2 + 6 = 14.
	assert.equal(fallbackLadder.worst_case_attempts, 14);

	// Factory publication accepts ladder personas outside a loop and freezes resolved rungs.
	const factoryDef = f.service.prepareDefinition(directReq, model);
	assert.deepEqual((factoryDef.agents[0] as { model_ladder?: unknown }).model_ladder, [
		{ model: "test-provider/cheap", thinking: "low", tries: 2 },
		{ model: "test-provider/strong", thinking: "high", tries: 1 },
	]);
	assert.equal(factoryDef.max_total_attempts, 3);

	// Factory inline personas accept `models` and validate it identically to file personas.
	const inlineDef = f.service.prepareDefinition({
		topology: "chain",
		task: "Inline ladder",
		project_cwd: f.cwd,
		personas: {
			inlineClimber: { system_prompt: "Climb.", models: "cheap x2, strong" },
		},
		agents: [{ node_id: "work", persona: "inlineClimber", sub_task: "work" }],
	}, model);
	assert.deepEqual((inlineDef.agents[0] as { model_ladder?: unknown }).model_ladder, [
		{ model: "test-provider/cheap", thinking: "low", tries: 2 },
		{ model: "test-provider/strong", thinking: "high", tries: 1 },
	]);
	assert.throws(
		() => f.service.prepareDefinition({
			topology: "chain",
			task: "Inline conflict",
			project_cwd: f.cwd,
			personas: {
				inlineClimber: { system_prompt: "Climb.", model: "cheap", models: "cheap x2, strong" },
			},
			agents: [{ node_id: "work", persona: "inlineClimber", sub_task: "work" }],
		}, model),
		/inline:inlineClimber.*cannot declare both/i,
	);
});

test("pure ladder module table: classifyAttemptOutcome and decideLadderStep", () => {
	// Outcome classification table.
	const cases: Array<{ name: string; input: Parameters<typeof classifyAttemptOutcome>[0]; expected: ReturnType<typeof classifyAttemptOutcome> }> = [
		{ name: "accepted success", input: { has_result: true, status: "success" }, expected: "successful" },
		{ name: "rejected success in loop", input: { has_result: true, status: "success", rejected: true }, expected: "rejected" },
		{ name: "partial counts as unsuccessful", input: { has_result: true, status: "partial" }, expected: "unsuccessful" },
		{ name: "reported failure", input: { has_result: true, status: "failure" }, expected: "unsuccessful" },
		{ name: "missing result / crash / timeout", input: { has_result: false, error: "timed out" }, expected: "unsuccessful" },
		{ name: "unreachable connection", input: { has_result: false, model_failure_cause: "connection" }, expected: "unreachable" },
		{ name: "unreachable auth", input: { has_result: false, model_failure_cause: "authentication" }, expected: "unreachable" },
		{ name: "unreachable quota", input: { has_result: false, model_failure_cause: "quota" }, expected: "unreachable" },
		{ name: "cancelled never uses a try", input: { cancelled: true }, expected: "not_counted" },
		{ name: "human wait never uses a try", input: { waiting_for_human: true }, expected: "not_counted" },
		{ name: "write scope blocked stops for attention", input: { has_result: true, status: "failure", write_scope_blocked: true }, expected: "stopped_for_attention" },
		{ name: "unproven stop stops for attention", input: { stop_unproven: true }, expected: "stopped_for_attention" },
		{ name: "interrupted launch stops for attention", input: { interrupted: true }, expected: "stopped_for_attention" },
	];
	for (const tc of cases) {
		assert.equal(classifyAttemptOutcome(tc.input), tc.expected, tc.name);
	}

	const ladder = [
		{ model: "test/m1", tries: 3 },
		{ model: "test/m2", thinking: "high", tries: 2 },
	];
	const att = (attempt: number, rung_index: number, try_in_rung: number, outcome: LadderAttemptRecord["outcome"], extra: Partial<LadderAttemptRecord> = {}): LadderAttemptRecord => ({
		attempt,
		instance_id: attempt === 1 ? "a1" : `a1-s${attempt}`,
		attempt_id: attempt === 1 ? "a1.1" : `a1-s${attempt}.${attempt}`,
		model: ladder[rung_index]!.model,
		rung_index,
		try_in_rung,
		outcome,
		...extra,
	});

	// Empty history starts at rung 0, try 1.
	assert.deepEqual(
		{ ...decideLadderStep({ ladder, attempts: [] }), reason: undefined },
		{ action: "fresh_same_rung", rung_index: 0, try_in_rung: 1, next_attempt: 1, model: "test/m1", reason: undefined },
	);

	// x3, x2 progression across failures.
	assert.equal(decideLadderStep({ ladder, attempts: [att(1, 0, 1, "unsuccessful")] }).action, "fresh_same_rung");
	const s2 = decideLadderStep({ ladder, attempts: [att(1, 0, 1, "unsuccessful"), att(2, 0, 2, "unsuccessful")] });
	assert.equal(s2.action, "fresh_same_rung");
	if (s2.action === "fresh_same_rung") {
		assert.equal(s2.rung_index, 0);
		assert.equal(s2.try_in_rung, 3);
		assert.equal(s2.next_attempt, 3);
	}
	const s3 = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unsuccessful"), att(2, 0, 2, "unsuccessful"), att(3, 0, 3, "unsuccessful")],
	});
	assert.equal(s3.action, "next_rung");
	if (s3.action === "next_rung") {
		assert.equal(s3.rung_index, 1);
		assert.equal(s3.try_in_rung, 1);
		assert.equal(s3.model, "test/m2");
		assert.equal(s3.thinking, "high");
	}
	const s4 = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unsuccessful"), att(2, 0, 2, "unsuccessful"), att(3, 0, 3, "unsuccessful"), att(4, 1, 1, "unsuccessful")],
	});
	assert.equal(s4.action, "fresh_same_rung");
	const s5 = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unsuccessful"), att(2, 0, 2, "unsuccessful"), att(3, 0, 3, "unsuccessful"),
			att(4, 1, 1, "unsuccessful"), att(5, 1, 2, "unsuccessful", { status: "failure", reason: "still broken" }),
		],
	});
	assert.equal(s5.action, "finished");
	if (s5.action === "finished") assert.equal(s5.final_outcome, "failure");

	// Success at any point finishes the node.
	const ok = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unsuccessful"), att(2, 0, 2, "successful", { status: "success" })],
	});
	assert.equal(ok.action, "finished");
	if (ok.action === "finished") assert.equal(ok.final_outcome, "success");

	// Partial uses up a try while tries remain, and stands on the last try.
	const partialRetry = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unsuccessful", { status: "partial", reason: "half done" })],
	});
	assert.equal(partialRetry.action, "fresh_same_rung");
	const partialLast = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unsuccessful"), att(2, 0, 2, "unsuccessful"), att(3, 0, 3, "unsuccessful"),
			att(4, 1, 1, "unsuccessful"), att(5, 1, 2, "unsuccessful", { status: "partial", reason: "usable partial" }),
		],
	});
	assert.equal(partialLast.action, "finished");
	if (partialLast.action === "finished") {
		assert.equal(partialLast.final_outcome, "partial");
		assert.equal(partialLast.last_partial_stands, true);
	}

	// Unreachable skips remaining tries on that rung immediately.
	const skip = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unsuccessful"), att(2, 0, 2, "unreachable", { model_failure_cause: "connection" })],
	});
	assert.equal(skip.action, "next_rung");
	if (skip.action === "next_rung") {
		assert.equal(skip.rung_index, 1);
		assert.equal(skip.model, "test/m2");
		assert.match(skip.reason, /skipped as unreachable/);
	}

	// All rungs unreachable with persona fallback hands off to fallback; without it finishes failure.
	const fb = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unreachable"), att(2, 1, 1, "unreachable")],
		has_persona_fallback: true,
	});
	assert.equal(fb.action, "persona_fallback");

	// Stopped for attention halts ladder.
	const attn = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "stopped_for_attention", { reason: "write scope blocked" })],
	});
	assert.equal(attn.action, "needs_attention");
	assert.match(attn.reason, /write scope blocked/);

	// Lower run-wide cap cuts ladder short and names the cap.
	const capped = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unsuccessful", { reason: "boom" })],
		remaining_run_budget: 0,
		cap_label: "max_total_attempts (2 from request)",
	});
	assert.equal(capped.action, "finished");
	if (capped.action === "finished") {
		assert.equal(capped.final_outcome, "exhausted");
		assert.equal(capped.capped_by, "max_total_attempts (2 from request)");
		assert.match(capped.reason, /max_total_attempts \(2 from request\)/);
	}

	// Review-loop rejection with tries remaining continues in session.
	const cont = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "rejected", { status: "success", reason: "fix test" })],
		in_review_loop: true,
	});
	assert.equal(cont.action, "continue_in_session");

	// Summary and handoff formatting.
	const summary = summarizeLadder({ ladder, attempts: [att(1, 0, 1, "unsuccessful", { reason: "syntax error" })] });
	assert.equal(summary.current_model, "test/m1");
	assert.equal(summary.current_try_in_rung, 2);
	assert.equal(summary.total_tries_used, 1);
	const history = formatLadderAttemptHistory([att(1, 0, 1, "unsuccessful", { status: "failure", reason: "syntax error" })]);
	assert.match(history, /Attempt 1 \(test\/m1, rung 1, try 1\): failure — syntax error/);
	assert.match(history, /Earlier changes remain in the checkout and may be rewritten/);
});

test("unreachable rungs: skippedLadderRungs, ended_unreachable, unreachable_models, and cap precedence", () => {
	const ladder = [
		{ model: "test/m1", tries: 3 },
		{ model: "test/m2", thinking: "high", tries: 2 },
	];
	const att = (attempt: number, rung_index: number, try_in_rung: number, outcome: LadderAttemptRecord["outcome"], extra: Partial<LadderAttemptRecord> = {}): LadderAttemptRecord => ({
		attempt,
		instance_id: attempt === 1 ? "a1" : `a1-s${attempt}`,
		attempt_id: attempt === 1 ? "a1.1" : `a1-s${attempt}.${attempt}`,
		model: ladder[rung_index]!.model,
		rung_index,
		try_in_rung,
		outcome,
		...extra,
	});

	// Skipping rung 1 does not count as an unsuccessful try and mentions unavailability.
	const skippedMidRung = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unsuccessful"),
			att(2, 0, 2, "unreachable", { model_failure_cause: "connection", reason: "Could not connect to the model provider" }),
		],
	});
	assert.equal(skippedMidRung.action, "next_rung");
	if (skippedMidRung.action === "next_rung") {
		assert.equal(skippedMidRung.rung_index, 1);
		assert.equal(skippedMidRung.try_in_rung, 1);
		assert.match(skippedMidRung.reason, /skipped as unreachable \(model unavailable\)/);
	}
	const midSummary = summarizeLadder({
		ladder,
		attempts: [
			att(1, 0, 1, "unsuccessful"),
			att(2, 0, 2, "unreachable", { model_failure_cause: "connection" }),
		],
	});
	assert.deepEqual(midSummary.used_tries_by_rung, [1, 0]);
	assert.equal(midSummary.total_tries_used, 1);
	assert.deepEqual(midSummary.skipped_rungs, [0]);

	// All rungs skipped as unreachable -> ended_unreachable: true, names every unreachable model.
	const allUnreach = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unreachable", { model_failure_cause: "connection", reason: "Could not connect to the model provider" }),
			att(2, 1, 1, "unreachable", { model_failure_cause: "authentication", reason: "Model provider authentication failed" }),
		],
	});
	assert.equal(allUnreach.action, "finished");
	if (allUnreach.action === "finished") {
		assert.equal(allUnreach.final_outcome, "failure");
		assert.equal(allUnreach.ended_unreachable, true);
		assert.deepEqual(allUnreach.unreachable_models, ["test/m1", "test/m2"]);
		assert.match(allUnreach.reason, /test\/m1, test\/m2/);
	}

	// All rungs unreachable with persona fallback still names the unreachable models.
	const fbAll = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unreachable"), att(2, 1, 1, "unreachable")],
		has_persona_fallback: true,
	});
	assert.equal(fbAll.action, "persona_fallback");
	assert.match(fbAll.reason, /test\/m1, test\/m2/);

	// Rung 1 exhausted normally, rung 2 (last remaining) skipped as unreachable -> ended_unreachable: true.
	const lastUnreach = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unsuccessful"),
			att(2, 0, 2, "unsuccessful"),
			att(3, 0, 3, "unsuccessful"),
			att(4, 1, 1, "unreachable", { model_failure_cause: "quota", reason: "Model provider usage quota or rate limit reached" }),
		],
	});
	assert.equal(lastUnreach.action, "finished");
	if (lastUnreach.action === "finished") {
		assert.equal(lastUnreach.final_outcome, "failure");
		assert.equal(lastUnreach.ended_unreachable, true);
		assert.deepEqual(lastUnreach.unreachable_models, ["test/m2"]);
		assert.match(lastUnreach.reason, /test\/m2/);
	}

	// Rung 1 skipped as unreachable, rung 2 exhausted normally -> NOT ended_unreachable.
	const earlierUnreach = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unreachable", { model_failure_cause: "connection" }),
			att(2, 1, 1, "unsuccessful"),
			att(3, 1, 2, "unsuccessful", { status: "failure", reason: "still broken" }),
		],
	});
	assert.equal(earlierUnreach.action, "finished");
	if (earlierUnreach.action === "finished") {
		assert.equal(earlierUnreach.final_outcome, "failure");
		assert.equal(earlierUnreach.ended_unreachable, undefined);
		assert.deepEqual(earlierUnreach.unreachable_models, ["test/m1"]);
		assert.match(earlierUnreach.reason, /skipped as unreachable: test\/m1/);
	}

	// Rung 1 skipped as unreachable, rung 2 ends partial -> last_partial_stands, NOT ended_unreachable.
	const partialAfterSkip = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unreachable", { model_failure_cause: "connection" }),
			att(2, 1, 1, "unsuccessful"),
			att(3, 1, 2, "unsuccessful", { status: "partial", reason: "half done" }),
		],
	});
	assert.equal(partialAfterSkip.action, "finished");
	if (partialAfterSkip.action === "finished") {
		assert.equal(partialAfterSkip.final_outcome, "partial");
		assert.equal(partialAfterSkip.last_partial_stands, true);
		assert.equal(partialAfterSkip.ended_unreachable, undefined);
		assert.deepEqual(partialAfterSkip.unreachable_models, ["test/m1"]);
	}

	// Capped by max_total_attempts after unreachable skip -> NOT ended_unreachable (treated as used up by ticket 13).
	const cappedAfterSkip = decideLadderStep({
		ladder,
		attempts: [att(1, 0, 1, "unreachable", { model_failure_cause: "connection" })],
		remaining_run_budget: 0,
		cap_label: "max_total_attempts (1 from request)",
	});
	assert.equal(cappedAfterSkip.action, "finished");
	if (cappedAfterSkip.action === "finished") {
		assert.equal(cappedAfterSkip.final_outcome, "exhausted");
		assert.equal(cappedAfterSkip.capped_by, "max_total_attempts (1 from request)");
		assert.equal(cappedAfterSkip.ended_unreachable, undefined);
		assert.deepEqual(cappedAfterSkip.unreachable_models, ["test/m1"]);
	}

	// skippedLadderRungs deduplicates and orders by 1-based rung number.
	assert.deepEqual(
		skippedLadderRungs([
			att(1, 1, 1, "unreachable", { model_failure_cause: "quota" }),
			att(2, 0, 1, "unsuccessful"),
			att(3, 0, 2, "unreachable", { model_failure_cause: "connection" }),
			att(4, 1, 2, "unreachable"),
		]),
		[
			{ rung: 1, model: "test/m1", cause: "connection" },
			{ rung: 2, model: "test/m2", cause: "quota" },
		],
	);

	// formatLadderAttemptHistory marks unreachable attempts as unavailable.
	const history = formatLadderAttemptHistory([
		att(1, 0, 1, "unreachable", { model_failure_cause: "connection", reason: "Could not connect to the model provider" }),
	]);
	assert.match(history, /Attempt 1 \(test\/m1, rung 1, try 1\): unavailable — skipped as unreachable \(connection\)/);

	// readLadderFinal validates optional ended_unreachable and unreachable_models strictly.
	const dir = mkdtempSync(join(tmpdir(), "ladder-final-validate-"));
	try {
		const base = {
			version: 1,
			run_id: "r1",
			node_id: "n1",
			root_instance_id: "a1",
			final_outcome: "failure",
			last_attempt: 1,
			last_instance_id: "a1",
			last_attempt_id: "a1.1",
			last_key: "a1",
			last_model: "test/m1",
			last_rung_index: 0,
			last_try_in_rung: 1,
			reason: "unreachable",
			finalized_at: new Date().toISOString(),
		};
		writeFileSync(ladderFinalPath(dir, "a1"), JSON.stringify({ ...base, ended_unreachable: true, unreachable_models: ["test/m1"] }));
		assert.equal(readLadderFinal(dir, "r1", "a1")?.ended_unreachable, true);
		writeFileSync(ladderFinalPath(dir, "a1"), JSON.stringify({ ...base, ended_unreachable: "yes" }));
		assert.throws(() => readLadderFinal(dir, "r1", "a1"), /Invalid ladder final record/);
		writeFileSync(ladderFinalPath(dir, "a1"), JSON.stringify({ ...base, unreachable_models: [123] }));
		assert.throws(() => readLadderFinal(dir, "r1", "a1"), /Invalid ladder final record/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("partial followed by unreachable remaining rungs ends partial with ended_unreachable and standing_attempt", () => {
	const ladder = [
		{ model: "test/m1", thinking: "low", tries: 1 },
		{ model: "test/m2", thinking: "high", tries: 2 },
	];
	const att = (
		attempt: number,
		rung_index: number,
		try_in_rung: number,
		outcome: LadderAttemptRecord["outcome"],
		extra: Partial<LadderAttemptRecord> = {},
	): LadderAttemptRecord => ({
		attempt,
		instance_id: attempt === 1 ? "n1" : `n1-s${attempt - 1}`,
		attempt_id: `${attempt === 1 ? "n1" : `n1-s${attempt - 1}`}.${attempt}`,
		model: ladder[rung_index]!.model,
		thinking: ladder[rung_index]!.thinking,
		rung_index,
		try_in_rung,
		outcome,
		...extra,
	});

	// Partial on rung 1, then rung 2 unreachable -> partial stands, ended_unreachable: true, names unreachable model.
	const partialThenUnreach = decideLadderStep({
		ladder,
		attempts: [
			att(1, 0, 1, "unsuccessful", { status: "partial", reason: "usable subset done" }),
			att(2, 1, 1, "unreachable", { model_failure_cause: "connection", reason: "Could not connect to the model provider" }),
		],
	});
	assert.equal(partialThenUnreach.action, "finished");
	if (partialThenUnreach.action === "finished") {
		assert.equal(partialThenUnreach.final_outcome, "partial");
		assert.equal(partialThenUnreach.last_partial_stands, true);
		assert.equal(partialThenUnreach.standing_instance_id, "n1");
		assert.equal(partialThenUnreach.standing_attempt_id, "n1.1");
		assert.equal(partialThenUnreach.ended_unreachable, true);
		assert.deepEqual(partialThenUnreach.unreachable_models, ["test/m2"]);
		assert.match(partialThenUnreach.reason, /test\/m2/);
		assert.match(partialThenUnreach.reason, /partial/);
	}

	// Partial then failure then unreachable -> failure (the last counted try was failure, not partial).
	const threeRung = [...ladder, { model: "test/m3", tries: 1 }];
	const partialFailUnreach = decideLadderStep({
		ladder: threeRung,
		attempts: [
			att(1, 0, 1, "unsuccessful", { status: "partial", reason: "partial work" }),
			att(2, 1, 1, "unsuccessful", { status: "failure", reason: "broke build" }),
			att(3, 1, 2, "unsuccessful", { status: "failure", reason: "still broken" }),
			{ attempt: 4, instance_id: "n1-s3", attempt_id: "n1-s3.4", model: "test/m3", rung_index: 2, try_in_rung: 1, outcome: "unreachable", model_failure_cause: "quota" },
		],
	});
	assert.equal(partialFailUnreach.action, "finished");
	if (partialFailUnreach.action === "finished") {
		assert.equal(partialFailUnreach.final_outcome, "failure");
		assert.equal(partialFailUnreach.standing_instance_id, undefined);
		assert.equal(partialFailUnreach.ended_unreachable, true);
	}

	// Rejected partial followed by unreachable -> failure WITH ended_unreachable: true (last remaining rung was unreachable).
	const rejectedPartial = decideLadderStep({
		ladder,
		in_review_loop: true,
		attempts: [
			att(1, 0, 1, "rejected", { status: "partial", reason: "rejected by reviewer", review_attempt: 1 }),
			att(2, 1, 1, "unreachable", { model_failure_cause: "connection" }),
		],
	});
	assert.equal(rejectedPartial.action, "finished");
	if (rejectedPartial.action === "finished") {
		assert.equal(rejectedPartial.final_outcome, "failure");
		assert.equal(rejectedPartial.standing_instance_id, "n1");
		assert.equal(rejectedPartial.standing_attempt_id, "n1.1");
		assert.equal(rejectedPartial.ended_unreachable, true);
	}

	// Rejected success BEFORE climb followed by unreachable -> failure, ended_unreachable: true, NO standing_instance_id (r2 Finding 2).
	const rejectedSuccessThenUnreach = decideLadderStep({
		ladder,
		in_review_loop: true,
		attempts: [
			att(1, 0, 1, "rejected", { status: "success", reason: "needs fixes", review_attempt: 1 }),
			att(2, 1, 1, "unreachable", { model_failure_cause: "connection" }),
		],
	});
	assert.equal(rejectedSuccessThenUnreach.action, "finished");
	if (rejectedSuccessThenUnreach.action === "finished") {
		assert.equal(rejectedSuccessThenUnreach.final_outcome, "failure");
		assert.equal(rejectedSuccessThenUnreach.standing_instance_id, undefined);
		assert.equal(rejectedSuccessThenUnreach.ended_unreachable, true);
	}

	// Approved standing partial followed by unreachable -> success WITHOUT ended_unreachable.
	const approvedPartial = decideLadderStep({
		ladder,
		in_review_loop: true,
		attempts: [
			att(1, 0, 1, "successful", { status: "partial", reason: "approved by reviewer", review_attempt: 1 }),
			att(2, 1, 1, "unreachable", { model_failure_cause: "connection" }),
		],
	});
	assert.equal(approvedPartial.action, "finished");
	if (approvedPartial.action === "finished") {
		assert.equal(approvedPartial.final_outcome, "success");
		assert.equal(approvedPartial.standing_instance_id, "n1");
		assert.equal(approvedPartial.standing_attempt_id, "n1.1");
		assert.equal(approvedPartial.ended_unreachable, undefined);
	}

	// Non-builder (reviewer/middle) whose pass 1 was successful and pass 2 is unreachable MUST climb (or fail unreachable), never reuse pass 1 (r2 Finding 1).
	const reviewerClimb = decideLadderStep({
		ladder,
		in_review_loop: false,
		attempts: [
			att(1, 0, 1, "successful", { status: "success", reason: "no good" }),
			att(2, 0, 1, "unreachable", { model_failure_cause: "connection" }),
		],
	});
	assert.equal(reviewerClimb.action, "next_rung");
	if (reviewerClimb.action === "next_rung") {
		assert.equal(reviewerClimb.model, "test/m2");
	}
	const reviewerNoRungLeft = decideLadderStep({
		ladder: [{ model: "test/m1", tries: 2 }],
		in_review_loop: false,
		attempts: [
			att(1, 0, 1, "successful", { status: "success", reason: "no good" }),
			att(2, 0, 1, "unreachable", { model_failure_cause: "connection" }),
		],
	});
	assert.equal(reviewerNoRungLeft.action, "finished");
	if (reviewerNoRungLeft.action === "finished") {
		assert.equal(reviewerNoRungLeft.final_outcome, "failure");
		assert.equal(reviewerNoRungLeft.ended_unreachable, true);
	}

	// With persona fallback, partial followed by unreachable still hands off to persona fallback.
	const withFallback = decideLadderStep({
		ladder,
		has_persona_fallback: true,
		attempts: [
			att(1, 0, 1, "unsuccessful", { status: "partial", reason: "partial work" }),
			att(2, 1, 1, "unreachable", { model_failure_cause: "connection" }),
		],
	});
	assert.equal(withFallback.action, "persona_fallback");
});

test("buildLadderReportHistory orders attempts, derives move reasons, marks skipped rungs, and attributes token usage by model", () => {
	const ladder = [
		{ model: "local/nemochonk", thinking: "low", tries: 2 },
		{ model: "anthropic/opus", thinking: "high", tries: 1 },
	];
	const attempts: LadderAttemptRecord[] = [
		{
			attempt: 1, instance_id: "b1", attempt_id: "b1.1", model: "local/nemochonk", thinking: "low",
			rung_index: 0, try_in_rung: 1, outcome: "unsuccessful", status: "failure", reason: "syntax error",
			usage: { status: "recorded", usage: { input: 100, cache_read: 10, cache_write: 5, output: 20, model: "local/nemochonk" } },
		},
		{
			attempt: 2, instance_id: "b1-s1", attempt_id: "b1-s1.2", model: "local/nemochonk", thinking: "low",
			rung_index: 0, try_in_rung: 2, outcome: "unreachable", model_failure_cause: "connection", reason: "Could not connect to the model provider",
		},
		{
			attempt: 3, instance_id: "b1-s2", attempt_id: "b1-s2.3", model: "anthropic/opus", thinking: "high",
			rung_index: 1, try_in_rung: 1, outcome: "successful", status: "success", reason: "all fixed",
			usage: { status: "recorded", usage: { input: 400, cache_read: 50, cache_write: 0, output: 80, model: "anthropic/opus" } },
		},
	];
	const history = buildLadderReportHistory(ladder, attempts);
	assert.equal(history.version, 1);
	assert.equal(history.attempts.length, 3);
	assert.equal(history.attempts[0]!.thinking, "low");
	assert.match(history.attempts[0]!.next_reason ?? "", /Retrying on local\/nemochonk/);
	assert.equal(history.attempts[1]!.outcome, "unreachable");
	assert.match(history.attempts[1]!.next_reason ?? "", /Escalating to anthropic\/opus/);
	assert.equal(history.attempts[2]!.next_reason, undefined);
	assert.deepEqual(history.skipped_rungs, [{ rung: 1, model: "local/nemochonk", cause: "connection" }]);
	assert.deepEqual(history.usage_by_model, [
		{ model: "anthropic/opus", input: 400, cache_read: 50, cache_write: 0, output: 80, attempts: 1 },
		{ model: "local/nemochonk", input: 100, cache_read: 10, cache_write: 5, output: 20, attempts: 1 },
	]);
	assert.equal(history.usage_unavailable_count, 0);

	// Unavailable completion usage is counted by reason, never zero-synthesized.
	const withUnavail = buildLadderReportHistory(ladder, [
		{
			attempt: 1, instance_id: "b1", attempt_id: "b1.1", model: "local/nemochonk", thinking: "low",
			rung_index: 0, try_in_rung: 1, outcome: "unsuccessful", status: "failure", reason: "no usage",
			usage: { status: "unavailable", reason: "usage_not_recorded" },
		},
	]);
	assert.deepEqual(withUnavail.usage_by_model, []);
	assert.equal(withUnavail.usage_unavailable_count, 1);
	assert.deepEqual(withUnavail.usage_unavailable_by_reason, { usage_not_recorded: 1 });
});
