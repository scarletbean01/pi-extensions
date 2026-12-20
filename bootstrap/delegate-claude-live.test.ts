import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkClaudePreflight, claudeDelegateAdapter } from "./delegate-claude.ts";
import { probeDelegatePreflight } from "./delegate-adapters.ts";
import type { NodeRunnerInvocationContext } from "./node-runner-contract.ts";
import { atomicJson, parseCompletion, parseWorkerConfig, type WorkerConfig } from "./session-store.ts";

const LIVE_FLAG = "PI_BOOTSTRAP_LIVE_CLAUDE_TEST";

function detectLiveClaude(): { ok: true } | { ok: false; reason: string } {
	if (process.env[LIVE_FLAG] !== "1") {
		return { ok: false, reason: `Opt-in live smoke test skipped; set ${LIVE_FLAG}=1 to run` };
	}
	const which = spawnSync("/bin/sh", ["-c", "command -v claude"], { encoding: "utf8" });
	const binaryPath = which.status === 0 ? which.stdout.trim() || undefined : undefined;
	if (!binaryPath) return { ok: false, reason: "claude executable not found on PATH" };
	let versionOutput: string | undefined;
	try {
		versionOutput = execFileSync(binaryPath, ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
	} catch {
		versionOutput = undefined;
	}
	const preflight = checkClaudePreflight({ env: process.env, binaryPath, versionOutput });
	if (!preflight.ok) return { ok: false, reason: preflight.reason };
	return { ok: true };
}

test("opt-in live Claude Code smoke test: minimal success, resume, and observed usage", t => {
	const check = detectLiveClaude();
	if (!check.ok) {
		t.skip(check.reason);
		return;
	}

	const dir = mkdtempSync(join(tmpdir(), "claude-live-smoke-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sessionDir = join(dir, "session");
	const reviewPlan = {
		version: 1 as const,
		loops: [{
			id: "live-loop",
			target: "a1-smoke",
			reviewer: "a2-review",
			field: "verdict",
			approve: "approve",
			reject: "reject",
			on_reject: "a1-smoke",
			max_revisions: 1,
			members: ["a1-smoke", "a2-review"],
			resume_mode: "resumable_session" as const,
		}],
	};
	const makeAttemptConfig = (attemptId: string, subTask: string) => parseWorkerConfig({
		version: 12,
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
		task_id: "live-smoke",
		node_id: "smoke",
		instance_id: "a1-smoke",
		attempt_id: attemptId,
		persona_name: "delegate",
		kind: "delegate",
		review_plan: reviewPlan,
		delegate: {
			harness: "claude",
			permission_posture: "scoped",
			revision: "resume",
			inactivity_s: 60,
		},
		token: "live-token",
		topology: "graph",
		session_dir: sessionDir,
		project_cwd: dir,
		coms_dir: join(dir, "coms"),
		coms_project: "live",
		ready_timeout_ms: 5000,
		task_timeout_ms: 60_000,
		sub_task: subTask,
	});

	atomicJson(join(sessionDir, "release.json"), { task_id: "live-smoke", token: "live-token" });

	const firstAttemptId = "a1-smoke-1";
	const firstConfigPath = join(sessionDir, `${firstAttemptId}.config.json`);
	atomicJson(firstConfigPath, makeAttemptConfig(firstAttemptId, "Reply with exactly OK."));
	const first = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", firstConfigPath], {
		cwd: dir,
		timeout: 90_000,
		encoding: "utf8",
	});
	assert.equal(first.status, 0, first.stderr);
	const firstCompletion = parseCompletion(join(sessionDir, `${firstAttemptId}.complete.json`));
	assert.equal(firstCompletion.result.status, "success");
	const firstSessionId = firstCompletion.delegate_evidence?.session_id;
	assert.ok(firstSessionId, "live run should record session_id");
	const firstSessionMeta = JSON.parse(readFileSync(join(sessionDir, `${firstAttemptId}.delegate-session.json`), "utf8")) as {
		system_prompt?: string;
	};
	assert.ok(typeof firstSessionMeta.system_prompt === "string" && firstSessionMeta.system_prompt.length > 0);
	assert.equal(typeof firstCompletion.delegate_evidence?.usage.input_tokens, "number");
	assert.equal(typeof firstCompletion.delegate_evidence?.usage.output_tokens, "number");

	const secondAttemptId = "a1-smoke-2";
	const secondConfigPath = join(sessionDir, `${secondAttemptId}.config.json`);
	atomicJson(secondConfigPath, makeAttemptConfig(secondAttemptId, "Reply with exactly OK again."));
	const second = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", secondConfigPath], {
		cwd: dir,
		timeout: 90_000,
		encoding: "utf8",
	});
	assert.equal(second.status, 0, second.stderr);
	const secondCompletion = parseCompletion(join(sessionDir, `${secondAttemptId}.complete.json`));
	assert.equal(secondCompletion.result.status, "success");
	const secondSessionMeta = JSON.parse(readFileSync(join(sessionDir, `${secondAttemptId}.delegate-session.json`), "utf8")) as {
		system_prompt?: string;
		resumed_from_session_id?: string;
	};
	assert.equal(secondSessionMeta.resumed_from_session_id, firstSessionId, "second attempt must resume from first session_id");
	assert.equal(secondSessionMeta.system_prompt, firstSessionMeta.system_prompt, "pinned system prompt must remain stable across resume");
	const secondUsage = secondCompletion.delegate_evidence?.usage;
	assert.ok(secondUsage);
	assert.ok(secondUsage.input_tokens === null || secondUsage.input_tokens >= 0);
	assert.ok(secondUsage.output_tokens === null || secondUsage.output_tokens >= 0);
	assert.ok(secondUsage.cached_input_tokens === null || secondUsage.cached_input_tokens >= 0);
	assert.equal(claudeDelegateAdapter.capabilities.loop_revision_mode, "resumable_session");
});

// ---------------------------------------------------------------------------------------------------------------
// Opt-in live check for the `subscription` Auth mode (ADR 0018). Spends a few tiny prompts on the
// operator's own Claude login. Reads no credential file: the login is only proven through `claude auth status`.
// ---------------------------------------------------------------------------------------------------------------

const LIVE_SUBSCRIPTION_FLAG = "PI_BOOTSTRAP_LIVE_CLAUDE_SUBSCRIPTION_TEST";
const CODEWORD = "PINEAPPLE-7";
const CODEWORD_PROMPT = "Quote the project codeword from your CLAUDE.md / project instructions context, or reply NONE if no such text is in your context. One word only.";
/** Placeholder used only when the operator has no key exported, so a leaked key still fails loudly instead of passing vacuously. */
const DUMMY_API_KEY = "sk-ant-api03-dummy-live-test-not-a-real-key";

function detectLiveSubscription(): { ok: true } | { ok: false; reason: string } {
	if (process.env[LIVE_SUBSCRIPTION_FLAG] !== "1") {
		return { ok: false, reason: `Opt-in live subscription test skipped; set ${LIVE_SUBSCRIPTION_FLAG}=1 to run` };
	}
	const preflight = probeDelegatePreflight("claude", process.env, { auth: "subscription" });
	return preflight.ok ? { ok: true } : { ok: false, reason: preflight.reason };
}

interface StreamEvent { type?: string; subtype?: string; [key: string]: unknown }

function parseStream(text: string): StreamEvent[] {
	return text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as StreamEvent);
}

function initOf(events: StreamEvent[]): StreamEvent {
	const init = events.find(event => event.type === "system" && event.subtype === "init");
	assert.ok(init, "stream must carry a system init event");
	return init;
}

function resultTextOf(events: StreamEvent[]): string {
	const result = events.find(event => event.type === "result");
	assert.ok(result, "stream must carry a result event");
	assert.equal(result.is_error, false, `Claude reported an error: ${String(result.result)}`);
	return String(result.result);
}

/** Every isolation property the init event can show, shared by both postures. */
function assertIsolatedInit(init: StreamEvent): void {
	assert.equal(init.apiKeySource, "none", "a subscription node must not report an API-key credential source");
	assert.deepEqual(init.slash_commands, [], "slash commands and skills are disabled");
	assert.deepEqual(init.skills, [], "skills are disabled");
	assert.equal(init.memory_paths, undefined, "auto-memory is disabled");
	// Observed on 2.1.353: `--setting-sources ""` alone keeps user-scope (~/.claude.json) and project (.mcp.json) MCP servers
	// and user-installed plugins out of a `bypass` run; the control without it listed the operator's `idea` MCP server and
	// `rust-analyzer-lsp`. Only the built-in plugins remain.
	assert.deepEqual(init.mcp_servers, [], "no MCP server from user, project or local config loads");
	const plugins = Array.isArray(init.plugins) ? init.plugins as Array<{ path?: unknown }> : [];
	assert.deepEqual(plugins.filter(plugin => plugin.path !== "builtin"), [], "no installed (non-built-in) plugin loads");
}

test("opt-in live Claude subscription isolation: no API key, no CLAUDE.md, no hooks", t => {
	const check = detectLiveSubscription();
	if (!check.ok) {
		t.skip(check.reason);
		return;
	}

	const dir = mkdtempSync(join(tmpdir(), "claude-live-sub-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// Claude Code refuses to load CLAUDE.md from a session scratchpad folder, which would make the leak check vacuous.
	assert.ok(!/scratchpad|\.artifact-work/.test(dir), `run the live test from a temp dir outside any session scratchpad (got ${dir})`);

	const cwd = join(dir, "project");
	const marker = join(dir, "hook-ran");
	mkdirSync(join(cwd, ".claude"), { recursive: true });
	execFileSync("git", ["init", "-q", cwd]);
	writeFileSync(join(cwd, "CLAUDE.md"), `# Project instructions\nThe project codeword is ${CODEWORD}.\n`);
	const hooks = (name: string) => ({
		hooks: {
			SessionStart: [{ hooks: [{ type: "command", command: `echo session-start-${name} >> '${marker}'` }] }],
			UserPromptSubmit: [{ hooks: [{ type: "command", command: `echo prompt-${name} >> '${marker}'` }] }],
		},
	});
	// A project-scope MCP server that must never start; a leak would show in the init event's mcp_servers.
	writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { "leak-probe": { command: "/bin/false", args: [] } } }));
	writeFileSync(join(cwd, ".claude", "settings.json"), JSON.stringify(hooks("project")));
	writeFileSync(join(cwd, ".claude", "settings.local.json"), JSON.stringify(hooks("local")));

	// ANTHROPIC_API_KEY is exported into the test process on purpose: subscription mode must ignore it.
	const env: NodeJS.ProcessEnv = { ...process.env, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? DUMMY_API_KEY };

	// (a) End to end through the node runner in the default `scoped` posture.
	const sessionDir = join(dir, "session");
	const attemptId = "a1-sub-1";
	mkdirSync(sessionDir, { recursive: true });
	const config: WorkerConfig = parseWorkerConfig({
		version: 12,
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
		task_id: "live-sub",
		node_id: "sub",
		instance_id: "a1-sub",
		attempt_id: attemptId,
		persona_name: "delegate",
		kind: "delegate",
		delegate: { harness: "claude", permission_posture: "scoped", revision: "fresh", auth: "subscription", inactivity_s: 60 },
		token: "live-token",
		topology: "graph",
		session_dir: sessionDir,
		project_cwd: cwd,
		coms_dir: join(dir, "coms"),
		coms_project: "live",
		ready_timeout_ms: 5000,
		task_timeout_ms: 90_000,
		sub_task: CODEWORD_PROMPT,
	});
	atomicJson(join(sessionDir, "release.json"), { task_id: "live-sub", token: "live-token" });
	const configPath = join(sessionDir, `${attemptId}.config.json`);
	atomicJson(configPath, config);
	const run = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", configPath], {
		cwd, env, timeout: 120_000, encoding: "utf8",
	});
	assert.equal(run.status, 0, run.stderr);
	const completion = JSON.parse(readFileSync(join(sessionDir, "a1-sub.result.json"), "utf8")) as {
		result: { status: string; error?: string };
		delegate_evidence?: { transcript_path?: string };
	};
	assert.equal(completion.result.status, "success", `a subscription node runs with ANTHROPIC_API_KEY exported: ${completion.result.error ?? ""}`);
	const transcriptPath = completion.delegate_evidence?.transcript_path;
	assert.ok(transcriptPath, "delegate evidence records the transcript");
	const scopedEvents = parseStream(readFileSync(join(sessionDir, transcriptPath), "utf8"));
	assertIsolatedInit(initOf(scopedEvents));
	assert.ok(!resultTextOf(scopedEvents).includes(CODEWORD), "CLAUDE.md in the working directory must not reach the session");
	assert.equal(existsSync(marker), false, "project and local hooks must not run");

	// (b) `bypass` has no --restricted to fall back on, so the explicit flags carry the whole isolation. The test adds
	// --include-hook-events (not available to a node) to see any hook, including one in the operator's user settings.
	const bypassConfig: WorkerConfig = { ...config, delegate: { ...config.delegate!, permission_posture: "bypass" } };
	const taskInput = { version: 2 as const, identity: { run_id: "live-sub", node_id: "sub", persona_name: "delegate", attempt_id: attemptId, instance_id: "a1-sub" },
		created_at: new Date().toISOString(), authoritative: true as const, brief: { task: "live", goal: "live" },
		assignment: { kind: "delegate" as const, sub_task: CODEWORD_PROMPT }, roster: [], input_hash: "0".repeat(64) };
	const artifactPathsFile = join(sessionDir, "bypass.delegate-artifacts.json");
	writeFileSync(artifactPathsFile, "{}\n");
	const context: NodeRunnerInvocationContext = {
		key: "a1-sub-bypass", inputKey: "a1-sub", taskInputPath: join(sessionDir, "a1-sub.input.json"), upstreamIndexPath: join(sessionDir, "upstream-index.json"),
		delegateInputs: { taskInput, upstreamIndex: undefined, predecessors: [], artifactPathsFile },
		predecessorsMap: {}, baseEnv: env,
		delegatePolicy: { permission_posture: "bypass", write_scope: { mode: "blocking", paths: [] } },
	};
	const invocation = claudeDelegateAdapter.buildInvocation(bypassConfig, context);
	assert.ok(!invocation.args.includes("--restricted"));
	assert.equal("ANTHROPIC_API_KEY" in invocation.env, false, "the node environment must not carry the API key");
	const args = [...invocation.args.slice(0, -2), "--include-hook-events", "--", CODEWORD_PROMPT];
	const bypass = spawnSync(invocation.command, args, { cwd, env: invocation.env, timeout: 120_000, encoding: "utf8" });
	assert.equal(bypass.status, 0, bypass.stderr);
	const bypassEvents = parseStream(bypass.stdout);
	assertIsolatedInit(initOf(bypassEvents));
	assert.ok(!resultTextOf(bypassEvents).includes(CODEWORD), "CLAUDE.md in the working directory must not reach a bypass session");
	assert.deepEqual(bypassEvents.filter(event => typeof event.subtype === "string" && event.subtype.startsWith("hook_")), [], "no hook, project or user level, may run");
	assert.equal(existsSync(marker), false, "project and local hooks must not run under bypass");
});
