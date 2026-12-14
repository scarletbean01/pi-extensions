import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { BootstrapService } from "./lifecycle.ts";
import { atomicJson, expectationFor, parseCompletion, parseWorkerReady, processAlive, readJson, readyPath, resultPath } from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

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
			const inspectV1 = await inspectV1Res.json() as any;
			const nodeV1 = inspectV1.definition.nodes.find((n: any) => n.id === "worker");
			assert.equal(nodeV1.kind, "delegate");
			assert.equal(nodeV1.delegate.harness, "claude");
			assert.equal(nodeV1.delegate.permission_posture, "scoped");
			assert.equal(nodeV1.delegate.unbounded_external_effects, undefined);

			// Inspect v2 (bypass)
			const inspectV2Res = await fetch(`${viewer.url}/api/factories/${encodeURIComponent(published.factory_id)}/inspect?version=v2`);
			assert.equal(inspectV2Res.status, 200);
			const inspectV2 = await inspectV2Res.json() as any;
			const nodeV2 = inspectV2.definition.nodes.find((n: any) => n.id === "worker");
			assert.equal(nodeV2.kind, "delegate");
			assert.equal(nodeV2.delegate.harness, "claude");
			assert.equal(nodeV2.delegate.permission_posture, "bypass");
			assert.equal(nodeV2.delegate.unbounded_external_effects, true);
			assert.match(nodeV2.kind_explanation, /unbounded external effects/i);

			// Attempt output (bypass, completed)
			const outRes = await fetch(`${viewer.url}/api/factories/${encodeURIComponent(published.factory_id)}/output?node=worker`);
			assert.equal(outRes.status, 200);
			const rawOutText = await outRes.text();
			assert.equal(rawOutText.includes(transcriptSentinel), false, "viewer output must not inline transcript contents");
			const out = JSON.parse(rawOutText) as any;
			assert.ok(Array.isArray(out.attempts) && out.attempts.length >= 1, `expected attempts array, got: ${JSON.stringify(out)}`);
			const att = out.attempts[0];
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
