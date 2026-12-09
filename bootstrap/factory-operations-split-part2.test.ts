import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { upstreamIndexPath, type UpstreamIndex } from "../bootstrap/contracts.ts";
import {
	createManagerAuthority,
	factoryOperations,
	revokeManagerAuthority,
} from "../factory/operations.ts";
import { deriveAttemptNodeCounts, projectFactoryTelemetry } from "../factory/telemetry.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { atomicJson, type BootstrapManifest } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" };
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("part 2 boundary: workflow-specific code moved out of factory/storage.ts and telemetry seam stays read-only", () => {
	const storageSrc = readFileSync(join(repoRoot, "factory", "storage.ts"), "utf8");
	const telemetrySrc = readFileSync(join(repoRoot, "factory", "telemetry.ts"), "utf8");
	const operationsSrc = readFileSync(join(repoRoot, "factory", "operations.ts"), "utf8");

	// Storage must not have runtime imports from sibling workflow or facade modules.
	assert.doesNotMatch(
		storageSrc,
		/^import\s+(?!type\b)[^;]*\bfrom\s+"\.\//m,
		"factory/storage.ts must not have runtime imports from sibling factory modules",
	);

	// Workflow-specific code moved out of factory/storage.ts per ticket 05 note.
	for (const removedSymbol of [
		"createManagerAuthority",
		"revokeManagerAuthority",
		"requireAuthority",
		"authorityMatches",
		"priorManagerCanStillRun",
		"encodeSettlement",
		"decodeSettlement",
		"encodeClearance",
		"decodeClearance",
		"CLEARANCE_ACTION",
		"heldReleasedAttempt",
		"assertOwnsBothHolds",
		"reconcileProvenNonRelease",
		"retireSupersededNonReleaseManagedRuns",
		"hasUnretiredSupersededManagedRun",
		"validateNonReleaseEvidence",
		"checkSelfSessionPreReleaseNonRelease",
		"verifyHistoricalNonReleaseRun",
		"validateSubmissionReference",
		"validateBrief",
		"MAX_BRIEF_BYTES",
		"MAX_QUEUED_INPUTS",
		"verifyQueueCompleteness",
		"waitingInputs",
		"firstWaitingInput",
		"queueOccupancy",
		"verifyQueueSummary",
	]) {
		assert.doesNotMatch(storageSrc, new RegExp(`\\b${removedSymbol}\\b`), `${removedSymbol} must live in its workflow module, not factory/storage.ts`);
	}

	// Telemetry projection seam must never touch repair-capable status paths or writable DB/mutating workflows.
	const telemetryCodeOnly = telemetrySrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
	assert.doesNotMatch(telemetryCodeOnly, /\bwaitForStatus\b/);
	assert.doesNotMatch(telemetryCodeOnly, /\bopenWritable(?:Db|WithCoord|WithOptionalCoord)\b/);
	assert.doesNotMatch(telemetryCodeOnly, /\bopenPreflightConnection\b/);
	assert.doesNotMatch(telemetryCodeOnly, /from\s+"\.\/(?:admission|launch|management|proposals|publication|settlement|storage)\.ts"/);
	assert.doesNotMatch(telemetryCodeOnly, /from\s+"\.\.\/bootstrap\/(?:lifecycle|recovery|cancellation)\.ts"/);

	// Facade delegates workflows to dedicated modules.
	for (const mod of [
		"./admission.ts",
		"./authority.ts",
		"./inspection.ts",
		"./launch.ts",
		"./management.ts",
		"./proposals.ts",
		"./publication.ts",
		"./requests.ts",
		"./settlement.ts",
	]) {
		assert.ok(operationsSrc.includes(mod), `factory/operations.ts facade must wire ${mod}`);
	}
});

test("telemetry projection seam derives read-only counts and degrades corrupt evidence to report-only errors", t => {
	const run = serviceFixture(t);
	const sessionDir = join(run.cwd, ".pi", "agent-sessions", "task-telemetry-1");
	mkdirSync(sessionDir, { recursive: true });
	const nowIso = new Date().toISOString();
	const manifest: BootstrapManifest = {
		version: 7,
		task_id: "task-telemetry-1",
		token: "tok-1",
		topology: "graph",
		project_cwd: run.cwd,
		session_dir: sessionDir,
		created_at: nowIso,
		status: "applied",
		phase: "released",
		host_backend: "herdr",
		workspace_id: "ws-1",
		pane_manifest: [
			{
				instance_id: "build",
				node_id: "build",
				persona_name: "first",
				kind: "agent",
				attempt_id: "build.2",
				depends_on: [],
			} as BootstrapManifest["pane_manifest"][number],
		],
	};
	atomicJson(join(sessionDir, "manifest.json"), manifest, true);
	const indexRecord: UpstreamIndex = {
		version: 2,
		run_id: "task-telemetry-1",
		updated_at: nowIso,
		entries: [
			{
				node_id: "build",
				instance_id: "build",
				attempt_id: "build.1",
				status: "success",
				completed_at: nowIso,
				result_path: join(sessionDir, "build.1.result.json"),
			},
			{
				node_id: "build",
				instance_id: "build",
				attempt_id: "build.2",
				status: "success",
				completed_at: nowIso,
				result_path: join(sessionDir, "build.2.result.json"),
			},
		],
	};
	atomicJson(upstreamIndexPath(sessionDir), indexRecord, true);

	const projection = projectFactoryTelemetry([
		{
			attempt_id: "att-1",
			task_id: "task-telemetry-1",
			canonical_checkout: run.cwd,
			release_authorized: true,
			state: "settled",
			manifest,
		},
		{
			attempt_id: "att-2",
			task_id: "task-unreleased",
			canonical_checkout: run.cwd,
			release_authorized: false,
			state: "proven_not_released",
		},
	]);
	assert.equal(projection.report_only, true);
	assert.equal(projection.status, "reserved");
	assert.deepEqual(projection.attempts[0]?.node_counts, [
		{ node_id: "build", attempts: 2, rollbacks: 1 },
	]);
	assert.equal(projection.attempts[0]?.node_counts_error, undefined);
	assert.equal(projection.attempts[1]?.node_counts, undefined);

	// Corrupt upstream-index.json stays report-only and never throws.
	writeFileSync(upstreamIndexPath(sessionDir), "{not json", "utf8");
	const corruptCounts = deriveAttemptNodeCounts({
		taskId: "task-telemetry-1",
		sessionDir,
		manifest,
		requirePresent: true,
	});
	assert.equal(corruptCounts.node_counts, undefined);
	assert.match(corruptCounts.node_counts_error ?? "", /Unusable upstream-index\.json/);
});

test("unknown factory_id on requests preserves pre-existing ReferenceError behavior", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Unknown factory requests check",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	ops({ action: "publish", name: "existing-fac", draft, sessionModel });
	assert.throws(
		() => ops({ action: "requests", factory_id: "does-not-exist" }),
		(err: unknown) => err instanceof ReferenceError,
	);
});

test("launch reservation and release authorization remain separate commits on single coord-attached connections", async t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Separate reservation and release commits",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const auth = createManagerAuthority({ pi_session_id: "mgr-split-2" });
	t.after(() => revokeManagerAuthority(auth));
	const setupOps = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const fac = setupOps({ action: "publish", name: "sep-commits", draft, sessionModel });
	setupOps({ action: "resume", factory_id: fac.factory_id, authority: auth });
	setupOps({ action: "submit", factory_id: fac.factory_id, reference: "ref-1", brief: "Brief one", authority: auth });

	// Fault at release_before_commit: reservation committed, release rolled back.
	const releaseFaultOps = factoryOperations(dbPath, run.service, {
		coordinationPath: coordPath,
		atLaunchCommit: phase => {
			if (phase === "release_before_commit") throw new Error("injected release fault");
		},
	});
	await assert.rejects(
		() => releaseFaultOps({ action: "launch", factory_id: fac.factory_id, authority: auth }),
		/injected release fault/,
	);
	const db = new DatabaseSync(dbPath, { readOnly: true });
	try {
		const row = db.prepare("SELECT state, release_authorized FROM factory_attempts WHERE factory_id = ?").get(fac.factory_id) as { state: string; release_authorized: number } | undefined;
		assert.ok(row, "reservation commit must persist even when release commit fails");
		assert.equal(row.release_authorized, 0);
		assert.ok(row.state === "failed_before_release" || row.state === "proven_not_released");
	} finally {
		db.close();
	}
});

test("input admission owns its transaction and rolls back completely on commit fault", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Admission rollback check",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const auth = createManagerAuthority({ pi_session_id: "mgr-admit-tx" });
	t.after(() => revokeManagerAuthority(auth));
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const fac = ops({ action: "publish", name: "admit-tx", draft, sessionModel });
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });

	const faultOps = factoryOperations(dbPath, run.service, {
		coordinationPath: coordPath,
		atCommit: phase => {
			if (phase === "before_commit") throw new Error("injected submit fault");
		},
	});
	assert.throws(
		() => faultOps({ action: "submit", factory_id: fac.factory_id, reference: "ref-fault", brief: "Will roll back", authority: auth }),
		/injected submit fault/,
	);
	const after = ops({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(after.queue.length, 0);
	assert.throws(
		() => ops({ action: "receipt", factory_id: fac.factory_id, reference: "ref-fault" }),
		/Receipt not found/,
	);
});
