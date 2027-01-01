import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { cancelPath, claimOutcome, outcomeClaimPath, readRunCancelRecordSafe, runCancelPath } from "../bootstrap/cancellation.ts";
import { claimHandoff, offerHandoff } from "../bootstrap/handoff.ts";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority, type ClearanceDecision } from "../factory/operations.ts";
import { encodeSettlement } from "../factory/settlement.ts";
import { classifyDaemonHeldRun, probeDaemon } from "../factory/daemon.ts";
import { observeSettlement } from "./factory-settlement.ts";
import { deriveLastRun, formatFactoryEndedWord, formatFactoryStateLabel, formatLastRunLine, readFactoryStatusDetail, readFactoryStatusList, type StatusDetailResult, type StatusFactoryRow } from "../factory/status.ts";
import { formatStatusDetail, formatStatusList } from "../factory/status-view.ts";
import { liveSnapshot } from "../factory/viewer/live.ts";
import { createViewerReader } from "../factory/viewer/server.ts";
import { buildAttemptRow, buildCheckoutHoldRow, buildDaemonMemberRow, buildFactoryHoldRow, buildInputRow, type StoredAttempt, type StoredCheckoutHold, type StoredFactoryHold } from "./factory-records.ts";
import { createRequest, directionProcess, inTransaction, openRequestDatabase } from "./factory-requests.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { finalizeReview, reserveRevision, reviewLoopFor, revisionExhaustionReason } from "./review-loop.ts";
import { atomicJson, completionRecord, dispositionPath, dispositionRecord, readJson, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
import { runCliPty } from "./test-support/factory-cli-pty.ts";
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

test("pi-factory receipt reads historical inputs and recorded node errors without a daemon or writes", async t => {
	const f = serviceFixture(t, ["builder"]);
	const ops = factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath: join(f.root, "factory-coordination.sqlite") });
	const published = ops({ action: "publish", name: "receipt-test", draft: {
		project_cwd: f.cwd, topology: "graph", task: "Report a failed node",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	}, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "receipt-session" });
	t.after(() => revokeManagerAuthority(auth));
	const factory_id = published.factory_id;
	ops({ action: "resume", factory_id, authority: auth });
	const dropped = ops({ action: "submit", factory_id, authority: auth, reference: "case-dropped", brief: "Discard this brief" });
	await ops({ action: "discard", factory_id, authority: auth, input_id: dropped.input_id, confirm: async () => true });
	const input = ops({ action: "submit", factory_id, authority: auth, reference: "case-failed", brief: "First line\nSecond line" });
	const run = await ops({ action: "launch", factory_id, authority: auth });
	const node = run.manifest.pane_manifest[0]!;
	writeFileSync(join(run.manifest.session_dir, `${node.instance_id}.error.json`), JSON.stringify({ error: "\x1b[31mprovider unavailable\x1b[0m", last_response: "Build reached validation", provider_error: "Bad quota: Bearer disposable-test-token" }));
	const env = makeEnv(f.root, { HOME: f.home, PI_FACTORY_STATE_DIR: f.root,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_COORDINATION_DIR: f.root, PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock") });
	const before = snapshotStateDir(f.root);
	const text = runCli(["receipt", "receipt-test", "2"], env);
	assert.equal(text.status, 0, text.stderr);
	assert.match(text.stdout, /First line\nSecond line/);
	assert.ok(text.stdout.includes(run.manifest.task_id));
	assert.match(text.stdout, /build.*provider unavailable.*unconfirmed/);
	assert.doesNotMatch(text.stdout, /\x1b/);
	for (const token of [input.input_id, input.input_id.slice(0, 12), "case-failed", "case-f", "2"]) {
		const result = runCli(["receipt", factory_id, token, "--json"], env);
		assert.equal(result.status, 0, result.stderr);
		const receipt = JSON.parse(result.stdout);
		assert.equal(receipt.input_id, input.input_id);
		assert.equal(receipt.brief, "First line\nSecond line");
		assert.equal(receipt.runs[0].nodes[0].recorded_error.message, "provider unavailable");
		assert.equal(receipt.runs[0].nodes[0].failure.last_response, "Build reached validation");
		assert.match(receipt.runs[0].nodes[0].failure.provider_error, /Bad quota/);
		assert.doesNotMatch(result.stdout, /disposable-test-token/);
	}
	const discarded = runCli(["receipt", factory_id, "1", "--json"], env);
	assert.equal(discarded.status, 0, discarded.stderr);
	assert.equal(JSON.parse(discarded.stdout).disposition, "discarded");
	const ambiguous = runCli(["receipt", factory_id, "case-"], env);
	assert.equal(ambiguous.status, 1, ambiguous.stderr);
	assert.equal(ambiguous.stdout, "");
	assert.match(ambiguous.stderr, /#1 case-dropped/);
	assert.match(ambiguous.stderr, /#2 case-failed/);
	const missing = runCli(["receipt", factory_id, "--json"], env);
	assert.equal(missing.status, 2, missing.stderr);
	assert.match(missing.stderr, /Usage: pi-factory receipt/);
	assert.equal(missing.stdout, "");
	assertStateDirUnchanged(f.root, before);

	const db = new DatabaseSync(join(f.root, "factories.sqlite"));
	try {
		db.prepare("UPDATE factory_attempts SET record_digest = ? WHERE attempt_id = ?").run("0".repeat(64), run.attempt_id);
	} finally { db.close(); }
	const damaged = runCli(["receipt", factory_id, "2", "--json"], env);
	assert.equal(damaged.status, 0, damaged.stderr);
	const receipt = JSON.parse(damaged.stdout);
	assert.equal(receipt.input_id, input.input_id);
	assert.equal(receipt.runs[0].evidence, "unavailable");
	assert.match(receipt.runs[0].evidence_error, /attempt evidence mismatch/i);
});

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
	assert.equal(lines.length, 6, `expected daemon header + start advice + a blank line + 3 lines, got:\n${listRes.stdout}`);
	assert.match(lines[0]!, /^Daemon:\s*down$/i);
	assert.match(lines[1]!, /pi-factory install/);
	assert.match(lines[3]!, /◌ alpha-managed v1 +idle$/);
	assert.match(lines[4]!, /beta-stopped v1 +blocked · stopped$/);
	assert.match(lines[5]!, /gamma-loose v1 +idle · unmanaged$/);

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

	const byId = runCli(["status", stoppedManaged.factory_id, "--verbose"], env);
	assert.equal(byId.status, 0, `stderr: ${byId.stderr}`);
	assert.match(byId.stdout, /beta-stopped/);
	assert.match(byId.stdout, new RegExp(stoppedManaged.factory_id));
	assert.match(byId.stdout, /v1/);
	assert.match(byId.stdout, /STOPPED/);

	// Unknown factory exits non-zero with the reason.
	const unknownRes = runCli(["status", "does-not-exist"], env);
	assert.notEqual(unknownRes.status, 0);
	assert.match(unknownRes.stderr, /Factory not found: does-not-exist/);

	// Storage must remain byte-for-byte identical.
	assertStateDirUnchanged(f.root, before, "factory state root");
});

test("pi-factory status groups held-up nodes, expands detail with --verbose, and colours only on request", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Ship in three stages",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Implement" },
			{ node_id: "review", persona: "reviewer", sub_task: "Review", depends_on: ["build"] },
			{ node_id: "merge", persona: "builder", sub_task: "Merge", depends_on: ["review"] },
		],
	};
	const published = ops({ action: "publish", name: "held-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-held" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "held-ref-1", brief: "Stop after the first stage" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	atomicJson(
		resultPath(run.manifest.session_dir, buildEntry.instance_id),
		completionRecord(buildConfig, { agent_name: buildEntry.persona_name, node_id: "build", status: "partial", summary: "Half done", detail: "Half done" }, "not_required", "2026-01-01T00:00:01.000Z"),
	);
	revokeManagerAuthority(auth);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});
	const status = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
		const result = runCli(["status", "held-factory", ...args], { ...env, ...extra });
		assert.equal(result.status, 0, `stderr: ${result.stderr}`);
		return result.stdout;
	};

	const plain = status([]);
	assert.match(plain, /↳ partial: build/);
	assert.doesNotMatch(plain, /Factory ID:/);
	assert.equal(plain.includes("\x1b"), false, "piped status must not be coloured");
	assert.match(status(["--verbose"]), new RegExp(`^Factory ID: ${published.factory_id}$`, "m"));

	// The formatter is pure, so the held-up shape can be set on a real detail result.
	const held = JSON.parse(status(["--json"])) as StatusDetailResult;
	for (const node of held.nodes) if (node.id !== "build") node.status = "blocked";
	assert.match(formatStatusDetail(held), /↳ blocked: review, merge \(held up by build\)/);
	const expanded = formatStatusDetail(held, { verbose: true });
	assert.match(expanded, /↳ blocked: review$|↳ blocked: review /m);
	assert.match(expanded, /↳ blocked: merge$|↳ blocked: merge /m);

	const coloured = status([], { FORCE_COLOR: "1" });
	assert.ok(coloured.includes("\x1b["), "FORCE_COLOR must colour piped status");
	assert.equal(stripVTControlCharacters(coloured), plain, "colour must not change the text");
	assert.equal(status([], { NO_COLOR: "1" }), plain);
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
	assert.match(listRes.stdout, /runner-factory v1 +running \(1\/2\) · 1 queued/);

	const detailRes = runCli(["status", "runner-factory", "--verbose"], env);
	assert.equal(detailRes.status, 0, `stderr: ${detailRes.stderr}`);
	assert.match(detailRes.stdout, /run-ref-1/);
	assert.match(detailRes.stdout, /run-ref-2/);
	assert.match(detailRes.stdout, /Queue \(/);
	assert.match(detailRes.stdout, /^Run {2}factory_run_.*\d\/2 nodes finished$/m);
	// Box-drawing output from bootstrap/graph-view.ts renderGraph
	assert.match(detailRes.stdout, /[┌┐└┘│─►→]/);
	assert.match(detailRes.stdout, /build/);
	assert.match(detailRes.stdout, /check/);
	assert.match(detailRes.stdout, /↳ succeeded: build/);
	assert.match(detailRes.stdout, /↳ (waiting|pending): check/);
	// A healthy running factory whose second queued input is only held by its own run (factory_held) has zero attention items.
	assert.equal(/Attention \(|Action needed/.test(detailRes.stdout), false, `unexpected attention section for factory_held backlog:\n${detailRes.stdout}`);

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
	assert.match(textRes.stdout, /Action needed \(1\)/);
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
	assert.match(listRes.stdout, /healthy-one v1 +idle/);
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
	assert.match(ctrlDetail.stdout, /^Evidence: (damaged\/)?uncertain$/m);

	// Querying the orphan deletion id directly shows it as damaged instead of falsely reporting not found.
	const orphanDetail = runCli(["status", orphanId, "--json"], env);
	assert.equal(orphanDetail.status, 0, `stderr: ${orphanDetail.stderr}`);
	const orphanParsed = JSON.parse(orphanDetail.stdout) as { factory: { management: string | null }; uncertain: boolean; damaged?: boolean; evidence?: string; last_run: { state: string; reason?: string } | null };
	assert.equal(orphanParsed.factory.management, null);
	assert.equal(orphanParsed.uncertain, true);
	assert.equal(orphanParsed.damaged, true);
	assert.equal(orphanParsed.evidence, "unavailable");
	assert.equal(orphanParsed.last_run?.state, "unknown");
	assert.ok(orphanParsed.last_run?.reason);

	const orphanText = runCli(["status", orphanId], env);
	assert.equal(orphanText.status, 0, `stderr: ${orphanText.stderr}`);
	assert.match(orphanText.stdout, /management unknown/i);
	assert.match(orphanText.stdout, /^Last run: unknown$/m);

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
		const line = listLine(listText, `${name} `);
		assert.match(line, /uncertain/i, `${name} list text must show uncertain`);
		assert.match(detailText, /^Evidence: (damaged\/)?uncertain$/m, `${name} detail text must show uncertain evidence`);
	}
	const reqRow = listJson.factories.find(x => x.name === "req-damaged")!;
	assert.ok(reqRow.uncertainty.some(u => /request|digest/i.test(u)), `expected request error, got: ${reqRow.uncertainty.join("; ")}`);
	// State preservation: keep real state and add an `[uncertain]` marker rather than replacing it with plain `uncertain`.
	const reqLine = listLine(listText, "req-damaged ");
	assert.match(reqLine, /ended \(succeeded\) · uncertain/, `expected preserved ended state with [uncertain] marker, got: ${reqLine}`);
	const reqDetailText = runCli(["status", "req-damaged"], env).stdout;
	assert.match(reqDetailText, /ENDED \(succeeded\) · UNCERTAIN/, `expected detail header to preserve ended [uncertain], got:\n${reqDetailText}`);
	// Avoid duplicating request_errors under two headings in detail text.
	assert.equal(reqDetailText.includes("Direction request evidence errors:"), false, `unexpected duplicate request error section:\n${reqDetailText}`);
	const nodeRow = listJson.factories.find(x => x.name === "node-damaged-2")!;
	assert.ok(nodeRow.uncertainty.some(u => /Node build/i.test(u)), `expected node error, got: ${nodeRow.uncertainty.join("; ")}`);
	const nodeLine = listLine(listText, "node-damaged-2 ");
	assert.match(nodeLine, /running \(0\/1\) · uncertain/, `expected preserved running state with [uncertain] marker, got: ${nodeLine}`);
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
	assert.match(textRes.stdout, /ship +.*→ approve/);
	assert.match(textRes.stdout, /fix +.*→ reject/);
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
		const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: i === 6 ? "-attn-ref-6" : `attn-ref-${i}`, brief: `Fail ${i}` });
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
	assert.match(detailText, /^Attention \(5\)$/m);
	assert.match(detailText, /Failed run/i);
	assert.match(detailText, /6 closed omitted.*pi-factory receipt/);
	assert.match(detailText, /^  More: pi-factory receipt -- \S+ -attn-ref-6$/m);
	const hinted = runCli(["receipt", "--", published.factory_id, "-attn-ref-6"], env);
	assert.equal(hinted.status, 0, hinted.stderr);
	assert.match(hinted.stdout, /Reference: -attn-ref-6/);

	const unsafe = readFactoryStatusDetail(createViewerReader({ statePath, coordinationPath, env }), published.factory_id, {
		running: false, socket_path: join(f.root, "absent.sock"),
	});
	const last = unsafe.attention?.items.at(-1);
	assert.ok(last);
	last.reference = "not a shell-safe reference";
	assert.ok(formatStatusDetail(unsafe).split("\n").includes(`  More: pi-factory receipt ${published.factory_id}`));
	assert.equal(detailText.includes(inputIds[0]!), false, "evicted oldest failure must not appear in attention text");

	const healthyText = runCli(["status", "attn-healthy"], env).stdout;
	assert.equal(healthyText.includes("Attention ("), false, `healthy factory must have no Attention section:\n${healthyText}`);
});

test("receipt browses all retained inputs offline, newest first, with brief and outcome filtering", async t => {
	const f = serviceFixture(t, ["builder"]);
	const ops = factoryOperations(join(f.root, "factories.sqlite"), f.service, { coordinationPath: join(f.root, "factory-coordination.sqlite") });
	const draft: GenerateRequest = {
		project_cwd: f.cwd, topology: "graph", task: "Receipt history",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const auth = createManagerAuthority({ pi_session_id: "receipt-history" });
	t.after(() => revokeManagerAuthority(auth));
	const publish = (name: string) => ops({ action: "publish", name, draft, sessionModel }).factory_id;
	const submit = (factory_id: string, reference: string, brief: string) => ops({ action: "submit", factory_id, authority: auth, reference, brief });
	const env = makeEnv(f.root, { HOME: f.home, PI_FACTORY_STATE_DIR: f.root,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_COORDINATION_DIR: f.root, PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"), NO_COLOR: "1" });
	const pty = (args: string[], steps: Parameters<typeof runCliPty>[3]) => runCliPty(PI_FACTORY_BIN, ["receipt", ...args], env, steps);
	const factory_id = publish("primary-history");
	publish("empty-factory");
	ops({ action: "resume", factory_id, authority: auth });
	const completed = submit(factory_id, "completed-ref", "Copper tiles");
	const run = await ops({ action: "launch", factory_id, authority: auth });
	const node = run.manifest.pane_manifest[0]!;
	const config = readJson<WorkerConfig>(join(run.manifest.session_dir, `${node.instance_id}.config.json`));
	atomicJson(resultPath(run.manifest.session_dir, node.instance_id), completionRecord(config,
		{ agent_name: node.persona_name, node_id: "build", status: "failure", summary: "No result", detail: "Failed" }, "not_required", "2026-01-01T00:00:00.000Z"));
	assert.equal((await ops({ action: "settle_run", factory_id, authority: auth })).settled, true);
	ops({ action: "record_outcome", factory_id, input_id: completed.input_id, outcome: "abandoned",
		note: "No longer needed", caller: "human", recorded_by: "human:receipt-history" });
	const dropped = submit(factory_id, "dropped-ref", "Indigo tiles");
	await ops({ action: "discard", factory_id, authority: auth, input_id: dropped.input_id, confirm: async () => true });
	submit(factory_id, "queued-ref", "Silver tiles");
	const sole = await pty([], [{ expect: "Filter:", send: "ABANDONED\r" }]);
	assert.equal(sole.status, 0, sole.output);
	assert.match(sole.output, /#3.*queued.*Silver tiles[\s\S]*#2.*discarded.*Indigo tiles[\s\S]*#1.*failed.*abandoned.*Copper tiles/);
	assert.match(sole.output, /Reference: completed-ref/);
	assert.doesNotMatch(sole.output, /Select a factory/);

	const other = publish("other-history");
	ops({ action: "resume", factory_id: other, authority: auth });
	submit(other, "other-ref", "Another brief");
	const before = snapshotStateDir(f.root);
	const multiple = await pty([], [
		{ expect: "Select a factory", send: "primary\r" },
		{ expect: "Select an input", send: "indigo\r" },
	]);
	assert.equal(multiple.status, 0, multiple.output);
	assert.match(multiple.output, /other-history/);
	assert.doesNotMatch(multiple.output, /empty-factory/);
	assert.match(multiple.output, /Reference: dropped-ref/);
	const scoped = await pty(["other-history"], [{ expect: "Select an input", send: "\r" }]);
	assert.equal(scoped.status, 0, scoped.output);
	assert.match(scoped.output, /Reference: other-ref/);
	const cancelled = await pty(["primary-history"], [{ expect: "Select an input", send: "\x1b" }]);
	assert.equal(cancelled.status, 0, cancelled.output);
	assert.doesNotMatch(cancelled.output, /Reference:/);
	const empty = await pty(["empty-factory"], []);
	assert.equal(empty.status, 0, empty.output);
	assert.match(empty.output, /has no receipts/);
	const explicit = await pty(["primary-history", "2"], []);
	assert.equal(explicit.status, 0, explicit.output);
	assert.match(explicit.output, /Reference: dropped-ref/);
	assert.doesNotMatch(explicit.output, /Filter:/);
	const json = await pty(["primary-history", "--json"], []);
	assert.equal(json.status, 2, json.output);
	assert.match(json.output, /Usage: pi-factory receipt/);
	assert.doesNotMatch(json.output, /Filter:/);
	for (const args of [[], ["primary-history"]]) {
		const nonTty = runCli(["receipt", ...args], env);
		assert.equal(nonTty.status, 2, nonTty.stderr);
		assert.match(nonTty.stderr, /Usage: pi-factory receipt/);
		assert.equal(nonTty.stdout, "");
	}
	assertStateDirUnchanged(f.root, before);

	const damageQueue = (id: string) => {
		const db = new DatabaseSync(join(f.root, "factories.sqlite"));
		try { db.prepare("UPDATE factory_inputs SET record_digest = ? WHERE factory_id = ?").run("0".repeat(64), id); }
		finally { db.close(); }
	};
	damageQueue(other);
	const healthy = await pty([], [{ expect: "Select an input", send: "indigo\r" }]);
	assert.equal(healthy.status, 0, healthy.output);
	assert.match(healthy.output, /Warning: Skipping.*other-history/);
	assert.match(healthy.output, /Reference: dropped-ref/);
	const damaged = await pty(["other-history"], []);
	assert.equal(damaged.status, 1, damaged.output);
	assert.doesNotMatch(damaged.output, /Filter:|has no receipts/);
	damageQueue(factory_id);
	const unavailable = await pty([], []);
	assert.equal(unavailable.status, 1, unavailable.output);
	assert.match(unavailable.output, /Warning: Skipping.*primary-history/);
	assert.doesNotMatch(unavailable.output, /No factories have receipts/);
});

/** A list row is a state symbol, then the factory name. */
function listLine(text: string, name: string): string {
	return text.split("\n").find(line => line.slice(2).startsWith(name))!;
}

function expectedLocalTimeLabel(iso: string): string {
	const d = new Date(iso);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const now = new Date();
	const sameDay = d.getFullYear() === now.getFullYear()
		&& d.getMonth() === now.getMonth()
		&& d.getDate() === now.getDate();
	if (sameDay) return `${hh}:${mm}`;
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hh}:${mm}`;
}

test("pi-factory status shows last run outcomes, running overlap, pending restart, clearance, and none without settled in list views", { timeout: 90000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const baseDraft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Last run status test",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};

	const settleSingleRun = async (
		factoryId: string,
		authority: ReturnType<typeof createManagerAuthority>,
		reference: string,
		status: "success" | "failure" | "partial",
	) => {
		ops({ action: "submit", factory_id: factoryId, authority, reference, brief: `Brief for ${reference}` });
		const run = await ops({ action: "launch", factory_id: factoryId, authority });
		const buildEntry = run.manifest.pane_manifest[0]!;
		const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
		atomicJson(
			resultPath(run.manifest.session_dir, buildEntry.instance_id),
			completionRecord(buildConfig, { agent_name: buildEntry.persona_name, node_id: "build", status, summary: `${reference} ${status}`, detail: `${reference} ${status}` }, "not_required"),
		);
		const settled = await ops({ action: "settle_run", factory_id: factoryId, authority });
		assert.equal(settled.settled, true);
		return { run, settled };
	};

	const rewriteSettledOutcome = (attemptId: string, outcome: "skipped" | "cancelled" | "blocked") => {
		const db = new DatabaseSync(statePath);
		try {
			const row = db.prepare("SELECT * FROM factory_attempts WHERE attempt_id = ?").get(attemptId) as StoredAttempt;
			const existing = JSON.parse(row.error!.slice(row.error!.indexOf("{"))) as {
				cancellation: { intent: "none" | "requested" | "unknown" };
				resource_closure: { state: "closed" | "unknown"; recorded_closed: string[]; not_recorded_closed: string[] };
				execution_settlement: { state: "settled" | "unsettled" | "unknown"; reason: string };
				resume_risk: string[];
				attention: string[];
				settled_at: string;
				released_holds: { factory_held_at: string; checkout_held_at: string };
			};
			const newError = encodeSettlement(
				{
					cancellation: existing.cancellation,
					resource_closure: existing.resource_closure,
					execution_settlement: existing.execution_settlement,
					outcome,
					resume_risk: existing.resume_risk,
					attention: existing.attention,
				},
				existing.settled_at,
				existing.released_holds,
			);
			const updated = buildAttemptRow({
				attempt_id: row.attempt_id,
				factory_id: row.factory_id,
				input_id: row.input_id,
				bound_version: row.bound_version,
				request_id: row.request_id,
				task_id: row.task_id,
				canonical_checkout: row.canonical_checkout,
				checkout_key: row.checkout_key,
				state: row.state,
				release_authorized: row.release_authorized,
				release_authorized_at: row.release_authorized_at,
				release_token_digest: row.release_token_digest,
				release_nonce_digest: row.release_nonce_digest,
				error: newError,
				created_at: row.created_at,
				updated_at: row.updated_at,
			});
			db.prepare("UPDATE factory_attempts SET error = ?, record_digest = ? WHERE attempt_id = ?").run(updated.error, updated.record_digest, attemptId);
		} finally {
			db.close();
		}
	};

	// 1. No finished run
	const emptyFactory = ops({ action: "publish", name: "lr-none", draft: baseDraft, sessionModel });

	// 2. All 6 terminal outcomes (one factory per outcome)
	const outcomeFactories: Array<{ name: string; id: string; ref: string; outcome: string }> = [];
	for (const [name, ref, status] of [
		["lr-succeeded", "ref-ok", "success"],
		["lr-failed", "ref-bad", "failure"],
		["lr-partial", "ref-part", "partial"],
	] as const) {
		const pub = ops({ action: "publish", name, draft: baseDraft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: `sess-${name}` });
		ops({ action: "resume", factory_id: pub.factory_id, authority: auth });
		await settleSingleRun(pub.factory_id, auth, ref, status);
		revokeManagerAuthority(auth);
		outcomeFactories.push({ name, id: pub.factory_id, ref, outcome: status === "success" ? "succeeded" : status === "failure" ? "failed" : "partial" });
	}
	for (const outcome of ["skipped", "cancelled", "blocked"] as const) {
		const name = `lr-${outcome}`;
		const ref = `ref-${outcome}`;
		const pub = ops({ action: "publish", name, draft: baseDraft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: `sess-${name}` });
		ops({ action: "resume", factory_id: pub.factory_id, authority: auth });
		const { run } = await settleSingleRun(pub.factory_id, auth, ref, "failure");
		revokeManagerAuthority(auth);
		rewriteSettledOutcome(run.attempt_id, outcome);
		outcomeFactories.push({ name, id: pub.factory_id, ref, outcome });
	}

	// 3. Failed run with pending automatic restart
	const restartFactory = ops({ action: "publish", name: "lr-restart", draft: { ...baseDraft, restart: { max_restarts: 2 } }, sessionModel });
	const restartAuth = createManagerAuthority({ pi_session_id: "sess-lr-restart" });
	ops({ action: "resume", factory_id: restartFactory.factory_id, authority: restartAuth });
	const { settled: restartSettled } = await settleSingleRun(restartFactory.factory_id, restartAuth, "ref-retry-me", "failure");
	assert.ok(restartSettled.restart_pending);
	revokeManagerAuthority(restartAuth);

	// 4. Cleared run (operator clearance)
	const clearedFactory = ops({ action: "publish", name: "lr-cleared", draft: baseDraft, sessionModel });
	const clearAuth = createManagerAuthority({ pi_session_id: "sess-lr-cleared" });
	ops({ action: "resume", factory_id: clearedFactory.factory_id, authority: clearAuth });
	ops({ action: "submit", factory_id: clearedFactory.factory_id, authority: clearAuth, reference: "ref-cleared", brief: "Uncertain run" });
	const stuckRun = await ops({ action: "launch", factory_id: clearedFactory.factory_id, authority: clearAuth });
	const stuckEntry = stuckRun.manifest.pane_manifest[0]!;
	const stuckConfig = readJson<WorkerConfig>(join(stuckRun.manifest.session_dir, `${stuckEntry.instance_id}.config.json`));
	atomicJson(
		resultPath(stuckRun.manifest.session_dir, stuckEntry.instance_id),
		completionRecord(stuckConfig, { agent_name: stuckEntry.persona_name, node_id: "build", status: "failure", summary: "Boom", detail: "Boom" }, "not_required"),
	);
	const db = new DatabaseSync(statePath);
	try {
		const row = db.prepare("SELECT * FROM factory_inputs WHERE input_id = ?").get(stuckRun.input_id) as Record<string, unknown>;
		const bad = buildInputRow({ ...(row as Parameters<typeof buildInputRow>[0]), disposition: "blocked" });
		db.prepare("UPDATE factory_inputs SET disposition = ?, record_digest = ? WHERE input_id = ?").run(bad.disposition, bad.record_digest, stuckRun.input_id);
	} finally {
		db.close();
	}
	const decision: ClearanceDecision = { reason: "Verified exited", evidence: "No process alive", acknowledged_unknown_effects: true };
	const cleared = await ops({
		action: "clear_hold",
		factory_id: clearedFactory.factory_id,
		input_id: stuckRun.input_id,
		attempt_id: stuckRun.attempt_id,
		task_id: stuckRun.task_id,
		authority: clearAuth,
		confirm: async () => decision,
	});
	assert.equal(cleared.cleared, true);
	revokeManagerAuthority(clearAuth);

	// 5. Running new input after previous failed run (launched last so it can hold the shared checkout)
	const runningFactory = ops({ action: "publish", name: "lr-running", draft: baseDraft, sessionModel });
	const runAuth = createManagerAuthority({ pi_session_id: "sess-lr-running" });
	ops({ action: "resume", factory_id: runningFactory.factory_id, authority: runAuth });
	await settleSingleRun(runningFactory.factory_id, runAuth, "ref-prev-bad", "failure");
	ops({ action: "submit", factory_id: runningFactory.factory_id, authority: runAuth, reference: "ref-now", brief: "Second input" });
	const activeRun = await ops({ action: "launch", factory_id: runningFactory.factory_id, authority: runAuth });
	const activeBuild = activeRun.manifest.pane_manifest[0]!;
	const proc = directionProcess(process.pid);
	atomicJson(readyPath(activeRun.manifest.session_dir, activeBuild.instance_id), {
		version: 2 as const,
		task_id: activeRun.task_id,
		token: activeRun.manifest.token,
		instance_id: activeBuild.instance_id,
		session_id: `sess-${activeBuild.instance_id}`,
		direction_incarnation: "inc-lr-running-1",
		pid: process.pid,
		start_time: proc.start,
		recorded_at: new Date().toISOString(),
	});
	atomicJson(join(activeRun.manifest.session_dir, `${activeBuild.instance_id}.progress.json`), {
		token: activeRun.manifest.token,
		state: "working",
		attempt_id: activeBuild.attempt_id,
		updated_at: Date.now(),
		started_at: Date.now(),
	});
	revokeManagerAuthority(runAuth);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	const clearedChoice = await runCliPty(PI_FACTORY_BIN, ["receipt", "lr-cleared"], env, [
		{ expect: "Select an input", send: "cleared\r" },
	]);
	assert.equal(clearedChoice.status, 0, clearedChoice.output);
	assert.match(clearedChoice.output, /#1 \[cleared[^\]]*\]/);
	assert.match(clearedChoice.output, /Reference: ref-cleared/);
	const clearedReceipt = runCli(["receipt", "lr-cleared", "ref-cleared"], env);
	assert.equal(clearedReceipt.status, 0, clearedReceipt.stderr);
	assert.match(clearedReceipt.stdout, /^State: cleared$/m);
	assert.doesNotMatch(clearedReceipt.stdout, /clearance:|^\s+Error:/m);
	assert.equal(clearedReceipt.stdout.match(/Boom/g)?.length, 1, clearedReceipt.stdout);
	const clearedJson = runCli(["receipt", "lr-cleared", "ref-cleared", "--json"], env);
	assert.equal(clearedJson.status, 0, clearedJson.stderr);
	assert.equal(JSON.parse(clearedJson.stdout).runs[0].error, undefined);

	type LastRunJson = {
		attempt_id: string;
		run_id: string;
		input_id: string;
		reference: string;
		state: "settled" | "cleared";
		outcome: string | null;
		ended_at: string | null;
		restart_pending: boolean;
		restart_seq?: number;
		max_restarts?: number;
		remaining_restarts?: number;
	} | null;

	const listRes = runCli(["status"], env);
	assert.equal(listRes.status, 0, `stderr: ${listRes.stderr}`);
	assert.doesNotMatch(listRes.stdout, /\bsettled\b/i, `status list must not say settled:\n${listRes.stdout}`);

	const listJsonRes = runCli(["status", "--json"], env);
	assert.equal(listJsonRes.status, 0, `stderr: ${listJsonRes.stderr}`);
	const listJson = JSON.parse(listJsonRes.stdout) as { factories: Array<{ factory_id: string; name: string; last_run: LastRunJson }> };
	const rowByName = new Map(listJson.factories.map(row => [row.name, row]));

	const checkDetail = (name: string) => {
		const textRes = runCli(["status", name], env);
		assert.equal(textRes.status, 0, `status ${name} stderr: ${textRes.stderr}`);
		const jsonRes = runCli(["status", name, "--json"], env);
		assert.equal(jsonRes.status, 0, `status ${name} --json stderr: ${jsonRes.stderr}`);
		const detailJson = JSON.parse(jsonRes.stdout) as { state: string; last_run: LastRunJson };
		assert.deepEqual(detailJson.last_run, rowByName.get(name)?.last_run, `${name} list and detail last_run must match`);
		const verbose = runCli(["status", name, "--verbose"], env);
		assert.equal(verbose.status, 0, `status ${name} --verbose stderr: ${verbose.stderr}`);
		return { text: textRes.stdout, verbose: verbose.stdout, json: detailJson };
	};

	// Verify no finished run
	assert.ok(emptyFactory.factory_id);
	const noneRes = checkDetail("lr-none");
	assert.equal(noneRes.json.last_run, null);
	assert.match(noneRes.text, /^Last run: none$/m);

	// Verify all 6 terminal outcomes + queue table keeps disposition & outcome columns
	for (const { name, ref, outcome } of outcomeFactories) {
		const res = checkDetail(name);
		assert.ok(res.json.last_run);
		assert.equal(res.json.last_run.state, "settled");
		assert.equal(res.json.last_run.outcome, outcome);
		assert.equal(res.json.last_run.reference, ref);
		assert.equal(res.json.last_run.restart_pending, false);
		assert.ok(res.json.last_run.ended_at);
		const timeLabel = expectedLocalTimeLabel(res.json.last_run.ended_at);
		const lastRunLine = `Last run: ${outcome.toUpperCase()} (${ref}, ${timeLabel})`;
		assert.ok(res.text.includes(lastRunLine), `expected "${lastRunLine}" in:\n${res.text}`);
		const lines = res.text.split("\n");
		assert.ok(lines.findIndex(l => l.startsWith("Last run:")) <= 5, `Last run line should appear near the top:\n${res.text}`);
		assert.match(res.verbose, /Queue \(0 active · 0\/32 queued · 1 closed omitted; see pi-factory receipt\) — empty/);
		const row = listLine(listRes.stdout, `${name} `);
		assert.ok(row.includes(`ended (${outcome})`), `expected ended (${outcome}) in list line: ${row}`);
	}

	// Verify running input keeps previous run outcome visible
	const runningRes = checkDetail("lr-running");
	assert.equal(runningRes.json.state, "running");
	assert.equal(runningRes.json.last_run?.outcome, "failed");
	assert.equal(runningRes.json.last_run?.reference, "ref-prev-bad");
	assert.match(runningRes.text, /lr-running v1\s+RUNNING/);
	assert.ok(runningRes.text.includes(`Last run: FAILED (ref-prev-bad, ${expectedLocalTimeLabel(runningRes.json.last_run!.ended_at!)})`), runningRes.text);
	const runningListLine = listLine(listRes.stdout, "lr-running ");
	assert.match(runningListLine, /running \(\d+\/\d+\).*last failed/, runningListLine);

	// Verify pending restart
	const restartRes = checkDetail("lr-restart");
	assert.equal(restartRes.json.last_run?.outcome, "failed");
	assert.equal(restartRes.json.last_run?.restart_pending, true);
	assert.equal(restartRes.json.last_run?.restart_seq, 1);
	assert.equal(restartRes.json.last_run?.max_restarts, 2);
	assert.equal(restartRes.json.last_run?.remaining_restarts, 2);
	assert.ok(restartRes.text.includes(`Last run: FAILED (ref-retry-me, ${expectedLocalTimeLabel(restartRes.json.last_run!.ended_at!)}) — restart pending (1/2)`), restartRes.text);
	const restartListLine = listLine(listRes.stdout, "lr-restart ");
	assert.ok(restartListLine.includes("ended (failed, restart pending)"), restartListLine);

	// Verify operator clearance has no outcome
	const clearedRes = checkDetail("lr-cleared");
	assert.equal(clearedRes.json.last_run?.state, "cleared");
	assert.equal(clearedRes.json.last_run?.outcome, null);
	assert.equal(clearedRes.json.last_run?.reference, "ref-cleared");
	const clearedLine = clearedRes.text.split("\n").find(l => l.startsWith("Last run:"))!;
	assert.equal(clearedLine, `Last run: CLEARED (ref-cleared, ${expectedLocalTimeLabel(clearedRes.json.last_run!.ended_at!)})`);
	assert.doesNotMatch(clearedLine, /succeeded|failed|partial|skipped|cancelled|blocked|incomplete/i);
	const clearedListLine = listLine(listRes.stdout, "lr-cleared ");
	assert.ok(clearedListLine.includes("ended (cleared)"), clearedListLine);
	assert.doesNotMatch(clearedListLine, /succeeded|failed|partial|skipped|cancelled|blocked|incomplete|settled/i);
});

test("pi-factory status handles ended unsettled runs, run-identity matching, deleted runs, and unknown evidence", { timeout: 90000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const baseDraft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Last run review regressions",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};

	const finishBuild = (
		run: Awaited<ReturnType<typeof ops<{ action: "launch"; factory_id: string; authority: ReturnType<typeof createManagerAuthority> }>>>,
		status: "success" | "failure",
		reference: string,
		completedAt?: string,
	) => {
		const buildEntry = run.manifest.pane_manifest[0]!;
		const buildConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
		atomicJson(
			resultPath(run.manifest.session_dir, buildEntry.instance_id),
			completionRecord(
				buildConfig,
				{ agent_name: buildEntry.persona_name, node_id: "build", status, summary: `${reference} ${status}`, detail: `${reference} ${status}` },
				"not_required",
				completedAt,
			),
		);
	};

	// S3: deleted factory after a failed settled run retains its last run instead of saying none.
	const delPub = ops({ action: "publish", name: "lr-deleted", draft: baseDraft, sessionModel });
	const delAuth = createManagerAuthority({ pi_session_id: "sess-lr-deleted" });
	ops({ action: "resume", factory_id: delPub.factory_id, authority: delAuth });
	ops({ action: "submit", factory_id: delPub.factory_id, authority: delAuth, reference: "ref-del", brief: "Will fail then delete" });
	const delRun = await ops({ action: "launch", factory_id: delPub.factory_id, authority: delAuth });
	finishBuild(delRun, "failure", "ref-del");
	assert.equal((await ops({ action: "settle_run", factory_id: delPub.factory_id, authority: delAuth })).settled, true);
	await ops({ action: "delete", factory_id: delPub.factory_id, authority: delAuth, confirm: async () => true });
	revokeManagerAuthority(delAuth);

	// S1: older succeeded settled run followed by newer failed unsettled run (launched last to hold checkout).
	const unsettledPub = ops({ action: "publish", name: "lr-unsettled", draft: baseDraft, sessionModel });
	const unsettledAuth = createManagerAuthority({ pi_session_id: "sess-lr-unsettled" });
	ops({ action: "resume", factory_id: unsettledPub.factory_id, authority: unsettledAuth });
	ops({ action: "submit", factory_id: unsettledPub.factory_id, authority: unsettledAuth, reference: "ref-old", brief: "Older success" });
	const oldRun = await ops({ action: "launch", factory_id: unsettledPub.factory_id, authority: unsettledAuth });
	finishBuild(oldRun, "success", "ref-old");
	assert.equal((await ops({ action: "settle_run", factory_id: unsettledPub.factory_id, authority: unsettledAuth })).settled, true);
	ops({ action: "submit", factory_id: unsettledPub.factory_id, authority: unsettledAuth, reference: "ref-new", brief: "Newer unsettled failure" });
	const newRun = await ops({ action: "launch", factory_id: unsettledPub.factory_id, authority: unsettledAuth });
	const newCompletedAt = new Date(Date.now() - 60_000).toISOString();
	finishBuild(newRun, "failure", "ref-new", newCompletedAt);
	revokeManagerAuthority(unsettledAuth);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	// S1 checks: list, detail, and JSON all report the newer unsettled failure.
	const listRes = runCli(["status"], env);
	assert.equal(listRes.status, 0, `stderr: ${listRes.stderr}`);
	const unsettledLine = listLine(listRes.stdout, "lr-unsettled ");
	assert.ok(unsettledLine.includes("ended (failed)"), unsettledLine);

	const listJsonRes = runCli(["status", "--json"], env);
	assert.equal(listJsonRes.status, 0, `stderr: ${listJsonRes.stderr}`);
	const listJson = JSON.parse(listJsonRes.stdout) as {
		factories: Array<{
			name: string;
			run_attempt_id: string | null;
			summary: { state: string; outcome?: string; settlement?: string };
			last_run: { attempt_id: string; state: string; outcome: string | null; reference: string; ended_at: string | null } | null;
		}>;
	};
	const unsettledRow = listJson.factories.find(row => row.name === "lr-unsettled")!;
	assert.equal(unsettledRow.summary.outcome, "failed");
	assert.equal(unsettledRow.summary.settlement, "unsettled");
	assert.equal(unsettledRow.run_attempt_id, newRun.attempt_id);
	assert.equal(unsettledRow.last_run?.state, "unsettled");
	assert.equal(unsettledRow.last_run?.attempt_id, newRun.attempt_id);
	assert.equal(unsettledRow.last_run?.outcome, "failed");
	assert.equal(unsettledRow.last_run?.reference, "ref-new");
	assert.equal(unsettledRow.last_run?.ended_at, newCompletedAt);

	const detailTextRes = runCli(["status", "lr-unsettled"], env);
	assert.equal(detailTextRes.status, 0, `stderr: ${detailTextRes.stderr}`);
	assert.ok(detailTextRes.stdout.includes(`Last run: FAILED (ref-new, ${expectedLocalTimeLabel(newCompletedAt)})`), detailTextRes.stdout);
	assert.doesNotMatch(detailTextRes.stdout, /Last run: SUCCEEDED|ref-old.*Last run/);

	const detailJsonRes = runCli(["status", "lr-unsettled", "--json"], env);
	assert.equal(detailJsonRes.status, 0, `stderr: ${detailJsonRes.stderr}`);
	const detailJson = JSON.parse(detailJsonRes.stdout) as { last_run: typeof unsettledRow.last_run };
	assert.deepEqual(detailJson.last_run, unsettledRow.last_run);

	// S3 deleted factory check: retains failed settled run rather than printing none.
	const delTextRes = runCli(["status", "lr-deleted"], env);
	assert.equal(delTextRes.status, 0, `stderr: ${delTextRes.stderr}`);
	assert.doesNotMatch(delTextRes.stdout, /^Last run: none$/m);
	const delJsonRes = runCli(["status", "lr-deleted", "--json"], env);
	assert.equal(delJsonRes.status, 0, `stderr: ${delJsonRes.stderr}`);
	const delJson = JSON.parse(delJsonRes.stdout) as { last_run: { state: string; outcome: string | null; reference: string; ended_at: string | null } | null };
	assert.equal(delJson.last_run?.state, "settled");
	assert.equal(delJson.last_run?.outcome, "failed");
	assert.equal(delJson.last_run?.reference, "ref-del");
	assert.ok(delTextRes.stdout.includes(`Last run: FAILED (ref-del, ${expectedLocalTimeLabel(delJson.last_run!.ended_at!)})`), delTextRes.stdout);

	// S3 list inspection failure check: unknown, not null/none.
	const failingList = readFactoryStatusList({
		blockedPaths: [],
		op: (request: { action: string }) => {
			if (request.action === "list") {
				return [{ factory_id: "fac-boom", name: "boom", current_version: "v1", management: "managed", deleted: false }];
			}
			throw new Error("unexpected op");
		},
		inspectLive: () => {
			throw new Error("corrupt attempt store");
		},
	} as unknown as Parameters<typeof readFactoryStatusList>[0]);
	assert.deepEqual(failingList.factories[0]?.last_run, { state: "unknown", reason: "This factory's summary could not be read: corrupt attempt store" });
	assert.equal(formatLastRunLine(failingList.factories[0]!.last_run), "Last run: unknown");

	// S2 run-identity matching checks (cleared run with unsettled settlement + mismatched attempt IDs).
	const baseRow: StatusFactoryRow = {
		factory_id: "fac-id",
		name: "id-check",
		current_version: "v1",
		management: "managed",
		stopped: false,
		needs_you: false,
		uncertain: false,
		uncertainty: [],
		control_error: null,
		current_error: null,
		summary: { evidence: "available", state: "ended", outcome: "needs_attention", settlement: "unsettled", queue_depth: 0, attention_count: 1 },
		run_attempt_id: "att-1",
		last_run: {
			attempt_id: "att-1",
			run_id: "run-1",
			input_id: "in-1",
			reference: "ref-1",
			state: "cleared",
			outcome: null,
			ended_at: newCompletedAt,
			restart_pending: false,
		},
	};
	assert.equal(formatFactoryEndedWord(baseRow), "cleared");
	assert.equal(formatFactoryStateLabel(baseRow), "ended (cleared)");

	const mismatchedCleared: StatusFactoryRow = { ...baseRow, run_attempt_id: "att-2" };
	assert.equal(formatFactoryEndedWord(mismatchedCleared), "needs_attention");
	assert.equal(formatFactoryStateLabel(mismatchedCleared), "ended (needs_attention)");

	const mismatchedRestart: StatusFactoryRow = {
		...baseRow,
		summary: { evidence: "available", state: "ended", outcome: "failed", settlement: "settled", queue_depth: 0, attention_count: 0 },
		run_attempt_id: "att-2",
		last_run: { ...baseRow.last_run!, state: "settled", outcome: "failed", restart_pending: true },
	};
	assert.equal(formatFactoryStateLabel(mismatchedRestart), "ended (failed)");
});

test("pi-factory status uses cancel record requested_at for cancelled unsettled node and leaves ended_at null if any terminal node lacks a time", { timeout: 90000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Cancelled node end time regression",
		agents: [
			{ node_id: "first", persona: "builder", sub_task: "Exit then cancel" },
			{ node_id: "second", persona: "builder", sub_task: "Finished earlier" },
		],
	};
	const pub = ops({ action: "publish", name: "lr-cancel-time", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-lr-cancel-time" });
	ops({ action: "resume", factory_id: pub.factory_id, authority: auth });
	ops({ action: "submit", factory_id: pub.factory_id, authority: auth, reference: "ref-cancel", brief: "Two-node cancel" });
	const run = await ops({ action: "launch", factory_id: pub.factory_id, authority: auth });

	// Node 1 exits without a result/disposition record so it is cancelled solely by cancel record.
	const firstEntry = run.manifest.pane_manifest.find(e => e.node_id === "first")!;
	const child = spawn("sleep", ["100"]);
	const proc = directionProcess(child.pid!);
	atomicJson(readyPath(run.manifest.session_dir, firstEntry.instance_id), {
		version: 2 as const,
		task_id: run.task_id,
		token: run.manifest.token,
		instance_id: firstEntry.instance_id,
		session_id: `sess-${firstEntry.instance_id}`,
		direction_incarnation: "inc-cancel-time-1",
		pid: child.pid,
		start_time: proc.start,
		recorded_at: new Date().toISOString(),
	});
	child.kill("SIGKILL");
	await once(child, "exit");

	// Node 2 finished 3 hours earlier.
	const secondEntry = run.manifest.pane_manifest.find(e => e.node_id === "second")!;
	const secondConfig = readJson<WorkerConfig>(join(run.manifest.session_dir, `${secondEntry.instance_id}.config.json`));
	const earlierAt = new Date(Date.now() - 3 * 3600_000).toISOString();
	atomicJson(
		resultPath(run.manifest.session_dir, secondEntry.instance_id),
		completionRecord(secondConfig, { agent_name: secondEntry.persona_name, node_id: "second", status: "success", summary: "Early finish", detail: "Early finish" }, "not_required", earlierAt),
	);

	await ops({
		action: "cancel_run",
		factory_id: pub.factory_id,
		input_id: run.input_id,
		attempt_id: run.attempt_id,
		task_id: run.task_id,
		authority: auth,
		reason: "Stop run",
		confirm: async () => true,
	});
	revokeManagerAuthority(auth);

	const runCancel = readRunCancelRecordSafe(run.manifest.session_dir, run.task_id);
	assert.ok(runCancel.record?.requested_at, `expected stored run cancel record, got: ${runCancel.error ?? "none"}`);
	const expectedCancelAt = runCancel.record.requested_at;
	assert.ok(Date.parse(expectedCancelAt) > Date.parse(earlierAt));

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	const detailJsonRes = runCli(["status", "lr-cancel-time", "--json"], env);
	assert.equal(detailJsonRes.status, 0, `stderr: ${detailJsonRes.stderr}`);
	const detailJson = JSON.parse(detailJsonRes.stdout) as { last_run: { state: string; outcome: string | null; reference: string; ended_at: string | null } | null };
	assert.equal(detailJson.last_run?.state, "unsettled");
	assert.equal(detailJson.last_run?.outcome, "cancelled");
	assert.equal(detailJson.last_run?.reference, "ref-cancel");
	assert.equal(detailJson.last_run?.ended_at, expectedCancelAt);

	const detailTextRes = runCli(["status", "lr-cancel-time"], env);
	assert.equal(detailTextRes.status, 0, `stderr: ${detailTextRes.stderr}`);
	assert.ok(
		detailTextRes.stdout.includes(`Last run: CANCELLED (ref-cancel, ${expectedLocalTimeLabel(expectedCancelAt)})`),
		detailTextRes.stdout,
	);

	// If any terminal node still lacks a known time, ended_at must be null instead of borrowing another node's time.
	const syntheticInspection = {
		attempts: [{ attempt_id: "att-x", input_id: "in-x", task_id: "run-x", release_authorized: true, state: "released", updated_at: earlierAt }],
		queue: [{ input_id: "in-x", reference: "ref-x", has_pending_restart: false }],
	} as unknown as Parameters<typeof deriveLastRun>[0];
	const syntheticLive = {
		state: "ended",
		outcome: "failed",
		run: { attempt_id: "att-x" },
		graph: {
			evidence: "available",
			nodes: [
				{ id: "done", status: "succeeded", current_attempt: { completed_at: earlierAt } },
				{ id: "notime", status: "failed", current_attempt: {} },
			],
		},
	} as unknown as Parameters<typeof deriveLastRun>[1];
	const syntheticLastRun = deriveLastRun(syntheticInspection, syntheticLive, []);
	assert.ok(syntheticLastRun && syntheticLastRun.state === "unsettled");
	assert.equal(syntheticLastRun.ended_at, null);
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
	{
		const dmDb = new DatabaseSync(statePath);
		const dmRow = buildDaemonMemberRow({ factory_id: published.factory_id, added_at: new Date().toISOString() });
		dmDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(dmRow.factory_id, dmRow.added_at, dmRow.record_digest);
		dmDb.close();
	}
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
	assert.match(att1.error ?? "", /hc-restart-boom/);
	const launchReceipt = runCli(["receipt", "restart-attn-factory", "rst-ref-1", "--json"], env);
	assert.equal(launchReceipt.status, 0, launchReceipt.stderr);
	const launchError: string = JSON.parse(launchReceipt.stdout).runs[0].error;
	assert.match(launchError, /hc-restart-boom/);
	assert.equal(launchError.includes(secret), false);
	assert.equal(launchError.includes(leakedPath), false);
	assert.doesNotMatch(launchError, /\x1b/);
	assert.ok(Array.from(launchError).length <= 500);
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

	const pendingChoice = await runCliPty(PI_FACTORY_BIN, ["receipt", "restart-attn-factory"], env, [
		{ expect: "Select an input", send: "restart 1/1\r" },
	]);
	assert.equal(pendingChoice.status, 0, pendingChoice.output);
	assert.match(pendingChoice.output, /#1 \[restart 1\/1[^\]]*\]/);
	assert.match(pendingChoice.output, /Reference: rst-ref-1/);

	// Launch the pending restart (and fail before release again) -> restart limit is exhausted, retry command is now shown.
	await assert.rejects(() => ops({ action: "launch", factory_id: published.factory_id, authority: auth }), /hc-restart-boom/);
	markLatestExited();
	const settled2 = await ops({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	assert.equal(settled2.proven_not_released, true);
	const failedLaunchChoice = await runCliPty(PI_FACTORY_BIN, ["receipt", "restart-attn-factory"], env, [
		{ expect: "Select an input", send: "failed launch\r" },
	]);
	assert.equal(failedLaunchChoice.status, 0, failedLaunchChoice.output);
	assert.match(failedLaunchChoice.output, /#1 \[failed launch[^\]]*\]/);
	assert.match(failedLaunchChoice.output, /Reference: rst-ref-1/);
	const exhaustedJsonRes = runCli(["status", "restart-attn-factory", "--json"], env);
	assert.equal(exhaustedJsonRes.status, 0, exhaustedJsonRes.stderr);
	const exhaustedJson = JSON.parse(exhaustedJsonRes.stdout) as {
		attention: { items: Array<{ source: string; inputId?: string; attemptId?: string; reason?: string; retryCommand?: string }> };
		queue: { inputs: Array<{ input_id: string; attempt_state: string | null }> };
	};
	const att2 = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id && a.attempt_id !== att1.attempt_id)!;
	assert.notEqual(att2.attempt_id, att1.attempt_id);
	assert.equal(att2.state, "proven_not_released");
	assert.match(att2.error ?? "", /hc-restart-boom/);
	assert.equal(exhaustedJson.queue.inputs.find(i => i.input_id === submitted.input_id)?.attempt_state, "proven_not_released");
	assert.equal(exhaustedJson.attention.items.some(i => i.attemptId === att1.attempt_id), false, "prior attempt attention must clear when restart launches");
	const exhaustedItem = exhaustedJson.attention.items.find(i => i.source === "restart_exhausted" && i.attemptId === att2.attempt_id)!;
	assert.ok(exhaustedItem, `expected restart_exhausted item:\n${exhaustedJsonRes.stdout}`);
	// Daemon is not running in this fixture, so CLI status fails closed with no retryCommand.
	assert.equal(exhaustedItem.retryCommand, undefined, "daemon-down status must fail closed and omit retryCommand");
	assert.match(exhaustedItem.reason ?? "", /daemon is not running/i);
	assert.match(exhaustedItem.reason ?? "", /pi-factory serve/i);
	assert.match(exhaustedItem.reason ?? "", /hc-restart-boom/);
	assert.equal((exhaustedItem.reason ?? "").includes(secret), false);
	assert.equal((exhaustedItem.reason ?? "").includes(leakedPath), false);
	assert.ok(Array.from(exhaustedItem.reason ?? "").length <= 512);

	const exhaustedText = runCli(["status", "restart-attn-factory"], env).stdout;
	assert.match(exhaustedText, /Restart limit exhausted \(1\/1\)/);
	assert.match(exhaustedText, /daemon is not running/i);
	assert.match(exhaustedText, /hc-restart-boom/);
	assert.equal(exhaustedText.includes("pi-factory retry"), false, exhaustedText);

	// With a live matching daemon (daemon.pid === manager.pid), retryCommand is present.
	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });
	const expectedRetry = `pi-factory retry ${published.factory_id} ${submitted.input_id} ${att2.attempt_id}`;
	const matchingDetail = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
	});
	const matchingItem = matchingDetail.attention?.items.find(i => i.source === "restart_exhausted" && i.attemptId === att2.attempt_id)!;
	assert.equal(matchingItem.retryCommand, expectedRetry);

	// With a takeover failure recorded for the factory, retryCommand is dropped and Pi step is shown.
	const takeoverDetail = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
		takeover_failures: [{ factory_id: published.factory_id, reason: "live Pi session holds management" }],
	});
	const takeoverItem = takeoverDetail.attention?.items.find(i => i.source === "restart_exhausted" && i.attemptId === att2.attempt_id)!;
	assert.equal(takeoverItem.retryCommand, undefined);
	assert.match(takeoverItem.reason ?? "", /managed by a Pi session/i);
	assert.match(takeoverItem.reason ?? "", /daemon takeover refused/i);
	assert.match(takeoverItem.reason ?? "", /\/factory retry/);

	// With a competing live manager PID (Pi took over after daemon startup), retryCommand is dropped.
	const competingDetail = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid + 1,
	});
	const competingItem = competingDetail.attention?.items.find(i => i.source === "restart_exhausted" && i.attemptId === att2.attempt_id)!;
	assert.equal(competingItem.retryCommand, undefined);
	assert.match(competingItem.reason ?? "", /managed by a Pi session/i);
	assert.match(competingItem.reason ?? "", /\/factory retry/);

	failNextLaunch = false;
	revokeManagerAuthority(auth);
});
test("retry command is omitted with required next step when factory is stopped, unmanaged, or Pi-session-managed", { timeout: 60000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, {
		coordinationPath,
		atLaunchCommit: phase => {
			if (phase === "release_before_commit") {
				throw new Error("hc-gate-boom");
			}
		},
	});
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Retry gating by factory state",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const published = ops({ action: "publish", name: "retry-gate-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-retry-gate" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "gate-ref-1", brief: "Fail launch" });

	await assert.rejects(() => ops({ action: "launch", factory_id: published.factory_id, authority: auth }), /hc-gate-boom/);
	const failedAtt = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id)!;
	const dir = join(f.cwd, ".pi", "agent-sessions", failedAtt.task_id);
	for (const name of readdirSync(dir).filter(n => n.endsWith(".ready.json"))) {
		const p = join(dir, name);
		writeFileSync(p, JSON.stringify({ ...readJson<Record<string, unknown>>(p), pid: 999999801 }));
	}
	const settled = await ops({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	assert.equal(settled.proven_not_released, true);

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	// 1. Pi-session-managed (no factory_daemon_members row): omits retryCommand, names /factory retry and close-before-add.
	const piJson = JSON.parse(runCli(["status", "retry-gate-factory", "--json"], env).stdout) as {
		attention: { items: Array<{ source: string; reason?: string; retryCommand?: string; attemptId?: string }> };
	};
	const piItem = piJson.attention.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.ok(piItem, JSON.stringify(piJson.attention));
	assert.equal(piItem.retryCommand, undefined);
	assert.match(piItem.reason ?? "", /managed by a Pi session/i);
	assert.match(piItem.reason ?? "", /\/factory retry/);
	assert.match(piItem.reason ?? "", /close that session/i);
	assert.match(piItem.reason ?? "", /hc-gate-boom/);
	const piText = runCli(["status", "retry-gate-factory"], env).stdout;
	assert.equal(piText.includes("pi-factory retry"), false, piText);
	assert.match(piText, /managed by a Pi session/i);
	assert.match(piText, /close that session/i);

	// 2. Pi-session-managed AND stopped: names /factory resume then /factory retry in Pi, never pi-factory resume.
	ops({ action: "stop", factory_id: published.factory_id, authority: auth });
	const piStoppedJson = JSON.parse(runCli(["status", "retry-gate-factory", "--json"], env).stdout) as {
		attention: { items: Array<{ source: string; reason?: string; retryCommand?: string; attemptId?: string }> };
	};
	const piStoppedItem = piStoppedJson.attention.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.ok(piStoppedItem, JSON.stringify(piStoppedJson.attention));
	assert.equal(piStoppedItem.retryCommand, undefined);
	assert.match(piStoppedItem.reason ?? "", /managed by a Pi session and stopped/i);
	assert.ok((piStoppedItem.reason ?? "").includes(`/factory resume ${published.factory_id}`), piStoppedItem.reason);
	assert.ok((piStoppedItem.reason ?? "").includes(`/factory retry ${published.factory_id} ${submitted.input_id} ${failedAtt.attempt_id}`), piStoppedItem.reason);
	assert.equal((piStoppedItem.reason ?? "").includes("pi-factory resume"), false, piStoppedItem.reason);
	assert.match(piStoppedItem.reason ?? "", /hc-gate-boom/);
	const piStoppedText = runCli(["status", "retry-gate-factory"], env).stdout;
	assert.equal(piStoppedText.includes("pi-factory retry"), false, piStoppedText);
	assert.equal(piStoppedText.includes("pi-factory resume"), false, piStoppedText);
	assert.ok(piStoppedText.includes(`/factory resume ${published.factory_id}`), piStoppedText);

	// 3. Daemon-managed + stopped: omits retryCommand, tells operator to run pi-factory resume.
	{
		const dmDb = new DatabaseSync(statePath);
		const dmRow = buildDaemonMemberRow({ factory_id: published.factory_id, added_at: new Date().toISOString() });
		dmDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(dmRow.factory_id, dmRow.added_at, dmRow.record_digest);
		dmDb.close();
	}
	const stoppedJson = JSON.parse(runCli(["status", "retry-gate-factory", "--json"], env).stdout) as {
		attention: { items: Array<{ source: string; reason?: string; retryCommand?: string; attemptId?: string }> };
	};
	const stoppedItem = stoppedJson.attention.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.ok(stoppedItem, JSON.stringify(stoppedJson.attention));
	assert.equal(stoppedItem.retryCommand, undefined);
	assert.match(stoppedItem.reason ?? "", /factory is stopped/i);
	assert.ok((stoppedItem.reason ?? "").includes(`pi-factory resume ${published.factory_id}`), stoppedItem.reason);
	assert.match(stoppedItem.reason ?? "", /hc-gate-boom/);
	const stoppedText = runCli(["status", "retry-gate-factory"], env).stdout;
	assert.equal(stoppedText.includes("pi-factory retry"), false, stoppedText);
	assert.ok(stoppedText.includes(`pi-factory resume ${published.factory_id}`), stoppedText);

	// 3b. Stopped daemon member with live matching daemon still says pi-factory resume, no retryCommand.
	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });
	const liveStopped = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
	});
	const liveStoppedItem = liveStopped.attention?.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.equal(liveStoppedItem.retryCommand, undefined);
	assert.ok((liveStoppedItem.reason ?? "").includes(`pi-factory resume ${published.factory_id}`), liveStoppedItem.reason);

	// 3c. Stopped daemon member with Pi takeover refusal: drops pi-factory resume, names /factory resume + /factory retry in Pi.
	const stoppedPiTakeover = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
		takeover_failures: [{ factory_id: published.factory_id, reason: "managed by a live Pi session" }],
	});
	const stoppedPiTakeoverItem = stoppedPiTakeover.attention?.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.equal(stoppedPiTakeoverItem.retryCommand, undefined);
	assert.equal((stoppedPiTakeoverItem.reason ?? "").includes("pi-factory resume"), false, stoppedPiTakeoverItem.reason);
	assert.match(stoppedPiTakeoverItem.reason ?? "", /managed by a Pi session and stopped/i);
	assert.ok((stoppedPiTakeoverItem.reason ?? "").includes(`/factory resume ${published.factory_id}`), stoppedPiTakeoverItem.reason);
	assert.ok((stoppedPiTakeoverItem.reason ?? "").includes(`/factory retry ${published.factory_id} ${submitted.input_id} ${failedAtt.attempt_id}`), stoppedPiTakeoverItem.reason);

	// 3d. Stopped daemon member with non-Pi takeover refusal (e.g. untrusted project): uses refusal reason, does not claim Pi session.
	const stoppedTrustTakeover = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
		takeover_failures: [{ factory_id: published.factory_id, reason: "project checkout is not trusted" }],
	});
	const stoppedTrustItem = stoppedTrustTakeover.attention?.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.equal(stoppedTrustItem.retryCommand, undefined);
	assert.equal((stoppedTrustItem.reason ?? "").includes("pi-factory resume"), false, stoppedTrustItem.reason);
	assert.equal(/managed by a Pi session/i.test(stoppedTrustItem.reason ?? ""), false, stoppedTrustItem.reason);
	assert.equal((stoppedTrustItem.reason ?? "").includes("/factory retry"), false, stoppedTrustItem.reason);
	assert.match(stoppedTrustItem.reason ?? "", /daemon takeover refused/i);
	assert.match(stoppedTrustItem.reason ?? "", /project checkout is not trusted/i);

	// 3e. Stopped daemon member with competing manager PID mismatch: drops pi-factory resume, names /factory resume + /factory retry in Pi.
	const stoppedMismatch = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid + 1,
	});
	const stoppedMismatchItem = stoppedMismatch.attention?.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.equal(stoppedMismatchItem.retryCommand, undefined);
	assert.equal((stoppedMismatchItem.reason ?? "").includes("pi-factory resume"), false, stoppedMismatchItem.reason);
	assert.match(stoppedMismatchItem.reason ?? "", /managed by a Pi session and stopped/i);
	assert.ok((stoppedMismatchItem.reason ?? "").includes(`/factory resume ${published.factory_id}`), stoppedMismatchItem.reason);
	assert.ok((stoppedMismatchItem.reason ?? "").includes(`/factory retry ${published.factory_id} ${submitted.input_id} ${failedAtt.attempt_id}`), stoppedMismatchItem.reason);

	// 4. Released / unmanaged: omits retryCommand, tells operator to run pi-factory add.
	ops({ action: "release", factory_id: published.factory_id, authority: auth, remove_daemon_member: true });
	const unmanagedJson = JSON.parse(runCli(["status", "retry-gate-factory", "--json"], env).stdout) as {
		attention: { items: Array<{ source: string; reason?: string; retryCommand?: string; attemptId?: string }> };
	};
	const unmanagedItem = unmanagedJson.attention.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id)!;
	assert.ok(unmanagedItem, JSON.stringify(unmanagedJson.attention));
	assert.equal(unmanagedItem.retryCommand, undefined);
	assert.match(unmanagedItem.reason ?? "", /factory is unmanaged/i);
	assert.ok((unmanagedItem.reason ?? "").includes(`pi-factory add ${published.factory_id}`), unmanagedItem.reason);
	assert.match(unmanagedItem.reason ?? "", /hc-gate-boom/);
	const unmanagedText = runCli(["status", "retry-gate-factory"], env).stdout;
	assert.equal(unmanagedText.includes("pi-factory retry"), false, unmanagedText);
	assert.ok(unmanagedText.includes(`pi-factory add ${published.factory_id}`), unmanagedText);

	revokeManagerAuthority(auth);
});

test("exhausted review loop shows needs you (not uncertain), prints respond command when pending, explains where to look after answering, and preserves viewer/damage semantics", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Needs you exhaustion status test",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
			},
		],
	};
	const published = ops({ action: "publish", name: "exhaust-status-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-exhaust-status" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "exh-ref-1", brief: "Trigger exhaustion" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });

	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const revEntry = run.manifest.pane_manifest.find(e => e.node_id === "review")!;
	const buildCfg = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	const revCfg = readJson<WorkerConfig>(join(run.manifest.session_dir, `${revEntry.instance_id}.config.json`));
	const loop = reviewLoopFor(run.manifest.review_plan, revEntry.instance_id)!;
	assert.ok(loop, "expected review loop in manifest");

	const writeSuccess = (entry: typeof buildEntry, cfg: WorkerConfig, n: number, ts: string) => {
		const attId = `${entry.instance_id}.${n}`;
		claimOutcome(
			run.manifest.session_dir,
			{ run_id: run.task_id, node_id: entry.node_id, persona_name: entry.persona_name, instance_id: entry.instance_id, attempt_id: attId },
			"completed",
			ts,
			attId,
		);
		const rec = completionRecord(
			{ ...cfg, attempt_id: attId },
			{ agent_name: entry.persona_name, node_id: entry.node_id, status: "success", summary: `${entry.node_id} ${n}`, detail: `${entry.node_id} ${n}`, ...(entry.node_id === "review" ? { outputs: { verdict: "reject" } } : {}) },
			"not_required",
			ts,
		);
		const file = resultPath(run.manifest.session_dir, attId);
		atomicJson(file, rec);
		return { rec, file, attId };
	};
	const handoff = (srcCfg: WorkerConfig, srcComp: ReturnType<typeof writeSuccess>, dstCfg: WorkerConfig, dstAtt: number, ts: string) => {
		const offer = offerHandoff({ ...srcCfg, attempt_id: srcComp.attId }, srcComp.rec, srcComp.file, ts, undefined, dstCfg.instance_id, srcCfg.instance_id, dstAtt);
		const claimed = claimHandoff({ ...dstCfg, predecessor: srcCfg.instance_id, attempt_id: `${dstCfg.instance_id}.${dstAtt}` }, { outcome: "proceed", offer, input_digest: offer.input_digest, predecessor: srcComp.rec }, `sess-${srcCfg.instance_id}`, ts);
		assert.equal(claimed.outcome, "accepted", JSON.stringify(claimed));
	};
	const b1 = writeSuccess(buildEntry, buildCfg, 1, "2026-01-01T00:01:00.000Z");
	handoff(buildCfg, b1, revCfg, 1, "2026-01-01T00:01:05.000Z");
	const r1 = writeSuccess(revEntry, revCfg, 1, "2026-01-01T00:01:30.000Z");
	assert.equal(await reserveRevision(run.manifest.session_dir, run.task_id, run.manifest.review_plan!, loop, 2), undefined);
	handoff(revCfg, r1, buildCfg, 2, "2026-01-01T00:01:35.000Z");
	const b2 = writeSuccess(buildEntry, buildCfg, 2, "2026-01-01T00:02:00.000Z");
	handoff(buildCfg, b2, revCfg, 2, "2026-01-01T00:02:05.000Z");
	writeSuccess(revEntry, revCfg, 2, "2026-01-01T00:02:30.000Z");
	finalizeReview(
		run.manifest.session_dir,
		run.task_id,
		loop,
		2,
		revisionExhaustionReason(loop, "loop_limit"),
		loop.reviewer,
		{ force: true, exhaustedState: "needs_attention" },
	);

	// Web viewer wording stays unchanged: liveSnapshot still reports status_text "Uncertain".
	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });
	const live = liveSnapshot(reader.inspectLive(published.factory_id).inspection, reader.inspectLive(published.factory_id).releases, reader.blockedPaths);
	assert.equal(live.graph.evidence, "available");
	const viewerRevNode = live.graph.nodes.find(n => n.id === "review")!;
	assert.equal(viewerRevNode.status, "needs_attention");
	assert.equal(viewerRevNode.status_text, "Uncertain");

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
		PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
	});

	// 1. Pending exhaustion request: list, detail, and --json.
	const listText = runCli(["status"], env);
	assert.equal(listText.status, 0, listText.stderr);
	assert.match(listText.stdout, /exhaust-status-factory.*needs you/);
	assert.doesNotMatch(listText.stdout, /exhaust-status-factory.*uncertain/i);
	assert.doesNotMatch(listText.stdout, /DAMAGED EVIDENCE/i);

	const listJson = JSON.parse(runCli(["status", "--json"], env).stdout) as {
		factories: Array<{ name: string; needs_you: boolean; needs_you_reason?: string; uncertain: boolean; uncertainty: string[] }>;
	};
	const row = listJson.factories.find(x => x.name === "exhaust-status-factory")!;
	assert.equal(row.needs_you, true);
	assert.equal(row.uncertain, false);
	assert.deepEqual(row.uncertainty, []);
	assert.match(row.needs_you_reason ?? "", /review:.*out of revision capacity/i);

	const detailText = runCli(["status", "exhaust-status-factory"], env);
	assert.equal(detailText.status, 0, detailText.stderr);
	assert.match(detailText.stdout, /NEEDS YOU · RUNNING/);
	assert.doesNotMatch(detailText.stdout, /\buncertain\b/i);
	assert.doesNotMatch(detailText.stdout, /DAMAGED EVIDENCE/i);
	assert.match(detailText.stdout, /↳ needs you: review\b/);

	const detailJson = JSON.parse(runCli(["status", "exhaust-status-factory", "--json"], env).stdout) as {
		needs_you: boolean;
		needs_you_items: Array<{ node_id?: string; reason: string; request_id?: string; question?: string; respond_command?: string; where_to_look?: string }>;
		uncertain: boolean;
		uncertainty: string[];
		node_errors: string[];
		request_errors: string[];
		pending_requests: Array<{ request_id: string; node_id: string; question: string; choices: Array<{ choice_id: string }> }>;
		attention: { total: number; items: Array<{ source: string; requestId?: string; nodeId?: string; question?: string; respondCommand?: string; whereToLook?: string }> };
	};
	assert.equal(detailJson.needs_you, true);
	assert.equal(detailJson.uncertain, false);
	assert.deepEqual(detailJson.uncertainty, []);
	assert.deepEqual(detailJson.node_errors, []);
	assert.deepEqual(detailJson.request_errors, []);
	assert.equal(detailJson.pending_requests.length, 1);
	const req = detailJson.pending_requests[0]!;
	const expectedCmd = `pi-factory respond ${published.factory_id} ${req.request_id}`;
	const expectedPiCmd = `/factory respond ${published.factory_id} ${req.request_id}`;
	const reqAttn = detailJson.attention.items.find(i => i.source === "request" && i.requestId === req.request_id)!;
	assert.ok(reqAttn, JSON.stringify(detailJson.attention));
	assert.equal(reqAttn.nodeId, "review");
	assert.equal(reqAttn.question, req.question);
	assert.equal(reqAttn.respondCommand, undefined, "daemon-down status must omit respondCommand");
	assert.match(reqAttn.whereToLook ?? "", /pi-factory serve/);
	assert.ok((reqAttn.whereToLook ?? "").includes(`${expectedPiCmd} in Pi`), reqAttn.whereToLook);
	assert.equal(detailText.stdout.includes(expectedCmd), false, `daemon-down text must omit pi-factory respond:\n${detailText.stdout}`);
	assert.ok(detailText.stdout.includes(`! review needs you: ${req.question}`), detailText.stdout);
	assert.match(detailText.stdout, /pi-factory serve/);
	assert.ok(detailText.stdout.includes(`${expectedPiCmd} in Pi`), detailText.stdout);
	assert.equal(detailJson.needs_you_items.length, 1);
	assert.equal(detailJson.needs_you_items[0]?.node_id, "review");
	assert.equal(detailJson.needs_you_items[0]?.request_id, req.request_id);
	assert.equal(detailJson.needs_you_items[0]?.question, req.question);
	assert.equal(detailJson.needs_you_items[0]?.respond_command, undefined);
	assert.ok((detailJson.needs_you_items[0]?.where_to_look ?? "").includes(`${expectedPiCmd} in Pi`));

	// 1b. Running daemon managing the factory: respondCommand IS populated.
	const matchingDetail = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
	});
	const matchingAttn = matchingDetail.attention?.items.find(i => i.source === "request" && i.requestId === req.request_id)!;
	assert.equal(matchingAttn.respondCommand, expectedCmd);
	assert.equal(matchingDetail.needs_you_items[0]?.respond_command, expectedCmd);
	const matchingText = formatStatusDetail(matchingDetail);
	assert.ok(matchingText.includes(`! review needs you: ${req.question}`), matchingText);
	assert.ok(matchingText.includes(`Respond: ${expectedCmd} <choice>\n`), matchingText);

	// 1c. Running daemon with a Pi-managed factory (PID mismatch and takeover refusal): omits respondCommand and names /factory respond in Pi.
	for (const daemonInfo of [
		{ running: true, socket_path: join(f.root, "daemon.sock"), pid: process.pid + 1 },
		{
			running: true,
			socket_path: join(f.root, "daemon.sock"),
			pid: process.pid,
			takeover_failures: [{ factory_id: published.factory_id, reason: "managed by a live Pi session" }],
		},
	]) {
		const piManaged = readFactoryStatusDetail(reader, published.factory_id, daemonInfo);
		const piAttn = piManaged.attention?.items.find(i => i.source === "request" && i.requestId === req.request_id)!;
		assert.equal(piAttn.nodeId, "review");
		assert.equal(piAttn.question, req.question);
		assert.equal(piAttn.respondCommand, undefined);
		assert.equal(piManaged.needs_you_items[0]?.respond_command, undefined);
		assert.ok((piAttn.whereToLook ?? "").includes(`${expectedPiCmd} in Pi`), piAttn.whereToLook);
		assert.ok((piManaged.needs_you_items[0]?.where_to_look ?? "").includes(`${expectedPiCmd} in Pi`));
		const piText = formatStatusDetail(piManaged);
		assert.equal(piText.includes(expectedCmd), false, piText);
		assert.ok(piText.includes(`! review needs you: ${req.question}`), piText);
		assert.ok(piText.includes(`${expectedPiCmd} in Pi`), piText);
		assert.equal(piText.includes("pi-factory serve"), false, piText);
	}

	// 1d. Starting daemon: omits respondCommand and tells operator to wait or use /factory respond in Pi.
	const startingDetail = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		starting: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
	});
	const startingAttn = startingDetail.attention?.items.find(i => i.source === "request" && i.requestId === req.request_id)!;
	assert.equal(startingAttn.respondCommand, undefined);
	assert.equal(startingDetail.needs_you_items[0]?.respond_command, undefined);
	assert.match(startingAttn.whereToLook ?? "", /wait/i);
	assert.ok((startingAttn.whereToLook ?? "").includes(`${expectedPiCmd} in Pi`));

	// 2. Answer the exhaustion request with an offered choice; run still needs you with NO pending request.
	const target = {
		factory_id: published.factory_id,
		input_id: run.input_id,
		task_id: run.task_id,
		request_id: req.request_id,
		node_attempt_id: `${revEntry.instance_id}.2`,
		exhaustion: { blocked_by: "loop_limit", on_exhausted: "needs_attention" },
		choice: "takeover",
	};
	ops({
		action: "respond_request",
		factory_id: published.factory_id,
		request_id: req.request_id,
		authority: auth,
		response: { kind: "choice", choice_id: "takeover" },
		confirmExhaustion: observed => JSON.stringify(observed) === JSON.stringify(target),
	});
	revokeManagerAuthority(auth);

	const answeredText = runCli(["status", "exhaust-status-factory"], env);
	assert.equal(answeredText.status, 0, answeredText.stderr);
	assert.match(answeredText.stdout, /NEEDS YOU · RUNNING/);
	assert.doesNotMatch(answeredText.stdout, /\buncertain\b/i);
	assert.doesNotMatch(answeredText.stdout, /DAMAGED EVIDENCE/i);
	assert.doesNotMatch(answeredText.stdout, /\bpi-factory respond\b/i);
	assert.match(answeredText.stdout, /review needs you:.*exhausted its revision limit.*\(no pending request\)\. Look in \/factory requests/i);

	const answeredJson = JSON.parse(runCli(["status", "exhaust-status-factory", "--json"], env).stdout) as typeof detailJson;
	assert.equal(answeredJson.needs_you, true);
	assert.equal(answeredJson.uncertain, false);
	assert.deepEqual(answeredJson.uncertainty, []);
	assert.deepEqual(answeredJson.node_errors, []);
	assert.equal(answeredJson.pending_requests.length, 0);
	assert.equal(answeredJson.attention.total, 1);
	const answeredAttn = answeredJson.attention.items[0]!;
	assert.equal(answeredAttn.source, "needs_you");
	assert.equal(answeredAttn.nodeId, "review");
	assert.equal(answeredAttn.respondCommand, undefined);
	assert.match(answeredAttn.whereToLook ?? "", /\/factory requests/);
	assert.equal(answeredJson.needs_you_items[0]?.respond_command, undefined);
	assert.equal(answeredJson.needs_you_items[0]?.where_to_look, answeredAttn.whereToLook);

	const answeredListJson = JSON.parse(runCli(["status", "--json"], env).stdout) as typeof listJson;
	const answeredRow = answeredListJson.factories.find(x => x.name === "exhaust-status-factory")!;
	assert.equal(answeredRow.needs_you, true);
	assert.equal(answeredRow.uncertain, false);
	const answeredListDetailSummary = JSON.parse(runCli(["status", "exhaust-status-factory", "--json"], env).stdout) as { summary: { attention_count: number }; attention: { total: number } };
	const answeredListSummary = JSON.parse(runCli(["status", "--json"], env).stdout) as { factories: Array<{ name: string; summary: { attention_count: number } }> };
	assert.equal(answeredListSummary.factories.find(x => x.name === "exhaust-status-factory")!.summary.attention_count, answeredListDetailSummary.summary.attention_count);
	assert.equal(answeredListDetailSummary.summary.attention_count, answeredListDetailSummary.attention.total);

	// 3. Damaged evidence still reads as uncertain (even alongside or instead of exhaustion).
	writeFileSync(resultPath(run.manifest.session_dir, `${revEntry.instance_id}.2`), "{not-json", "utf8");
	const damagedJson = JSON.parse(runCli(["status", "exhaust-status-factory", "--json"], env).stdout) as typeof detailJson;
	assert.equal(damagedJson.uncertain, true);
	assert.equal(damagedJson.needs_you, false);
	assert.ok(damagedJson.node_errors.length > 0, JSON.stringify(damagedJson));
	const damagedText = runCli(["status", "exhaust-status-factory"], env);
	assert.match(damagedText.stdout, /^Evidence: (damaged\/)?uncertain$/m);
	assert.match(damagedText.stdout, /· UNCERTAIN\b/);
});

test("pi-factory status shows a valid recorded error as unconfirmed once and distinguishes truly damaged evidence", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Recorded error vs damaged evidence",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	};
	const published = ops({ action: "publish", name: "damaged-node-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-dmg-node" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "dmg-1", brief: "Break evidence" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
	revokeManagerAuthority(auth);

	const buildEntry = run.manifest.pane_manifest[0]!;
	writeFileSync(join(run.manifest.session_dir, `${buildEntry.instance_id}.error.json`), JSON.stringify({ error: "boom" }), "utf8");

	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
		PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
	});
	const json = JSON.parse(runCli(["status", "damaged-node-factory", "--json"], env).stdout) as {
		needs_you: boolean;
		uncertain: boolean;
		node_errors: string[];
		node_diagnostics?: Record<string, { recorded_error?: { message: string; source: string; verification: string }; evidence_damage?: { detail: string; scope: string } }>;
	};
	assert.equal(json.needs_you, false);
	assert.equal(json.uncertain, true);
	assert.ok(json.node_errors.some(err => err.includes("build")), JSON.stringify(json.node_errors));
	assert.equal(json.node_diagnostics?.build?.recorded_error?.message, "boom");
	assert.equal(json.node_diagnostics?.build?.recorded_error?.verification, "unconfirmed");
	assert.equal(json.node_diagnostics?.build?.evidence_damage, undefined);
	const text = runCli(["status", "damaged-node-factory"], env).stdout;
	assert.match(text, /^Evidence: (damaged\/)?uncertain$/m);
	assert.match(text, /↳ needs_attention: build — boom \(recorded error, unconfirmed\)/);
	assert.doesNotMatch(text, /Damaged evidence:/);
	assert.doesNotMatch(text, /Uncertainty: Node build:/);
	assert.doesNotMatch(text, /needs you/i);

	// Now corrupt the result file: truly damaged evidence must say so with what was wrong.
	writeFileSync(resultPath(run.manifest.session_dir, buildEntry.instance_id), "{not-json", "utf8");
	const damagedJson = JSON.parse(runCli(["status", "damaged-node-factory", "--json"], env).stdout) as typeof json;
	assert.equal(damagedJson.uncertain, true);
	assert.equal(damagedJson.needs_you, false);
	assert.match(damagedJson.node_diagnostics?.build?.evidence_damage?.detail ?? "", /malformed node result.*JSON/i);
	assert.equal(damagedJson.node_diagnostics?.build?.evidence_damage?.scope, "node");
	const damagedText = runCli(["status", "damaged-node-factory"], env).stdout;
	assert.match(damagedText, /↳ needs_attention: build — Damaged evidence: malformed node result/i);
	assert.doesNotMatch(damagedText, /Uncertainty: Node build:/);
});

test("pi-factory status handles needs_attention disposition with error file in plain and review-loop runs and deduplicates exited worker reason", { timeout: 90_000 }, async t => {
	const countOccurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

	// 1. Plain run: needs_attention disposition + distinct .error.json (runner fail-closed shape)
	{
		const f = serviceFixture(t, ["builder"]);
		const statePath = join(f.root, "factories.sqlite");
		const coordinationPath = join(f.root, "factory-coordination.sqlite");
		const ops = factoryOperations(statePath, f.service, { coordinationPath });
		const draft: GenerateRequest = {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Plain needs_attention with error file",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
		};
		const published = ops({ action: "publish", name: "plain-needs-attn", draft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: "sess-plain-na" });
		ops({ action: "resume", factory_id: published.factory_id, authority: auth });
		ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "pna-1", brief: "Fail closed" });
		const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
		revokeManagerAuthority(auth);

		const buildEntry = run.manifest.pane_manifest[0]!;
		// Real node-runner.ts shape: specific cause in disposition, short label in .error.json.
		const dispReason = "Handoff rejected from build: checksum mismatch on artifact";
		const errFilePath = join(run.manifest.session_dir, `${buildEntry.instance_id}.error.json`);
		const longTail = "!".repeat(300);
		const distinctErr = `\u001b[31mHandoff validation failed\nline2\u0007 at ${f.cwd}/secret ${longTail}`;
		atomicJson(dispositionPath(run.manifest.session_dir, buildEntry.instance_id), dispositionRecord(
			{ ...buildEntry, task_id: run.task_id },
			"needs_attention",
			dispReason,
			[{ node_id: "build", state: "needs_attention", reason: dispReason }],
			new Date().toISOString(),
		));
		atomicJson(errFilePath, { error: distinctErr });

		const env = makeEnv(f.root, {
			HOME: f.home,
			PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
			PI_FACTORY_STATE_DIR: f.root,
			PI_FACTORY_COORDINATION_DIR: f.root,
			PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
		});
		const json = JSON.parse(runCli(["status", "plain-needs-attn", "--json"], env).stdout) as {
			uncertain: boolean;
			node_errors: string[];
			uncertainty: string[];
			node_diagnostics?: Record<string, { recorded_error?: { message: string; source: string; verification: string }; disposition_reason?: string; evidence_damage?: { detail: string; scope: string } }>;
		};
		assert.equal(json.uncertain, true);
		assert.ok(json.node_errors.some(e => e.includes("Node build:")), JSON.stringify(json.node_errors));
		assert.ok(json.uncertainty.some(e => e.includes("Node build:")), JSON.stringify(json.uncertainty));
		const msg = json.node_diagnostics?.build?.recorded_error?.message ?? "";
		assert.ok(msg.includes("Handoff validation failed"), msg);
		assert.equal(msg.includes("\u001b"), false);
		assert.equal(msg.includes("\u0007"), false);
		assert.equal(msg.includes("\n"), false);
		assert.equal(msg.includes(f.cwd), false);
		assert.ok(Array.from(msg).length <= 240, `length ${Array.from(msg).length} exceeds 240`);
		assert.ok(msg.endsWith("…"), msg);
		assert.equal(json.node_diagnostics?.build?.disposition_reason, dispReason);
		assert.equal(json.node_diagnostics?.build?.recorded_error?.source, "file");
		assert.equal(json.node_diagnostics?.build?.recorded_error?.verification, "unconfirmed");
		assert.equal(json.node_diagnostics?.build?.evidence_damage, undefined);

		for (const args of [["status", "plain-needs-attn"], ["status", "plain-needs-attn", "--verbose"]]) {
			const text = runCli(args, env).stdout;
			assert.equal(countOccurrences(text, dispReason), 1, text);
			assert.equal(countOccurrences(text, "Handoff validation failed"), 1, text);
			assert.match(text, /Handoff rejected from build: checksum mismatch on artifact; .*Handoff validation failed.*\(recorded error, unconfirmed\)/);
			assert.doesNotMatch(text, /Uncertainty: Node build:/);
			assert.doesNotMatch(text, /Damaged evidence:/);
		}

		// Containment shape (node-runner.ts stalled ownership wait): fuller disposition reason shown once.
		const containedDisp = "Ownership wait failed: stalled holder build (pid 1234)";
		const containedErr = "Ownership wait failed";
		atomicJson(dispositionPath(run.manifest.session_dir, buildEntry.instance_id), dispositionRecord(
			{ ...buildEntry, task_id: run.task_id },
			"needs_attention",
			containedDisp,
			[{ node_id: "build", state: "needs_attention", reason: containedDisp }],
			new Date().toISOString(),
		));
		atomicJson(errFilePath, { error: containedErr });
		for (const args of [["status", "plain-needs-attn"], ["status", "plain-needs-attn", "--verbose"]]) {
			const text = runCli(args, env).stdout;
			assert.equal(countOccurrences(text, containedDisp), 1, text);
			assert.equal(countOccurrences(text, containedErr), 1, text);
			assert.match(text, /Ownership wait failed: stalled holder build \(pid 1234\) \(recorded error, unconfirmed\)/);
			assert.doesNotMatch(text, /Uncertainty: Node build:/);
		}

		// Identical-text shape (failClosedAttention): same message in disposition and .error.json appears once.
		const identicalMsg = `Worker exited before writing result ${"w".repeat(260)}`;
		atomicJson(dispositionPath(run.manifest.session_dir, buildEntry.instance_id), dispositionRecord(
			{ ...buildEntry, task_id: run.task_id },
			"needs_attention",
			identicalMsg,
			[{ node_id: "build", state: "needs_attention", reason: identicalMsg }],
			new Date().toISOString(),
		));
		atomicJson(errFilePath, { error: identicalMsg });
		const identicalJson = JSON.parse(runCli(["status", "plain-needs-attn", "--json"], env).stdout) as typeof json;
		assert.equal(identicalJson.node_diagnostics?.build?.disposition_reason, undefined);
		for (const args of [["status", "plain-needs-attn"], ["status", "plain-needs-attn", "--verbose"]]) {
			const text = runCli(args, env).stdout;
			assert.equal(countOccurrences(text, "Worker exited before writing result"), 1, text);
			assert.match(text, /\(recorded error, unconfirmed\)/);
			assert.doesNotMatch(text, /Uncertainty: Node build:/);
		}

		// Corrupt supplemental error file must not invalidate the verified disposition.
		writeFileSync(errFilePath, "{corrupt", "utf8");
		const fallbackReason = "Verified disposition stays authoritative";
		atomicJson(dispositionPath(run.manifest.session_dir, buildEntry.instance_id), dispositionRecord(
			{ ...buildEntry, task_id: run.task_id },
			"needs_attention",
			fallbackReason,
			[{ node_id: "build", state: "needs_attention", reason: fallbackReason }],
			new Date().toISOString(),
		));
		const fallbackJson = JSON.parse(runCli(["status", "plain-needs-attn", "--json"], env).stdout) as typeof json;
		assert.equal(fallbackJson.node_diagnostics?.build, undefined);
		assert.ok(fallbackJson.node_errors.some(e => e.includes(fallbackReason)));
		for (const args of [["status", "plain-needs-attn"], ["status", "plain-needs-attn", "--verbose"]]) {
			const text = runCli(args, env).stdout;
			assert.equal(countOccurrences(text, fallbackReason), 1, text);
			assert.doesNotMatch(text, /Uncertainty: Node build:/);
			assert.doesNotMatch(text, /Damaged evidence:/);
		}
	}

	// 2. Review-loop run: needs_attention disposition + legacy .error.json with distinct error
	{
		const f = serviceFixture(t, ["builder", "reviewer"]);
		const statePath = join(f.root, "factories.sqlite");
		const coordinationPath = join(f.root, "factory-coordination.sqlite");
		const ops = factoryOperations(statePath, f.service, { coordinationPath });
		const draft: GenerateRequest = {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Review-loop needs_attention with error file",
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{
					node_id: "review",
					persona: "reviewer",
					sub_task: "Review",
					depends_on: ["build"],
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
				},
			],
		};
		const published = ops({ action: "publish", name: "review-needs-attn", draft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: "sess-rev-na" });
		ops({ action: "resume", factory_id: published.factory_id, authority: auth });
		ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "rna-1", brief: "Fail closed in loop" });
		const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
		revokeManagerAuthority(auth);

		const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
		const attempt1Key = `${buildEntry.instance_id}.1`;
		const dispReason = "Handoff rejected from review: schema version mismatch";
		atomicJson(dispositionPath(run.manifest.session_dir, attempt1Key), dispositionRecord(
			{ ...buildEntry, attempt_id: attempt1Key, task_id: run.task_id },
			"needs_attention",
			dispReason,
			[{ node_id: "build", state: "needs_attention", reason: dispReason }],
			new Date().toISOString(),
		));
		atomicJson(join(run.manifest.session_dir, `${buildEntry.instance_id}.error.json`), {
			error: `Handoff validation failed ${"r".repeat(300)}`,
		});

		const env = makeEnv(f.root, {
			HOME: f.home,
			PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
			PI_FACTORY_STATE_DIR: f.root,
			PI_FACTORY_COORDINATION_DIR: f.root,
			PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
		});
		const json = JSON.parse(runCli(["status", "review-needs-attn", "--json"], env).stdout) as {
			node_diagnostics?: Record<string, { recorded_error?: { message: string; source: string; verification: string }; disposition_reason?: string; evidence_damage?: { detail: string; scope: string } }>;
		};
		const msg = json.node_diagnostics?.build?.recorded_error?.message ?? "";
		assert.ok(msg.includes("Handoff validation failed"), msg);
		assert.ok(Array.from(msg).length <= 240, `length ${Array.from(msg).length} exceeds 240`);
		assert.ok(msg.endsWith("…"), msg);
		assert.equal(json.node_diagnostics?.build?.disposition_reason, dispReason);
		assert.equal(json.node_diagnostics?.build?.recorded_error?.verification, "unconfirmed");
		assert.equal(json.node_diagnostics?.build?.evidence_damage, undefined);

		for (const args of [["status", "review-needs-attn"], ["status", "review-needs-attn", "--verbose"]]) {
			const text = runCli(args, env).stdout;
			assert.equal(countOccurrences(text, dispReason), 1, text);
			assert.equal(countOccurrences(text, "Handoff validation failed"), 1, text);
			assert.match(text, /Handoff rejected from review: schema version mismatch; Handoff validation failed.*\(recorded error, unconfirmed\)/);
			assert.doesNotMatch(text, /Uncertainty: Node build:/);
		}
	}

	// 3. Exited worker with NO error file and NO disposition: reason appears once in default & verbose status.
	{
		const f = serviceFixture(t, ["builder"]);
		const statePath = join(f.root, "factories.sqlite");
		const coordinationPath = join(f.root, "factory-coordination.sqlite");
		const ops = factoryOperations(statePath, f.service, { coordinationPath });
		const draft: GenerateRequest = {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Exited worker without error file",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
		};
		const published = ops({ action: "publish", name: "exited-no-err", draft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: "sess-exit-no-err" });
		ops({ action: "resume", factory_id: published.factory_id, authority: auth });
		ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "ene-1", brief: "Worker exits" });
		const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
		revokeManagerAuthority(auth);

		const buildEntry = run.manifest.pane_manifest[0]!;
		const proc = directionProcess(process.pid);
		atomicJson(readyPath(run.manifest.session_dir, buildEntry.instance_id), {
			version: 2 as const,
			task_id: run.task_id,
			token: run.manifest.token,
			instance_id: buildEntry.instance_id,
			session_id: `sess-${buildEntry.instance_id}`,
			direction_incarnation: "inc-exit-no-err-1",
			pid: 999999800,
			start_time: proc.start,
			recorded_at: new Date().toISOString(),
		});

		const env = makeEnv(f.root, {
			HOME: f.home,
			PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
			PI_FACTORY_STATE_DIR: f.root,
			PI_FACTORY_COORDINATION_DIR: f.root,
			PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
		});
		const reason = "The worker exited without a verified result.";
		const json = JSON.parse(runCli(["status", "exited-no-err", "--json"], env).stdout) as {
			uncertain: boolean;
			node_errors: string[];
			uncertainty: string[];
			node_diagnostics?: Record<string, unknown>;
		};
		assert.equal(json.uncertain, true);
		assert.ok(json.node_errors.includes(`Node build: ${reason}`), JSON.stringify(json.node_errors));
		assert.ok(json.uncertainty.includes(`Node build: ${reason}`), JSON.stringify(json.uncertainty));
		assert.equal(json.node_diagnostics, undefined);

		for (const args of [["status", "exited-no-err"], ["status", "exited-no-err", "--verbose"]]) {
			const text = runCli(args, env).stdout;
			assert.equal(countOccurrences(text, reason), 1, text);
			assert.match(text, /↳ needs_attention: build.*The worker exited without a verified result\./);
			assert.doesNotMatch(text, /Uncertainty: Node build:/);
		}
	}
});

test("review-loop cancel without attempt_id keeps recorded error, enforces strict identities, sanitizes diagnostics, deduplicates shared damage, and keeps non-node uncertainty", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Review-loop cancel diagnostics",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
			},
		],
	};
	const published = ops({ action: "publish", name: "review-cancel-diag", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-rev-cancel-diag" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "rcd-1", brief: "Check error after cancel" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });

	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
		PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
	});
	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });

	// Raw error includes ANSI escape, newline, BEL, a blocked path, and long Unicode (> 240 code points).
	const longTail = "🚀".repeat(150) + "x".repeat(150);
	const rawError = `\u001b[31mModel server down\nline2\u0007 at ${f.cwd}/secret.txt ${longTail}`;
	const legacyErrorFile = join(run.manifest.session_dir, `${buildEntry.instance_id}.error.json`);
	writeFileSync(legacyErrorFile, JSON.stringify({ error: rawError }), "utf8");

	const countOccurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

	// 1. Before cancel: error shown once beside node (default & verbose), sanitized & bounded, not in viewer live graph.
	const beforeSnap = snapshotStateDir(f.root);
	const beforeStatusRes = runCli(["status", "review-cancel-diag"], env);
	assert.equal(beforeStatusRes.status, 0, beforeStatusRes.stderr);
	const beforeVerboseRes = runCli(["status", "review-cancel-diag", "--verbose"], env);
	assert.equal(beforeVerboseRes.status, 0, beforeVerboseRes.stderr);
	const beforeJsonRes = runCli(["status", "review-cancel-diag", "--json"], env);
	assert.equal(beforeJsonRes.status, 0, beforeJsonRes.stderr);
	assertStateDirUnchanged(f.root, beforeSnap, "status calls must be read-only");

	const beforeJson = JSON.parse(beforeJsonRes.stdout) as {
		uncertain: boolean;
		node_diagnostics?: Record<string, { recorded_error?: { message: string; source: string; verification: string }; evidence_damage?: { detail: string; scope: string } }>;
		nodes: Array<{ id: string; status: string; error_message?: string }>;
	};
	assert.equal(beforeJson.uncertain, true);
	const beforeMsg = beforeJson.node_diagnostics?.build?.recorded_error?.message ?? "";
	assert.ok(beforeMsg.includes("Model server down"), beforeMsg);
	assert.equal(beforeMsg.includes("\u001b"), false);
	assert.equal(beforeMsg.includes("\u0007"), false);
	assert.equal(beforeMsg.includes("\n"), false);
	assert.equal(beforeMsg.includes(f.cwd), false);
	assert.ok(Array.from(beforeMsg).length <= 240, `length ${Array.from(beforeMsg).length} exceeds 240`);
	assert.ok(beforeMsg.endsWith("…"), beforeMsg);
	assert.equal(beforeJson.node_diagnostics?.build?.recorded_error?.source, "file");
	assert.equal(beforeJson.node_diagnostics?.build?.recorded_error?.verification, "unconfirmed");
	assert.equal(beforeJson.node_diagnostics?.build?.evidence_damage, undefined);
	assert.equal(beforeJson.nodes.find(n => n.id === "build")?.error_message, undefined, "viewer live graph must not expose raw error_message");

	const live = liveSnapshot(reader.inspectLive(published.factory_id).inspection, reader.inspectLive(published.factory_id).releases, reader.blockedPaths);
	assert.equal(live.graph.evidence, "available");
	assert.equal("error_message" in (live.graph.nodes.find(n => n.id === "build") ?? {}), false);
	assert.equal("damage_detail" in (live.graph.nodes.find(n => n.id === "build") ?? {}), false);

	for (const text of [beforeStatusRes.stdout, beforeVerboseRes.stdout]) {
		assert.equal(countOccurrences(text, "Model server down"), 1, text);
		assert.match(text, /\(recorded error, unconfirmed\)/);
		assert.doesNotMatch(text, /Damaged evidence:/);
		assert.doesNotMatch(text, /Uncertainty: Node build:/);
		assert.match(text, /^Evidence: uncertain$/m);
	}

	// 2. Real cancel writes per-node cancel record WITHOUT attempt_id.
	const cancelRes = await ops({
		action: "cancel_run",
		factory_id: published.factory_id,
		input_id: run.input_id,
		attempt_id: run.attempt_id,
		task_id: run.task_id,
		authority: auth,
		confirm: async () => true,
	});
	assert.equal(cancelRes.cancelled, true);
	const writtenCancel = readJson<{ identity: Record<string, unknown> }>(cancelPath(run.manifest.session_dir, buildEntry.instance_id));
	assert.equal("attempt_id" in writtenCancel.identity, false, JSON.stringify(writtenCancel.identity));

	// After cancel: still no false damage, error still shown once beside node.
	const afterCancelText = runCli(["status", "review-cancel-diag"], env).stdout;
	assert.equal(countOccurrences(afterCancelText, "Model server down"), 1, afterCancelText);
	assert.match(afterCancelText, /\(recorded error, unconfirmed\)/);
	assert.doesNotMatch(afterCancelText, /Damaged evidence:/);
	assert.doesNotMatch(afterCancelText, /cancel identity mismatch/i);
	const afterCancelJson = JSON.parse(runCli(["status", "review-cancel-diag", "--json"], env).stdout) as typeof beforeJson;
	assert.equal(afterCancelJson.node_diagnostics?.build?.evidence_damage, undefined);
	assert.equal(afterCancelJson.node_diagnostics?.build?.recorded_error?.verification, "unconfirmed");

	// 3. Valid cancelled disposition supersedes the error branch in status, but supplemental recorded error still appears once.
	const attempt1Key = `${buildEntry.instance_id}.1`;
	const dispFile = dispositionPath(run.manifest.session_dir, attempt1Key);
	atomicJson(dispFile, dispositionRecord({ ...buildEntry, attempt_id: attempt1Key, task_id: run.task_id }, "cancelled", "Cancelled by operator", [], new Date().toISOString()));
	const dispJson = JSON.parse(runCli(["status", "review-cancel-diag", "--json"], env).stdout) as typeof beforeJson;
	assert.equal(dispJson.nodes.find(n => n.id === "build")?.status, "cancelled");
	assert.equal(dispJson.node_diagnostics?.build?.recorded_error?.verification, "unconfirmed");
	assert.equal(dispJson.node_diagnostics?.build?.evidence_damage, undefined);
	const dispText = runCli(["status", "review-cancel-diag"], env).stdout;
	assert.match(dispText, /↳ cancelled: build · loop 1\/2 — .*Model server down.*\(recorded error, unconfirmed\)/);
	assert.equal(countOccurrences(dispText, "Model server down"), 1, dispText);
	assert.doesNotMatch(dispText, /Damaged evidence:/);

	// 4. Explicit cancel for ANOTHER review attempt (.2) is valid and ignored (no damage, does not cancel .1).
	rmSync(dispFile, { force: true });
	const originalCancel = readJson<Record<string, unknown>>(cancelPath(run.manifest.session_dir, buildEntry.instance_id));
	atomicJson(cancelPath(run.manifest.session_dir, buildEntry.instance_id), {
		...originalCancel,
		identity: { ...(originalCancel.identity as Record<string, unknown>), attempt_id: `${buildEntry.instance_id}.2` },
	});
	const otherAttemptJson = JSON.parse(runCli(["status", "review-cancel-diag", "--json"], env).stdout) as typeof beforeJson;
	assert.equal(otherAttemptJson.node_diagnostics?.build?.evidence_damage, undefined);
	assert.equal(otherAttemptJson.node_diagnostics?.build?.recorded_error?.verification, "unconfirmed");

	// 5. Strict identity checks for all 4 fields on cancel record.
	for (const [field, badValue] of [
		["run_id", "wrong-run-id"],
		["node_id", "wrong-node-id"],
		["persona_name", "wrong-persona"],
		["instance_id", "wrong-instance"],
	] as const) {
		atomicJson(cancelPath(run.manifest.session_dir, buildEntry.instance_id), {
			...originalCancel,
			identity: { ...(originalCancel.identity as Record<string, unknown>), [field]: badValue },
		});
		const badJson = JSON.parse(runCli(["status", "review-cancel-diag", "--json"], env).stdout) as typeof beforeJson;
		assert.equal(badJson.uncertain, true, field);
		assert.equal(badJson.node_diagnostics?.build?.evidence_damage?.scope, "node", field);
		assert.match(badJson.node_diagnostics?.build?.evidence_damage?.detail ?? "", new RegExp(`identity mismatch.*${field}`, "i"), field);
		const badText = runCli(["status", "review-cancel-diag"], env).stdout;
		assert.match(badText, new RegExp(`Damaged evidence:.*${field}`, "i"), badText);
	}
	// Restore original cancel record without attempt_id.
	atomicJson(cancelPath(run.manifest.session_dir, buildEntry.instance_id), originalCancel);

	// 6. Strict outcome claim attempt_id check.
	const claimFile = outcomeClaimPath(run.manifest.session_dir, attempt1Key);
	const originalClaim = readJson<Record<string, unknown>>(claimFile);
	atomicJson(claimFile, {
		...originalClaim,
		identity: { ...(originalClaim.identity as Record<string, unknown>), attempt_id: `${buildEntry.instance_id}.99` },
	});
	const badClaimJson = JSON.parse(runCli(["status", "review-cancel-diag", "--json"], env).stdout) as typeof beforeJson;
	assert.equal(badClaimJson.node_diagnostics?.build?.evidence_damage?.scope, "node");
	assert.match(badClaimJson.node_diagnostics?.build?.evidence_damage?.detail ?? "", /outcome claim identity mismatch.*attempt_id/i);
	atomicJson(claimFile, originalClaim);

	// 7. Shared run-wide damage (corrupt cancel.json) appears ONCE, not once per node.
	const sharedCancelFile = runCancelPath(run.manifest.session_dir);
	const hadSharedCancel = (() => {
		try {
			return readFileSync(sharedCancelFile, "utf8");
		} catch {
			return undefined;
		}
	})();
	writeFileSync(sharedCancelFile, "{broken-run-cancel", "utf8");
	const sharedSnap = snapshotStateDir(f.root);
	const sharedJson = JSON.parse(runCli(["status", "review-cancel-diag", "--json"], env).stdout) as typeof beforeJson;
	assert.equal(sharedJson.node_diagnostics?.build?.evidence_damage?.scope, "shared");
	assert.equal(sharedJson.node_diagnostics?.review?.evidence_damage?.scope, "shared");
	const sharedText = runCli(["status", "review-cancel-diag"], env).stdout;
	assert.equal(countOccurrences(sharedText, "Damaged evidence: unusable run cancel record (cancel.json)"), 1, sharedText);
	assert.doesNotMatch(sharedText, /Uncertainty: Node build:/);
	assert.doesNotMatch(sharedText, /Uncertainty: Node review:/);
	assertStateDirUnchanged(f.root, sharedSnap, "shared damage status must be read-only");
	if (hadSharedCancel !== undefined) writeFileSync(sharedCancelFile, hadSharedCancel, "utf8");
	else rmSync(sharedCancelFile, { force: true });

	// 8. Non-node uncertainty (damaged Direction request) still appears alongside node diagnostic.
	const reqDb = openRequestDatabase(statePath);
	try {
		inTransaction(reqDb, () => {
			reqDb.prepare(`
				INSERT INTO factory_requests (
					request_id, factory_id, input_id, attempt_id, task_id,
					node_id, node_attempt_id, question, reason, evidence,
					choices, state, created_at, record_digest
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				"req-damaged-non-node",
				published.factory_id,
				run.input_id,
				run.attempt_id,
				run.task_id,
				"build",
				attempt1Key,
				"Unreadable test request?",
				"Test",
				"[]",
				"[]",
				"pending",
				new Date().toISOString(),
				"bad-digest",
			);
		});
	} finally {
		reqDb.close();
	}
	const nonNodeText = runCli(["status", "review-cancel-diag"], env).stdout;
	assert.equal(countOccurrences(nonNodeText, "Model server down"), 1, nonNodeText);
	assert.match(nonNodeText, /Uncertainty: .*req-damaged-non-node/i, nonNodeText);
	assert.doesNotMatch(nonNodeText, /Uncertainty: Node build:/, nonNodeText);

	revokeManagerAuthority(auth);
});

test("awaiting_consumption request is not needs you and does not hide another node's needs_you guidance", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Two-node awaiting_consumption and exhaustion test",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{
				node_id: "review",
				persona: "reviewer",
				sub_task: "Review",
				depends_on: ["build"],
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build", max_revisions: 1, on_exhausted: "needs_attention" },
			},
			{
				node_id: "docs",
				persona: "builder",
				sub_task: "Docs",
				intervention: {
					choices: [{ choice_id: "ok", label: "Proceed" }],
				},
			},
		],
	};
	const published = ops({ action: "publish", name: "two-node-req", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-two-node" });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "two-ref-1", brief: "Two-node check" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });

	const buildEntry = run.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const revEntry = run.manifest.pane_manifest.find(e => e.node_id === "review")!;
	const docsEntry = run.manifest.pane_manifest.find(e => e.node_id === "docs")!;
	const docsReady = readJson<{ session_id: string; direction_incarnation?: string; pid: number }>(readyPath(run.manifest.session_dir, docsEntry.instance_id));
	const incarnation = docsReady.direction_incarnation ?? "inc-docs";
	const proc = directionProcess(process.pid);
	atomicJson(readyPath(run.manifest.session_dir, docsEntry.instance_id), {
		...docsReady,
		version: 2,
		pid: process.pid,
		start_time: proc.start,
		recorded_at: new Date().toISOString(),
		direction_incarnation: incarnation,
	});
	atomicJson(join(run.manifest.session_dir, `${docsEntry.instance_id}.progress.json`), {
		token: run.manifest.token,
		state: "working",
		attempt_id: docsEntry.attempt_id,
		updated_at: Date.now(),
		started_at: Date.now(),
		waiting_for_human_since: Date.now(),
	});

	const reqDb = openRequestDatabase(statePath);
	let docsReqId = "";
	try {
		inTransaction(reqDb, () => {
			docsReqId = createRequest(reqDb, {
				factory_id: published.factory_id,
				input_id: run.input_id,
				attempt_id: run.attempt_id,
				task_id: run.task_id,
				node_id: "docs",
				node_attempt_id: docsEntry.attempt_id,
				question: "Should docs include examples?",
				reason: "Scope clarification",
				evidence: [],
				choices: ["ok"],
			}, {
				instance_id: docsEntry.instance_id,
				run_token: run.manifest.token,
				session_id: docsReady.session_id,
				incarnation,
				pid: process.pid,
				...proc,
			}).request_id;
		});
	} finally {
		reqDb.close();
	}
	ops({
		action: "respond_request",
		factory_id: published.factory_id,
		request_id: docsReqId,
		authority: auth,
		response: { kind: "choice", choice_id: "ok" },
	});

	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });
	const daemonRunning = { running: true, socket_path: join(f.root, "daemon.sock"), pid: process.pid };

	// (a) docs alone has an answered request awaiting_consumption -> NOT needs you!
	const docsOnly = readFactoryStatusDetail(reader, published.factory_id, daemonRunning);
	assert.equal(docsOnly.needs_you, false, JSON.stringify(docsOnly.needs_you_items));
	assert.deepEqual(docsOnly.needs_you_items, []);
	const docsAttn = docsOnly.attention?.items.find(i => i.source === "request" && i.requestId === docsReqId)!;
	assert.ok(docsAttn, JSON.stringify(docsOnly.attention));
	assert.equal(docsAttn.requestState, "awaiting_consumption");
	assert.equal(docsAttn.nodeId, "docs");
	assert.match(docsAttn.reason ?? "", /answer recorded.*not yet consumed/i);
	assert.match(docsAttn.whereToLook ?? "", /\/factory requests/);
	assert.ok((docsAttn.whereToLook ?? "").includes(`/factory wake ${published.factory_id} ${docsReqId}`));
	const docsOnlyText = formatStatusDetail(docsOnly);
	assert.doesNotMatch(docsOnlyText, /\[needs you\]/i);
	assert.doesNotMatch(docsOnlyText, /docs\s+needs you/i);
	assert.match(docsOnlyText, /docs: answer recorded, not yet consumed\. Look in \/factory requests.*\/factory wake/);
	const docsOnlyList = readFactoryStatusList(reader, daemonRunning);
	assert.equal(docsOnlyList.factories.find(x => x.name === "two-node-req")?.needs_you, false);

	// (b) Now also exhaust review and answer its exhaustion request with takeover.
	const buildCfg = readJson<WorkerConfig>(join(run.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	const revCfg = readJson<WorkerConfig>(join(run.manifest.session_dir, `${revEntry.instance_id}.config.json`));
	const loop = reviewLoopFor(run.manifest.review_plan, revEntry.instance_id)!;
	const writeSuccess = (entry: typeof buildEntry, cfg: WorkerConfig, n: number, ts: string) => {
		const attId = `${entry.instance_id}.${n}`;
		claimOutcome(
			run.manifest.session_dir,
			{ run_id: run.task_id, node_id: entry.node_id, persona_name: entry.persona_name, instance_id: entry.instance_id, attempt_id: attId },
			"completed",
			ts,
			attId,
		);
		const rec = completionRecord(
			{ ...cfg, attempt_id: attId },
			{ agent_name: entry.persona_name, node_id: entry.node_id, status: "success", summary: `${entry.node_id} ${n}`, detail: `${entry.node_id} ${n}`, ...(entry.node_id === "review" ? { outputs: { verdict: "reject" } } : {}) },
			"not_required",
			ts,
		);
		const file = resultPath(run.manifest.session_dir, attId);
		atomicJson(file, rec);
		return { rec, file, attId };
	};
	const handoff = (srcCfg: WorkerConfig, srcComp: ReturnType<typeof writeSuccess>, dstCfg: WorkerConfig, dstAtt: number, ts: string) => {
		const offer = offerHandoff({ ...srcCfg, attempt_id: srcComp.attId }, srcComp.rec, srcComp.file, ts, undefined, dstCfg.instance_id, srcCfg.instance_id, dstAtt);
		const claimed = claimHandoff({ ...dstCfg, predecessor: srcCfg.instance_id, attempt_id: `${dstCfg.instance_id}.${dstAtt}` }, { outcome: "proceed", offer, input_digest: offer.input_digest, predecessor: srcComp.rec }, `sess-${srcCfg.instance_id}`, ts);
		assert.equal(claimed.outcome, "accepted", JSON.stringify(claimed));
	};
	const b1 = writeSuccess(buildEntry, buildCfg, 1, "2026-01-01T00:01:00.000Z");
	handoff(buildCfg, b1, revCfg, 1, "2026-01-01T00:01:05.000Z");
	const r1 = writeSuccess(revEntry, revCfg, 1, "2026-01-01T00:01:30.000Z");
	assert.equal(await reserveRevision(run.manifest.session_dir, run.task_id, run.manifest.review_plan!, loop, 2), undefined);
	handoff(revCfg, r1, buildCfg, 2, "2026-01-01T00:01:35.000Z");
	const b2 = writeSuccess(buildEntry, buildCfg, 2, "2026-01-01T00:02:00.000Z");
	handoff(buildCfg, b2, revCfg, 2, "2026-01-01T00:02:05.000Z");
	writeSuccess(revEntry, revCfg, 2, "2026-01-01T00:02:30.000Z");
	finalizeReview(
		run.manifest.session_dir,
		run.task_id,
		loop,
		2,
		revisionExhaustionReason(loop, "loop_limit"),
		loop.reviewer,
		{ force: true, exhaustedState: "needs_attention" },
	);
	const exhaustReq = reader.op({ action: "requests", factory_id: published.factory_id }).find(r => r.exhaustion)!;
	ops({
		action: "respond_request",
		factory_id: published.factory_id,
		request_id: exhaustReq.request_id,
		authority: auth,
		response: { kind: "choice", choice_id: "takeover" },
		confirmExhaustion: observed => observed.request_id === exhaustReq.request_id && observed.choice === "takeover",
	});
	revokeManagerAuthority(auth);

	// docs's awaiting_consumption request must NOT suppress review's needs_you guidance!
	const both = readFactoryStatusDetail(reader, published.factory_id, daemonRunning);
	assert.equal(both.needs_you, true);
	assert.equal(both.uncertain, false);
	const reviewItem = both.needs_you_items.find(i => i.node_id === "review")!;
	assert.ok(reviewItem, JSON.stringify(both.needs_you_items));
	assert.equal(reviewItem.respond_command, undefined);
	assert.match(reviewItem.where_to_look ?? "", /\/factory requests/);
	assert.equal(both.needs_you_items.some(i => i.node_id === "docs"), false, JSON.stringify(both.needs_you_items));
	const reviewAttn = both.attention?.items.find(i => i.source === "needs_you" && i.nodeId === "review")!;
	assert.ok(reviewAttn, JSON.stringify(both.attention));
	assert.equal(reviewAttn.respondCommand, undefined);
	assert.match(reviewAttn.whereToLook ?? "", /\/factory requests/);
	const bothDocsAttn = both.attention?.items.find(i => i.source === "request" && i.requestId === docsReqId)!;
	assert.ok(bothDocsAttn, JSON.stringify(both.attention));
	assert.equal(bothDocsAttn.requestState, "awaiting_consumption");
	assert.match(bothDocsAttn.reason ?? "", /answer recorded.*not yet consumed/i);
	const bothText = formatStatusDetail(both);
	assert.match(bothText, /review needs you:.*exhausted its revision limit.*\(no pending request\)\. Look in \/factory requests/i);
	assert.match(bothText, /docs: answer recorded, not yet consumed\. Look in \/factory requests.*\/factory wake/);
	assert.doesNotMatch(bothText, /\bpi-factory respond\b/i);
});

test("status shows install or enable command when daemon is down while keeping --json valid", { timeout: 30_000 }, t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Daemon down advice",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Do work" }],
	};
	const published = ops({ action: "publish", name: "advice-factory", draft, sessionModel });
	const configDir = join(f.root, "xdg-config");
	const unitDir = join(configDir, "systemd", "user");
	const unitPath = join(unitDir, "pi-factory.service");
	const env = makeEnv(f.root, {
		HOME: f.home,
		XDG_CONFIG_HOME: configDir,
		PI_FACTORY_STATE_DIR: f.root,
		PI_BOOTSTRAP_STATE_DIR: f.root,
		PI_FACTORY_COORDINATION_DIR: f.root,
	});

	// Without unit installed: status list and detail show the install command.
	const listNoUnit = runCli(["status"], env);
	assert.equal(listNoUnit.status, 0, listNoUnit.stderr);
	assert.match(listNoUnit.stdout, /^Daemon:\s*down\n.*pi-factory install/m);
	assert.doesNotMatch(listNoUnit.stdout, /systemctl --user enable --now pi-factory\.service/);

	const detailNoUnit = runCli(["status", published.factory_id], env);
	assert.equal(detailNoUnit.status, 0, detailNoUnit.stderr);
	assert.match(detailNoUnit.stdout, /^Daemon:\s*down\n.*pi-factory install/m);
	assert.doesNotMatch(detailNoUnit.stdout, /systemctl --user enable --now pi-factory\.service/);

	const jsonNoUnit = runCli(["status", "--json"], env);
	assert.equal(jsonNoUnit.status, 0, jsonNoUnit.stderr);
	const parsedNoUnit = JSON.parse(jsonNoUnit.stdout) as { daemon?: { running: boolean }; factories: unknown[] };
	assert.equal(parsedNoUnit.daemon?.running, false);
	assert.equal(parsedNoUnit.factories.length, 1);

	// With unit installed: status list and detail show the enable-and-start command.
	mkdirSync(unitDir, { recursive: true });
	writeFileSync(unitPath, "[Unit]\nDescription=Pi Factory daemon\n", "utf8");

	const listWithUnit = runCli(["status"], env);
	assert.equal(listWithUnit.status, 0, listWithUnit.stderr);
	assert.match(listWithUnit.stdout, /^Daemon:\s*down\n.*systemctl --user daemon-reload && systemctl --user enable --now pi-factory\.service/m);
	assert.doesNotMatch(listWithUnit.stdout, /pi-factory install/);

	const detailWithUnit = runCli(["status", published.factory_id], env);
	assert.equal(detailWithUnit.status, 0, detailWithUnit.stderr);
	assert.match(detailWithUnit.stdout, /^Daemon:\s*down\n.*systemctl --user daemon-reload && systemctl --user enable --now pi-factory\.service/m);
	assert.doesNotMatch(detailWithUnit.stdout, /pi-factory install/);

	const jsonWithUnit = runCli(["status", "--json"], env);
	assert.equal(jsonWithUnit.status, 0, jsonWithUnit.stderr);
	const parsedWithUnit = JSON.parse(jsonWithUnit.stdout) as { daemon?: { running: boolean }; factories: unknown[] };
	assert.equal(parsedWithUnit.daemon?.running, false);
	assert.equal(parsedWithUnit.factories.length, 1);
});

test("status matches factory manager authority against daemon.manager_pid when serve pid differs", { timeout: 60_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, {
		coordinationPath,
		atLaunchCommit: phase => {
			if (phase === "release_before_commit") {
				throw new Error("hc-mgr-pid-boom");
			}
		},
	});
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Manager PID match",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const published = ops({ action: "publish", name: "mgr-pid-factory", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-mgr-pid", pid: process.pid });
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "ref-mgr-pid", brief: "test brief" });

	await assert.rejects(() => ops({ action: "launch", factory_id: published.factory_id, authority: auth }), /hc-mgr-pid-boom/);
	const failedAtt = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id)!;
	const dir = join(f.cwd, ".pi", "agent-sessions", failedAtt.task_id);
	for (const name of readdirSync(dir).filter(n => n.endsWith(".ready.json"))) {
		const p = join(dir, name);
		writeFileSync(p, JSON.stringify({ ...readJson<Record<string, unknown>>(p), pid: 999999802 }));
	}
	const settled = await ops({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	assert.equal(settled.proven_not_released, true);

	{
		const dmDb = new DatabaseSync(statePath);
		const dmRow = buildDaemonMemberRow({ factory_id: published.factory_id, added_at: new Date().toISOString() });
		dmDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(dmRow.factory_id, dmRow.added_at, dmRow.record_digest);
		dmDb.close();
	}

	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });
	// Supervisor PID differs from manager_pid; matching manager_pid must still allow retryCommand.
	const supervisorPid = process.pid + 10_000;
	const detail = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: supervisorPid,
		manager_pid: process.pid,
	});
	const item = detail.attention?.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id);
	assert.ok(item, JSON.stringify(detail.attention));
	assert.equal(item.retryCommand, `pi-factory retry ${published.factory_id} ${submitted.input_id} ${failedAtt.attempt_id}`);

	// Mismatched manager_pid must still drop retryCommand.
	const mismatch = readFactoryStatusDetail(reader, published.factory_id, {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid,
		manager_pid: supervisorPid,
	});
	const mismatchItem = mismatch.attention?.items.find(i => i.source === "failed_run" && i.attemptId === failedAtt.attempt_id);
	assert.ok(mismatchItem, JSON.stringify(mismatch.attention));
	assert.equal(mismatchItem.retryCommand, undefined);
	revokeManagerAuthority(auth);
});

test("probeDaemon parses held_runs strictly and treats absent or malformed payloads as unavailable", async t => {
	const { createServer } = await import("node:net");
	const root = mkdtempSync(join(tmpdir(), "pi-factory-held-probe-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const socketPath = join(root, "daemon.sock");
	let payload: Record<string, unknown> = { pid: 1234, daemon: true };
	const server = createServer(sock => {
		let buf = "";
		sock.on("data", chunk => {
			buf += chunk.toString();
			const idx = buf.indexOf("\n");
			if (idx === -1) return;
			const req = JSON.parse(buf.slice(0, idx)) as { id: string };
			sock.write(`${JSON.stringify({ id: req.id, ok: true, data: payload, messages: [] })}\n`);
			sock.end();
		});
	});
	await new Promise<void>(resolveListen => server.listen(socketPath, () => resolveListen()));
	t.after(() => new Promise<void>(resolveClose => server.close(() => resolveClose())));

	// 1. Omitted held_runs (older daemon) -> undefined.
	const older = await probeDaemon(socketPath);
	assert.equal(older.running, true);
	assert.equal(older.held_runs, undefined);

	// 2. Empty array -> preserved as [] (distinguishes current daemon from older daemon).
	payload = { pid: 1234, daemon: true, held_runs: [] };
	const empty = await probeDaemon(socketPath);
	assert.deepEqual(empty.held_runs, []);

	// 3. Malformed payload (non-boolean clearance_eligible / invalid kind) -> undefined (never permission).
	payload = {
		pid: 1234,
		daemon: true,
		held_runs: [
			{
				factory_id: "fac-1",
				input_id: "in-1",
				attempt_id: "att-1",
				task_id: "task-1",
				state: "released",
				kind: "stuck",
				execution_settlement: "unknown",
				reason: "bad bool",
				cancellation: { intent: "requested" },
				clearance_eligible: "true",
			},
			{
				factory_id: "fac-2",
				input_id: "in-2",
				attempt_id: "att-2",
				task_id: "task-2",
				state: "released",
				kind: "bogus",
				execution_settlement: "unknown",
				reason: "bad kind",
				cancellation: { intent: "none" },
				clearance_eligible: true,
			},
		],
	};
	const malformed = await probeDaemon(socketPath);
	assert.equal(malformed.held_runs, undefined);

	// 4. Valid entry + one malformed entry -> only valid entry survives.
	payload = {
		pid: 1234,
		daemon: true,
		held_runs: [
			{
				factory_id: "fac-ok",
				factory_name: "ok-fac",
				input_id: "in-ok",
				attempt_id: "att-ok",
				task_id: "task-ok",
				state: "released",
				release_authorized: true,
				kind: "stuck",
				execution_settlement: "unknown",
				reason: "liveness unknown",
				cancellation: { intent: "requested", requested_at: "2027-01-01T12:00:00.000Z" },
				clearance_eligible: true,
				clearance_reason: "eligible for operator clearance",
			},
			{ factory_id: "fac-bad", clearance_eligible: true },
		],
	};
	const valid = await probeDaemon(socketPath);
	assert.equal(valid.held_runs?.length, 1);
	assert.equal(valid.held_runs![0]!.factory_id, "fac-ok");
	assert.equal(valid.held_runs![0]!.clearance_eligible, true);
	assert.equal(valid.held_runs![0]!.cancellation.requested_at, "2027-01-01T12:00:00.000Z");
});

test("next_action enforces precedence, cancel-time-first, bare clear with safety reminder, healthy silence, daemon gates, scoping, and terminal hint rewriting", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Next action test",
		agents: [{
			node_id: "build",
			persona: "builder",
			sub_task: "Build",
			intervention: {
				choices: [
					{ choice_id: "go", label: "Go" },
					{ choice_id: "stop", label: "Stop" },
				],
			},
		}],
	};
	const published = ops({ action: "publish", name: "stuck-fac", draft, sessionModel });
	const otherDraft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Other factory",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
	};
	const otherFac = ops({ action: "publish", name: "other-fac", draft: otherDraft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-next-action", pid: process.pid });
	t.after(() => revokeManagerAuthority(auth));
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "na-1", brief: "Run work" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
	const att = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id)!;
	const holdBase = {
		factory_id: published.factory_id,
		factory_name: "stuck-fac",
		input_id: submitted.input_id,
		attempt_id: att.attempt_id,
		task_id: att.task_id,
		state: "released",
		release_authorized: true,
	};
	const socketPath = join(f.root, "daemon.sock");
	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });
	const daemonBase = { running: true, socket_path: socketPath, pid: process.pid + 500, manager_pid: process.pid };
	const reminder = "Check that nothing from this run is still running before clearing.";

	// 1. Healthy running run (even with execution_settlement: "unsettled") -> no next_action, no Action needed.
	const healthyDaemon = {
		...daemonBase,
		held_runs: [{
			...holdBase,
			kind: "healthy" as const,
			execution_settlement: "unsettled" as const,
			reason: "build execution is running",
			cancellation: { intent: "none" as const },
			clearance_eligible: false,
		}],
	};
	const healthyDetail = readFactoryStatusDetail(reader, published.factory_id, healthyDaemon);
	assert.equal(healthyDetail.next_action, undefined);
	const healthyText = formatStatusDetail(healthyDetail);
	assert.doesNotMatch(healthyText, /Action needed/);
	assert.doesNotMatch(healthyText, /pi-factory cancel|pi-factory clear/);
	const healthyList = readFactoryStatusList(reader, healthyDaemon);
	assert.equal(healthyList.factories.find(r => r.factory_id === published.factory_id)?.next_action, undefined);
	assert.doesNotMatch(formatStatusList(healthyList), /Action needed/);

	// 2. Stuck released run, cancel intent "none", AND clearance eligible -> cancel wins over clear (least destructive).
	const cancelWinsDaemon = {
		...daemonBase,
		held_runs: [{
			...holdBase,
			kind: "stuck" as const,
			execution_settlement: "unknown" as const,
			reason: "build liveness cannot be determined",
			cancellation: { intent: "none" as const },
			clearance_eligible: true,
			clearance_reason: "eligible for operator clearance",
		}],
	};
	const cancelDetail = readFactoryStatusDetail(reader, published.factory_id, cancelWinsDaemon);
	assert.equal(cancelDetail.next_action?.kind, "cancel");
	assert.equal(cancelDetail.next_action?.command, `pi-factory cancel ${published.factory_id}`);
	const cancelText = formatStatusDetail(cancelDetail);
	assert.match(cancelText, /Action needed \(1\)/);
	assert.ok(cancelText.includes(`Cancel: pi-factory cancel ${published.factory_id}`), cancelText);
	assert.doesNotMatch(cancelText, /pi-factory clear/);
	// List parity.
	const cancelList = readFactoryStatusList(reader, cancelWinsDaemon);
	assert.deepEqual(cancelList.factories.find(r => r.factory_id === published.factory_id)?.next_action, cancelDetail.next_action);
	const cancelListText = formatStatusList(cancelList);
	assert.match(cancelListText, /Action needed \(1\)/);
	assert.ok(cancelListText.includes(`Cancel: pi-factory cancel ${published.factory_id}`), cancelListText);
	// Other factory does not inherit stuck-fac's hold or held_runs entry.
	const otherDetail = readFactoryStatusDetail(reader, otherFac.factory_id, cancelWinsDaemon);
	assert.equal(otherDetail.next_action, undefined);
	assert.equal(otherDetail.daemon?.held_runs, undefined);

	// 3. Cancel already requested + NOT clearance eligible -> cancel time shown first, NO second cancel, NO clear, wait reason.
	const cancelAt = "2027-01-01T12:34:56.000Z";
	const cancellingDaemon = {
		...daemonBase,
		held_runs: [{
			...holdBase,
			kind: "cancelling" as const,
			execution_settlement: "unsettled" as const,
			reason: "build is still cancelling",
			cancellation: { intent: "requested" as const, requested_at: cancelAt },
			clearance_eligible: false,
			clearance_reason: "live work has not exited",
		}],
	};
	const cancellingDetail = readFactoryStatusDetail(reader, published.factory_id, cancellingDaemon);
	assert.equal(cancellingDetail.next_action?.kind, "wait");
	assert.equal(cancellingDetail.next_action?.command, undefined);
	assert.equal(cancellingDetail.next_action?.cancel_requested?.at, cancelAt);
	const cancellingText = formatStatusDetail(cancellingDetail);
	assert.match(cancellingText, new RegExp(`Cancel requested at ${cancelAt}[\\s\\S]*Waiting:`));
	assert.doesNotMatch(cancellingText, /pi-factory cancel|pi-factory clear/);

	// 4. Cancel already requested + clearance eligible -> cancel time FIRST, NO second cancel, bare clear + safety reminder.
	const clearDaemon = {
		...daemonBase,
		held_runs: [{
			...holdBase,
			kind: "stuck" as const,
			execution_settlement: "unknown" as const,
			reason: `leaked ${f.home}/secret api_key=sk-12345678901234567890\x1b[31m`,
			cancellation: { intent: "requested" as const, requested_at: cancelAt },
			clearance_eligible: true,
			clearance_reason: "every node stopped; clearance available",
		}],
	};
	const clearDetail = readFactoryStatusDetail(reader, published.factory_id, clearDaemon);
	assert.equal(clearDetail.next_action?.kind, "clear");
	assert.equal(clearDetail.next_action?.command, `pi-factory clear ${published.factory_id}`);
	assert.equal(clearDetail.next_action?.safety_reminder, reminder);
	// Secrets, paths, and ANSI escapes are scrubbed from daemon.held_runs.
	assert.doesNotMatch(clearDetail.daemon?.held_runs?.[0]?.reason ?? "", /sk-12345678901234567890|\x1b/);
	assert.ok(!(clearDetail.daemon?.held_runs?.[0]?.reason ?? "").includes(f.home));
	const clearText = formatStatusDetail(clearDetail);
	const cancelPos = clearText.indexOf(`Cancel requested at ${cancelAt}`);
	const clearPos = clearText.indexOf(`Clear: pi-factory clear ${published.factory_id}`);
	const reminderPos = clearText.indexOf(reminder);
	assert.ok(cancelPos >= 0 && clearPos > cancelPos && reminderPos > clearPos, clearText);
	assert.doesNotMatch(clearText, /--reason|--evidence|--acknowledge-unknown-effects|pi-factory cancel/);
	const clearList = readFactoryStatusList(reader, clearDaemon);
	const clearListText = formatStatusList(clearList);
	assert.ok(clearListText.includes(`Cancel requested at ${cancelAt}`), clearListText);
	assert.ok(clearListText.includes(`Clear: pi-factory clear ${published.factory_id}`), clearListText);
	assert.ok(clearListText.includes(reminder), clearListText);

	// 5. Uncertain cancel intent ("unknown") is NEVER equated with "none" (never prints cancel).
	const unknownCancelDetail = readFactoryStatusDetail(reader, published.factory_id, {
		...daemonBase,
		held_runs: [{
			...holdBase,
			kind: "stuck",
			execution_settlement: "unknown",
			reason: "cancellation record unreadable",
			cancellation: { intent: "unknown" },
			clearance_eligible: false,
		}],
	});
	assert.equal(unknownCancelDetail.next_action?.kind, "wait");
	assert.equal(unknownCancelDetail.next_action?.command, undefined);
	assert.doesNotMatch(formatStatusDetail(unknownCancelDetail), /pi-factory cancel|pi-factory clear/);

	// 6. Stale/mismatched held_runs entry (wrong attempt_id) -> unavailable, never permission.
	const staleDetail = readFactoryStatusDetail(reader, published.factory_id, {
		...daemonBase,
		held_runs: [{
			...holdBase,
			attempt_id: "att-stale-other",
			kind: "stuck",
			execution_settlement: "unknown",
			reason: "stale",
			cancellation: { intent: "requested", requested_at: cancelAt },
			clearance_eligible: true,
		}],
	});
	assert.equal(staleDetail.next_action?.kind, "unknown");
	assert.equal(staleDetail.next_action?.daemon_state, "unavailable");
	assert.equal(staleDetail.next_action?.command, undefined);
	assert.doesNotMatch(formatStatusDetail(staleDetail), /pi-factory clear|pi-factory cancel/);

	// 7. Older daemon (running, omits held_runs) -> cannot judge, says restart daemon.
	const olderDetail = readFactoryStatusDetail(reader, published.factory_id, daemonBase);
	assert.equal(olderDetail.next_action?.kind, "unknown");
	assert.equal(olderDetail.next_action?.daemon_state, "older_daemon");
	assert.match(formatStatusDetail(olderDetail), /cannot be judged.*restart the daemon/i);
	assert.doesNotMatch(formatStatusDetail(olderDetail), /pi-factory clear|pi-factory cancel/);

	// 8. Daemon starting -> cannot judge.
	const startingDetail = readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, starting: true, held_runs: clearDaemon.held_runs });
	assert.equal(startingDetail.next_action?.kind, "unknown");
	assert.equal(startingDetail.next_action?.daemon_state, "starting");
	assert.doesNotMatch(formatStatusDetail(startingDetail), /pi-factory clear|pi-factory cancel/);

	// 9. Daemon down (CLI exit 0, state unchanged, cannot judge, startup advice, drops held_runs).
	const env = makeEnv(f.root, {
		HOME: f.home,
		PI_FACTORY_STATE_DIR: f.root,
		PI_BOOTSTRAP_STATE_DIR: join(f.home, ".pi", "agent", "bootstrap-sessions"),
		PI_FACTORY_COORDINATION_DIR: f.root,
		PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
	});
	const before = snapshotStateDir(f.root);
	const downJsonRes = runCli(["status", published.factory_id, "--json"], env);
	assert.equal(downJsonRes.status, 0, downJsonRes.stderr);
	const downJson = JSON.parse(downJsonRes.stdout) as StatusDetailResult;
	assert.equal(downJson.next_action?.kind, "unknown");
	assert.equal(downJson.next_action?.daemon_state, "down");
	assert.equal(downJson.daemon?.held_runs, undefined);
	assert.ok("last_run" in downJson && "attention" in downJson && "pending_requests" in downJson);
	const downTextRes = runCli(["status", published.factory_id], env);
	assert.equal(downTextRes.status, 0, downTextRes.stderr);
	assert.match(downTextRes.stdout, /cannot be judged while the daemon is down/i);
	assert.match(downTextRes.stdout, /pi-factory install|systemctl --user|pi-factory serve/);
	assert.doesNotMatch(downTextRes.stdout, /pi-factory clear|pi-factory cancel|\/factory clear/);
	assertStateDirUnchanged(f.root, before, "status with held run and daemon down");

	// 10. Pending runnable Direction request wins over stuck clear/cancel, and cancel time shows FIRST!
	const buildEntry = run.manifest.pane_manifest[0]!;
	const proc = directionProcess(process.pid);
	const readiness = {
		version: 2 as const,
		task_id: run.task_id,
		token: run.manifest.token,
		instance_id: buildEntry.instance_id,
		session_id: `sess-${buildEntry.instance_id}`,
		direction_incarnation: "inc-na-1",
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
	let createdReqId = "";
	try {
		inTransaction(reqDb, () => {
			const created = createRequest(reqDb, {
				factory_id: published.factory_id,
				input_id: submitted.input_id,
				attempt_id: att.attempt_id,
				task_id: run.task_id,
				node_id: buildEntry.node_id,
				node_attempt_id: buildEntry.instance_id,
				question: "Proceed with fallback?",
				reason: "Waiting for decision",
				evidence: ["fact 1"],
				choices: ["go"],
			}, {
				instance_id: buildEntry.instance_id,
				run_token: run.manifest.token,
				session_id: readiness.session_id,
				incarnation: readiness.direction_incarnation,
				pid: readiness.pid,
				...proc,
			});
			createdReqId = created.request_id;
		});
	} finally {
		reqDb.close();
	}
	const respondWinsDetail = readFactoryStatusDetail(reader, published.factory_id, clearDaemon);
	assert.equal(respondWinsDetail.next_action?.kind, "respond", JSON.stringify({
		next_action: respondWinsDetail.next_action,
		pending_requests: respondWinsDetail.pending_requests.length,
		request_errors: respondWinsDetail.request_errors,
		attention: respondWinsDetail.attention?.items,
	}, null, 2));
	assert.equal(respondWinsDetail.next_action?.command, `pi-factory respond ${published.factory_id} ${createdReqId}`);
	assert.equal(respondWinsDetail.next_action?.cancel_requested?.at, cancelAt);
	const respondText = formatStatusDetail(respondWinsDetail);
	const rCancelPos = respondText.indexOf(`Cancel requested at ${cancelAt}`);
	const rCmdPos = respondText.indexOf(`Respond: pi-factory respond ${published.factory_id} ${createdReqId}`);
	assert.ok(rCancelPos >= 0 && rCmdPos > rCancelPos, respondText);
	assert.doesNotMatch(respondText, /pi-factory clear|pi-factory cancel/);
	// Respond command appears once (not duplicated).
	assert.equal(respondText.split(`pi-factory respond ${published.factory_id} ${createdReqId}`).length - 1, 1, respondText);
	// Existing respondCommand metadata on attention item is preserved!
	const reqAttn = respondWinsDetail.attention?.items.find(i => i.requestId === createdReqId);
	assert.equal(reqAttn?.respondCommand, `pi-factory respond ${published.factory_id} ${createdReqId}`);
});

test("next_action picks eligible retry over cancel/clear and rewrites terminal hints without affecting Pi-managed factories", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, {
		coordinationPath,
		atLaunchCommit: phase => {
			if (phase === "release_before_commit") {
				throw new Error("launch-boom-na-retry");
			}
		},
	});
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "Retry precedence test",
		agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
	};
	const published = ops({ action: "publish", name: "retry-na-fac", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "sess-retry-na", pid: process.pid });
	t.after(() => revokeManagerAuthority(auth));
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "ret-1", brief: "brief" });
	await assert.rejects(() => ops({ action: "launch", factory_id: published.factory_id, authority: auth }), /launch-boom-na-retry/);
	const failedAtt = ops({ action: "inspect", factory_id: published.factory_id }).attempts.find(a => a.input_id === submitted.input_id)!;
	const dir = join(f.cwd, ".pi", "agent-sessions", failedAtt.task_id);
	for (const name of readdirSync(dir).filter(n => n.endsWith(".ready.json"))) {
		const p = join(dir, name);
		writeFileSync(p, JSON.stringify({ ...readJson<Record<string, unknown>>(p), pid: 999999803 }));
	}
	const settled = await ops({ action: "settle_run", factory_id: published.factory_id, authority: auth });
	assert.equal(settled.proven_not_released, true);
	{
		const dmDb = new DatabaseSync(statePath);
		const dmRow = buildDaemonMemberRow({ factory_id: published.factory_id, added_at: new Date().toISOString() });
		dmDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(dmRow.factory_id, dmRow.added_at, dmRow.record_digest);
		dmDb.close();
	}
	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths: [f.cwd, f.root, f.home] });
	const daemon = {
		running: true,
		socket_path: join(f.root, "daemon.sock"),
		pid: process.pid + 600,
		manager_pid: process.pid,
		held_runs: [{
			factory_id: published.factory_id,
			factory_name: "retry-na-fac",
			input_id: submitted.input_id,
			attempt_id: failedAtt.attempt_id,
			task_id: failedAtt.task_id,
			state: "proven_not_released",
			release_authorized: false,
			kind: "proven_non_release" as const,
			execution_settlement: "unknown" as const,
			reason: "attempt is durably fenced from release",
			cancellation: { intent: "none" as const },
			clearance_eligible: true,
			retry_eligible: true,
		}],
	};
	const detail = readFactoryStatusDetail(reader, published.factory_id, daemon);
	const expectedRetry = `pi-factory retry ${published.factory_id} ${submitted.input_id} ${failedAtt.attempt_id}`;
	assert.equal(detail.next_action?.kind, "retry");
	assert.equal(detail.next_action?.command, expectedRetry);
	// Existing retryCommand metadata preserved!
	const retryAttn = detail.attention?.items.find(i => i.attemptId === failedAtt.attempt_id && i.retryCommand);
	assert.equal(retryAttn?.retryCommand, expectedRetry);
	const text = formatStatusDetail(detail);
	assert.match(text, /Action needed \(1\)/);
	assert.equal(text.split(expectedRetry).length - 1, 1, `retry command must appear once:\n${text}`);
	assert.doesNotMatch(text, /pi-factory cancel|pi-factory clear|\/factory clear|\/factory settle/);
});

test("classifyDaemonHeldRun handles healthy agent/command/delegate runs, normal launch, foreign problems, real unknowns, failed_before_release hints, cancelling, and clear eligibility from real Inspection data", { timeout: 90_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	let failBeforeRelease = false;
	const ops = factoryOperations(statePath, f.service, {
		coordinationPath,
		atLaunchCommit: phase => {
			if (failBeforeRelease && phase === "release_before_commit") {
				throw new Error("launch-boom-classifier");
			}
		},
	});
	const blockedPaths = [f.cwd, f.root, f.home];
	const auth = createManagerAuthority({ pi_session_id: "sess-classify", pid: process.pid });
	t.after(() => revokeManagerAuthority(auth));
	const reader = createViewerReader({ statePath, coordinationPath, blockedPaths });
	const daemonBase = { running: true, socket_path: join(f.root, "daemon.sock"), pid: process.pid + 700, manager_pid: process.pid };

	const published = ops({
		action: "publish",
		name: "classify-fac",
		draft: {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Classifier test",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Build" }],
		},
		sessionModel,
	});
	ops({ action: "resume", factory_id: published.factory_id, authority: auth });
	const submitted = ops({ action: "submit", factory_id: published.factory_id, authority: auth, reference: "cls-1", brief: "Run work" });
	const run = await ops({ action: "launch", factory_id: published.factory_id, authority: auth });
	const buildEntry = run.manifest.pane_manifest[0]!;
	const proc = directionProcess(process.pid);
	atomicJson(readyPath(run.manifest.session_dir, buildEntry.instance_id), {
		version: 2 as const,
		task_id: run.task_id,
		token: run.manifest.token,
		instance_id: buildEntry.instance_id,
		session_id: `sess-${buildEntry.instance_id}`,
		direction_incarnation: "inc-cls-1",
		pid: process.pid,
		start_time: proc.start,
		recorded_at: new Date().toISOString(),
	});
	atomicJson(join(run.manifest.session_dir, `${buildEntry.instance_id}.progress.json`), {
		token: run.manifest.token,
		state: "working",
		attempt_id: buildEntry.attempt_id,
		updated_at: Date.now(),
		started_at: Date.now(),
	});

	// 1. Healthy running agent run (real Inspection -> classifyDaemonHeldRun).
	const agentInspection = ops({ action: "inspect", factory_id: published.factory_id });
	const agentHeld = classifyDaemonHeldRun(agentInspection, blockedPaths);
	assert.ok(agentHeld);
	assert.equal(agentHeld.kind, "healthy", JSON.stringify(agentHeld));
	assert.equal(agentHeld.execution_settlement, "unsettled");
	const agentDetail = readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [agentHeld] });
	assert.equal(agentDetail.next_action, undefined);
	assert.doesNotMatch(formatStatusDetail(agentDetail), /Action needed|pi-factory cancel|pi-factory clear/);

	// 2. Healthy running command and delegate runs (live local execution, and delegate pending_start with live runner).
	const baseSettlementInput = {
		manifestStatus: "applied",
		sessionDirRemoved: false,
		cancel: {},
		agents: [{ node_id: "build", resource: "planned", execution: "running", state: "working", ownership_status: "admitted" as const, process_state: "alive" as const }],
		outcome: { state: "incomplete" as const, terminal: false },
		pending: [],
		workerErrors: [],
		deliveryErrors: [],
	};
	const withSettlement = (settlement: ReturnType<typeof observeSettlement>, extra?: { viewUncertainty?: string[]; attemptUncertainty?: string[]; clearance?: { eligible: boolean; reason: string; evidence_problems: string[] }; runWorkerErrors?: string[] }) => {
		const hold = agentInspection.capacity.blocking_hold!;
		return {
			...agentInspection,
			uncertainty: extra?.viewUncertainty ?? agentInspection.uncertainty,
			attempts: agentInspection.attempts.map(att => att.attempt_id !== hold.attempt_id ? att : {
				...att,
				uncertainty: extra?.attemptUncertainty,
				...(extra?.runWorkerErrors && att.run ? { run: { ...att.run, worker_errors: extra.runWorkerErrors } } : {}),
				settlement: { ...settlement, capacity_release: "held" as const },
				...(extra?.clearance && att.clearance_eligibility ? {
					clearance_eligibility: {
						...att.clearance_eligibility,
						eligible: extra.clearance.eligible,
						reason: extra.clearance.reason,
						evidence_problems: extra.clearance.evidence_problems,
					},
				} : {}),
			}),
		};
	};
	for (const [label, localObs] of [
		["live command", [{ label: "cmd", state: "live" as const }]],
		["live delegate", [{ label: "del", state: "live" as const }]],
		["pending_start delegate", [{ label: "del", state: "unknown" as const, pending_start: true as const }]],
	] as const) {
		const settlement = observeSettlement({ ...baseSettlementInput, localExecution: localObs });
		assert.equal(settlement.execution_settlement.state, "unknown", label);
		assert.equal(settlement.local_execution_active_only, true, label);
		const held = classifyDaemonHeldRun(withSettlement(settlement), blockedPaths)!;
		assert.equal(held.kind, "healthy", `${label}: ${JSON.stringify(held)}`);
		const detail = readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [held] });
		assert.equal(detail.next_action, undefined, label);
		assert.doesNotMatch(formatStatusDetail(detail), /Action needed|pi-factory cancel|pi-factory clear/, label);
	}

	// 3. Real unknowns remain stuck (never masked as healthy).
	const workerErrSettlement = observeSettlement({ ...baseSettlementInput, localExecution: [{ label: "del", state: "live" }], workerErrors: ["worker exploded"] });
	assert.equal(workerErrSettlement.local_execution_active_only, undefined);
	const workerErrHeld = classifyDaemonHeldRun(withSettlement(workerErrSettlement, { runWorkerErrors: ["worker exploded"] }), blockedPaths)!;
	assert.equal(workerErrHeld.kind, "stuck");
	assert.match(workerErrHeld.reason, /worker exploded/);

	const detachedSettlement = observeSettlement({
		...baseSettlementInput,
		localExecution: [{ label: "del", state: "live" }],
		agents: [{ ...baseSettlementInput.agents[0]!, detached_without_outcome: true }],
	});
	assert.equal(detachedSettlement.local_execution_active_only, undefined);
	assert.equal(classifyDaemonHeldRun(withSettlement(detachedSettlement), blockedPaths)?.kind, "stuck");

	const corruptHandleSettlement = observeSettlement({ ...baseSettlementInput, localExecution: [{ label: "del", state: "unknown" }] });
	assert.equal(corruptHandleSettlement.local_execution_active_only, undefined);
	assert.equal(classifyDaemonHeldRun(withSettlement(corruptHandleSettlement), blockedPaths)?.kind, "stuck");

	const unreadableHeld = classifyDaemonHeldRun(withSettlement({
		evidence_unreadable: true,
		cancellation: { intent: "unknown", error: "unreadable" },
		resource_closure: { state: "unknown", recorded_closed: [], not_recorded_closed: [] },
		execution_settlement: { state: "unknown", reason: "settlement evidence is unreadable" },
		outcome: "incomplete",
		resume_risk: ["del has surviving local execution processes"],
		attention: [],
	}), blockedPaths)!;
	assert.equal(unreadableHeld.kind, "stuck");
	assert.match(unreadableHeld.reason, /unreadable/);

	// 4. Another factory's checkout problem does not mark a healthy run stuck or suggest cancel.
	const foreignProblemHeld = classifyDaemonHeldRun(withSettlement(
		observeSettlement(baseSettlementInput),
		{
			viewUncertainty: ["Orphaned coordination managed_run record(s) for checkout other-fac"],
			attemptUncertainty: [],
			clearance: { eligible: false, reason: "run is still working", evidence_problems: [] },
		},
	), blockedPaths)!;
	assert.equal(foreignProblemHeld.kind, "healthy", JSON.stringify(foreignProblemHeld));
	assert.equal(readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [foreignProblemHeld] }).next_action, undefined);

	// 5. Already-settled run blocked only by uncertainty never suggests cancel.
	const settledBlocked = observeSettlement({
		...baseSettlementInput,
		agents: [{ node_id: "build", resource: "closed", execution: "succeeded", state: "done", process_state: "exited" }],
		outcome: { state: "succeeded", terminal: true },
	});
	const settledBlockedHeld = classifyDaemonHeldRun(withSettlement(settledBlocked, {
		clearance: { eligible: false, reason: "blocked by checkout conflict", evidence_problems: ["foreign checkout conflict"] },
	}), blockedPaths)!;
	assert.equal(settledBlockedHeld.kind, "stuck");
	assert.equal(settledBlockedHeld.execution_settlement, "settled");
	const settledBlockedDetail = readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [settledBlockedHeld] });
	assert.equal(settledBlockedDetail.next_action?.kind, "wait");
	assert.doesNotMatch(formatStatusDetail(settledBlockedDetail), /pi-factory cancel|pi-factory clear/);

	// 6. Normal launch in progress (!release_authorized, state "reserved", settlement undefined) is healthy.
	const hold = agentInspection.capacity.blocking_hold!;
	const launchingInspection = {
		...agentInspection,
		capacity: {
			...agentInspection.capacity,
			blocking_hold: { ...hold, state: "reserved" as const, release_authorized: false },
		},
		attempts: agentInspection.attempts.map(att => att.attempt_id !== hold.attempt_id ? att : {
			...att,
			state: "reserved",
			release_authorized: false,
			uncertainty: undefined,
			settlement: undefined,
			clearance_eligibility: att.clearance_eligibility
				? { ...att.clearance_eligibility, eligible: false, evidence_problems: [] }
				: undefined,
		}),
	};
	const launchingHeld = classifyDaemonHeldRun(launchingInspection, blockedPaths)!;
	assert.equal(launchingHeld.kind, "healthy", JSON.stringify(launchingHeld));
	assert.equal(launchingHeld.reason, "launch is in progress");
	assert.equal(readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [launchingHeld] }).next_action, undefined);

	// 7. Cancelled but unsettled run -> kind "cancelling", cancel time before wait, no second cancel.
	const cancelAt = "2027-01-01T14:00:00.000Z";
	const cancellingSettlement = observeSettlement({
		...baseSettlementInput,
		cancel: { record: { reason: "operator cancelled", requested_at: cancelAt } },
		agents: [{ ...baseSettlementInput.agents[0]!, cancelling: true }],
	});
	const cancellingHeld = classifyDaemonHeldRun(withSettlement(cancellingSettlement, {
		clearance: { eligible: false, reason: "build is still cancelling", evidence_problems: [] },
	}), blockedPaths)!;
	assert.equal(cancellingHeld.kind, "cancelling");
	assert.equal(cancellingHeld.cancellation.intent, "requested");
	assert.equal(cancellingHeld.cancellation.requested_at, cancelAt);
	const cancellingDetail = readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [cancellingHeld] });
	assert.equal(cancellingDetail.next_action?.kind, "wait");
	assert.match(formatStatusDetail(cancellingDetail), new RegExp(`Cancel requested at ${cancelAt}[\\s\\S]*Waiting:`));
	assert.doesNotMatch(formatStatusDetail(cancellingDetail), /pi-factory cancel|pi-factory clear/);

	// 8. Eligible vs ineligible released holds with unknown liveness.
	const unknownLive = observeSettlement({
		...baseSettlementInput,
		cancel: { record: { reason: "stop", requested_at: cancelAt } },
		agents: [{ node_id: "build", resource: "planned", execution: "needs_attention", state: "error", process_state: "unknown" }],
		outcome: { state: "needs_attention", terminal: false },
	});
	const eligibleHeld = classifyDaemonHeldRun(withSettlement(unknownLive, {
		clearance: { eligible: true, reason: "operator clearance is available", evidence_problems: [] },
	}), blockedPaths)!;
	assert.equal(eligibleHeld.kind, "stuck");
	assert.equal(eligibleHeld.clearance_eligible, true);
	const eligibleDetail = readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [eligibleHeld] });
	assert.equal(eligibleDetail.next_action?.kind, "clear");
	assert.equal(eligibleDetail.next_action?.command, `pi-factory clear ${published.factory_id}`);

	const ineligibleHeld = classifyDaemonHeldRun(withSettlement(unknownLive, {
		clearance: { eligible: false, reason: "waiting for evidence", evidence_problems: [] },
	}), blockedPaths)!;
	const ineligibleDetail = readFactoryStatusDetail(reader, published.factory_id, { ...daemonBase, held_runs: [ineligibleHeld] });
	assert.equal(ineligibleDetail.next_action?.kind, "wait");
	assert.doesNotMatch(formatStatusDetail(ineligibleDetail), /pi-factory clear|pi-factory cancel/);

	// 9. Unreported reserved hold does not advise restarting the daemon.
	const f2 = serviceFixture(t, ["builder"]);
	const state2 = join(f2.root, "factories.sqlite");
	const coord2 = join(f2.root, "factory-coordination.sqlite");
	const ops2 = factoryOperations(state2, f2.service, {
		coordinationPath: coord2,
		atLaunchCommit: phase => {
			if (failBeforeRelease && phase === "release_before_commit") {
				throw new Error("launch-boom-unproven");
			}
		},
	});
	const pub2 = ops2({
		action: "publish",
		name: "unproven-fac",
		draft: {
			project_cwd: f2.cwd,
			topology: "graph",
			task: "Unproven test",
			agents: [{ node_id: "build", persona: "builder", sub_task: "Work" }],
		},
		sessionModel,
	});
	const auth2 = createManagerAuthority({ pi_session_id: "sess-unproven", pid: process.pid });
	t.after(() => revokeManagerAuthority(auth2));
	ops2({ action: "resume", factory_id: pub2.factory_id, authority: auth2 });
	ops2({ action: "submit", factory_id: pub2.factory_id, authority: auth2, reference: "up-1", brief: "brief" });
	failBeforeRelease = true;
	await assert.rejects(() => ops2({ action: "launch", factory_id: pub2.factory_id, authority: auth2 }), /launch-boom-unproven/);
	{
		const dmDb = new DatabaseSync(state2);
		const dmRow = buildDaemonMemberRow({ factory_id: pub2.factory_id, added_at: new Date().toISOString() });
		dmDb.prepare("INSERT INTO factory_daemon_members (factory_id, added_at, record_digest) VALUES (?, ?, ?)").run(dmRow.factory_id, dmRow.added_at, dmRow.record_digest);
		dmDb.close();
	}
	const fbrInspection = ops2({ action: "inspect", factory_id: pub2.factory_id });
	const fbrHeld = classifyDaemonHeldRun(fbrInspection, [f2.cwd, f2.root, f2.home])!;
	assert.equal(fbrHeld.kind, "unproven_non_release", JSON.stringify(fbrHeld));
	const reader2 = createViewerReader({ statePath: state2, coordinationPath: coord2, blockedPaths: [f2.cwd, f2.root, f2.home] });
	const fbrDaemon = { running: true, socket_path: join(f2.root, "daemon.sock"), pid: process.pid + 800, manager_pid: process.pid, held_runs: [fbrHeld] };
	const fbrDetail = readFactoryStatusDetail(reader2, pub2.factory_id, fbrDaemon);
	assert.equal(fbrDetail.next_action?.kind, "wait");
	const fbrText = formatStatusDetail(fbrDetail);
	assert.doesNotMatch(fbrDetail.next_action?.reason ?? "", /\/factory\s+(settle|retry|takeover|discard|resume|clear)\b/i);
	assert.doesNotMatch(fbrDetail.daemon?.held_runs?.[0]?.reason ?? "", /\/factory\s+(settle|retry|takeover|discard|resume|clear)\b/i);
	assert.doesNotMatch(fbrDetail.daemon?.held_runs?.[0]?.retry_reason ?? "", /\/factory\s+(settle|retry|takeover|discard|resume|clear)\b/i);
	assert.doesNotMatch(fbrText, /\/factory\s+(settle|retry|takeover|discard|resume|clear)\b/i);

	// 10. Stopped pending-restart hint rewrites /factory resume and /factory discard for daemon-managed factories.
	const resumeRewriteHeld = {
		...fbrHeld,
		kind: "proven_non_release" as const,
		reason: `Restart 1/2 pending; factory is stopped and will launch after /factory resume ${pub2.factory_id}; call off with /factory discard ${pub2.factory_id} ${submitted.input_id}`,
		retry_reason: undefined,
	};
	const resumeRewriteDetail = readFactoryStatusDetail(reader2, pub2.factory_id, { ...fbrDaemon, held_runs: [resumeRewriteHeld] });
	assert.doesNotMatch(resumeRewriteDetail.next_action?.reason ?? "", /\/factory\s+(resume|discard)\b/i);
	assert.match(resumeRewriteDetail.next_action?.reason ?? "", new RegExp(`pi-factory resume ${pub2.factory_id}`));
	assert.match(resumeRewriteDetail.next_action?.reason ?? "", new RegExp(`pi-factory discard ${pub2.factory_id}`));
	assert.doesNotMatch(resumeRewriteDetail.daemon?.held_runs?.[0]?.reason ?? "", /\/factory\s+(resume|discard)\b/i);
	assert.match(resumeRewriteDetail.daemon?.held_runs?.[0]?.reason ?? "", new RegExp(`pi-factory resume ${pub2.factory_id}`));
	assert.match(resumeRewriteDetail.daemon?.held_runs?.[0]?.reason ?? "", new RegExp(`pi-factory discard ${pub2.factory_id}`));

	// 11. Unreported reserved launch avoids advising a daemon restart.
	{
		const resDb = new DatabaseSync(state2);
		const row = resDb.prepare("SELECT * FROM factory_attempts WHERE factory_id = ? LIMIT 1").get(pub2.factory_id) as unknown as StoredAttempt;
		const holdRow = resDb.prepare("SELECT * FROM factory_holds WHERE factory_id = ?").get(pub2.factory_id) as unknown as StoredFactoryHold;
		const updatedAtt = buildAttemptRow({
			attempt_id: row.attempt_id,
			factory_id: row.factory_id,
			input_id: row.input_id,
			bound_version: row.bound_version,
			request_id: row.request_id,
			task_id: row.task_id,
			canonical_checkout: row.canonical_checkout,
			checkout_key: row.checkout_key,
			state: "reserved",
			release_authorized: 0,
			release_authorized_at: null,
			release_token_digest: row.release_token_digest,
			release_nonce_digest: row.release_nonce_digest,
			error: null,
			created_at: row.created_at,
			updated_at: row.updated_at,
		});
		const updatedHold = buildFactoryHoldRow({
			factory_id: holdRow.factory_id,
			attempt_id: holdRow.attempt_id,
			input_id: holdRow.input_id,
			request_id: holdRow.request_id,
			task_id: holdRow.task_id,
			state: "reserved",
			held_at: holdRow.held_at,
			updated_at: holdRow.updated_at,
		});
		resDb.prepare("UPDATE factory_attempts SET state = ?, error = ?, record_digest = ? WHERE attempt_id = ?").run(updatedAtt.state, updatedAtt.error, updatedAtt.record_digest, row.attempt_id);
		resDb.prepare("UPDATE factory_holds SET state = ?, record_digest = ? WHERE factory_id = ?").run(updatedHold.state, updatedHold.record_digest, pub2.factory_id);
		resDb.close();
		const coordDb = new DatabaseSync(coord2);
		const chRow = coordDb.prepare("SELECT * FROM checkout_holds WHERE factory_id = ?").get(pub2.factory_id) as unknown as StoredCheckoutHold;
		const updatedCh = buildCheckoutHoldRow({
			checkout_key: chRow.checkout_key,
			canonical_checkout: chRow.canonical_checkout,
			factory_id: chRow.factory_id,
			factory_name: chRow.factory_name,
			factory_db_path: chRow.factory_db_path,
			attempt_id: chRow.attempt_id,
			input_id: chRow.input_id,
			request_id: chRow.request_id,
			task_id: chRow.task_id,
			state: "reserved",
			held_at: chRow.held_at,
			updated_at: chRow.updated_at,
		});
		coordDb.prepare("UPDATE checkout_holds SET state = ?, record_digest = ? WHERE factory_id = ?").run(updatedCh.state, updatedCh.record_digest, pub2.factory_id);
		coordDb.close();
	}
	const resDetail = readFactoryStatusDetail(reader2, pub2.factory_id, { ...fbrDaemon, held_runs: [] });
	assert.equal(resDetail.next_action?.kind, "unknown");
	assert.match(resDetail.next_action?.reason ?? "", /launch is in progress.*wait for the next pass/i);
	assert.doesNotMatch(resDetail.next_action?.reason ?? "", /restart the daemon/i);
});
