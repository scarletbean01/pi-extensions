/**
 * Primary-seam end-to-end matrix for both production delegate adapters (claude and codex).
 *
 * Drives the real `bootstrap/node-runner.ts` CLI process against scripted fake executables on PATH.
 * No live network, credentials, or real harness CLIs are used; live flags stay unset.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Host } from "./host.ts";
import { executePreparedLaunch } from "./launch.ts";
import { prepareDirectLaunch } from "./planning.ts";
import { parseCompletion, parseWorkerReady, readyPath, resultPath, SessionStore } from "./session-store.ts";
import { createSteeringNoteRecord, readSteeringRecords } from "./steering.ts";
import { supportsDelegateTranscripts } from "./delegate-transcript.ts";
import type { DelegateHarness } from "./delegate-config.ts";
import type { WorkerConfig } from "./session-store.ts";

function writeAtomicJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

const HARNESSES: readonly DelegateHarness[] = ["claude", "codex", "antigravity"];
const RUNNER_PATH = join(import.meta.dirname, "node-runner.ts");

/** These fakes sign in with an API key, so a Claude node declares `api_key`; a new plan without `auth` would run on the subscription login. */
function apiKeyAuth(harness: string): { auth?: "api_key" } {
	return harness === "claude" ? { auth: "api_key" } : {};
}

function fakeAuthEnv(harness: DelegateHarness): Record<string, string> {
	if (harness === "claude") return { ANTHROPIC_API_KEY: "fake-claude-key" };
	if (harness === "codex") return { CODEX_API_KEY: "fake-codex-key" };
	return {};
}

function harnessBinary(harness: DelegateHarness): string {
	return harness === "antigravity" ? "agy" : harness;
}

function withDirs<T>(prefix: string, fn: (dirs: { root: string; binDir: string; sessionDir: string; cwd: string }) => T): T {
	const root = mkdtempSync(join(tmpdir(), prefix));
	const binDir = join(root, "bin");
	const sessionDir = join(root, "session");
	const cwd = join(root, "project");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	try {
		return fn({ root, binDir, sessionDir, cwd });
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

function installFakeHarness(binDir: string, harness: DelegateHarness, body: string): string {
	const path = join(binDir, harnessBinary(harness));
	writeFileSync(path, `#!/usr/bin/env node\n${body}\n`, "utf8");
	chmodSync(path, 0o755);
	return path;
}

function runRunner(params: {
	harness: DelegateHarness;
	binDir: string;
	sessionDir: string;
	cwd: string;
	root: string;
	instanceId?: string;
	attemptId?: string;
	configOverrides?: Partial<WorkerConfig>;
	delegateOverrides?: Partial<NonNullable<WorkerConfig["delegate"]>>;
	envOverrides?: Record<string, string | undefined>;
	timeoutMs?: number;
}): {
	status: number | null;
	stderr: string;
	configPath: string;
	instanceId: string;
	identity: { run_id: string; node_id: string; persona_name: string; instance_id: string; attempt_id: string };
} {
	const instanceId = params.instanceId ?? `a1-${params.harness}`;
	const attemptId = params.attemptId ?? instanceId;
	const identity = {
		run_id: `e2e-${params.harness}`,
		node_id: `node-${params.harness}`,
		persona_name: "delegate",
		instance_id: instanceId,
		attempt_id: attemptId,
	};
	const configPath = join(params.sessionDir, `${instanceId}.config.json`);
	const config: Record<string, unknown> = {
		...identity,
		task_id: identity.run_id,
		version: 12,
		kind: "delegate",
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
		delegate: {
			harness: params.harness,
			permission_posture: "scoped",
			revision: "fresh",
			inactivity_s: 10,
			...params.delegateOverrides,
		},
		token: "e2e-token",
		topology: "chain",
		session_dir: params.sessionDir,
		project_cwd: params.cwd,
		coms_dir: join(params.root, "coms"),
		coms_project: "proj",
		ready_timeout_ms: 3000,
		task_timeout_ms: 8000,
		sub_task: "Run fake delegate task.",
		...params.configOverrides,
	};
	writeAtomicJson(configPath, config);
	writeAtomicJson(join(params.sessionDir, "release.json"), { task_id: identity.run_id, token: "e2e-token" });

	const env: Record<string, string | undefined> = {
		...process.env,
		PATH: `${params.binDir}:${process.env.PATH ?? ""}`,
		PI_BOOTSTRAP_TEST_DELEGATE: undefined,
		PI_BOOTSTRAP_LIVE_CLAUDE_TEST: undefined,
		PI_BOOTSTRAP_LIVE_CODEX_TEST: undefined,
		PI_BOOTSTRAP_LIVE_ANTIGRAVITY_TEST: undefined,
		...fakeAuthEnv(params.harness),
		...params.envOverrides,
	};
	const child = spawnSync(process.execPath, [RUNNER_PATH, "--bootstrap-worker-config", configPath], {
		cwd: params.cwd,
		env,
		timeout: params.timeoutMs ?? 15_000,
		encoding: "utf8",
	});
	return { status: child.status, stderr: child.stderr ?? "", configPath, instanceId, identity };
}

function readCompletion(sessionDir: string, identity: { run_id: string; node_id: string; persona_name: string; instance_id: string; attempt_id: string }) {
	const file = resultPath(sessionDir, identity.instance_id);
	const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
	return parseCompletion(raw, {
		task_id: identity.run_id,
		token: "e2e-token",
		identity,
		kind: "delegate",
		version: 12,
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
	});
}

function emitSuccessBody(harness: DelegateHarness, opts?: { summary?: string; sessionId?: string; argvLog?: string; readStdin?: boolean; writeFile?: string }): string {
	const sessionId = opts?.sessionId ?? `sess-${harness}-1`;
	const summary = opts?.summary ?? `OK ${harness}`;
	const prelude = [
		`const fs = require("node:fs");`,
		`const args = process.argv.slice(2);`,
		opts?.argvLog ? `fs.appendFileSync(${JSON.stringify(opts.argvLog)}, JSON.stringify(args) + "\\n");` : "",
		opts?.readStdin ? `const stdinBuf = fs.readFileSync(0, "utf8");` : "",
		opts?.writeFile ? `fs.writeFileSync(${JSON.stringify(opts.writeFile)}, "unauthorized", "utf8");` : "",
	].filter(Boolean).join("\n");

	const resultText = opts?.readStdin ? `${summary} stdin_bytes=\${stdinBuf.length}` : summary;
	if (harness === "claude") {
		return `${prelude}
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: ${JSON.stringify(sessionId)}, claude_code_version: "2.1.346", model: "claude-test" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: ${JSON.stringify(sessionId)}, result: \`${resultText}\`, usage: { input_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 5, output_tokens: 20 } }));`;
	}
	if (harness === "antigravity") {
		return `${prelude}
if (args[0] === "--version") { console.log("1.6.1"); process.exit(0); }
if (args[0] === "login" && args[1] === "--status") { console.log("Signed in"); process.exit(0); }
console.log(JSON.stringify({ event: "init", conversation_id: ${JSON.stringify(sessionId)}, init: { cwd: process.cwd(), permission_mode: "request-review" } }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: ${JSON.stringify(sessionId)}, status: "SUCCESS", response: \`${resultText}\\n\`, num_turns: 1, usage: { input_tokens: 60, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 40, total_tokens: 80 } } }));`;
	}
	return `${prelude}
const oIdx = args.indexOf("-o");
if (oIdx !== -1) fs.writeFileSync(args[oIdx + 1], \`${resultText}\`, "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(sessionId)} }));
console.log(JSON.stringify({ type: "turn.started" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: \`${resultText}\` } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } }));`;
}

function e2eTest(name: string, fn: (t: test.TestContext) => void | Promise<void>): void {
	test(name, { skip: !supportsDelegateTranscripts() && "delegate transcripts require /proc/self/fd" }, fn);
}

for (const harness of HARNESSES) {
	e2eTest(`[${harness}] 1. success via node-runner records v12 completion, transcript digest, and normalized usage`, () => {
		withDirs(`dw12-${harness}-ok-`, ({ root, binDir, sessionDir, cwd }) => {
			installFakeHarness(binDir, harness, emitSuccessBody(harness));
			const run = runRunner({ harness, binDir, sessionDir, cwd, root });
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "success");
			assert.equal(complete.delegate_evidence?.harness, harness);
			assert.equal(complete.delegate_evidence?.error_class, null);
			assert.equal(complete.delegate_evidence?.session_id, `sess-${harness}-1`);
			assert.equal(complete.delegate_evidence?.usage.input_tokens, 60);
			assert.equal(complete.delegate_evidence?.usage.cached_input_tokens, 40);
			assert.equal(complete.delegate_evidence?.usage.output_tokens, 20);
			assert.ok(complete.delegate_evidence?.transcript_path);
			const bytes = readFileSync(join(sessionDir, complete.delegate_evidence!.transcript_path));
			assert.equal(complete.delegate_evidence?.transcript_sha256, createHash("sha256").update(bytes).digest("hex"));
		});
	});

	e2eTest(`[${harness}] 1b. success via node-runner records the resolved Auth mode (Claude only)`, () => {
		withDirs(`dw12-${harness}-auth-`, ({ root, binDir, sessionDir, cwd }) => {
			installFakeHarness(binDir, harness, emitSuccessBody(harness));
			const run = runRunner({ harness, binDir, sessionDir, cwd, root });
			assert.equal(run.status, 0, run.stderr);
			const evidence = readCompletion(sessionDir, run.identity).delegate_evidence;
			assert.equal(evidence?.auth, harness === "claude" ? "api_key" : undefined);
			assert.equal(evidence?.provider, undefined);
		});
	});

	e2eTest(`[${harness}] 1c. a successful answer that fails validation is the last response, not a provider error`, () => {
		withDirs(`dw12-${harness}-invalid-`, ({ root, binDir, sessionDir, cwd }) => {
			// Codex and Antigravity answer an output contract with structured output. Codex also recovers from a transient diagnostic first.
			const answer = harness === "claude" ? "All done" : JSON.stringify({ summary: "All done" });
			const body = emitSuccessBody(harness, { summary: answer });
			installFakeHarness(binDir, harness, harness === "codex"
				? `console.log(JSON.stringify({ type: "error", message: "Reconnecting... 1/5" }));\n${body}`
				: harness === "antigravity" ? body.replace("num_turns: 1,", `num_turns: 1, structured_output: ${answer},`) : body);
			const run = runRunner({ harness, binDir, sessionDir, cwd, root, configOverrides: { output_contract: { required_artifact_paths: ["missing.md"] } } });
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.summary, "Delegate result failed validation");
			assert.equal(complete.delegate_evidence?.last_response, answer);
			assert.equal(complete.delegate_evidence?.provider_error, undefined);
		});
	});

	e2eTest(`[${harness}] 2. auth failure on exit 0 settles failure with error_class authentication`, () => {
		withDirs(`dw12-${harness}-auth-`, ({ root, binDir, sessionDir, cwd }) => {
			const body = harness === "claude"
				? `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-auth", claude_code_version: "2.1.346" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 401, result: "Not logged in; Bearer delegate-test-secret" }));`
				: harness === "antigravity"
					? `console.log(JSON.stringify({ event: "result", result: { conversation_id: "a-auth", status: "ERROR", error: "401 Unauthorized: not signed in; Bearer delegate-test-secret" } }));`
					: `console.log(JSON.stringify({ type: "thread.started", thread_id: "t-auth" }));
console.log(JSON.stringify({ type: "turn.failed", error: { message: "401 Unauthorized: invalid api key; Bearer delegate-test-secret" } }));`;
			installFakeHarness(binDir, harness, body);
			const run = runRunner({ harness, binDir, sessionDir, cwd, root });
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "failure");
			assert.equal(complete.delegate_evidence?.error_class, "authentication");
			assert.match(complete.delegate_evidence?.provider_error ?? "", /\[redacted-secret\]/);
			assert.doesNotMatch(complete.delegate_evidence?.provider_error ?? "", /delegate-test-secret/);
		});
	});

	e2eTest(`[${harness}] 3. rate limit on exit 0 settles failure with error_class rate-limit`, () => {
		withDirs(`dw12-${harness}-rate-`, ({ root, binDir, sessionDir, cwd }) => {
			const body = harness === "claude"
				? `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-rate", claude_code_version: "2.1.346" }));
console.log(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, api_error_status: 429, result: "Rate limited" }));`
				: harness === "antigravity"
					? `console.log(JSON.stringify({ event: "result", result: { conversation_id: "a-rate", status: "ERROR", error: "429 Too Many Requests: rate limit exceeded" } }));`
					: `console.log(JSON.stringify({ type: "thread.started", thread_id: "t-rate" }));
console.log(JSON.stringify({ type: "turn.failed", error: { message: "429 Too Many Requests: rate limit exceeded" } }));`;
			installFakeHarness(binDir, harness, body);
			const run = runRunner({ harness, binDir, sessionDir, cwd, root });
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "failure");
			assert.equal(complete.delegate_evidence?.error_class, "rate-limit");
		});
	});

	e2eTest(`[${harness}] 4. watchdog hang trips inactivity timeout and records stall`, () => {
		withDirs(`dw12-${harness}-stall-`, ({ root, binDir, sessionDir, cwd }) => {
			const body = harness === "claude"
				? `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-hang", claude_code_version: "2.1.346" }));
setTimeout(() => {}, 30000);`
				: harness === "antigravity"
					? `console.log(JSON.stringify({ event: "init", conversation_id: "a-hang", init: {} }));
setTimeout(() => {}, 30000);`
					: `console.log(JSON.stringify({ type: "thread.started", thread_id: "t-hang" }));
setTimeout(() => {}, 30000);`;
			installFakeHarness(binDir, harness, body);
			const run = runRunner({
				harness,
				binDir,
				sessionDir,
				cwd,
				root,
				delegateOverrides: { inactivity_s: 1 },
				configOverrides: { task_timeout_ms: 10_000 },
				timeoutMs: 15_000,
			});
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "failure");
			assert.equal(complete.delegate_evidence?.error_class, "stall");
		});
	});

	e2eTest(`[${harness}] 5. closed stdin delivers immediate EOF without hanging`, () => {
		withDirs(`dw12-${harness}-stdin-`, ({ root, binDir, sessionDir, cwd }) => {
			installFakeHarness(binDir, harness, emitSuccessBody(harness, { readStdin: true }));
			const run = runRunner({ harness, binDir, sessionDir, cwd, root });
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "success");
			assert.match(complete.result.summary, /stdin_bytes=0/);
		});
	});

	e2eTest(`[${harness}] 6. schema reject / invalid structured output fails with error_class protocol`, () => {
		withDirs(`dw12-${harness}-schema-`, ({ root, binDir, sessionDir, cwd }) => {
			const body = harness === "claude"
				? `console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-bad-schema", claude_code_version: "2.1.346" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s-bad-schema", structured_output: { verdict: "maybe", summary: "bad verdict" }, usage: { input_tokens: 10, output_tokens: 5 } }));`
				: harness === "antigravity"
					? `console.log(JSON.stringify({ event: "init", conversation_id: "a-bad-schema", init: {} }));
console.log(JSON.stringify({ event: "result", result: { conversation_id: "a-bad-schema", status: "SUCCESS", structured_output: { verdict: "maybe", summary: "bad verdict" }, usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 } } }));`
					: `const fs = require("node:fs");
const args = process.argv.slice(2);
const oIdx = args.indexOf("-o");
if (oIdx !== -1) fs.writeFileSync(args[oIdx + 1], JSON.stringify({ verdict: "maybe", summary: "bad verdict" }), "utf8");
console.log(JSON.stringify({ type: "thread.started", thread_id: "t-bad-schema" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));`;
			installFakeHarness(binDir, harness, body);
			const run = runRunner({
				harness,
				binDir,
				sessionDir,
				cwd,
				root,
				configOverrides: {
					output_contract: {
						required_fields: ["verdict"],
						properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
					},
				},
			});
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "failure");
			assert.equal(complete.delegate_evidence?.error_class, "protocol");
		});
	});

	e2eTest(`[${harness}] 7. bypass posture passes harness bypass flag and flags unbounded_external_effects`, () => {
		withDirs(`dw12-${harness}-bypass-`, ({ root, binDir, sessionDir, cwd }) => {
			const argvLog = join(root, "argv.jsonl");
			installFakeHarness(binDir, harness, emitSuccessBody(harness, { argvLog }));
			const run = runRunner({
				harness,
				binDir,
				sessionDir,
				cwd,
				root,
				delegateOverrides: { permission_posture: "bypass" },
			});
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "success");
			assert.equal(complete.delegate_evidence?.permission_posture, "bypass");
			assert.equal(complete.delegate_evidence?.unbounded_external_effects, true);
			const args = JSON.parse(readFileSync(argvLog, "utf8").trim()) as string[];
			const expectedFlag = harness === "codex" ? "--dangerously-bypass-approvals-and-sandbox" : "--dangerously-skip-permissions";
			assert.ok(args.includes(expectedFlag), `expected ${expectedFlag} in ${JSON.stringify(args)}`);
		});
	});

	e2eTest(`[${harness}] 8. resume vs clean-slate controls --resume / exec resume and pinned system prompt`, async t => {
		const root = mkdtempSync(join(tmpdir(), `dw12-${harness}-resume-`));
		const binDir = join(root, "bin");
		const cwd = join(root, "project");
		const argvLog = join(root, "argv.jsonl");
		mkdirSync(binDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		const pgids = new Set<number>();
		const trackedRuns: Array<{ storePath: string; taskId: string; sessionDir: string }> = [];
		const collectReadyPgids = () => {
			for (const run of trackedRuns) {
				if (!existsSync(run.sessionDir) || !existsSync(run.storePath)) continue;
				try {
					const manifest = new SessionStore(run.storePath).load(run.taskId);
					for (const entry of manifest.pane_manifest) {
						const rp = readyPath(run.sessionDir, entry.instance_id);
						if (!existsSync(rp)) continue;
						const ready = parseWorkerReady(JSON.parse(readFileSync(rp, "utf8")) as unknown);
						if (ready.pid && Number.isSafeInteger(ready.pid) && ready.pid > 0) pgids.add(ready.pid);
					}
				} catch {
					// Best-effort cleanup if launch aborted before manifest persistence.
				}
			}
		};
		const isGroupAlive = (pgid: number): boolean => {
			try {
				process.kill(-pgid, 0);
				return true;
			} catch {
				return false;
			}
		};
		const stopProcessGroup = async (pgid: number): Promise<void> => {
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
		};
		t.after(async () => {
			collectReadyPgids();
			for (const pgid of pgids) await stopProcessGroup(pgid);
			rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		});

		const versionLine = harness === "claude" ? "2.1.346 (Claude Code)" : harness === "antigravity" ? "1.6.1" : "codex-cli 0.177.4";
		installFakeHarness(binDir, harness, `if (process.argv.includes("--version")) { console.log(${JSON.stringify(versionLine)}); process.exit(0); }\nif (process.argv[2] === "login" && process.argv[3] === "--status") { console.log("Signed in"); process.exit(0); }\n${emitSuccessBody(harness, { sessionId: `sess-${harness}-r1`, argvLog })}`);

		const runPair = async (revision: "fresh" | "resume", taskId: string) => {
			const storePath = join(root, `index-${revision}`);
			const store = new SessionStore(storePath);
			trackedRuns.push({ storePath, taskId, sessionDir: join(cwd, ".pi", "agent-sessions", taskId) });
			const env: NodeJS.ProcessEnv = {
				...process.env,
				PATH: `${binDir}:${process.env.PATH ?? ""}`,
				PI_COMS_DIR: join(root, `coms-${revision}`),
				PI_BOOTSTRAP_TEST_DELEGATE: undefined,
				PI_BOOTSTRAP_LIVE_CLAUDE_TEST: undefined,
				PI_BOOTSTRAP_LIVE_CODEX_TEST: undefined,
				...fakeAuthEnv(harness),
			};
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
				checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight: { backend: "herdr", workspace_id: "test" } }),
				assertNotFactoryRequestId: () => {}, dispatcher: () => undefined, isFactoryManagedRun: () => false,
				reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
				defaultCoordinationPath: () => join(root, `coord-${revision}`), snapshotFileHashCache: new Map(),
			};
			const prepared = prepareDirectLaunch(deps, {
				topology: "graph",
				project_cwd: cwd,
				task: `${harness} ${revision} loop`,
				ready_timeout_ms: 5000,
				agents: [
					{ kind: "delegate", node_id: "external", sub_task: "implement", delegate: { harness, revision, ...apiKeyAuth(harness) } },
					{
						kind: "command", node_id: "gate", depends_on: ["external"], command: process.execPath,
						args: ["-e", "if (process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1')) { console.error('revise'); process.exit(1); }"],
						decision: { on_reject: "external", max_revisions: 1, reject_exit_codes: [1] },
					},
				],
			});
			await executePreparedLaunch(deps, { ...prepared, taskId });
			collectReadyPgids();
			const manifest = store.load(taskId);
			const external = manifest.pane_manifest[0];
			const gate = manifest.pane_manifest[1];
			const runSessionDir = join(cwd, ".pi", "agent-sessions", taskId);
			const gate2 = resultPath(runSessionDir, `${gate.instance_id}.2`);
			const attemptIds = [`${external.instance_id}.1`, `${gate.instance_id}.1`, `${external.instance_id}.2`, `${gate.instance_id}.2`];
			const readFailureArtifact = () => {
				for (const id of attemptIds) {
					for (const path of [join(runSessionDir, `${id}.error.json`), join(runSessionDir, `${id}.disposition.json`)]) {
						if (existsSync(path)) return `${path}: ${readFileSync(path, "utf8")}`;
					}
				}
				return undefined;
			};
			const deadline = Date.now() + 8000;
			let failureArtifact: string | undefined;
			while (!existsSync(gate2) && !(failureArtifact = readFailureArtifact()) && Date.now() < deadline) await delay(25);
			assert.ok(existsSync(gate2), `expected ${revision} attempt 2 gate result for ${harness}${failureArtifact ? `\n${failureArtifact}` : ""}`);
		};

		await runPair("fresh", `dw12-${harness}-fresh`);
		const freshLines = readFileSync(argvLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
		assert.equal(freshLines.length, 2);
		for (const args of freshLines) {
			if (harness === "claude") {
				assert.equal(args.includes("--resume"), false);
				assert.equal(args.includes("--no-session-persistence"), true);
			} else if (harness === "antigravity") {
				assert.equal(args.includes("--conversation"), false);
				assert.equal(args.includes("--no-server"), true);
			} else {
				assert.equal(args[0], "exec");
				assert.notEqual(args[1], "resume");
				assert.equal(args.includes("--ephemeral"), true);
			}
		}

		writeFileSync(argvLog, "", "utf8");
		await runPair("resume", `dw12-${harness}-resume`);
		const resumeLines = readFileSync(argvLog, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
		assert.equal(resumeLines.length, 2);
		const [attempt1Args, attempt2Args] = resumeLines;
		if (harness === "claude") {
			assert.equal(attempt1Args.includes("--resume"), false);
			assert.equal(attempt2Args[attempt2Args.indexOf("--resume") + 1], `sess-${harness}-r1`);
			assert.equal(attempt2Args[attempt2Args.indexOf("--system-prompt") + 1], attempt1Args[attempt1Args.indexOf("--system-prompt") + 1]);
			assert.equal(attempt2Args.includes("--no-session-persistence"), false);
		} else if (harness === "antigravity") {
			assert.equal(attempt1Args.includes("--conversation"), false);
			assert.equal(attempt2Args[attempt2Args.indexOf("--conversation") + 1], `sess-${harness}-r1`);
			assert.equal(attempt1Args.includes("--no-server"), true);
			assert.equal(attempt2Args.includes("--no-server"), true);
		} else {
			assert.equal(attempt1Args[0], "exec");
			assert.notEqual(attempt1Args[1], "resume");
			assert.equal(attempt2Args[0], "exec");
			assert.equal(attempt2Args[1], "resume");
			assert.equal(attempt2Args.includes("--ephemeral"), false);
			assert.equal(attempt2Args[attempt2Args.length - 2], `sess-${harness}-r1`);
		}
	});

	e2eTest(`[${harness}] 9. steering note queued before attempt is claimed and injected into the prompt`, () => {
		withDirs(`dw12-${harness}-steer-`, ({ root, binDir, sessionDir, cwd }) => {
			const argvLog = join(root, "argv.jsonl");
			const noteText = `STEER_MARKER_${harness}_42`;
			installFakeHarness(binDir, harness, emitSuccessBody(harness, { argvLog }));
			const instanceId = `a1-steer-${harness}`;
			const note = createSteeringNoteRecord({
				sessionDir,
				taskId: `e2e-${harness}`,
				runToken: "e2e-token",
				nodeId: `node-${harness}`,
				instanceId,
				text: noteText,
			});
			const run = runRunner({ harness, binDir, sessionDir, cwd, root, instanceId });
			assert.equal(run.status, 0, run.stderr);
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "success");
			const args = JSON.parse(readFileSync(argvLog, "utf8").trim()) as string[];
			const promptArg = args[args.length - 1];
			assert.ok(promptArg.includes(noteText), `expected steering note in prompt for ${harness}`);
			const steeringRecords = readSteeringRecords(sessionDir);
			assert.ok(steeringRecords.claims.has(note.note_id), `expected steering note ${note.note_id} to be claimed`);
		});
	});

	e2eTest(`[${harness}] 10. blocking Write-scope violation fails even when harness exits 0 with success`, () => {
		withDirs(`dw12-${harness}-wscope-`, ({ root, binDir, sessionDir, cwd }) => {
			const rogueFile = join(cwd, "unauthorized.txt");
			installFakeHarness(binDir, harness, emitSuccessBody(harness, { writeFile: rogueFile }));
			const run = runRunner({
				harness,
				binDir,
				sessionDir,
				cwd,
				root,
				configOverrides: {
					write_scope_mode: "blocking",
					write_paths: [],
				},
			});
			assert.equal(run.status, 0, run.stderr);
			assert.ok(existsSync(rogueFile));
			const complete = readCompletion(sessionDir, run.identity);
			assert.equal(complete.result.status, "failure");
			assert.match(
				`${complete.result.summary}\n${complete.result.detail ?? ""}`,
				/write.?scope|unauthorized\.txt/i,
				`expected failure to be attributed to Write scope for ${harness}`,
			);
		});
	});

	e2eTest(`[${harness}] 11. surviving detached descendant fails fallback settlement closed (needs_attention)`, () => {
		withDirs(`dw12-${harness}-desc-`, ({ root, binDir, sessionDir, cwd }) => {
			const pidFile = join(cwd, "survivor.pid");
			const survivorScript = `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { detached: true, stdio: "ignore" });
child.unref();
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
`;
			// Force the process-group/procfs fallback path deterministically even on hosts with user-systemd scope.
			writeFileSync(join(binDir, "busctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
			installFakeHarness(binDir, harness, `${survivorScript}\n${emitSuccessBody(harness)}`);
			let survivorPid: number | undefined;
			try {
				const run = runRunner({
					harness,
					binDir,
					sessionDir,
					cwd,
					root,
					envOverrides: {
						PATH: `${binDir}:/usr/bin:/bin`,
					},
				});
				if (existsSync(pidFile)) {
					survivorPid = Number(readFileSync(pidFile, "utf8").trim());
				}
				assert.ok(survivorPid && Number.isInteger(survivorPid), "expected detached descendant pid");
				const handlePath = join(sessionDir, `${run.instanceId}.pgid.json`);
				const handle = JSON.parse(readFileSync(handlePath, "utf8")) as Record<string, unknown>;
				assert.equal(handle.scope, undefined, "busctl shim must force non-scope fallback handle");
				assert.equal(existsSync(resultPath(sessionDir, run.instanceId)), false, "fallback must not publish a success result while descendant survives");
				const dispositionPath = join(sessionDir, `${run.instanceId}.disposition.json`);
				assert.ok(existsSync(dispositionPath), "expected needs_attention disposition record");
				assert.match(readFileSync(dispositionPath, "utf8"), /needs_attention/);
			} finally {
				if (survivorPid && Number.isInteger(survivorPid)) {
					try {
						process.kill(survivorPid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		});
	});

	e2eTest(`[${harness}] 11b. user-systemd scope stops detached descendant and records clean success`, t => {
		if (spawnSync("systemd-run", ["--user", "--scope", "--quiet", "/bin/true"], { timeout: 2000 }).status !== 0) {
			t.skip("requires a user scope");
			return;
		}
		withDirs(`dw12-${harness}-scope-`, ({ root, binDir, sessionDir, cwd }) => {
			const pidFile = join(cwd, "survivor.pid");
			const survivorScript = `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { detached: true, stdio: "ignore" });
child.unref();
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid), "utf8");
`;
			installFakeHarness(binDir, harness, `${survivorScript}\n${emitSuccessBody(harness)}`);
			let survivorPid: number | undefined;
			try {
				const run = runRunner({ harness, binDir, sessionDir, cwd, root });
				assert.equal(run.status, 0, run.stderr);
				if (existsSync(pidFile)) {
					survivorPid = Number(readFileSync(pidFile, "utf8").trim());
				}
				assert.ok(survivorPid && Number.isInteger(survivorPid), "expected detached descendant pid");
				const handle = JSON.parse(readFileSync(join(sessionDir, `${run.instanceId}.pgid.json`), "utf8")) as Record<string, unknown>;
				assert.match(String(handle.scope), /\/bootstrap-[a-f\d-]+\.scope$/);
				const complete = readCompletion(sessionDir, run.identity);
				assert.equal(complete.result.status, "success");
				let alive = true;
				try {
					process.kill(survivorPid, 0);
				} catch {
					alive = false;
				}
				assert.equal(alive, false, "user-systemd scope must terminate detached descendant");
			} finally {
				if (survivorPid && Number.isInteger(survivorPid)) {
					try {
						process.kill(survivorPid, "SIGKILL");
					} catch {
						// already gone
					}
				}
			}
		});
	});
}

test("production delegate planning succeeds with only the real harness binary and stub mode still requires bootstrap-fake-delegate", () => {
	for (const harness of HARNESSES) {
		withDirs(`dw12-plan-${harness}-`, ({ root, binDir, cwd }) => {
			const versionLine = harness === "claude" ? "2.1.346 (Claude Code)" : harness === "antigravity" ? "1.6.1" : "codex-cli 0.177.4";
			installFakeHarness(binDir, harness, `if (process.argv.includes("--version")) { console.log(${JSON.stringify(versionLine)}); process.exit(0); }\nif (process.argv[2] === "login" && process.argv[3] === "--status") { console.log("Signed in"); process.exit(0); }\nprocess.exit(0);`);
			const noHost = () => { throw new Error("unexpected Host op"); };
			const baseEnv: NodeJS.ProcessEnv = {
				...process.env,
				PATH: `${binDir}:/usr/bin:/bin`,
				PI_BOOTSTRAP_TEST_DELEGATE: undefined,
				PI_BOOTSTRAP_LIVE_CLAUDE_TEST: undefined,
				PI_BOOTSTRAP_LIVE_CODEX_TEST: undefined,
				...fakeAuthEnv(harness),
			};
			const makeDeps = (env: NodeJS.ProcessEnv) => ({
				env,
				store: new SessionStore(join(root, `index-${env.PI_BOOTSTRAP_TEST_DELEGATE ?? "prod"}`)),
				home: root,
				execPath: process.execPath,
				extensionDir: resolve(import.meta.dirname, ".."),
				now: Date.now,
				checkHostAvailable: () => {},
				selectAndPreflightHost: async () => { noHost(); throw new Error("unreachable"); },
				assertNotFactoryRequestId: () => {},
				dispatcher: () => undefined,
				isFactoryManagedRun: () => false,
				reconcileRun: () => { throw new Error("unused"); },
				persistPreReleaseCancel: () => {},
				closeOwnedEntries: noHost,
				defaultCoordinationPath: () => join(root, "coord"),
				snapshotFileHashCache: new Map(),
			});
			const request = {
				topology: "graph" as const,
				project_cwd: cwd,
				task: `plan ${harness}`,
				ready_timeout_ms: 5000,
				agents: [{ kind: "delegate" as const, node_id: "external", sub_task: "work", delegate: { harness, ...apiKeyAuth(harness) } }],
			};
			// Real production adapter planning must succeed with no bootstrap-fake-delegate on PATH.
			assert.doesNotThrow(() => prepareDirectLaunch(makeDeps(baseEnv), request));
			// Stub mode must still fail closed when bootstrap-fake-delegate is absent from PATH.
			assert.throws(
				() => prepareDirectLaunch(makeDeps({ ...baseEnv, PI_BOOTSTRAP_TEST_DELEGATE: "1" }), request),
				/bootstrap-fake-delegate/,
			);
		});
	}
});

e2eTest("[claude] node-runner records the active cloud provider in delegate evidence", () => {
	withDirs("dw12-claude-provider-", ({ root, binDir, sessionDir, cwd }) => {
		installFakeHarness(binDir, "claude", emitSuccessBody("claude"));
		const run = runRunner({
			harness: "claude", binDir, sessionDir, cwd, root,
			envOverrides: { ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
		});
		assert.equal(run.status, 0, run.stderr);
		const evidence = readCompletion(sessionDir, run.identity).delegate_evidence;
		assert.equal(evidence?.auth, "api_key");
		assert.equal(evidence?.provider, "bedrock");
	});
});
