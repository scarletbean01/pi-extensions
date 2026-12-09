import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildTaskInputRecord } from "./contracts.ts";
import {
	assertLaunchTimeEvidencePinned,
	resolveLaunchTimeEvidence,
	summarizeLaunchTimeEvidence,
	validateLaunchTimeEvidenceForLaunch,
	verifyLaunchTimeEvidenceAtAdmission,
} from "./launch-evidence.ts";
import {
	BootstrapService,
	buildAgentPiArgs,
	executableOnPath,
	HOST_LAUNCH_CONCURRENCY,
	launchCommand,
	MAX_WAIT_MS,
	MissingSteeringSessionError,
	normalizeAgents,
	requestForm,
	selectAgents,
	shellQuote,
	STAGED_PLAN_MAX_BYTES,
	STAGED_PLAN_MAX_CLOCK_SKEW_MS,
	STAGED_PLAN_TTL_MS,
	STAGED_PLAN_VERSION,
	type ExecResult,
	type GenerateRequest,
	type PlannedNode,
	type PlanPreview,
	type RequestedAgent,
	type ResolvedNodeIsolation,
	type StagedPlanRecord,
} from "./lifecycle.ts";
import type { WorkerConfig } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("module boundary: lifecycle.ts delegates planning and launch while preserving compatibility exports", () => {
	const lifecycleSrc = readFileSync(join(repoRoot, "bootstrap", "lifecycle.ts"), "utf8");
	const planningSrc = readFileSync(join(repoRoot, "bootstrap", "planning.ts"), "utf8");
	const launchSrc = readFileSync(join(repoRoot, "bootstrap", "launch.ts"), "utf8");
	const evidenceSrc = readFileSync(join(repoRoot, "bootstrap", "launch-evidence.ts"), "utf8");
	const admissionSrc = readFileSync(join(repoRoot, "bootstrap", "node-admission.ts"), "utf8");

	// Compatibility exports remain callable/defined on lifecycle.ts.
	assert.equal(typeof BootstrapService, "function");
	assert.equal(typeof normalizeAgents, "function");
	assert.equal(typeof requestForm, "function");
	assert.equal(typeof selectAgents, "function");
	assert.equal(typeof shellQuote, "function");
	assert.equal(typeof buildAgentPiArgs, "function");
	assert.equal(typeof executableOnPath, "function");
	assert.equal(typeof launchCommand, "function");
	assert.equal(typeof MissingSteeringSessionError, "function");
	assert.equal(HOST_LAUNCH_CONCURRENCY, 4);
	assert.equal(MAX_WAIT_MS, 1_800_000);
	assert.equal(STAGED_PLAN_TTL_MS, 3_600_000);
	assert.equal(STAGED_PLAN_MAX_CLOCK_SKEW_MS, 5 * 60_000);
	assert.equal(STAGED_PLAN_MAX_BYTES, 512 * 1024);
	assert.equal(STAGED_PLAN_VERSION, 1);

	// Type-only check that compatibility types remain exported from lifecycle.ts.
	const _typeCheck: {
		execResult?: ExecResult;
		req?: GenerateRequest;
		planned?: PlannedNode;
		preview?: PlanPreview;
		requested?: RequestedAgent;
		isolation?: ResolvedNodeIsolation;
		staged?: StagedPlanRecord;
	} = {};
	assert.deepEqual(_typeCheck, {});

	// Facade delegates planning and launch to dedicated modules.
	assert.ok(lifecycleSrc.includes('from "./planning.ts"'));
	assert.ok(lifecycleSrc.includes('from "./launch.ts"'));
	assert.doesNotMatch(lifecycleSrc, /\bhost\.launchNode\b/, "Host node startup belongs in bootstrap/launch.ts");
	assert.doesNotMatch(lifecycleSrc, /\bpublishExclusive\(releasePath\b/, "release.json publication belongs in bootstrap/launch.ts");

	// Launch consumes prepared launch data, never PlanPreview.
	const launchCodeOnly = launchSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	assert.doesNotMatch(launchCodeOnly, /\bPlanPreview\b/, "bootstrap/launch.ts must consume prepared launch data, not PlanPreview");
	assert.match(launchCodeOnly, /\bPreparedPlan\b|\bPreparedLaunchData\b/);
	assert.match(launchCodeOnly, /\bassertLaunchTimeEvidencePinned\b/);
	assert.match(launchCodeOnly, /\bPromise\.allSettled\b/);

	// Planning never launches Host nodes or publishes release.json.
	const planningCodeOnly = planningSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	assert.doesNotMatch(planningCodeOnly, /\bhost\.launchNode\b/);
	assert.doesNotMatch(planningCodeOnly, /\brelease\.json\b/);
	assert.match(planningCodeOnly, /\bresolveLaunchTimeEvidence\b/);

	// Launch-time evidence seam stays decoupled from lifecycle/planning/launch and is wired into node admission.
	const evidenceCodeOnly = evidenceSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	assert.doesNotMatch(evidenceCodeOnly, /from\s+"\.\/(?:lifecycle|planning|launch)\.ts"/);
	assert.doesNotMatch(evidenceCodeOnly, /\bbeforeRelease\b\s*\(/);
	assert.match(admissionSrc, /from\s+"\.\/launch-evidence\.ts"/);
	assert.match(admissionSrc, /\bverifyLaunchTimeEvidenceAtAdmission\b/);
});

test("launch-time evidence seam resolves, validates pre-Host persistence, and verifies at admission", t => {
	const fx = serviceFixture(t);
	mkdirSync(join(fx.cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(fx.cwd, ".pi", "constraints.json"),
		JSON.stringify({
			version: 1,
			constraints: [
				{
					id: "c1",
					text: "Never skip deterministic checks",
					provenance: { note: "Operator policy" },
					status: "active",
				},
			],
		}, null, 2),
	);

	const evidence = resolveLaunchTimeEvidence({
		cwd: fx.cwd,
		constraints: ["Static constraint"],
		includeLearnedConstraints: true,
	});
	assert.ok(evidence.learned_constraints);
	assert.deepEqual(evidence.descriptors, [
		{ kind: "learned_constraints", digest: evidence.learned_constraints.digest },
	]);
	assert.deepEqual(summarizeLaunchTimeEvidence(evidence), {
		learned_constraints: {
			digest: evidence.learned_constraints.digest,
			used_ids: ["c1"],
		},
	});

	validateLaunchTimeEvidenceForLaunch(evidence, { learned_constraints: evidence.learned_constraints });
	assertLaunchTimeEvidencePinned({
		evidence,
		manifest: { learned_constraints: evidence.learned_constraints },
	});

	assert.throws(
		() => validateLaunchTimeEvidenceForLaunch(evidence, { learned_constraints: undefined }),
		/digest mismatch/i,
	);

	const cfg: WorkerConfig = {
		version: 9,
		task_id: "task-seam-1",
		token: "tok-1",
		session_dir: fx.root,
		project_cwd: fx.cwd,
		coms_dir: join(fx.root, "coms"),
		coms_project: "boot-task-seam-1",
		instance_id: "a1-first",
		node_id: "first",
		persona_name: "first",
		attempt_id: "a1-first.1",
		persona: "Prompt",
		expected_model: "test-provider/test-model",
		tools: ["read"],
		sub_task: "Run",
		topology: "team",
		collaboration_mode: "independent",
		failure_policy: "independent",
		startup_message: "bootstrap-start:tok-1:a1-first",
		ready_timeout_ms: 5000,
		task: "Task",
		constraints: ["Static constraint", "[c1] Never skip deterministic checks"],
		learned_constraints: evidence.learned_constraints,
	};
	const taskInput = buildTaskInputRecord({
		identity: { run_id: "task-seam-1", node_id: "first", persona_name: "first", attempt_id: "a1-first.1", instance_id: "a1-first" },
		brief: {
			task: "Task",
			goal: "Task",
			constraints: ["Static constraint", "[c1] Never skip deterministic checks"],
			learned_constraints: { digest: evidence.learned_constraints.digest, used_ids: ["c1"] },
		},
		assignment: { sub_task: "Run" },
		roster: [{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Run" }],
	});

	verifyLaunchTimeEvidenceAtAdmission(cfg, taskInput);

	const tamperedInput = buildTaskInputRecord({
		identity: taskInput.identity,
		brief: {
			...taskInput.brief,
			learned_constraints: { digest: "0".repeat(64), used_ids: ["c1"] },
		},
		assignment: taskInput.assignment,
		roster: taskInput.roster,
	});
	assert.throws(
		() => verifyLaunchTimeEvidenceAtAdmission(cfg, tamperedInput),
		/does not match worker config/i,
	);
});

test("planPreview preserves original agent entry key order (decision after output_contract)", t => {
	const fx = serviceFixture(t);
	const preview = fx.service.plan({
		project_cwd: fx.cwd,
		topology: "graph",
		task: "Key order check",
		agents: [
			{ persona: "first", node_id: "build", sub_task: "Build" },
			{
				persona: "second",
				node_id: "review",
				depends_on: ["build"],
				required_checks: ["tests"],
				decision: { on_reject: "build" },
				sub_task: "Review",
			},
		],
	}, { provider: "test-provider", id: "test-model" });
	const keys = Object.keys(preview.agents[1]!);
	const waitIdx = keys.indexOf("ownership_wait_for");
	const contractIdx = keys.indexOf("output_contract");
	const decisionIdx = keys.indexOf("decision");
	const checksIdx = keys.indexOf("required_checks");
	assert.ok(waitIdx >= 0 && contractIdx > waitIdx);
	assert.equal(decisionIdx, contractIdx + 1);
	assert.equal(checksIdx, decisionIdx + 1);
});
