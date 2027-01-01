import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test, { mock } from "node:test";
import fs from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ANTIGRAVITY_DELEGATE_CAPABILITIES,
	antigravityDelegateAdapter,
	checkAntigravityPreflight,
	MIN_ANTIGRAVITY_VERSION,
	validateAntigravityExtraFlags,
} from "./delegate-antigravity.ts";
import {
	DELEGATE_HARNESS_CAPABILITIES,
	DELEGATE_HARNESS_REGISTRY,
	getDelegateHarnessEntry,
	probeDelegatePreflight,
} from "./delegate-adapters.ts";
import { normalizeDelegateConfig } from "./delegate-config.ts";
import { checkDelegateEvidence } from "./delegate-evidence.ts";
import type { WorkerConfig } from "./session-store.ts";

/** Real NDJSON captured from `agy` 1.6.1 (`--no-server --output-format stream-json --mode accept-edits --sandbox -p ...`). */
const REAL_SUCCESS_STREAM = [
	JSON.stringify({
		event: "init",
		conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3",
		init: { cwd: "/tmp/agy-probe", tools: ["view_file", "write_to_file", "run_command"], permission_mode: "request-review" },
	}),
	JSON.stringify({
		event: "step_update",
		step_update: { conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3", step_index: 0, state: "DONE", step_type: "user_input" },
	}),
	JSON.stringify({
		event: "step_update",
		step_update: { conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "OK" },
	}),
	JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3",
			step_index: 1,
			state: "DONE",
			step_type: "agent_response",
			text_delta: "\n",
			duration_seconds: 1.861666856,
			usage: { input_tokens: 21556, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 21560 },
		},
	}),
	JSON.stringify({
		event: "result",
		result: {
			conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3",
			status: "SUCCESS",
			response: "OK\n",
			duration_seconds: 1.903318449,
			num_turns: 1,
			usage: { input_tokens: 21556, output_tokens: 4, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 21560 },
		},
	}),
];

/** Real NDJSON captured from `agy` 1.6.1 invalid-model probe (`--model "definitely-nonexistent-model-xyz"`). */
const REAL_BAD_MODEL_STREAM = [
	JSON.stringify({
		event: "result",
		result: {
			conversation_id: "",
			status: "ERROR",
			response: "",
			error: 'invalid model selection (--model "definitely-nonexistent-model-xyz" --effort ""): model definitely-nonexistent-model-xyz is not recognized as a known model or custom model in settings',
			duration_seconds: 0,
			num_turns: 0,
			usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
			finished_reason: "error",
		},
	}),
];

/** Real NDJSON captured from `agy` 1.6.1 `--json-schema` reject run. */
const REAL_SCHEMA_REJECT_STREAM = [
	JSON.stringify({
		event: "result",
		result: {
			conversation_id: "942ba41b-212b-4ab8-9f77-e3bdd3b363ee",
			status: "SUCCESS",
			response: '{"summary":"needs fix","verdict":"reject"}\n',
			duration_seconds: 2.192412794,
			num_turns: 1,
			structured_output: { summary: "needs fix", verdict: "reject" },
			usage: { input_tokens: 21696, output_tokens: 74, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 21770 },
		},
	}),
];

/** Real NDJSON captured from `agy` 1.6.1 `--conversation` resume turn 2 showing `cache_read_tokens` excluded from `input_tokens`. */
const REAL_RESUME_STREAM = [
	JSON.stringify({
		event: "init",
		conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3",
		init: { cwd: "/tmp/agy-probe", tools: ["view_file"], permission_mode: "request-review" },
	}),
	JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3",
			step_index: 2,
			state: "DONE",
			step_type: "user_input",
		},
	}),
	JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3",
			step_index: 4,
			state: "DONE",
			step_type: "agent_response",
			text_delta: "\n",
			duration_seconds: 1.833211928,
			usage: { input_tokens: 573, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 21276, total_tokens: 578 },
		},
	}),
	JSON.stringify({
		event: "result",
		result: {
			conversation_id: "cd612e52-804f-4243-8f65-97bd1eda89b3",
			status: "SUCCESS",
			response: "OK2\n",
			duration_seconds: 18.704580367,
			num_turns: 2,
			usage: { input_tokens: 22129, output_tokens: 9, thinking_tokens: 0, cache_read_tokens: 21276, total_tokens: 22138 },
		},
	}),
];

/** Real NDJSON captured from `agy` 1.6.1 `--json-schema` run. */
const REAL_SCHEMA_STREAM = [
	JSON.stringify({
		event: "init",
		conversation_id: "604ede72-024a-4c38-af71-e876fdf9561a",
		init: {
			cwd: "/tmp/agy-probe",
			tools: ["view_file"],
			permission_mode: "request-review",
			json_schema: {
				type: "object",
				properties: { summary: { type: "string" }, verdict: { type: "string", enum: ["approve", "reject"] } },
				required: ["summary", "verdict"],
				additionalProperties: false,
			},
		},
	}),
	JSON.stringify({
		event: "step_update",
		step_update: {
			conversation_id: "604ede72-024a-4c38-af71-e876fdf9561a",
			step_index: 1,
			state: "DONE",
			step_type: "agent_response",
			text_delta: '{"summary":"all good","verdict":"approve"}\n',
			usage: { input_tokens: 21677, output_tokens: 72, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 21749 },
		},
	}),
	JSON.stringify({
		event: "result",
		result: {
			conversation_id: "604ede72-024a-4c38-af71-e876fdf9561a",
			status: "SUCCESS",
			response: '{"summary":"all good","verdict":"approve"}\n',
			duration_seconds: 1.830917166,
			num_turns: 1,
			structured_output: { summary: "all good", verdict: "approve" },
			usage: { input_tokens: 21677, output_tokens: 72, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 21749 },
		},
	}),
];

/** Real NDJSON captured from `agy` 1.6.1 when sandbox/settings denied `touch /tmp/agy-outside-test`. */
const REAL_DENIED_EMPTY_STREAM = [
	JSON.stringify({
		event: "result",
		result: {
			conversation_id: "3047ad1e-60c7-4243-8f65-97bd1eda89b3",
			status: "SUCCESS",
			response: "",
			duration_seconds: 2.678823412,
			num_turns: 1,
			usage: { input_tokens: 11877, output_tokens: 212, thinking_tokens: 0, cache_read_tokens: 9732, total_tokens: 12089 },
			denied_actions: [{ action: "command", display_name: "Bash" }],
		},
	}),
];

const TRANSCRIPT = {
	transcript_path: "a1.delegate.ndjson",
	transcript_sha256: "a".repeat(64),
};

function makeConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
	return {
		task_id: "run-agy",
		run_id: "run-agy",
		node_id: "worker",
		persona_name: "delegate",
		instance_id: "a1",
		attempt_id: "a1",
		version: 12,
		kind: "delegate",
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
		delegate: {
			harness: "antigravity",
			permission_posture: "scoped",
			revision: "fresh",
			inactivity_s: 600,
		},
		token: "tok",
		topology: "chain",
		session_dir: "/tmp/session",
		project_cwd: "/tmp/project",
		coms_dir: "/tmp/coms",
		coms_project: "proj",
		ready_timeout_ms: 5000,
		task_timeout_ms: 30000,
		sub_task: "Do work.",
		...overrides,
	};
}

function makeInvocationContext(overrides: Record<string, unknown> = {}) {
	return {
		key: "a1",
		taskInputPath: "/tmp/session/task-input.json",
		upstreamIndexPath: "/tmp/session/upstream-index.json",
		predecessorsMap: {},
		baseEnv: {
			PATH: "/usr/bin:/bin",
			HOME: "/tmp/home",
			GEMINI_API_KEY: "should-never-leak",
			AWS_SECRET_ACCESS_KEY: "should-never-leak",
			RANDOM_SECRET_TOKEN: "should-never-leak",
		},
		delegateInputs: {
			taskInput: {
				brief: { task: "Build X", goal: "", submitted_brief: "", acceptance_criteria: [], constraints: [] },
				assignment: { role: "", ownership: "", read_paths: [], write_paths: [], acceptance_criteria: [], constraints: [] },
			},
			upstreamIndex: { version: 1, entries: [] },
			predecessors: [],
			artifactPathsFile: "/tmp/session/a1.delegate-artifacts.json",
		},
		delegatePolicy: {
			permission_posture: "scoped" as const,
			write_scope: { mode: "none" as const, paths: [] },
		},
		...overrides,
	};
}

test("antigravity adapter is registered with explicit static capabilities", () => {
	assert.equal(getDelegateHarnessEntry("antigravity"), DELEGATE_HARNESS_REGISTRY.antigravity);
	assert.equal(DELEGATE_HARNESS_REGISTRY.antigravity.binary, "agy");
	assert.equal(DELEGATE_HARNESS_REGISTRY.antigravity.adapter, antigravityDelegateAdapter);
	assert.equal(DELEGATE_HARNESS_CAPABILITIES.antigravity, ANTIGRAVITY_DELEGATE_CAPABILITIES);
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.launch_mode, "headless_process");
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.completion_channel, "stdout_stream");
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.local_checkout_access, "exclusive_or_shared");
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.steering_notes, true);
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.direct_coms_handoff, true);
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.token_telemetry, true);
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.direction_requests, false);
	assert.equal(ANTIGRAVITY_DELEGATE_CAPABILITIES.external_effects, "bounded_local");
});

test("unknown harness rejection lists every registered harness", () => {
	assert.throws(
		() => normalizeDelegateConfig({ harness: "gemini" }, "n1", { intervention: false, decision: false, parent: false }, { source: "plan_file" }),
		/claude.*codex.*antigravity/,
	);
});

test("antigravity preflight checks PATH, HOME, version >= 1.6.1, and auth status distinctly", () => {
	assert.deepEqual(MIN_ANTIGRAVITY_VERSION, [1, 6, 1]);
	const missing = checkAntigravityPreflight({ env: { HOME: "/home/u" }, binaryPath: undefined, versionOutput: undefined, authStatusOk: false });
	assert.equal(missing.ok, false);
	assert.equal(missing.errorClass, "configuration");
	assert.match(missing.reason, /agy/);

	const noHome = checkAntigravityPreflight({ env: {}, binaryPath: "/usr/bin/agy", versionOutput: "1.6.1", authStatusOk: false });
	assert.equal(noHome.ok, false);
	assert.equal(noHome.errorClass, "configuration");
	assert.match(noHome.reason, /HOME/);

	const tooOld = checkAntigravityPreflight({ env: { HOME: "/home/u" }, binaryPath: "/usr/bin/agy", versionOutput: "1.6.0", authStatusOk: true });
	assert.equal(tooOld.ok, false);
	assert.equal(tooOld.errorClass, "configuration");
	assert.match(tooOld.reason, /1\.6\.0/);
	assert.match(tooOld.reason, /1\.6\.1/);

	const unparsed = checkAntigravityPreflight({ env: { HOME: "/home/u" }, binaryPath: "/usr/bin/agy", versionOutput: "weird", authStatusOk: true });
	assert.equal(unparsed.ok, false);
	assert.equal(unparsed.errorClass, "configuration");

	const signedOut = checkAntigravityPreflight({ env: { HOME: "/home/u" }, binaryPath: "/usr/bin/agy", versionOutput: "1.6.1", authStatusOk: false });
	assert.equal(signedOut.ok, false);
	assert.equal(signedOut.errorClass, "configuration");
	assert.match(signedOut.reason, /signed in|login/i);

	const ok = checkAntigravityPreflight({ env: { HOME: "/home/u" }, binaryPath: "/usr/bin/agy", versionOutput: "1.6.1", authStatusOk: true });
	assert.deepEqual(ok, { ok: true, binaryPath: "/usr/bin/agy", version: "1.6.1" });
});

test("probeDelegatePreflight runs agy --version and agy login --status with scrubbed env", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-preflight-"));
	try {
		const bin = join(dir, "agy");
		const marker = join(dir, "signed-in");
		const versionLeakLog = join(dir, "version-env.json");
		writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "--version") {
	fs.writeFileSync(${JSON.stringify(versionLeakLog)}, JSON.stringify({ hasGeminiKey: "GEMINI_API_KEY" in process.env, hasCustomSecret: "CUSTOM_SECRET" in process.env }), "utf8");
	console.log("1.6.1");
	process.exit(0);
}
if (args[0] === "login" && args[1] === "--status") {
	const home = process.env.HOME;
	if (home && fs.existsSync(path.join(home, "signed-in"))) { console.log("Signed in"); process.exit(0); }
	console.error("Not signed in"); process.exit(1);
}
process.exit(2);
`, "utf8");
		chmodSync(bin, 0o755);

		const testPath = `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
		const signedOut = probeDelegatePreflight("antigravity", { PATH: testPath, HOME: dir, GEMINI_API_KEY: "secret", CUSTOM_SECRET: "secret" });
		assert.equal(signedOut.ok, false);
		assert.equal(signedOut.errorClass, "configuration");
		assert.deepEqual(JSON.parse(readFileSync(versionLeakLog, "utf8")), { hasGeminiKey: false, hasCustomSecret: false });

		writeFileSync(marker, "ok", "utf8");
		const noHome = probeDelegatePreflight("antigravity", { PATH: testPath, GEMINI_API_KEY: "secret" });
		assert.equal(noHome.ok, false);
		assert.match(noHome.reason, /HOME/);

		const signedIn = probeDelegatePreflight("antigravity", { PATH: testPath, HOME: dir, GEMINI_API_KEY: "secret" });
		assert.deepEqual(signedIn, { ok: true, binaryPath: bin, version: "1.6.1" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("antigravity buildInvocation emits --no-server, stream-json, scoped posture, scrubbed env, and stdin ignored", () => {
	const config = makeConfig({
		delegate: {
			harness: "antigravity",
			model: "Gemini Neon (Medium)",
			effort: "high",
			permission_posture: "scoped",
			revision: "fresh",
			inactivity_s: 600,
		},
	});
	const inv = antigravityDelegateAdapter.buildInvocation(config, makeInvocationContext() as never);
	assert.equal(inv.command, "agy");
	assert.equal(inv.stdin, "ignore");
	assert.equal(inv.captureLimitBytes, 0);
	assert.deepEqual(inv.env, { PATH: "/usr/bin:/bin", HOME: "/tmp/home" });
	assert.equal(inv.args.includes("--no-server"), true);
	assert.equal(inv.args.includes("--server"), false);
	assert.equal(inv.args[inv.args.indexOf("--output-format") + 1], "stream-json");
	assert.equal(inv.args[inv.args.indexOf("--add-dir") + 1], "/tmp/session");
	assert.equal(inv.args[inv.args.indexOf("--mode") + 1], "accept-edits");
	assert.equal(inv.args.includes("--sandbox"), true);
	assert.equal(inv.args[inv.args.indexOf("--settings") + 1], JSON.stringify({ allowNonWorkspaceAccess: false, toolPermission: "proceed-in-sandbox" }));
	assert.equal(inv.args[inv.args.indexOf("--model") + 1], "Gemini Neon (Medium)");
	assert.equal(inv.args[inv.args.indexOf("--effort") + 1], "high");
	assert.equal(inv.args.includes("--dangerously-skip-permissions"), false);
	const promptArg = inv.args.find(a => a.startsWith("-p="));
	assert.ok(promptArg, "prompt must be attached via -p=...");
	assert.doesNotMatch(promptArg, /bootstrap_read_input/);
	assert.match(promptArg, /task-input\.json/);
	assert.match(promptArg, /Never set BypassSandbox/);
	assert.match(inv.systemPrompt ?? "", /Build X/);
	assert.doesNotMatch(inv.systemPrompt ?? "", /bootstrap_read_input/);
});

test("antigravity invocation uses file-based input retrieval and includes pinned knowledge index", () => {
	const config = makeConfig({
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
	const inv = antigravityDelegateAdapter.buildInvocation(config, makeInvocationContext() as never);
	const prompt = inv.args.find(arg => arg.startsWith("-p="))!;
	const expectedIndex = "/tmp/session/factory-knowledge/index.json";
	assert.doesNotMatch(prompt, /bootstrap_read_input/);
	assert.ok(prompt.includes("task-input.json"));
	assert.ok(prompt.includes(`Factory knowledge index: ${expectedIndex}`));
});

test("antigravity buildInvocation handles bypass posture and rejects undefined HOME", () => {
	const config = makeConfig({
		delegate: { harness: "antigravity", permission_posture: "bypass", revision: "fresh", inactivity_s: 600 },
	});
	const inv = antigravityDelegateAdapter.buildInvocation(
		config,
		makeInvocationContext({ delegatePolicy: { permission_posture: "bypass", write_scope: { mode: "none", paths: [] } } }) as never,
	);
	assert.equal(inv.args.includes("--no-server"), true);
	assert.equal(inv.args.includes("--dangerously-skip-permissions"), true);
	assert.equal(inv.args.includes("--sandbox"), false);
	assert.equal(inv.args.includes("--settings"), false);
	assert.doesNotMatch(inv.args.find(arg => arg.startsWith("-p="))!, /BypassSandbox/);

	assert.throws(
		() => antigravityDelegateAdapter.buildInvocation(config, makeInvocationContext({ baseEnv: { PATH: "/usr/bin" } }) as never),
		/HOME/,
	);
});

test("antigravity validateConfig validates effort, rejects raw args, and enforces extra_flags allowlist", () => {
	assert.doesNotThrow(() => antigravityDelegateAdapter.validateConfig(makeConfig({
		delegate: { harness: "antigravity", effort: "xhigh", permission_posture: "scoped", revision: "fresh", inactivity_s: 600 },
	})));
	assert.throws(() => antigravityDelegateAdapter.validateConfig(makeConfig({
		delegate: { harness: "antigravity", effort: "turbo", permission_posture: "scoped", revision: "fresh", inactivity_s: 600 },
	})), /effort/);
	assert.throws(() => antigravityDelegateAdapter.validateConfig(makeConfig({
		delegate: { harness: "antigravity", permission_posture: "scoped", revision: "fresh", inactivity_s: 600, args: ["--server"] },
	})), /raw args/i);
	assert.throws(() => validateAntigravityExtraFlags(["--server"], "w"), /disallowed/);
	assert.throws(() => validateAntigravityExtraFlags(["--no-server"], "w"), /disallowed/);
	assert.throws(() => validateAntigravityExtraFlags(["--disable-slash-commands", "--disable-slash-commands"], "w"), /duplicate/);
	assert.throws(() => validateAntigravityExtraFlags(["--disable-slash-commands=true"], "w"), /separate/);
	assert.doesNotThrow(() => validateAntigravityExtraFlags(["--disable-slash-commands"], "w"));
});

test("antigravity parses real captured success stream and normalizes usage accurately", () => {
	const config = makeConfig({
		delegate: { harness: "antigravity", model: "Gemini Neon (Medium)", permission_posture: "scoped", revision: "fresh", inactivity_s: 600 },
	});
	const stream = antigravityDelegateAdapter.openEventStream!(config);
	for (const line of REAL_SUCCESS_STREAM) assert.equal(stream.onLine(line), true);
	const settled = stream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
	assert.equal(settled.result.status, "success");
	assert.equal(settled.result.summary, "OK");
	assert.equal(settled.delegateEvidence?.harness, "antigravity");
	assert.equal(settled.delegateEvidence?.session_id, "cd612e52-804f-4243-8f65-97bd1eda89b3");
	assert.equal(settled.delegateEvidence?.cli_version, null);
	assert.equal(settled.delegateEvidence?.error_class, null);
	assert.deepEqual(settled.delegateEvidence?.usage, {
		input_tokens: 21556,
		cached_input_tokens: 0,
		cache_write_tokens: null,
		output_tokens: 4,
		model: "Gemini Neon (Medium)",
		model_source: "configured",
	});
	assert.doesNotThrow(() => checkDelegateEvidence(settled.delegateEvidence));
});

test("antigravity reports per-attempt delta usage on resume (or null without step_update usage)", () => {
	const stream = antigravityDelegateAdapter.openEventStream!(makeConfig());
	for (const line of REAL_RESUME_STREAM) assert.equal(stream.onLine(line), true);
	const settled = stream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
	assert.equal(settled.result.status, "success");
	// Delta from turn 2 step_update (not cumulative result.usage 22129 / 9).
	assert.equal(settled.delegateEvidence?.usage.input_tokens, 573);
	assert.equal(settled.delegateEvidence?.usage.cached_input_tokens, 21276);
	assert.equal(settled.delegateEvidence?.usage.cache_write_tokens, null);
	assert.equal(settled.delegateEvidence?.usage.output_tokens, 5);
	assert.equal(settled.delegateEvidence?.usage.model, null);
	assert.equal(settled.delegateEvidence?.usage.model_source, null);

	// Resume stream lacking step_update usage must report nulls rather than cumulative totals.
	const noStepStream = antigravityDelegateAdapter.openEventStream!(makeConfig());
	noStepStream.onLine(REAL_RESUME_STREAM[REAL_RESUME_STREAM.length - 1]);
	const noStepSettled = noStepStream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
	assert.equal(noStepSettled.delegateEvidence?.usage.input_tokens, null);
	assert.equal(noStepSettled.delegateEvidence?.usage.cached_input_tokens, null);
	assert.equal(noStepSettled.delegateEvidence?.usage.cache_write_tokens, null);
	assert.equal(noStepSettled.delegateEvidence?.usage.output_tokens, null);
});

test("antigravity classifies real bad-model error, empty denied response, exit disagreement, unknown status, and malformed streams", () => {
	// Real invalid model probe
	{
		const stream = antigravityDelegateAdapter.openEventStream!(makeConfig());
		for (const line of REAL_BAD_MODEL_STREAM) stream.onLine(line);
		const settled = stream.finish({ exitCode: 1, signal: null }, TRANSCRIPT);
		assert.equal(settled.result.status, "failure");
		assert.equal(settled.delegateEvidence?.error_class, "configuration");
	}
	// Real denied_actions with empty response and exit 0
	{
		const stream = antigravityDelegateAdapter.openEventStream!(makeConfig());
		for (const line of REAL_DENIED_EMPTY_STREAM) stream.onLine(line);
		const settled = stream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
		assert.equal(settled.result.status, "failure");
		assert.equal(settled.delegateEvidence?.error_class, "protocol");
		assert.match(settled.result.summary, /Bash/);
		assert.match(settled.result.detail ?? "", /denied_actions=\[command\(Bash\)\]/);
	}
	// Non-zero exit after clean terminal SUCCESS
	{
		const stream = antigravityDelegateAdapter.openEventStream!(makeConfig());
		for (const line of REAL_SUCCESS_STREAM) stream.onLine(line);
		const settled = stream.finish({ exitCode: 1, signal: null }, TRANSCRIPT);
		assert.equal(settled.result.status, "failure");
		assert.equal(settled.delegateEvidence?.error_class, "protocol");
	}
	// Unknown terminal status
	{
		const stream = antigravityDelegateAdapter.openEventStream!(makeConfig());
		stream.onLine(JSON.stringify({ event: "result", result: { conversation_id: "c1", status: "MYSTERY_STATUS", response: "hi" } }));
		const settled = stream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
		assert.equal(settled.result.status, "failure");
		assert.equal(settled.delegateEvidence?.error_class, "protocol");
	}
	// Truncated stream (missing result) on exit 0
	{
		const stream = antigravityDelegateAdapter.openEventStream!(makeConfig());
		stream.onLine(REAL_SUCCESS_STREAM[0]);
		const settled = stream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
		assert.equal(settled.result.status, "failure");
		assert.equal(settled.delegateEvidence?.error_class, "protocol");
	}
	// Auth / rate-limit / network / config error classification (synthetic shapes; live auth/429/network failures unverified)
	// Also checks precedence when a message contains a generic "configuration" substring,
	// and ensures ordinary filesystem "permission denied" does NOT classify as authentication.
	for (const [errText, expected] of [
		["401 Unauthorized: not signed in", "authentication"],
		["UNAUTHENTICATED: OAuth token expired for configuration", "authentication"],
		["authentication_error: token rejected", "authentication"],
		["Authentication required to continue", "authentication"],
		["API key not valid. Please pass a valid API key.", "authentication"],
		["429 Too Many Requests: rate limit exceeded", "rate-limit"],
		["rate_limit_exceeded: slow down", "rate-limit"],
		["RESOURCE_EXHAUSTED: quota exceeded for configuration", "rate-limit"],
		["ECONNRESET: network connection dropped", "network"],
		["dial tcp 1.2.3.4:443: context deadline exceeded fetching configuration", "network"],
		["TLS handshake timeout", "network"],
		["network is unreachable", "network"],
		["connection timed out", "network"],
		["failed to resolve app data directory: getting home directory: $HOME is not defined", "configuration"],
		["open /tmp/readonly/out.txt: permission denied", "protocol"],
	] as const) {
		const stream = antigravityDelegateAdapter.openEventStream!(makeConfig());
		stream.onLine(JSON.stringify({ event: "result", result: { conversation_id: "c2", status: "ERROR", error: errText } }));
		const settled = stream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
		assert.equal(settled.result.status, "failure", `expected failure for: ${errText}`);
		assert.equal(settled.delegateEvidence?.error_class, expected, `unexpected error_class for: ${errText}`);
	}
});

test("antigravity preserves denied_actions suffix when output_contract validation fails", () => {
	const stream = antigravityDelegateAdapter.openEventStream!(makeConfig({
		output_contract: {
			properties: { verdict: { type: "string", enum: ["approve", "reject"], required: true } },
			required_fields: ["verdict"],
		},
	}));
	stream.onLine(JSON.stringify({
		event: "result",
		result: {
			conversation_id: "c-denied-contract",
			status: "SUCCESS",
			response: '{"verdict":"maybe"}',
			structured_output: { verdict: "maybe", summary: "bad verdict" },
			denied_actions: [{ action: "command", display_name: "Bash" }],
			usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 },
		},
	}));
	const settled = stream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
	assert.equal(settled.result.status, "failure");
	assert.equal(settled.delegateEvidence?.error_class, "protocol");
	assert.match(settled.result.detail ?? "", /denied_actions=\[command\(Bash\)\]/);
});

test("antigravity parses real captured structured_output approve and reject streams", () => {
	const contract = {
		properties: { verdict: { type: "string" as const, enum: ["approve", "reject"], required: true } },
		required_fields: ["verdict"],
	};
	const approveStream = antigravityDelegateAdapter.openEventStream!(makeConfig({ output_contract: contract }));
	for (const line of REAL_SCHEMA_STREAM) approveStream.onLine(line);
	const approveSettled = approveStream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
	assert.equal(approveSettled.result.status, "success");
	assert.equal(approveSettled.result.summary, "all good");
	assert.deepEqual(approveSettled.result.outputs, { verdict: "approve" });
	assert.equal(approveSettled.delegateEvidence?.error_class, null);

	const rejectStream = antigravityDelegateAdapter.openEventStream!(makeConfig({ output_contract: contract }));
	for (const line of REAL_SCHEMA_REJECT_STREAM) rejectStream.onLine(line);
	const rejectSettled = rejectStream.finish({ exitCode: 0, signal: null }, TRANSCRIPT);
	assert.equal(rejectSettled.result.status, "success");
	assert.equal(rejectSettled.result.summary, "needs fix");
	assert.deepEqual(rejectSettled.result.outputs, { verdict: "reject" });
	assert.equal(rejectSettled.delegateEvidence?.error_class, null);
});

test("antigravity delegate prompt names no bootstrap_* tool for a structured-review decision in a collaborative run", () => {
	const config = makeConfig({
		instance_id: "a1-review", node_id: "review", attempt_id: "a1-review",
		collaboration_mode: "collaborative",
		roster: [
			{ instance_id: "a1-build", node_id: "build", persona_name: "delegate", sub_task: "Build it" },
			{ instance_id: "a1-review", node_id: "review", persona_name: "delegate", sub_task: "Review it" },
		],
		review_plan: {
			version: 1,
			loops: [{
				id: "loop-1", target: "a1-build", reviewer: "a1-review", field: "verdict", approve: "approve", reject: "reject",
				on_reject: "a1-build", max_revisions: 2, members: ["a1-build", "a1-review"], resume_mode: "clean_slate", structured_review: true,
			}],
		},
	});
	const inv = antigravityDelegateAdapter.buildInvocation(config, makeInvocationContext() as never);
	const text = JSON.stringify(inv);
	assert.match(text, /coordination happens through your final result/);
	assert.doesNotMatch(text, /bootstrap_[a-z_]+/);
});

const bootstrapDir = dirname(fileURLToPath(import.meta.url));
const sourceOf = (file: string) => readFileSync(join(bootstrapDir, file), "utf8");
const repoSourceOf = (file: string) => readFileSync(join(bootstrapDir, "..", file), "utf8");

/** Drops block and line comments so a guard cannot trip on prose; `://` inside strings is kept. */
const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

/** The Antigravity-owned code in the shared registry file: its auth probe function and its registry entry. */
function antigravityRegistryCode(): string {
	const source = stripComments(sourceOf("delegate-adapters.ts"));
	const probe = source.match(/function probeAntigravityAuthStatus[\s\S]*?\n}\n/)?.[0];
	const entry = source.match(/\n\tantigravity: \{[\s\S]*?\n\t\},/)?.[0];
	assert.ok(probe && entry, "Antigravity probe function and registry entry are found in delegate-adapters.ts");
	return `${probe}\n${entry}`;
}

const FILE_READ_API = /\b(readFileSync|readFile|openSync|open|opendir|opendirSync|createReadStream|createHash|createHmac|copyFileSync|copyFile|readdirSync|readdir|statSync|stat|lstatSync|lstat|accessSync|access|existsSync|readlinkSync|readlink|realpathSync|realpath)\b\s*(\(|[,}])/;
const FILE_OR_HASH_MODULE = /["'](node:)?(fs|fs\/promises|crypto)["']/;

test("Antigravity preflight and invocation never open, read or hash a credential file", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-cred-"));
	const touched: string[] = [];
	const syncAndCallbackReaders = ["readFileSync", "readFile", "openSync", "open", "createReadStream", "readdirSync", "readdir", "opendirSync", "opendir", "copyFileSync", "copyFile", "readlinkSync", "statSync", "stat", "lstatSync", "lstat", "existsSync", "accessSync", "access", "realpathSync"] as const;
	const promiseReaders = ["readFile", "open", "stat", "lstat", "access", "copyFile", "readdir", "opendir", "readlink", "realpath"] as const;
	const record = (arg: unknown) => {
		if (typeof arg === "string" || arg instanceof URL || Buffer.isBuffer(arg)) touched.push(arg instanceof URL ? fileURLToPath(arg) : String(arg));
	};
	try {
		const home = join(dir, "home");
		mkdirSync(join(home, ".gemini"), { recursive: true });
		mkdirSync(join(home, ".config", "agy"), { recursive: true });
		writeFileSync(join(home, ".gemini", "oauth_creds.json"), "{\"refresh_token\":\"x\"}", "utf8");
		writeFileSync(join(home, ".config", "agy", "credentials.json"), "{}", "utf8");
		const bin = join(dir, "agy");
		writeFileSync(bin, `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a[0] === "--version") { console.log("1.6.1"); process.exit(0); }\nif (a[0] === "login") { console.log("Signed in"); process.exit(0); }\nprocess.exit(2);\n`, "utf8");
		chmodSync(bin, 0o755);
		const env = { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: home };

		const wrap = (target: Record<string, unknown>, name: string) => {
			const original = target[name] as (...args: unknown[]) => unknown;
			mock.method(target as never, name as never, ((...args: unknown[]) => {
				record(args[0]);
				return original.apply(target, args);
			}) as never);
		};
		for (const name of syncAndCallbackReaders) wrap(fs as never, name);
		for (const name of promiseReaders) wrap(fs.promises as never, name);
		syncBuiltinESMExports();
		let result;
		try {
			result = probeDelegatePreflight("antigravity", env);
			antigravityDelegateAdapter.buildInvocation(makeConfig(), makeInvocationContext({ baseEnv: env }) as never);
		} finally {
			mock.restoreAll();
			syncBuiltinESMExports();
		}
		assert.equal(result?.ok, true);
		const credentialTouches = touched.filter((path) => path.startsWith(home) || /oauth|credential|auth\.json|\.gemini/i.test(path));
		assert.deepEqual(credentialTouches, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Antigravity adapter and registry code import no file-reading or hashing API", () => {
	const adapter = stripComments(sourceOf("delegate-antigravity.ts"));
	assert.doesNotMatch(adapter, FILE_OR_HASH_MODULE);
	assert.doesNotMatch(adapter, FILE_READ_API);
	const registryCode = antigravityRegistryCode();
	assert.doesNotMatch(registryCode, FILE_OR_HASH_MODULE);
	assert.doesNotMatch(registryCode, FILE_READ_API);
});

test("delegate-antigravity.ts imports no child_process and calls no spawn or kill", () => {
	const source = stripComments(sourceOf("delegate-antigravity.ts"));
	assert.doesNotMatch(source, /["'](node:)?child_process["']/);
	assert.doesNotMatch(source, /(?<![.\w])(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(/);
	assert.doesNotMatch(source, /\.(spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\s*\(\s*["'`]/);
	assert.doesNotMatch(source, /\.kill\s*\(|\[\s*["'`]kill["'`]\s*\]\s*\(|\bprocess\.kill\b|\bkillGroup\w*\s*\(/);
});

test("runner, planner and dispatcher contain no Antigravity harness-name string and are registry-driven", () => {
	const guarded = ["node-runner.ts", "node-runner-capabilities.ts", "node-runner-command.ts", "node-runner-contract.ts", "node-runner-scope.ts", "planning.ts"].map(sourceOf);
	guarded.push(repoSourceOf("bootstrap.ts"));
	for (const source of guarded) assert.doesNotMatch(stripComments(source), /["'`](antigravity|agy)["'`]/i);
	assert.equal(stripComments("// \"antigravity\"\nconst x = 1;").includes("antigravity"), false);
});

test("a capability map built from the registry keys, as the retained-Factory stub path does, accepts every registered harness", () => {
	const keys = Object.keys(DELEGATE_HARNESS_REGISTRY);
	const capabilities = Object.fromEntries(keys.map((harness) => [harness, antigravityDelegateAdapter.capabilities])) as typeof DELEGATE_HARNESS_CAPABILITIES;
	assert.deepEqual(Object.keys(capabilities), keys);
	for (const harness of keys) {
		const config = normalizeDelegateConfig({ harness }, "n1", { intervention: false, decision: false, parent: false }, { source: "plan_file", capabilities });
		assert.equal(config.harness, harness);
	}
});
