import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	checkCodexPreflight,
	CODEX_DELEGATE_CAPABILITIES,
	codexDelegateAdapter,
	MIN_CODEX_VERSION,
	validateCodexExtraFlags,
} from "./delegate-codex.ts";
import { activeKey } from "./node-admission.ts";
import type { DelegateInputs } from "./delegate-inputs.ts";
import type { NodeRunnerInvocationContext, NodeRunnerProcessOutcome } from "./node-runner-contract.ts";
import type { WorkerConfig } from "./session-store.ts";

function withTempDirs(fn: (dirs: { root: string; sessionDir: string; cwd: string }) => void): void {
	const root = mkdtempSync(join(tmpdir(), "codex-adapter-test-"));
	const sessionDir = join(root, "session");
	const cwd = join(root, "cwd");
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	try {
		fn({ root, sessionDir, cwd });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function makeConfig(overrides: Partial<WorkerConfig> & { sessionDir?: string; cwd?: string } = {}): WorkerConfig {
	const { sessionDir, cwd, ...rest } = overrides;
	return {
		kind: "delegate",
		delegate: {
			harness: "codex",
			model: "gpt-5-codex",
			effort: "high",
			permission_posture: "scoped",
			revision: "fresh",
			inactivity_s: 600,
		},
		task_id: "task-1",
		token: "tok",
		session_dir: sessionDir ?? "/tmp/codex-session",
		project_cwd: cwd ?? "/tmp/codex-cwd",
		coms_dir: "/tmp/coms",
		coms_project: "proj",
		instance_id: "n1",
		node_id: "n1",
		persona_name: "codex-worker",
		persona: "You are a Codex test worker.",
		tools: [],
		sub_task: "Review changes",
		topology: "graph",
		attempt_id: "a1",
		...rest,
	};
}

function makeOutcome(overrides: Partial<NodeRunnerProcessOutcome> = {}): NodeRunnerProcessOutcome {
	return {
		exitCode: 0,
		signal: null,
		startedAt: "2026-12-14T10:00:00.000Z",
		finishedAt: "2026-12-14T10:00:05.000Z",
		durationMs: 5000,
		pgKilled: false,
		stdoutBytes: 0,
		stderrBytes: 0,
		stdoutText: "",
		stderrText: "",
		survivingGroup: false,
		...overrides,
	};
}

function makeInputs(sessionDir: string): DelegateInputs {
	const artifactPathsFile = join(sessionDir, "n1.delegate-artifacts.json");
	if (existsSync(sessionDir)) writeFileSync(artifactPathsFile, "{}\n");
	return {
		taskInput: {
			version: 2,
			identity: {
				run_id: "task-1",
				node_id: "n1",
				persona_name: "codex-worker",
				attempt_id: "n1",
				instance_id: "n1",
			},
			created_at: "2026-12-14T10:00:00.000Z",
			authoritative: true,
			brief: {
				task: "Review changes",
				goal: "Check correctness",
			},
			assignment: {
				kind: "delegate",
				sub_task: "Review changes",
			},
			roster: [],
			input_hash: "0".repeat(64),
		},
		upstreamIndex: undefined,
		predecessors: [],
		artifactPathsFile,
	};
}

function makeContext(overrides: Partial<NodeRunnerInvocationContext> = {}, sessionDir = "/tmp/codex-session"): NodeRunnerInvocationContext {
	return {
		key: "n1",
		inputKey: "n1",
		taskInputPath: join(sessionDir, "n1.input.json"),
		upstreamIndexPath: join(sessionDir, "upstream-index.json"),
		delegateInputs: makeInputs(sessionDir),
		predecessorsMap: {},
		baseEnv: {
			PATH: "/usr/bin:/bin",
			HOME: "/home/tester",
			OPENAI_API_KEY: "sk-openai-secret",
			ANTHROPIC_API_KEY: "sk-anthropic-should-not-leak",
			GEMINI_API_KEY: "gemini-should-not-leak",
			AWS_SECRET_ACCESS_KEY: "aws-should-not-leak",
			LC_TOKEN_LEAK: "should-be-scrubbed",
		},
		delegatePolicy: {
			permission_posture: "scoped",
			write_scope: { mode: "blocking", paths: [] },
		},
		...overrides,
	};
}

const transcript = {
	transcript_path: "attempts/a1/delegate.ndjson",
	transcript_sha256: "0".repeat(64),
};

function runStream(
	config: WorkerConfig,
	lines: string[],
	outcome: NodeRunnerProcessOutcome = makeOutcome(),
) {
	const stream = codexDelegateAdapter.openEventStream!(config);
	for (const line of lines) stream.onLine(line);
	return stream.finish(outcome, transcript);
}

test("codex adapter declares explicit static capabilities including direct_coms_handoff", () => {
	assert.deepEqual(CODEX_DELEGATE_CAPABILITIES, {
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
	assert.equal(codexDelegateAdapter.capabilities, CODEX_DELEGATE_CAPABILITIES);
	assert.deepEqual(MIN_CODEX_VERSION, [0, 177, 4]);
});

test("codex preflight checks binary, version floor, and credentials without leaking secrets", () => {
	const missingBin = checkCodexPreflight({
		env: { OPENAI_API_KEY: "sk-super-secret-value" },
		binaryPath: undefined,
		versionOutput: "codex-cli 0.177.4",
	});
	assert.equal(missingBin.ok, false);
	if (!missingBin.ok) {
		assert.equal(missingBin.errorClass, "configuration");
		assert.match(missingBin.reason, /not found on PATH/);
		assert.doesNotMatch(missingBin.reason, /sk-super-secret-value/);
	}

	const badVersion = checkCodexPreflight({
		env: { OPENAI_API_KEY: "sk-super-secret-value" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli unknown",
	});
	assert.equal(badVersion.ok, false);
	if (!badVersion.ok) assert.equal(badVersion.errorClass, "configuration");

	const oldVersion = checkCodexPreflight({
		env: { OPENAI_API_KEY: "sk-super-secret-value" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.177.3",
	});
	assert.equal(oldVersion.ok, false);
	if (!oldVersion.ok) {
		assert.equal(oldVersion.errorClass, "configuration");
		assert.match(oldVersion.reason, /0\.177\.3/);
		assert.match(oldVersion.reason, /0\.177\.4/);
	}

	const missingCreds = checkCodexPreflight({
		env: { ANTHROPIC_API_KEY: "sk-ant-not-codex" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.177.4",
	});
	assert.equal(missingCreds.ok, false);
	if (!missingCreds.ok) {
		assert.equal(missingCreds.errorClass, "configuration");
		assert.doesNotMatch(missingCreds.reason, /sk-ant-not-codex/);
	}

	const okCodexKey = checkCodexPreflight({
		env: { CODEX_API_KEY: "cx-secret" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.177.4",
	});
	assert.deepEqual(okCodexKey, { ok: true, binaryPath: "/usr/bin/codex", version: "0.177.4" });

	const okOpenAiKey = checkCodexPreflight({
		env: { OPENAI_API_KEY: "sk-secret" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.180.0",
	});
	assert.deepEqual(okOpenAiKey, { ok: true, binaryPath: "/usr/bin/codex", version: "0.180.0" });
});

test("codex invocation maps scoped read-only, workspace-write, bypass, resume, and env scrubbing", () => {
	withTempDirs(({ sessionDir, cwd }) => {
		const readOnlyCfg = makeConfig({ sessionDir, cwd });
		const readOnlyInv = codexDelegateAdapter.buildInvocation(readOnlyCfg, makeContext({
			baseEnv: {
				PATH: "/usr/bin:/bin",
				HOME: "/home/tester",
				CODEX_API_KEY: "cx-key",
				OPENAI_API_KEY: "sk-key",
				ANTHROPIC_API_KEY: "sk-ant-leak",
				GEMINI_API_KEY: "gem-leak",
				AWS_SECRET_ACCESS_KEY: "aws-leak",
				LC_TOKEN_LEAK: "lc-leak",
			},
		}, sessionDir));
		assert.equal(readOnlyInv.command, "codex");
		assert.equal(readOnlyInv.stdin, "ignore");
		assert.equal(readOnlyInv.captureLimitBytes, 0);
		assert.equal(readOnlyInv.cwd, cwd);
		assert.equal(readOnlyInv.args[0], "exec");
		assert.ok(readOnlyInv.args.includes("--json"));
		assert.ok(readOnlyInv.args.includes("--color"));
		assert.ok(readOnlyInv.args.includes("--skip-git-repo-check"));
		assert.ok(readOnlyInv.args.includes("--ignore-user-config"));
		assert.ok(readOnlyInv.args.includes("--ignore-rules"));
		assert.ok(readOnlyInv.args.includes("--ephemeral"));
		assert.ok(readOnlyInv.args.includes("-s"));
		assert.equal(readOnlyInv.args[readOnlyInv.args.indexOf("-s") + 1], "read-only");
		assert.ok(!readOnlyInv.args.includes("--add-dir"));
		assert.ok(!readOnlyInv.args.includes("--dangerously-bypass-approvals-and-sandbox"));
		assert.equal(readOnlyInv.args[readOnlyInv.args.length - 2], "--");
		assert.equal(readOnlyInv.env.CODEX_API_KEY, "cx-key");
		assert.equal(readOnlyInv.env.OPENAI_API_KEY, "sk-key");
		assert.equal(readOnlyInv.env.ANTHROPIC_API_KEY, undefined);
		assert.equal(readOnlyInv.env.GEMINI_API_KEY, undefined);
		assert.equal(readOnlyInv.env.AWS_SECRET_ACCESS_KEY, undefined);
		assert.equal(readOnlyInv.env.LC_TOKEN_LEAK, undefined);
		assert.equal(readOnlyInv.env.GIT_TERMINAL_PROMPT, "0");

		const writeInv = codexDelegateAdapter.buildInvocation(readOnlyCfg, makeContext({
			delegatePolicy: {
				permission_posture: "scoped",
				write_scope: { mode: "blocking", paths: ["src/"] },
			},
		}, sessionDir));
		assert.equal(writeInv.args[writeInv.args.indexOf("-s") + 1], "workspace-write");

		const bypassCfg = makeConfig({
			sessionDir,
			cwd,
			delegate: {
				harness: "codex",
				permission_posture: "bypass",
				revision: "fresh",
				inactivity_s: 600,
			},
		});
		const bypassInv = codexDelegateAdapter.buildInvocation(bypassCfg, makeContext({
			delegatePolicy: {
				permission_posture: "bypass",
				write_scope: { mode: "blocking", paths: ["src/"] },
			},
		}, sessionDir));
		assert.ok(bypassInv.args.includes("--dangerously-bypass-approvals-and-sandbox"));
		assert.ok(!bypassInv.args.includes("-s"));

		const resumeCfg = makeConfig({
			sessionDir,
			cwd,
			delegate: {
				harness: "codex",
				model: "gpt-5-codex",
				permission_posture: "scoped",
				revision: "resume",
				inactivity_s: 600,
			},
		});
		const resumeFirstInv = codexDelegateAdapter.buildInvocation(resumeCfg, makeContext({}, sessionDir));
		assert.equal(resumeFirstInv.args[0], "exec");
		assert.notEqual(resumeFirstInv.args[1], "resume");
		assert.ok(!resumeFirstInv.args.includes("--ephemeral"));

		const resumeSecondInv = codexDelegateAdapter.buildInvocation(resumeCfg, makeContext({
			delegateResume: {
				session_id: "thread-123",
				system_prompt: "PINNED SYSTEM PROMPT",
			},
		}, sessionDir));
		assert.equal(resumeSecondInv.args[0], "exec");
		assert.equal(resumeSecondInv.args[1], "resume");
		assert.ok(!resumeSecondInv.args.includes("--ephemeral"));
		assert.ok(!resumeSecondInv.args.includes("-s"));
		assert.ok(!resumeSecondInv.args.includes("-C"));
		assert.ok(!resumeSecondInv.args.includes("--color"));
		assert.ok(resumeSecondInv.args.includes('sandbox_mode="read-only"'));
		assert.ok(resumeSecondInv.args.includes('developer_instructions="PINNED SYSTEM PROMPT"'));
		assert.equal(resumeSecondInv.systemPrompt, "PINNED SYSTEM PROMPT");
		assert.equal(resumeSecondInv.args[resumeSecondInv.args.length - 3], "--");
		assert.equal(resumeSecondInv.args[resumeSecondInv.args.length - 2], "thread-123");
	});
});

test("codex rejects raw args and enforces strict extra_flags allowlist in both postures", () => {
	assert.throws(() => codexDelegateAdapter.validateConfig(makeConfig({
		delegate: {
			harness: "codex",
			permission_posture: "scoped",
			revision: "fresh",
			inactivity_s: 600,
			args: ["--model", "evil"],
		},
	})), /does not accept raw args/);

	const disallowedCases: string[][] = [
		["--env", "prod"],
		["--cloud"],
		["--remote", "ws://example.com"],
		["--remote-auth-token-env", "SECRET"],
		["--oss"],
		["--local-provider", "ollama"],
		["--worktree"],
		["--last"],
		["--all"],
		["--thread-source", "x"],
		["-s", "danger-full-access"],
		["--sandbox", "danger-full-access"],
		["--approve-for-me"],
		["--dangerously-bypass-approvals-and-sandbox"],
		["--dangerously-bypass-hook-trust"],
		["--add-dir", "/tmp"],
		["--trust"],
		["-p", "alt"],
		["--profile", "alt"],
		["-c", "sandbox_mode=danger-full-access"],
		["--config", "foo=bar"],
		["--enable", "foo"],
		["--disable", "foo"],
		["--ignore-user-config"],
		["--ignore-rules"],
		["-i", "img.png"],
		["--image", "img.png"],
		["-C", "/other"],
		["--cd", "/other"],
		["-o", "/other/out.txt"],
		["--output-last-message", "/other/out.txt"],
		["--output-schema", "/other/schema.json"],
		["--json"],
		["--color", "always"],
		["--ephemeral"],
		["-m", "other-model"],
		["--model", "other-model"],
		["--cyber-access-program", "standard"],
		["--strict-config=true"],
		["--skip-git-repo-check=true"],
		["-w"],
		["-r"],
		["--"],
		["positional-arg"],
		["--unknown-flag"],
	];

	for (const posture of ["scoped", "bypass"] as const) {
		for (const flags of disallowedCases) {
			assert.throws(() => codexDelegateAdapter.validateConfig(makeConfig({
				delegate: {
					harness: "codex",
					permission_posture: posture,
					revision: "fresh",
					inactivity_s: 600,
					extra_flags: flags,
				},
			})), new RegExp(`disallowed|separate arguments|option terminator`), `${posture}: ${JSON.stringify(flags)}`);
		}
		assert.doesNotThrow(() => codexDelegateAdapter.validateConfig(makeConfig({
			delegate: {
				harness: "codex",
				permission_posture: posture,
				revision: "fresh",
				inactivity_s: 600,
				extra_flags: ["--strict-config", "--skip-git-repo-check"],
			},
		})));
	}
	assert.doesNotThrow(() => validateCodexExtraFlags(["--strict-config"], "n1"));
});

test("codex normalizes usage (total input minus cached), handles nulls and multi-turn accumulation", () => {
	withTempDirs(({ sessionDir, cwd }) => {
		const cfg = makeConfig({ sessionDir, cwd });
		writeFileSync(join(sessionDir, `${activeKey(cfg)}.codex-last-message.txt`), "All checks passed.", "utf8");
		const out = runStream(cfg, [
			JSON.stringify({ type: "thread.started", thread_id: "thread-abc" }),
			JSON.stringify({ type: "turn.started" }),
			JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Stream message" } }),
			JSON.stringify({
				type: "turn.completed",
				usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 100, output_tokens: 200 },
			}),
			JSON.stringify({ type: "turn.started" }),
			JSON.stringify({
				type: "turn.completed",
				usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 50 },
			}),
		]);
		assert.equal(out.result.status, "success");
		assert.equal(out.result.summary, "All checks passed.");
		assert.equal(out.delegateEvidence?.session_id, "thread-abc");
		assert.equal(out.delegateEvidence?.error_class, null);
		assert.deepEqual(out.delegateEvidence?.usage, {
			input_tokens: 700, // (1000 - 600) + (500 - 200)
			cached_input_tokens: 800,
			cache_write_tokens: 100,
			output_tokens: 250,
			model: "gpt-5-codex",
			model_source: "configured",
		});

		// Missing optional fields stay null, never guessed as 0.
		const nullCfg = makeConfig({
			sessionDir,
			cwd,
			attempt_id: "a2",
			delegate: {
				harness: "codex",
				permission_posture: "scoped",
				revision: "fresh",
				inactivity_s: 600,
			},
		});
		const nullOut = runStream(nullCfg, [
			JSON.stringify({ type: "thread.started", thread_id: "thread-null" }),
			JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done." } }),
			JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120 } }),
		]);
		assert.equal(nullOut.result.status, "success");
		assert.deepEqual(nullOut.delegateEvidence?.usage, {
			input_tokens: 120,
			cached_input_tokens: null,
			cache_write_tokens: null,
			output_tokens: null,
			model: null,
			model_source: null,
		});
	});
});

test("codex classifies failed turns, auth, rate-limit, network, exit disagreement, and malformed streams", () => {
	const cfg = makeConfig();

	const exitZeroFailed = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t1" }),
		JSON.stringify({ type: "turn.failed", error: { message: "boom" } }),
	], makeOutcome({ exitCode: 0 }));
	assert.equal(exitZeroFailed.result.status, "failure");
	assert.equal(exitZeroFailed.delegateEvidence?.error_class, "protocol");

	const nonZeroSuccess = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t2" }),
		JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }),
		JSON.stringify({ type: "turn.completed" }),
	], makeOutcome({ exitCode: 1 }));
	assert.equal(nonZeroSuccess.result.status, "failure");
	assert.equal(nonZeroSuccess.delegateEvidence?.error_class, "protocol");
	assert.match(nonZeroSuccess.result.summary, /non-zero status 1/);

	const authFail = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t3" }),
		JSON.stringify({ type: "error", code: "invalid_api_key", status: 401, message: "Invalid API key" }),
	], makeOutcome({ exitCode: 1 }));
	assert.equal(authFail.result.status, "failure");
	assert.equal(authFail.delegateEvidence?.error_class, "authentication");

	const rateLimit = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t4" }),
		JSON.stringify({ type: "turn.failed", error: { code: "rate_limit_exceeded", status: 429, message: "Too many requests" } }),
	], makeOutcome({ exitCode: 0 }));
	assert.equal(rateLimit.result.status, "failure");
	assert.equal(rateLimit.delegateEvidence?.error_class, "rate-limit");

	const networkFail = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t5" }),
		JSON.stringify({ type: "error", message: "stream disconnected before completion" }),
	], makeOutcome({ exitCode: 0 }));
	assert.equal(networkFail.result.status, "failure");
	assert.equal(networkFail.delegateEvidence?.error_class, "network");

	const malformedJson = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t6" }),
		"not json",
		JSON.stringify({ type: "turn.completed" }),
	]);
	assert.equal(malformedJson.result.status, "failure");
	assert.equal(malformedJson.delegateEvidence?.error_class, "protocol");

	const incomplete = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t7" }),
		JSON.stringify({ type: "turn.started" }),
	]);
	assert.equal(incomplete.result.status, "failure");
	assert.equal(incomplete.delegateEvidence?.error_class, "protocol");

	const trailingAfterFail = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t8" }),
		JSON.stringify({ type: "turn.failed", error: { message: "failed" } }),
		JSON.stringify({ type: "turn.completed" }),
	]);
	assert.equal(trailingAfterFail.result.status, "failure");
	assert.equal(trailingAfterFail.delegateEvidence?.error_class, "protocol");

	const stalled = runStream(cfg, [], makeOutcome({ timeout: { cause: "inactivity", reason: "No events" } }));
	assert.equal(stalled.delegateEvidence?.error_class, "stall");

	const deadline = runStream(cfg, [], makeOutcome({ timeout: { cause: "deadline", reason: "Deadline reached" } }));
	assert.equal(deadline.delegateEvidence?.error_class, "deadline");

	const spawnErr = runStream(cfg, [], makeOutcome({ spawnError: "ENOENT" }));
	assert.equal(spawnErr.delegateEvidence?.error_class, "configuration");
});

test("codex builds schema with unconstrained required_fields, omits artifacts schema when required_artifact_paths set, and deduplicates normalized paths", () => {
	withTempDirs(({ sessionDir, cwd }) => {
		writeFileSync(join(cwd, "out.txt"), "artifact-one", "utf8");
		writeFileSync(join(cwd, "notes.md"), "artifact-two", "utf8");

		const decisionCfg = makeConfig({
			sessionDir,
			cwd,
			instance_id: "rev",
			node_id: "rev",
			review_plan: {
				max_total_attempts: 4,
				max_total_attempts_source: "built-in",
				node_count: 2,
				loops: [{
					target: "builder",
					reviewer: "rev",
					field: "verdict",
					approve: "approve",
					reject: "reject",
					on_reject: "builder",
					max_revisions: 2,
					members: ["builder", "rev"],
					resume_mode: "clean_slate",
				}],
			},
			output_contract: {
				required_fields: ["findings"],
				require_artifacts: true,
				required_artifact_paths: ["out.txt"],
			},
		});

		const inv = codexDelegateAdapter.buildInvocation(decisionCfg, makeContext({ key: activeKey(decisionCfg) }, sessionDir));
		const schemaFlagIndex = inv.args.indexOf("--output-schema");
		assert.ok(schemaFlagIndex !== -1);
		const schemaPath = inv.args[schemaFlagIndex + 1];
		assert.ok(existsSync(schemaPath));
		const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
			properties: Record<string, unknown>;
			required: string[];
			additionalProperties: boolean;
		};
		assert.equal(schema.additionalProperties, false);
		assert.deepEqual(schema.properties.findings, {});
		assert.ok(schema.required.includes("findings"));
		assert.ok(!("artifacts" in schema.properties));

		writeFileSync(
			join(sessionDir, `${activeKey(decisionCfg)}.codex-last-message.txt`),
			JSON.stringify({
				summary: "Looks good",
				verdict: "approve",
				findings: [],
				artifacts: [
					{ type: "file", path: "./out.txt", description: "duplicate alias" },
					{ type: "file", path: "notes.md", description: "extra note" },
				],
			}),
			"utf8",
		);
		const ok = runStream(decisionCfg, [
			JSON.stringify({ type: "thread.started", thread_id: "thread-dec" }),
			JSON.stringify({ type: "turn.completed" }),
		]);
		assert.equal(ok.result.status, "success");
		assert.equal(ok.result.outputs?.verdict, "approve");
		const paths = (ok.result.artifacts ?? []).map(item => item.path);
		assert.deepEqual(paths, ["out.txt", "notes.md"]);

		// Prose-only verdict must fail closed.
		const proseCfg = makeConfig({ ...decisionCfg, attempt_id: "a2" });
		writeFileSync(join(sessionDir, `${activeKey(proseCfg)}.codex-last-message.txt`), "LGTM, approved!", "utf8");
		const proseFail = runStream(proseCfg, [
			JSON.stringify({ type: "thread.started", thread_id: "thread-prose" }),
			JSON.stringify({ type: "turn.completed" }),
		]);
		assert.equal(proseFail.result.status, "failure");
		assert.equal(proseFail.delegateEvidence?.error_class, "protocol");

		// require_artifacts without required_artifact_paths adds artifacts schema with minItems: 1.
		const noPathCfg = makeConfig({
			sessionDir,
			cwd,
			attempt_id: "a3",
			output_contract: { require_artifacts: true },
		});
		const noPathInv = codexDelegateAdapter.buildInvocation(noPathCfg, makeContext({ key: activeKey(noPathCfg) }, sessionDir));
		const noPathSchema = JSON.parse(readFileSync(noPathInv.args[noPathInv.args.indexOf("--output-schema") + 1], "utf8")) as {
			properties: Record<string, { minItems?: number }>;
			required: string[];
		};
		assert.equal(noPathSchema.properties.artifacts?.minItems, 1);
		assert.ok(noPathSchema.required.includes("artifacts"));
	});
});
