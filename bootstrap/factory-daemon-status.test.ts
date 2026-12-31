import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { PROVEN_NON_RELEASE_ERROR } from "./factory-evidence.ts";
import { createRequest, directionProcess, inTransaction, openRequestDatabase } from "./factory-requests.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { atomicJson, completionRecord, readJson, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { assertStateDirUnchanged, snapshotStateDir } from "./test-support/factory-viewer-fixture.ts";

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PI_FACTORY_BIN = join(REPO_ROOT, "pi-factory");

function makeEnv(root: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
	const home = join(root, "home");
	const xdg = join(root, "xdg");
	const stateDir = join(root, "state");
	const coordDir = join(root, "coord");
	const agentDir = join(root, "agent");
	for (const dir of [home, xdg, stateDir, coordDir, agentDir]) {
		mkdirSync(dir, { recursive: true });
	}
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		XDG_DATA_HOME: xdg,
		PI_CODING_AGENT_DIR: agentDir,
		PI_FACTORY_STATE_DIR: stateDir,
		PI_BOOTSTRAP_STATE_DIR: stateDir,
		PI_FACTORY_COORDINATION_DIR: coordDir,
	};
	for (const [k, v] of Object.entries(extra)) {
		if (v === undefined) delete env[k];
		else env[k] = v;
	}
	return env;
}

function runCli(args: string[], env: NodeJS.ProcessEnv, bin = PI_FACTORY_BIN) {
	return spawnSync(bin, args, {
		encoding: "utf8",
		env,
		timeout: 30_000,
	});
}

test("pi-factory status reports no factories when store is empty (text and --json) without writing storage", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-status-empty-"));
	try {
		const env = makeEnv(root);
		const before = snapshotStateDir(root);
		const textRes = runCli(["status"], env);
		assert.equal(textRes.status, 0, `stderr: ${textRes.stderr}`);
		assert.match(textRes.stdout, /no factories/i);
		assert.equal(textRes.stderr, "");

		const jsonRes = runCli(["status", "--json"], env);
		assert.equal(jsonRes.status, 0, `stderr: ${jsonRes.stderr}`);
		const parsed = JSON.parse(jsonRes.stdout) as { factories: unknown[]; damaged: unknown[]; deleted: unknown[] };
		assert.deepEqual(parsed.factories, []);
		assert.deepEqual(parsed.damaged, []);
		assert.deepEqual(parsed.deleted, []);
		assertStateDirUnchanged(root, before, "empty store root");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory wrapper prefers Pi-installed Node, works via symlink, and loads no Pi packages", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-factory-wrapper-"));
	try {
		const env = makeEnv(root);
		const markerPi = join(root, "used-pi-node.txt");
		const markerPath = join(root, "used-path-node.txt");
		const realNode = process.execPath;

		// Fake Pi-installed Node under XDG_DATA_HOME/pi-node/current/bin/node.
		const piNodeBinDir = join(env.XDG_DATA_HOME!, "pi-node", "current", "bin");
		mkdirSync(piNodeBinDir, { recursive: true });
		const piNodeShim = join(piNodeBinDir, "node");
		writeFileSync(piNodeShim, `#!/bin/sh\necho pi-node >> "${markerPi}"\nexec "${realNode}" "$@"\n`);
		chmodSync(piNodeShim, 0o755);

		// Fake PATH Node that should NOT be chosen when Pi-installed Node exists.
		const pathBinDir = join(root, "path-bin");
		mkdirSync(pathBinDir, { recursive: true });
		const pathNodeShim = join(pathBinDir, "node");
		writeFileSync(pathNodeShim, `#!/bin/sh\necho path-node >> "${markerPath}"\nexec "${realNode}" "$@"\n`);
		chmodSync(pathNodeShim, 0o755);

		// Symlink pi-factory into a separate directory.
		const linkDir = join(root, "links");
		mkdirSync(linkDir, { recursive: true });
		const linkedBin = join(linkDir, "pi-factory");
		symlinkSync(PI_FACTORY_BIN, linkedBin);

		// Preload hook that records any attempted Pi package resolution.
		const piImportsLog = join(root, "pi-imports.log");
		const hookFile = join(root, "check-no-pi.mjs");
		writeFileSync(hookFile, `
import { registerHooks } from "node:module";
import { appendFileSync } from "node:fs";
const blocked = ["@mariozechner/", "@earendil-works/", "@sinclair/typebox", "typebox"];
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (blocked.some(prefix => specifier === prefix || specifier.startsWith(prefix))) {
      appendFileSync(${JSON.stringify(piImportsLog)}, specifier + "\\n");
    }
    return nextResolve(specifier, context);
  },
});
`);

		const res = runCli(["status", "--json"], {
			...env,
			PATH: `${pathBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			NODE_OPTIONS: `--import=${hookFile}`,
		}, linkedBin);

		assert.equal(res.status, 0, `stderr: ${res.stderr}`);
		assert.equal(readFileSync(markerPi, "utf8").trim(), "pi-node");
		assert.throws(() => readFileSync(markerPath, "utf8"), "PATH node must not be used when Pi node exists");
		assert.throws(() => readFileSync(piImportsLog, "utf8"), "No Pi or TypeBox packages should be loaded");

		// When Pi-installed Node is absent, fall back to PATH node.
		rmSync(piNodeShim);
		const fallbackRes = runCli(["status", "--json"], {
			...env,
			PATH: `${pathBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		}, linkedBin);
		assert.equal(fallbackRes.status, 0, `stderr: ${fallbackRes.stderr}`);
		assert.equal(readFileSync(markerPath, "utf8").trim(), "path-node");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pi-factory status prints one line per factory with management/stopped state and reads storage read-only", { timeout: 60000 }, t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Build something",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Do work" }],
	};
	const idleManaged = ops({ action: "publish", name: "alpha-managed", draft, sessionModel });
	const stoppedManaged = ops({ action: "publish", name: "beta-stopped", draft, sessionModel });
	const unmanaged = ops({ action: "publish", name: "gamma-loose", draft, sessionModel });
	const authA = createManagerAuthority({ pi_session_id: "sess-alpha" });
	const authB = createManagerAuthority({ pi_session_id: "sess-beta" });
	ops({ action: "resume", factory_id: idleManaged.factory_id, authority: authA });
	ops({ action: "resume", factory_id: stoppedManaged.factory_id, authority: authB });
	ops({ action: "stop", factory_id: stoppedManaged.factory_id, authority: authB });

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});
	const before = snapshotStateDir(f.root);

	const listRes = runCli(["status"], env);
	assert.equal(listRes.status, 0, `stderr: ${listRes.stderr}`);
	const lines = listRes.stdout.trim().split("\n");
	assert.equal(lines.length, 4, `expected daemon header + 3 lines, got:\n${listRes.stdout}`);
	assert.match(lines[0]!, /^Daemon:\s*down$/i);
	assert.match(lines[1]!, new RegExp(`alpha-managed.*${idleManaged.factory_id}.*v1.*managed.*idle`));
	assert.match(lines[2]!, new RegExp(`beta-stopped.*${stoppedManaged.factory_id}.*v1.*managed.*stopped`));
	assert.match(lines[3]!, new RegExp(`gamma-loose.*${unmanaged.factory_id}.*v1.*unmanaged.*idle`));

	const jsonRes = runCli(["status", "--json"], env);
	assert.equal(jsonRes.status, 0, `stderr: ${jsonRes.stderr}`);
	const listJson = JSON.parse(jsonRes.stdout) as {
		factories: Array<{ factory_id: string; name: string; current_version: string; management: string; stopped: boolean | null; summary: { evidence: string; state: string; queue_depth: number; attention_count: number } }>;
		damaged: unknown[];
		deleted: unknown[];
	};
	assert.equal(listJson.factories.length, 3);
	const beta = listJson.factories.find(x => x.name === "beta-stopped")!;
	assert.equal(beta.stopped, true);
	assert.equal(beta.management, "managed");
	assert.equal(beta.summary.evidence, "available");

	// Detail lookup works by exact name AND by factory_id.
	const byName = runCli(["status", "beta-stopped", "--json"], env);
	assert.equal(byName.status, 0, `stderr: ${byName.stderr}`);
	const detailByName = JSON.parse(byName.stdout) as { factory: { factory_id: string; name: string; current_version: string; management: string; stopped: boolean | null } };
	assert.equal(detailByName.factory.factory_id, stoppedManaged.factory_id);
	assert.equal(detailByName.factory.name, "beta-stopped");
	assert.equal(detailByName.factory.current_version, "v1");
	assert.equal(detailByName.factory.management, "managed");
	assert.equal(detailByName.factory.stopped, true);

	const byId = runCli(["status", stoppedManaged.factory_id], env);
	assert.equal(byId.status, 0, `stderr: ${byId.stderr}`);
	assert.match(byId.stdout, /beta-stopped/);
	assert.match(byId.stdout, new RegExp(stoppedManaged.factory_id));
	assert.match(byId.stdout, /v1/);
	assert.match(byId.stdout, /managed/);
	assert.match(byId.stdout, /stopped/);

	// Unknown factory exits non-zero with the reason.
	const unknownRes = runCli(["status", "does-not-exist"], env);
	assert.notEqual(unknownRes.status, 0);
	assert.match(unknownRes.stderr, /Factory not found: does-not-exist/);

	// Storage must remain byte-for-byte identical.
	assertStateDirUnchanged(f.root, before, "factory state root");
});

test("pi-factory status <factory> shows queue, Run graph, and node statuses for a running factory (text and --json)", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Ship feature",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Implement change" },
			{ node_id: "check", persona: "reviewer", sub_task: "Check change", depends_on: ["build"] },
		],
	};
	const published = ops({ action: "publish", name: "runner-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-runner" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "run-ref-1", brief: "First task" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "run-ref-2", brief: "Queued second task" });

	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	atomicJson(
		resultPath(run.manifest.session_dir, buildEntry.instance_id),
		completionRecord(buildConfig, { agent_name: buildEntry.persona_name, node_id: "build", status: "success", summary: "Built cleanly", detail: "All checks passed" }, "not_required", "2026-01-01T00:00:01.000Z"),
	);
	revokeManagerAuthority(auth);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});
	const before = snapshotStateDir(f.root);

	const listRes = runCli(["status"], env);
	assert.equal(listRes.status, 0, `stderr: ${listRes.stderr}`);
	assert.match(listRes.stdout, /runner-factory.*running \(1\/2\).*queue=1/);

	const detailRes = runCli(["status", "runner-factory"], env);
	assert.equal(detailRes.status, 0, `stderr: ${detailRes.stderr}`);
	assert.match(detailRes.stdout, /run-ref-1/);
	assert.match(detailRes.stdout, /run-ref-2/);
	assert.match(detailRes.stdout, /Queue:/);
	assert.match(detailRes.stdout, /Run graph:/);
	// Box-drawing output from bootstrap/graph-view.ts renderGraph
	assert.match(detailRes.stdout, /[┌┐└┘│─►→]/);
	assert.match(detailRes.stdout, /build/);
	assert.match(detailRes.stdout, /check/);
	assert.match(detailRes.stdout, /Nodes:/);
	assert.match(detailRes.stdout, /build.*succeeded/i);
	assert.match(detailRes.stdout, /check.*(waiting|pending)/i);
	// A healthy running factory whose second queued input is only held by its own run (factory_held) has zero attention items.
	assert.equal(detailRes.stdout.includes("Attention ("), false, `unexpected attention section for factory_held backlog:\n${detailRes.stdout}`);

	const jsonRes = runCli(["status", "runner-factory", "--json"], env);
	assert.equal(jsonRes.status, 0, `stderr: ${jsonRes.stderr}`);
	const parsed = JSON.parse(jsonRes.stdout) as {
		state: string;
		summary: { attention_count: number };
		attention: { total: number; items: unknown[] };
		queue: { total_inputs: number; inputs: Array<{ reference: string }> };
		graph: { evidence: string; nodes: Array<{ id: string; status: string }> };
		nodes: Array<{ id: string; status: string }>;
	};
	assert.equal(parsed.state, "running");
	assert.equal(parsed.summary.attention_count, 0);
	assert.equal(parsed.attention.total, 0);
	assert.deepEqual(parsed.attention.items, []);
	assert.equal(parsed.queue.total_inputs, 2);
	assert.deepEqual(parsed.queue.inputs.map(i => i.reference), ["run-ref-1", "run-ref-2"]);
	assert.equal(parsed.graph.evidence, "available");
	assert.equal(parsed.nodes.find(n => n.id === "build")?.status, "succeeded");
	assert.ok(parsed.nodes.find(n => n.id === "check"));

	assertStateDirUnchanged(f.root, before, "running factory state root");
});

test("pi-factory status <factory> shows pending Direction requests with ids, questions, evidence, and choices", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Need human decision",
		agents: [{
			node_id: "build",
			persona: "builder",
			sub_task: "Decide approach",
			intervention: {
				choices: [
					{ choice_id: "keep", label: "Keep existing API" },
					{ choice_id: "break", label: "Introduce breaking change" },
				],
			},
		}],
	};
	const published = ops({ action: "publish", name: "ask-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-ask" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "ask-ref-1", brief: "Pick migration strategy" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });

	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const proc = directionProcess(process.pid);
	const readiness = {
		version: 2 as const,
		task_id: run.task_id,
		token: run.manifest.token,
		instance_id: buildEntry.instance_id,
		session_id: `sess-${buildEntry.instance_id}`,
		direction_incarnation: "inc-ask-1",
		pid: process.pid,
		start_time: proc.start,
		recorded_at: new Date().toISOString(),
	};
	atomicJson(readyPath(run.manifest.session_dir, buildEntry.instance_id), readiness);
	atomicJson(join(run.manifest.session_dir, `${buildEntry.instance_id}.progress.json`), {
		token: run.manifest.token,
		state: "working",
		attempt_id: buildEntry.attempt_id,
		updated_at: Date.now(),
		started_at: Date.now(),
	});
	const reqDb = openRequestDatabase(statePath);
	let requestId = "";
	try {
		inTransaction(reqDb, () => {
			const created = createRequest(reqDb, {
				factory_id: published.factory_id,
				input_id: run.input_id,
				attempt_id: run.attempt_id,
				task_id: run.task_id,
				node_id: "build",
				node_attempt_id: buildEntry.instance_id,
				question: "Which API strategy should we follow?",
				reason: "Public contract would change for downstream callers.",
				evidence: ["src/api.ts removes deprecated flag", "2 callers still pass --legacy"],
				choices: ["keep", "break"],
				recommendation: { choice_id: "keep", rationale: "Lower migration risk" },
			}, {
				instance_id: buildEntry.instance_id,
				run_token: run.manifest.token,
				session_id: readiness.session_id,
				incarnation: readiness.direction_incarnation,
				pid: readiness.pid,
				...proc,
			});
			requestId = created.request_id;
		});
	} finally {
		reqDb.close();
	}
	revokeManagerAuthority(auth);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});
	const before = snapshotStateDir(f.root);

	const textRes = runCli(["status", "ask-factory"], env);
	assert.equal(textRes.status, 0, `stderr: ${textRes.stderr}`);
	assert.match(textRes.stdout, /Pending direction requests:/i);
	assert.match(textRes.stdout, new RegExp(requestId));
	assert.match(textRes.stdout, /Which API strategy should we follow\?/);
	assert.match(textRes.stdout, /Public contract would change/);
	assert.match(textRes.stdout, /src\/api\.ts removes deprecated flag/);
	assert.match(textRes.stdout, /2 callers still pass --legacy/);
	assert.match(textRes.stdout, /keep.*Keep existing API/);
	assert.match(textRes.stdout, /break.*Introduce breaking change/);
	assert.match(textRes.stdout, /Recommended: keep/i);

	const jsonRes = runCli(["status", "ask-factory", "--json"], env);
	assert.equal(jsonRes.status, 0, `stderr: ${jsonRes.stderr}`);
	const parsed = JSON.parse(jsonRes.stdout) as {
		pending_requests: Array<{
			request_id: string;
			node_id: string;
			question: string;
			reason: string;
			evidence: string[];
			choices: Array<{ choice_id: string; label: string }>;
			recommendation?: { choice_id: string; rationale?: string };
		}>;
		request_errors: string[];
	};
	assert.deepEqual(parsed.request_errors, []);
	assert.equal(parsed.pending_requests.length, 1);
	const req = parsed.pending_requests[0]!;
	assert.equal(req.request_id, requestId);
	assert.equal(req.node_id, "build");
	assert.equal(req.question, "Which API strategy should we follow?");
	assert.equal(req.reason, "Public contract would change for downstream callers.");
	assert.deepEqual(req.evidence, ["src/api.ts removes deprecated flag", "2 callers still pass --legacy"]);
	assert.deepEqual(req.choices.map(c => c.choice_id), ["keep", "break"]);
	assert.deepEqual(req.recommendation, { choice_id: "keep", rationale: "Lower migration risk" });

	assertStateDirUnchanged(f.root, before, "direction request state root");
});

test("pi-factory status surfaces damaged and uncertain records as such, and exits non-zero for corrupt stores or bad args", { timeout: 60000 }, t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Healthy and damaged mix",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const healthy = ops({ action: "publish", name: "healthy-one", draft, sessionModel });
	const damagedTarget = ops({ action: "publish", name: "corrupt-ctrl", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-ctrl" });
	ops({ action: "resume", factory_id: damagedTarget.factory_id, authority: auth });
	ops({ action: "stop", factory_id: damagedTarget.factory_id, authority: auth });
	revokeManagerAuthority(auth);

	// Corrupt the stop/control record digest for corrupt-ctrl and insert an orphan deletion record.
	const db = new DatabaseSync(statePath);
	const orphanId = "99999999-9999-4999-8999-999999999999";
	try {
		db.prepare("UPDATE factory_controls SET record_digest = ? WHERE factory_id = ?").run("bad-digest", damagedTarget.factory_id);
		db.exec("PRAGMA foreign_keys = OFF");
		db.prepare("INSERT INTO factory_deletions (factory_id, deleted_at, incarnation_id, pi_session_id, pi_session_file, pid, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?)")
			.run(orphanId, "2026-01-01T00:00:00.000Z", "inc-orphan", null, null, 1, "bad");
	} finally {
		db.close();
	}

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});
	const before = snapshotStateDir(f.root);

	const listRes = runCli(["status"], env);
	assert.equal(listRes.status, 0, `stderr: ${listRes.stderr}`);
	assert.match(listRes.stdout, new RegExp(`healthy-one.*${healthy.factory_id}.*idle`));
	assert.match(listRes.stdout, /corrupt-ctrl.*uncertain/i);
	assert.match(listRes.stdout, new RegExp(`${orphanId}.*damaged/uncertain`));

	const listJsonRes = runCli(["status", "--json"], env);
	assert.equal(listJsonRes.status, 0, `stderr: ${listJsonRes.stderr}`);
	const listJson = JSON.parse(listJsonRes.stdout) as {
		factories: Array<{ name: string; uncertain: boolean; control_error: string | null }>;
		damaged: Array<{ factory_id: string; damaged: boolean; status: string }>;
	};
	assert.equal(listJson.factories.find(x => x.name === "corrupt-ctrl")?.uncertain, true);
	assert.ok(listJson.factories.find(x => x.name === "corrupt-ctrl")?.control_error);
	assert.equal(listJson.damaged.length, 1);
	assert.equal(listJson.damaged[0]?.factory_id, orphanId);
	assert.equal(listJson.damaged[0]?.damaged, true);
	assert.equal(listJson.damaged[0]?.status, "uncertain");

	// Querying the damaged factory directly shows uncertain/damaged evidence.
	const ctrlDetail = runCli(["status", "corrupt-ctrl"], env);
	assert.equal(ctrlDetail.status, 0, `stderr: ${ctrlDetail.stderr}`);
	assert.match(ctrlDetail.stdout, /control uncertain/i);
	assert.match(ctrlDetail.stdout, /UNCERTAIN \/ DAMAGED EVIDENCE/i);

	// Querying the orphan deletion id directly shows it as damaged instead of falsely reporting not found.
	const orphanDetail = runCli(["status", orphanId, "--json"], env);
	assert.equal(orphanDetail.status, 0, `stderr: ${orphanDetail.stderr}`);
	const orphanParsed = JSON.parse(orphanDetail.stdout) as { factory: { management: string | null }; uncertain: boolean; damaged?: boolean; evidence?: string };
	assert.equal(orphanParsed.factory.management, null);
	assert.equal(orphanParsed.uncertain, true);
	assert.equal(orphanParsed.damaged, true);
	assert.equal(orphanParsed.evidence, "unavailable");

	const orphanText = runCli(["status", orphanId], env);
	assert.equal(orphanText.status, 0, `stderr: ${orphanText.stderr}`);
	assert.match(orphanText.stdout, /Management:\s+unknown/i);

	assertStateDirUnchanged(f.root, before, "damaged factory state root");

	// Unknown subcommand and invalid flag exit non-zero.
	const badCmd = runCli(["bogus"], env);
	assert.notEqual(badCmd.status, 0);
	assert.match(badCmd.stderr, /Unknown subcommand: bogus/);

	const badFlag = runCli(["status", "--nope"], env);
	assert.notEqual(badFlag.status, 0);
	assert.match(badFlag.stderr, /Unexpected flag: --nope/);

	// Corrupt SQLite file exits non-zero with a clear reason (never reports empty).
	const corruptRoot = mkdtempSync(join(tmpdir(), "pi-factory-corrupt-db-"));
	try {
		const corruptEnv = makeEnv(corruptRoot);
		writeFileSync(join(corruptEnv.PI_FACTORY_STATE_DIR!, "factories.sqlite"), "not a sqlite database");
		const corruptRes = runCli(["status"], corruptEnv);
		assert.notEqual(corruptRes.status, 0);
		assert.ok(corruptRes.stderr.trim().length > 0);
	} finally {
		rmSync(corruptRoot, { recursive: true, force: true });
	}
});

test("pi-factory status list and detail agree on damaged Direction request and node evidence", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Damaged evidence parity",
		agents: [{
			node_id: "build",
			persona: "builder",
			sub_task: "Work",
			intervention: {
				choices: [{ choice_id: "ok", label: "Proceed" }],
			},
		}],
	};
	const published = ops({ action: "publish", name: "req-damaged", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-req-dmg" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "dmg-ref-1", brief: "Trigger request" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });

	// Write a valid completion for build so node evidence is NOT the only source when we corrupt the request.
	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	atomicJson(
		resultPath(run.manifest.session_dir, buildEntry.instance_id),
		completionRecord(buildConfig, { agent_name: buildEntry.persona_name, node_id: "build", status: "success", summary: "Done", detail: "Finished" }, "not_required", "2026-01-01T00:00:01.000Z"),
	);

	// Now create a Direction request and corrupt its digest so request evidence is damaged.
	const proc = directionProcess(process.pid);
	const reqDb = openRequestDatabase(statePath);
	try {
		inTransaction(reqDb, () => {
			const created = createRequest(reqDb, {
				factory_id: published.factory_id,
				input_id: run.input_id,
				attempt_id: run.attempt_id,
				task_id: run.task_id,
				node_id: "build",
				node_attempt_id: `${buildConfig.instance_id}.1`,
				question: "Damaged?",
				reason: "Corrupt row test",
				choices: ["ok"],
			}, {
				instance_id: buildEntry.instance_id,
				run_token: run.manifest.token,
				session_id: `sess-${buildEntry.instance_id}`,
				incarnation: "inc-dmg",
				pid: process.pid,
				...proc,
			});
			reqDb.prepare("UPDATE factory_requests SET record_digest = ? WHERE request_id = ?").run("bad-digest", created.request_id);
		});
	} finally {
		reqDb.close();
	}

	// Second factory on its own checkout directory: valid requests, but damaged/missing node evidence on a released run.
	const f2 = serviceFixture(t, ["builder"]);
	const ops2 = factoryOperations(statePath, f2.service, { coordinationPath });
	const auth2 = createManagerAuthority({ pi_session_id: "sess-node-dmg" });
	const published2 = ops2({
		action: "publish",
		name: "node-damaged-2",
		draft: {
			project_cwd: f2.cwd,
			topology: "graph",
			task: "Node dmg 2",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
		},
		sessionModel,
	});
	ops2({ action: "resume", factory_id: published2.factory_id, authority: auth2 });
	ops2({ action: "submit", factory_id: published2.factory_id, authority: auth2, reference: "nd-ref-1", brief: "Corrupt node result" });
	const run2 = await ops2({ action: "launch", factory_id: published2.factory_id, authority: auth2 });
	const build2 = run2.manifest.pane_manifest.find(e => e.node_id === "build")!;
	writeFileSync(resultPath(run2.manifest.session_dir, build2.instance_id), "{not json");
	revokeManagerAuthority(auth);
	revokeManagerAuthority(auth2);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	const listJson = JSON.parse(runCli(["status", "--json"], env).stdout) as {
		factories: Array<{ name: string; uncertain: boolean; uncertainty: string[] }>;
	};
	const listText = runCli(["status"], env).stdout;

	for (const name of ["req-damaged", "node-damaged-2"]) {
		const row = listJson.factories.find(x => x.name === name)!;
		const detailJson = JSON.parse(runCli(["status", name, "--json"], env).stdout) as {
			uncertain: boolean;
			uncertainty: string[];
		};
		const detailText = runCli(["status", name], env).stdout;
		assert.equal(row.uncertain, true, `${name} list must report uncertain`);
		assert.equal(detailJson.uncertain, true, `${name} detail must report uncertain`);
		assert.deepEqual(row.uncertainty, detailJson.uncertainty, `${name} list and detail uncertainty must match`);
		const line = listText.trim().split("\n").find(l => l.startsWith(`${name} `))!;
		assert.match(line, /uncertain/i, `${name} list text must show uncertain`);
		assert.match(detailText, /UNCERTAIN \/ DAMAGED EVIDENCE/i, `${name} detail text must show uncertain evidence`);
	}
	const reqRow = listJson.factories.find(x => x.name === "req-damaged")!;
	assert.ok(reqRow.uncertainty.some(u => /request|digest/i.test(u)), `expected request error, got: ${reqRow.uncertainty.join("; ")}`);
	// State preservation: keep real state and add an `[uncertain]` marker rather than replacing it with plain `uncertain`.
	const reqLine = listText.trim().split("\n").find(l => l.startsWith("req-damaged "))!;
	assert.match(reqLine, /ended \(succeeded, unsettled\) \[uncertain\]/, `expected preserved ended state with [uncertain] marker, got: ${reqLine}`);
	const reqDetailText = runCli(["status", "req-damaged"], env).stdout;
	assert.match(reqDetailText, /State:\s+ended \[uncertain\]/, `expected detail header to preserve ended [uncertain], got:\n${reqDetailText}`);
	// Avoid duplicating request_errors under two headings in detail text.
	assert.equal(reqDetailText.includes("Direction request evidence errors:"), false, `unexpected duplicate request error section:\n${reqDetailText}`);
	const nodeRow = listJson.factories.find(x => x.name === "node-damaged-2")!;
	assert.ok(nodeRow.uncertainty.some(u => /Node build/i.test(u)), `expected node error, got: ${nodeRow.uncertainty.join("; ")}`);
	const nodeLine = listText.trim().split("\n").find(l => l.startsWith("node-damaged-2 "))!;
	assert.match(nodeLine, /running \(0\/1\) \[uncertain\]/, `expected preserved running state with [uncertain] marker, got: ${nodeLine}`);
});

test("pi-factory status preserves known management when inspection throws instead of defaulting to unmanaged", { timeout: 60000 }, t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Inspect failure preserves management",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const published = ops({ action: "publish", name: "managed-broken", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-mb" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "mb-1", brief: "Input to corrupt" });
	revokeManagerAuthority(auth);

	// Corrupt factory_inputs.record_digest so list still knows management=managed while inspectLive throws.
	const db = new DatabaseSync(statePath);
	try {
		db.prepare("UPDATE factory_inputs SET record_digest = ? WHERE factory_id = ?").run("bad-input-digest", published.factory_id);
	} finally {
		db.close();
	}

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});
	const detailRes = runCli(["status", "managed-broken", "--json"], env);
	assert.equal(detailRes.status, 0, `stderr: ${detailRes.stderr}`);
	const parsed = JSON.parse(detailRes.stdout) as {
		factory: { management: string | null };
		uncertain: boolean;
		damaged?: boolean;
	};
	assert.equal(parsed.factory.management, "managed");
	assert.equal(parsed.uncertain, true);
	assert.equal(parsed.damaged, true);
});

test("pi-factory status keeps local paths and routes intact while stripping terminal control chars", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Path and route preservation",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 2, on_exhausted: "needs_attention" },
				intervention: {
					choices: [
						{ choice_id: "ship", label: `Approve ${f.cwd}/src/main.ts`, route: "approve" },
						{ choice_id: "fix", label: `Reject ${f.cwd}/src/main.ts`, route: "reject" },
					],
				},
			},
		],
	};
	const published = ops({ action: "publish", name: "path-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-path" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "path-ref-1", brief: "Keep local facts" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });

	const revEntry = run.manifest.pane_manifest.find(e => e.node_id === "review")!;
	const revConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${revEntry.instance_id}.config.json`));
	const proc = directionProcess(process.pid);
	const rawQuestion = `Inspect ${f.cwd}/src/main.ts\x1b[31m\u202e now?`;
	const rawReason = `Log at ${f.home}/logs/check.log\nfailed line 12`;
	const rawEvidence = `Evidence file ${f.cwd}/out/report.txt\x07`;
	const rawRationale = `See ${f.home}/notes/decision.md`;
	const reqDb = openRequestDatabase(statePath);
	try {
		inTransaction(reqDb, () => {
			createRequest(reqDb, {
				factory_id: published.factory_id,
				input_id: run.input_id,
				attempt_id: run.attempt_id,
				task_id: run.task_id,
				node_id: "review",
				node_attempt_id: `${revConfig.instance_id}.1`,
				question: rawQuestion,
				reason: rawReason,
				evidence: [rawEvidence],
				choices: ["ship", "fix"],
				recommendation: { choice_id: "ship", rationale: rawRationale },
			}, {
				instance_id: revEntry.instance_id,
				run_token: run.manifest.token,
				session_id: `sess-${revEntry.instance_id}`,
				incarnation: "inc-path",
				pid: process.pid,
				...proc,
			});
		});
	} finally {
		reqDb.close();
	}
	revokeManagerAuthority(auth);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	const jsonRes = runCli(["status", "path-factory", "--json"], env);
	assert.equal(jsonRes.status, 0, `stderr: ${jsonRes.stderr}`);
	const parsed = JSON.parse(jsonRes.stdout) as {
		pending_requests: Array<{
			question: string;
			reason: string;
			evidence: string[];
			choices: Array<{ choice_id: string; label: string; route?: string }>;
			recommendation?: { choice_id: string; rationale?: string };
		}>;
	};
	const req = parsed.pending_requests[0]!;
	assert.equal(req.question, rawQuestion);
	assert.equal(req.reason, rawReason);
	assert.deepEqual(req.evidence, [rawEvidence]);
	assert.deepEqual(req.choices, [
		{ choice_id: "ship", label: `Approve ${f.cwd}/src/main.ts`, route: "approve" },
		{ choice_id: "fix", label: `Reject ${f.cwd}/src/main.ts`, route: "reject" },
	]);
	assert.deepEqual(req.recommendation, { choice_id: "ship", rationale: rawRationale });

	const textRes = runCli(["status", "path-factory"], env);
	assert.equal(textRes.status, 0, `stderr: ${textRes.stderr}`);
	assert.ok(textRes.stdout.includes(`${f.cwd}/src/main.ts`), "text must keep local cwd path");
	assert.ok(textRes.stdout.includes(`${f.home}/logs/check.log`), "text must keep local home path");
	assert.ok(textRes.stdout.includes(`${f.cwd}/out/report.txt`), "text must keep local evidence path");
	assert.ok(textRes.stdout.includes(`${f.home}/notes/decision.md`), "text must keep local rationale path");
	assert.match(textRes.stdout, /ship:.*-> approve/);
	assert.match(textRes.stdout, /fix:.*-> reject/);
	assert.equal(textRes.stdout.includes("\x1b"), false, "text must strip ANSI escape");
	assert.equal(textRes.stdout.includes("\u202e"), false, "text must strip bidi override");
	assert.equal(textRes.stdout.includes("\x07"), false, "text must strip BEL control char");
});

test("pi-factory status detail prints attention summaries matching the shared viewer window and omits empty attention", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Attention summary test",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const published = ops({ action: "publish", name: "attn-factory", draft, sessionModel });
	const idleHealthy = ops({ action: "publish", name: "attn-healthy", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-attn" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });

	// Settle 6 failed runs (one beyond ATTENTION_RESULT_WINDOW = 5) so the oldest failure is evicted from attention.
	const inputIds: string[] = [];
	for (let i = 1; i <= 6; i += 1) {
		const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: `attn-ref-${i}`, brief: `Fail ${i}` });
		inputIds.push(submitted.input_id);
		const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
		const buildEntry = run.manifest.pane_manifest[0]!;
		const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
		atomicJson(
			resultPath(run.manifest.session_dir, buildEntry.instance_id),
			completionRecord(buildConfig, { agent_name: buildEntry.persona_name, node_id: "build", status: "failure", summary: `Boom ${i}`, detail: `Failed ${i}` }, "not_required", `2026-01-01T00:00:0${i}.000Z`),
		);
		await ops({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	}
	revokeManagerAuthority(auth);
	assert.ok(idleHealthy.factory_id);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	const listJson = JSON.parse(runCli(["status", "--json"], env).stdout) as {
		factories: Array<{ name: string; summary: { evidence: string; attention_count: number } }>;
	};
	const row = listJson.factories.find(x => x.name === "attn-factory")!;
	assert.equal(row.summary.evidence, "available");
	assert.equal(row.summary.attention_count, 5, "viewer attention window keeps only the 5 most recent failed runs");

	const detailJson = JSON.parse(runCli(["status", "attn-factory", "--json"], env).stdout) as {
		summary: { evidence: string; attention_count: number };
		attention: { total: number; items: Array<{ source: string; inputId?: string }> } | null;
	};
	assert.equal(detailJson.summary.attention_count, row.summary.attention_count);
	assert.ok(detailJson.attention);
	assert.equal(detailJson.attention.total, 5);
	assert.equal(detailJson.attention.items.length, 5);
	assert.equal(detailJson.attention.items.every(item => item.source === "failed_run"), true);
	assert.equal(detailJson.attention.items.some(item => item.inputId === inputIds[0]), false, "oldest settled failure must not remain in attention");

	const detailText = runCli(["status", "attn-factory"], env).stdout;
	assert.match(detailText, /Attention \(5\):/);
	assert.match(detailText, /Failed run/i);
	assert.equal(detailText.includes(inputIds[0]!), false, "evicted oldest failure must not appear in attention text");

	const healthyText = runCli(["status", "attn-healthy"], env).stdout;
	assert.equal(healthyText.includes("Attention ("), false, `healthy factory must have no Attention section:\n${healthyText}`);
});

test("pending launch_not_released restart shows cause with no retry command, and exhausted non-release shows cause with retry command", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const secret = "sk-restartsecret1234567890abcdefgh";
	const leakedPath = join(f.cwd, "private-dir", "launch.log");
	const longCause = `hc-restart-boom ${leakedPath} TOKEN=${secret}\x1b[33m ${"z".repeat(600)}`;
	let failNextLaunch = true;
	const ops = factoryOperations(statePath, f.service, {
		coordinationPath,
		atLaunchCommit: phase => {
			if (phase === "release_before_commit" && failNextLaunch) {
				throw new Error(longCause);
			}
		},
	});
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Pending non-release restart attention test",
		restart: { max_restarts: 1 },
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const published = ops({ action: "publish", name: "restart-attn-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-restart-attn" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "rst-ref-1", brief: "Fail then restart" });

	const markLatestExited = () => {
		const last = ops({ action: "inspect", factory_id: published.factory_id }).attempts.at(-1)!;
		const dir = join(f.cwd, ".pi", "agent-sessions", last.task_id);
		for (const name of readdirSync(dir).filter(n => n.endsWith(".ready.json"))) {
			const p = join(dir, name);
			writeFileSync(p, JSON.stringify({ ...readJson<Record<string, unknown>>(p), pid: 999999800 }));
		}
	};

	await assert.rejects(() => ops({ action: "launch", factory_id: published.factory_id, authority: auth }), /hc-restart-boom/);
	markLatestExited();
	const settled1 = await ops({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	assert.equal(settled1.proven_not_released, true);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	// Pending restart case: says restart is pending, carries bounded scrubbed cause, shows NO retry command.
	const pendingJsonRes = runCli(["status", "restart-attn-factory", "--json"], env);
	assert.equal(pendingJsonRes.status, 0, pendingJsonRes.stderr);
	const pendingJson = JSON.parse(pendingJsonRes.stdout) as {
		attention: { total: number; items: Array<{ source: string; inputId?: string; attemptId?: string; reason?: string; retryCommand?: string }> };
		queue: { inputs: Array<{ input_id: string; attempt_state: string | null }> };
	};
	const att1 = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id)!;
	assert.equal(att1.state, "proven_not_released");
	assert.equal(att1.error, PROVEN_NON_RELEASE_ERROR);
	assert.equal(pendingJson.queue.inputs.find(i => i.input_id === submitted.input_id)?.attempt_state, "proven_not_released");
	const pendingItem = pendingJson.attention.items.find(i => i.source === "pending_restart" && i.attemptId === att1.attempt_id)!;
	assert.ok(pendingItem, `expected pending_restart item:\n${pendingJsonRes.stdout}`);
	assert.equal(pendingJson.attention.items.some(i => i.source === "failed_run"), false, "pending restart must not also raise failed_run");
	assert.equal(pendingItem.retryCommand, undefined, "pending restart must not carry retryCommand");
	assert.ok(pendingItem.reason, "pending restart must carry underlying reason");
	assert.match(pendingItem.reason, /hc-restart-boom/);
	assert.match(pendingItem.reason, /\[redacted-path\]/);
	assert.match(pendingItem.reason, /\[redacted-secret\]/);
	assert.equal(pendingItem.reason.includes(secret), false);
	assert.equal(pendingItem.reason.includes(leakedPath), false);
	assert.equal(pendingItem.reason.includes("\x1b"), false);
	assert.ok(Array.from(pendingItem.reason).length <= 512);

	const pendingText = runCli(["status", "restart-attn-factory"], env).stdout;
	assert.match(pendingText, /Pending restart 1\/1 \(1 left\)/);
	assert.match(pendingText, /hc-restart-boom/);
	assert.equal(pendingText.includes("pi-factory retry"), false, `pending restart must show no retry command:\n${pendingText}`);
	assert.equal(pendingText.includes(secret), false);

	// Launch the pending restart (and fail before release again) -> restart limit is exhausted, retry command is now shown.
	await assert.rejects(() => ops({ action: "launch", factory_id: published.factory_id, authority: auth }), /hc-restart-boom/);
	markLatestExited();
	const settled2 = await ops({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	assert.equal(settled2.proven_not_released, true);
	const exhaustedJsonRes = runCli(["status", "restart-attn-factory", "--json"], env);
	assert.equal(exhaustedJsonRes.status, 0, exhaustedJsonRes.stderr);
	const exhaustedJson = JSON.parse(exhaustedJsonRes.stdout) as {
		attention: { items: Array<{ source: string; inputId?: string; attemptId?: string; reason?: string; retryCommand?: string }> };
		queue: { inputs: Array<{ input_id: string; attempt_state: string | null }> };
	};
	const att2 = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id && a.attempt_id !== att1.attempt_id)!;
	assert.notEqual(att2.attempt_id, att1.attempt_id);
	assert.equal(att2.state, "proven_not_released");
	assert.equal(att2.error, PROVEN_NON_RELEASE_ERROR);
	assert.equal(exhaustedJson.queue.inputs.find(i => i.input_id === submitted.input_id)?.attempt_state, "proven_not_released");
	assert.equal(exhaustedJson.attention.items.some(i => i.attemptId === att1.attempt_id), false, "prior attempt attention must clear when restart launches");
	const exhaustedItem = exhaustedJson.attention.items.find(i => i.source === "restart_exhausted" && i.attemptId === att2.attempt_id)!;
	assert.ok(exhaustedItem, `expected restart_exhausted item:\n${exhaustedJsonRes.stdout}`);
	assert.equal(exhaustedItem.retryCommand, `pi-factory retry ${published.factory_id} ${submitted.input_id} ${att2.attempt_id}`);
	assert.match(exhaustedItem.reason ?? "", /hc-restart-boom/);
	assert.equal((exhaustedItem.reason ?? "").includes(secret), false);
	assert.equal((exhaustedItem.reason ?? "").includes(leakedPath), false);
	assert.ok(Array.from(exhaustedItem.reason ?? "").length <= 512);

	const exhaustedText = runCli(["status", "restart-attn-factory"], env).stdout;
	assert.match(exhaustedText, /Restart limit exhausted \(1\/1\)/);
	assert.match(exhaustedText, /hc-restart-boom/);
	assert.ok(exhaustedText.includes(`pi-factory retry ${published.factory_id} ${submitted.input_id} ${att2.attempt_id}`), exhaustedText);

	failNextLaunch = false;
	revokeManagerAuthority(auth);
});
