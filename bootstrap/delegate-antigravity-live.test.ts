import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { probeDelegatePreflight } from "./delegate-adapters.ts";
import { antigravityDelegateAdapter } from "./delegate-antigravity.ts";
import type { Host } from "./host.ts";
import { executePreparedLaunch } from "./launch.ts";
import { prepareDirectLaunch } from "./planning.ts";
import { attemptKey } from "./review-plan.ts";
import { parseCompletion, parseWorkerReady, readyPath, resultPath, SessionStore } from "./session-store.ts";

const LIVE_FLAG = "PI_BOOTSTRAP_LIVE_ANTIGRAVITY_TEST";
const TEST_TASK_ID = "antigravity-resume-smoke";

function detectLiveAntigravity(): { ok: true } | { ok: false; reason: string } {
	if (process.env[LIVE_FLAG] !== "1") {
		return { ok: false, reason: `Opt-in live smoke test skipped; set ${LIVE_FLAG}=1 to run` };
	}
	const preflight = probeDelegatePreflight("antigravity", process.env);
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

/**
 * Shared graph-based resume smoke flow used identically by BOTH the offline fake-`agy` test
 * and the opt-in live `agy` test. Drives `prepareDirectLaunch` -> `executePreparedLaunch` with
 * a real `command` decision gate that rejects `.1` and approves `.2` (dotted `${instance}.${n}` attempt keys only).
 */
async function runAntigravityResumeSmokeFlow(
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
					harness: "antigravity",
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
	assert.ok(firstSessionId, "attempt 1 must record conversation_id as session_id");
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
	assert.equal(secondSessionMeta.resumed_from_session_id, firstSessionId, "attempt 2 must resume from attempt 1 conversation_id");
	assert.equal(secondSessionMeta.system_prompt, firstSessionMeta.system_prompt, "Bootstrap-recorded system prompt must remain identical across resume");
	const secondUsage = secondCompletion.delegate_evidence?.usage;
	assert.ok(secondUsage);
	assert.ok(secondUsage.input_tokens === null || secondUsage.input_tokens >= 0);
	assert.ok(secondUsage.output_tokens === null || secondUsage.output_tokens >= 0);
	assert.ok(secondUsage.cached_input_tokens === null || secondUsage.cached_input_tokens >= 0);
	assert.equal(antigravityDelegateAdapter.capabilities.loop_revision_mode, "resumable_session");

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

test("offline fake-agy twin runs the exact resume smoke flow through a real graph loop", async t => {
	const root = mkdtempSync(join(tmpdir(), "agy-offline-smoke-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const binDir = join(root, "bin");
	const fakeHome = join(root, "home");
	const argvLog = join(root, "argv.jsonl");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(fakeHome, { recursive: true });

	const fakeAgy = join(binDir, "agy");
	writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.6.1"); process.exit(0); }
if (args[0] === "login" && args[1] === "--status") { console.log("Signed in"); process.exit(0); }
const stdinText = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, stdinBytes: stdinText.length }) + "\\n");
const isResume = args.includes("--conversation");
console.log(JSON.stringify({ event: "init", conversation_id: "conv-offline-1", init: { cwd: process.cwd(), permission_mode: "request-review" } }));
if (isResume) {
	console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-offline-1", step_index: 2, state: "DONE", step_type: "user_input" } }));
	console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-offline-1", step_index: 4, state: "DONE", step_type: "agent_response", usage: { input_tokens: 573, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 21276, total_tokens: 578 } } }));
}
console.log(JSON.stringify({
	event: "result",
	result: {
		conversation_id: "conv-offline-1",
		status: "SUCCESS",
		response: "OK\\n",
		num_turns: isResume ? 2 : 1,
		usage: isResume
			? { input_tokens: 22129, output_tokens: 9, thinking_tokens: 0, cache_read_tokens: 21276, total_tokens: 22138 }
			: { input_tokens: 21556, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 21560 },
	},
}));
`, "utf8");
	chmodSync(fakeAgy, 0o755);

	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: fakeHome,
		PI_BOOTSTRAP_LIVE_ANTIGRAVITY_TEST: undefined,
		PI_BOOTSTRAP_TEST_DELEGATE: undefined,
	};

	const result = await runAntigravityResumeSmokeFlow(t, {
		env,
		taskId: `${TEST_TASK_ID}-offline`,
		prefix: "agy-offline-run-",
		waitTimeoutMs: 15_000,
	});

	assert.equal(result.firstSessionId, "conv-offline-1");
	assert.equal(result.resumedFromSessionId, "conv-offline-1");
	assert.equal(result.firstSystemPrompt, result.secondSystemPrompt);
	assert.equal(result.firstUsage.input_tokens, 21556);
	assert.equal(result.firstUsage.cached_input_tokens, 0);
	assert.equal(result.firstUsage.cache_write_tokens, null);
	assert.equal(result.firstUsage.output_tokens, 4);
	// Turn 2 reports per-attempt step_update delta (not cumulative result.usage 22129 / 9).
	assert.equal(result.secondUsage.input_tokens, 573);
	assert.equal(result.secondUsage.cached_input_tokens, 21276);
	assert.equal(result.secondUsage.cache_write_tokens, null);
	assert.equal(result.secondUsage.output_tokens, 5);

	const calls = readFileSync(argvLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[]; stdinBytes: number });
	assert.equal(calls.length, 2);
	assert.equal(calls[0].stdinBytes, 0);
	assert.equal(calls[1].stdinBytes, 0);
	assert.equal(calls[0].args.includes("--no-server"), true);
	assert.equal(calls[1].args.includes("--no-server"), true);
	assert.equal(calls[0].args.includes("--conversation"), false);
	assert.equal(calls[1].args[calls[1].args.indexOf("--conversation") + 1], "conv-offline-1");
});

test("offline fake-agy decision delegate approves, rejects with one revision, and fails schema-invalid with zero revisions", async t => {
	const root = mkdtempSync(join(tmpdir(), "agy-decision-e2e-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const binDir = join(root, "bin");
	const fakeHome = join(root, "home");
	const stateFile = join(root, "counter.txt");
	const modeFile = join(root, "mode.txt");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(fakeHome, { recursive: true });

	const fakeAgy = join(binDir, "agy");
	writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.6.1"); process.exit(0); }
if (args[0] === "login" && args[1] === "--status") { console.log("Signed in"); process.exit(0); }
const n = fs.existsSync(${JSON.stringify(stateFile)}) ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")) + 1 : 1;
fs.writeFileSync(${JSON.stringify(stateFile)}, String(n), "utf8");
const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "reject-then-approve";
const schemaIdx = args.indexOf("--json-schema");
if (schemaIdx === -1) {
	console.error("missing --json-schema");
	process.exit(2);
}
const structured = mode === "invalid"
	? { summary: "bad verdict", verdict: "maybe" }
	: (n === 1 ? { summary: "needs work", verdict: "changes_requested" } : { summary: "looks good", verdict: "approve" });
console.log(JSON.stringify({ event: "init", conversation_id: "conv-dec-" + n, init: { cwd: process.cwd() } }));
console.log(JSON.stringify({
	event: "result",
	result: {
		conversation_id: "conv-dec-" + n,
		status: "SUCCESS",
		response: JSON.stringify(structured),
		num_turns: 1,
		structured_output: structured,
		usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 110 },
	},
}));
`, "utf8");
	chmodSync(fakeAgy, 0o755);

	const runCase = async (taskId: string, mode: "reject-then-approve" | "invalid") => {
		writeFileSync(stateFile, "0", "utf8");
		writeFileSync(modeFile, mode, "utf8");
		const cwd = join(root, taskId);
		const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
		mkdirSync(cwd, { recursive: true });
		const pgids = new Set<number>();
		t.after(async () => { for (const pgid of pgids) await stopProcessGroup(pgid); });
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
			HOME: fakeHome,
			FAKE_DECISION_MODE: mode,
			PI_COMS_DIR: join(root, `coms-${taskId}`),
			PI_BOOTSTRAP_TEST_DELEGATE: undefined,
		};
		const store = new SessionStore(join(root, `index-${taskId}`));
		const noHost = () => { throw new Error("unexpected Host op"); };
		const host: Host = {
			backend: "herdr", preflight: async () => ({ backend: "herdr", workspace_id: "test" }), checkAvailable: () => {},
			nodeExists: noHost, closeNode: noHost, sendWakeUp: noHost, discoverOwnedNodes: noHost,
			async launchNode(request) {
				const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore", detached: true });
				if (child.pid) pgids.add(child.pid);
				return { host_ref: {} };
			},
		};
		const deps = {
			env, store, home: root, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
			checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight: { backend: "herdr" as const, workspace_id: "test" } }),
			assertNotFactoryRequestId: () => {}, dispatcher: () => undefined, isFactoryManagedRun: () => false,
			reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
			defaultCoordinationPath: () => join(root, `coord-${taskId}`), snapshotFileHashCache: new Map(),
		};
		const prepared = prepareDirectLaunch(deps, {
			topology: "graph",
			project_cwd: cwd,
			task: "Decision delegate test",
			ready_timeout_ms: 5000,
			agents: [
				{
					kind: "command",
					node_id: "build",
					command: process.execPath,
					args: ["-e", "console.log('built')"],
				},
				{
					kind: "delegate",
					node_id: "review",
					depends_on: ["build"],
					sub_task: "Review build",
					delegate: { harness: "antigravity", permission_posture: "scoped", revision: "fresh", inactivity_s: 30 },
					decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", max_revisions: 1 },
				},
			],
		});
		await executePreparedLaunch(deps, { ...prepared, taskId });
		const manifest = store.load(taskId);
		const reviewEntry = manifest.pane_manifest.find(e => e.node_id === "review")!;
		const r1 = resultPath(sessionDir, attemptKey(manifest.review_plan!, reviewEntry.instance_id, 1));
		const r2 = resultPath(sessionDir, attemptKey(manifest.review_plan!, reviewEntry.instance_id, 2));
		const target = mode === "reject-then-approve" ? r2 : r1;
		const deadline = Date.now() + 15_000;
		while (!existsSync(target) && Date.now() < deadline) await delay(25);
		assert.ok(existsSync(target), `expected ${target}`);
		return {
			r1: parseCompletion(readJson(r1), { run_id: taskId, node_id: "review", instance_id: reviewEntry.instance_id, attempt_id: `${reviewEntry.instance_id}.1`, persona_name: reviewEntry.persona_name, kind: "delegate", version: 12 }),
			r2Exists: existsSync(r2),
			r2: existsSync(r2) ? parseCompletion(readJson(r2), { run_id: taskId, node_id: "review", instance_id: reviewEntry.instance_id, attempt_id: `${reviewEntry.instance_id}.2`, persona_name: reviewEntry.persona_name, kind: "delegate", version: 12 }) : undefined,
			calls: Number(readFileSync(stateFile, "utf8")),
		};
	};

	const loopRes = await runCase("agy-dec-loop", "reject-then-approve");
	assert.equal(loopRes.r1.result.status, "success");
	assert.equal(loopRes.r1.result.outputs?.verdict, "changes_requested");
	assert.equal(loopRes.r2?.result.status, "success");
	assert.equal(loopRes.r2?.result.outputs?.verdict, "approve");
	assert.equal(loopRes.calls, 2);

	const invalidRes = await runCase("agy-dec-invalid", "invalid");
	assert.equal(invalidRes.r1.result.status, "failure");
	assert.equal(invalidRes.r1.delegate_evidence?.error_class, "protocol");
	assert.equal(invalidRes.r2Exists, false);
	assert.equal(invalidRes.calls, 1);
});

test("offline fake-agy deadline cancellation escalates to SIGKILL when descendant ignores SIGTERM", async t => {
	const root = mkdtempSync(join(tmpdir(), "agy-cancel-sigkill-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
	const binDir = join(root, "bin");
	const sessionDir = join(root, "session");
	const cwd = join(root, "project");
	const childPidFile = join(root, "child.pid");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });

	const fakeAgy = join(binDir, "agy");
	writeFileSync(fakeAgy, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
process.on("SIGTERM", () => {});
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid), "utf8");
console.log(JSON.stringify({ event: "init", conversation_id: "conv-sigkill", init: {} }));
setInterval(() => {}, 1000);
`, "utf8");
	chmodSync(fakeAgy, 0o755);

	const configPath = join(sessionDir, "a1.config.json");
	writeFileSync(configPath, JSON.stringify({
		task_id: "agy-sigkill", run_id: "agy-sigkill", node_id: "worker", persona_name: "delegate",
		instance_id: "a1", attempt_id: "a1", version: 12, kind: "delegate",
		runner_kinds: ["delegate"], runner_extensions: { delegate_evidence: 1 },
		delegate: { harness: "antigravity", permission_posture: "scoped", revision: "fresh", inactivity_s: 30 },
		token: "tok", topology: "chain", session_dir: sessionDir, project_cwd: cwd,
		coms_dir: join(root, "coms"), coms_project: "proj", ready_timeout_ms: 3000, task_timeout_ms: 1500, sub_task: "hang",
	}), "utf8");
	writeFileSync(join(sessionDir, "release.json"), JSON.stringify({ task_id: "agy-sigkill", token: "tok" }), "utf8");

	const runner = spawn(process.execPath, [resolve(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", configPath], {
		cwd,
		env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: root },
		stdio: "ignore",
	});
	const exitCode = await new Promise<number | null>(res => runner.on("close", res));
	assert.equal(exitCode, 0);
	assert.ok(existsSync(childPidFile));
	const childPid = Number(readFileSync(childPidFile, "utf8").trim());
	let alive = true;
	try { process.kill(childPid, 0); } catch { alive = false; }
	if (alive) { try { process.kill(childPid, "SIGKILL"); } catch {} }
	assert.equal(alive, false, "descendant ignoring SIGTERM must be killed by SIGKILL escalation");

	const complete = parseCompletion(readJson(resultPath(sessionDir, "a1")), {
		task_id: "agy-sigkill", token: "tok",
		identity: { run_id: "agy-sigkill", node_id: "worker", persona_name: "delegate", instance_id: "a1", attempt_id: "a1" },
		kind: "delegate", version: 12, runner_kinds: ["delegate"], runner_extensions: { delegate_evidence: 1 },
	});
	assert.equal(complete.result.status, "failure");
	assert.equal(complete.delegate_evidence?.error_class, "deadline");
});

test("opt-in live Antigravity CLI smoke test: stdin-EOF, minimal success, resume stability, and cumulative usage", async t => {
	const check = detectLiveAntigravity();
	if (!check.ok) {
		t.skip(check.reason);
		return;
	}

	const result = await runAntigravityResumeSmokeFlow(t, {
		env: process.env,
		taskId: `${TEST_TASK_ID}-live`,
		prefix: "agy-live-smoke-",
		waitTimeoutMs: 180_000,
	});
	t.diagnostic(`firstUsage=${JSON.stringify(result.firstUsage)}`);
	t.diagnostic(`secondUsage=${JSON.stringify(result.secondUsage)}`);
	t.diagnostic(`bootstrapRecordedSystemPromptEqual=${result.firstSystemPrompt === result.secondSystemPrompt}`);
});
