/**
 * Opt-in live check: runs a two-rung model ladder through BootstrapService with real Pi + Coms workers.
 * Rung 1 points at a stopped local HTTP endpoint (connection refused); rung 2 points at a live local
 * fake provider that completes the task. Verifies real Pi reports `model_failure_cause: "connection"`,
 * skips rung 1's remaining try immediately, and finishes on rung 2.
 *
 * Skipped by default in the deterministic suite; opt in with:
 *   PI_BOOTSTRAP_LIVE_MODEL_LADDER=1 node --test --test-timeout 120000 bootstrap/model-ladder-live.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { readLadderFinal } from "./ladder-speaker.ts";
import { collectLadderAttempts } from "./ladder-state.ts";
import { BootstrapService, type ExecResult } from "./lifecycle.ts";
import { buildMarkdownReport } from "./reporting.ts";
import { readNodeSuccessions } from "./succession-store.ts";
import { parseWorkerReady, readyPath, resultPath, workerStartupMessages, type WorkerCompletion, type WorkerConfig } from "./session-store.ts";
import { gate, isolatedPiEnvironment, probeCommand, runSupervised, spawnGroup, startFakeProvider, type SpawnedGroup } from "./test-harness.ts";

const LIVE_FLAG = "PI_BOOTSTRAP_LIVE_MODEL_LADDER";
const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
const coms = process.env.PI_BOOTSTRAP_TEST_COMS_EXTENSION ?? join(extensionDir, "coms.ts");

function detectLive(): { ok: true } | { ok: false; reason: string } {
	if (process.env[LIVE_FLAG] !== "1") {
		return { ok: false, reason: `Opt-in live ladder check skipped; set ${LIVE_FLAG}=1 to run` };
	}
	if (!existsSync(coms)) {
		return { ok: false, reason: `Coms extension not found at ${coms} (set PI_BOOTSTRAP_TEST_COMS_EXTENSION)` };
	}
	return { ok: true };
}

function twoProviderExtensionSource(deadBaseUrl: string, liveBaseUrl: string): string {
	return `export default function (pi) {
	pi.registerProvider("dead-local", {
		baseUrl: ${JSON.stringify(deadBaseUrl)},
		apiKey: "test-only",
		api: "openai-completions",
		models: [{ id: "model", name: "Stopped local endpoint", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
	});
	pi.registerProvider("live-local", {
		baseUrl: ${JSON.stringify(liveBaseUrl)},
		apiKey: "test-only",
		api: "openai-completions",
		models: [{ id: "model", name: "Live local endpoint", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
	});
}
`;
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

interface FakeRpcTab {
	tab_id: string;
	pane_id: string;
	terminal_id: string;
	label: string;
	cwd: string;
	instance_id: string;
	group?: SpawnedGroup;
	stdout: string;
	stderr: string;
	closed: boolean;
}

test("opt-in live ladder check: stopped local endpoint skips rung 1 and finishes on rung 2", { timeout: 120_000 }, async t => {
	const check = detectLive();
	if (!check.ok) {
		t.skip(check.reason);
		return;
	}
	const iso = isolatedPiEnvironment({ PATH: process.env.PATH });
	t.after(() => iso.cleanup());
	const piCheck = await probeCommand("pi", ["--no-extensions", "--version"], iso.env);
	if (!gate(t, piCheck)) return;

	const realPiRes = await runSupervised("/bin/sh", ["-c", "command -v pi"], { timeoutMs: 5000, env: iso.env });
	assert.equal(realPiRes.code, 0, "pi executable must be resolvable on PATH");
	const realPi = realPiRes.stdout.trim();

	// Wrap `pi` so Bootstrap's launcher script runs Pi in headless `--mode rpc` without a PTY.
	const binDir = join(iso.root, "bin");
	mkdirSync(binDir, { recursive: true, mode: 0o700 });
	writeFileSync(
		join(binDir, "pi"),
		`#!/bin/sh\nexec ${JSON.stringify(realPi)} --mode rpc "$@"\n`,
		{ mode: 0o700 },
	);
	writeFileSync(join(binDir, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	const testEnv: NodeJS.ProcessEnv = {
		...iso.env,
		PATH: `${binDir}:${iso.env.PATH ?? ""}`,
		HERDR_ENV: "1",
		HERDR_PANE_ID: "caller",
	};

	// Configure a short retry so rung 1's connection error outlasts Pi's own retries quickly.
	writeFileSync(
		join(iso.agentDir, "settings.json"),
		JSON.stringify({ defaultProjectTrust: "never", retry: { enabled: true, maxRetries: 1, baseDelayMs: 10 } }),
		{ mode: 0o600 },
	);

	// Bind and immediately close a local server so dead-local/model gets a real connection-refused error.
	const deadProvider = await startFakeProvider({ replies: [] });
	const deadBaseUrl = deadProvider.baseUrl;
	await deadProvider.close();

	const liveProvider = await startFakeProvider({
		replies: [
			{ toolCalls: [{ name: "bootstrap_complete", arguments: { status: "success", summary: "Finished on rung 2" } }] },
			"Completed task on rung 2.",
		],
	});
	t.after(() => liveProvider.close());

	const projectCwd = join(iso.root, "project");
	mkdirSync(join(projectCwd, ".pi", "agents"), { recursive: true });
	const providerExt = join(iso.root, "two-providers.ts");
	writeFileSync(providerExt, twoProviderExtensionSource(deadBaseUrl, liveProvider.baseUrl));
	writeFileSync(
		join(projectCwd, ".pi", "bootstrap.json"),
		JSON.stringify({ commonExtensions: [providerExt] }, null, 2),
	);
	writeFileSync(
		join(projectCwd, ".pi", "agents", "climber.md"),
		[
			"---",
			"name: climber",
			"description: two-rung ladder worker",
			"tools: read",
			"models: dead-local/model x2, live-local/model x1",
			"---",
			"Call bootstrap_complete with status success and summary 'Finished on rung 2'.",
			"",
		].join("\n"),
	);

	const tabs: FakeRpcTab[] = [];
	const launched: string[] = [];
	let seq = 0;
	const workerLogs = new Map<string, { stdout: string; stderr: string }>();
	const recordTabLogs = (tab: FakeRpcTab) => {
		workerLogs.set(tab.instance_id, { stdout: tab.stdout, stderr: tab.stderr });
	};
	const formatLogs = () => {
		for (const tab of tabs) recordTabLogs(tab);
		return [...workerLogs.entries()].map(([id, log]) => `--- ${id} stdout ---\n${log.stdout}\n--- ${id} stderr ---\n${log.stderr}`).join("\n");
	};
	t.after(async () => {
		// Capture final output for diagnostics if any test assertion fails.
		for (const tab of tabs) recordTabLogs(tab);
	});

	const closeTab = async (id: string) => {
		const idx = tabs.findIndex(tab => tab.tab_id === id || tab.pane_id === id);
		if (idx === -1) return;
		const [tab] = tabs.splice(idx, 1);
		if (tab.group && !tab.closed) {
			tab.closed = true;
			await tab.group.stop(1500);
		}
	};

	const exec = async (_command: string, args: string[]): Promise<ExecResult> => {
		const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
		if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "ws-live-ladder" } });
		if (args[0] === "tab" && args[1] === "create") {
			seq++;
			const label = args[args.indexOf("--label") + 1];
			const cwd = args[args.indexOf("--cwd") + 1];
			const instance = label.split(":")[1] ?? `inst-${seq}`;
			const tab: FakeRpcTab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label, cwd, instance_id: instance, stdout: "", stderr: "", closed: false };
			tabs.push(tab);
			return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
		}
		if (args[0] === "pane" && args[1] === "run") {
			const tab = tabs.find(item => item.pane_id === args[2]);
			if (!tab) return { code: 1, stdout: "", stderr: `unknown pane ${args[2]}` };
			const [task, instance] = tab.label.split(":");
			const sessionDir = join(projectCwd, ".pi", "agent-sessions", task);
			const launcher = join(sessionDir, `${instance}.sh`);
			const configPath = join(sessionDir, `${instance}.config.json`);
			const cfg = existsSync(configPath) ? readJson<WorkerConfig>(configPath) : undefined;
			const group = spawnGroup("/bin/sh", [launcher], {
				cwd: tab.cwd,
				env: { ...testEnv, PI_COMS_DIR: cfg?.coms_dir ?? iso.comsDir, PI_COMS_TIMEOUT_MS: "300000" },
			});
			tab.group = group;
			group.child.stdout.on("data", chunk => { tab.stdout += chunk.toString(); });
			group.child.stderr.on("data", chunk => { tab.stderr += chunk.toString(); });
			launched.push(instance);
			group.closed.finally(() => {
				recordTabLogs(tab);
				tab.closed = true;
				const idx = tabs.indexOf(tab);
				if (idx !== -1) tabs.splice(idx, 1);
			});
			t.after(() => group.stop());

			// Follow runtime-smoke.test.ts: climber omits `skills:`, so launch uses `--allowed-skills none`.
			// Wait for `coms ready`, send `/bootstrap-launch <msg>`, wait for the ready record, wait for the
			// launch command response (`"id":"launch"`) after release, then send `<msg>`.
			if (cfg) {
				const [launchCmd, startupMsg] = workerStartupMessages(cfg.startup_message, true);
				void (async () => {
					const deadline = Date.now() + 20_000;
					while (!tab.closed && !tab.stdout.includes("coms ready") && Date.now() < deadline) {
						await delay(25);
					}
					if (tab.closed || group.child.exitCode !== null || group.child.stdin.destroyed) return;
					group.child.stdin.write(JSON.stringify({ id: "launch", type: "prompt", message: launchCmd }) + "\n");
					let readySeen = false;
					while (!tab.closed && Date.now() < deadline) {
						const rPath = readyPath(sessionDir, instance);
						if (existsSync(rPath)) {
							try {
								const ready = parseWorkerReady(readJson(rPath));
								if (ready?.pid) {
									readySeen = true;
									break;
								}
							} catch { /* wait for atomic write */ }
						}
						await delay(25);
					}
					if (!readySeen) return;
					while (!tab.closed && !tab.stdout.includes('"id":"launch"') && Date.now() < deadline) {
						await delay(25);
					}
					if (tab.closed || group.child.exitCode !== null || group.child.stdin.destroyed) return;
					group.child.stdin.write(JSON.stringify({ id: "startup", type: "prompt", message: startupMsg }) + "\n");
				})();
			}
			return ok();
		}
		if (args[0] === "pane" && args[1] === "send-text") {
			const tab = tabs.find(item => item.pane_id === args[2]);
			const text = args[3] ?? "";
			if (tab?.group && !tab.closed && tab.group.child.exitCode === null && !tab.group.child.stdin.destroyed) {
				tab.group.child.stdin.write(JSON.stringify({ id: `wake-${Date.now()}`, type: "prompt", message: text }) + "\n");
			}
			return ok();
		}
		if (args[0] === "pane" && args[1] === "send-keys") return ok();
		if (args[0] === "api" && args[1] === "snapshot") {
			const liveTabs = tabs.filter(tab => !tab.closed);
			return ok({ workspaces: [{ workspace_id: "ws-live-ladder" }], tabs: liveTabs, panes: liveTabs });
		}
		if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "ws-live-ladder" }] });
		if (args[0] === "tab" && args[1] === "list") return ok({ tabs: tabs.filter(tab => !tab.closed) });
		if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs.filter(tab => !tab.closed) });
		if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
			await closeTab(args[2]);
			return ok();
		}
		throw new Error(`Unexpected herdr command: ${args.join(" ")}`);
	};

	const service = new BootstrapService({
		exec,
		extensionDir,
		stateDir: iso.stateDir,
		home: iso.home,
		pollMs: 25,
		env: testEnv,
	});

	const manifest = await service.generate({
		topology: "team",
		task: "Live two-rung ladder acceptance check",
		project_cwd: projectCwd,
		request_id: "live-ladder-stopped-endpoint",
		coms_extension: coms,
		agents: [{ node_id: "work", persona: "climber", sub_task: "Complete the task via bootstrap_complete." }],
	});
	const sessionDir = manifest.session_dir;
	const taskId = manifest.task_id;
	const rootEntry = manifest.pane_manifest[0]!;
	const rootInstanceId = rootEntry.instance_id;

	const deadline = Date.now() + 90_000;
	let finalStatus = await service.statusWithCleanup(taskId);
	while (Date.now() < deadline) {
		const node = finalStatus.agents.find(a => a.node_id === "work");
		if (node && ["succeeded", "partial", "failed", "needs_attention", "cancelled"].includes(node.execution)) {
			break;
		}
		await delay(250);
		finalStatus = await service.statusWithCleanup(taskId);
	}

	const node = finalStatus.agents.find(a => a.node_id === "work");
	assert.ok(node, `expected work node in final status\n${formatLogs()}`);
	assert.equal(node.execution, "succeeded", `expected succeeded, got ${node.execution}: ${JSON.stringify(node)}\n${formatLogs()}`);

	// Rung 1 must have recorded a real connection failure and been skipped without using its second try.
	assert.equal(launched.length, 2, `expected exactly 2 agents (rung 1 skipped immediately, rung 2 finished); launched=${JSON.stringify(launched)}\n${formatLogs()}`);
	const rung1ErrorPath = join(sessionDir, `${rootInstanceId}.error.json`);
	assert.equal(existsSync(rung1ErrorPath), true, `expected rung 1 error record\n${formatLogs()}`);
	const rung1Error = readJson<{ model_failure_cause?: string }>(rung1ErrorPath);
	assert.equal(rung1Error.model_failure_cause, "connection", `expected real Pi connection cause, got ${JSON.stringify(rung1Error)}\n${formatLogs()}`);
	assert.equal(existsSync(resultPath(sessionDir, rootInstanceId)), false, "rung 1 must not have produced a completion");

	// Rung 2 finished the work on live-local/model.
	const successions = readNodeSuccessions(sessionDir, taskId, rootInstanceId);
	assert.equal(successions.length, 1, "expected exactly one succession (to rung 2)");
	const rung2InstanceId = successions[0]!.successor_instance_id;
	const rung2Completion = readJson<WorkerCompletion>(resultPath(sessionDir, rung2InstanceId));
	assert.equal(rung2Completion.result.status, "success");
	assert.equal(rung2Completion.result.summary, "Finished on rung 2");

	const ladderFinal = readLadderFinal(sessionDir, taskId, rootInstanceId);
	assert.ok(ladderFinal, "expected ladder-final record");
	assert.equal(ladderFinal.final_outcome, "success");
	const collected = collectLadderAttempts({
		sessionDir,
		runId: taskId,
		nodeId: "work",
		personaName: "climber",
		rootInstanceId,
		ladder: rootEntry.model_ladder!,
		hasReviewPlan: false,
	});
	assert.equal(collected.attempts.some(a => a.outcome === "unreachable" && a.model_failure_cause === "connection"), true);

	const report = await service.report(taskId, undefined, false, results => buildMarkdownReport(manifest, results, finalStatus.agents));
	const reportNode = report.results.find(r => r.node_id === "work");
	assert.ok(reportNode?.ladder_history, "expected ladder_history in report");
	assert.equal(reportNode.ladder_history.skipped_rungs.length, 1);
	assert.equal(reportNode.ladder_history.skipped_rungs[0]?.model, "dead-local/model");
	assert.equal(reportNode.ladder_history.skipped_rungs[0]?.cause, "connection");
	assert.ok(liveProvider.requests().length >= 1, "live provider should have handled rung 2");
	liveProvider.assertNoUnexpectedCalls();
	assert.deepEqual(iso.homeLeaks(), []);
});
