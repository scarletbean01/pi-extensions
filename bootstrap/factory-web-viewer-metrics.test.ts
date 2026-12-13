import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { recordInputOutcome } from "../factory/outcomes.ts";
import { formatFactoryMetricsJson, projectFactoryMetrics } from "../factory/telemetry.ts";
import { sanitizeOperatorText } from "../factory/viewer/sanitize.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { atomicJson, completionRecord, resultPath } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

async function getJson(url: string) {
	const res = await fetch(url);
	const text = await res.text();
	return { status: res.status, headers: res.headers, text, body: JSON.parse(text) as Record<string, unknown> };
}

test("GET /api/factories/:id/metrics matches command JSON metrics/ledger/coverage verbatim, validates generated_at, scrubs text/identity metadata, and stays read-only", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

	// Parity note (N3): guaranteed for durable/settled evidence. The viewer intentionally
	// omits standalone `status` / `settlementObservations` per docs/factory-web-viewer.md.
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "METRICS_VIEWER_TASK",
		agents: [{ node_id: "build", persona: "builder", sub_task: "METRICS_VIEWER_SUBTASK" }],
	};
	const fac = ops({ action: "publish", name: "metrics-fac", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-metrics-viewer" });
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });

	const submitted = ops({ action: "submit", factory_id: fac.factory_id, authority: auth, reference: "ref-m1", brief: "METRICS_BRIEF_1" });
	await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const w1 = f.configs[0]!;
	atomicJson(
		resultPath(w1.session_dir, w1.instance_id),
		completionRecord(w1, { agent_name: "builder", status: "success", summary: "Done", detail: "" }, "none", new Date().toISOString()),
	);
	await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });

	recordInputOutcome(
		{ path: statePath },
		{
			factory_id: fac.factory_id,
			input_id: submitted.input_id,
			outcome: "merged",
			note: "Shipped cleanly",
			recorded_by: "alice@example.test",
			caller: "human",
		},
	);

	// Compute the exact command JSON via the same shared projection + renderer.
	const inspection = ops({ action: "inspect", factory_id: fac.factory_id });
	const expectedCommandJson = JSON.parse(JSON.stringify(formatFactoryMetricsJson(projectFactoryMetrics(inspection)))) as Record<string, unknown>;

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const beforeMs = Date.now();
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			const afterMs = Date.now();
			assert.equal(res.status, 200);
			assert.equal(res.headers.get("cache-control"), "no-store");
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");

			// N1 / M13: generated_at must be a valid ISO timestamp within [before, after].
			assert.equal(typeof res.body.generated_at, "string");
			const generatedAtMs = Date.parse(res.body.generated_at as string);
			assert.equal(Number.isFinite(generatedAtMs), true, `generated_at must be a valid date, got ${String(res.body.generated_at)}`);
			assert.match(res.body.generated_at as string, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
			assert.ok(generatedAtMs >= beforeMs - 1000 && generatedAtMs <= afterMs + 1000, `generated_at out of bounds: ${String(res.body.generated_at)}`);

			// All metric/ledger/coverage/withheld fields deep-equal the command JSON verbatim.
			assert.equal(res.body.report_only, expectedCommandJson.report_only);
			assert.equal(res.body.schema_version, expectedCommandJson.schema_version);
			assert.equal(res.body.factory_id, expectedCommandJson.factory_id);
			assert.equal(res.body.speed_and_cost_withheld, expectedCommandJson.speed_and_cost_withheld);
			assert.equal(res.body.speed_and_cost_withheld, false);
			assert.deepEqual(res.body.metrics, expectedCommandJson.metrics);
			assert.deepEqual(res.body.token_ledger, expectedCommandJson.token_ledger);

			// Outcome coverage counts match verbatim; free-text fields match sanitized form; actor/digest/history bodies dropped.
			const outcomes = res.body.outcomes as Record<string, unknown>;
			const expectedOutcomes = expectedCommandJson.outcomes as Record<string, unknown>;
			assert.equal(outcomes.available, true);
			assert.equal(outcomes.settled_count, 1);
			assert.equal(outcomes.with_outcome_count, 1);
			assert.equal(outcomes.coverage_label, "1 settled, 1 with outcome");
			assert.deepEqual(outcomes.by_kind, expectedOutcomes.by_kind);
			assert.equal(outcomes.unrecorded_count, expectedOutcomes.unrecorded_count);
			assert.equal(res.body.factory_name, sanitizeOperatorText(expectedCommandJson.factory_name as string, 128, [statePath]));

			const records = outcomes.records as Array<Record<string, unknown>>;
			assert.equal(records.length, 1);
			assert.equal(records[0]!.history_count, 1);
			assert.equal("history" in records[0]!, false, "full history bodies must be omitted");
			const current = records[0]!.current as Record<string, unknown>;
			assert.equal(current.outcome, "merged");
			assert.equal(current.note, "Shipped cleanly");
			assert.equal("recorded_by" in current, false, "recorded_by must not be exposed by viewer");
			assert.equal("record_digest" in current, false, "record_digest must not be exposed by viewer");
			assert.equal("outcome_id" in current, false, "outcome_id must not be exposed by viewer");
			assert.equal("factory_id" in current, false, "factory_id inside current must not be exposed by viewer");
		},
	);
});

test("metrics endpoint scrubs blocked paths, generic /home paths, and bidi control characters from notes and omits recorded_by (S1)", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "METRICS_PRIVACY_TASK",
		agents: [{ node_id: "build", persona: "builder", sub_task: "METRICS_PRIVACY_SUBTASK" }],
	};
	const fac = ops({ action: "publish", name: "metrics-privacy", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-metrics-privacy" });
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });

	const submitted = ops({ action: "submit", factory_id: fac.factory_id, authority: auth, reference: "ref-mp1", brief: "PRIVACY_BRIEF" });
	await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const w1 = f.configs[0]!;
	atomicJson(
		resultPath(w1.session_dir, w1.instance_id),
		completionRecord(w1, { agent_name: "builder", status: "success", summary: "Done", detail: "" }, "none", new Date().toISOString()),
	);
	await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });

	const dirtyNote = `state=${statePath} key=/home/someone/.ssh/id_rsa bidi=\u202Eevil`;
	recordInputOutcome(
		{ path: statePath },
		{
			factory_id: fac.factory_id,
			input_id: submitted.input_id,
			outcome: "merged",
			note: dirtyNote,
			recorded_by: "alice@example.test",
			caller: "human",
		},
	);
	// Second superseding record verifies history_count stays accurate without exposing history bodies.
	recordInputOutcome(
		{ path: statePath },
		{
			factory_id: fac.factory_id,
			input_id: submitted.input_id,
			outcome: "reverted",
			note: dirtyNote,
			recorded_by: "bob@example.test",
			caller: "human",
		},
	);

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			assert.equal(res.status, 200);
			assert.equal(res.text.includes(statePath), false, "viewer blocked statePath must be redacted");
			assert.equal(res.text.includes("/home/someone/.ssh/id_rsa"), false, "generic /home path must be redacted");
			assert.equal(res.text.includes("\u202E"), false, "bidi RLO control char must be scrubbed");
			assert.equal(res.text.includes("alice@example.test"), false, "historical recorded_by must not leak");
			assert.equal(res.text.includes("bob@example.test"), false, "current recorded_by must not leak");
			assert.match(res.text, /\[ctrl\]/, "bidi RLO should be replaced with [ctrl]");
			assert.match(res.text, /\[redacted-path\]/, "paths should be replaced with [redacted-path]");

			const outcomes = res.body.outcomes as Record<string, unknown>;
			const records = outcomes.records as Array<Record<string, unknown>>;
			assert.equal(records.length, 1);
			assert.equal(records[0]!.history_count, 2);
			assert.equal("history" in records[0]!, false);
		},
	);
});

test("metrics endpoint rejects non-GET methods with 405 and rejects non-identifier inputs and unknown factories", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "METRICS_METHOD_TASK",
		agents: [{ node_id: "build", persona: "builder", sub_task: "METRICS_METHOD_SUBTASK" }],
	};
	const fac = ops({ action: "publish", name: "metrics-methods", draft, sessionModel });

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
				const res = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/metrics`, { method });
				assert.equal(res.status, 405, `expected 405 for ${method}`);
				assert.equal(res.headers.get("allow"), "GET", `expected Allow: GET for ${method}`);
			}

			// Query parameters are rejected (identifier-only endpoint).
			for (const qs of ["?foo=bar", "?filter=open", "?version=v1", "?format=json"]) {
				const res = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/metrics${qs}`);
				assert.equal(res.status, 400, `expected 400 for query ${qs}`);
			}

			// Extra path segments are rejected.
			const extraSeg = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/metrics/extra`);
			assert.equal(extraSeg.status, 404);

			// Malformed / non-identifier factory ids are rejected.
			for (const badId of ["bad.id", "has%20space", "a;b", "a$b"]) {
				const res = await fetch(`${viewer.url}/api/factories/${badId}/metrics`);
				assert.equal(res.status, 404, `expected 404 for bad id ${badId}`);
			}

			// Unknown factory id returns 404.
			const unknown = await fetch(`${viewer.url}/api/factories/unknown_factory_id/metrics`);
			assert.equal(unknown.status, 404);
		},
	);
});

test("metrics endpoint enforces speed/cost withholding when no quality metric is available and reports evidence_unavailable", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "METRICS_EMPTY_TASK",
		agents: [{ node_id: "build", persona: "builder", sub_task: "METRICS_EMPTY_SUBTASK" }],
	};
	const fac = ops({ action: "publish", name: "metrics-empty", draft, sessionModel });

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			assert.equal(res.status, 200);
			assert.equal(res.body.speed_and_cost_withheld, true);
			assert.equal(typeof res.body.speed_and_cost_withheld_reason, "string");
			assert.equal("token_ledger" in res.body, false, "token_ledger must be omitted when withheld");

			const metrics = res.body.metrics as Record<string, Record<string, unknown>>;
			assert.equal("queue_wait" in metrics, false, "queue_wait must be omitted when withheld");
			assert.equal("cycle_time" in metrics, false, "cycle_time must be omitted when withheld");
			assert.equal("blocked_head_time" in metrics, false, "blocked_head_time must be omitted when withheld");

			for (const qualityKey of [
				"exhaustion_rate",
				"operator_clearance_rate",
				"first_pass_approval_rate",
				"rollbacks_per_bound_version",
				"check_and_command_failure_rate",
				"human_intervention_rate",
			]) {
				assert.equal(metrics[qualityKey]?.status, "evidence_unavailable", `${qualityKey} must report evidence_unavailable`);
				assert.equal(metrics[qualityKey]?.value, null, `${qualityKey} must have null value`);
			}
		},
	);
});

test("metrics endpoint degrades outcome coverage cleanly (available: false) when outcome evidence is unreadable", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "METRICS_OUTCOME_ERR_TASK",
		agents: [{ node_id: "build", persona: "builder", sub_task: "METRICS_OUTCOME_ERR_SUBTASK" }],
	};
	const fac = ops({ action: "publish", name: "metrics-corrupt-outcome", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-metrics-corrupt" });
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });

	const submitted = ops({ action: "submit", factory_id: fac.factory_id, authority: auth, reference: "ref-mc1", brief: "METRICS_CORRUPT_BRIEF" });
	await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const w1 = f.configs[0]!;
	atomicJson(
		resultPath(w1.session_dir, w1.instance_id),
		completionRecord(w1, { agent_name: "builder", status: "success", summary: "Done", detail: "" }, "none", new Date().toISOString()),
	);
	await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });

	recordInputOutcome(
		{ path: statePath },
		{
			factory_id: fac.factory_id,
			input_id: submitted.input_id,
			outcome: "merged",
			recorded_by: "operator",
			caller: "human",
		},
	);

	// Corrupt the outcome row's digest so reading outcomes produces outcome_evidence_error.
	const db = new DatabaseSync(statePath);
	try {
		db.prepare("UPDATE factory_input_outcomes SET record_digest = 'deadbeef' WHERE factory_id = ?").run(fac.factory_id);
	} finally {
		db.close();
	}

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			assert.equal(res.status, 200);
			const outcomes = res.body.outcomes as Record<string, unknown>;
			assert.equal(outcomes.available, false);
			assert.equal(outcomes.with_outcome_count, null);
			assert.equal(outcomes.coverage_label, "1 settled, outcome evidence unavailable");
			assert.equal(typeof outcomes.error, "string");
		},
	);
});

test("metrics endpoint returns 200 safeUnavailable when underlying store read fails (M11)", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

	// Create a store with an incompatible schema so inspect throws a non-Factory-not-found error.
	const db = new DatabaseSync(statePath);
	try {
		db.exec("PRAGMA user_version = 1; CREATE TABLE factories(factory_id TEXT, name TEXT);");
	} finally {
		db.close();
	}

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/fac_corrupt/metrics`);
			assert.equal(res.status, 200, "store failure on metrics must degrade to 200 unavailable, not 503");
			assert.equal(res.body.factory_id, "fac_corrupt");
			assert.equal(res.body.evidence, "unavailable");
			assert.equal(res.body.absence, "evidence unavailable");
		},
	);
});
