import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { recordInputOutcome } from "../factory/outcomes.ts";
import { formatFactoryMetricsJson, projectFactoryMetrics } from "../factory/telemetry.ts";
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

test("GET /api/factories/:id/metrics returns exact command JSON equality, outcome coverage, and stays read-only", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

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
			recorded_by: "operator",
			caller: "human",
		},
	);

	// Compute the exact command JSON via the same shared projection + renderer.
	const inspection = ops({ action: "inspect", factory_id: fac.factory_id });
	const expectedCommandJson = formatFactoryMetricsJson(projectFactoryMetrics(inspection));

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get("cache-control"), "no-store");
			assert.equal(res.headers.get("x-content-type-options"), "nosniff");

			// Align volatile generated_at and compare serialized JSON shapes (SQLite rows use null-prototype objects).
			const expectedNormalized = JSON.parse(JSON.stringify(expectedCommandJson)) as Record<string, unknown>;
			const actual = { ...res.body, generated_at: expectedNormalized.generated_at };
			assert.deepEqual(actual, expectedNormalized);

			// Outcome coverage present and accurate.
			const outcomes = res.body.outcomes as Record<string, unknown>;
			assert.equal(outcomes.available, true);
			assert.equal(outcomes.settled_count, 1);
			assert.equal(outcomes.with_outcome_count, 1);
			assert.equal(outcomes.coverage_label, "1 settled, 1 with outcome");
			assert.equal(res.body.speed_and_cost_withheld, false);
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
		},
	);
});
