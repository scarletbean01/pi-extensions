import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detectCodexStoredAuth, probeDelegatePreflight } from "./delegate-adapters.ts";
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
import { atomicJson, parseCompletion, resultPath, type WorkerConfig } from "./session-store.ts";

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

function assertOpenAiStrictSchema(schema: unknown, path = "$"): void {
	assert.ok(typeof schema === "object" && schema !== null && !Array.isArray(schema), `${path}: schema must be an object`);
	const obj = schema as Record<string, unknown>;
	assert.ok(Object.keys(obj).length > 0, `${path}: empty untyped {} subschema is forbidden in strict mode`);
	assert.ok("type" in obj, `${path}: subschema must declare "type"`);
	for (const unsupported of ["minLength", "maxLength", "minItems", "maxItems"]) {
		assert.equal(unsupported in obj, false, `${path}: unsupported strict-mode keyword "${unsupported}"`);
	}
	const types = Array.isArray(obj.type) ? obj.type : [obj.type];
	if (types.includes("object")) {
		assert.equal(obj.additionalProperties, false, `${path}: object must set additionalProperties: false`);
		assert.ok(typeof obj.properties === "object" && obj.properties !== null && !Array.isArray(obj.properties), `${path}: object must declare properties`);
		const propKeys = Object.keys(obj.properties as Record<string, unknown>).sort();
		assert.ok(Array.isArray(obj.required), `${path}: object must declare required array`);
		assert.deepEqual([...(obj.required as string[])].sort(), propKeys, `${path}: required must contain every property key exactly`);
		for (const [key, child] of Object.entries(obj.properties as Record<string, unknown>)) {
			assertOpenAiStrictSchema(child, `${path}.properties.${key}`);
		}
	}
	if (types.includes("array")) {
		assert.ok(obj.items !== undefined, `${path}: array schema must declare "items" in strict mode`);
		assertOpenAiStrictSchema(obj.items, `${path}.items`);
	}
}

test("codex preflight checks binary, version floor, and CODEX_API_KEY only without leaking secrets", () => {
	const missingBin = checkCodexPreflight({
		env: { CODEX_API_KEY: "cx-super-secret-value" },
		binaryPath: undefined,
		versionOutput: "codex-cli 0.177.4",
	});
	assert.equal(missingBin.ok, false);
	if (!missingBin.ok) {
		assert.equal(missingBin.errorClass, "configuration");
		assert.match(missingBin.reason, /not found on PATH/);
		assert.doesNotMatch(missingBin.reason, /cx-super-secret-value/);
	}

	const badVersion = checkCodexPreflight({
		env: { CODEX_API_KEY: "cx-super-secret-value" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli unknown",
	});
	assert.equal(badVersion.ok, false);
	if (!badVersion.ok) assert.equal(badVersion.errorClass, "configuration");

	const oldVersion = checkCodexPreflight({
		env: { CODEX_API_KEY: "cx-super-secret-value" },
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
		assert.match(missingCreds.reason, /CODEX_API_KEY/);
		assert.doesNotMatch(missingCreds.reason, /OPENAI_API_KEY/);
		assert.doesNotMatch(missingCreds.reason, /sk-ant-not-codex/);
	}

	// Codex CLI 0.177.4 `codex exec` rejects OPENAI_API_KEY alone with "Not logged in".
	const openAiOnly = checkCodexPreflight({
		env: { OPENAI_API_KEY: "sk-openai-only-secret" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.177.4",
	});
	assert.equal(openAiOnly.ok, false);
	if (!openAiOnly.ok) {
		assert.equal(openAiOnly.errorClass, "configuration");
		assert.match(openAiOnly.reason, /CODEX_API_KEY/);
		assert.doesNotMatch(openAiOnly.reason, /sk-openai-only-secret/);
	}

	const okCodexKey = checkCodexPreflight({
		env: { CODEX_API_KEY: "cx-secret" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.177.4",
	});
	assert.deepEqual(okCodexKey, { ok: true, binaryPath: "/usr/bin/codex", version: "0.177.4" });

	const okStoredAuth = checkCodexPreflight({
		env: {},
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.177.4",
		storedAuthAvailable: true,
	});
	assert.deepEqual(okStoredAuth, { ok: true, binaryPath: "/usr/bin/codex", version: "0.177.4" });

	const openAiWithNoStoredAuth = checkCodexPreflight({
		env: { OPENAI_API_KEY: "sk-openai-only-secret" },
		binaryPath: "/usr/bin/codex",
		versionOutput: "codex-cli 0.177.4",
		storedAuthAvailable: false,
	});
	assert.equal(openAiWithNoStoredAuth.ok, false);
	if (!openAiWithNoStoredAuth.ok) {
		assert.match(openAiWithNoStoredAuth.reason, /codex login/);
		assert.doesNotMatch(openAiWithNoStoredAuth.reason, /OPENAI_API_KEY|sk-openai-only-secret/);
	}
});

test("detectCodexStoredAuth and probeDelegatePreflight detect nonempty regular auth.json without symlinks or reading contents", () => {
	withTempDirs(({ root }) => {
		const binDir = join(root, "bin");
		const homeDir = join(root, "home");
		const codexHome = join(root, "codex-home");
		mkdirSync(binDir, { recursive: true });
		mkdirSync(join(homeDir, ".codex"), { recursive: true });
		mkdirSync(codexHome, { recursive: true });

		const fakeCodex = join(binDir, "codex");
		writeFileSync(fakeCodex, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'codex-cli 0.177.4'; exit 0; fi\nexit 0\n", "utf8");
		chmodSync(fakeCodex, 0o755);
		const baseEnv = { PATH: `${binDir}:/usr/bin:/bin`, HOME: homeDir };

		// Missing file -> false
		assert.equal(detectCodexStoredAuth(baseEnv), false);
		const missing = probeDelegatePreflight("codex", baseEnv);
		assert.equal(missing.ok, false);
		if (!missing.ok) assert.match(missing.reason, /codex login/);

		// Empty file -> false
		const homeAuth = join(homeDir, ".codex", "auth.json");
		writeFileSync(homeAuth, "", "utf8");
		assert.equal(detectCodexStoredAuth(baseEnv), false);

		// Nonempty regular file under HOME/.codex -> true (never read/parsed, so arbitrary bytes pass metadata check)
		writeFileSync(homeAuth, "non-empty-placeholder-do-not-parse", "utf8");
		assert.equal(detectCodexStoredAuth(baseEnv), true);
		assert.equal(probeDelegatePreflight("codex", baseEnv).ok, true);

		// Explicit CODEX_HOME overrides HOME/.codex; directory named auth.json -> false
		const overrideDir = join(codexHome, "auth.json");
		mkdirSync(overrideDir, { recursive: true });
		assert.equal(detectCodexStoredAuth({ ...baseEnv, CODEX_HOME: codexHome }), false);
		rmSync(overrideDir, { recursive: true, force: true });

		// Symlinked auth.json -> false
		const target = join(root, "secret-target.json");
		writeFileSync(target, "secret-never-read", "utf8");
		symlinkSync(target, overrideDir);
		assert.equal(detectCodexStoredAuth({ ...baseEnv, CODEX_HOME: codexHome }), false);
		const symlinkRes = probeDelegatePreflight("codex", { ...baseEnv, CODEX_HOME: codexHome });
		assert.equal(symlinkRes.ok, false);
		if (!symlinkRes.ok) {
			assert.doesNotMatch(symlinkRes.reason, /secret-never-read|secret-target/);
		}
		rmSync(overrideDir, { force: true });

		// Regular nonempty file under CODEX_HOME -> true
		writeFileSync(overrideDir, "stored-login-metadata-only", "utf8");
		assert.equal(detectCodexStoredAuth({ ...baseEnv, CODEX_HOME: codexHome }), true);
		assert.equal(probeDelegatePreflight("codex", { ...baseEnv, CODEX_HOME: codexHome }).ok, true);
	});
});

test("codex invocation propagates non-secret CODEX_HOME when set and omits it when unset", () => {
	withTempDirs(({ sessionDir, cwd }) => {
		const cfg = makeConfig({ sessionDir, cwd });
		const withHome = codexDelegateAdapter.buildInvocation(cfg, makeContext({
			baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/tester", CODEX_HOME: "/custom/codex-home", OPENAI_API_KEY: "sk-leak" },
		}));
		assert.equal(withHome.env.CODEX_HOME, "/custom/codex-home");
		assert.equal(withHome.env.HOME, "/home/tester");
		assert.equal(withHome.env.OPENAI_API_KEY, undefined);

		const withoutHome = codexDelegateAdapter.buildInvocation(cfg, makeContext({
			baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/tester" },
		}));
		assert.equal(withoutHome.env.CODEX_HOME, undefined);
	});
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
		assert.equal(readOnlyInv.env.OPENAI_API_KEY, undefined);
		assert.equal(readOnlyInv.env.ANTHROPIC_API_KEY, undefined);
		assert.equal(readOnlyInv.env.GEMINI_API_KEY, undefined);
		assert.equal(readOnlyInv.env.AWS_SECRET_ACCESS_KEY, undefined);
		assert.equal(readOnlyInv.env.LC_TOKEN_LEAK, undefined);
		assert.equal(readOnlyInv.env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(readOnlyInv.args.filter(arg => arg === "--skip-git-repo-check").length, 1);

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
		["--skip-git-repo-check"],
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
		assert.throws(() => codexDelegateAdapter.validateConfig(makeConfig({
			delegate: {
				harness: "codex",
				permission_posture: posture,
				revision: "fresh",
				inactivity_s: 600,
				extra_flags: ["--strict-config", "--strict-config"],
			},
		})), /duplicate extra_flag "--strict-config"/, `${posture}: duplicate --strict-config`);
		assert.doesNotThrow(() => codexDelegateAdapter.validateConfig(makeConfig({
			delegate: {
				harness: "codex",
				permission_posture: posture,
				revision: "fresh",
				inactivity_s: 600,
				extra_flags: ["--strict-config"],
			},
		})));
	}
	assert.doesNotThrow(() => validateCodexExtraFlags(["--strict-config"], "n1"));
	assert.throws(() => validateCodexExtraFlags(["--strict-config", "--strict-config"], "n1"), /duplicate/);
	withTempDirs(({ sessionDir, cwd }) => {
		const cfg = makeConfig({
			sessionDir,
			cwd,
			delegate: {
				harness: "codex",
				permission_posture: "scoped",
				revision: "fresh",
				inactivity_s: 600,
				extra_flags: ["--strict-config"],
			},
		});
		const inv = codexDelegateAdapter.buildInvocation(cfg, makeContext({}, sessionDir));
		assert.equal(inv.args.filter(arg => arg === "--strict-config").length, 1);
		assert.equal(inv.args.filter(arg => arg === "--skip-git-repo-check").length, 1);
	});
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

	// Transient internal retry diagnostic followed by turn.completed and exit 0 must succeed.
	const retryThenSuccess = runStream(cfg, [
		JSON.stringify({ type: "thread.started", thread_id: "t-retry" }),
		JSON.stringify({ type: "turn.started" }),
		JSON.stringify({ type: "error", message: "Reconnecting... 2/5 (stream disconnected before completion: connection reset)" }),
		JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Recovered and finished." } }),
		JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 10 } }),
	], makeOutcome({ exitCode: 0 }));
	assert.equal(retryThenSuccess.result.status, "success");
	assert.equal(retryThenSuccess.result.summary, "Recovered and finished.");
	assert.equal(retryThenSuccess.delegateEvidence?.error_class, null);
	assert.equal(retryThenSuccess.delegateEvidence?.session_id, "t-retry");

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

test("codex emits OpenAI strict JSON schemas, rejects untyped required_fields, normalizes nulls, and deduplicates normalized paths", () => {
	withTempDirs(({ sessionDir, cwd }) => {
		writeFileSync(join(cwd, "out.txt"), "artifact-one", "utf8");
		writeFileSync(join(cwd, "notes.md"), "artifact-two", "utf8");

		// The strict-schema test helper itself must reject arrays missing `items`.
		assert.throws(() => assertOpenAiStrictSchema({ type: "array" }), /must declare "items"/);

		// required_fields lacking typed properties must be rejected with [verification_evidence].
		assert.throws(() => codexDelegateAdapter.validateConfig(makeConfig({
			sessionDir,
			cwd,
			output_contract: { required_fields: ["untyped_extra"] },
		})), /\[verification_evidence\].*untyped_extra/);

		// User-declared array and object properties lack item/nested schemas and must be rejected for Codex strict output.
		assert.throws(() => codexDelegateAdapter.validateConfig(makeConfig({
			sessionDir,
			cwd,
			output_contract: {
				properties: { tags: { type: "array", required: true, min_length: 1 } },
			},
		})), /\[verification_evidence\].*tags.*"array"/);
		assert.throws(() => codexDelegateAdapter.validateConfig(makeConfig({
			sessionDir,
			cwd,
			output_contract: {
				properties: { meta: { type: "object", required: false } },
			},
		})), /\[verification_evidence\].*meta.*"object"/);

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
				properties: {
					findings: { type: "string", required: true, min_length: 2, max_length: 500 },
					notes: { type: "string", required: false },
					severity: { type: "string", required: false, enum: ["low", "high"] },
				},
				require_artifacts: true,
				required_artifact_paths: ["out.txt"],
			},
		});

		assert.doesNotThrow(() => codexDelegateAdapter.validateConfig(decisionCfg));
		const inv = codexDelegateAdapter.buildInvocation(decisionCfg, makeContext({ key: activeKey(decisionCfg) }, sessionDir));
		const schemaFlagIndex = inv.args.indexOf("--output-schema");
		assert.ok(schemaFlagIndex !== -1);
		const schemaPath = inv.args[schemaFlagIndex + 1];
		assert.ok(existsSync(schemaPath));
		const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
			properties: Record<string, Record<string, unknown>>;
			required: string[];
			additionalProperties: boolean;
		};
		assertOpenAiStrictSchema(schema);
		assert.deepEqual(schema.properties.findings, { type: "string" });
		assert.deepEqual(schema.properties.notes, { type: ["string", "null"] });
		assert.deepEqual(schema.properties.severity, { type: ["string", "null"], enum: ["low", "high", null] });
		assert.ok(!("artifacts" in schema.properties));

		writeFileSync(
			join(sessionDir, `${activeKey(decisionCfg)}.codex-last-message.txt`),
			JSON.stringify({
				summary: "Looks good",
				verdict: "approve",
				findings: "ok",
				notes: null,
				severity: null,
				artifacts: [
					{ type: "file", path: "./out.txt", action: null, description: "duplicate alias" },
					{ type: "file", path: "notes.md", action: null, description: "extra note" },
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
		assert.equal(ok.result.outputs?.findings, "ok");
		assert.equal("notes" in (ok.result.outputs ?? {}), false);
		assert.equal("severity" in (ok.result.outputs ?? {}), false);
		const paths = (ok.result.artifacts ?? []).map(item => item.path);
		assert.deepEqual(paths, ["out.txt", "notes.md"]);

		// F3: required_fields wins over properties[k].required === false (non-null schema, no null stripping).
		const reqWinsCfg = makeConfig({
			sessionDir,
			cwd,
			attempt_id: "a-req-wins",
			output_contract: {
				required_fields: ["notes"],
				properties: {
					notes: { type: "string", required: false },
					optional_note: { type: "string", required: false },
				},
			},
		});
		assert.doesNotThrow(() => codexDelegateAdapter.validateConfig(reqWinsCfg));
		const reqWinsInv = codexDelegateAdapter.buildInvocation(reqWinsCfg, makeContext({ key: activeKey(reqWinsCfg) }, sessionDir));
		const reqWinsSchema = JSON.parse(readFileSync(reqWinsInv.args[reqWinsInv.args.indexOf("--output-schema") + 1], "utf8")) as {
			properties: Record<string, Record<string, unknown>>;
		};
		assertOpenAiStrictSchema(reqWinsSchema);
		assert.deepEqual(reqWinsSchema.properties.notes, { type: "string" });
		assert.deepEqual(reqWinsSchema.properties.optional_note, { type: ["string", "null"] });

		writeFileSync(
			join(sessionDir, `${activeKey(reqWinsCfg)}.codex-last-message.txt`),
			JSON.stringify({ summary: "ok", notes: "present", optional_note: null }),
			"utf8",
		);
		const reqWinsOk = runStream(reqWinsCfg, [
			JSON.stringify({ type: "thread.started", thread_id: "thread-rw-ok" }),
			JSON.stringify({ type: "turn.completed" }),
		]);
		assert.equal(reqWinsOk.result.status, "success");
		assert.equal(reqWinsOk.result.outputs?.notes, "present");
		assert.equal("optional_note" in (reqWinsOk.result.outputs ?? {}), false);

		const reqWinsNullCfg = makeConfig({ ...reqWinsCfg, attempt_id: "a-req-wins-null" });
		writeFileSync(
			join(sessionDir, `${activeKey(reqWinsNullCfg)}.codex-last-message.txt`),
			JSON.stringify({ summary: "bad", notes: null, optional_note: null }),
			"utf8",
		);
		const reqWinsNull = runStream(reqWinsNullCfg, [
			JSON.stringify({ type: "thread.started", thread_id: "thread-rw-null" }),
			JSON.stringify({ type: "turn.completed" }),
		]);
		assert.equal(reqWinsNull.result.status, "failure");
		assert.equal(reqWinsNull.delegateEvidence?.error_class, "protocol");
		assert.match(reqWinsNull.result.detail, /notes/);
		assert.match(reqWinsNull.result.detail, /string/i);
		assert.doesNotMatch(reqWinsNull.result.detail, /missing required/i);

		// Prose-only verdict must fail closed.
		const proseCfg = makeConfig({ ...decisionCfg, attempt_id: "a2" });
		writeFileSync(join(sessionDir, `${activeKey(proseCfg)}.codex-last-message.txt`), "LGTM, approved!", "utf8");
		const proseFail = runStream(proseCfg, [
			JSON.stringify({ type: "thread.started", thread_id: "thread-prose" }),
			JSON.stringify({ type: "turn.completed" }),
		]);
		assert.equal(proseFail.result.status, "failure");
		assert.equal(proseFail.delegateEvidence?.error_class, "protocol");

		// require_artifacts without required_artifact_paths adds strict artifacts schema with nullable path/action/description.
		const noPathCfg = makeConfig({
			sessionDir,
			cwd,
			attempt_id: "a3",
			output_contract: {
				properties: {
					report: { type: "string", required: true },
					optional_note: { type: "string" },
				},
				require_artifacts: true,
			},
		});
		const noPathInv = codexDelegateAdapter.buildInvocation(noPathCfg, makeContext({ key: activeKey(noPathCfg) }, sessionDir));
		const noPathSchema = JSON.parse(readFileSync(noPathInv.args[noPathInv.args.indexOf("--output-schema") + 1], "utf8")) as {
			properties: Record<string, { items?: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } }>;
			required: string[];
		};
		assertOpenAiStrictSchema(noPathSchema);
		assert.ok(noPathSchema.required.includes("artifacts"));
		assert.deepEqual(noPathSchema.properties.artifacts?.items?.required, ["type", "path", "action", "description"]);
		assert.deepEqual(noPathSchema.properties.artifacts?.items?.properties.path, { type: ["string", "null"] });
		assert.deepEqual(noPathSchema.properties.artifacts?.items?.properties.action, { type: ["string", "null"] });
		assert.deepEqual(noPathSchema.properties.artifacts?.items?.properties.description, { type: ["string", "null"] });
		assert.equal(noPathSchema.properties.artifacts?.items?.additionalProperties, false);
	});
});

test("node-runner runs scripted fake codex end-to-end across -o output, transient retry, argv, and transcript", () => {
	withTempDirs(({ root, sessionDir, cwd }) => {
		const binDir = join(root, "bin");
		const argvLog = join(root, "codex-argv.jsonl");
		mkdirSync(binDir, { recursive: true });
		const fakeCodexPath = join(binDir, "codex");
		writeFileSync(fakeCodexPath, `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + "\\n");
const oIdx = args.indexOf("-o");
const outPath = oIdx !== -1 ? args[oIdx + 1] : null;
if (outPath) writeFileSync(outPath, "Initial OK", "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-runner-1" }));
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "error", message: "Reconnecting... 1/5 (stream disconnected before completion)" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "stream initial" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } }));
`, "utf8");
		chmodSync(fakeCodexPath, 0o755);

		const identity = { run_id: "runner-codex", node_id: "codex-node", persona_name: "delegate", instance_id: "a1-codex", attempt_id: "a1-codex" };
		const configPath = join(sessionDir, "config.json");
		atomicJson(configPath, {
			...identity,
			task_id: identity.run_id,
			version: 12,
			kind: "delegate",
			runner_kinds: ["delegate"],
			runner_extensions: { delegate_evidence: 1 },
			delegate: {
				harness: "codex",
				permission_posture: "scoped",
				revision: "fresh",
				inactivity_s: 10,
			},
			token: "runner-token",
			topology: "chain",
			session_dir: sessionDir,
			project_cwd: cwd,
			coms_dir: join(root, "coms"),
			coms_project: "proj",
			ready_timeout_ms: 3000,
			task_timeout_ms: 8000,
			sub_task: "Do first pass.",
		});
		atomicJson(join(sessionDir, "release.json"), { task_id: identity.run_id, token: "runner-token" });

		const env = {
			...process.env,
			PATH: `${binDir}:${process.env.PATH ?? ""}`,
			CODEX_API_KEY: "cx-fake-test-key",
		};
		const child = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", configPath], {
			cwd,
			env,
			timeout: 10_000,
			encoding: "utf8",
		});
		assert.equal(child.status, 0, child.stderr || String(child.error));

		const complete = parseCompletion(JSON.parse(readFileSync(resultPath(sessionDir, "a1-codex"), "utf8")), {
			task_id: identity.run_id,
			token: "runner-token",
			identity,
			kind: "delegate",
			version: 12,
			runner_kinds: ["delegate"],
			runner_extensions: { delegate_evidence: 1 },
		});
		assert.equal(complete.result.status, "success");
		assert.equal(complete.result.summary, "Initial OK");
		assert.equal(complete.delegate_evidence?.session_id, "thread-runner-1");
		assert.equal(complete.delegate_evidence?.cli_version, null);
		assert.equal(complete.delegate_evidence?.error_class, null);
		assert.equal(complete.delegate_evidence?.usage.input_tokens, 60);
		assert.equal(complete.delegate_evidence?.usage.cached_input_tokens, 40);
		assert.equal(complete.delegate_evidence?.usage.output_tokens, 20);
		assert.ok(complete.delegate_evidence?.transcript_path);
		assert.ok(existsSync(join(sessionDir, complete.delegate_evidence!.transcript_path)));

		const argvLines = readFileSync(argvLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
		assert.equal(argvLines.length, 1);
		const args = argvLines[0];
		assert.equal(args[0], "exec");
		assert.ok(args.includes("--json"));
		assert.ok(args.includes("--skip-git-repo-check"));
		assert.equal(args.filter(a => a === "--skip-git-repo-check").length, 1);
		assert.ok(args.includes("--ephemeral"));
		assert.equal(args[args.indexOf("-s") + 1], "read-only");
		assert.ok(args.includes("-o"));
		assert.equal(args[args.length - 2], "--");
	});
});

test("codex invocation delivers pinned factory knowledge index path without bootstrap_read_input", () => {
	withTempDirs(({ sessionDir, cwd }) => {
		const cfg = makeConfig({
			session_dir: sessionDir,
			project_cwd: cwd,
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
		const inv = codexDelegateAdapter.buildInvocation(cfg, makeContext({}, sessionDir));
		const expectedIndex = join(sessionDir, "factory-knowledge", "index.json");
		const devInstrArg = inv.args.find(a => a.startsWith("developer_instructions="))!;
		const userPrompt = inv.args[inv.args.length - 1]!;
		assert.doesNotMatch(devInstrArg, /bootstrap_read_input/);
		assert.doesNotMatch(userPrompt, /bootstrap_read_input/);
		assert.doesNotMatch(devInstrArg, /\.pi\/factory-knowledge/);
		assert.doesNotMatch(userPrompt, /\.pi\/factory-knowledge/);
		assert.ok(devInstrArg.includes(expectedIndex));
		assert.ok(userPrompt.includes(`Factory knowledge index: ${expectedIndex}`));
	});
});

test("codex delegate prompt names no bootstrap_* tool for a structured-review decision in a collaborative run", () => {
	withTempDirs(({ sessionDir, cwd }) => {
		const config = makeConfig({
			instance_id: "a1-review", node_id: "review", attempt_id: "a1-review", sessionDir, cwd,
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
		const context = makeContext({}, sessionDir);
		context.delegateInputs!.taskInput.roster = config.roster!;
		const inv = codexDelegateAdapter.buildInvocation(config, context);
		const text = JSON.stringify(inv);
		assert.match(text, /coordination happens through your final result/);
		assert.doesNotMatch(text, /bootstrap_[a-z_]+/);
	});
});
