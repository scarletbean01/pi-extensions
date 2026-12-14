import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { probeDelegatePreflight } from "./delegate-adapters.ts";
import { codexDelegateAdapter } from "./delegate-codex.ts";
import type { Host } from "./host.ts";
import { executePreparedLaunch } from "./launch.ts";
import { prepareDirectLaunch } from "./planning.ts";
import { attemptKey } from "./review-plan.ts";
import { parseCompletion, parseWorkerReady, readyPath, resultPath, SessionStore } from "./session-store.ts";

const LIVE_FLAG = "PI_BOOTSTRAP_LIVE_CODEX_TEST";
const TEST_TASK_ID = "codex-resume-smoke";

function detectLiveCodex(): { ok: true } | { ok: false; reason: string } {
	if (process.env[LIVE_FLAG] !== "1") {
		return { ok: false, reason: `Opt-in live smoke test skipped; set ${LIVE_FLAG}=1 to run` };
	}
	const preflight = probeDelegatePreflight("codex", process.env);
	if (!preflight.ok) return { ok: false, reason: preflight.reason };
	return { ok: true };
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

interface SmokeFlowResult {
	sessionDir: string;
	delegateInstanceId: string;
	firstAttemptKey: string;
	secondAttemptKey: string;
	firstSessionId: string;
	firstUsage: NonNullable<ReturnType<typeof parseCompletion>["delegate_evidence"]>["usage"];
	secondUsage: NonNullable<ReturnType<typeof parseCompletion>["delegate_evidence"]>["usage"];
	firstSystemPrompt: string;
	secondSystemPrompt: string;
	resumedFromSessionId: string | undefined;
}

/**
 * Shared graph-based resume smoke flow used identically by BOTH the offline fake-Codex test
 * and the opt-in live Codex test. Drives `prepareDirectLaunch` -> `executePreparedLaunch` with
 * a real `command` decision gate that rejects `.1` and approves `.2` (no standalone spawns,
 * dotted `${instance}.${n}` attempt keys only).
 */
function isGroupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

async function stopProcessGroup(pgid: number): Promise<void> {
	if (!isGroupAlive(pgid)) return;
	try {
		process.kill(-pgid, "SIGTERM");
	} catch {
		assert.equal(isGroupAlive(pgid), false, `spawned runner process group ${pgid} must accept termination`);
		return;
	}
	const termDeadline = Date.now() + 2000;
	while (isGroupAlive(pgid) && Date.now() < termDeadline) await delay(25);
	if (isGroupAlive(pgid)) {
		try {
			process.kill(-pgid, "SIGKILL");
		} catch {
			assert.equal(isGroupAlive(pgid), false, `spawned runner process group ${pgid} must accept forced termination`);
			return;
		}
		const killDeadline = Date.now() + 1000;
		while (isGroupAlive(pgid) && Date.now() < killDeadline) await delay(25);
	}
	assert.equal(isGroupAlive(pgid), false, `spawned runner process group ${pgid} must exit during teardown`);
}

async function runCodexResumeSmokeFlow(
	t: test.TestContext,
	params: {
		env: NodeJS.ProcessEnv;
		taskId: string;
		prefix: string;
		waitTimeoutMs?: number;
	},
): Promise<SmokeFlowResult> {
	const dir = mkdtempSync(join(tmpdir(), params.prefix));
	const pgids = new Set<number>();
	const cwd = join(dir, "project");
	const sessionDir = join(cwd, ".pi", "agent-sessions", params.taskId);
	const collectReadyPgids = () => {
		if (!existsSync(sessionDir)) return;
		const storePath = join(dir, "index");
		if (!existsSync(storePath)) return;
		try {
			const manifest = new SessionStore(storePath).load(params.taskId);
			for (const entry of manifest.pane_manifest) {
				const rp = readyPath(sessionDir, entry.instance_id);
				if (!existsSync(rp)) continue;
				const ready = parseWorkerReady(readJson(rp));
				if (ready.pid && Number.isSafeInteger(ready.pid) && ready.pid > 0) pgids.add(ready.pid);
			}
		} catch {
			// Best-effort cleanup if launch aborted before manifest persistence.
		}
	};
	t.after(async () => {
		collectReadyPgids();
		for (const pgid of pgids) await stopProcessGroup(pgid);
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
	mkdirSync(cwd, { recursive: true });

	const env: NodeJS.ProcessEnv = {
		...params.env,
		PATH: params.env.PATH ?? "/usr/bin:/bin",
		PI_COMS_DIR: join(dir, "coms"),
		PI_BOOTSTRAP_TEST_DELEGATE: undefined,
	};
	const store = new SessionStore(join(dir, "index"));
	const noHost = () => { throw new Error("unexpected Host operation in delegate/command smoke"); };
	const host: Host = {
		backend: "herdr",
		preflight: async () => ({ backend: "herdr", workspace_id: "test" }),
		checkAvailable: () => {},
		nodeExists: noHost,
		closeNode: noHost,
		sendWakeUp: noHost,
		discoverOwnedNodes: noHost,
		async launchNode(request) {
			const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore", detached: true });
			if (child.pid) pgids.add(child.pid);
			return { host_ref: {} };
		},
	};
	const deps = {
		env,
		store,
		home: dir,
		execPath: process.execPath,
		extensionDir: resolve(import.meta.dirname, ".."),
		now: Date.now,
		checkHostAvailable: () => {},
		selectAndPreflightHost: async () => ({ host, preflight: { backend: "herdr" as const, workspace_id: "test" } }),
		assertNotFactoryRequestId: () => {},
		dispatcher: () => undefined,
		isFactoryManagedRun: () => false,
		reconcileRun: () => store.load(params.taskId),
		persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost,
		defaultCoordinationPath: () => join(dir, "coord"),
		snapshotFileHashCache: new Map(),
	};

	const prepared = prepareDirectLaunch(deps, {
		topology: "graph",
		project_cwd: cwd,
		task: "Reply with exactly OK.",
		ready_timeout_ms: 5000,
		agents: [
			{
				kind: "delegate",
				node_id: "smoke",
				sub_task: "Reply with exactly OK.",
				delegate: {
					harness: "codex",
					permission_posture: "scoped",
					revision: "resume",
					inactivity_s: 60,
				},
				task_timeout_ms: 60_000,
			},
			{
				kind: "command",
				node_id: "gate",
				depends_on: ["smoke"],
				command: process.execPath,
				args: ["-e", "if (process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1')) { console.error('Reply with exactly OK again.'); process.exit(1); }"],
				decision: { on_reject: "smoke", max_revisions: 1, reject_exit_codes: [1] },
			},
		],
	});
	await executePreparedLaunch(deps, { ...prepared, taskId: params.taskId });

	const manifest = store.load(params.taskId);
	assert.ok(manifest.review_plan, "graph loop must produce a review_plan");
	const [smokeEntry, gateEntry] = manifest.pane_manifest;
	collectReadyPgids();
	const firstKey = attemptKey(manifest.review_plan, smokeEntry.instance_id, 1);
	const secondKey = attemptKey(manifest.review_plan, smokeEntry.instance_id, 2);
	const gate2Key = attemptKey(manifest.review_plan, gateEntry.instance_id, 2);
	assert.match(firstKey, /\.1$/, "first attempt key must be dotted .1");
	assert.match(secondKey, /\.2$/, "second attempt key must be dotted .2");
	assert.doesNotMatch(firstKey, /NaN/);
	assert.doesNotMatch(secondKey, /NaN/);

	const gate2Path = resultPath(sessionDir, gate2Key);
	const deadline = Date.now() + (params.waitTimeoutMs ?? 15_000);
	while (!existsSync(gate2Path) && Date.now() < deadline) await delay(25);
	assert.ok(existsSync(gate2Path), `expected gate attempt 2 result at ${gate2Path}`);

	const gate2Completion = parseCompletion(readJson(gate2Path), {
		run_id: params.taskId,
		node_id: gateEntry.node_id,
		instance_id: gateEntry.instance_id,
		attempt_id: gate2Key,
		persona_name: gateEntry.persona_name,
		kind: "command",
		version: manifest.version,
	});
	assert.equal(gate2Completion.result.status, "success");

	const firstCompletion = parseCompletion(readJson(resultPath(sessionDir, firstKey)), {
		run_id: params.taskId,
		node_id: smokeEntry.node_id,
		instance_id: smokeEntry.instance_id,
		attempt_id: firstKey,
		persona_name: smokeEntry.persona_name,
		kind: "delegate",
		version: 12,
	});
	assert.equal(firstCompletion.result.status, "success");
	const firstSessionId = firstCompletion.delegate_evidence?.session_id;
	assert.ok(firstSessionId, "attempt 1 must record thread_id as session_id");
	const firstSessionMeta = readJson<{ system_prompt?: string }>(join(sessionDir, `${firstKey}.delegate-session.json`));
	assert.ok(typeof firstSessionMeta.system_prompt === "string" && firstSessionMeta.system_prompt.length > 0);
	const firstUsage = firstCompletion.delegate_evidence?.usage;
	assert.ok(firstUsage);
	assert.ok(firstUsage.input_tokens === null || firstUsage.input_tokens >= 0);
	assert.ok(firstUsage.output_tokens === null || firstUsage.output_tokens >= 0);

	const secondCompletion = parseCompletion(readJson(resultPath(sessionDir, secondKey)), {
		run_id: params.taskId,
		node_id: smokeEntry.node_id,
		instance_id: smokeEntry.instance_id,
		attempt_id: secondKey,
		persona_name: smokeEntry.persona_name,
		kind: "delegate",
		version: 12,
	});
	assert.equal(secondCompletion.result.status, "success");
	const secondSessionMeta = readJson<{ system_prompt?: string; resumed_from_session_id?: string }>(
		join(sessionDir, `${secondKey}.delegate-session.json`),
	);
	assert.equal(secondSessionMeta.resumed_from_session_id, firstSessionId, "attempt 2 must resume from attempt 1 thread_id");
	assert.equal(secondSessionMeta.system_prompt, firstSessionMeta.system_prompt, "pinned system prompt must remain stable across resume");
	const secondUsage = secondCompletion.delegate_evidence?.usage;
	assert.ok(secondUsage);
	assert.ok(secondUsage.input_tokens === null || secondUsage.input_tokens >= 0);
	assert.ok(secondUsage.output_tokens === null || secondUsage.output_tokens >= 0);
	assert.ok(secondUsage.cached_input_tokens === null || secondUsage.cached_input_tokens >= 0);
	assert.equal(codexDelegateAdapter.capabilities.loop_revision_mode, "resumable_session");

	return {
		sessionDir,
		delegateInstanceId: smokeEntry.instance_id,
		firstAttemptKey: firstKey,
		secondAttemptKey: secondKey,
		firstSessionId,
		firstUsage,
		secondUsage,
		firstSystemPrompt: firstSessionMeta.system_prompt,
		secondSystemPrompt: secondSessionMeta.system_prompt ?? "",
		resumedFromSessionId: secondSessionMeta.resumed_from_session_id,
	};
}

test("offline fake-Codex twin runs the exact resume smoke flow through a real graph loop", async t => {
	const root = mkdtempSync(join(tmpdir(), "codex-offline-smoke-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const binDir = join(root, "bin");
	const fakeHome = join(root, "home");
	const argvLog = join(root, "argv.jsonl");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(fakeHome, { recursive: true });

	const fakeCodex = join(binDir, "codex");
	writeFileSync(fakeCodex, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
	console.log("codex-cli 0.177.4");
	process.exit(0);
}
const stdinText = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, stdinBytes: stdinText.length }) + "\\n");
const oIdx = args.indexOf("-o");
if (oIdx !== -1) fs.writeFileSync(args[oIdx + 1], "OK", "utf8");
const isResume = args[0] === "exec" && args[1] === "resume";
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-offline-1" }));
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "OK" } }));
console.log(JSON.stringify({
	type: "turn.completed",
	usage: isResume
		? { input_tokens: 120, cached_input_tokens: 60, output_tokens: 10 }
		: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 },
}));
`, "utf8");
	chmodSync(fakeCodex, 0o755);

	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${binDir}:/usr/bin:/bin`,
		HOME: fakeHome,
		CODEX_HOME: undefined,
		CODEX_API_KEY: "fake-not-a-real-key",
		PI_BOOTSTRAP_LIVE_CODEX_TEST: undefined,
		PI_BOOTSTRAP_TEST_DELEGATE: undefined,
	};

	const result = await runCodexResumeSmokeFlow(t, {
		env,
		taskId: `${TEST_TASK_ID}-offline`,
		prefix: "codex-offline-run-",
		waitTimeoutMs: 15_000,
	});

	assert.equal(result.firstSessionId, "thread-offline-1");
	assert.equal(result.resumedFromSessionId, "thread-offline-1");
	assert.equal(result.firstSystemPrompt, result.secondSystemPrompt);
	assert.equal(result.firstUsage.input_tokens, 60);
	assert.equal(result.firstUsage.cached_input_tokens, 40);
	assert.equal(result.firstUsage.output_tokens, 20);
	assert.equal(result.secondUsage.input_tokens, 60);
	assert.equal(result.secondUsage.cached_input_tokens, 60);
	assert.equal(result.secondUsage.output_tokens, 10);

	const calls = readFileSync(argvLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[]; stdinBytes: number });
	assert.equal(calls.length, 2);
	assert.equal(calls[0].stdinBytes, 0);
	assert.equal(calls[1].stdinBytes, 0);
	assert.equal(calls[0].args[0], "exec");
	assert.notEqual(calls[0].args[1], "resume");
	assert.equal(calls[0].args.includes("--ephemeral"), false);
	assert.equal(calls[1].args[0], "exec");
	assert.equal(calls[1].args[1], "resume");
	assert.equal(calls[1].args.includes("--ephemeral"), false);
	assert.equal(calls[1].args[calls[1].args.length - 2], "thread-offline-1");
});

test("opt-in live Codex CLI smoke test: stdin-EOF, minimal success, resume stability, and observed usage", async t => {
	const check = detectLiveCodex();
	if (!check.ok) {
		t.skip(check.reason);
		return;
	}

	const result = await runCodexResumeSmokeFlow(t, {
		env: process.env,
		taskId: `${TEST_TASK_ID}-live`,
		prefix: "codex-live-smoke-",
		waitTimeoutMs: 180_000,
	});
	// Record both attempts' usage so a live run can confirm whether Codex reports per-turn or cumulative usage on resume.
	t.diagnostic(`firstUsage=${JSON.stringify(result.firstUsage)}`);
	t.diagnostic(`secondUsage=${JSON.stringify(result.secondUsage)}`);
});
