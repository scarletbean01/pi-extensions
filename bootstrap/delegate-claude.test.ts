import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	checkClaudePreflight,
	CLAUDE_DELEGATE_CAPABILITIES,
	claudeDelegateAdapter,
} from "./delegate-claude.ts";
import { openDelegateTranscript, supportsDelegateTranscripts } from "./delegate-transcript.ts";
import type { DelegateInputs } from "./delegate-inputs.ts";
import type { NodeRunnerInvocationContext, NodeRunnerProcessOutcome } from "./node-runner-contract.ts";
import type { WorkerConfig } from "./session-store.ts";

function makeTempDir(t: test.TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "claude-adapter-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function makeConfig(dir: string, overrides: Partial<WorkerConfig> = {}): WorkerConfig {
	return {
		version: 12,
		task_id: "run-1",
		node_id: "impl",
		instance_id: "a1-impl",
		attempt_id: "a1-impl-1",
		persona_name: "delegate",
		kind: "delegate",
		delegate: {
			harness: "claude",
			model: "claude-sonnet-5-5",
			effort: "medium",
			permission_posture: "scoped",
			revision: "fresh",
			inactivity_s: 600,
		},
		token: "tok-1",
		topology: "graph",
		session_dir: dir,
		project_cwd: dir,
		coms_dir: join(dir, "coms"),
		coms_project: "test",
		ready_timeout_ms: 3000,
		sub_task: "Implement feature",
		...overrides,
	};
}

function makeInputs(dir: string): DelegateInputs {
	const artifactPathsFile = join(dir, "a1-impl-1.delegate-artifacts.json");
	writeFileSync(artifactPathsFile, "{}\n");
	return {
		taskInput: {
			version: 2,
			identity: {
				run_id: "run-1",
				node_id: "impl",
				persona_name: "delegate",
				attempt_id: "a1-impl-1",
				instance_id: "a1-impl",
			},
			created_at: "2026-12-14T10:00:00.000Z",
			authoritative: true,
			brief: {
				task: "Run delegate task",
				goal: "Implement feature",
			},
			assignment: {
				kind: "delegate",
				sub_task: "Implement feature",
			},
			roster: [],
			input_hash: "0".repeat(64),
		},
		upstreamIndex: undefined,
		predecessors: [],
		artifactPathsFile,
	};
}

function makeContext(dir: string, overrides: Partial<NodeRunnerInvocationContext> = {}): NodeRunnerInvocationContext {
	return {
		key: "a1-impl-1",
		inputKey: "a1-impl",
		taskInputPath: join(dir, "a1-impl.input.json"),
		upstreamIndexPath: join(dir, "upstream-index.json"),
		delegateInputs: makeInputs(dir),
		predecessorsMap: {},
		baseEnv: {
			PATH: "/usr/bin:/bin",
			HOME: "/tmp/home",
			ANTHROPIC_API_KEY: "sk-ant-test-secret",
			GITHUB_TOKEN: "gh-secret",
			OPENAI_API_KEY: "sk-openai-secret",
			XDG_TEST_TOKEN: "xdg-secret",
			ARBITRARY_VALUE: "drop-me",
		},
		delegatePolicy: {
			permission_posture: "scoped",
			write_scope: { mode: "blocking", paths: [] },
		},
		...overrides,
	};
}

function makeOutcome(overrides: Partial<NodeRunnerProcessOutcome> = {}): NodeRunnerProcessOutcome {
	return {
		exitCode: 0,
		signal: null,
		startedAt: "2026-12-14T10:00:00.000Z",
		finishedAt: "2026-12-14T10:00:01.000Z",
		durationMs: 1000,
		pgKilled: false,
		stdoutBytes: 0,
		stderrBytes: 0,
		stdoutText: "",
		stderrText: "",
		survivingGroup: false,
		...overrides,
	};
}

const transcriptMeta = {
	transcript_path: "attempts/a1-impl-1/delegate.ndjson",
	transcript_sha256: "a".repeat(64),
};

test("claude adapter declares required static production capabilities", () => {
	assert.deepEqual(CLAUDE_DELEGATE_CAPABILITIES, {
		launch_mode: "headless_process",
		local_checkout_access: "exclusive_or_shared",
		loop_revision_mode: "resumable_session",
		steering_notes: true,
		direction_requests: false,
		token_telemetry: true,
		decision_verdicts: true,
		external_effects: "bounded_local",
		completion_channel: "stdout_stream",
		native_schema_output: true,
		direct_coms_handoff: true,
	});
	assert.equal(claudeDelegateAdapter.kind, "delegate");
	assert.equal(claudeDelegateAdapter.capabilities, CLAUDE_DELEGATE_CAPABILITIES);
});

test("claude preflight rejects missing executable, unsupported version, and missing credentials without leaking secrets", () => {
	const missingBin = checkClaudePreflight({
		env: { ANTHROPIC_API_KEY: "sk-ant-do-not-print" },
		binaryPath: undefined,
		versionOutput: undefined,
	});
	assert.equal(missingBin.ok, false);
	if (!missingBin.ok) {
		assert.equal(missingBin.errorClass, "configuration");
		assert.match(missingBin.reason, /not found/i);
		assert.doesNotMatch(missingBin.reason, /sk-ant-do-not-print/);
	}

	const oldVersion = checkClaudePreflight({
		env: { ANTHROPIC_API_KEY: "sk-ant-do-not-print" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.339 (Claude Code)",
	});
	assert.equal(oldVersion.ok, false);
	if (!oldVersion.ok) {
		assert.equal(oldVersion.errorClass, "configuration");
		assert.match(oldVersion.reason, /2\.1\.340/);
		assert.doesNotMatch(oldVersion.reason, /sk-ant-do-not-print/);
	}

	const minVersion = checkClaudePreflight({
		env: { ANTHROPIC_API_KEY: "sk-ant-valid" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.340 (Claude Code)",
	});
	assert.deepEqual(minVersion, { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.340" });

	const badVersion = checkClaudePreflight({
		env: { ANTHROPIC_API_KEY: "sk-ant-do-not-print" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "unknown",
	});
	assert.equal(badVersion.ok, false);
	if (!badVersion.ok) assert.equal(badVersion.errorClass, "configuration");

	const missingCreds = checkClaudePreflight({
		env: { ANTHROPIC_API_KEY: "" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.346 (Claude Code)",
	});
	assert.equal(missingCreds.ok, false);
	if (!missingCreds.ok) {
		assert.equal(missingCreds.errorClass, "configuration");
		assert.match(missingCreds.reason, /credential/i);
	}

	const okApiKey = checkClaudePreflight({
		env: { ANTHROPIC_API_KEY: "sk-ant-valid" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.346 (Claude Code)",
	});
	assert.deepEqual(okApiKey, { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.346" });

	const okBedrock = checkClaudePreflight({
		env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1", AWS_PROFILE: "dev" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.346 (Claude Code)",
	});
	assert.deepEqual(okBedrock, { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.346" });

	const okBedrockBearer = checkClaudePreflight({
		env: { CLAUDE_CODE_USE_BEDROCK: "true", AWS_BEARER_TOKEN_BEDROCK: "bedrock-token" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.346 (Claude Code)",
	});
	assert.deepEqual(okBedrockBearer, { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.346" });

	const okBedrockDefaultChain = checkClaudePreflight({
		env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-west-2" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.346 (Claude Code)",
	});
	assert.deepEqual(okBedrockDefaultChain, { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.346" });

	const badBedrock = checkClaudePreflight({
		env: { CLAUDE_CODE_USE_BEDROCK: "1" },
		binaryPath: "/usr/bin/claude",
		versionOutput: "2.1.346 (Claude Code)",
	});
	assert.equal(badBedrock.ok, false);
	if (!badBedrock.ok) assert.equal(badBedrock.errorClass, "configuration");
});

const providerEnvs = {
	"first-party API key": { env: {}, expect: { ANTHROPIC_API_KEY: "sk-ant-test-secret" } },
	Bedrock: { env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1", AWS_PROFILE: "example" }, expect: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" } },
	Vertex: { env: { CLAUDE_CODE_USE_VERTEX: "1", ANTHROPIC_VERTEX_PROJECT_ID: "proj", CLOUD_ML_REGION: "us-east5" }, expect: { CLAUDE_CODE_USE_VERTEX: "1", CLOUD_ML_REGION: "us-east5" } },
	Foundry: { env: { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_RESOURCE: "res" }, expect: { CLAUDE_CODE_USE_FOUNDRY: "1", ANTHROPIC_FOUNDRY_RESOURCE: "res" } },
} as const;

for (const [label, { env, expect }] of Object.entries(providerEnvs)) {
	test(`an explicit api_key Claude delegate launches exactly like one with no auth setting (${label})`, t => {
		const dir = makeTempDir(t);
		const baseEnv = { ...makeContext(dir).baseEnv, ...env };
		const withoutAuth = claudeDelegateAdapter.buildInvocation(makeConfig(dir), makeContext(dir, { baseEnv }));
		const base = makeConfig(dir);
		const withApiKey = claudeDelegateAdapter.buildInvocation(
			makeConfig(dir, { delegate: { ...base.delegate!, auth: "api_key" } }),
			makeContext(dir, { baseEnv }),
		);
		assert.deepEqual(withApiKey, withoutAuth);
		assert.ok(withApiKey.args.includes("--bare"));
		for (const [name, value] of Object.entries(expect)) assert.equal(withApiKey.env[name], value);
		assert.equal(checkClaudePreflight({ env: baseEnv, binaryPath: "/usr/bin/claude", versionOutput: "2.1.353 (Claude Code)" }).ok, true);
	});
}

test("claude adapter refuses an explicit subscription delegate until it is runnable", t => {
	const dir = makeTempDir(t);
	const base = makeConfig(dir);
	const config = makeConfig(dir, { delegate: { ...base.delegate!, auth: "subscription" } });
	assert.throws(() => claudeDelegateAdapter.validateConfig(config), /\[configuration\].*subscription.*not runnable yet/);
	assert.throws(() => claudeDelegateAdapter.buildInvocation(config, makeContext(dir)), /\[configuration\].*subscription.*not runnable yet/);
});

test("claude invocation maps scoped read-only, scoped workspace-write, bypass, resume, and scrubbed env", t => {
	const dir = makeTempDir(t);

	// Scoped read-only
	const roInv = claudeDelegateAdapter.buildInvocation(makeConfig(dir), makeContext(dir));
	assert.equal(roInv.command, "claude");
	assert.equal(roInv.stdin, "ignore");
	assert.equal(roInv.captureLimitBytes, 0);
	assert.ok(roInv.args.includes("-p"));
	assert.ok(roInv.args.includes("--bare"));
	assert.ok(roInv.args.includes("--verbose"));
	assert.ok(roInv.args.includes("--restricted"));
	assert.ok(roInv.args.includes("--strict-mcp-config"));
	assert.ok(roInv.args.includes("--no-session-persistence"));
	assert.equal(roInv.args[roInv.args.indexOf("--output-format") + 1], "stream-json");
	assert.equal(roInv.args[roInv.args.indexOf("--permission-mode") + 1], "dontAsk");
	assert.equal(roInv.args[roInv.args.indexOf("--permission-prompts") + 1], "none");
	assert.equal(roInv.args[roInv.args.indexOf("--system-prompt-snapshot") + 1], "on");
	assert.equal(roInv.args[roInv.args.indexOf("--tools") + 1], "Read,Grep,Glob");
	assert.equal(roInv.args[roInv.args.indexOf("--add-dir") + 1], dir);
	assert.equal(roInv.args[roInv.args.indexOf("--model") + 1], "claude-sonnet-5-5");
	assert.equal(roInv.args[roInv.args.indexOf("--effort") + 1], "medium");
	assert.equal(roInv.args[roInv.args.length - 2], "--");
	const userPrompt = roInv.args[roInv.args.length - 1];
	const sysPrompt = roInv.args[roInv.args.indexOf("--system-prompt") + 1];
	assert.ok(userPrompt.includes(join(dir, "a1-impl.input.json")));
	// N2: brief lives once in --system-prompt and is not duplicated in user prompt.
	assert.ok(sysPrompt.includes("## Authoritative assignment instructions"));
	assert.ok(!userPrompt.includes("## Authoritative assignment instructions"));
	// Env scrubbing
	assert.equal(roInv.env.ANTHROPIC_API_KEY, "sk-ant-test-secret");
	assert.equal(roInv.env.GIT_TERMINAL_PROMPT, "0");
	assert.equal(roInv.env.GITHUB_TOKEN, undefined);
	assert.equal(roInv.env.OPENAI_API_KEY, undefined);
	assert.equal(roInv.env.XDG_TEST_TOKEN, undefined);
	assert.equal(roInv.env.ARBITRARY_VALUE, undefined);

	// Scoped workspace-write
	const rwInv = claudeDelegateAdapter.buildInvocation(makeConfig(dir), makeContext(dir, {
		delegatePolicy: { permission_posture: "scoped", write_scope: { mode: "blocking", paths: ["src/index.ts"] } },
	}));
	assert.ok(rwInv.args.includes("--restricted"));
	assert.equal(rwInv.args[rwInv.args.indexOf("--permission-mode") + 1], "acceptEdits");
	assert.equal(rwInv.args[rwInv.args.indexOf("--tools") + 1], "Read,Grep,Glob,Edit,Write");

	// Bypass
	const bypassConfig = makeConfig(dir, {
		delegate: { harness: "claude", permission_posture: "bypass", revision: "fresh", inactivity_s: 600 },
	});
	const cloudBaseEnv = {
		PATH: "/usr/bin:/bin",
		HOME: "/tmp/home",
		ANTHROPIC_API_KEY: "sk-ant-test-secret",
		AWS_ACCESS_KEY_ID: "aws-key",
		AWS_SECRET_ACCESS_KEY: "aws-secret",
		GOOGLE_APPLICATION_CREDENTIALS: "/tmp/gcp.json",
		ANTHROPIC_FOUNDRY_API_KEY: "foundry-secret",
	};
	const bypassInv = claudeDelegateAdapter.buildInvocation(bypassConfig, makeContext(dir, {
		baseEnv: cloudBaseEnv,
		delegatePolicy: { permission_posture: "bypass", write_scope: { mode: "blocking", paths: ["src/index.ts"] } },
	}));
	assert.ok(bypassInv.args.includes("--dangerously-skip-permissions"));
	assert.ok(!bypassInv.args.includes("--restricted"));
	assert.equal(bypassInv.env.ANTHROPIC_API_KEY, "sk-ant-test-secret");
	assert.equal(bypassInv.env.AWS_ACCESS_KEY_ID, undefined);
	assert.equal(bypassInv.env.AWS_SECRET_ACCESS_KEY, undefined);
	assert.equal(bypassInv.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
	assert.equal(bypassInv.env.ANTHROPIC_FOUNDRY_API_KEY, undefined);

	// Bedrock-scoped env copies only Bedrock vars (including AWS_BEARER_TOKEN_BEDROCK)
	const bedrockInv = claudeDelegateAdapter.buildInvocation(makeConfig(dir), makeContext(dir, {
		baseEnv: {
			...cloudBaseEnv,
			CLAUDE_CODE_USE_BEDROCK: "1",
			AWS_REGION: "us-east-1",
			AWS_BEARER_TOKEN_BEDROCK: "bedrock-tok",
		},
	}));
	assert.equal(bedrockInv.env.CLAUDE_CODE_USE_BEDROCK, "1");
	assert.equal(bedrockInv.env.AWS_REGION, "us-east-1");
	assert.equal(bedrockInv.env.AWS_BEARER_TOKEN_BEDROCK, "bedrock-tok");
	assert.equal(bedrockInv.env.ANTHROPIC_API_KEY, undefined);
	assert.equal(bedrockInv.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
	assert.equal(bedrockInv.env.ANTHROPIC_FOUNDRY_API_KEY, undefined);

	// Resume pins recorded system prompt and omits --no-session-persistence
	const resumeConfig = makeConfig(dir, {
		delegate: { harness: "claude", permission_posture: "scoped", revision: "resume", inactivity_s: 600 },
	});
	const resumeInv = claudeDelegateAdapter.buildInvocation(resumeConfig, makeContext(dir, {
		delegateResume: { session_id: "sess-123", system_prompt: "PINNED SYSTEM PROMPT" },
	}));
	assert.equal(resumeInv.args[resumeInv.args.indexOf("--resume") + 1], "sess-123");
	assert.equal(resumeInv.args[resumeInv.args.indexOf("--system-prompt") + 1], "PINNED SYSTEM PROMPT");
	assert.equal(resumeInv.systemPrompt, "PINNED SYSTEM PROMPT");
	assert.equal(resumeInv.args[resumeInv.args.indexOf("--system-prompt-snapshot") + 1], "on");
	assert.ok(!resumeInv.args.includes("--no-session-persistence"));
});

test("claude adapter rejects raw args and enforces strict extra_flags allowlist", t => {
	const dir = makeTempDir(t);
	assert.throws(() => claudeDelegateAdapter.validateConfig(makeConfig(dir, {
		delegate: { harness: "claude", permission_posture: "scoped", revision: "fresh", inactivity_s: 600, args: ["--bad"] },
	})), /args/i);
	const disallowed = [
		// Previous posture-widening flags
		["--dangerously-skip-permissions"],
		["--allow-dangerously-skip-permissions"],
		["--tools", "Bash,Read"],
		["--tools=Bash,Read"],
		["--allowedTools", "Bash"],
		["--allowed-tools=Bash"],
		["--permission-mode", "auto"],
		["--permission-mode=bypassPermissions"],
		["--permission-prompts", "host"],
		["--settings", "{}"],
		["--settings=/tmp/s.json"],
		["--setting-sources", "user"],
		["--mcp-config", "/tmp/mcp.json"],
		["--plugin-dir", "/tmp/p"],
		["--plugin-url", "https://example.invalid/p.zip"],
		["--restricted"],
		["--bare"],
		["--add-dir", "/tmp"],
		["--chrome"],
		// R2 execution/locality/session escape flags
		["--environment", "cloud-env-1"],
		["--environment=cloud-env-1"],
		["-w"],
		["--worktree"],
		["--worktree=wt-1"],
		["--agent", "admin"],
		["--agent=admin"],
		["--agents", "{}"],
		["--remote-control"],
		["-r", "other-session"],
		["--resume", "other-session"],
		["--resume=other-session"],
		["-c"],
		["--continue"],
		["--session-id", "sess-override"],
		["--session-id=sess-override"],
		["--fork-session"],
		["--teleport"],
		["--from-pr", "123"],
		["--file", "https://example.invalid/f.txt"],
		// Equals forms, missing values, positional args, option terminator, unknowns
		["--max-turns=5"],
		["--max-turns"],
		["--max-turns", "-1"],
		["--max-budget-usd=1.0"],
		["--fallback-model=claude-haiku-5-5"],
		["--disallowedTools=Bash"],
		["--append-system-prompt=note"],
		["--append-system-prompt"],
		["--append-system-prompt", "--"],
		["--exclude-dynamic-system-prompt-sections", "extra-positional"],
		["positional-value"],
		["--"],
		["--unknown-flag"],
	];
	for (const posture of ["scoped", "bypass"] as const) {
		for (const flags of disallowed) {
			assert.throws(() => claudeDelegateAdapter.validateConfig(makeConfig(dir, {
				delegate: { harness: "claude", permission_posture: posture, revision: "fresh", inactivity_s: 600, extra_flags: flags },
			})), /extra_flag|option terminator/i, `expected ${posture} rejection for ${flags.join(" ")}`);
		}
	}

	// Safe allowlisted flags pass and are forwarded between --system-prompt and -- <prompt>.
	const safeFlags = [
		"--append-system-prompt", "- Keep output concise",
		"--max-turns", "8",
		"--max-budget-usd", "2.5",
		"--fallback-model", "claude-haiku-5-5",
		"--disallowedTools", "WebSearch",
		"--exclude-dynamic-system-prompt-sections",
	];
	const safeConfig = makeConfig(dir, {
		delegate: { harness: "claude", permission_posture: "scoped", revision: "fresh", inactivity_s: 600, extra_flags: safeFlags },
	});
	assert.doesNotThrow(() => claudeDelegateAdapter.validateConfig(safeConfig));
	const inv = claudeDelegateAdapter.buildInvocation(safeConfig, makeContext(dir));
	const sysIdx = inv.args.indexOf("--system-prompt");
	const sepIdx = inv.args.lastIndexOf("--");
	assert.deepEqual(inv.args.slice(sysIdx + 2, sepIdx), safeFlags);
});

test("claude stream parser fixture: success normalizes uncached input, cached, cache-write, output, and prefers primary model", t => {
	const dir = makeTempDir(t);
	const stream = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	const events = [
		{ type: "system", subtype: "init", session_id: "sess-ok", claude_code_version: "2.1.346", model: "claude-opus-5-5" },
		{ type: "assistant", session_id: "sess-ok", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } },
		{
			type: "result",
			subtype: "success",
			is_error: false,
			session_id: "sess-ok",
			result: "Implemented feature cleanly.",
			// Auxiliary Haiku model listed first must not override primary Opus assistant model.
			modelUsage: {
				"claude-haiku-5-5": { inputTokens: 10, outputTokens: 5 },
				"claude-opus-5-5": { inputTokens: 120, outputTokens: 55 },
			},
			usage: {
				input_tokens: 120,
				cache_read_input_tokens: 400,
				cache_creation_input_tokens: 80,
				output_tokens: 55,
			},
		},
	];
	for (const ev of events) assert.equal(stream.onLine(JSON.stringify(ev)), true);
	const out = stream.finish(makeOutcome(), transcriptMeta);
	assert.equal(out.result.status, "success");
	assert.equal(out.result.summary, "Implemented feature cleanly.");
	assert.equal(out.delegateEvidence?.error_class, null);
	assert.equal(out.delegateEvidence?.session_id, "sess-ok");
	assert.equal(out.delegateEvidence?.cli_version, "2.1.346");
	assert.deepEqual(out.delegateEvidence?.usage, {
		input_tokens: 120,
		cached_input_tokens: 400,
		cache_write_tokens: 80,
		output_tokens: 55,
		model: "claude-opus-5-5",
		model_source: "reported",
	});

	// When only modelUsage exists, pick highest total token model deterministically.
	const usageOnly = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	usageOnly.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "ok",
		modelUsage: {
			"claude-haiku-5-5": { inputTokens: 5, outputTokens: 5 },
			"claude-opus-5-5": { inputTokens: 500, outputTokens: 100 },
		},
	}));
	assert.equal(usageOnly.finish(makeOutcome(), transcriptMeta).delegateEvidence?.usage.model, "claude-opus-5-5");
});

test("claude stream parser fixture: unknown usage fields are null and missing model falls back to configured", t => {
	const dir = makeTempDir(t);
	const stream = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	assert.equal(stream.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		session_id: "sess-partial",
		result: "Completed.",
		usage: { input_tokens: 10 },
	})), true);
	const out = stream.finish(makeOutcome(), transcriptMeta);
	assert.equal(out.result.status, "success");
	assert.deepEqual(out.delegateEvidence?.usage, {
		input_tokens: 10,
		cached_input_tokens: null,
		cache_write_tokens: null,
		output_tokens: null,
		model: "claude-sonnet-5-5",
		model_source: "configured",
	});
});

test("claude stream parser fixture: recorded v2.1.346 error-flag-on-success missing credential is authentication failure", t => {
	const dir = makeTempDir(t);
	const stream = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	// Exact shape captured from local /usr/bin/claude v2.1.346 missing-auth probe.
	const events = [
		{ type: "system", subtype: "init", session_id: "7da527b4-b290-422b-a3c5-eab503c569a9", model: "claude-sonnet-5-5", claude_code_version: "2.1.346" },
		{ type: "assistant", session_id: "7da527b4-b290-422b-a3c5-eab503c569a9", message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] }, error: "authentication_failed", is_api_error_message: true, api_error: "no_credential" },
		{ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", api_error: "no_credential", api_error_status: null, result: "Not logged in · Please run /login", session_id: "7da527b4-b290-422b-a3c5-eab503c569a9", usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }, modelUsage: {} },
	];
	for (const ev of events) stream.onLine(JSON.stringify(ev));
	const out = stream.finish(makeOutcome({ exitCode: 1 }), transcriptMeta);
	assert.equal(out.result.status, "failure");
	assert.equal(out.delegateEvidence?.error_class, "authentication");
	assert.equal(out.delegateEvidence?.session_id, "7da527b4-b290-422b-a3c5-eab503c569a9");
	assert.equal(out.delegateEvidence?.cli_version, "2.1.346");
	assert.equal(out.delegateEvidence?.usage.model, "claude-sonnet-5-5");
});

test("claude stream parser fixture: failed turn on exit 0, rate limit, and network error", t => {
	const dir = makeTempDir(t);

	const failedTurn = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	failedTurn.onLine(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "Turn failed" }));
	const ftOut = failedTurn.finish(makeOutcome({ exitCode: 0 }), transcriptMeta);
	assert.equal(ftOut.result.status, "failure");
	assert.equal(ftOut.delegateEvidence?.error_class, "protocol");

	const rateLimit = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	rateLimit.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "Too many requests" }));
	const rlOut = rateLimit.finish(makeOutcome({ exitCode: 1 }), transcriptMeta);
	assert.equal(rlOut.result.status, "failure");
	assert.equal(rlOut.delegateEvidence?.error_class, "rate-limit");

	const network = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	network.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error: "connection_error", result: "Connection reset" }));
	const nwOut = network.finish(makeOutcome({ exitCode: 1 }), transcriptMeta);
	assert.equal(nwOut.result.status, "failure");
	assert.equal(nwOut.delegateEvidence?.error_class, "network");
});

test("claude decision node uses native --json-schema and rejects prose-only or invalid verdicts", t => {
	const dir = makeTempDir(t);
	const decisionConfig = makeConfig(dir, {
		instance_id: "a1-review",
		node_id: "review",
		review_plan: {
			version: 1,
			loops: [{
				id: "loop-1",
				target: "a1-build",
				reviewer: "a1-review",
				field: "verdict",
				approve: "approve",
				reject: "reject",
				on_reject: "a1-build",
				max_revisions: 2,
				members: ["a1-build", "a1-review"],
				resume_mode: "clean_slate",
			}],
		},
	});
	const inv = claudeDelegateAdapter.buildInvocation(decisionConfig, makeContext(dir));
	const schemaIdx = inv.args.indexOf("--json-schema");
	assert.ok(schemaIdx > -1, "decision node must pass --json-schema");
	const schema = JSON.parse(inv.args[schemaIdx + 1]) as { properties: Record<string, { enum?: string[] }> };
	assert.deepEqual(schema.properties.verdict.enum, ["approve", "reject"]);

	// Valid structured verdict succeeds
	const ok = claudeDelegateAdapter.openEventStream!(decisionConfig);
	ok.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "Ignored prose",
		structured_output: { verdict: "reject", summary: "Needs fixes" },
	}));
	const okOut = ok.finish(makeOutcome(), transcriptMeta);
	assert.equal(okOut.result.status, "success");
	assert.deepEqual(okOut.result.outputs, { verdict: "reject" });
	assert.equal(okOut.result.summary, "Needs fixes");

	// Prose-only verdict fails closed (never guessed!)
	const proseOnly = claudeDelegateAdapter.openEventStream!(decisionConfig);
	proseOnly.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "{\"verdict\":\"approve\"}",
	}));
	const proseOut = proseOnly.finish(makeOutcome(), transcriptMeta);
	assert.equal(proseOut.result.status, "failure");
	assert.equal(proseOut.delegateEvidence?.error_class, "protocol");
	assert.equal(proseOut.result.outputs, undefined);

	// Invalid enum verdict fails closed
	const invalid = claudeDelegateAdapter.openEventStream!(decisionConfig);
	invalid.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		structured_output: { verdict: "maybe", summary: "Not sure" },
	}));
	const invalidOut = invalid.finish(makeOutcome(), transcriptMeta);
	assert.equal(invalidOut.result.status, "failure");
	assert.equal(invalidOut.delegateEvidence?.error_class, "protocol");
	assert.equal(invalidOut.result.outputs, undefined);
});

test("claude stream parser rejects malformed JSON, trailing events after result, and handles timeouts/spawn errors", t => {
	const dir = makeTempDir(t);

	const badJson = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	assert.equal(badJson.onLine("{not json"), false);
	assert.equal(badJson.finish(makeOutcome(), transcriptMeta).delegateEvidence?.error_class, "protocol");

	const trailing = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	assert.equal(trailing.onLine(JSON.stringify({ type: "result", subtype: "success", result: "ok" })), true);
	assert.equal(trailing.onLine(JSON.stringify({ type: "assistant", message: { content: [] } })), false);
	assert.equal(trailing.finish(makeOutcome(), transcriptMeta).delegateEvidence?.error_class, "protocol");

	const stall = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	assert.equal(stall.finish(makeOutcome({ timeout: { cause: "inactivity", reason: "stalled" } }), transcriptMeta).delegateEvidence?.error_class, "stall");

	const deadline = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	assert.equal(deadline.finish(makeOutcome({ timeout: { cause: "deadline", reason: "deadline" } }), transcriptMeta).delegateEvidence?.error_class, "deadline");

	const spawnErr = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	assert.equal(spawnErr.finish(makeOutcome({ spawnError: "Harness executable not found: claude" }), transcriptMeta).delegateEvidence?.error_class, "configuration");
});

test("claude stream parser fails closed on non-zero exit with clean success terminal (M2) and structured-output retry exhaustion", t => {
	const dir = makeTempDir(t);

	const nonZeroSuccess = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	nonZeroSuccess.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" }));
	const nzOut = nonZeroSuccess.finish(makeOutcome({ exitCode: 1 }), transcriptMeta);
	assert.equal(nzOut.result.status, "failure");
	assert.equal(nzOut.delegateEvidence?.error_class, "protocol");
	assert.match(nzOut.result.summary, /non-zero status 1/i);

	const retryExhausted = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	retryExhausted.onLine(JSON.stringify({ type: "result", subtype: "error_max_structured_output_retries", is_error: true, result: "Failed to match schema" }));
	const reOut = retryExhausted.finish(makeOutcome({ exitCode: 1 }), transcriptMeta);
	assert.equal(reOut.result.status, "failure");
	assert.equal(reOut.delegateEvidence?.error_class, "protocol");
});

test("claude native schema includes unconstrained required_fields (M1) and require_artifacts (L1)", t => {
	const dir = makeTempDir(t);
	const outFile = join(dir, "report.txt");
	writeFileSync(outFile, "hello\n");

	// Output contract with unconstrained required_fields: ["findings"]
	const contractConfig = makeConfig(dir, {
		output_contract: { required_fields: ["findings"] },
	});
	const contractInv = claudeDelegateAdapter.buildInvocation(contractConfig, makeContext(dir));
	const contractSchemaIdx = contractInv.args.indexOf("--json-schema");
	assert.ok(contractSchemaIdx > -1);
	const contractSchema = JSON.parse(contractInv.args[contractSchemaIdx + 1]) as {
		properties: Record<string, unknown>;
		required: string[];
		additionalProperties: boolean;
	};
	assert.deepEqual(contractSchema.properties.findings, {});
	assert.ok(contractSchema.required.includes("findings"));
	assert.equal(contractSchema.additionalProperties, false);

	const contractStream = claudeDelegateAdapter.openEventStream!(contractConfig);
	contractStream.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		structured_output: { summary: "Reviewed", findings: [{ id: 1, msg: "ok" }] },
	}));
	const contractOut = contractStream.finish(makeOutcome(), transcriptMeta);
	assert.equal(contractOut.result.status, "success");
	assert.deepEqual(contractOut.result.outputs, { findings: [{ id: 1, msg: "ok" }] });

	// Decision schema with unconstrained required_fields: ["findings"]
	const decisionConfig = makeConfig(dir, {
		instance_id: "a1-review",
		node_id: "review",
		output_contract: { required_fields: ["findings"] },
		review_plan: {
			version: 1,
			loops: [{
				id: "loop-1",
				target: "a1-build",
				reviewer: "a1-review",
				field: "verdict",
				approve: "approve",
				reject: "reject",
				on_reject: "a1-build",
				max_revisions: 2,
				members: ["a1-build", "a1-review"],
				resume_mode: "clean_slate",
			}],
		},
	});
	const decisionInv = claudeDelegateAdapter.buildInvocation(decisionConfig, makeContext(dir));
	const decisionSchema = JSON.parse(decisionInv.args[decisionInv.args.indexOf("--json-schema") + 1]) as {
		properties: Record<string, unknown>;
		required: string[];
	};
	assert.deepEqual(decisionSchema.properties.findings, {});
	assert.ok(decisionSchema.required.includes("findings"));
	assert.ok(decisionSchema.required.includes("verdict"));

	// Output contract with require_artifacts: true
	const artifactConfig = makeConfig(dir, {
		output_contract: { require_artifacts: true },
	});
	const artifactInv = claudeDelegateAdapter.buildInvocation(artifactConfig, makeContext(dir));
	const artifactSchema = JSON.parse(artifactInv.args[artifactInv.args.indexOf("--json-schema") + 1]) as {
		properties: Record<string, { type?: string; minItems?: number }>;
		required: string[];
	};
	assert.equal(artifactSchema.properties.artifacts.type, "array");
	assert.equal(artifactSchema.properties.artifacts.minItems, 1);
	assert.ok(artifactSchema.required.includes("artifacts"));

	const artifactStream = claudeDelegateAdapter.openEventStream!(artifactConfig);
	artifactStream.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		structured_output: {
			summary: "Wrote report",
			artifacts: [{ type: "file", path: "report.txt", action: "created", description: "output" }],
		},
	}));
	const artifactOut = artifactStream.finish(makeOutcome(), transcriptMeta);
	assert.equal(artifactOut.result.status, "success");
	assert.equal(artifactOut.result.artifacts?.length, 1);
	assert.equal(artifactOut.result.artifacts?.[0].path, "report.txt");
});

test("claude required_artifact_paths omits artifacts schema and preserves discovered files over partial model list (R1)", t => {
	const dir = makeTempDir(t);
	writeFileSync(join(dir, "out.txt"), "required output\n");
	writeFileSync(join(dir, "notes.md"), "extra notes\n");

	const reqPathConfig = makeConfig(dir, {
		output_contract: { required_artifact_paths: ["out.txt"] },
	});
	const inv = claudeDelegateAdapter.buildInvocation(reqPathConfig, makeContext(dir));
	const schema = JSON.parse(inv.args[inv.args.indexOf("--json-schema") + 1]) as {
		properties: Record<string, unknown>;
		required: string[];
	};
	assert.equal("artifacts" in schema.properties, false, "artifacts schema must not be added when required_artifact_paths is set");
	assert.equal(schema.required.includes("artifacts"), false);

	// Even when structured_output declares only notes.md, discovered out.txt is preserved and required check succeeds.
	const partialStream = claudeDelegateAdapter.openEventStream!(reqPathConfig);
	partialStream.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		structured_output: {
			summary: "Wrote outputs",
			artifacts: [{ type: "file", path: "notes.md", action: "created" }],
		},
	}));
	const partialOut = partialStream.finish(makeOutcome(), transcriptMeta);
	assert.equal(partialOut.result.status, "success");
	assert.deepEqual(
		partialOut.result.artifacts?.map(a => a.path).sort(),
		["notes.md", "out.txt"],
	);

	// Duplicate path keeps filesystem-discovered entry without duplicating.
	const conflictStream = claudeDelegateAdapter.openEventStream!(reqPathConfig);
	conflictStream.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		structured_output: {
			summary: "Wrote outputs",
			artifacts: [
				{ type: "note", path: "out.txt", description: "model override" },
				{ type: "file", path: "notes.md", action: "created" },
			],
		},
	}));
	const conflictOut = conflictStream.finish(makeOutcome(), transcriptMeta);
	assert.equal(conflictOut.result.status, "success");
	const outEntries = (conflictOut.result.artifacts ?? []).filter(a => a.path === "out.txt");
	assert.equal(outEntries.length, 1);
	assert.equal(outEntries[0].type, "file");
	assert.equal(outEntries[0].action, "created");
});

test("bounded transcript framing keeps full NDJSON on disk while failing closed on oversized or truncated lines", t => {
	if (!supportsDelegateTranscripts()) {
		t.skip("Linux /proc/self/fd unavailable");
		return;
	}
	const dir = makeTempDir(t);

	// Oversized line exceeds parser bound but full raw transcript is persisted and hashed.
	const stream = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	const tx = openDelegateTranscript(dir, "a1-impl-1", stream, { maxLineBytes: 64 });
	const bigLine = JSON.stringify({ type: "result", subtype: "success", result: "x".repeat(200) }) + "\n";
	tx.append(Buffer.from(bigLine));
	const meta = tx.finish();
	assert.equal(readFileSync(join(dir, meta.transcript_path), "utf8"), bigLine);
	assert.equal(meta.transcript_sha256, createHash("sha256").update(bigLine).digest("hex"));
	const bigOut = stream.finish(makeOutcome(), meta);
	assert.equal(bigOut.result.status, "failure");
	assert.equal(bigOut.delegateEvidence?.error_class, "protocol");

	// Truncated final line without trailing newline fails closed.
	const truncStream = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	const truncTx = openDelegateTranscript(dir, "a1-impl-2", truncStream);
	truncTx.append(Buffer.from("{\"type\":\"result\",\"subtype\":\"success\""));
	const truncMeta = truncTx.finish();
	const truncOut = truncStream.finish(makeOutcome(), truncMeta);
	assert.equal(truncOut.result.status, "failure");
	assert.equal(truncOut.delegateEvidence?.error_class, "protocol");
});

test("claude invocation delivers pinned factory knowledge index path without bootstrap_read_input", t => {
	const dir = makeTempDir(t);
	const cfg = makeConfig(dir, {
		factory_knowledge: {
			version: 1,
			digest: "a".repeat(64),
			topic_ids: ["arch", "api"],
			topics: [
				{ id: "arch", path: "arch.md", sha256: "b".repeat(64), bytes: 12 },
				{ id: "api", path: "api.md", sha256: "c".repeat(64), bytes: 10 },
			],
		},
	});
	const inv = claudeDelegateAdapter.buildInvocation(cfg, makeContext(dir));
	const expectedIndex = join(dir, "factory-knowledge", "index.json");
	const sysPrompt = inv.args[inv.args.indexOf("--system-prompt") + 1]!;
	const userPrompt = inv.args[inv.args.length - 1]!;
	assert.doesNotMatch(sysPrompt, /bootstrap_read_input/);
	assert.doesNotMatch(userPrompt, /bootstrap_read_input/);
	assert.doesNotMatch(sysPrompt, /\.pi\/factory-knowledge/);
	assert.doesNotMatch(userPrompt, /\.pi\/factory-knowledge/);
	assert.ok(sysPrompt.includes(expectedIndex));
	assert.ok(userPrompt.includes(`Factory knowledge index: ${expectedIndex}`));
});
