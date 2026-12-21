import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { upstreamIndexPath, type UpstreamIndex } from "./contracts.ts";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { recordInputOutcome } from "../factory/outcomes.ts";
import { formatFactoryMetricsJson, projectFactoryMetrics } from "../factory/telemetry.ts";
import { metricsSnapshot } from "../factory/viewer/metrics.ts";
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

/**
 * Mirrors the documented viewer-side privacy projection over `formatFactoryMetricsJson` output:
 * - sanitises `factory_name` (128), `outcomes.error` (256), and `outcomes.records[].current.note` (512);
 * - drops `recorded_by`, `record_digest`, `outcome_id`, `factory_id`, and full `history` bodies (keeps `history_count`);
 * - omits `note` when null (matching the endpoint's absent-key shape);
 * - leaves every other key and value untouched.
 */
function transformCommandJsonForViewer(
	commandJson: Record<string, unknown>,
	blockedPaths: readonly string[],
): Record<string, unknown> {
	const rawOutcomes = commandJson.outcomes as Record<string, unknown> | undefined;
	const projectedOutcomes = rawOutcomes
		? {
			...rawOutcomes,
			...(typeof rawOutcomes.error === "string"
				? { error: sanitizeOperatorText(rawOutcomes.error, 256, blockedPaths) }
				: {}),
			records: (rawOutcomes.records as Array<Record<string, unknown>>).map(entry => {
				const current = entry.current as Record<string, unknown>;
				return {
					input_id: entry.input_id,
					current: {
						input_id: current.input_id,
						seq: current.seq,
						outcome: current.outcome,
						...(typeof current.note === "string"
							? { note: sanitizeOperatorText(current.note, 512, blockedPaths) }
							: {}),
						recorded_at: current.recorded_at,
					},
					history_count: entry.history_count,
				};
			}),
		}
		: rawOutcomes;
	return {
		...commandJson,
		factory_name: typeof commandJson.factory_name === "string"
			? sanitizeOperatorText(commandJson.factory_name, 128, blockedPaths)
			: commandJson.factory_name,
		...(rawOutcomes !== undefined ? { outcomes: projectedOutcomes } : {}),
	};
}

test("GET /api/factories/:id/metrics matches full transformed command JSON (metrics, ledger, models, coverage, keys), validates generated_at, and stays read-only (D1/N1/N-d4/N28)", async t => {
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

	// Input 1: settled with a v10 usage record (non-empty token_ledger.models for N28) and a string note.
	const submitted1 = ops({ action: "submit", factory_id: fac.factory_id, authority: auth, reference: "ref-m1", brief: "METRICS_BRIEF_1" });
	await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const w1 = f.configs[0]!;
	const w1CompletedAt = new Date().toISOString();
	const w1ResultFile = resultPath(w1.session_dir, w1.instance_id);
	atomicJson(
		w1ResultFile,
		completionRecord(
			w1,
			{ agent_name: "builder", status: "success", summary: "Done 1", detail: "" },
			"none",
			w1CompletedAt,
			{ input: 120, cache_read: 40, cache_write: 10, output: 30, model: "test-model" },
		),
	);
	await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	const w1ResultHash = createHash("sha256").update(readFileSync(w1ResultFile)).digest("hex");
	const w1Index: UpstreamIndex = {
		version: 2,
		run_id: w1.task_id,
		updated_at: w1CompletedAt,
		entries: [
			{
				node_id: w1.node_id,
				persona_name: w1.persona_name,
				attempt_id: w1.attempt_id ?? `${w1.instance_id}.1`,
				instance_id: w1.instance_id,
				status: "success",
				summary: "Done 1",
				completed_at: w1CompletedAt,
				result_path: w1ResultFile,
				result_hash: w1ResultHash,
			},
		],
	};
	atomicJson(upstreamIndexPath(w1.session_dir), w1Index, true);
	recordInputOutcome(
		{ path: statePath },
		{
			factory_id: fac.factory_id,
			input_id: submitted1.input_id,
			outcome: "merged",
			note: "Shipped cleanly",
			recorded_by: "alice@example.test",
			caller: "human",
		},
	);

	// Input 2: settled with NO note (null in command JSON -> omitted key in viewer payload, N-d4).
	const submitted2 = ops({ action: "submit", factory_id: fac.factory_id, authority: auth, reference: "ref-m2", brief: "METRICS_BRIEF_2" });
	await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });
	const w2 = f.configs[1]!;
	atomicJson(
		resultPath(w2.session_dir, w2.instance_id),
		completionRecord(
			w2,
			{ agent_name: "builder", status: "success", summary: "Done 2", detail: "" },
			"none",
			new Date().toISOString(),
		),
	);
	await ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth });
	recordInputOutcome(
		{ path: statePath },
		{
			factory_id: fac.factory_id,
			input_id: submitted2.input_id,
			outcome: "abandoned",
			recorded_by: "bob@example.test",
			caller: "human",
		},
	);

	const inspection = ops({ action: "inspect", factory_id: fac.factory_id });
	const expectedCommandJson = JSON.parse(JSON.stringify(formatFactoryMetricsJson(projectFactoryMetrics(inspection)))) as Record<string, unknown>;
	const expectedViewer = transformCommandJsonForViewer(expectedCommandJson, [statePath]);

	// Verify command JSON actually carries non-empty models and a null note so N28 and N-d4 are live.
	assert.deepEqual((expectedCommandJson.token_ledger as Record<string, unknown>).models, ["test-model"], `ledger=${JSON.stringify(expectedCommandJson.token_ledger)}`);
	const cmdNullRecord = (expectedCommandJson.outcomes as { records: Array<{ input_id: string; current: Record<string, unknown> }> }).records
		.find(r => r.input_id === submitted2.input_id);
	assert.equal(cmdNullRecord?.current.note, null, "command JSON carries note: null for omitted note");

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

			// Full-body deep equality (kills M14, N21, N26, N28, N-d4).
			assert.deepEqual(
				{ ...res.body, generated_at: "ALIGNED" },
				{ ...expectedViewer, generated_at: "ALIGNED" },
			);

			const nullViewerRecord = (res.body.outcomes as { records: Array<{ input_id: string; current: Record<string, unknown> }> }).records
				.find(r => r.input_id === submitted2.input_id);
			assert.equal("note" in nullViewerRecord!.current, false, "null note must be omitted by viewer projection (N-d4)");

			// Stats chart series: additive, identifier-only, same points as the command JSON, nothing private.
			const series = res.body.cycle_time_series as Array<Record<string, unknown>>;
			assert.deepEqual(series, expectedCommandJson.cycle_time_series, "viewer and command JSON agree on cycle_time_series");
			assert.equal(series.length, 2, "one point per input with a usable cycle time");
			for (const point of series) assert.deepEqual(Object.keys(point).sort(), ["duration_ms", "input_id", "settled_at"]);
			assert.deepEqual(series.map(p => p.input_id).sort(), [submitted1.input_id, submitted2.input_id].sort());
			const seriesTimes = series.map(p => Date.parse(p.settled_at as string));
			assert.deepEqual(seriesTimes, [...seriesTimes].sort((x, y) => x - y), "series is oldest settlement first");
			const bodyText = JSON.stringify(res.body);
			for (const leak of ["alice@example.test", "bob@example.test", "recorded_by", "record_digest", "outcome_id", "METRICS_BRIEF_1", "METRICS_BRIEF_2"]) {
				assert.equal(bodyText.includes(leak), false, `whole metrics body must not contain ${leak}`);
			}
		},
	);
});

test("metrics endpoint scrubs blocked paths WITH spaces, generic /home paths, and bidi control characters from notes and omits recorded_by (S1/N-d1)", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const spacedHome = join(f.root, "home with space");
	mkdirSync(spacedHome, { recursive: true });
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

	// Use a blocked path containing a space: generic scrubbing stops at the space, so
	// only passing `blockedPaths` from server.ts redacts the trailing segment (kills N23).
	const dirtyNote = `home=${spacedHome} key=/home/someone/.ssh/id_rsa bidi=\u202Eevil`;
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
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv, home: spacedHome },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			assert.equal(res.status, 200);
			assert.equal(res.text.includes(spacedHome), false, "viewer blocked home path (with spaces) must be redacted");
			assert.equal(res.text.includes("with space"), false, "trailing segment after space in blocked path must be redacted (kills N23)");
			assert.equal(res.text.includes("/home/someone/.ssh/id_rsa"), false, "generic /home path must be redacted");
			assert.equal(res.text.includes("\u202E"), false, "bidi RLO control char must be scrubbed");
			assert.equal(res.text.includes("alice@example.test"), false, "historical recorded_by must not leak");
			assert.equal(res.text.includes("bob@example.test"), false, "current recorded_by must not leak");

			const outcomes = res.body.outcomes as Record<string, unknown>;
			const records = outcomes.records as Array<Record<string, unknown>>;
			assert.equal(records.length, 1);
			assert.equal(records[0]!.history_count, 2);
			assert.equal("history" in records[0]!, false);
			const current = records[0]!.current as Record<string, unknown>;
			assert.equal(current.note, sanitizeOperatorText(dirtyNote, 512, [spacedHome]));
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

			for (const qs of ["?foo=bar", "?filter=open", "?version=v1", "?format=json"]) {
				const res = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/metrics${qs}`);
				assert.equal(res.status, 400, `expected 400 for query ${qs}`);
			}

			const extraSeg = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/metrics/extra`);
			assert.equal(extraSeg.status, 404);

			for (const badId of ["bad.id", "has%20space", "a;b", "a$b"]) {
				const res = await fetch(`${viewer.url}/api/factories/${badId}/metrics`);
				assert.equal(res.status, 404, `expected 404 for bad id ${badId}`);
			}

			const unknown = await fetch(`${viewer.url}/api/factories/unknown_factory_id/metrics`);
			assert.equal(unknown.status, 404);
		},
	);
});

test("metrics endpoint enforces speed/cost withholding when no quality metric is available and matches full transformed command JSON (D1/N27)", async t => {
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

	const inspection = ops({ action: "inspect", factory_id: fac.factory_id });
	const expectedCommandJson = JSON.parse(JSON.stringify(formatFactoryMetricsJson(projectFactoryMetrics(inspection)))) as Record<string, unknown>;
	const expectedViewer = transformCommandJsonForViewer(expectedCommandJson, [statePath]);

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			assert.equal(res.status, 200);
			// Full-body compare also verifies speed_and_cost_withheld_reason verbatim (kills N27) and exact key set (kills M14).
			assert.deepEqual(
				{ ...res.body, generated_at: "ALIGNED" },
				{ ...expectedViewer, generated_at: "ALIGNED" },
			);
			assert.equal(res.body.speed_and_cost_withheld, true);
			assert.equal("token_ledger" in res.body, false, "token_ledger must be omitted when withheld");
			assert.equal("cycle_time_series" in res.body, false, "cycle_time_series is speed evidence and must be omitted when withheld");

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

test("metrics endpoint degrades outcome coverage cleanly (available: false) and matches transformed command JSON with sanitized outcomes.error (N-d2/N25)", async t => {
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

	const inspection = ops({ action: "inspect", factory_id: fac.factory_id });
	const expectedCommandJson = JSON.parse(JSON.stringify(formatFactoryMetricsJson(projectFactoryMetrics(inspection)))) as Record<string, unknown>;
	const expectedViewer = transformCommandJsonForViewer(expectedCommandJson, [statePath]);

	await verifyReadOnlyViewer(
		{
			stateDirs: [f.root, f.cwd],
			viewerOptions: { statePath, coordinationPath, host: "127.0.0.1", port: 0, env: viewerEnv },
		},
		async viewer => {
			const res = await getJson(`${viewer.url}/api/factories/${fac.factory_id}/metrics`);
			assert.equal(res.status, 200);
			assert.deepEqual(
				{ ...res.body, generated_at: "ALIGNED" },
				{ ...expectedViewer, generated_at: "ALIGNED" },
			);
			const outcomes = res.body.outcomes as Record<string, unknown>;
			assert.equal(outcomes.available, false);
			assert.equal(outcomes.with_outcome_count, null);
			assert.equal(outcomes.coverage_label, "1 settled, outcome evidence unavailable");
			assert.equal(typeof outcomes.error, "string");
		},
	);

	// Direct sanitization proof for outcomes.error (kills N25 even when SQLite digest error has no paths/ctrl chars).
	const spacedHome = join(f.root, "err home");
	const dirtyErr = `failed reading ${spacedHome} \u202E/etc/passwd`;
	const scrubbedSnap = metricsSnapshot({ ...inspection, outcome_evidence_error: dirtyErr }, [spacedHome]);
	const scrubbedOutcomes = scrubbedSnap.outcomes as Record<string, unknown>;
	assert.equal(scrubbedOutcomes.error, sanitizeOperatorText(dirtyErr, 256, [spacedHome]));
	assert.equal((scrubbedOutcomes.error as string).includes("err home"), false);
	assert.equal((scrubbedOutcomes.error as string).includes("\u202E"), false);
});

test("metrics endpoint returns 200 safeUnavailable when underlying store read fails (M11)", async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const viewerEnv = { PATH: join(f.root, "bin") };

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
