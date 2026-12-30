import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { BRIEF_FIELD_MAX_BYTES, buildTaskInputRecord, formatAuthoritativeBriefWithMeta, resolvedOutboundEdges, taskInputPath, type UpstreamIndex } from "./contracts.ts";
import { writeScopePath } from "./write-scope.ts";
import { createStubDelegateAdapter } from "./delegate-stub.ts";
import { supportsDelegateTranscripts } from "./delegate-transcript.ts";
import { installFakeDelegateHarness } from "./test-support/delegate-adapter.ts";
import type { Host, HostPreflightResult } from "./host.ts";
import { executePreparedLaunch } from "./launch.ts";
import { BootstrapService } from "./lifecycle.ts";
import { prepareDirectLaunch } from "./planning.ts";
import { DEFAULT_CANCEL_GRACE_MS, writeRunCancelRecord } from "./cancellation.ts";
import { executionState, stopExecution } from "./node-runner-scope.ts";
import { observeStatus, settlementObservations } from "./observation.ts";
import { addSteeringNote } from "./repair-cleanup.ts";
import { createSteeringNoteRecord, readSteeringRecords } from "./steering.ts";
import { reviewBudgetSummary, reviewVerdict } from "./review-loop.ts";
import { atomicJson, commandProcessGroupPath, delay, dispositionPath, expectationFor, parseCommandProcessGroupRecord, parseCompletion, parseDisposition, parseManifest, parseWorkerReady, processAlive, readJson, readyPath, resultPath, SessionStore } from "./session-store.ts";

function tracerTest(name: string, run: (t: test.TestContext) => void | Promise<void>): void {
	test(name, { skip: !supportsDelegateTranscripts() && "stub delegate requires /proc/self/fd" }, run);
}

for (const tamper of [false, true]) tracerTest(tamper ? "delegate refuses a rewritten, rehashed task input before exec" : "direct launch needs no Host and saves a readable feature-triggered manifest", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-launch-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const taskId = "delegate-tracer";
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost,
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "trace", ready_timeout_ms: 5000, constraints: ["run constraint"],
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", constraints: ["node constraint"], delegate: { harness: "claude" } }],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	await executePreparedLaunch(deps, { ...prepared, taskId, ...(tamper ? { update(manifest) {
		if (manifest.pane_manifest[0].status !== "ready" || existsSync(join(sessionDir, "release.json"))) return;
		const path = taskInputPath(sessionDir, manifest.pane_manifest[0].instance_id);
		const original = readJson<ReturnType<typeof buildTaskInputRecord>>(path);
		atomicJson(path, buildTaskInputRecord({ ...original, assignment: { ...original.assignment, sub_task: "changed" } }));
	} } : {}) });
	const manifest = store.load(taskId);
	assert.equal(manifest.version, 12);
	assert.deepEqual(manifest.runner_kinds, ["delegate"]);
	assert.deepEqual(manifest.runner_extensions, { delegate_evidence: 1 });
	assert.throws(() => parseManifest({ ...manifest, runner_extensions: { delegate_evidence: 2 } }, taskId), /extension/i);
	const entry = manifest.pane_manifest[0];
	assert.equal(entry.kind, "delegate");
	assert.equal(entry.pane_id, undefined);
	assert.equal(entry.host_ref, undefined);
	const path = resultPath(sessionDir, entry.instance_id);
	const deadline = Date.now() + 5000;
	const errorPath = join(sessionDir, `${entry.instance_id}.error.json`);
	while (!existsSync(path) && !existsSync(errorPath) && Date.now() < deadline) await delay(25);
	if (tamper) {
		assert.match(readJson<{ error: string }>(errorPath).error, /task input.*digest/i);
		assert.equal(existsSync(join(cwd, "observed.json")), false);
		return;
	}
	assert.equal(parseCompletion(readJson(path), expectationFor(manifest, entry)).result.status, "success");
	const prompt = readFileSync(join(cwd, `${entry.attempt_id}.prompt.txt`), "utf8");
	for (const text of ["Overall run task: trace", "Constraints:", "run constraint", "node constraint", "Your task: trace",
		taskInputPath(sessionDir, entry.instance_id), join(sessionDir, "upstream-index.json"), join(sessionDir, `${entry.instance_id}.delegate-artifacts.json`)]) {
		assert.ok(prompt.includes(text), `prompt is missing ${text}`);
	}
	assert.deepEqual(readJson(join(sessionDir, `${entry.instance_id}.delegate-artifacts.json`)), {});
});

// Detached headless runners are not owned by the test process; stop them before deleting their Ready record.
function cleanDetachedDelegate(t: test.TestContext, cwd: string, store: SessionStore, taskId: string): void {
	t.after(async () => {
		try {
			const manifest = store.list(1).find(run => run.task_id === taskId);
			if (!manifest) return;
			for (const entry of manifest.pane_manifest) {
				if (entry.kind !== "delegate") continue;
				const path = readyPath(manifest.session_dir, entry.instance_id);
				if (!existsSync(path)) continue;
				const ready = parseWorkerReady(readJson(path));
				if (processAlive(ready)) {
					try { process.kill(ready.pid, "SIGKILL"); }
					catch (error) { if (processAlive(ready)) throw error; }
				}
				const deadline = Date.now() + 2000;
				while (processAlive(ready) && Date.now() < deadline) await delay(10);
				assert.equal(processAlive(ready), false, `detached runner ${ready.pid} survived teardown`);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
}

tracerTest("a live stub delegate rejects steering at submission without queuing a note", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-steering-"));
	const taskId = "delegate-steering";
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost, defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "steering trace", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude", inactivity_s: 2 } }],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [], exitCode: 0, hang: true });
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const entry = store.load(taskId).pane_manifest[0];
	try {
		assert.equal(observeStatus(deps, taskId).agents[0].process_state, "alive");
		assert.throws(() => addSteeringNote(deps, taskId, "external", "do not queue"), /runtime does not support steering notes/);
		assert.deepEqual(readSteeringRecords(sessionDir).notes, []);
	} finally {
		// Allow the watchdog to stop the harness before tearing down its runner.
		const deadline = Date.now() + 5000;
		while (!existsSync(resultPath(sessionDir, entry.instance_id)) && Date.now() < deadline) await delay(25);
	}
});

tracerTest("a command review can reject a delegate, which starts a fresh harness with bounded feedback and its own transcript", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-revision-"));
	const taskId = "delegate-revision";
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const unexpected = () => { throw new Error("unexpected Host operation"); };
	const preflight: HostPreflightResult = { backend: "herdr", workspace_id: "test" };
	const launched: string[] = [];
	const host: Host = {
		backend: "herdr", preflight: async () => preflight, checkAvailable: () => {}, nodeExists: unexpected,
		closeNode: unexpected, sendWakeUp: unexpected, discoverOwnedNodes: unexpected,
		async launchNode(request) {
			launched.push(request.instanceId ?? "unknown");
			const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore" });
			t.after(() => { child.kill(); });
			return { host_ref: {} };
		},
	};
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight }), assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: unexpected,
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "trace revision", ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude" } },
			{ kind: "command", node_id: "gate", depends_on: ["external"], command: process.execPath,
				args: ["-e", "if (process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1')) { console.error('rejection marker'); process.exit(1); }"],
				decision: { on_reject: "external", max_revisions: 1, reject_exit_codes: [1] } },
		],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const [entry, gate] = manifest.pane_manifest;
	assert.deepEqual(launched, [gate.instance_id]);
	const gatePath = resultPath(sessionDir, `${gate.instance_id}.2`);
	const attemptIds = [`${entry.instance_id}.1`, `${gate.instance_id}.1`, `${entry.instance_id}.2`, `${gate.instance_id}.2`];
	const readFailureArtifact = () => {
		for (const id of attemptIds) {
			for (const path of [join(sessionDir, `${id}.error.json`), dispositionPath(sessionDir, id)]) {
				if (existsSync(path)) return `${path}: ${readFileSync(path, "utf8")}`;
			}
		}
		return undefined;
	};
	const deadline = Date.now() + 5000;
	let failureArtifact: string | undefined;
	while (!existsSync(gatePath) && !(failureArtifact = readFailureArtifact()) && Date.now() < deadline) await delay(25);
	assert.ok(existsSync(gatePath), `expected gate attempt 2 result at ${gatePath}${failureArtifact ? `\n${failureArtifact}` : ""}`);
	const completion = parseCompletion(readJson(gatePath), { ...expectationFor(manifest, gate), attempt_id: `${gate.instance_id}.2` });
	assert.equal(completion.result.status, "success");
	assert.equal(completion.version, 12);
	const paths = [1, 2].map(attempt => {
		const attempt_id = `${entry.instance_id}.${attempt}`;
		const result = parseCompletion(readJson(resultPath(sessionDir, attempt_id)), { ...expectationFor(manifest, entry), attempt_id });
		assert.equal(result.result.status, "success");
		return result.delegate_evidence?.transcript_path;
	});
	assert.notEqual(paths[0], paths[1]);
	const prompt = readFileSync(join(cwd, `${entry.instance_id}.2.prompt.txt`), "utf8");
	assert.match(prompt, /Latest review findings \(gate, /);
	assert.match(prompt, /rejection marker/);
	assert.match(prompt, /Earlier attempts and review findings/);
});

for (const tamper of ["none", "artifact", "index"] as const) tracerTest(`delegate upstream file handoff: ${tamper}`, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-inputs-"));
	const taskId = "delegate-inputs";
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "pass a product", ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "producer", sub_task: "produce", delegate: { harness: "claude" }, output_contract: { required_artifact_paths: ["product.json"] } },
			{ kind: "delegate", node_id: "consumer", sub_task: "consume", delegate: { harness: "claude" }, depends_on: ["producer"] },
		],
	});
	atomicJson(join(cwd, "product.json"), { value: "original" });
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	let waitingPid: number | undefined;
	const manifest = await executePreparedLaunch(deps, { ...prepared, taskId, update(manifest) {
		const consumer = manifest.pane_manifest[1];
		if (tamper === "none" || waitingPid || consumer.status !== "ready") return;
		waitingPid = parseWorkerReady(readJson(readyPath(sessionDir, consumer.instance_id))).pid;
		process.kill(waitingPid, "SIGSTOP");
	} });
	const [producer, consumer] = manifest.pane_manifest;
	const indexFile = join(sessionDir, "upstream-index.json");
	if (waitingPid) {
		try {
			const deadline = Date.now() + 5000;
			while (!readJson<UpstreamIndex>(indexFile).entries.length && Date.now() < deadline) await delay(15);
			const index = readJson<UpstreamIndex>(indexFile);
			assert.equal(index.entries[0]?.instance_id, producer.instance_id);
			if (tamper === "artifact") atomicJson(join(cwd, "product.json"), { value: "changed" });
			else atomicJson(indexFile, { ...index, entries: index.entries.map(entry => ({ ...entry, artifacts: [] })) });
		} finally { process.kill(waitingPid, "SIGCONT"); }
	}
	const result = resultPath(sessionDir, consumer.instance_id);
	const error = join(sessionDir, `${consumer.instance_id}.error.json`);
	const prompt = join(cwd, `${consumer.attempt_id}.prompt.txt`);
	const deadline = Date.now() + 5000;
	while (!existsSync(result) && !existsSync(error) && Date.now() < deadline) await delay(15);
	if (tamper !== "none") {
		assert.match(readJson<{ error: string }>(error).error, tamper === "artifact" ? /changed content hash.*product\.json/i : /upstream index.*mismatch/i);
		assert.equal(existsSync(prompt), false);
		return;
	}
	assert.equal(parseCompletion(readJson(result), expectationFor(manifest, consumer)).result.status, "success");
	const paths = join(sessionDir, `${consumer.instance_id}.delegate-artifacts.json`);
	assert.ok(readFileSync(prompt, "utf8").includes(paths));
	assert.deepEqual(readJson(paths), { producer: [join(cwd, "product.json")] });
});

const success = JSON.stringify({ type: "result", subtype: "success", summary: "finished", session_id: "stub-1", cli_version: "0.1", usage: { input_tokens: 4, output_tokens: 2 } });

interface HarnessOptions { requireProduct?: boolean; requiredArtifactPaths?: string[]; requiredChecks?: string[]; waitForStdin?: boolean; hang?: boolean; symlinkAttempts?: boolean; replaceTranscript?: boolean; taskTimeoutMs?: number; inactivityS?: number; missingHarness?: boolean; repeatEvents?: boolean; promptBlocked?: boolean; nested?: boolean; fallback?: boolean; bypass?: boolean; outsideWrite?: boolean; writeScope?: boolean }

const terminal = (fields: Record<string, unknown>) => JSON.stringify({ type: "result", subtype: "success", summary: "finished", ...fields });

function runFixture(t: test.TestContext, lines: string[], exitCode: number, options: HarnessOptions = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-tracer-"));
	t.after(() => {
		const pidFile = join(cwd, "nested.pid");
		if (existsSync(pidFile)) {
			try { process.kill(-Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* exited */ }
		}
		rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", "tracer");
	mkdirSync(sessionDir, { recursive: true });
	const external = join(cwd, "external");
	if (options.symlinkAttempts) {
		mkdirSync(external);
		symlinkSync(external, join(sessionDir, "attempts"));
	}
	if (!options.missingHarness) installFakeDelegateHarness(cwd);
	if (options.writeScope) assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
	if (options.requireProduct) atomicJson(join(cwd, "product.json"), { count: 2 });
	atomicJson(join(cwd, "script.json"), { sessionDir, lines, exitCode, ...options });
	if (options.fallback) writeFileSync(join(cwd, "busctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });

	const identity = { run_id: "tracer", node_id: "external", persona_name: "external", instance_id: "external", attempt_id: "external" };
	const configPath = join(sessionDir, "config.json");
	atomicJson(configPath, {
		...identity, task_id: identity.run_id, version: 12, kind: "delegate", runner_kinds: ["delegate"], runner_extensions: { delegate_evidence: 1 },
		delegate: { harness: "claude", inactivity_s: options.inactivityS ?? 1, model: "configured-test", ...(options.bypass ? { permission_posture: "bypass" } : {}) },
		...(options.writeScope ? { write_scope_mode: "blocking", write_paths: ["observed.json", "external.prompt.txt"] } : {}),
		token: "tracer-token", topology: "chain", session_dir: sessionDir, project_cwd: cwd, coms_dir: join(cwd, "coms"),
		coms_project: "test", ready_timeout_ms: 3000, task_timeout_ms: options.taskTimeoutMs ?? 3000, sub_task: "trace",
		...(options.requireProduct ? { output_contract: { required_artifact_paths: ["product.json"], properties: { count: { type: "number" } }, required_fields: ["count"] } } : {}),
		...(options.requiredArtifactPaths ? { output_contract: { required_artifact_paths: options.requiredArtifactPaths } } : {}),
		...(options.requiredChecks ? { required_checks: options.requiredChecks } : {}),
	});
	atomicJson(join(sessionDir, "release.json"), { task_id: identity.run_id, token: "tracer-token" });
	const child = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", configPath], {
		cwd, timeout: 8000, encoding: "utf8", env: { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PATH: options.missingHarness ? cwd : `${cwd}:${process.env.PATH}`, HERDR_PANE_ID: "ambient", GIT_TERMINAL_PROMPT: "1", GITHUB_TOKEN: "scrub-me", XDG_TEST_TOKEN: "scrub-me", ARBITRARY_VALUE: "scrub-me", BOOTSTRAP_STUB_AUTH: "keep-me" },
	});
	assert.equal(child.status, 0, child.stderr || String(child.error));
	return { cwd, sessionDir, identity, external };
}

function run(t: test.TestContext, lines: string[], exitCode: number, options?: HarnessOptions) {
	const { cwd, sessionDir, identity } = runFixture(t, lines, exitCode, options);
	const expected = { ...identity, kind: "delegate" as const };
	const raw = readJson<Record<string, unknown>>(resultPath(sessionDir, identity.instance_id));
	return { cwd, sessionDir, raw, expected, completion: parseCompletion(raw, expected) };
}

tracerTest("delegate runs headlessly with closed stdin, a pre-published execution handle and a filtered environment", t => {
	const f = run(t, [success], 0, { waitForStdin: true });
	assert.equal(f.completion.result.status, "success");
	assert.equal(readJson<Record<string, unknown>>(readyPath(f.sessionDir, "external")).host_ref, undefined);
	const env = readJson<Record<string, unknown>>(join(f.cwd, "observed.json"));
	assert.equal(env.GITHUB_TOKEN, undefined);
	assert.equal(env.XDG_TEST_TOKEN, undefined);
	assert.equal(env.ARBITRARY_VALUE, undefined);
	assert.equal(env.HERDR_PANE_ID, undefined);
	assert.equal(env.BOOTSTRAP_STUB_AUTH, "keep-me");
	assert.equal(env.GIT_TERMINAL_PROMPT, "0");
	const handle = readJson<Record<string, unknown>>(join(f.sessionDir, "external.pgid.json"));
	assert.equal(handle.launch_mode, "headless_process");
	if (spawnSync("systemd-run", ["--user", "--scope", "--quiet", "/bin/true"], { timeout: 2000 }).status === 0) {
		assert.match(String(handle.scope), /\/bootstrap-[a-f\d-]+\.scope$/);
	}
});

tracerTest("a user scope stops nested processes that outlive terminate and lets the harness flush", t => {
	if (spawnSync("systemd-run", ["--user", "--scope", "--quiet", "/bin/true"], { timeout: 2000 }).status !== 0) {
		t.skip("requires a user scope");
		return;
	}
	const f = run(t, [], 0, { nested: true, hang: true });
	assert.ok(existsSync(join(f.cwd, "flushed")));
	assert.equal(f.completion.result.status, "failure", "watchdog outcome requires verified scope termination");
});

tracerTest("fallback refuses an exit while a nested process has escaped the process group", t => {
	const f = runFixture(t, [success], 0, { nested: true, fallback: true });
	const handle = readJson<Record<string, unknown>>(join(f.sessionDir, "external.pgid.json"));
	assert.equal(handle.scope, undefined);
	assert.ok(existsSync(join(f.cwd, "nested.pid")));
	assert.equal(existsSync(resultPath(f.sessionDir, "external")), false);
	assert.match(readFileSync(join(f.sessionDir, "external.disposition.json"), "utf8"), /needs_attention/);
});

for (const crash of [false, true]) tracerTest(crash ? "restart recovers a persisted delegate scope after runner SIGKILL" : "cancel during watchdog grace waits for scope termination and wins over a result", async t => {
	if (spawnSync("systemd-run", ["--user", "--scope", "--quiet", "/bin/true"], { timeout: 2000 }).status !== 0) {
		t.skip("requires a user scope");
		return;
	}
	const cwd = mkdtempSync(join(tmpdir(), "delegate-settlement-"));
	const taskId = "delegate-settlement";
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PATH: `${cwd}:${process.env.PATH}`, PI_COMS_DIR: join(cwd, "coms") };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("unexpected Host operation"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
		defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	atomicJson(join(cwd, "script.json"), { sessionDir, nested: true, hang: true, lines: [success], exitCode: 0 });
	const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "settlement trace", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude", inactivity_s: crash ? 30 : 1 } }],
	});
	const manifest = await executePreparedLaunch(deps, { ...prepared, taskId });
	const entry = manifest.pane_manifest[0];
	const expected = expectationFor(manifest, entry);
	const path = commandProcessGroupPath(sessionDir, entry.instance_id);
	const waitFor = async (predicate: () => boolean, description: string) => {
		const deadline = Date.now() + 10_000;
		while (!predicate() && Date.now() < deadline) await delay(20);
		assert.ok(predicate(), description);
	};
	await waitFor(() => existsSync(path), "execution handle was not persisted");
	const handle = parseCommandProcessGroupRecord(readJson(path), expected);
	t.after(async () => { await stopExecution(handle, 0); });
	assert.ok(handle.scope);
	await waitFor(() => existsSync(join(cwd, crash ? "nested.pid" : "flushed")), "fixture did not reach the expected process phase");
	if (crash) {
		const ready = parseWorkerReady(readJson(readyPath(sessionDir, entry.instance_id)));
		process.kill(ready.pid, "SIGKILL");
		await waitFor(() => !processAlive(ready), "original runner survived SIGKILL");
	}
	const live = settlementObservations(deps, taskId, cwd);
	assert.equal(live.execution_settlement.state, "unknown");
	assert.match(live.resume_risk.join(";"), /surviving local execution/);
	writeRunCancelRecord(sessionDir, { run_id: taskId, reason: "operator cancelled", requestedAt: new Date().toISOString(), graceMs: DEFAULT_CANCEL_GRACE_MS });
	if (crash) {
		const restarted = spawn(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", join(sessionDir, `${entry.instance_id}.config.json`)], { cwd, env, stdio: "ignore" });
		t.after(() => { if (restarted.exitCode === null) restarted.kill("SIGKILL"); });
	}
	const disposition = dispositionPath(sessionDir, entry.instance_id);
	assert.equal(existsSync(disposition), false, "cancellation was recorded before the process scope emptied");
	await waitFor(() => existsSync(disposition), "cancelled disposition was not published");
	assert.equal(parseDisposition(readJson(disposition), expected).state, "cancelled");
	assert.equal(existsSync(resultPath(sessionDir, entry.instance_id)), false);
	assert.equal(executionState(handle), "empty");
	const empty = settlementObservations(deps, taskId, cwd);
	assert.equal(empty.execution_settlement.state, "settled", empty.execution_settlement.reason);
	assert.deepEqual(empty.resume_risk, []);
	atomicJson(path, { ...handle, scope: undefined, descendant_marker: undefined });
	const unknown = settlementObservations(deps, taskId, cwd);
	assert.equal(unknown.execution_settlement.state, "unknown");
	assert.match(unknown.resume_risk.join(";"), /descendants cannot be verified stopped/);
});

test("executionState handles ENODEV during systemd cgroup teardown while failing closed on other errors", () => {
	const handle = {
		run_id: "r1", node_id: "n1", instance_id: "i1", attempt_id: "i1.1", token: "tok",
		pgid: 999999, launch_mode: "headless_process" as const, scope: "/user.slice/bootstrap-test.scope",
	};
	const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
	const enodev = () => Object.assign(new Error("ENODEV"), { code: "ENODEV" });
	const eacces = () => Object.assign(new Error("EACCES"), { code: "EACCES" });

	// ENODEV on cgroup.events followed by ENOENT on scope dir -> cgroup was torn down cleanly -> "empty".
	assert.equal(executionState(handle, {
		readFileSync: path => { if (path.endsWith("/cgroup.events")) throw enodev(); return "cpu"; },
		statSync: () => { throw enoent(); },
	}), "empty");

	// ENODEV while scope dir is briefly still present, then transitions to populated 0 on re-read -> "empty".
	let reads = 0;
	assert.equal(executionState(handle, {
		readFileSync: path => {
			if (!path.endsWith("/cgroup.events")) return "cpu";
			if (++reads === 1) throw enodev();
			return "populated 0\n";
		},
		statSync: () => ({}),
	}), "empty");
	assert.equal(reads, 2);

	// ENODEV while scope dir stays present across re-reads -> fails closed as "unknown".
	assert.equal(executionState(handle, {
		readFileSync: path => { if (path.endsWith("/cgroup.events")) throw enodev(); return "cpu"; },
		statSync: () => ({}),
	}), "unknown");

	// Non-ENOENT/ENODEV error on cgroup.events -> fails closed as "unknown" without trusting statSync.
	let statCalled = false;
	assert.equal(executionState(handle, {
		readFileSync: path => { if (path.endsWith("/cgroup.events")) throw eacces(); return "cpu"; },
		statSync: () => { statCalled = true; throw enoent(); },
	}), "unknown");
	assert.equal(statCalled, false);

	// ENODEV followed by non-ENOENT error on statSync -> fails closed as "unknown".
	assert.equal(executionState(handle, {
		readFileSync: path => { if (path.endsWith("/cgroup.events")) throw enodev(); return "cpu"; },
		statSync: () => { throw eacces(); },
	}), "unknown");
});

tracerTest("scoped defaults to read-only with external tools and network off", t => {
	const f = run(t, [success], 0);
	assert.deepEqual(readJson(join(f.sessionDir, "policy.json")), { permission_posture: "scoped", sandbox: "read-only", write_paths: [], external_tools: false, network: false });
});

tracerTest("mechanical Write scope blocks a successful harness that ignores workspace-write controls", t => {
	const f = run(t, [success], 0, { writeScope: true, outsideWrite: true });
	assert.equal(f.completion.result.status, "failure");
	assert.equal(f.completion.handoff_suppression, "write_scope");
	const observation = readJson<{ before_complete: boolean; after_complete: boolean; assessment: { status: string; violations: string[] } }>(writeScopePath(f.sessionDir, "external"));
	assert.equal(observation.before_complete, true);
	assert.equal(observation.after_complete, true);
	assert.equal(observation.assessment.status, "violation");
	assert.deepEqual(observation.assessment.violations, ["closed.txt"]);
	assert.deepEqual(readJson(join(f.sessionDir, "policy.json")), { permission_posture: "scoped", sandbox: "workspace-write", write_paths: ["observed.json", "external.prompt.txt"], external_tools: false, network: false });
});

tracerTest("bypass invocation records unbounded external effects in completion evidence", t => {
	const f = run(t, [success], 0, { bypass: true });
	assert.equal(f.completion.result.status, "success");
	assert.equal(f.completion.delegate_evidence?.permission_posture, "bypass");
	assert.equal(f.completion.delegate_evidence?.unbounded_external_effects, true);
	assert.equal(readJson<{ sandbox: string }>(join(f.sessionDir, "policy.json")).sandbox, "bypass");
});

tracerTest("a standalone delegate touching a closed Risk lane settles blocked without routing", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-closed-"));
	const taskId = "delegate-closed";
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify({ lanes: { closed: ["closed.txt"] } }));
	installFakeDelegateHarness(cwd);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "closed trace", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude" } }],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0, outsideWrite: true });
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const [entry] = store.load(taskId).pane_manifest;
	const path = dispositionPath(sessionDir, entry.instance_id);
	const result = resultPath(sessionDir, entry.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(path) && !existsSync(result) && Date.now() < deadline) await delay(25);
	assert.equal(existsSync(result), false, "the attempt must not publish a routable completion");
	const disposition = readJson<{ state: string; reason: string }>(path);
	assert.equal(disposition.state, "blocked");
	assert.match(disposition.reason, /closed.*closed\.txt/i);
});

tracerTest("delegate validates output contracts and stamps file artifacts for downstream verification", t => {
	const event = (count: unknown) => JSON.stringify({ type: "result", subtype: "success", summary: "finished", outputs: { count } });
	const passing = run(t, [event(2)], 0, { requireProduct: true });
	assert.equal(passing.completion.result.status, "success");
	assert.equal(passing.completion.result.artifacts?.[0]?.sha256, createHash("sha256").update(readFileSync(join(passing.cwd, "product.json"))).digest("hex"));
	const failing = run(t, [event("two")], 0, { requireProduct: true });
	assert.equal(failing.completion.result.status, "failure");
	assert.match(failing.completion.result.detail, /count.*number/);
});

tracerTest("oversized multi-turn stream is preserved byte for byte and v12 evidence records its digest", t => {
	const lines = [...Array.from({ length: 128 }, () => JSON.stringify({ type: "assistant", text: "x".repeat(8192) })), success];
	const f = run(t, lines, 23);
	assert.equal(f.completion.result.status, "success");
	assert.equal(f.completion.version, 12);
	assert.deepEqual(f.raw.runner_kinds, ["delegate"]);
	assert.deepEqual(f.raw.runner_extensions, { delegate_evidence: 1 });
	const evidence = f.raw.delegate_evidence;
	assert.ok(evidence && typeof evidence === "object" && "transcript_path" in evidence && typeof evidence.transcript_path === "string");
	const expected = lines.join("\n") + "\n";
	assert.equal(readFileSync(join(f.sessionDir, evidence.transcript_path), "utf8"), expected);
	assert.deepEqual(evidence, {
		version: 1, harness: "claude", cli_version: "0.1", session_id: "stub-1", transcript_path: evidence.transcript_path,
		transcript_sha256: createHash("sha256").update(expected).digest("hex"), error_class: null, permission_posture: "scoped",
		usage: { input_tokens: 4, cached_input_tokens: null, cache_write_tokens: null, output_tokens: 2, model: "configured-test", model_source: "configured" },
	});
	assert.throws(() => parseCompletion({ ...f.raw, runner_extensions: { delegate_evidence: 2 } }, f.expected), /extension/i);
	assert.throws(() => parseCompletion({ ...f.raw, delegate_evidence: { ...evidence, version: 2 } }, f.expected), /delegate_evidence/);
	assert.equal(parseCompletion({ result: { summary: "legacy", status: "success" } }, { run_id: "legacy", instance_id: "legacy" }).result.summary, "legacy");
});

tracerTest("a silent harness is stopped by the event inactivity watchdog", t => {
	const f = run(t, [], 0, { hang: true });
	assert.equal(f.completion.result.status, "failure");
	assert.equal(f.completion.delegate_evidence?.error_class, "stall");
	assert.match(f.completion.result.summary, /event stream stalled/);
});

tracerTest("delegate fails without writing through a symlinked transcript parent", t => {
	const f = runFixture(t, [success], 0, { symlinkAttempts: true });
	assert.equal(existsSync(join(f.external, "external", "delegate.ndjson")), false);
	assert.equal(existsSync(join(f.cwd, "observed.json")), false);
	assert.equal(existsSync(resultPath(f.sessionDir, "external")), false);
	assert.match(readJson<{ error: string }>(join(f.sessionDir, "external.error.json")).error, /Cannot open delegate transcript/);
});

tracerTest("delegate does not publish evidence for a replaced transcript", t => {
	const f = runFixture(t, [success], 0, { replaceTranscript: true });
	assert.equal(readFileSync(join(f.sessionDir, "attempts", "external", "delegate.ndjson"), "utf8"), "replacement\n");
	assert.equal(existsSync(resultPath(f.sessionDir, "external")), false);
	assert.match(readJson<{ error: string }>(join(f.sessionDir, "external.error.json")).error, /Delegate transcript path changed/);
});

tracerTest("an explicit terminal authentication error cannot be published as success", t => {
	const event = JSON.stringify({ type: "result", subtype: "success", summary: "finished", error_class: "authentication" });
	const f = run(t, [event], 0);
	assert.equal(f.completion.result.status, "failure");
	assert.equal(f.completion.delegate_evidence?.error_class, "authentication");
});

tracerTest("a wall-clock deadline is not classified as an inactivity stall", t => {
	const f = run(t, [], 0, { hang: true, taskTimeoutMs: 300, inactivityS: 30 });
	assert.equal(f.completion.result.status, "failure");
	assert.match(f.completion.result.summary, /duration deadline exceeded/);
	assert.equal(f.completion.delegate_evidence?.error_class, "deadline");
});

tracerTest("delegate prompt matches bounded Pi brief formatting including learned constraints and truncation", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-brief-parity-"));
	const taskId = "delegate-brief-parity";
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	installFakeDelegateHarness(cwd);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	atomicJson(join(cwd, ".pi", "constraints.json"), {
		version: 1,
		constraints: [
			{ id: "c-active", text: "Keep changes scoped and deterministic", provenance: { note: "test" }, status: "active" },
			{ id: "c-retired", text: "Retired rule must stay out", provenance: { note: "test" }, status: "retired" },
		],
	});
	const oversizedTask = "T".repeat(BRIEF_FIELD_MAX_BYTES + 200);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: oversizedTask, ready_timeout_ms: 5000,
		acceptance_criteria: ["ac-1"], constraints: ["explicit-constraint"], use_learned_constraints: true,
		agents: [{
			kind: "delegate", node_id: "external", sub_task: "verify brief parity",
			acceptance_criteria: ["node-ac"], constraints: ["node-constraint"], read_paths: ["src/**"],
			delegate: { harness: "claude" },
		}],
	});
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const entry = manifest.pane_manifest[0];
	const resFile = resultPath(sessionDir, entry.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(resFile) && Date.now() < deadline) await delay(20);
	assert.equal(parseCompletion(readJson(resFile), expectationFor(manifest, entry)).result.status, "success");
	const config = readJson<Parameters<typeof formatAuthoritativeBriefWithMeta>[0]>(join(sessionDir, `${entry.instance_id}.config.json`));
	const taskInput = readJson<Parameters<typeof formatAuthoritativeBriefWithMeta>[1]>(taskInputPath(sessionDir, entry.instance_id));
	const expectedBrief = formatAuthoritativeBriefWithMeta(config, taskInput, { inbound: [], outbound: resolvedOutboundEdges(config) }, { retrievalChannel: "file" }).text;
	const prompt = readFileSync(join(cwd, `${entry.attempt_id}.prompt.txt`), "utf8");
	assert.ok(prompt.includes(`## Authoritative assignment instructions\n${expectedBrief}`));
	assert.match(prompt, /\[Truncated\. Retrieve full input/);
	assert.match(prompt, /\[c-active\] Keep changes scoped and deterministic/);
	assert.equal(prompt.includes("Retired rule must stay out"), false);
});

for (const fault of ["tampered-unhashed-input", "missing-upstream-index"] as const) tracerTest(`delegate refuses ${fault} before exec`, async t => {
	const cwd = mkdtempSync(join(tmpdir(), `delegate-${fault}-`));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const taskId = `delegate-${fault}`;
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "verify tamper gate", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "check", delegate: { harness: "claude" } }],
	});
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	let injected = false;
	await executePreparedLaunch(deps, { ...prepared, taskId, update(manifest) {
		if (injected || manifest.pane_manifest[0].status !== "ready" || existsSync(join(sessionDir, "release.json"))) return;
		injected = true;
		if (fault === "tampered-unhashed-input") {
			const path = taskInputPath(sessionDir, manifest.pane_manifest[0].instance_id);
			const original = readJson<ReturnType<typeof buildTaskInputRecord>>(path);
			atomicJson(path, { ...original, assignment: { ...original.assignment, sub_task: "tampered-without-rehash" } });
		} else {
			unlinkSync(join(sessionDir, "upstream-index.json"));
		}
	} });
	const entry = store.load(taskId).pane_manifest[0];
	const errorPath = join(sessionDir, `${entry.instance_id}.error.json`);
	const resPath = resultPath(sessionDir, entry.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(errorPath) && !existsSync(resPath) && Date.now() < deadline) await delay(20);
	assert.equal(existsSync(resPath), false);
	assert.equal(existsSync(join(cwd, "observed.json")), false);
	assert.match(
		readJson<{ error: string }>(errorPath).error,
		fault === "tampered-unhashed-input" ? /input_hash mismatch/i : /Missing delegate upstream-index\.json/i,
	);
});

tracerTest("delegate join receives verified upstream artifact paths from multiple producers", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-join-inputs-"));
	const taskId = "delegate-join-inputs";
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	installFakeDelegateHarness(cwd);
	atomicJson(join(cwd, "left.json"), { side: "left" });
	atomicJson(join(cwd, "right.json"), { side: "right" });
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "join artifacts", ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "left", sub_task: "produce left", delegate: { harness: "claude" }, output_contract: { required_artifact_paths: ["left.json"] } },
			{ kind: "delegate", node_id: "right", sub_task: "produce right", delegate: { harness: "claude" }, output_contract: { required_artifact_paths: ["right.json"] } },
			{ kind: "delegate", node_id: "joiner", sub_task: "consume both", delegate: { harness: "claude" }, depends_on: ["left", "right"] },
		],
	});
	const manifest = await executePreparedLaunch(deps, { ...prepared, taskId });
	const [left, right, joiner] = manifest.pane_manifest;
	const joinResult = resultPath(sessionDir, joiner.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(joinResult) && Date.now() < deadline) await delay(20);
	assert.equal(parseCompletion(readJson(joinResult), expectationFor(manifest, joiner)).result.status, "success");
	const pathsFile = join(sessionDir, `${joiner.instance_id}.delegate-artifacts.json`);
	assert.deepEqual(readJson(pathsFile), { left: [join(cwd, "left.json")], right: [join(cwd, "right.json")] });
	const prompt = readFileSync(join(cwd, `${joiner.attempt_id}.prompt.txt`), "utf8");
	for (const expectedText of [
		taskInputPath(sessionDir, joiner.instance_id),
		join(sessionDir, "upstream-index.json"),
		pathsFile,
		resultPath(sessionDir, left.instance_id),
		resultPath(sessionDir, right.instance_id),
	]) {
		assert.ok(prompt.includes(expectedText), `join prompt missing ${expectedText}`);
	}
});

tracerTest("delegate refuses a tampered transitive ancestor entry in upstream-index.json before exec", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-ancestor-tamper-"));
	const taskId = "delegate-ancestor-tamper";
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	installFakeDelegateHarness(cwd);
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "three step chain", ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "first", sub_task: "step 1", delegate: { harness: "claude" } },
			{ kind: "delegate", node_id: "middle", sub_task: "step 2", delegate: { harness: "claude" }, depends_on: ["first"] },
			{ kind: "delegate", node_id: "last", sub_task: "step 3", delegate: { harness: "claude" }, depends_on: ["middle"] },
		],
	});
	let pausedLastPid: number | undefined;
	const manifest = await executePreparedLaunch(deps, { ...prepared, taskId, update(m) {
		const last = m.pane_manifest[2];
		if (pausedLastPid || last.status !== "ready") return;
		pausedLastPid = parseWorkerReady(readJson(readyPath(sessionDir, last.instance_id))).pid;
		process.kill(pausedLastPid, "SIGSTOP");
	} });
	const [first, middle, last] = manifest.pane_manifest;
	const indexFile = join(sessionDir, "upstream-index.json");
	try {
		const deadline = Date.now() + 5000;
		while (readJson<UpstreamIndex>(indexFile).entries.length < 2 && Date.now() < deadline) await delay(15);
		const index = readJson<UpstreamIndex>(indexFile);
		assert.ok(index.entries.some(e => e.instance_id === first.instance_id));
		assert.ok(index.entries.some(e => e.instance_id === middle.instance_id));
		atomicJson(indexFile, {
			...index,
			entries: index.entries.map(e => e.instance_id === first.instance_id ? { ...e, summary: "tampered ancestor summary" } : e),
		});
	} finally {
		if (pausedLastPid) process.kill(pausedLastPid, "SIGCONT");
	}
	const errPath = join(sessionDir, `${last.instance_id}.error.json`);
	const resPath = resultPath(sessionDir, last.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(errPath) && !existsSync(resPath) && Date.now() < deadline) await delay(15);
	assert.equal(existsSync(resPath), false);
	assert.equal(existsSync(join(cwd, `${last.attempt_id}.prompt.txt`)), false);
	assert.match(readJson<{ error: string }>(errPath).error, /upstream index.*mismatch.*first/i);
});

tracerTest("delegate fails output contract when required artifact is missing, explicit artifact escapes scope, or required check lacks evidence", t => {
	const okOutputs = JSON.stringify({ type: "result", subtype: "success", summary: "finished", outputs: { count: 2 } });
	const escaping = JSON.stringify({
		type: "result", subtype: "success", summary: "finished", outputs: { count: 2 },
		artifacts: [{ type: "file", path: "../escape.txt", action: "created" }],
	});
	const escaped = run(t, [escaping], 0, { requireProduct: true });
	assert.equal(escaped.completion.result.status, "failure");
	assert.equal(escaped.completion.delegate_evidence?.error_class, "protocol");
	assert.match(escaped.completion.result.detail, /escapes project\/session scope/i);

	const missingArtifact = run(t, [okOutputs], 0, { requireProduct: false, requiredArtifactPaths: ["missing.json"] });
	assert.equal(missingArtifact.completion.result.status, "failure");
	assert.equal(missingArtifact.completion.delegate_evidence?.error_class, "protocol");
	assert.match(missingArtifact.completion.result.detail, /Missing required artifact/i);

	const missingCheck = run(t, [okOutputs], 0, { requiredChecks: ["tests"] });
	assert.equal(missingCheck.completion.result.status, "failure");
	assert.equal(missingCheck.completion.delegate_evidence?.error_class, "protocol");
	assert.match(missingCheck.completion.result.detail, /tests/i);
});

tracerTest("a failed or missing terminal event is a failure even when the harness exits zero", t => {
	for (const lines of [
		[JSON.stringify({ type: "result", subtype: "success", is_error: true, summary: "auth failed", error_class: "authentication" })],
		["{invalid"],
		[],
		[JSON.stringify({ type: "result", subtype: "success", summary: "invalid outputs", outputs: [] })],
	]) {
		const f = run(t, lines, 0);
		assert.equal(f.completion.result.status, "failure");
		if (lines.length === 0) assert.equal(f.completion.delegate_evidence?.error_class, "protocol");
	}
});

for (const [label, fields, errorClass] of [
	["success with error flag", { is_error: true }, "protocol"],
	["failed turn on exit zero", { subtype: "failed" }, "protocol"],
	["short auth error alias", { is_error: true, error_class: "auth" }, "authentication"],
	["auth_error alias", { is_error: true, error_class: "auth_error" }, "authentication"],
	["unknown harness error", { error_class: "unknown-vendor-error" }, "protocol"],
] as const) {
	tracerTest(label, t => {
		const f = run(t, [terminal(fields)], 0);
		assert.equal(f.completion.result.status, "failure");
		assert.equal(f.completion.delegate_evidence?.error_class, errorClass);
	});
}

tracerTest("a missing gated executable is a configuration failure, not a missing terminal event", t => {
	const f = run(t, [success], 0, { missingHarness: true });
	assert.equal(f.completion.result.status, "failure");
	assert.equal(f.completion.delegate_evidence?.error_class, "configuration");
	assert.match(f.completion.result.summary, /bootstrap-fake-delegate/);
});

tracerTest("a valid terminal result succeeds even at the gate's missing-executable exit code", t => {
	const f = run(t, [success], 127);
	assert.equal(f.completion.result.status, "success");
	assert.equal(f.completion.delegate_evidence?.error_class, null);
});

tracerTest("a loop emitting progress is stopped by the absolute attempt deadline", t => {
	const event = JSON.stringify({ type: "assistant", text: "still working" });
	const f = run(t, [event], 0, { repeatEvents: true, taskTimeoutMs: 2200 });
	assert.equal(f.completion.result.status, "failure");
	assert.equal(f.completion.delegate_evidence?.error_class, "deadline");
	const evidence = f.completion.delegate_evidence;
	assert.ok(evidence);
	assert.ok(readFileSync(join(f.sessionDir, evidence.transcript_path), "utf8").split(event).length > 2);
});

tracerTest("an unrecognized interactive prompt leaves stall evidence", t => {
	const prompt = "Confirm to continue [Y/n]";
	const f = run(t, [prompt], 0, { promptBlocked: true });
	assert.equal(f.completion.result.status, "failure");
	assert.equal(f.completion.delegate_evidence?.error_class, "stall");
	const evidence = f.completion.delegate_evidence;
	assert.ok(evidence);
	assert.equal(readFileSync(join(f.sessionDir, evidence.transcript_path), "utf8"), `${prompt}\n`);
});

for (const [label, fields, expectedClass, revisions] of [
	["authentication failure", { is_error: true, error_class: "authentication" }, "authentication", 0],
	["network failure", { is_error: true, error_class: "network" }, "network", 0],
	["rate-limit failure", { is_error: true, error_class: "rate_limit" }, "rate-limit", 0],
	["configuration failure", { is_error: true, error_class: "config" }, "configuration", 0],
	["schema-invalid reject", { outputs: { verdict: "reject", explanation: 42 } }, "protocol", 0],
	["invalid verdict", { outputs: { verdict: "retry", explanation: "revise the work" } }, "protocol", 0],
	["schema-valid reject", { outputs: { verdict: "reject", explanation: "revise the work" } }, null, 1],
] as const) {
	tracerTest(`delegate reviewer: ${label} spends ${revisions} revision(s)`, async t => {
		const cwd = mkdtempSync(join(tmpdir(), "delegate-review-"));
		const taskId = "delegate-review";
		const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PATH: `${cwd}:${process.env.PATH}`, PI_COMS_DIR: join(cwd, "coms") };
		const store = new SessionStore(join(cwd, "index"));
		cleanDetachedDelegate(t, cwd, store, taskId);
		const unexpected = () => { throw new Error("unexpected Host operation"); };
		const deps = {
			env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
			checkHostAvailable: unexpected, selectAndPreflightHost: unexpected, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
			isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: unexpected,
		};
		installFakeDelegateHarness(cwd);
		const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "trace review", ready_timeout_ms: 5000,
			agents: [
				{ kind: "delegate", node_id: "external", sub_task: "draft", delegate: { harness: "claude" } },
				{ kind: "delegate", node_id: "gate", sub_task: "review", depends_on: ["external"], delegate: { harness: "claude" },
					decision: { on_reject: "external", max_revisions: 1, reject: "reject" },
					output_contract: { properties: { explanation: { type: "string", required: true } } } },
			],
		});
		const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
		atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0, byNode: { gate: { lines: [terminal(fields)] } } });
		await executePreparedLaunch(deps, { ...prepared, taskId });
		const manifest = store.load(taskId);
		const gate = manifest.pane_manifest[1];
		const plan = manifest.review_plan;
		assert.ok(plan);
		const path = resultPath(sessionDir, `${gate.instance_id}.1`);
		const deadline = Date.now() + 5000;
		let settled;
		while (Date.now() < deadline) {
			if (existsSync(path)) {
				const completion = parseCompletion(readJson(path), expectationFor(manifest, gate));
				if (completion.delivery !== "pending") { settled = completion; break; }
			}
			await delay(25);
		}
		assert.ok(settled, "review completion did not settle");
		assert.equal(settled.result.status, revisions ? "success" : "failure", settled.result.detail);
		assert.equal(settled.delivery, revisions ? "sent" : "not_required");
		assert.equal(settled.delegate_evidence?.error_class, expectedClass);
		if (!revisions) assert.equal(settled.result.outputs, undefined);
		assert.equal(reviewVerdict(plan.loops[0], settled.result), revisions ? "reject" : undefined);
		assert.equal(reviewBudgetSummary(sessionDir, taskId, plan).reserved_attempts, plan.node_count + revisions * plan.loops[0].members.length);
	});
}

tracerTest("bypass does not weaken mechanical Write scope enforcement", t => {
	const f = run(t, [success], 0, { bypass: true, writeScope: true, outsideWrite: true });
	assert.equal(f.completion.result.status, "failure");
	assert.equal(f.completion.handoff_suppression, "write_scope");
	assert.equal(f.completion.delegate_evidence?.permission_posture, "bypass");
	assert.equal(f.completion.delegate_evidence?.unbounded_external_effects, true);
	const observation = readJson<{ assessment: { status: string; violations: string[] } }>(writeScopePath(f.sessionDir, "external"));
	assert.equal(observation.assessment.status, "violation");
	assert.deepEqual(observation.assessment.violations, ["closed.txt"]);
	assert.equal(readJson<{ sandbox: string }>(join(f.sessionDir, "policy.json")).sandbox, "bypass");
});

tracerTest("launch and node-runner refuse bypass with pass-through credentials if introduced after planning", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-bypass-cred-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const taskId = "delegate-bypass-cred";
	const store = new SessionStore(join(cwd, "index"));
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "bypass credential gate", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude", permission_posture: "bypass" } }],
	});
	prepared.prepared.nodes[0]!.delegate!.passthrough_env = ["DEPLOY_TOKEN"];
	await assert.rejects(
		() => executePreparedLaunch(deps, { ...prepared, taskId }),
		/bypass_with_passthrough_env/,
	);

	// Also prove node-runner refuses independently of the adapter if config.json carries bypass + passthrough_env.
	const sessionDir = join(cwd, ".pi", "agent-sessions", "runner-gate");
	mkdirSync(sessionDir, { recursive: true });
	const configPath = join(sessionDir, "config.json");
	const identity = { run_id: "runner-gate", node_id: "external", persona_name: "external", instance_id: "external", attempt_id: "external" };
	atomicJson(configPath, {
		...identity, task_id: identity.run_id, version: 12, kind: "delegate", runner_kinds: ["delegate"], runner_extensions: { delegate_evidence: 1 },
		delegate: { harness: "claude", permission_posture: "bypass", passthrough_env: ["DEPLOY_TOKEN"], inactivity_s: 1 },
		token: "runner-token", topology: "chain", session_dir: sessionDir, project_cwd: cwd, coms_dir: join(cwd, "coms"),
		coms_project: "test", ready_timeout_ms: 3000, task_timeout_ms: 3000, sub_task: "trace",
	});
	atomicJson(join(sessionDir, "release.json"), { task_id: identity.run_id, token: "runner-token" });
	const child = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", configPath], {
		cwd, timeout: 8000, encoding: "utf8", env,
	});
	assert.notEqual(child.status, 0);
	assert.match(child.stderr, /bypass_with_passthrough_env/);
	assert.equal(existsSync(join(cwd, "observed.json")), false);
});

tracerTest("a delegate Decision node in a review loop settles blocked on a closed Risk lane without requesting direction", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-closed-loop-"));
	const taskId = "delegate-closed-loop";
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify({ lanes: { closed: ["closed.txt"] } }));
	installFakeDelegateHarness(cwd);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
	};
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "closed decision trace", ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "worker", sub_task: "edit", delegate: { harness: "claude" } },
			{ kind: "delegate", node_id: "gate", sub_task: "approve", depends_on: ["worker"], delegate: { harness: "claude" }, decision: { on_reject: "worker", max_revisions: 1 } },
		],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const approveEvent = terminal({ outputs: { verdict: "approve" }, session_id: "gate-1", cli_version: "0.1" });
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [success],
		exitCode: 0,
		byNode: {
			worker: { outsideWrite: true },
			gate: { lines: [approveEvent] },
		},
	});
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const worker = manifest.pane_manifest[0]!;
	const dispFile = dispositionPath(sessionDir, `${worker.instance_id}.1`);
	const resFile = resultPath(sessionDir, `${worker.instance_id}.1`);
	const deadline = Date.now() + 5000;
	while (!existsSync(dispFile) && !existsSync(resFile) && Date.now() < deadline) await delay(25);
	assert.equal(existsSync(resFile), false, "closed-lane attempt must not publish a routable result");
	const disposition = parseDisposition(readJson(dispFile), expectationFor(manifest, worker));
	assert.equal(disposition.state, "blocked");
	assert.match(disposition.reason, /closed.*closed\.txt/i);
});

tracerTest("delegate reviewer gate settles blocked on closed Risk lane via evaluateDecisionApprovalRiskLane without requesting direction", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-reviewer-closed-"));
	const taskId = "delegate-reviewer-closed";
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify({ lanes: { closed: ["closed.txt"] } }));
	installFakeDelegateHarness(cwd);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const unexpected = () => { throw new Error("unexpected Host operation"); };
	const preflight: HostPreflightResult = { backend: "herdr", workspace_id: "test" };
	const host: Host = {
		backend: "herdr", preflight: async () => preflight, checkAvailable: () => {}, nodeExists: unexpected,
		closeNode: unexpected, sendWakeUp: unexpected, discoverOwnedNodes: unexpected,
		async launchNode(request) {
			const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore" });
			t.after(() => { child.kill(); });
			return { host_ref: {} };
		},
	};
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight }), assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: unexpected,
		defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "closed reviewer gate trace", ready_timeout_ms: 5000,
		agents: [
			{ kind: "command", node_id: "worker", command: process.execPath, args: ["-e", "require('node:fs').writeFileSync('closed.txt', 'closed\\n')"] },
			{ kind: "delegate", node_id: "gate", sub_task: "approve", depends_on: ["worker"], delegate: { harness: "claude" }, decision: { on_reject: "worker", max_revisions: 1 } },
		],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const approveEvent = terminal({ outputs: { verdict: "approve" }, session_id: "gate-1", cli_version: "0.1" });
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [approveEvent],
		exitCode: 0,
	});
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const worker = manifest.pane_manifest[0]!;
	const gate = manifest.pane_manifest[1]!;
	const workerResFile = resultPath(sessionDir, `${worker.instance_id}.1`);
	const gateDispFile = dispositionPath(sessionDir, `${gate.instance_id}.1`);
	const gateResFile = resultPath(sessionDir, `${gate.instance_id}.1`);
	const deadline = Date.now() + 5000;
	while (!existsSync(gateDispFile) && !existsSync(gateResFile) && Date.now() < deadline) await delay(25);
	assert.equal(existsSync(workerResFile), true, "command producer should complete before delegate gate evaluates risk lanes");
	assert.equal(existsSync(gateResFile), false, "closed-lane reviewer gate must not publish a routable approval result");
	assert.equal(existsSync(gateDispFile), true, "closed-lane reviewer gate must persist a blocked disposition");
	const disposition = parseDisposition(readJson(gateDispFile), expectationFor(manifest, gate));
	assert.equal(disposition.state, "blocked");
	assert.match(disposition.reason, /approval in closed risk lane.*closed\.txt.*not intervention-enabled/i);
	assert.equal(disposition.delegate_evidence?.permission_posture, "scoped");
	assert.equal(disposition.delegate_evidence?.error_class, null);
	assert.equal(disposition.delegate_evidence?.session_id, "gate-1");
	const status = observeStatus(deps, taskId, undefined, { assessCheckout: true });
	assert.equal(status.outcome.state, "blocked");
	const gateStatus = status.agents.find(a => a.node_id === "gate");
	assert.equal(gateStatus?.execution, "blocked");
	assert.equal(gateStatus?.risk_lane?.lane, "closed");
	assert.deepEqual(gateStatus?.risk_lane?.deciding_paths, ["closed.txt"]);
	assert.equal(gateStatus?.waiting_for_human, undefined);
	assert.deepEqual(readdirSync(sessionDir).filter(name => /human-wait|direction/i.test(name)), []);
});

tracerTest("non-decision mixed run scopes worker lanes to delegates so non-delegate siblings stay shared", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-lane-scope-"));
	const taskId = "delegate-lane-scope";
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify({ lanes: { closed: ["closed.txt"] } }));
	installFakeDelegateHarness(cwd);
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const unexpected = () => { throw new Error("unexpected Host operation"); };
	const preflight: HostPreflightResult = { backend: "herdr", workspace_id: "test" };
	const host: Host = {
		backend: "herdr", preflight: async () => preflight, checkAvailable: () => {}, nodeExists: unexpected,
		closeNode: unexpected, sendWakeUp: unexpected, discoverOwnedNodes: unexpected,
		async launchNode(request) {
			const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore" });
			t.after(() => { child.kill(); });
			return { host_ref: {} };
		},
	};
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight }), assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: unexpected,
	};
	const prepared = prepareDirectLaunch(deps, {
		topology: "team", project_cwd: cwd, task: "mixed team lane scoping", ready_timeout_ms: 5000,
		agents: [
			{ kind: "command", node_id: "cmd", command: process.execPath, args: ["-e", "process.exit(0)"] },
			{ kind: "delegate", node_id: "ext", sub_task: "trace", delegate: { harness: "claude" } },
		],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [success], exitCode: 0 });
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	assert.deepEqual(manifest.lanes, { contained: [], closed: ["closed.txt"] });
	const [cmd, ext] = manifest.pane_manifest;
	assert.equal(readJson<{ lanes?: unknown }>(join(sessionDir, `${cmd!.instance_id}.config.json`)).lanes, undefined);
	assert.deepEqual(readJson<{ lanes?: unknown }>(join(sessionDir, `${ext!.instance_id}.config.json`)).lanes, { contained: [], closed: ["closed.txt"] });
	const extResFile = resultPath(sessionDir, ext!.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(extResFile) && Date.now() < deadline) await delay(25);
	assert.equal(parseCompletion(readJson(extResFile), expectationFor(manifest, ext!)).result.status, "success");
});

tracerTest("fresh revision prompt matches Pi-worker revision header, feedback, and history without --resume", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-fresh-rev-"));
	const taskId = "delegate-fresh-rev";
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const host: Host = {
		backend: "herdr", preflight: async () => ({ backend: "herdr", workspace_id: "test" }), checkAvailable: () => {},
		nodeExists: noHost, closeNode: noHost, sendWakeUp: noHost, discoverOwnedNodes: noHost,
		async launchNode(request) {
			const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore" });
			t.after(() => { child.kill(); });
			return { host_ref: {} };
		},
	};
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight: { backend: "herdr", workspace_id: "test" } }),
		assertNotFactoryRequestId: () => {}, dispatcher: () => undefined, isFactoryManagedRun: () => false,
		reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
		defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "fresh revision shape", ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "external", sub_task: "implement", delegate: { harness: "claude", revision: "fresh" } },
			{ kind: "command", node_id: "gate", depends_on: ["external"], command: process.execPath,
				args: ["-e", "if (process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1')) { console.error('fix the edge case'); process.exit(1); }"],
				decision: { on_reject: "external", max_revisions: 1, reject_exit_codes: [1] } },
		],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [JSON.stringify({ type: "result", subtype: "success", session_id: "fresh-sess-1", summary: "done", outputs: { ok: true } })],
		exitCode: 0,
	});
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const [entry, gate] = manifest.pane_manifest;
	const gate2 = resultPath(sessionDir, `${gate!.instance_id}.2`);
	const deadline = Date.now() + 5000;
	while (!existsSync(gate2) && Date.now() < deadline) await delay(25);
	assert.equal(parseCompletion(readJson(gate2), { ...expectationFor(manifest, gate!), attempt_id: `${gate!.instance_id}.2` }).result.status, "success");

	const prompt2 = readFileSync(join(cwd, `${entry!.instance_id}.2.prompt.txt`), "utf8");
	assert.match(prompt2, new RegExp(`NEW REVISION ASSIGNMENT — Attempt ${entry!.instance_id}\\.2 \\(revision 1 of 1, node external\\)`));
	assert.match(prompt2, new RegExp(`Your earlier attempt \\(${entry!.instance_id}\\.1\\) was rejected by gate \\(${gate!.instance_id}\\.1, verdict="changes_requested"\\)`));
	assert.match(prompt2, /Latest review findings \(gate, /);
	assert.match(prompt2, /fix the edge case/);
	assert.match(prompt2, /Earlier attempts and review findings/);
	const flags1Path = join(sessionDir, `${entry!.instance_id}.1.flags.json`);
	const flags2Path = join(sessionDir, `${entry!.instance_id}.2.flags.json`);
	assert.equal(existsSync(flags1Path), true, "expected flags file for attempt 1");
	assert.equal(existsSync(flags2Path), true, "expected flags file for attempt 2");
	const flags1 = readJson<Record<string, string>>(flags1Path);
	const flags2 = readJson<Record<string, string>>(flags2Path);
	assert.equal(flags1.resume, undefined);
	assert.equal(flags2.resume, undefined);
	assert.notEqual(flags2.resume, "fresh-sess-1");
});

tracerTest("resume revision requires resumable_session, reuses session_id, pins system prompt, and has no local resume_risk when exited", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-resume-rev-"));
	const taskId = "delegate-resume-rev";
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const baseEnv = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const env = { ...baseEnv, PI_BOOTSTRAP_TEST_DELEGATE_RESUME: "1", PI_BOOTSTRAP_TEST_DELEGATE_STEERING: "1" };
	const host: Host = {
		backend: "herdr", preflight: async () => ({ backend: "herdr", workspace_id: "test" }), checkAvailable: () => {},
		nodeExists: noHost, closeNode: noHost, sendWakeUp: noHost, discoverOwnedNodes: noHost,
		async launchNode(request) {
			const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore" });
			t.after(() => { child.kill(); });
			return { host_ref: {} };
		},
	};
	const makeDeps = (e: NodeJS.ProcessEnv) => ({
		env: e, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight: { backend: "herdr", workspace_id: "test" } }),
		assertNotFactoryRequestId: () => {}, dispatcher: () => undefined, isFactoryManagedRun: () => false,
		reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
		defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	});
	installFakeDelegateHarness(cwd);
	const agents = [
		{ kind: "delegate" as const, node_id: "external", sub_task: "implement", delegate: { harness: "claude" as const, revision: "resume" as const } },
		{
			kind: "command" as const, node_id: "gate", depends_on: ["external"], command: process.execPath,
			args: ["-e", [
				"const fs = require('node:fs');",
				"if (process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1')) {",
				"  fs.writeFileSync('gate-waiting', '1');",
				"  const end = Date.now() + 5000;",
				"  while (!fs.existsSync('gate-release') && Date.now() < end) {}",
				"  console.error('needs revision');",
				"  process.exit(1);",
				"}",
			].join(" ")],
			decision: { on_reject: "external", max_revisions: 1, reject_exit_codes: [1] },
		},
	];
	// Without resumable_session capability, plan time rejects revision: "resume".
	assert.throws(() => prepareDirectLaunch(makeDeps(baseEnv), {
		topology: "graph", project_cwd: cwd, task: "resume denied", ready_timeout_ms: 5000, agents,
	}), /resumable_session/);

	const deps = makeDeps(env);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "resume allowed", ready_timeout_ms: 5000, agents,
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [JSON.stringify({ type: "result", subtype: "success", session_id: "sess-pin-42", summary: "attempt done", outputs: { ok: true } })],
		exitCode: 0,
	});
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const [entry, gate] = manifest.pane_manifest;
	// Wait until attempt 1 has exited and gate is waiting before releasing rejection.
	const waitDeadline = Date.now() + 5000;
	while (!existsSync(join(cwd, "gate-waiting")) && Date.now() < waitDeadline) await delay(25);
	assert.ok(existsSync(resultPath(sessionDir, `${entry!.instance_id}.1`)));

	// Between attempts: exited resumable delegate harness carries no local resume_risk.
	const between = settlementObservations(deps, taskId);
	assert.equal(between.resume_risk.some(r => r.includes(entry!.instance_id) && /local execution/i.test(r)), false);

	// Submit a steering note through production BootstrapService while the delegate is parked between attempts.
	const service = new BootstrapService({
		env,
		home: cwd,
		stateDir: join(cwd, "index"),
		execPath: process.execPath,
		extensionDir: resolve(import.meta.dirname, ".."),
	});
	const added = service.addSteeringNote(taskId, "external", "Please preserve the public export name", cwd);
	assert.ok(added.note_id);
	writeFileSync(join(cwd, "gate-release"), "go");

	const gate2 = resultPath(sessionDir, `${gate!.instance_id}.2`);
	const deadline = Date.now() + 5000;
	while (!existsSync(gate2) && Date.now() < deadline) await delay(25);
	assert.equal(parseCompletion(readJson(gate2), { ...expectationFor(manifest, gate!), attempt_id: `${gate!.instance_id}.2` }).result.status, "success");

	const flags1 = readJson<Record<string, string>>(join(sessionDir, `${entry!.instance_id}.1.flags.json`));
	const flags2 = readJson<Record<string, string>>(join(sessionDir, `${entry!.instance_id}.2.flags.json`));
	assert.equal(flags1.resume, undefined);
	assert.equal(flags2.resume, "sess-pin-42");
	assert.equal(flags2["system-prompt"], flags1["system-prompt"]);
	assert.doesNotMatch(flags2["system-prompt"] ?? "", /preserve the public export name/);

	const prompt2 = readFileSync(join(cwd, `${entry!.instance_id}.2.prompt.txt`), "utf8");
	assert.match(prompt2, /preserve the public export name/);
	const steeringIdx = prompt2.indexOf("## Human steering notes");
	assert.ok(steeringIdx >= 0, "expected steering notes block in prompt2");
	const steeringSection = prompt2.slice(steeringIdx);
	assert.doesNotMatch(steeringSection, /bootstrap_request_direction|bootstrap_complete|\bbootstrap_[a-z_]+/);
	assert.match(steeringSection, /report the conflict in your final result/i);
	const records = readSteeringRecords(sessionDir);
	assert.equal(records.notes.length, 1);
	assert.ok(records.claims.has(added.note_id));
});

tracerTest("a steering-capable delegate rejects steering submitted mid-attempt without queuing", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-mid-steer-"));
	const taskId = "delegate-mid-steer";
	const env = {
		...process.env,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_BOOTSTRAP_TEST_DELEGATE_STEERING: "1",
		PI_COMS_DIR: join(cwd, "coms"),
		PATH: `${cwd}:${process.env.PATH}`,
	};
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost, defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "mid steering reject", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude", inactivity_s: 2 } }],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), { sessionDir, lines: [], exitCode: 0, hang: true });
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const entry = store.load(taskId).pane_manifest[0]!;
	try {
		const deadline = Date.now() + 5000;
		while (!existsSync(join(cwd, "observed.json")) && Date.now() < deadline) await delay(25);
		assert.equal(observeStatus(deps, taskId).agents[0]!.execution, "running");
		assert.throws(() => addSteeringNote(deps, taskId, "external", "mid-attempt note"), /mid-attempt|between attempts/i);
		assert.deepEqual(readSteeringRecords(sessionDir).notes, []);
	} finally {
		const deadline = Date.now() + 5000;
		while (!existsSync(resultPath(sessionDir, entry.instance_id)) && Date.now() < deadline) await delay(25);
	}
});

for (const [label, subtype, outputContract, expectStatus, expectError] of [
	["settles with best attempt when output contract is satisfied", "success", undefined, "success", null],
	["fails per output contract when required artifact is missing", "success", { required_artifact_paths: ["missing.txt"] }, "failure", "protocol"],
	["fails with protocol error on question terminal subtype without human wait", "question", undefined, "failure", "protocol"],
] as const) tracerTest(`clarifying-question delegate ${label}`, async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-question-"));
	const taskId = "delegate-question";
	const env = { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PI_COMS_DIR: join(cwd, "coms"), PATH: `${cwd}:${process.env.PATH}` };
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost, defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "ask question", ready_timeout_ms: 5000,
		agents: [{
			kind: "delegate", node_id: "external", sub_task: "attempt task",
			delegate: { harness: "claude", inactivity_s: 2 },
			...(outputContract ? { output_contract: outputContract } : {}),
		}],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [JSON.stringify({ type: "result", subtype, session_id: "q-1", summary: "Should I update foo.ts or bar.ts? Best guess applied to foo.ts." })],
		exitCode: 0,
	});
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const entry = manifest.pane_manifest[0]!;
	const resPath = resultPath(sessionDir, entry.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(resPath) && Date.now() < deadline) await delay(25);
	const completion = parseCompletion(readJson(resPath), expectationFor(manifest, entry));
	assert.equal(completion.result.status, expectStatus);
	assert.equal(completion.delegate_evidence?.error_class ?? null, expectError);
	const observed = observeStatus(deps, taskId).agents[0]!;
	assert.notEqual(observed.wait_reason, "human");
	assert.notEqual(observed.execution, "waiting");
	assert.notEqual(observed.state, "waiting");
});

test("stub adapter pinSystemPrompt hook preserves recorded system prompt across resumes", () => {
	const calls: Array<{ recorded: string | undefined; current: string }> = [];
	const adapter = createStubDelegateAdapter({
		resumable: true,
		steeringNotes: true,
		pinSystemPrompt: (recorded, current) => {
			calls.push({ recorded, current });
			return recorded ?? current;
		},
	});
	const cwd = mkdtempSync(join(tmpdir(), "delegate-pin-"));
	try {
		const taskInput = buildTaskInputRecord({
			run_id: "t1", token: "tok", node_id: "ext", instance_id: "a1-ext", attempt_id: "a1-ext.2",
			brief: { task: "changed task" },
			assignment: { sub_task: "changed sub_task" },
		});
		const inv = adapter.buildInvocation(
			{
				task_id: "t1", token: "tok", node_id: "ext", instance_id: "a1-ext", attempt_id: "a1-ext.2",
				persona_name: "ext", kind: "delegate", delegate: { harness: "claude", permission_posture: "scoped", revision: "resume", inactivity_s: 60 },
				project_cwd: cwd, session_dir: cwd, sub_task: "changed sub_task",
			},
			{
				key: "a1-ext.2", inputKey: "a1-ext.1",
				taskInputPath: join(cwd, "a1-ext.1.input.json"),
				upstreamIndexPath: join(cwd, "upstream-index.json"),
				predecessorsMap: {},
				baseEnv: {},
				delegatePolicy: { permission_posture: "scoped", write_scope: { mode: "blocking", paths: [] } },
				delegateInputs: { taskInput, artifactPathsFile: join(cwd, "a1-ext.2.delegate-artifacts.json"), predecessors: [] },
				delegateResume: { session_id: "sess-9", system_prompt: "PINNED SYSTEM PROMPT" },
				steeringNotes: [{
					version: 1, note_id: "n1", seq: 1, task_id: "t1", node_id: "ext", instance_id: "a1-ext",
					created_at: new Date().toISOString(), text: "steer note text",
				}],
			},
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]!.recorded, "PINNED SYSTEM PROMPT");
		assert.match(calls[0]!.current, /changed sub_task/);
		assert.equal(inv.systemPrompt, "PINNED SYSTEM PROMPT");
		assert.ok(inv.args.includes("--resume") && inv.args[inv.args.indexOf("--resume") + 1] === "sess-9");
		assert.equal(inv.args[inv.args.indexOf("--system-prompt") + 1], "PINNED SYSTEM PROMPT");
		assert.match(inv.args[1] ?? "", /steer note text/);
		assert.doesNotMatch(inv.args[1] ?? "", /bootstrap_request_direction|bootstrap_complete|\bbootstrap_[a-z_]+/);
		assert.match(inv.args[1] ?? "", /report the conflict in your final result/i);
		assert.doesNotMatch(inv.systemPrompt ?? "", /steer note text/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

tracerTest("delegate invocation preparation error does not consume a pending steering note", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-prep-err-"));
	const taskId = "delegate-prep-err";
	const env = {
		...process.env,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_BOOTSTRAP_TEST_DELEGATE_STEERING: "1",
		PI_COMS_DIR: join(cwd, "coms"),
		PATH: `${cwd}:${process.env.PATH}`,
	};
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost, defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "prep error preserves steering", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude", inactivity_s: 2 } }],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	let noteId = "";
	await executePreparedLaunch(deps, { ...prepared, taskId, update(manifest) {
		const entry = manifest.pane_manifest[0]!;
		if (entry.status !== "ready" || existsSync(join(sessionDir, "release.json")) || noteId) return;
		// Persist a pending steering note before launch, then tamper task input so buildInvocation throws.
		noteId = createSteeringNoteRecord({
			sessionDir,
			taskId,
			runToken: manifest.token,
			nodeId: entry.node_id,
			instanceId: entry.instance_id,
			text: "do not lose this note on input error",
		}).note_id;
		const inputFile = taskInputPath(sessionDir, entry.instance_id);
		const original = readJson<ReturnType<typeof buildTaskInputRecord>>(inputFile);
		atomicJson(inputFile, buildTaskInputRecord({ ...original, assignment: { ...original.assignment, sub_task: "changed" } }));
	} });
	const manifest = store.load(taskId);
	const entry = manifest.pane_manifest[0]!;
	const resPath = resultPath(sessionDir, entry.instance_id);
	const errorPath = join(sessionDir, `${entry.instance_id}.error.json`);
	const deadline = Date.now() + 5000;
	while (!existsSync(resPath) && !existsSync(errorPath) && Date.now() < deadline) await delay(25);
	assert.ok(existsSync(errorPath) || parseCompletion(readJson(resPath), expectationFor(manifest, entry)).result.status === "failure");
	assert.ok(noteId);
	const records = readSteeringRecords(sessionDir);
	assert.equal(records.notes.length, 1);
	assert.equal(records.claims.has(noteId), false, "steering note must not be consumed when invocation preparation throws");
});

tracerTest("steering lock timeout does not fail delegate attempt or consume pending note", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-steer-lock-"));
	const taskId = "delegate-steer-lock";
	const env = {
		...process.env,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_BOOTSTRAP_TEST_DELEGATE_STEERING: "1",
		PI_COMS_DIR: join(cwd, "coms"),
		PATH: `${cwd}:${process.env.PATH}`,
	};
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost, defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "lock timeout non-fatal", ready_timeout_ms: 10000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude", inactivity_s: 2 } }],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	const lockPath = join(sessionDir, "steering.lock");
	t.after(() => rmSync(lockPath, { force: true }));
	let noteId = "";
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [JSON.stringify({ type: "result", subtype: "success", session_id: "lock-ok-1", summary: "completed despite lock timeout" })],
		exitCode: 0,
	});
	await executePreparedLaunch(deps, { ...prepared, taskId, update(manifest) {
		const entry = manifest.pane_manifest[0]!;
		if (entry.status !== "ready" || existsSync(join(sessionDir, "release.json")) || noteId) return;
		noteId = createSteeringNoteRecord({
			sessionDir,
			taskId,
			runToken: manifest.token,
			nodeId: entry.node_id,
			instanceId: entry.instance_id,
			text: "preserve across lock timeout",
		}).note_id;
		// Hold the steering lock with this live PID so claimPendingSteeringNotes hits a lock timeout.
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, instance: "external-lock-holder", started_at: new Date().toISOString() }));
	} });
	const manifest = store.load(taskId);
	const entry = manifest.pane_manifest[0]!;
	const resPath = resultPath(sessionDir, entry.instance_id);
	const readFailureArtifact = () => {
		for (const path of [join(sessionDir, `${entry.instance_id}.error.json`), dispositionPath(sessionDir, entry.instance_id)]) {
			if (existsSync(path)) return `${path}: ${readFileSync(path, "utf8")}`;
		}
		return undefined;
	};
	const deadline = Date.now() + 15000;
	let failureArtifact: string | undefined;
	while (!existsSync(resPath) && !(failureArtifact = readFailureArtifact()) && Date.now() < deadline) await delay(25);
	assert.ok(existsSync(resPath), `expected delegate result at ${resPath}${failureArtifact ? `\n${failureArtifact}` : ""}`);
	const completion = parseCompletion(readJson(resPath), expectationFor(manifest, entry));
	assert.equal(completion.result.status, "success");
	assert.ok(noteId);
	const records = readSteeringRecords(sessionDir);
	assert.equal(records.notes.length, 1);
	assert.equal(records.claims.has(noteId), false, "steering note must remain unconsumed after lock timeout");
});

tracerTest("steering submission after working progress snapshot (pre-spawn window) is rejected without queuing", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-postclaim-win-"));
	const taskId = "delegate-postclaim-win";
	const env = {
		...process.env,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_BOOTSTRAP_TEST_DELEGATE_STEERING: "1",
		PI_COMS_DIR: join(cwd, "coms"),
		PATH: `${cwd}:${process.env.PATH}`,
	};
	const service = new BootstrapService({
		env,
		home: cwd,
		stateDir: join(cwd, "index"),
		execPath: process.execPath,
		extensionDir: resolve(import.meta.dirname, ".."),
	});
	cleanDetachedDelegate(t, cwd, service.store, taskId);
	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const deps = {
		env, store: service.store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: noHost, selectAndPreflightHost: noHost, assertNotFactoryRequestId: () => {}, dispatcher: () => undefined,
		isFactoryManagedRun: () => false, reconcileRun: () => service.store.load(taskId), persistPreReleaseCancel: () => {},
		closeOwnedEntries: noHost, defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph", project_cwd: cwd, task: "post-claim window reject", ready_timeout_ms: 5000,
		agents: [{ kind: "delegate", node_id: "external", sub_task: "trace", delegate: { harness: "claude", inactivity_s: 2 } }],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [JSON.stringify({ type: "result", subtype: "success", session_id: "win-1", summary: "done" })],
		exitCode: 0,
	});
	let checked = false;
	await executePreparedLaunch(deps, { ...prepared, taskId, update(manifest) {
		const entry = manifest.pane_manifest[0]!;
		if (entry.status !== "ready" || existsSync(join(sessionDir, "release.json")) || checked) return;
		checked = true;
		// Simulate the exact state published by node-runner immediately before claimPendingSteeringNotes (no child process yet).
		atomicJson(join(sessionDir, `${entry.instance_id}.progress.json`), {
			token: manifest.token,
			instance_id: entry.instance_id,
			attempt_id: entry.instance_id,
			state: "working",
			started_at: Date.now(),
			activity_at: Date.now(),
			updated_at: Date.now(),
		});
		assert.equal(observeStatus(deps, taskId).agents[0]!.execution, "running");
		assert.throws(
			() => service.addSteeringNote(taskId, "external", "late note in pre-spawn window", cwd),
			/mid-attempt|between attempts/i,
		);
		assert.deepEqual(readSteeringRecords(sessionDir).notes, []);
	} });
	assert.equal(checked, true);
	const entry = service.store.load(taskId).pane_manifest[0]!;
	const resPath = resultPath(sessionDir, entry.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(resPath) && Date.now() < deadline) await delay(25);
});

tracerTest("stub delegate receives pinned knowledge index path, omits bootstrap_read_input, reads pinned shard, and keeps systemPrompt identical across revisions", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-knowledge-"));
	const taskId = "delegate-knowledge";
	const store = new SessionStore(join(cwd, "index"));
	cleanDetachedDelegate(t, cwd, store, taskId);
	const knowledgeDir = join(cwd, ".pi", "factory-knowledge");
	mkdirSync(knowledgeDir, { recursive: true });
	writeFileSync(join(knowledgeDir, "arch.md"), "PINNED_ARCH_INVARIANT\n", "utf8");
	writeFileSync(join(knowledgeDir, "conventions.md"), "PINNED_CONVENTIONS_TEXT\n", "utf8");
	writeFileSync(join(knowledgeDir, "index.json"), JSON.stringify({
		version: 1,
		topics: [
			{ id: "arch", path: "arch.md" },
			{ id: "conventions", path: "conventions.md" },
		],
	}));

	const noHost = () => { throw new Error("headless run must not contact Host"); };
	const env = {
		...process.env,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_BOOTSTRAP_TEST_DELEGATE_RESUME: "1",
		PI_COMS_DIR: join(cwd, "coms"),
		PATH: `${cwd}:${process.env.PATH}`,
	};
	const host: Host = {
		backend: "herdr", preflight: async () => ({ backend: "herdr", workspace_id: "test" }), checkAvailable: () => {},
		nodeExists: noHost, closeNode: noHost, sendWakeUp: noHost, discoverOwnedNodes: noHost,
		async launchNode(request) {
			const child = spawn("/bin/sh", [request.launcher], { cwd, env, stdio: "ignore" });
			t.after(() => { child.kill(); });
			return { host_ref: {} };
		},
	};
	const deps = {
		env, store, home: cwd, execPath: process.execPath, extensionDir: resolve(import.meta.dirname, ".."), now: Date.now,
		checkHostAvailable: () => {}, selectAndPreflightHost: async () => ({ host, preflight: { backend: "herdr", workspace_id: "test" } }),
		assertNotFactoryRequestId: () => {}, dispatcher: () => undefined, isFactoryManagedRun: () => false,
		reconcileRun: () => store.load(taskId), persistPreReleaseCancel: () => {}, closeOwnedEntries: noHost,
		defaultCoordinationPath: () => join(cwd, "coordination"), snapshotFileHashCache: new Map(),
	};
	installFakeDelegateHarness(cwd);
	const prepared = prepareDirectLaunch(deps, {
		topology: "graph",
		project_cwd: cwd,
		task: "Use pinned factory knowledge via delegate file path",
		use_factory_knowledge: true,
		ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "external", sub_task: "implement with knowledge", delegate: { harness: "claude", revision: "resume" } },
			{
				kind: "command", node_id: "gate", depends_on: ["external"], command: process.execPath,
				args: ["-e", [
					"const fs = require('node:fs');",
					"if (process.env.BOOTSTRAP_ATTEMPT_ID.endsWith('.1')) {",
					"  fs.writeFileSync('gate-waiting', '1');",
					"  const end = Date.now() + 5000;",
					"  while (!fs.existsSync('gate-release') && Date.now() < end) {}",
					"  console.error('needs revision');",
					"  process.exit(1);",
					"}",
				].join(" ")],
				decision: { on_reject: "external", max_revisions: 1, reject_exit_codes: [1] },
			},
		],
	});
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	atomicJson(join(cwd, "script.json"), {
		sessionDir,
		lines: [JSON.stringify({ type: "result", subtype: "success", session_id: "sess-know-1", summary: "attempt done", outputs: { ok: true } })],
		exitCode: 0,
	});
	await executePreparedLaunch(deps, { ...prepared, taskId });
	const manifest = store.load(taskId);
	const [entry, gate] = manifest.pane_manifest;
	const waitDeadline = Date.now() + 5000;
	while (!existsSync(join(cwd, "gate-waiting")) && Date.now() < waitDeadline) await delay(25);

	// Mutate live .pi/factory-knowledge mid-run before attempt 2; delegate must still read pinned bytes only.
	writeFileSync(join(knowledgeDir, "arch.md"), "MUTATED_LIVE_SHARD\n", "utf8");
	writeFileSync(join(cwd, "gate-release"), "go");

	const gate2 = resultPath(sessionDir, `${gate!.instance_id}.2`);
	const deadline = Date.now() + 5000;
	while (!existsSync(gate2) && Date.now() < deadline) await delay(25);
	assert.equal(parseCompletion(readJson(gate2), { ...expectationFor(manifest, gate!), attempt_id: `${gate!.instance_id}.2` }).result.status, "success");

	const expectedPinnedIndex = join(sessionDir, "factory-knowledge", "index.json");
	const flags1 = readJson<Record<string, string>>(join(sessionDir, `${entry!.instance_id}.1.flags.json`));
	const flags2 = readJson<Record<string, string>>(join(sessionDir, `${entry!.instance_id}.2.flags.json`));
	assert.equal(flags2["system-prompt"], flags1["system-prompt"], "delegate systemPrompt must stay byte-identical across revisions");

	for (const text of [flags1["system-prompt"] ?? "", flags2["system-prompt"] ?? "", readFileSync(join(cwd, `${entry!.instance_id}.1.prompt.txt`), "utf8"), readFileSync(join(cwd, `${entry!.instance_id}.2.prompt.txt`), "utf8")]) {
		assert.doesNotMatch(text, /bootstrap_read_input/);
		assert.doesNotMatch(text, /\.pi\/factory-knowledge/);
		assert.doesNotMatch(text, /PINNED_ARCH_INVARIANT|PINNED_CONVENTIONS_TEXT|MUTATED_LIVE_SHARD/);
		assert.ok(text.includes(expectedPinnedIndex), `expected pinned index path ${expectedPinnedIndex}`);
	}

	// Follow the exact Factory knowledge index path advertised in the delegate turn prompt to retrieve a shard.
	const prompt1 = readFileSync(join(cwd, `${entry!.instance_id}.1.prompt.txt`), "utf8");
	const indexMatch = prompt1.match(/^Factory knowledge index: (.+)$/m);
	assert.ok(indexMatch, "delegate turn prompt must list Factory knowledge index path");
	assert.equal(indexMatch[1], expectedPinnedIndex);
	const pinnedIndex = readJson<{ version: number; topics: Array<{ id: string; path: string }> }>(indexMatch[1]!);
	const archTopic = pinnedIndex.topics.find(topic => topic.id === "arch");
	assert.ok(archTopic);
	const shardBytes = readFileSync(join(sessionDir, "factory-knowledge", archTopic.path), "utf8");
	assert.equal(shardBytes, "PINNED_ARCH_INVARIANT\n");
});

test("stub delegate prompt names no bootstrap_* tool for a structured-review decision in a collaborative run", () => {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-nopi-"));
	try {
		const inv = createStubDelegateAdapter().buildInvocation(
			{
				task_id: "t1", token: "tok", node_id: "review", instance_id: "a1-review", attempt_id: "a1-review",
				persona_name: "review", kind: "delegate", delegate: { harness: "claude", permission_posture: "scoped", revision: "fresh", inactivity_s: 60 },
				project_cwd: cwd, session_dir: cwd, sub_task: "Review it", collaboration_mode: "collaborative",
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
			},
			{
				key: "a1-review", inputKey: "a1-review",
				taskInputPath: join(cwd, "a1-review.input.json"),
				upstreamIndexPath: join(cwd, "upstream-index.json"),
				predecessorsMap: {},
				baseEnv: {},
				delegatePolicy: { permission_posture: "scoped", write_scope: { mode: "blocking", paths: [] } },
				delegateInputs: { taskInput: buildTaskInputRecord({ run_id: "t1", token: "tok", node_id: "review", instance_id: "a1-review", attempt_id: "a1-review", brief: { task: "t" }, assignment: { sub_task: "Review it" } }), artifactPathsFile: join(cwd, "a.json"), predecessors: [] },
			},
		);
		const text = JSON.stringify(inv);
		assert.match(text, /coordination happens through your final result/);
		assert.doesNotMatch(text, /bootstrap_[a-z_]+/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
