import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { upstreamIndexPath, type UpstreamIndex } from "./contracts.ts";
import { buildAttemptRow, type StoredAttempt } from "./factory-records.ts";
import { atomicJson, completionRecord, resultPath } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";
import type { FactoryMetricsProjection, OutcomeSummary } from "../factory/telemetry.ts";
import type { ViewerOutcomeEntry } from "../factory/viewer/metrics.ts";
import type { WorkerConfig } from "./session-store.ts";

const typeboxUrl = `data:text/javascript,${encodeURIComponent('export const Type = new Proxy({}, {get: (_, name) => (...args) => ({kind: name, args})});')}`;
registerHooks({ resolve(specifier, context, next) {
	return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, context);
} });
const { default: registerBootstrap } = await import("../bootstrap.ts");

const sessionModel = { provider: "test-provider", id: "acceptance-model", thinkingLevel: "medium" as const };

function dropSettlementRecord(attempt: StoredAttempt): StoredAttempt {
	const { record_digest: _recordDigest, ...fields } = attempt;
	return buildAttemptRow({ ...fields, error: null });
}

function readSettlement(statePath: string, inputId: string) {
	const db = new DatabaseSync(statePath, { readOnly: true });
	try {
		const row = db.prepare(`
			SELECT i.disposition, i.record_digest AS input_digest, a.state, a.record_digest
			FROM factory_inputs AS i JOIN factory_attempts AS a USING (factory_id, input_id)
			WHERE i.input_id = ?
		`).get(inputId);
		assert.ok(row, "fixture must have an input with a persisted attempt");
		return row;
	} finally {
		db.close();
	}
}

async function responseJson(url: string, method = "GET") {
	const response = await fetch(url, { method });
	const text = await response.text();
	return { response, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

test("P2 end-to-end acceptance: one fixture factory drives metrics, outcome recording and viewer parity", async t => {
	const fixture = serviceFixture(t, ["builder"]);
	const statePath = join(fixture.stateDir, "factories.sqlite");
	const coordinationPath = join(fixture.home, "factory-coordination.sqlite");
	const viewerEnv = { PATH: fixture.bin, PI_BOOTSTRAP_STATE_DIR: fixture.stateDir };

	// An empty, valid constraints snapshot selects WorkerCompletion v9, the last format before usage was recorded.
	writeFileSync(join(fixture.cwd, ".pi", "constraints.json"), JSON.stringify({ version: 1, constraints: [] }));
	const ops = factoryOperations(statePath, fixture.service, { coordinationPath });
	const authority = createManagerAuthority({ pi_session_id: "p2-acceptance-manager" });
	t.after(() => revokeManagerAuthority(authority));
	const definition = ops({
		action: "publish",
		name: "p2-acceptance-factory",
		draft: {
			project_cwd: fixture.cwd,
			topology: "graph",
			task: "P2 acceptance fixture run",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Complete the fixture task" }],
		},
		sessionModel,
	});
	ops({ action: "resume", factory_id: definition.factory_id, authority });

	const settledInputs = ["clean", "removed-session", "uncertain-run"].map(label =>
		ops({
			action: "submit",
			factory_id: definition.factory_id,
			authority,
			reference: `ref-${label}`,
			brief: `Fixture input: ${label}`,
		}),
	);
	const unsettledInput = ops({
		action: "submit",
		factory_id: definition.factory_id,
		authority,
		reference: "ref-unsettled",
		brief: "This input remains queued and cannot receive an outcome",
	});

	const configs: WorkerConfig[] = [];
	for (const [index, input] of settledInputs.entries()) {
		await ops({ action: "launch", factory_id: definition.factory_id, authority });
		const config = fixture.configs.at(-1)!;
		configs.push(config);
		assert.equal(config.version, 9, "fixture must exercise the pre-ledger WorkerCompletion version");
		const completion = completionRecord(
			config,
			{ agent_name: "builder", status: "success", summary: `Settled ${index + 1}`, detail: "" },
			"none",
			`2026-12-14T10:0${index}:00.000Z`,
		);
		assert.equal(completion.version, 9);
		assert.equal(completion.usage, undefined);
		const resultFile = resultPath(config.session_dir, config.instance_id);
		atomicJson(resultFile, completion);
		await ops({ action: "settle_run", factory_id: definition.factory_id, authority });
		const completedAt = completion.completed_at;
		const upstreamIndex: UpstreamIndex = {
			version: 2,
			run_id: config.task_id,
			updated_at: completedAt,
			entries: [{
				node_id: config.node_id,
				instance_id: config.instance_id,
				persona_name: config.persona_name,
				attempt_id: config.attempt_id!,
				status: "success",
				summary: `Settled ${index + 1}`,
				completed_at: completedAt,
				result_path: resultFile,
				result_hash: createHash("sha256").update(readFileSync(resultFile)).digest("hex"),
			} as UpstreamIndex["entries"][number]],
		};
		atomicJson(upstreamIndexPath(config.session_dir), upstreamIndex, true);
	}

	// The second run's session is deliberately removed after it settled; its evidence is unavailable, not a clean zero.
	rmSync(configs[1]!.session_dir, { recursive: true, force: true });

	// The third settled attempt keeps its input/store receipt but loses its settlement record, making its run uncertain.
	const db = new DatabaseSync(statePath);
	try {
		const settledAttempts = db.prepare(
			"SELECT attempt_id, factory_id, input_id, bound_version, request_id, task_id, canonical_checkout, checkout_key, state, release_authorized, release_authorized_at, release_token_digest, release_nonce_digest, error, created_at, updated_at, record_digest FROM factory_attempts ORDER BY created_at ASC",
		).all() as unknown as StoredAttempt[];
		assert.equal(settledAttempts.length, 3);
		const uncertainAttempt = dropSettlementRecord(settledAttempts[2]!);
		db.prepare("UPDATE factory_attempts SET error = ?, record_digest = ? WHERE attempt_id = ?")
			.run(uncertainAttempt.error, uncertainAttempt.record_digest, uncertainAttempt.attempt_id);
	} finally {
		db.close();
	}

	// Register the real slash-command handlers over this same factory store and session index.
	const savedEnv = {
		HOME: process.env.HOME,
		PATH: process.env.PATH,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	};
	process.env.HOME = fixture.home;
	process.env.PATH = fixture.bin;
	process.env.PI_BOOTSTRAP_STATE_DIR = fixture.stateDir;
	delete process.env.PI_FACTORY_STATE_DIR;
	process.env.PI_CODING_AGENT_DIR = join(fixture.root, "agent-state");
	mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "dispatcher";
	t.after(() => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete (process.env as Record<string, string | undefined>)[key];
			else (process.env as Record<string, string | undefined>)[key] = value;
		}
	});

	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const activeTools: string[] = [];
	const notifications: Array<[string, string]> = [];
	const pi = {
		registerTool: () => {},
		registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => commands.set(name, command),
		on: () => {},
		registerFlag: () => {},
		getFlag: () => undefined,
		getActiveTools: () => activeTools,
		setActiveTools: (names: string[]) => { activeTools.splice(0, activeTools.length, ...names); },
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
	};
	registerBootstrap(pi as unknown as Parameters<typeof registerBootstrap>[0]);
	const command = commands.get("factory");
	assert.ok(command, "factory slash command must be registered");
	const context = {
		cwd: fixture.cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		model: { provider: "test-provider", id: "acceptance-model" },
		sessionManager: {
			getSessionId: () => "p2-human-session",
			getSessionFile: () => join(fixture.stateDir, "p2-human-session.jsonl"),
		},
		ui: {
			notify: (message: string, level: string) => notifications.push([message, level]),
			confirm: async () => true,
			editor: async () => undefined,
			select: async () => undefined,
			setWidget: () => {},
			setStatus: () => {},
			setTheme: () => ({ success: true }),
		},
	};

	const settledInputId = settledInputs[0]!.input_id;
	const beforeOutcome = readSettlement(statePath, settledInputId);
	assert.equal(beforeOutcome.disposition, "settled");
	assert.equal(beforeOutcome.state, "settled");
	await command.handler(`outcome ${definition.name} ${settledInputId} merged accepted by integration fixture`, context);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	assert.match(notifications.at(-1)![0], /Outcome recorded.*merged/);
	assert.deepEqual(readSettlement(statePath, settledInputId), beforeOutcome, "recording an outcome must leave persisted settlement unchanged");
	await command.handler(`outcome ${definition.name} ${unsettledInput.input_id} merged`, context);
	assert.deepEqual(notifications.at(-1), [
		`Cannot record outcome for input ${unsettledInput.input_id} in disposition "queued": only settled or cleared inputs accept outcome records`,
		"error",
	]);

	await command.handler(`metrics ${definition.name}`, context);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	const humanReport = notifications.at(-1)![0];
	await command.handler(`metrics ${definition.name} --json`, context);
	assert.equal(notifications.at(-1)?.[1], "info", notifications.at(-1)?.[0]);
	const json = JSON.parse(notifications.at(-1)![0]) as FactoryMetricsProjection;

	// Store-only denominators remain available; the queued input and terminal inputs have distinct reasons.
	assert.equal(json.metrics.queue_wait.tier, "store_only");
	assert.equal(json.metrics.queue_wait.sample_size, 3);
	assert.deepEqual(json.metrics.queue_wait.unavailable_by_reason, { not_released: 1 });
	assert.equal(json.metrics.cycle_time.sample_size, 2);
	assert.deepEqual(json.metrics.cycle_time.unavailable_by_reason, { not_settled: 1, uncertain: 1 });

	// Run evidence has one clean contributor, with both removed-session and uncertain runs accounted for.
	assert.equal(json.metrics.first_pass_approval_rate.tier, "run_evidence");
	assert.equal(json.metrics.first_pass_approval_rate.denominator, 1, JSON.stringify(json.metrics.first_pass_approval_rate));
	assert.deepEqual(json.metrics.first_pass_approval_rate.unavailable_by_reason, {
		session_dir_removed: 1,
		uncertain: 1,
	});
	assert.equal(json.token_ledger.usage_unavailable_count, 1);
	assert.equal(json.token_ledger.usage_unavailable_by_reason.pre_ledger_version, 1);
	assert.equal(json.token_ledger.recorded_attempts, 0, "v9 usage must never be reported as recorded or zero-token usage");
	assert.equal(json.token_ledger.runs_without_evidence_count, 2);
	assert.deepEqual(json.token_ledger.runs_without_evidence_by_reason, { session_dir_removed: 1, uncertain: 1 });
	assert.equal(json.outcomes.settled_count, 3);
	assert.equal(json.outcomes.with_outcome_count, 1);
	assert.equal(json.outcomes.coverage_label, "3 settled, 1 with outcome");
	assert.match(humanReport, /session_dir_removed: 1/);
	assert.match(humanReport, /uncertain: 1/);
	assert.match(humanReport, /usage_unavailable=1 \[pre_ledger_version: 1\]/);
	assert.match(humanReport, /3 settled, 1 with outcome/);

	let viewerPayload: Record<string, unknown> | undefined;
	await verifyReadOnlyViewer(
		{
			stateDirs: [fixture.root, fixture.cwd],
			viewerOptions: {
				statePath,
				coordinationPath,
				host: "127.0.0.1",
				port: 0,
				env: viewerEnv,
				home: fixture.home,
			},
		},
		async viewer => {
			const { response, body } = await responseJson(`${viewer.url}/api/factories/${definition.factory_id}/metrics`);
			assert.equal(response.status, 200);
			assert.equal(body.factory_id, definition.factory_id);
			assert.deepEqual(body.metrics, json.metrics, "viewer card must use the command's shared projection for durable evidence");
			assert.deepEqual(body.token_ledger, json.token_ledger);
			const { records, ...coverage } = body.outcomes as Omit<OutcomeSummary, "records"> & { records: ViewerOutcomeEntry[] };
			const { records: commandRecords, ...commandCoverage } = json.outcomes;
			assert.deepEqual(coverage, commandCoverage, "viewer and command must agree on the outcome coverage and kind counts");
			assert.equal(records.length, commandRecords.length);
			assert.equal(records.length, 1);
			const [viewerRecord] = records;
			const [commandRecord] = commandRecords;
			assert.equal(viewerRecord.input_id, commandRecord.input_id);
			assert.equal(viewerRecord.current.outcome, commandRecord.current.outcome);
			assert.equal(viewerRecord.history_count, commandRecord.history_count);
			for (const key of ["recorded_by", "record_digest", "outcome_id"] as const) {
				assert.ok(Object.hasOwn(commandRecord.current, key), `command must carry ${key} for the privacy comparison`);
				assert.ok(!Object.hasOwn(viewerRecord, key) && !Object.hasOwn(viewerRecord.current, key), `viewer must omit ${key}`);
			}
			assert.ok(!Object.hasOwn(viewerRecord, "history"), "viewer must omit raw history");
			viewerPayload = body;

			const post = await responseJson(`${viewer.url}/api/factories/${definition.factory_id}/metrics`, "POST");
			assert.equal(post.response.status, 405);
			assert.equal(post.response.headers.get("allow"), "GET");
		},
	);
	assert.ok(viewerPayload, "viewer endpoint response must be captured");
});
