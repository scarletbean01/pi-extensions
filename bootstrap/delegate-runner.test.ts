import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { buildTaskInputRecord, taskInputPath, type UpstreamIndex } from "./contracts.ts";
import { supportsDelegateTranscripts } from "./delegate-transcript.ts";
import { installFakeDelegateHarness } from "./test-support/delegate-adapter.ts";
import type { Host, HostPreflightResult } from "./host.ts";
import { executePreparedLaunch } from "./launch.ts";
import { prepareDirectLaunch } from "./planning.ts";
import { observeStatus } from "./observation.ts";
import { addSteeringNote } from "./repair-cleanup.ts";
import { readSteeringRecords } from "./steering.ts";
import { atomicJson, delay, expectationFor, parseCompletion, parseManifest, parseWorkerReady, processAlive, readJson, readyPath, resultPath, SessionStore } from "./session-store.ts";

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
	const deadline = Date.now() + 5000;
	while (!existsSync(gatePath) && Date.now() < deadline) await delay(25);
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
	const prepared = prepareDirectLaunch(deps, { topology: "graph", project_cwd: cwd, task: "pass a product", ready_timeout_ms: 5000,
		agents: [
			{ kind: "delegate", node_id: "producer", sub_task: "produce", delegate: { harness: "claude" }, output_contract: { required_artifact_paths: ["product.json"] } },
			{ kind: "delegate", node_id: "consumer", sub_task: "consume", delegate: { harness: "claude" }, depends_on: ["producer"] },
		],
	});
	installFakeDelegateHarness(cwd);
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

interface HarnessOptions { requireProduct?: boolean; waitForStdin?: boolean; hang?: boolean; symlinkAttempts?: boolean; replaceTranscript?: boolean; taskTimeoutMs?: number; inactivityS?: number }

function runFixture(t: test.TestContext, lines: string[], exitCode: number, options: HarnessOptions = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-tracer-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const sessionDir = join(cwd, "session");
	mkdirSync(sessionDir);
	const external = join(cwd, "external");
	if (options.symlinkAttempts) {
		mkdirSync(external);
		symlinkSync(external, join(sessionDir, "attempts"));
	}
	installFakeDelegateHarness(cwd);
	if (options.requireProduct) atomicJson(join(cwd, "product.json"), { count: 2 });
	atomicJson(join(cwd, "script.json"), { sessionDir, lines, exitCode, ...options });
	const identity = { run_id: "tracer", node_id: "external", persona_name: "external", instance_id: "external", attempt_id: "external" };
	const configPath = join(sessionDir, "config.json");
	atomicJson(configPath, {
		...identity, task_id: identity.run_id, version: 12, kind: "delegate", runner_kinds: ["delegate"], runner_extensions: { delegate_evidence: 1 },
		delegate: { harness: "claude", inactivity_s: options.inactivityS ?? 1, model: "configured-test" },
		token: "tracer-token", topology: "chain", session_dir: sessionDir, project_cwd: cwd, coms_dir: join(cwd, "coms"),
		coms_project: "test", ready_timeout_ms: 3000, task_timeout_ms: options.taskTimeoutMs ?? 3000, sub_task: "trace",
		...(options.requireProduct ? { output_contract: { required_artifact_paths: ["product.json"], properties: { count: { type: "number" } }, required_fields: ["count"] } } : {}),
	});
	atomicJson(join(sessionDir, "release.json"), { task_id: identity.run_id, token: "tracer-token" });
	const child = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", configPath], {
		cwd, timeout: 8000, encoding: "utf8", env: { ...process.env, PI_BOOTSTRAP_TEST_DELEGATE: "1", PATH: `${cwd}:${process.env.PATH}`, HERDR_PANE_ID: "ambient", GIT_TERMINAL_PROMPT: "1", GITHUB_TOKEN: "scrub-me", XDG_TEST_TOKEN: "scrub-me", ARBITRARY_VALUE: "scrub-me", BOOTSTRAP_STUB_AUTH: "keep-me" },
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
