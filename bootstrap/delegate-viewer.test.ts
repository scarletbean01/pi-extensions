import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { nodeOutputSnapshot } from "../factory/viewer/output.ts";
import { createViewerReader } from "../factory/viewer/server.ts";
import type { DelegateEvidence } from "./delegate-evidence.ts";
import { BootstrapService } from "./lifecycle.ts";
import { atomicJson, completionRecord, dispositionPath, dispositionRecord, expectationFor, parseCompletion, parseWorkerReady, processAlive, readJson, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

interface ViewerDelegateUsage {
	input_tokens: number | null;
	cached_input_tokens: number | null;
	cache_write_tokens: number | null;
	output_tokens: number | null;
	model: string | null;
	model_source: string | null;
}

interface ViewerDelegateProjection {
	harness: string;
	cli_version: string | null;
	session_id: string | null;
	permission_posture: string;
	auth?: string;
	provider?: string;
	unbounded_external_effects?: boolean;
	error_class: string | null;
	transcript_path: string;
	transcript_sha256: string;
	usage: ViewerDelegateUsage;
}

interface ViewerInspectNode {
	id: string;
	kind?: string;
	kind_explanation?: string;
	delegate?: {
		harness?: string;
		permission_posture?: string;
		auth?: string;
		unbounded_external_effects?: boolean;
	};
}

interface ViewerInspectResponse {
	definition: {
		nodes: ViewerInspectNode[];
	};
}

interface ViewerOutputAttempt {
	evidence?: string;
	disposition_state?: string;
	delegate?: ViewerDelegateProjection;
}

interface ViewerOutputResponse {
	attempts?: ViewerOutputAttempt[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isInspectResponse(value: unknown): value is ViewerInspectResponse {
	if (!isRecord(value) || !isRecord(value.definition)) return false;
	return Array.isArray(value.definition.nodes);
}

function isOutputResponse(value: unknown): value is ViewerOutputResponse {
	if (!isRecord(value)) return false;
	return value.attempts === undefined || Array.isArray(value.attempts);
}

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };
const supportsDelegateTranscripts = () => existsSync("/proc/self/fd");

function installFakeDelegateHarness(bin: string) {
	const source = readFileSync(new URL("./test-support/fake-delegate-harness", import.meta.url), "utf8");
	const target = join(bin, "bootstrap-fake-delegate");
	writeFileSync(target, source, { mode: 0o755 });
}

test("viewer inspect and output expose delegate posture, unbounded external effects, transcript ref+digest, and normalized usage without leaking transcript body", { skip: !supportsDelegateTranscripts() && "stub delegate requires /proc/self/fd" }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const bin = join(f.root, "delegate-bin");
	mkdirSync(bin, { recursive: true });
	installFakeDelegateHarness(bin);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const delegateEnv = {
		...process.env,
		PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_COMS_DIR: join(f.root, "coms"),
		BOOTSTRAP_SCRIPT: join(f.cwd, "script.json"),
	};
	const service = new BootstrapService({
		exec: async () => { throw new Error("headless delegate factory must not contact Host"); },
		extensionDir: dirname(dirname(fileURLToPath(import.meta.url))),
		stateDir: f.stateDir,
		home: f.home,
		pollMs: 5,
		env: delegateEnv,
	});
	const ops = () => factoryOperations(statePath, service, { coordinationPath });

	const scopedDraft = {
		project_cwd: f.cwd,
		topology: "graph" as const,
		task: "Inspect scoped delegate",
		agents: [
			{
				node_id: "worker",
				kind: "delegate" as const,
				sub_task: "Run delegate task",
				delegate: {
					harness: "claude" as const,
					model: "claude-sonnet-4",
					permission_posture: "scoped" as const,
					revision: "fresh" as const,
					inactivity_s: 60,
				},
			},
		],
	};
	const published = ops()({ action: "publish", name: "delegate-fac", draft: scopedDraft, sessionModel });

	const bypassDraft = {
		...scopedDraft,
		task: "Inspect bypass delegate",
		agents: [
			{
				...scopedDraft.agents[0]!,
				delegate: {
					...scopedDraft.agents[0]!.delegate,
					permission_posture: "bypass" as const,
				},
			},
		],
	};
	const v2 = ops()({
		action: "update",
		factory_id: published.factory_id,
		expected_current_version: "v1",
		draft: bypassDraft,
		sessionModel,
	});
	assert.equal(v2.factory.current_version, "v2");

	const authority = createManagerAuthority({ pi_session_id: "del-viewer-mgr" });
	ops()({ action: "resume", factory_id: published.factory_id, authority });
	ops()({ action: "submit", factory_id: published.factory_id, reference: "del-viewer-1", brief: "Run bypass delegate", authority });

	const transcriptSentinel = "TRANSCRIPT_SECRET_BODY_SENTINEL_12345";
	const successLine = JSON.stringify({
		type: "result",
		subtype: "success",
		summary: "delegate finished ok",
		detail: "Completed work.",
		session_id: "del-view-sess",
		cli_version: "1.9.0",
		note: transcriptSentinel,
		usage: { input_tokens: 120, output_tokens: 30 },
	});
	const realLaunch = service.launchFromDefinition.bind(service);
	service.launchFromDefinition = options => realLaunch({
		...options,
		beforeRelease: (manifest, mark) => {
			atomicJson(join(f.cwd, "script.json"), { sessionDir: manifest.session_dir, lines: [successLine], exitCode: 0 });
			return options.beforeRelease(manifest, mark);
		},
	});

	const launch = await ops()({ action: "launch", factory_id: published.factory_id, authority });
	const sessionDir = launch.manifest.session_dir;
	t.after(() => {
		for (const entry of launch.manifest.pane_manifest) {
			const rPath = readyPath(sessionDir, entry.instance_id);
			if (!existsSync(rPath)) continue;
			const ready = parseWorkerReady(readJson(rPath));
			if (processAlive(ready)) {
				try { process.kill(ready.pid, "SIGKILL"); } catch { /* ignore */ }
			}
		}
	});
	const entry = launch.manifest.pane_manifest[0]!;
	const resPath = resultPath(sessionDir, entry.instance_id);
	const rPath = readyPath(sessionDir, entry.instance_id);
	const deadline = Date.now() + 5000;
	while (!existsSync(resPath) && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 25));
	}
	assert.ok(existsSync(resPath), "delegate completion must exist before viewer check");
	if (existsSync(rPath)) {
		const ready = parseWorkerReady(readJson(rPath));
		while (processAlive(ready) && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 25));
		}
	}
	const completion = parseCompletion(readJson(resPath), expectationFor(launch.manifest, entry));
	assert.ok(completion.delegate_evidence);

	await verifyReadOnlyViewer(
		{
			stateDirs: f.root,
			viewerOptions: {
				statePath,
				coordinationPath,
				env: { ...delegateEnv, PI_BOOTSTRAP_STATE_DIR: f.stateDir, PI_FACTORY_COORDINATION_DIR: f.root },
				home: f.home,
			},
		},
		async viewer => {
			// Inspect v1 (scoped)
			const inspectV1Res = await fetch(`${viewer.url}/api/factories/${encodeURIComponent(published.factory_id)}/inspect?version=v1`);
			assert.equal(inspectV1Res.status, 200);
			const inspectV1Raw: unknown = await inspectV1Res.json();
			assert.ok(isInspectResponse(inspectV1Raw), "inspect v1 response must include definition.nodes");
			const nodeV1 = inspectV1Raw.definition.nodes.find(n => n.id === "worker");
			assert.ok(nodeV1, "inspect v1 must include worker node");
			assert.equal(nodeV1.kind, "delegate");
			assert.equal(nodeV1.delegate?.harness, "claude");
			assert.equal(nodeV1.delegate?.permission_posture, "scoped");
			assert.equal(nodeV1.delegate?.unbounded_external_effects, undefined);
			assert.equal(nodeV1.delegate?.auth, "subscription", "a definition published without an Auth mode stores and shows the resolved default");
			assert.match(JSON.stringify(nodeV1.delegate), /"permission_posture":"scoped","auth":"subscription"/);

			// Inspect v2 (bypass)
			const inspectV2Res = await fetch(`${viewer.url}/api/factories/${encodeURIComponent(published.factory_id)}/inspect?version=v2`);
			assert.equal(inspectV2Res.status, 200);
			const inspectV2Raw: unknown = await inspectV2Res.json();
			assert.ok(isInspectResponse(inspectV2Raw), "inspect v2 response must include definition.nodes");
			const nodeV2 = inspectV2Raw.definition.nodes.find(n => n.id === "worker");
			assert.ok(nodeV2, "inspect v2 must include worker node");
			assert.equal(nodeV2.kind, "delegate");
			assert.equal(nodeV2.delegate?.harness, "claude");
			assert.equal(nodeV2.delegate?.permission_posture, "bypass");
			assert.equal(nodeV2.delegate?.unbounded_external_effects, true);
			assert.match(nodeV2.kind_explanation ?? "", /unbounded external effects/i);

			// Attempt output (bypass, completed)
			const outRes = await fetch(`${viewer.url}/api/factories/${encodeURIComponent(published.factory_id)}/output?node=worker`);
			assert.equal(outRes.status, 200);
			const rawOutText = await outRes.text();
			assert.equal(rawOutText.includes(transcriptSentinel), false, "viewer output must not inline transcript contents");
			const outRaw: unknown = JSON.parse(rawOutText);
			assert.ok(isOutputResponse(outRaw), "output response must be an object");
			assert.ok(Array.isArray(outRaw.attempts) && outRaw.attempts.length >= 1, `expected attempts array, got: ${JSON.stringify(outRaw)}`);
			const att = outRaw.attempts[0]!;
			assert.ok(att.delegate, "output attempt must include projected delegate evidence");
			assert.equal(att.delegate.harness, "claude");
			assert.equal(att.delegate.cli_version, "1.9.0");
			assert.equal(att.delegate.permission_posture, "bypass");
			assert.equal(att.delegate.unbounded_external_effects, true);
			assert.equal(att.delegate.error_class, null);
			assert.equal(att.delegate.transcript_path, completion.delegate_evidence!.transcript_path);
			assert.equal(att.delegate.transcript_sha256, completion.delegate_evidence!.transcript_sha256);
			assert.equal(att.delegate.usage.input_tokens, 120);
			assert.equal(att.delegate.usage.output_tokens, 30);
			assert.equal(att.delegate.usage.cached_input_tokens, null);
			assert.equal(att.delegate.usage.cache_write_tokens, null);
		},
	);
});

test("nodeOutputSnapshot projects disposition delegate evidence, legacy bypass flag, scoped result, and null usage", async t => {
	const f = serviceFixture(t, ["builder"]);
	const bin = join(f.root, "delegate-bin");
	mkdirSync(bin, { recursive: true });
	installFakeDelegateHarness(bin);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const delegateEnv = {
		...process.env,
		PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_COMS_DIR: join(f.root, "coms"),
		BOOTSTRAP_SCRIPT: join(f.cwd, "script.json"),
	};
	const service = new BootstrapService({
		exec: async () => { throw new Error("headless delegate factory must not contact Host"); },
		extensionDir: dirname(dirname(fileURLToPath(import.meta.url))),
		stateDir: f.stateDir,
		home: f.home,
		pollMs: 5,
		env: delegateEnv,
	});
	const ops = () => factoryOperations(statePath, service, { coordinationPath });

	const published = ops()({
		action: "publish",
		name: "delegate-proj-fac",
		draft: {
			project_cwd: f.cwd,
			topology: "graph" as const,
			task: "Project delegate evidence cases",
			agents: [
				{
					node_id: "failed_bypass",
					kind: "delegate" as const,
					sub_task: "Run legacy bypass delegate",
					delegate: {
						harness: "claude" as const,
						model: "claude-sonnet-4",
						permission_posture: "bypass" as const,
						revision: "fresh" as const,
						inactivity_s: 60,
					},
				},
				{
					node_id: "scoped_ok",
					kind: "delegate" as const,
					sub_task: "Run scoped delegate",
					delegate: {
						harness: "codex" as const,
						model: "codex-mini",
						permission_posture: "scoped" as const,
						revision: "fresh" as const,
						inactivity_s: 60,
					},
				},
				...["sub_ok", "cloud_ok"].map(node_id => ({
					node_id,
					kind: "delegate" as const,
					sub_task: "Run claude delegate",
					delegate: {
						harness: "claude" as const,
						model: "claude-sonnet-4",
						permission_posture: "scoped" as const,
						revision: "fresh" as const,
						inactivity_s: 60,
					},
				})),
			],
		},
		sessionModel,
	});

	const authority = createManagerAuthority({ pi_session_id: "del-proj-mgr" });
	ops()({ action: "resume", factory_id: published.factory_id, authority });
	ops()({ action: "submit", factory_id: published.factory_id, reference: "del-proj-1", brief: "Check projections", authority });

	const realLaunch = service.launchFromDefinition.bind(service);
	service.launchFromDefinition = options => realLaunch({
		...options,
		beforeRelease: (manifest, mark) => {
			atomicJson(join(f.cwd, "script.json"), { sessionDir: manifest.session_dir, lines: [], exitCode: 1 });
			return options.beforeRelease(manifest, mark);
		},
	});

	const launch = await ops()({ action: "launch", factory_id: published.factory_id, authority });
	const sessionDir = launch.manifest.session_dir;
	t.after(() => {
		for (const entry of launch.manifest.pane_manifest) {
			const rPath = readyPath(sessionDir, entry.instance_id);
			if (!existsSync(rPath)) continue;
			const ready = parseWorkerReady(readJson(rPath));
			if (processAlive(ready)) {
				try { process.kill(ready.pid, "SIGKILL"); } catch { /* ignore */ }
			}
		}
	});

	const deadline = Date.now() + 5000;
	for (const entry of launch.manifest.pane_manifest) {
		const rPath = readyPath(sessionDir, entry.instance_id);
		while (existsSync(rPath) && processAlive(parseWorkerReady(readJson(rPath))) && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 25));
		}
	}

	const shaBypass = "1".repeat(64);
	const shaScoped = "2".repeat(64);
	const failedEntry = launch.manifest.pane_manifest.find(e => e.node_id === "failed_bypass")!;
	const scopedEntry = launch.manifest.pane_manifest.find(e => e.node_id === "scoped_ok")!;

	// Legacy bypass disposition: permission_posture is "bypass" with unbounded_external_effects omitted.
	// Remove any completion written by the stub harness so the viewer takes the disposition branch.
	rmSync(resultPath(sessionDir, failedEntry.instance_id), { force: true });
	const legacyBypassEvidence: DelegateEvidence = {
		version: 1,
		harness: "claude",
		cli_version: "1.8.0",
		session_id: "sess-auth-fail",
		transcript_path: "failed_bypass.1.delegate.ndjson",
		transcript_sha256: shaBypass,
		usage: {
			input_tokens: null,
			cached_input_tokens: null,
			cache_write_tokens: null,
			output_tokens: null,
			model: null,
			model_source: null,
		},
		error_class: "authentication",
		permission_posture: "bypass",
	};
	atomicJson(
		dispositionPath(sessionDir, failedEntry.instance_id),
		dispositionRecord(
			{
				task_id: launch.manifest.task_id,
				node_id: failedEntry.node_id,
				persona_name: failedEntry.persona_name,
				attempt_id: failedEntry.attempt_id,
				instance_id: failedEntry.instance_id,
			},
			"needs_attention",
			"Authentication failed before completion.",
			[],
			"2026-12-14T10:00:00.000Z",
			undefined,
			legacyBypassEvidence,
		),
	);

	// Scoped completion with unbounded_external_effects absent and all usage fields null.
	const scopedEvidence: DelegateEvidence = {
		version: 1,
		harness: "codex",
		cli_version: null,
		session_id: null,
		transcript_path: "scoped_ok.1.delegate.ndjson",
		transcript_sha256: shaScoped,
		usage: {
			input_tokens: null,
			cached_input_tokens: null,
			cache_write_tokens: null,
			output_tokens: null,
			model: null,
			model_source: null,
		},
		error_class: null,
		permission_posture: "scoped",
	};
	const scopedConfig = readJson<WorkerConfig>(join(sessionDir, `${scopedEntry.instance_id}.config.json`));
	atomicJson(
		resultPath(sessionDir, scopedEntry.instance_id),
		completionRecord(
			scopedConfig,
			{ agent_name: scopedEntry.persona_name, node_id: scopedEntry.node_id, status: "success", summary: "scoped finished", detail: "Done." },
			"sent",
			"2026-12-14T10:01:00.000Z",
			undefined,
			scopedEvidence,
		),
	);

	// Claude completions that record the Auth mode, and the cloud provider when one was active.
	const claudeEvidence = (node: string, sha: string, extra: Partial<DelegateEvidence>): DelegateEvidence => ({
		...scopedEvidence,
		harness: "claude",
		cli_version: "2.1.353",
		transcript_path: `${node}.1.delegate.ndjson`,
		transcript_sha256: sha,
		...extra,
	});
	for (const [node, sha, extra] of [
		["sub_ok", "3".repeat(64), { auth: "subscription" }],
		["cloud_ok", "4".repeat(64), { auth: "api_key", provider: "bedrock" }],
	] as const) {
		const entry = launch.manifest.pane_manifest.find(e => e.node_id === node)!;
		const config = readJson<WorkerConfig>(join(sessionDir, `${entry.instance_id}.config.json`));
		atomicJson(
			resultPath(sessionDir, entry.instance_id),
			completionRecord(
				config,
				{ agent_name: entry.persona_name, node_id: node, status: "success", summary: "claude finished", detail: "Done." },
				"sent",
				"2026-12-14T10:02:00.000Z",
				undefined,
				claudeEvidence(node, sha, extra),
			),
		);
	}

	const reader = createViewerReader({
		statePath,
		coordinationPath,
		env: { ...delegateEnv, PI_BOOTSTRAP_STATE_DIR: f.stateDir, PI_FACTORY_COORDINATION_DIR: f.root },
		home: f.home,
	});
	const { inspection, releases } = reader.inspectLive(published.factory_id);

	// Auth mode projection: recorded values pass through, older evidence reads as api_key, other harnesses carry none.
	const projectedDelegate = (node: string) => {
		const outcome = nodeOutputSnapshot(published.factory_id, node, inspection, releases);
		assert.ok(isOutputResponse(outcome.body));
		return outcome.body.attempts![0]!.delegate!;
	};
	assert.equal(projectedDelegate("sub_ok").auth, "subscription");
	assert.equal(projectedDelegate("sub_ok").provider, undefined);
	assert.equal(projectedDelegate("cloud_ok").auth, "api_key");
	assert.equal(projectedDelegate("cloud_ok").provider, "bedrock");
	assert.equal(projectedDelegate("failed_bypass").auth, "api_key", "older Claude evidence without the field reads as api_key");
	assert.equal(projectedDelegate("scoped_ok").auth, undefined, "Auth mode is Claude-only");

	// Failed/blocked disposition path with authentication error + legacy bypass derivation
	const failedOutcome = nodeOutputSnapshot(published.factory_id, "failed_bypass", inspection, releases);
	assert.equal(failedOutcome.kind, "ok");
	assert.ok(isOutputResponse(failedOutcome.body));
	assert.ok(Array.isArray(failedOutcome.body.attempts) && failedOutcome.body.attempts.length >= 1);
	const failedAtt = failedOutcome.body.attempts[0]!;
	assert.equal(failedAtt.disposition_state, "needs_attention");
	assert.ok(failedAtt.delegate, "disposition attempt must include projected delegate evidence");
	assert.equal(failedAtt.delegate.harness, "claude");
	assert.equal(failedAtt.delegate.error_class, "authentication");
	assert.equal(failedAtt.delegate.permission_posture, "bypass");
	assert.equal(failedAtt.delegate.unbounded_external_effects, true, "legacy bypass without flag must still derive true");
	assert.equal(failedAtt.delegate.transcript_path, "failed_bypass.1.delegate.ndjson");
	assert.equal(failedAtt.delegate.transcript_sha256, shaBypass);
	assert.deepEqual(failedAtt.delegate.usage, {
		input_tokens: null,
		cached_input_tokens: null,
		cache_write_tokens: null,
		output_tokens: null,
		model: null,
		model_source: null,
	});

	// Scoped completion path with unbounded_external_effects absent and null usage preserved
	const scopedOutcome = nodeOutputSnapshot(published.factory_id, "scoped_ok", inspection, releases);
	assert.equal(scopedOutcome.kind, "ok");
	assert.ok(isOutputResponse(scopedOutcome.body));
	assert.ok(Array.isArray(scopedOutcome.body.attempts) && scopedOutcome.body.attempts.length >= 1);
	const scopedAtt = scopedOutcome.body.attempts[0]!;
	assert.ok(scopedAtt.delegate, "scoped attempt must include projected delegate evidence");
	assert.equal(scopedAtt.delegate.harness, "codex");
	assert.equal(scopedAtt.delegate.cli_version, null);
	assert.equal(scopedAtt.delegate.session_id, null);
	assert.equal(scopedAtt.delegate.permission_posture, "scoped");
	assert.equal(scopedAtt.delegate.unbounded_external_effects, undefined);
	assert.equal(scopedAtt.delegate.error_class, null);
	assert.equal(scopedAtt.delegate.transcript_path, "scoped_ok.1.delegate.ndjson");
	assert.equal(scopedAtt.delegate.transcript_sha256, shaScoped);
	assert.deepEqual(scopedAtt.delegate.usage, {
		input_tokens: null,
		cached_input_tokens: null,
		cache_write_tokens: null,
		output_tokens: null,
		model: null,
		model_source: null,
	});
});

test("viewer inspect and nodeOutputSnapshot project antigravity delegate evidence (usage, error_class, transcript, bypass)", async t => {
	const f = serviceFixture(t, ["builder"]);
	const bin = join(f.root, "agy-viewer-bin");
	mkdirSync(bin, { recursive: true });
	installFakeDelegateHarness(bin);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const delegateEnv = {
		...process.env,
		PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
		PI_BOOTSTRAP_TEST_DELEGATE: "1",
		PI_COMS_DIR: join(f.root, "coms"),
		BOOTSTRAP_SCRIPT: join(f.cwd, "script.json"),
	};
	const service = new BootstrapService({
		exec: async () => { throw new Error("headless delegate factory must not contact Host"); },
		extensionDir: dirname(dirname(fileURLToPath(import.meta.url))),
		stateDir: f.stateDir,
		home: f.home,
		pollMs: 5,
		env: delegateEnv,
	});
	const ops = () => factoryOperations(statePath, service, { coordinationPath });
	const published = ops()({
		action: "publish",
		name: "agy-viewer-test",
		draft: {
			project_cwd: f.cwd,
			topology: "graph" as const,
			task: "Inspect antigravity viewer",
			agents: [
				{
					node_id: "agy_ok",
					kind: "delegate" as const,
					sub_task: "Run agy",
					delegate: {
						harness: "antigravity" as const,
						model: "Gemini Neon (Medium)",
						permission_posture: "bypass" as const,
						revision: "fresh" as const,
						inactivity_s: 600,
					},
				},
			],
		},
		sessionModel,
	});
	const authority = createManagerAuthority({ pi_session_id: "agy-viewer-mgr" });
	ops()({ action: "resume", factory_id: published.factory_id, authority });
	ops()({ action: "submit", factory_id: published.factory_id, reference: "agy-proj-1", brief: "Check agy projection", authority });
	const realLaunch = service.launchFromDefinition.bind(service);
	service.launchFromDefinition = options => realLaunch({
		...options,
		beforeRelease: (manifest, mark) => {
			atomicJson(join(f.cwd, "script.json"), { sessionDir: manifest.session_dir, lines: [], exitCode: 1 });
			return options.beforeRelease(manifest, mark);
		},
	});
	const launch = await ops()({ action: "launch", factory_id: published.factory_id, authority });
	const sessionDir = launch.manifest.session_dir;
	const agyEntry = launch.manifest.pane_manifest.find(e => e.node_id === "agy_ok")!;
	const deadline = Date.now() + 5000;
	const rPath = readyPath(sessionDir, agyEntry.instance_id);
	while (existsSync(rPath) && processAlive(parseWorkerReady(readJson(rPath))) && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 25));
	}
	const shaAgy = "e".repeat(64);
	const agyConfig = readJson<WorkerConfig>(join(sessionDir, `${agyEntry.instance_id}.config.json`));
	const agyEvidence: DelegateEvidence = {
		version: 1,
		harness: "antigravity",
		cli_version: null,
		session_id: "conv-agy-viewer-1",
		transcript_path: "agy_ok.1.delegate.ndjson",
		transcript_sha256: shaAgy,
		usage: {
			input_tokens: 21556,
			cached_input_tokens: 0,
			cache_write_tokens: null,
			output_tokens: 4,
			model: "Gemini Neon (Medium)",
			model_source: "configured",
		},
		error_class: "rate-limit",
		permission_posture: "bypass",
		unbounded_external_effects: true,
	};
	atomicJson(
		resultPath(sessionDir, agyEntry.instance_id),
		completionRecord(
			agyConfig,
			{ agent_name: agyEntry.persona_name, node_id: agyEntry.node_id, status: "failure", summary: "rate limited", detail: "rate-limit" },
			"sent",
			"2026-12-20T10:01:00.000Z",
			undefined,
			agyEvidence,
		),
	);

	const reader = createViewerReader({
		statePath,
		coordinationPath,
		env: { ...delegateEnv, PI_BOOTSTRAP_STATE_DIR: f.stateDir, PI_FACTORY_COORDINATION_DIR: f.root },
		home: f.home,
	});
	const { inspection, releases } = reader.inspectLive(published.factory_id);
	const node = inspection.definition.agents.find(entry => entry.node.node_id === "agy_ok");
	assert.ok(node);
	assert.equal(node.node.kind, "delegate");
	assert.equal(node.node.delegate?.harness, "antigravity");
	assert.equal(node.node.delegate?.permission_posture, "bypass");

	const outcome = nodeOutputSnapshot(published.factory_id, "agy_ok", inspection, releases);
	assert.equal(outcome.kind, "ok");
	assert.ok(isOutputResponse(outcome.body));
	const att = outcome.body.attempts?.[0];
	assert.ok(att?.delegate, "antigravity attempt must include projected delegate evidence");
	assert.equal(att.delegate.harness, "antigravity");
	assert.equal(att.delegate.cli_version, null);
	assert.equal(att.delegate.session_id, "conv-agy-viewer-1");
	assert.equal(att.delegate.permission_posture, "bypass");
	assert.equal(att.delegate.unbounded_external_effects, true);
	assert.equal(att.delegate.error_class, "rate-limit");
	assert.equal(att.delegate.transcript_path, "agy_ok.1.delegate.ndjson");
	assert.equal(att.delegate.transcript_sha256, shaAgy);
	assert.deepEqual(att.delegate.usage, {
		input_tokens: 21556,
		cached_input_tokens: 0,
		cache_write_tokens: null,
		output_tokens: 4,
		model: "Gemini Neon (Medium)",
		model_source: "configured",
	});
});
