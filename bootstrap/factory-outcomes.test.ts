import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { upstreamIndexPath, type UpstreamIndex } from "./contracts.ts";
import {
	buildAttemptRow,
	buildInputRow,
	buildStateRow,
	FACTORY_STORAGE_VERSION,
	inputRecordDigest,
	MISSING_OUTCOME_TABLE_ERROR,
	sha256Hex,
	type StoredInput,
	type StoredInputOutcome,
} from "./factory-records.ts";
import { atomicJson, resultPath, type BootstrapManifest } from "./session-store.ts";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { ensureCurrentSchema, openWritableDb } from "../factory/storage.ts";
import {
	formatFactoryMetricsJson,
	formatFactoryMetricsReport,
	hasAvailableQualityMetrics,
	projectFactoryMetrics,
} from "../factory/telemetry.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";

const typeboxUrl = `data:text/javascript,${encodeURIComponent('export const Type = new Proxy({}, {get: (_, name) => (...args) => ({kind: name, args})});')}`;
registerHooks({ resolve(specifier, _context, next) {
	return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, _context);
} });
const { default: registerBootstrap } = await import("../bootstrap.ts");

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" };

function makeFactoryFixture(t: test.TestContext) {
	const run = serviceFixture(t);
	const dir = run.root;
	const projectDir = run.cwd;
	const stateDir = join(dir, "state");
	mkdirSync(stateDir, { recursive: true });
	const storePath = join(stateDir, "factories.sqlite");
	const coordPath = join(stateDir, "factory-coordination.sqlite");

	const ops = factoryOperations(storePath, run.service, { coordinationPath: coordPath });
	const authority = createManagerAuthority({ pi_session_id: "sess-human-1" });
	t.after(() => revokeManagerAuthority(authority));

	const draft: GenerateRequest = {
		project_cwd: projectDir,
		topology: "graph",
		task: "Outcome fixture factory",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const published = ops({
		action: "publish",
		name: "outcome-factory",
		draft,
		sessionModel,
	});

	ops({ action: "resume", factory_id: published.factory_id, authority });

	const subSettled = ops({ action: "submit", factory_id: published.factory_id, authority, reference: "ref-settled", brief: "settled work" });
	const subCleared = ops({ action: "submit", factory_id: published.factory_id, authority, reference: "ref-cleared", brief: "cleared work" });
	const subQueued = ops({ action: "submit", factory_id: published.factory_id, authority, reference: "ref-queued", brief: "queued work" });
	const subDiscarded = ops({ action: "submit", factory_id: published.factory_id, authority, reference: "ref-discarded", brief: "discarded work" });

	// Set dispositions directly for fixture setup without running live subprocesses.
	const db = openWritableDb(storePath, false)!;
	try {
		ensureCurrentSchema(db);
		const updateDisposition = (inputId: string, disposition: StoredInput["disposition"]) => {
			const row = db.prepare(
				"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?",
			).get(inputId) as StoredInput;
			const updated = buildInputRow({
				input_id: row.input_id,
				factory_id: row.factory_id,
				reference: row.reference,
				queue_position: row.queue_position,
				bound_version: row.bound_version,
				disposition,
				brief: row.brief,
				brief_bytes: row.brief_bytes,
				brief_digest: row.brief_digest,
				accepted_at: row.accepted_at,
			});
			assert.equal(inputRecordDigest(updated), updated.record_digest);
			db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?")
				.run(updated.disposition, updated.record_digest, updated.input_id);
		};
		updateDisposition(subSettled.input_id, "settled");
		updateDisposition(subCleared.input_id, "cleared");
		updateDisposition(subDiscarded.input_id, "discarded");

		// Ensure state row is valid (no changes needed).
		const stateRow = db.prepare("SELECT factory_id, established, last_input_position, record_digest FROM factory_state WHERE factory_id = ?").get(published.factory_id) as { factory_id: string; established: 0 | 1; last_input_position: number; record_digest: string };
		assert.equal(stateRow.record_digest, buildStateRow(stateRow.factory_id, stateRow.established, stateRow.last_input_position).record_digest);

		// Add a settled attempt row so settlement-unchanged test covers factory_attempts too.
		const att = buildAttemptRow({
			attempt_id: "att_settled_1",
			factory_id: published.factory_id,
			input_id: subSettled.input_id,
			bound_version: "v1",
			request_id: "req_1",
			task_id: "task_1",
			canonical_checkout: projectDir,
			checkout_key: "dev:1:ino:1",
			state: "settled",
			release_authorized: 1,
			release_authorized_at: "2026-12-13T10:00:10.000Z",
			release_token_digest: sha256Hex("tok1"),
			release_nonce_digest: sha256Hex("nonce1"),
			error: null,
			created_at: "2026-12-13T10:00:05.000Z",
			updated_at: "2026-12-13T10:01:00.000Z",
		});
		db.prepare(
			"INSERT INTO factory_attempts (attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			att.attempt_id, att.factory_id, att.input_id, att.bound_version, att.request_id, att.task_id,
			att.canonical_checkout, att.checkout_key, att.state, att.release_authorized, att.release_authorized_at,
			att.release_token_digest, att.release_nonce_digest, att.error, att.created_at, att.updated_at, att.record_digest,
		);
	} finally {
		db.close();
	}

	return { dir, projectDir, stateDir, storePath, coordPath, ops, authority, factory: published, subSettled, subCleared, subQueued, subDiscarded };
}

function snapshotSettlementTables(storePath: string, coordPath: string) {
	const db = new DatabaseSync(storePath, { readOnly: true });
	try {
		const coord = existsSync(coordPath)
			? (() => {
				const cdb = new DatabaseSync(coordPath, { readOnly: true });
				try {
					return {
						checkout_holds: cdb.prepare("SELECT * FROM checkout_holds ORDER BY checkout_key").all(),
						managed_runs: cdb.prepare("SELECT * FROM managed_runs ORDER BY task_id").all(),
					};
				} finally {
					cdb.close();
				}
			})()
			: null;
		return {
			inputs: db.prepare("SELECT * FROM factory_inputs ORDER BY input_id").all(),
			attempts: db.prepare("SELECT * FROM factory_attempts ORDER BY attempt_id").all(),
			holds: db.prepare("SELECT * FROM factory_holds ORDER BY factory_id").all(),
			state: db.prepare("SELECT * FROM factory_state ORDER BY factory_id").all(),
			controls: db.prepare("SELECT * FROM factory_controls ORDER BY factory_id").all(),
			versions: db.prepare("SELECT * FROM factory_versions ORDER BY factory_id, version").all(),
			pointers: db.prepare("SELECT * FROM factory_pointers ORDER BY factory_id").all(),
			coord,
		};
	} finally {
		db.close();
	}
}

test("record_outcome rejects unsettled/discarded inputs and non-human callers, preserves history, and leaves settlement unchanged", t => {
	const fx = makeFactoryFixture(t);

	// 1. Rejected for an unsettled (queued) input.
	assert.throws(
		() => fx.ops({
			action: "record_outcome",
			factory_id: fx.factory.factory_id,
			input_id: fx.subQueued.input_id,
			outcome: "merged",
			caller: "human",
		}),
		/only settled or cleared inputs accept outcome records/i,
	);

	// 2. Rejected for a discarded input.
	assert.throws(
		() => fx.ops({
			action: "record_outcome",
			factory_id: fx.factory.factory_id,
			input_id: fx.subDiscarded.input_id,
			outcome: "abandoned",
			caller: "human",
		}),
		/only settled or cleared inputs accept outcome records/i,
	);

	// 3. Rejected for a non-human caller.
	assert.throws(
		() => fx.ops({
			action: "record_outcome",
			factory_id: fx.factory.factory_id,
			input_id: fx.subSettled.input_id,
			outcome: "merged",
			caller: "agent" as unknown as "human",
		}),
		/human-only/i,
	);

	// 4. Snapshot settlement tables before recording outcomes.
	const beforeSettlement = snapshotSettlementTables(fx.storePath, fx.coordPath);

	// 5. Record initial outcome on settled input and one on cleared input.
	const first = fx.ops({
		action: "record_outcome",
		factory_id: fx.factory.factory_id,
		input_id: fx.subSettled.input_id,
		outcome: "merged",
		note: "landed cleanly",
		caller: "human",
		recorded_by: "human:sess-1",
	});
	assert.equal(first.outcome.seq, 1);
	assert.equal(first.supersedes_seq, null);
	assert.equal(first.history_count, 1);
	assert.equal(first.disposition, "settled");

	const clearedOut = fx.ops({
		action: "record_outcome",
		factory_id: fx.factory.factory_id,
		input_id: fx.subCleared.input_id,
		outcome: "abandoned",
		caller: "human",
	});
	assert.equal(clearedOut.outcome.seq, 1);
	assert.equal(clearedOut.disposition, "cleared");

	// 6. Superseding record on settled input keeps full append-only history.
	const second = fx.ops({
		action: "record_outcome",
		factory_id: fx.factory.factory_id,
		input_id: fx.subSettled.input_id,
		outcome: "escaped-defect",
		note: "prod regression in parser",
		caller: "human",
		recorded_by: "human:sess-2",
	});
	assert.equal(second.outcome.seq, 2);
	assert.equal(second.supersedes_seq, 1);
	assert.equal(second.history_count, 2);
	assert.equal(second.disposition, "settled");

	// 7. Settlement tables are completely unchanged.
	const afterSettlement = snapshotSettlementTables(fx.storePath, fx.coordPath);
	assert.deepEqual(afterSettlement, beforeSettlement);

	// 8. SQLite keeps both append-only rows for settled input.
	const db = new DatabaseSync(fx.storePath, { readOnly: true });
	try {
		const rows = db.prepare(
			"SELECT outcome_id, outcome, note, seq, recorded_by FROM factory_input_outcomes WHERE factory_id = ? AND input_id = ? ORDER BY seq ASC",
		).all(fx.factory.factory_id, fx.subSettled.input_id) as unknown as Array<Pick<StoredInputOutcome, "outcome_id" | "outcome" | "note" | "seq" | "recorded_by">>;
		assert.equal(rows.length, 2);
		assert.equal(rows[0]!.outcome, "merged");
		assert.equal(rows[0]!.seq, 1);
		assert.equal(rows[1]!.outcome, "escaped-defect");
		assert.equal(rows[1]!.seq, 2);
		assert.equal(rows[1]!.recorded_by, "human:sess-2");
	} finally {
		db.close();
	}

	// 9. Passive inspection sees latest seq as current while preserving history.
	const inspection = fx.ops({ action: "inspect", factory_id: fx.factory.factory_id });
	const settledView = inspection.outcomes?.find(o => o.input_id === fx.subSettled.input_id);
	assert.ok(settledView);
	assert.equal(settledView.current.outcome, "escaped-defect");
	assert.equal(settledView.history_count, 2);
	assert.equal(settledView.history.length, 2);
	assert.equal(settledView.history[0]!.outcome, "merged");
	assert.equal(settledView.history[1]!.outcome, "escaped-defect");
	// Settlement disposition remains untouched and distinct from outcome.
	const settledReceipt = inspection.queue.find(q => q.input_id === fx.subSettled.input_id);
	assert.equal(settledReceipt?.disposition, "settled");

	// 10. Metrics coverage counts unique inputs (not history rows) and uses the latest superseding record (S1 / M8).
	const metrics = projectFactoryMetrics(inspection);
	assert.equal(metrics.outcomes.available, true);
	assert.equal(metrics.outcomes.settled_count, 2);
	assert.equal(metrics.outcomes.with_outcome_count, 2); // 2 unique inputs, NOT 3 rows
	assert.equal(metrics.outcomes.unrecorded_count, 0);
	assert.equal(metrics.outcomes.by_kind["escaped-defect"], 1);
	assert.equal(metrics.outcomes.by_kind.merged, 0);
	assert.equal(metrics.outcomes.by_kind.abandoned, 1);

	// 11. Tampering with `note` directly in SQLite triggers outcome_evidence_error via digest validation (S1 / M4 / M12).
	const tamperDb = openWritableDb(fx.storePath, false)!;
	try {
		tamperDb.prepare("UPDATE factory_input_outcomes SET note = 'tampered note' WHERE outcome_id = ?")
			.run(second.outcome.outcome_id);
	} finally {
		tamperDb.close();
	}
	const tamperedInspection = fx.ops({ action: "inspect", factory_id: fx.factory.factory_id });
	assert.ok(tamperedInspection.outcome_evidence_error, "expected outcome_evidence_error after tampering with note");
	assert.match(tamperedInspection.outcome_evidence_error, /corruption|mismatch/i);
	// Settlement and admission remain unaffected by outcome evidence error.
	assert.equal(tamperedInspection.queue.find(q => q.input_id === fx.subSettled.input_id)?.disposition, "settled");
});

test("outcome rows survive factory deletion (tombstone) and new writes to deleted factories are rejected", async t => {
	const fx = makeFactoryFixture(t);
	fx.ops({
		action: "record_outcome",
		factory_id: fx.factory.factory_id,
		input_id: fx.subSettled.input_id,
		outcome: "merged",
		note: "pre-delete outcome",
		caller: "human",
	});

	// Clean up fixture blockers so deleteFactory succeeds (no synthetic orphan attempt, no open queued input).
	const db = openWritableDb(fx.storePath, false)!;
	try {
		db.prepare("DELETE FROM factory_attempts WHERE attempt_id = 'att_settled_1'").run();
		const q = db.prepare(
			"SELECT input_id, factory_id, reference, queue_position, bound_version, disposition, brief, brief_bytes, brief_digest, accepted_at, record_digest FROM factory_inputs WHERE input_id = ?",
		).get(fx.subQueued.input_id) as StoredInput;
		const discarded = buildInputRow({
			input_id: q.input_id,
			factory_id: q.factory_id,
			reference: q.reference,
			queue_position: q.queue_position,
			bound_version: q.bound_version,
			disposition: "discarded",
			brief: q.brief,
			brief_bytes: q.brief_bytes,
			brief_digest: q.brief_digest,
			accepted_at: q.accepted_at,
		});
		db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?")
			.run(discarded.disposition, discarded.record_digest, discarded.input_id);
	} finally {
		db.close();
	}

	// Delete the factory (writes tombstone, does not delete factories/factory_inputs/factory_input_outcomes).
	const delResult = await fx.ops({
		action: "delete",
		factory_id: fx.factory.factory_id,
		authority: fx.authority,
		confirm: async () => true,
	});
	assert.equal(delResult.deleted, true);

	// Outcome row is still readable via passive inspect and metrics projection.
	const inspection = fx.ops({ action: "inspect", factory_id: fx.factory.factory_id });
	assert.equal(inspection.deleted, true);
	assert.equal(inspection.outcomes?.length, 1);
	assert.equal(inspection.outcomes![0]!.current.outcome, "merged");
	const metrics = projectFactoryMetrics(inspection);
	assert.equal(metrics.outcomes.with_outcome_count, 1);
	assert.equal(metrics.outcomes.by_kind.merged, 1);

	// Recording a new outcome on a deleted factory is rejected by guardFactoryMutation.
	assert.throws(
		() => fx.ops({
			action: "record_outcome",
			factory_id: fx.factory.factory_id,
			input_id: fx.subCleared.input_id,
			outcome: "abandoned",
			caller: "human",
		}),
		/deleted/i,
	);
});

test("missing factory_input_outcomes table on v14 store surfaces MISSING_OUTCOME_TABLE_ERROR on write and passive read", t => {
	const fx = makeFactoryFixture(t);
	const db = new DatabaseSync(fx.storePath);
	try {
		assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, FACTORY_STORAGE_VERSION);
		db.exec("DROP TABLE factory_input_outcomes;");
	} finally {
		db.close();
	}

	assert.throws(
		() => fx.ops({
			action: "record_outcome",
			factory_id: fx.factory.factory_id,
			input_id: fx.subSettled.input_id,
			outcome: "merged",
			caller: "human",
		}),
		new RegExp(MISSING_OUTCOME_TABLE_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
	);

	// Read-only inspect also fails closed with MISSING_OUTCOME_TABLE_ERROR without mutating.
	assert.throws(
		() => fx.ops({ action: "inspect", factory_id: fx.factory.factory_id }),
		new RegExp(MISSING_OUTCOME_TABLE_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
	);
});

test("quality rates carry 'N settled, M with outcome', token ledger mixes v10/v9/command without currency, and speed/cost disappear when quality is unavailable", t => {
	const dir = mkdtempSync(join(tmpdir(), "factory-outcomes-telemetry-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "repo");
	const taskId = "run-ledger-1";
	const sessionDir = join(checkout, ".pi", "agent-sessions", taskId);
	mkdirSync(sessionDir, { recursive: true });

	const manifest: BootstrapManifest = {
		version: 7,
		task_id: taskId,
		token: `tok-${taskId}`,
		topology: "team",
		project_cwd: checkout,
		session_dir: sessionDir,
		created_at: "2026-12-13T10:00:00.000Z",
		status: "applied",
		phase: "released",
		host_backend: "herdr",
		workspace_id: "ws-1",
		pane_manifest: [
			{ instance_id: "node-v10", node_id: "node-v10", persona_name: "builder", kind: "agent", attempt_id: "node-v10.1", depends_on: [] },
			{ instance_id: "node-v9", node_id: "node-v9", persona_name: "reviewer", kind: "agent", attempt_id: "node-v9.1", depends_on: [] },
			{ instance_id: "node-cmd", node_id: "node-cmd", persona_name: "command", kind: "command", command: "npm", args: ["test"], working_directory: checkout, attempt_id: "node-cmd.1", depends_on: [] },
		],
	} as unknown as BootstrapManifest;
	atomicJson(join(sessionDir, "manifest.json"), manifest, true);

	const v10Completion = {
		version: 10,
		identity: { run_id: taskId, instance_id: "node-v10", node_id: "node-v10", attempt_id: "node-v10.1", persona_name: "builder" },
		result: {
			agent_name: "builder",
			node_id: "node-v10",
			status: "success",
			summary: "built feature",
			detail: "",
			verification: [{ command: "npm test", result: "pass" }],
		},
		delivery: "sent",
		completed_at: "2026-12-13T10:03:00.000Z",
		usage: {
			input: 1200,
			cache_read: 400,
			cache_write: 100,
			output: 300,
			model: "anthropic/claude-sonnet-4",
		},
	};
	atomicJson(resultPath(sessionDir, "node-v10"), v10Completion, true);

	// Pre-ledger v7 completion (no usage field) -> must count as usage_unavailable (pre_ledger_version), never zero.
	const v9Completion = {
		version: 7,
		identity: { run_id: taskId, instance_id: "node-v9", node_id: "node-v9", attempt_id: "node-v9.1", persona_name: "reviewer" },
		result: {
			agent_name: "reviewer",
			node_id: "node-v9",
			status: "success",
			summary: "approved",
			detail: "",
			outputs: { verdict: "approve" },
		},
		delivery: "sent",
		completed_at: "2026-12-13T10:04:00.000Z",
	};
	writeFileSync(resultPath(sessionDir, "node-v9"), JSON.stringify(v9Completion, null, 2));

	// Command node completion -> none_by_design (command_node), skipped, never counted as unavailable.
	const cmdCompletion = {
		version: 7,
		identity: { run_id: taskId, instance_id: "node-cmd", node_id: "node-cmd", attempt_id: "node-cmd.1", persona_name: "command" },
		result: {
			agent_name: "command",
			node_id: "node-cmd",
			status: "success",
			summary: "tests passed",
			detail: "",
			command_evidence: {
				version: 1,
				command: "npm",
				args: ["test"],
				working_directory: checkout,
				exit_code: 0,
				signal: null,
				started_at: "2026-12-13T10:04:20.000Z",
				finished_at: "2026-12-13T10:04:30.000Z",
				duration_ms: 10000,
				stdout_bytes: 0,
				stderr_bytes: 0,
			},
		},
		delivery: "sent",
		completed_at: "2026-12-13T10:04:30.000Z",
	};
	writeFileSync(resultPath(sessionDir, "node-cmd"), JSON.stringify(cmdCompletion, null, 2));

	const index: UpstreamIndex = {
		version: 2,
		run_id: taskId,
		updated_at: "2026-12-13T10:05:00.000Z",
		entries: [
			{ node_id: "node-v10", instance_id: "node-v10", persona_name: "builder", attempt_id: "node-v10.1", status: "success", summary: "built feature", completed_at: "2026-12-13T10:03:00.000Z", result_path: resultPath(sessionDir, "node-v10"), result_hash: "h1", verification: [{ command: "npm test", result: "pass" }] },
			{ node_id: "node-v9", instance_id: "node-v9", persona_name: "reviewer", attempt_id: "node-v9.1", status: "success", summary: "approved", completed_at: "2026-12-13T10:04:00.000Z", result_path: resultPath(sessionDir, "node-v9"), result_hash: "h2", verification: [] },
			{ node_id: "node-cmd", instance_id: "node-cmd", persona_name: "command", kind: "command", attempt_id: "node-cmd.1", status: "success", summary: "tests passed", completed_at: "2026-12-13T10:04:30.000Z", result_path: resultPath(sessionDir, "node-cmd"), result_hash: "h3", verification: [] },
		],
	} as unknown as UpstreamIndex;
	atomicJson(upstreamIndexPath(sessionDir), index, true);

	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_cov", name: "coverage-factory" },
			queue: [
				{ input_id: "in_1", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" },
				{ input_id: "in_2", accepted_at: "2026-12-13T10:01:00.000Z", disposition: "cleared" },
			],
			attempts: [
				{
					attempt_id: "att_1",
					input_id: "in_1",
					bound_version: "v1",
					task_id: taskId,
					canonical_checkout: checkout,
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:00:10.000Z",
					created_at: "2026-12-13T10:00:05.000Z",
					updated_at: "2026-12-13T10:05:00.000Z",
					settlement: { settled_at: "2026-12-13T10:05:00.000Z" },
				},
			],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
			outcomes: [], // M = 0 must NEVER read as clean!
		},
		{ now: "2026-12-13T10:06:00.000Z" },
	);

	// Token ledger totals & usage-unavailable accounting.
	assert.equal(projection.token_ledger.available, true, `token_ledger was unavailable: ${JSON.stringify(projection.token_ledger)}`);
	assert.deepEqual(projection.token_ledger.totals, {
		input: 1200,
		cache_read: 400,
		cache_write: 100,
		output: 300,
	});
	assert.equal(projection.token_ledger.recorded_attempts, 1);
	assert.equal(projection.token_ledger.usage_unavailable_count, 1);
	assert.equal(projection.token_ledger.usage_unavailable_by_reason.pre_ledger_version, 1, `reasons: ${JSON.stringify(projection.token_ledger.usage_unavailable_by_reason)}`);
	assert.equal(projection.token_ledger.command_nodes_skipped, 1);
	assert.deepEqual(projection.token_ledger.models, ["anthropic/claude-sonnet-4"]);

	// Every quality rate carries "2 settled, 0 with outcome" in BOTH JSON and human report.
	for (const key of [
		"exhaustion_rate",
		"operator_clearance_rate",
		"first_pass_approval_rate",
		"rollbacks_per_bound_version",
		"check_and_command_failure_rate",
		"human_intervention_rate",
	] as const) {
		assert.deepEqual(projection.metrics[key].outcome_coverage, {
			available: true,
			settled_count: 2,
			with_outcome_count: 0,
			label: "2 settled, 0 with outcome",
		});
	}

	const report = formatFactoryMetricsReport(projection);
	const coverageOccurrences = report.match(/2 settled, 0 with outcome/g) ?? [];
	assert.ok(coverageOccurrences.length >= 6, `Expected >= 6 coverage suffixes in report, got ${coverageOccurrences.length}:\n${report}`);
	assert.match(report, /Token ledger: input=1200, cache_read=400, cache_write=100, output=300 \(recorded=1 node completion, usage_unavailable=1 \[pre_ledger_version: 1\], command_nodes=1, models=anthropic\/claude-sonnet-4\)/);
	assert.match(report, /Outcome records \(separate from settlement\): 2 settled, 0 with outcome \(unrecorded=2\)/);

	// No currency figure anywhere in report or JSON.
	const jsonPayload = formatFactoryMetricsJson(projection);
	const jsonText = JSON.stringify(jsonPayload);
	assert.doesNotMatch(report, /\$|\busd\b|\bprice\b/i);
	assert.doesNotMatch(jsonText, /\$|\busd\b|\bprice\b|"cost"\s*:/i);
	assert.equal(jsonPayload.speed_and_cost_withheld, false);

	// Rendering-layer invariant: mutate ALL quality rates to unavailable -> speed & token totals DISAPPEAR from BOTH surfaces.
	assert.equal(hasAvailableQualityMetrics(projection), true);
	const qualityUnavailable = {
		...projection,
		metrics: {
			...projection.metrics,
			exhaustion_rate: { ...projection.metrics.exhaustion_rate, available: false, status: "evidence_unavailable" as const, value: null },
			operator_clearance_rate: { ...projection.metrics.operator_clearance_rate, available: false, status: "evidence_unavailable" as const, value: null },
			first_pass_approval_rate: { ...projection.metrics.first_pass_approval_rate, available: false, status: "evidence_unavailable" as const, value: null },
			rollbacks_per_bound_version: { ...projection.metrics.rollbacks_per_bound_version, available: false, status: "evidence_unavailable" as const, value: null },
			check_and_command_failure_rate: { ...projection.metrics.check_and_command_failure_rate, available: false, status: "evidence_unavailable" as const, value: null },
			human_intervention_rate: { ...projection.metrics.human_intervention_rate, available: false, status: "evidence_unavailable" as const, value: null },
		},
	};
	assert.equal(hasAvailableQualityMetrics(qualityUnavailable), false);

	const withheldReport = formatFactoryMetricsReport(qualityUnavailable);
	assert.match(withheldReport, /Speed and token totals: withheld/);
	assert.doesNotMatch(withheldReport, /Queue wait:/);
	assert.doesNotMatch(withheldReport, /Cycle time:/);
	assert.doesNotMatch(withheldReport, /input=1200/);

	const withheldJson = formatFactoryMetricsJson(qualityUnavailable);
	assert.equal(withheldJson.speed_and_cost_withheld, true);
	assert.equal("token_ledger" in withheldJson, false);
	const withheldMetrics = withheldJson.metrics as Record<string, unknown>;
	assert.equal("queue_wait" in withheldMetrics, false);
	assert.equal("cycle_time" in withheldMetrics, false);
	assert.equal("blocked_head_time" in withheldMetrics, false);
	assert.equal("exhaustion_rate" in withheldMetrics, true);
});

test("/factory outcome command is human-only, rejects worker sessions and invalid outcomes, and registers no new dispatcher tool or factory_inspect action", async t => {
	const tools: Array<{ name: string; parameters?: unknown }> = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const notifications: Array<[string, string]> = [];
	const fx = makeFactoryFixture(t);

	const pi = {
		registerTool(tool: { name: string; parameters?: unknown }) { tools.push(tool); },
		registerCommand(name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, cmd); },
		on() {},
		events: { on() {}, emit() {} },
		sendUserMessage() {},
		appendEntry() {},
	};
	const origEnv = process.env.PI_BOOTSTRAP_STATE_DIR;
	const origAgentEnv = process.env.PI_BOOTSTRAP_AGENT_SESSION;
	process.env.PI_BOOTSTRAP_STATE_DIR = fx.stateDir;
	delete process.env.PI_BOOTSTRAP_AGENT_SESSION;
	t.after(() => {
		if (origEnv === undefined) delete process.env.PI_BOOTSTRAP_STATE_DIR;
		else process.env.PI_BOOTSTRAP_STATE_DIR = origEnv;
		if (origAgentEnv === undefined) delete process.env.PI_BOOTSTRAP_AGENT_SESSION;
		else process.env.PI_BOOTSTRAP_AGENT_SESSION = origAgentEnv;
	});

	registerBootstrap(pi as unknown as Parameters<typeof registerBootstrap>[0]);

	// Zero new dispatcher tools; no outcome tool or action registered.
	assert.equal(tools.some(tool => /outcome/i.test(tool.name)), false);
	const inspectTool = tools.find(tool => tool.name === "factory_inspect");
	assert.ok(inspectTool);
	assert.doesNotMatch(JSON.stringify(inspectTool.parameters ?? {}), /outcome/i);

	const cmd = commands.get("factory")!;
	const ctx = {
		cwd: fx.projectDir,
		hasUI: true,
		ui: {
			notify(msg: string, level = "info") { notifications.push([msg, level]); },
			setStatus() {},
		},
		sessionManager: {
			getSessionId: () => "human-cli-42",
			getSessionFile: () => join(fx.dir, "cli-session.jsonl"),
		},
	};

	// Invalid outcome kind rejected.
	await cmd.handler(`outcome ${fx.factory.factory_id} ${fx.subSettled.input_id} bogus`, ctx);
	assert.equal(notifications.at(-1)?.[1], "error");
	assert.match(notifications.at(-1)![0], /Invalid outcome/);

	// Worker (non-human) session rejected.
	const origArgv = process.argv;
	process.argv = [...origArgv, "--bootstrap-worker-config", "/tmp/fake-worker.json"];
	try {
		await cmd.handler(`outcome ${fx.factory.factory_id} ${fx.subSettled.input_id} merged`, ctx);
	} finally {
		process.argv = origArgv;
	}
	assert.equal(notifications.at(-1)?.[1], "error");
	assert.match(notifications.at(-1)![0], /human-only/i);

	// Human invocation succeeds with multi-word note and shows settlement state separately.
	await cmd.handler(`outcome ${fx.factory.factory_id} ${fx.subSettled.input_id} reverted broke staging deploy`, ctx);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	assert.match(notifications.at(-1)![0], /reverted/);
	assert.match(notifications.at(-1)![0], /Settlement state \(unchanged\): settled/);
	assert.match(notifications.at(-1)![0], /Note: broke staging deploy/);

	// Verify recorded_by captured the human session ID.
	const inspection = fx.ops({ action: "inspect", factory_id: fx.factory.factory_id });
	const rec = inspection.outcomes?.find(o => o.input_id === fx.subSettled.input_id);
	assert.equal(rec?.current.recorded_by, "human:human-cli-42");
});

test("outcome_evidence_error renders as unavailable (never known zero) on all quality lines and JSON (S2)", () => {
	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_unavail", name: "unavail-outcomes" },
			queue: [
				{ input_id: "in_1", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" },
				{ input_id: "in_2", accepted_at: "2026-12-13T10:01:00.000Z", disposition: "cleared" },
			],
			attempts: [],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
			outcome_evidence_error: "Outcome record digest mismatch",
			outcomes: [
				{
					input_id: "in_1",
					current: {
						outcome_id: "out_1",
						factory_id: "fac_unavail",
						input_id: "in_1",
						outcome: "merged",
						note: null,
						recorded_at: "2026-12-13T10:02:00.000Z",
						recorded_by: "human",
						seq: 1,
						record_digest: "bad",
					},
					history_count: 1,
					history: [],
				},
			],
		},
		{ now: "2026-12-13T10:03:00.000Z" },
	);

	assert.equal(projection.outcomes.available, false);
	assert.equal(projection.outcomes.with_outcome_count, null);
	assert.equal(projection.outcomes.unrecorded_count, null);
	assert.equal(projection.outcomes.coverage_label, "2 settled, outcome evidence unavailable");

	for (const key of [
		"exhaustion_rate",
		"operator_clearance_rate",
		"first_pass_approval_rate",
		"rollbacks_per_bound_version",
		"check_and_command_failure_rate",
		"human_intervention_rate",
	] as const) {
		assert.deepEqual(projection.metrics[key].outcome_coverage, {
			available: false,
			settled_count: 2,
			with_outcome_count: null,
			label: "2 settled, outcome evidence unavailable",
		});
	}

	const report = formatFactoryMetricsReport(projection);
	const unavailOccurrences = report.match(/2 settled, outcome evidence unavailable/g) ?? [];
	assert.equal(unavailOccurrences.length, 6, `Expected 6 unavailable coverage suffixes:\n${report}`);
	assert.doesNotMatch(report, /2 settled, 0 with outcome/);
	assert.match(report, /Outcome records: evidence unavailable \(Outcome record digest mismatch\)/);

	const json = formatFactoryMetricsJson(projection) as {
		outcomes: { available: boolean; with_outcome_count: number | null };
		metrics: Record<string, { outcome_coverage?: { available: boolean; with_outcome_count: number | null; label: string } }>;
	};
	assert.equal(json.outcomes.available, false);
	assert.equal(json.outcomes.with_outcome_count, null);
	assert.equal(json.metrics.exhaustion_rate?.outcome_coverage?.available, false);
	assert.equal(json.metrics.exhaustion_rate?.outcome_coverage?.with_outcome_count, null);
});

test("token ledger separates per-completion usage_unavailable from per-run runs_without_evidence and excludes not_released/superseded (S3)", t => {
	const dir = mkdtempSync(join(tmpdir(), "factory-outcomes-ledger-s3-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const checkout = join(dir, "repo");
	const taskId = "run-missing-idx";
	const sessionDir = join(checkout, ".pi", "agent-sessions", taskId);
	mkdirSync(sessionDir, { recursive: true });
	const manifest: BootstrapManifest = {
		version: 7,
		task_id: taskId,
		token: `tok-${taskId}`,
		topology: "team",
		project_cwd: checkout,
		session_dir: sessionDir,
		created_at: "2026-12-13T10:00:00.000Z",
		status: "applied",
		phase: "released",
		host_backend: "herdr",
		workspace_id: "ws-1",
		pane_manifest: [
			{ instance_id: "node-1", node_id: "node-1", persona_name: "builder", kind: "agent", attempt_id: "node-1.1", depends_on: [] },
			{ instance_id: "node-cmd", node_id: "node-cmd", persona_name: "command", kind: "command", command: "npm", args: ["test"], working_directory: checkout, attempt_id: "node-cmd.1", depends_on: [] },
		],
	} as unknown as BootstrapManifest;
	atomicJson(join(sessionDir, "manifest.json"), manifest, true);
	// No upstream-index.json -> missing_upstream_index run-level bucket (NOT usage_unavailable_count).

	const projection = projectFactoryMetrics(
		{
			factory: { factory_id: "fac_s3", name: "ledger-s3-factory" },
			queue: [
				{ input_id: "in_1", accepted_at: "2026-12-13T10:00:00.000Z", disposition: "settled" },
			],
			attempts: [
				{
					attempt_id: "att_not_released",
					input_id: "in_1",
					bound_version: "v1",
					state: "admitted",
					release_authorized: false,
					release_authorized_at: null,
					created_at: "2026-12-13T10:00:01.000Z",
					updated_at: "2026-12-13T10:00:02.000Z",
				},
				{
					attempt_id: "att_superseded",
					input_id: "in_1",
					bound_version: "v1",
					state: "proven_not_released",
					release_authorized: false,
					release_authorized_at: null,
					created_at: "2026-12-13T10:00:03.000Z",
					updated_at: "2026-12-13T10:00:04.000Z",
				},
				{
					attempt_id: "att_missing_idx",
					input_id: "in_1",
					bound_version: "v1",
					task_id: taskId,
					canonical_checkout: checkout,
					state: "settled",
					release_authorized: true,
					release_authorized_at: "2026-12-13T10:00:10.000Z",
					created_at: "2026-12-13T10:00:05.000Z",
					updated_at: "2026-12-13T10:01:00.000Z",
					settlement: { settled_at: "2026-12-13T10:01:00.000Z" },
				},
			],
			capacity: { queue_used: 0, queue_limit: 10, factory_slot: "free", checkout_slot: "free" },
			head_status: { eligible: false, blocking_kind: "empty" },
			requests: [],
			outcomes: [],
		},
		{ now: "2026-12-13T10:02:00.000Z" },
	);

	assert.equal(projection.token_ledger.available, false);
	assert.equal(projection.token_ledger.totals, null);
	assert.equal(projection.token_ledger.recorded_attempts, 0);
	assert.equal(projection.token_ledger.usage_unavailable_count, 0);
	assert.deepEqual(projection.token_ledger.usage_unavailable_by_reason, {});
	assert.equal(projection.token_ledger.runs_without_evidence_count, 1);
	assert.deepEqual(projection.token_ledger.runs_without_evidence_by_reason, { missing_upstream_index: 1 });

	const report = formatFactoryMetricsReport(projection);
	const tokenLedgerLine = report.split("\n").find(line => line.startsWith("Token ledger:")) ?? "";
	assert.equal(tokenLedgerLine, "Token ledger: evidence unavailable (runs_without_evidence=1 [missing_upstream_index: 1])");
	assert.doesNotMatch(tokenLedgerLine, /not_released|superseded/);
});
