import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	checkClaudePreflight,
	CLAUDE_DELEGATE_CAPABILITIES,
	CLAUDE_SUBSCRIPTION_ISOLATION,
	claudeDelegateAdapter,
} from "./delegate-claude.ts";
import { openDelegateTranscript, supportsDelegateTranscripts } from "./delegate-transcript.ts";
import { formatPeerDataSection } from "./contracts.ts";
import { checkDelegateEvidence } from "./delegate-evidence.ts";
import { probeDelegatePreflight } from "./delegate-adapters.ts";
import type { DelegateInputs } from "./delegate-inputs.ts";
import type { NodeRunnerInvocationContext, NodeRunnerProcessOutcome } from "./node-runner-contract.ts";
import type { WorkerConfig } from "./session-store.ts";
import {
	CLAUDE_AUTH_STATUS_API_KEY,
	CLAUDE_AUTH_STATUS_SIGNED_OUT,
	CLAUDE_AUTH_STATUS_SUBSCRIPTION,
} from "./test-support/claude-auth-status-fixtures.ts";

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

const subscriptionProbe = { binaryPath: "/usr/bin/claude", versionOutput: "2.1.353 (Claude Code)", auth: "subscription" as const };

test("claude subscription preflight accepts a stored subscription login and ignores an exported API key", () => {
	const result = checkClaudePreflight({
		...subscriptionProbe,
		env: { ANTHROPIC_API_KEY: "sk-ant-do-not-print" },
		authStatusOutput: CLAUDE_AUTH_STATUS_SUBSCRIPTION,
	});
	assert.deepEqual(result, { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.353" });
});

test("claude subscription preflight fails closed as [configuration] telling the operator how to sign in and check", () => {
	const cases: Array<[string, string | undefined, RegExp]> = [
		["signed out", CLAUDE_AUTH_STATUS_SIGNED_OUT, /signed out|not signed in/i],
		["API-key login instead of a subscription", CLAUDE_AUTH_STATUS_API_KEY, /api_key/],
		["auth status unavailable", undefined, /could not determine|unavailable/i],
		["auth status not JSON", "Error: something broke", /could not determine|unavailable/i],
	];
	for (const [label, authStatusOutput, reason] of cases) {
		const result = checkClaudePreflight({ ...subscriptionProbe, env: { ANTHROPIC_API_KEY: "sk-ant-do-not-print" }, authStatusOutput });
		assert.equal(result.ok, false, label);
		if (result.ok) continue;
		assert.equal(result.errorClass, "configuration", label);
		assert.match(result.reason, reason, label);
		assert.match(result.reason, /claude auth login/, label);
		assert.match(result.reason, /claude auth status/, label);
		assert.match(result.reason, /api_key/, `${label}: names the explicit opt-out`);
		assert.doesNotMatch(result.reason, /sk-ant-do-not-print/, label);
	}
});

test("claude subscription preflight checks the executable, then the version, before auth", () => {
	const missing = checkClaudePreflight({ ...subscriptionProbe, binaryPath: undefined, versionOutput: undefined, env: {}, authStatusOutput: CLAUDE_AUTH_STATUS_SIGNED_OUT });
	assert.ok(!missing.ok && /not found/i.test(missing.reason));
	const old = checkClaudePreflight({ ...subscriptionProbe, versionOutput: "2.1.339 (Claude Code)", env: {}, authStatusOutput: CLAUDE_AUTH_STATUS_SIGNED_OUT });
	assert.ok(!old.ok && /2\.1\.340/.test(old.reason));
});

test("claude subscription preflight accepts a supplied CLAUDE_CODE_OAUTH_TOKEN without a stored login", () => {
	const result = checkClaudePreflight({
		...subscriptionProbe,
		env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-do-not-print" },
		passthroughEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
		authStatusOutput: CLAUDE_AUTH_STATUS_SIGNED_OUT,
	});
	assert.deepEqual(result, { ok: true, binaryPath: "/usr/bin/claude", version: "2.1.353" });
	// An ambient token that the node would not receive is not a login.
	const ambient = checkClaudePreflight({
		...subscriptionProbe,
		env: { CLAUDE_CODE_OAUTH_TOKEN: "oauth-do-not-print" },
		authStatusOutput: CLAUDE_AUTH_STATUS_SIGNED_OUT,
	});
	assert.equal(ambient.ok, false);
	// Passing the name through without a value is not a token either.
	const empty = checkClaudePreflight({ ...subscriptionProbe, env: {}, passthroughEnv: ["CLAUDE_CODE_OAUTH_TOKEN"], authStatusOutput: CLAUDE_AUTH_STATUS_SIGNED_OUT });
	assert.equal(empty.ok, false);
});

test("claude subscription preflight never falls back to API-key credentials or providers", () => {
	const result = checkClaudePreflight({
		...subscriptionProbe,
		env: { ANTHROPIC_API_KEY: "sk-ant-valid", ANTHROPIC_AUTH_TOKEN: "tok", CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
		authStatusOutput: CLAUDE_AUTH_STATUS_SIGNED_OUT,
	});
	assert.equal(result.ok, false);
});

/** A fake `claude` on PATH: `--version`, and `auth status` whose answer depends on the probe's environment, logging what it saw. */
function installFakeClaude(t: test.TestContext, version = "2.1.353 (Claude Code)"): { pathEnv: string; home: string; dir: string; probeLog: () => Array<{ args: string[]; anthropicOrProviderEnv: string[]; hasHome: boolean; envNames: string[] }> } {
	const dir = mkdtempSync(join(tmpdir(), "claude-probe-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const home = join(dir, "home");
	mkdirSync(home);
	const logFile = join(dir, "calls.ndjson");
	writeFileSync(join(dir, "claude"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const seen = Object.keys(process.env).filter(name => /^ANTHROPIC_|^CLAUDE_CODE_USE_|^CLAUDE_CODE_OAUTH_TOKEN$/.test(name));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, anthropicOrProviderEnv: seen, hasHome: Boolean(process.env.HOME), envNames: Object.keys(process.env) }) + "\\n");
if (args[0] === "--version") { console.log(${JSON.stringify(version)}); process.exit(0); }
if (args[0] === "auth" && args[1] === "status") {
	if (seen.some(name => name.startsWith("ANTHROPIC_"))) { console.log(${JSON.stringify(CLAUDE_AUTH_STATUS_API_KEY)}); process.exit(0); }
	if (process.env.HOME && fs.existsSync(path.join(process.env.HOME, "signed-in"))) { console.log(${JSON.stringify(CLAUDE_AUTH_STATUS_SUBSCRIPTION)}); process.exit(0); }
	console.log(${JSON.stringify(CLAUDE_AUTH_STATUS_SIGNED_OUT)}); process.exit(1);
}
process.exit(2);
`, "utf8");
	chmodSync(join(dir, "claude"), 0o755);
	const probeLog = () => {
		try {
			return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
		} catch {
			return [];
		}
	};
	return { pathEnv: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, home, dir, probeLog };
}

test("shared probe seam hands a subscription login to the preflight, probing with no ANTHROPIC_* or provider variables", t => {
	const fake = installFakeClaude(t);
	writeFileSync(join(fake.home, "signed-in"), "x");
	const env = {
		PATH: fake.pathEnv,
		HOME: fake.home,
		ANTHROPIC_API_KEY: "sk-ant-do-not-print",
		ANTHROPIC_AUTH_TOKEN: "tok-do-not-print",
		CLAUDE_CODE_USE_BEDROCK: "1",
		CLAUDE_CODE_OAUTH_TOKEN: "oauth-do-not-print",
	};
	const result = probeDelegatePreflight("claude", env, { auth: "subscription" });
	assert.equal(result.ok, true);
	const statusCalls = fake.probeLog().filter(call => call.args[0] === "auth");
	assert.equal(statusCalls.length, 1);
	assert.deepEqual(statusCalls[0].args, ["auth", "status"]);
	assert.deepEqual(statusCalls[0].anthropicOrProviderEnv, []);
	assert.equal(statusCalls[0].hasHome, true);
});

test("shared probe seam probes with exactly the environment the node run gets, so CLAUDE_CONFIG_DIR is treated alike", t => {
	const fake = installFakeClaude(t);
	writeFileSync(join(fake.home, "signed-in"), "x");
	const dir = makeTempDir(t);
	const base = {
		PATH: fake.pathEnv,
		HOME: fake.home,
		XDG_CONFIG_HOME: "/xdg/config",
		CLAUDE_CONFIG_DIR: "/other/account",
		SOME_AMBIENT: "1",
		CLAUDE_CODE_OAUTH_TOKEN: "oauth-do-not-print",
	};
	for (const passthrough of [undefined, ["CLAUDE_CONFIG_DIR"]]) {
		const settings = { auth: "subscription" as const, ...(passthrough ? { passthrough_env: passthrough } : {}) };
		const nodeEnv = claudeDelegateAdapter.buildInvocation(subscriptionConfig(dir, settings), makeContext(dir, { baseEnv: base })).env;
		const before = fake.probeLog().length;
		probeDelegatePreflight("claude", base, settings);
		const probe = fake.probeLog().slice(before).find(call => call.args[0] === "auth");
		assert.ok(probe, "auth status was probed");
		const label = `passthrough ${JSON.stringify(passthrough ?? null)}`;
		// CLAUDE_CONFIG_DIR reaches the probe exactly when it reaches the node, and nothing else outside the node's environment does.
		assert.equal(probe.envNames.includes("CLAUDE_CONFIG_DIR"), "CLAUDE_CONFIG_DIR" in nodeEnv, label);
		assert.equal(probe.envNames.includes("SOME_AMBIENT"), false, label);
		assert.equal(probe.envNames.includes("CLAUDE_CODE_OAUTH_TOKEN"), false, label);
		assert.equal(probe.envNames.includes("XDG_CONFIG_HOME"), true, label);
		for (const name of probe.envNames) assert.ok(name in nodeEnv, `${label}: probe saw ${name} which the node env lacks`);
	}
});

test("shared probe seam reports a signed-out subscription as [configuration] with sign-in guidance, never falling back to the API key", t => {
	const fake = installFakeClaude(t);
	const result = probeDelegatePreflight("claude", { PATH: fake.pathEnv, HOME: fake.home, ANTHROPIC_API_KEY: "sk-ant-do-not-print" }, { auth: "subscription" });
	assert.equal(result.ok, false);
	if (result.ok) return;
	assert.equal(result.errorClass, "configuration");
	assert.match(result.reason, /claude auth login/);
	assert.match(result.reason, /claude auth status/);
	assert.doesNotMatch(result.reason, /sk-ant-do-not-print/);
});

test("shared probe seam reports a missing claude executable as [configuration] for subscription", t => {
	const dir = mkdtempSync(join(tmpdir(), "claude-probe-empty-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = probeDelegatePreflight("claude", { PATH: dir, HOME: dir }, { auth: "subscription" });
	assert.equal(result.ok, false);
	if (!result.ok) {
		assert.equal(result.errorClass, "configuration");
		assert.match(result.reason, /not found/i);
	}
});

test("shared probe seam accepts a supplied CLAUDE_CODE_OAUTH_TOKEN through passthrough_env without a stored login", t => {
	const fake = installFakeClaude(t);
	const env = { PATH: fake.pathEnv, HOME: fake.home, CLAUDE_CODE_OAUTH_TOKEN: "oauth-do-not-print" };
	assert.equal(probeDelegatePreflight("claude", env, { auth: "subscription", passthrough_env: ["CLAUDE_CODE_OAUTH_TOKEN"] }).ok, true);
	assert.equal(probeDelegatePreflight("claude", env, { auth: "subscription" }).ok, false);
});

test("shared probe seam leaves api_key and unset-auth Claude preflight exactly as before, without an auth-status probe", t => {
	const fake = installFakeClaude(t);
	const env = { PATH: fake.pathEnv, HOME: fake.home, ANTHROPIC_API_KEY: "sk-ant-valid" };
	assert.equal(probeDelegatePreflight("claude", env).ok, true);
	assert.equal(probeDelegatePreflight("claude", env, { auth: "api_key" }).ok, true);
	const noKey = probeDelegatePreflight("claude", { PATH: fake.pathEnv, HOME: fake.home }, { auth: "api_key" });
	assert.equal(noKey.ok, false);
	assert.deepEqual(fake.probeLog().filter(call => call.args[0] === "auth"), []);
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

function subscriptionConfig(dir: string, delegate: Partial<NonNullable<WorkerConfig["delegate"]>> = {}): WorkerConfig {
	const base = makeConfig(dir);
	return makeConfig(dir, { delegate: { ...base.delegate!, auth: "subscription", ...delegate } });
}

const bypassPolicy = { permission_posture: "bypass" as const, write_scope: { mode: "blocking" as const, paths: [] as string[] } };

function flagValue(args: readonly string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index < 0 ? undefined : args[index + 1];
}

test("claude subscription delegate validates and drops --bare while keeping the invocation shape", t => {
	const dir = makeTempDir(t);
	const config = subscriptionConfig(dir);
	assert.doesNotThrow(() => claudeDelegateAdapter.validateConfig(config));
	const { args, command } = claudeDelegateAdapter.buildInvocation(config, makeContext(dir));
	assert.equal(command, "claude");
	assert.ok(!args.includes("--bare"));
	assert.equal(flagValue(args, "--output-format"), "stream-json");
	assert.equal(flagValue(args, "--permission-prompts"), "none");
	assert.equal(flagValue(args, "--system-prompt-snapshot"), "on");
	assert.equal(flagValue(args, "--add-dir"), dir);
	assert.equal(flagValue(args, "--model"), "claude-sonnet-5-5");
	assert.equal(args[args.length - 2], "--");
});

test("claude subscription delegate applies the same isolation flags in scoped and bypass, and scoped keeps its restrictions", t => {
	const dir = makeTempDir(t);
	const scoped = claudeDelegateAdapter.buildInvocation(subscriptionConfig(dir), makeContext(dir)).args;
	const bypass = claudeDelegateAdapter.buildInvocation(
		subscriptionConfig(dir, { permission_posture: "bypass" }),
		makeContext(dir, { delegatePolicy: bypassPolicy }),
	).args;
	for (const args of [scoped, bypass]) {
		assert.equal(flagValue(args, "--setting-sources"), "", "ignore user, project and local setting sources");
		assert.ok(args.includes("--disable-slash-commands"), "disable slash commands and skills");
		assert.ok(args.includes("--no-chrome"), "disable Claude in Chrome");
	}
	assert.ok(scoped.includes("--restricted"));
	assert.ok(scoped.includes("--strict-mcp-config"));
	assert.equal(flagValue(scoped, "--permission-mode"), "dontAsk");
	assert.equal(flagValue(scoped, "--tools"), "Read,Grep,Glob");
	assert.ok(!scoped.includes("--dangerously-skip-permissions"));
	assert.ok(bypass.includes("--dangerously-skip-permissions"));
	assert.ok(!bypass.includes("--restricted"));
	assert.ok(!bypass.includes("--strict-mcp-config"));
	const writable = claudeDelegateAdapter.buildInvocation(subscriptionConfig(dir), makeContext(dir, {
		delegatePolicy: { permission_posture: "scoped", write_scope: { mode: "blocking", paths: ["src/index.ts"] } },
	})).args;
	assert.equal(flagValue(writable, "--permission-mode"), "acceptEdits");
	assert.equal(flagValue(writable, "--tools"), "Read,Grep,Glob,Edit,Write");
});

test("claude subscription isolation set is pinned to what the live probe showed necessary and sufficient", () => {
	// Pinned from delegate-claude-live.test.ts on Claude Code 2.1.353. Change it only with a new live run.
	const pinnedFlags = ["--setting-sources", "", "--disable-slash-commands", "--no-chrome"];
	assert.deepEqual(CLAUDE_SUBSCRIPTION_ISOLATION, {
		flags: pinnedFlags,
		env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" },
	});
	const dir = mkdtempSync(join(tmpdir(), "claude-adapter-test-"));
	try {
		for (const posture of ["scoped", "bypass"] as const) {
			const { args } = claudeDelegateAdapter.buildInvocation(
				subscriptionConfig(dir, { permission_posture: posture }),
				makeContext(dir, { delegatePolicy: { permission_posture: posture, write_scope: { mode: "blocking", paths: [] } } }),
			);
			const start = args.indexOf("--setting-sources");
			assert.deepEqual(args.slice(start, start + 4), pinnedFlags, posture);
			assert.ok(!args.includes("--safe-mode"), `${posture}: --safe-mode is not part of the set`);
			assert.ok(!args.includes("--bare"), posture);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const hostileBaseEnv = {
	PATH: "/usr/bin:/bin",
	HOME: "/tmp/home",
	ANTHROPIC_API_KEY: "sk-ant-test-secret",
	ANTHROPIC_AUTH_TOKEN: "auth-token-secret",
	ANTHROPIC_BASE_URL: "https://proxy.invalid",
	ANTHROPIC_FOUNDRY_API_KEY: "foundry-secret",
	ANTHROPIC_FOUNDRY_RESOURCE: "res",
	ANTHROPIC_VERTEX_PROJECT_ID: "proj",
	CLAUDE_CODE_USE_BEDROCK: "1",
	CLAUDE_CODE_USE_VERTEX: "1",
	CLAUDE_CODE_USE_FOUNDRY: "1",
	AWS_REGION: "us-east-1",
	AWS_PROFILE: "example",
	AWS_ACCESS_KEY_ID: "aws-key",
	AWS_SECRET_ACCESS_KEY: "aws-secret",
	AWS_BEARER_TOKEN_BEDROCK: "bedrock-tok",
	CLOUD_ML_REGION: "us-east5",
	GOOGLE_APPLICATION_CREDENTIALS: "/tmp/gcp.json",
	CLAUDE_CODE_OAUTH_TOKEN: "oauth-ambient-secret",
	GITHUB_TOKEN: "gh-secret",
	XDG_TEST_TOKEN: "xdg-secret",
	ARBITRARY_VALUE: "drop-me",
};

test("claude subscription environment carries no Anthropic, provider or token-shaped variable", t => {
	const dir = makeTempDir(t);
	for (const posture of ["scoped", "bypass"] as const) {
		const { env } = claudeDelegateAdapter.buildInvocation(
			subscriptionConfig(dir, { permission_posture: posture }),
			makeContext(dir, { baseEnv: hostileBaseEnv, delegatePolicy: { permission_posture: posture, write_scope: { mode: "blocking", paths: [] } } }),
		);
		const names = Object.keys(env);
		assert.deepEqual(names.filter(name => /^ANTHROPIC_|^CLAUDE_CODE_USE_|^AWS_|^CLOUD_ML_|^GOOGLE_/.test(name)), [], posture);
		assert.deepEqual(names.filter(name => /(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name)), [], posture);
		assert.equal(env.ARBITRARY_VALUE, undefined, posture);
		assert.equal(env.HOME, "/tmp/home", posture);
		assert.equal(env.GIT_TERMINAL_PROMPT, "0", posture);
		assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1", posture);
		assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1", posture);
	}
});

test("claude subscription scoped delegate receives passthrough_env (the setup-token route) but never an Anthropic credential", t => {
	const dir = makeTempDir(t);
	const { env } = claudeDelegateAdapter.buildInvocation(
		subscriptionConfig(dir, { passthrough_env: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK"] }),
		makeContext(dir, { baseEnv: hostileBaseEnv }),
	);
	assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "oauth-ambient-secret");
	assert.equal(env.ANTHROPIC_API_KEY, undefined);
	assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
	assert.equal(env.GITHUB_TOKEN, undefined);
});

test("claude subscription bypass delegate rejects extra passthrough_env", t => {
	const dir = makeTempDir(t);
	const config = subscriptionConfig(dir, { permission_posture: "bypass", passthrough_env: ["CLAUDE_CODE_OAUTH_TOKEN"] });
	assert.throws(() => claudeDelegateAdapter.validateConfig(config), /passthrough_env/);
	const { env } = claudeDelegateAdapter.buildInvocation(
		subscriptionConfig(dir, { permission_posture: "bypass" }),
		makeContext(dir, { baseEnv: hostileBaseEnv, delegatePolicy: bypassPolicy }),
	);
	assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test("claude api_key delegate carries none of the subscription isolation flags", t => {
	const dir = makeTempDir(t);
	const { args } = claudeDelegateAdapter.buildInvocation(makeConfig(dir), makeContext(dir));
	for (const flag of ["--setting-sources", "--disable-slash-commands", "--no-chrome"]) assert.ok(!args.includes(flag), flag);
});

test("claude subscription delegate reports session id and token telemetry from the stream", t => {
	const dir = makeTempDir(t);
	const stream = claudeDelegateAdapter.openEventStream!(subscriptionConfig(dir));
	const events = [
		{ type: "system", subtype: "init", session_id: "sess-sub", claude_code_version: "2.1.353", model: "claude-sonnet-5-5" },
		{ type: "result", subtype: "success", is_error: false, session_id: "sess-sub", result: "Done.", usage: { input_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 11 } },
	];
	for (const event of events) assert.equal(stream.onLine(JSON.stringify(event)), true);
	const out = stream.finish(makeOutcome(), transcriptMeta);
	assert.equal(out.result.status, "success");
	assert.equal(out.delegateEvidence?.session_id, "sess-sub");
	assert.equal(out.delegateEvidence?.cli_version, "2.1.353");
	assert.deepEqual(out.delegateEvidence?.usage, {
		input_tokens: 7,
		cached_input_tokens: 3,
		cache_write_tokens: 2,
		output_tokens: 11,
		model: "claude-sonnet-5-5",
		model_source: "reported",
	});
});

test("claude subscription delegate keeps resume, structured output and review decisions working", t => {
	const dir = makeTempDir(t);
	const resume = claudeDelegateAdapter.buildInvocation(
		subscriptionConfig(dir, { revision: "resume" }),
		makeContext(dir, { delegateResume: { session_id: "sess-123", system_prompt: "PINNED SYSTEM PROMPT" } }),
	);
	assert.equal(flagValue(resume.args, "--resume"), "sess-123");
	assert.equal(flagValue(resume.args, "--system-prompt"), "PINNED SYSTEM PROMPT");
	assert.equal(flagValue(resume.args, "--system-prompt-snapshot"), "on");
	assert.ok(!resume.args.includes("--no-session-persistence"));
	assert.ok(!resume.args.includes("--bare"));

	const structured = claudeDelegateAdapter.buildInvocation(
		subscriptionConfig(dir),
		makeContext(dir),
	);
	assert.ok(structured.args.includes("--no-session-persistence"));

	const withContract = claudeDelegateAdapter.buildInvocation(
		{ ...subscriptionConfig(dir), output_contract: { required_fields: ["summary"], properties: { summary: { type: "string" } } } },
		makeContext(dir),
	);
	const schema = JSON.parse(flagValue(withContract.args, "--json-schema")!);
	assert.deepEqual(schema.required, ["summary"]);

	const reviewPlan = {
		version: 1 as const,
		loops: [{ id: "loop-1", target: "impl", reviewer: "a1-impl", field: "verdict", approve: "approve", reject: "reject", on_reject: "impl", max_revisions: 1, members: ["impl", "a1-impl"], resume_mode: "resumable_session" as const }],
	};
	const decision = claudeDelegateAdapter.buildInvocation(
		{ ...subscriptionConfig(dir), review_plan: reviewPlan },
		makeContext(dir),
	);
	const decisionSchema = JSON.parse(flagValue(decision.args, "--json-schema")!);
	assert.deepEqual(decisionSchema.properties.verdict.enum, ["approve", "reject"]);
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

test("claude merges discovered and declared artifacts that differ only by path normalization", t => {
	const dir = makeTempDir(t);
	writeFileSync(join(dir, "out.txt"), "required output\n");
	writeFileSync(join(dir, "notes.md"), "extra notes\n");
	const cfg = makeConfig(dir, { output_contract: { required_artifact_paths: ["out.txt"] } });
	const stream = claudeDelegateAdapter.openEventStream!(cfg);
	stream.onLine(JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		structured_output: {
			summary: "Wrote outputs",
			artifacts: [{ type: "file", path: "./out.txt", action: "created" }, { type: "file", path: "notes.md", action: "created" }],
		},
	}));
	const out = stream.finish(makeOutcome(), transcriptMeta);
	assert.equal(out.result.status, "success");
	assert.deepEqual(out.result.artifacts?.map(a => a.path).sort(), ["notes.md", "out.txt"]);
});

test("delegate peer data hints never suggest bootstrap_read_input when retrievalChannel is file", t => {
	const dir = makeTempDir(t);
	const cfg = makeConfig(dir);
	const result = { agent_name: "implementer", node_id: "up", status: "success" as const, summary: "x".repeat(200_000) };
	const params = {
		config: cfg,
		predecessorResults: [{ instanceId: "a1-up", nodeId: "up", path: join(dir, "a1-up.result.json"), result }],
	};
	assert.match(formatPeerDataSection(params), /bootstrap_read_input/);
	const delegateText = formatPeerDataSection({ ...params, retrievalChannel: "file" });
	assert.match(delegateText, /Truncated at/);
	assert.doesNotMatch(delegateText, /bootstrap_read_input/);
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

function finishedEvidence(config: WorkerConfig, invocationEnv?: NodeJS.ProcessEnv) {
	const stream = invocationEnv === undefined
		? claudeDelegateAdapter.openEventStream!(config)
		: claudeDelegateAdapter.openEventStream!(config, { command: "claude", args: [], cwd: config.project_cwd, env: invocationEnv, stdin: "ignore", captureLimitBytes: 0 });
	const events = [
		{ type: "system", subtype: "init", session_id: "sess-auth", claude_code_version: "2.1.353", model: "claude-sonnet-5-5" },
		{ type: "result", subtype: "success", is_error: false, session_id: "sess-auth", result: "Done.", usage: { input_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 11 } },
	];
	for (const event of events) stream.onLine(JSON.stringify(event));
	return stream.finish(makeOutcome(), transcriptMeta).delegateEvidence;
}

test("claude delegate evidence records the subscription Auth mode and no provider", t => {
	const evidence = finishedEvidence(subscriptionConfig(makeTempDir(t)));
	assert.equal(evidence?.auth, "subscription");
	assert.equal(evidence?.provider, undefined);
});

test("claude delegate evidence records the resolved api_key Auth mode, explicit or unset", t => {
	const dir = makeTempDir(t);
	assert.equal(finishedEvidence(makeConfig(dir))?.auth, "api_key");
	const explicit = makeConfig(dir, { delegate: { ...makeConfig(dir).delegate!, auth: "api_key" } });
	assert.equal(finishedEvidence(explicit)?.auth, "api_key");
});

test("claude delegate evidence names the active cloud provider from the invocation environment", t => {
	const dir = makeTempDir(t);
	const providers: Array<[string, string]> = [["CLAUDE_CODE_USE_BEDROCK", "bedrock"], ["CLAUDE_CODE_USE_VERTEX", "vertex"], ["CLAUDE_CODE_USE_FOUNDRY", "foundry"]];
	for (const [variable, provider] of providers) {
		const evidence = finishedEvidence(makeConfig(dir), { PATH: "/usr/bin", [variable]: "1" });
		assert.equal(evidence?.auth, "api_key");
		assert.equal(evidence?.provider, provider);
	}
	assert.equal(finishedEvidence(makeConfig(dir), { PATH: "/usr/bin", ANTHROPIC_API_KEY: "sk-test" })?.provider, undefined);
});

test("claude subscription invocation scrubs provider switches, so no provider is ever reported for it", t => {
	const dir = makeTempDir(t);
	const ambient = { PATH: "/usr/bin", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "true", CLAUDE_CODE_USE_FOUNDRY: "1" };
	const switches = Object.keys(ambient).filter(name => name.startsWith("CLAUDE_CODE_USE_"));
	for (const posture of ["scoped", "bypass"] as const) {
		for (const passthrough of [undefined, switches]) {
			// bypass nodes take no passthrough_env, so only scoped ones are offered the switches by name.
			if (posture === "bypass" && passthrough) continue;
			const config = subscriptionConfig(dir, { permission_posture: posture, ...(passthrough ? { passthrough_env: passthrough } : {}) });
			const { env } = claudeDelegateAdapter.buildInvocation(config, makeContext(dir, { baseEnv: ambient, delegatePolicy: { permission_posture: posture, write_scope: { mode: "blocking", paths: [] } } }));
			const label = `${posture} passthrough=${JSON.stringify(passthrough ?? null)}`;
			for (const name of switches) assert.equal(env[name], undefined, `${label}: ${name} must not reach a subscription node`);
			// Even if a switch did reach the stream (a regression in the scrub), a subscription record must carry no provider.
			assert.equal(finishedEvidence(config, { ...env, ...ambient })?.provider, undefined, label);
		}
	}
});

function finishWithInit(config: WorkerConfig, init: Record<string, unknown>) {
	const stream = claudeDelegateAdapter.openEventStream!(config);
	stream.onLine(JSON.stringify({ type: "system", subtype: "init", session_id: "sess-src", claude_code_version: "2.1.353", model: "claude-sonnet-5-5", ...init }));
	stream.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "sess-src", result: "Done.", usage: {} }));
	return stream.finish(makeOutcome(), transcriptMeta);
}

test("claude subscription attempt fails as [configuration] when init reports an API-key credential source", t => {
	const dir = makeTempDir(t);
	for (const source of ["ANTHROPIC_API_KEY", "apiKeyHelper", "/odd value"]) {
		const { result, delegateEvidence } = finishWithInit(subscriptionConfig(dir), { apiKeySource: source });
		assert.equal(result.status, "failure", source);
		assert.equal(delegateEvidence?.error_class, "configuration", source);
		assert.match(result.summary, /subscription/i, source);
		assert.match(result.summary, /credential source/i, source);
		assert.doesNotMatch(result.summary, /odd value/, "an unrecognised source name is not echoed");
	}
	const ok = finishWithInit(subscriptionConfig(dir), { apiKeySource: "none" });
	assert.equal(ok.result.status, "success");
	assert.equal(finishWithInit(subscriptionConfig(dir), {}).result.status, "success", "an init event without the field (older CLI) is not a violation");
});

test("claude api_key attempt ignores the init credential source", t => {
	const { result } = finishWithInit(makeConfig(makeTempDir(t)), { apiKeySource: "ANTHROPIC_API_KEY" });
	assert.equal(result.status, "success");
});

test("claude delegate evidence keeps the rest of its payload unchanged", t => {
	const evidence = finishedEvidence(subscriptionConfig(makeTempDir(t)));
	assert.deepEqual(Object.keys(evidence!).sort(), [
		"auth", "cli_version", "error_class", "harness", "permission_posture", "session_id", "transcript_path", "transcript_sha256", "usage", "version",
	]);
});

test("delegate evidence validation accepts older records without auth and rejects unknown Auth mode or provider values", t => {
	const recorded = finishedEvidence(makeConfig(makeTempDir(t)), { PATH: "/usr/bin", CLAUDE_CODE_USE_VERTEX: "1" });
	assert.doesNotThrow(() => checkDelegateEvidence(recorded));
	const { auth: _auth, provider: _provider, ...older } = recorded!;
	assert.doesNotThrow(() => checkDelegateEvidence(older));
	assert.throws(() => checkDelegateEvidence({ ...recorded, auth: "oauth" }), /malformed delegate_evidence/);
	assert.throws(() => checkDelegateEvidence({ ...recorded, provider: "azure" }), /malformed delegate_evidence/);
	assert.throws(() => checkDelegateEvidence({ ...recorded, auth: "subscription", provider: "bedrock" }), /malformed delegate_evidence/);
	assert.throws(() => checkDelegateEvidence({ ...recorded, auth: undefined, provider: "bedrock" }), /malformed delegate_evidence/, "a provider only accompanies api_key");
	assert.throws(() => checkDelegateEvidence({ ...recorded, harness: "codex", provider: undefined }), /malformed delegate_evidence/, "only Claude records carry an Auth mode");
});

test("claude delegate prompt names no bootstrap_* tool for a structured-review decision in a collaborative run", t => {
	const dir = makeTempDir(t);
	const config = makeConfig(dir, {
		instance_id: "a1-review", node_id: "review", attempt_id: "a1-review-1",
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
	const context = makeContext(dir);
	context.delegateInputs!.taskInput.roster = config.roster!;
	const inv = claudeDelegateAdapter.buildInvocation(config, context);
	const text = JSON.stringify(inv);
	assert.match(text, /coordination happens through your final result/);
	assert.match(text, /stop without returning a verdict/);
	assert.doesNotMatch(text, /bootstrap_[a-z_]+/);
});
