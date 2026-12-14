import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	checkClaudePreflight,
	CLAUDE_DELEGATE_CAPABILITIES,
	claudeDelegateAdapter,
} from "./delegate-claude.ts";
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
		versionOutput: "2.0.99 (Claude Code)",
	});
	assert.equal(oldVersion.ok, false);
	if (!oldVersion.ok) {
		assert.equal(oldVersion.errorClass, "configuration");
		assert.match(oldVersion.reason, /version/i);
		assert.doesNotMatch(oldVersion.reason, /sk-ant-do-not-print/);
	}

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
	assert.ok(roInv.args[roInv.args.length - 1].includes(join(dir, "a1-impl.input.json")));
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
	const bypassInv = claudeDelegateAdapter.buildInvocation(bypassConfig, makeContext(dir, {
		delegatePolicy: { permission_posture: "bypass", write_scope: { mode: "blocking", paths: ["src/index.ts"] } },
	}));
	assert.ok(bypassInv.args.includes("--dangerously-skip-permissions"));
	assert.ok(!bypassInv.args.includes("--restricted"));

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

test("claude adapter rejects raw args and scoped extra_flags trying to bypass permissions", t => {
	const dir = makeTempDir(t);
	assert.throws(() => claudeDelegateAdapter.validateConfig(makeConfig(dir, {
		delegate: { harness: "claude", permission_posture: "scoped", revision: "fresh", inactivity_s: 600, args: ["--bad"] },
	})), /args/i);
	assert.throws(() => claudeDelegateAdapter.validateConfig(makeConfig(dir, {
		delegate: { harness: "claude", permission_posture: "scoped", revision: "fresh", inactivity_s: 600, extra_flags: ["--dangerously-skip-permissions"] },
	})), /permission/i);
});

test("claude stream parser fixture: success normalizes uncached input, cached, cache-write, output, and model", t => {
	const dir = makeTempDir(t);
	const stream = claudeDelegateAdapter.openEventStream!(makeConfig(dir));
	const events = [
		{ type: "system", subtype: "init", session_id: "sess-ok", claude_code_version: "2.1.346", model: "claude-sonnet-5-5" },
		{ type: "assistant", session_id: "sess-ok", message: { model: "claude-sonnet-5-5", content: [{ type: "text", text: "Done." }] } },
		{
			type: "result",
			subtype: "success",
			is_error: false,
			session_id: "sess-ok",
			result: "Implemented feature cleanly.",
			modelUsage: { "claude-sonnet-5-5-actual": { inputTokens: 120 } },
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
		model: "claude-sonnet-5-5-actual",
		model_source: "reported",
	});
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
