import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { handoffClaimPath, handoffOfferPath, handoffRecoveryPath, handoffRejectionsPath } from "./handoff.ts";
import { advanceModelLadders, finalizeCancelledLadderEntry } from "./ladder-runner.ts";
import { collectLadderAttempts, isPermanentLadderCommitError, ladderCanStillMove, ladderCommitErrorPath, ladderEntryNeedsAdvance, ladderSpecsPath, readLadderCommitError, readLadderFinal } from "./ladder-state.ts";
import { evaluateDependentWait, readInstanceProgress } from "./node-admission.ts";
import { ownershipPath, parseOwnershipRecord } from "./ownership.ts";
import { assessHandoff, assessNodeSuccessionHandoff } from "./recovery.ts";
import { atomicJson, dispositionPath, dispositionRecord, readJson, readyPath, type AgentLaunch, type BootstrapManifest, type WorkerConfig } from "./session-store.ts";
import {
	commitNodeSuccession, interruptedSuccessionReason, launchOwnerPath, readNodeSuccessions, updateNodeSuccession, writeLaunchOwner,
} from "./succession-store.ts";
import { commandFromConfig, model, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import { BootstrapService } from "./lifecycle.ts";
import { mkdirSync as fsMkdirSync, mkdtempSync, rmSync as fsRmSync, writeFileSync as fsWriteFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const expectedOwn = (run: BootstrapManifest, entry: AgentLaunch) => ({
	run_id: run.task_id,
	instance_id: entry.instance_id,
	node_id: entry.node_id,
	persona_name: entry.persona_name,
});

const DEAD_PID = 2 ** 22 + 54322;

function writeProjectConfig(cwd: string, config: unknown) {
	writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify(config, null, 2));
}

function writePersona(cwd: string, name: string, lines: string[], body = `Complete the task as ${name}.`) {
	writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), [
		"---",
		`name: ${name}`,
		`description: ${name} persona`,
		"tools: read, bash, edit, write",
		...lines,
		"---",
		body,
		"",
	].join("\n"));
}

function makeModelOverrides(modelSpec: string) {
	const [provider, id] = modelSpec.split("/", 2);
	return {
		model: { provider, id },
		tools: ["read", "bash", "edit", "write", "coms_send", "coms_get", "coms_await"],
	};
}

function markReadyExited(sessionDir: string, instanceId: string) {
	const file = readyPath(sessionDir, instanceId);
	if (!existsSync(file)) return;
	const ready = readJson<Record<string, unknown>>(file);
	writeFileSync(file, JSON.stringify({ ...ready, pid: DEAD_PID }));
}

function markLeaseExited(projectCwd: string, sessionDir: string, instanceId: string) {
	const obsDir = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	if (!obsDir) return;
	const realCheckout = realpathSync(resolve(projectCwd));
	const info = statSync(realCheckout, { bigint: true });
	const key = createHash("sha256").update(`${info.dev}:${info.ino}`).digest("hex");
	const regPath = join(obsDir, `${key}.json`);
	if (!existsSync(regPath)) return;
	const leases = readJson<Array<Record<string, unknown>>>(regPath);
	const updated = leases.map(l => {
		if (l.session_dir !== sessionDir || l.instance_id !== instanceId) return l;
		const copy = { ...l, pid: DEAD_PID };
		delete copy.start_time;
		return copy;
	});
	atomicJson(regPath, updated);
}

function successionWake(sessionDir: string, taskToken: string, prevInstanceId: string, succInstanceId: string, succAttemptId: string, record: { handoff_id: string; input_digest: string }) {
	const offerPath = handoffOfferPath(sessionDir, succInstanceId, prevInstanceId);
	assert.ok(existsSync(offerPath), `expected succession offer at ${offerPath}`);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${prevInstanceId}` },
			content: [
				`bootstrap-handoff:${taskToken}:${prevInstanceId}`,
				`handoff-id: ${record.handoff_id}`,
				`input-digest: ${record.input_digest}`,
				`destination: ${succAttemptId}`,
			].join("\n"),
		},
	};
}

function wakeFrom(sender: ReturnType<typeof workerFromConfig>, targetInstanceId: string) {
	const msg = sender.sent.findLast(call => call.name === "coms_send" && call.params.target === `session-${targetInstanceId}`);
	assert.ok(msg, `expected coms_send from ${sender.config.instance_id} to ${targetInstanceId}`);
	return {
		systemPrompt: "BASE",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: `session-${sender.config.instance_id}` },
			content: msg.params.prompt,
		},
	};
}

test("D1: node cancel between failure and next attempt records cancel and prevents climb", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);

	const run = await f.service.generate({
		topology: "graph",
		task: "Cancel between attempts after failure",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed", detail: "err" });
	markReadyExited(run.session_dir, root.instance_id);

	// Cancel BEFORE statusWithCleanup advances the ladder.
	const cancelRes = await f.service.cancel(run.task_id, { agents: ["build"], reason: "stop after failure", cwd: f.cwd });
	assert.deepEqual(cancelRes.already_completed, [], "unfinished ladder must not report already_completed");
	assert.ok(cancelRes.cancelled.includes("build"), "build must be cancelled");

	const after = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.configs.length, 1, "no second agent may start after cancel");
	assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id).length, 0);
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
	assert.equal(after.agents.find(a => a.node_id === "build")?.execution, "cancelled");
	const own = parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root));
	assert.equal(own.state, "released");
});

test("D1: node cancel between task timeout and next attempt records cancel and prevents climb", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);

	const run = await f.service.generate({
		topology: "graph",
		task: "Cancel between attempts after timeout",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
	await w1.start();
	await w1.beforeStart();

	// Simulate a task_timeout cancel + cancelled disposition.
	atomicJson(join(run.session_dir, `${root.instance_id}.cancel.json`), {
		version: 1,
		scope: "node",
		cause: "task_timeout",
		identity: {
			run_id: run.task_id,
			node_id: "build",
			persona_name: "helper",
			instance_id: root.instance_id,
			attempt_id: root.attempt_id,
		},
		reason: "Task duration deadline exceeded",
		requested_at: new Date().toISOString(),
		grace_ms: 0,
		force_close_after: new Date().toISOString(),
	});
	atomicJson(dispositionPath(run.session_dir, root.instance_id), {
		version: 13,
		kind: "agent",
		run_id: run.task_id,
		node_id: "build",
		persona_name: "helper",
		instance_id: root.instance_id,
		attempt_id: root.attempt_id,
		state: "cancelled",
		reason: "Task duration deadline exceeded",
		causes: [],
		recorded_at: new Date().toISOString(),
	});
	w1.shutdown("quit");
	markReadyExited(run.session_dir, root.instance_id);

	const cancelRes = await f.service.cancel(run.task_id, { agents: ["build"], reason: "operator stop after timeout", cwd: f.cwd });
	assert.deepEqual(cancelRes.already_settled, [], "unfinished ladder after timeout must not report already_settled");
	assert.ok(cancelRes.cancelled.includes("build"), "build must be cancelled");

	const after = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.configs.length, 1, "no second agent may start after cancel");
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
	assert.equal(after.agents.find(a => a.node_id === "build")?.execution, "cancelled");
});

test("D2: damaged ladder-specs.json surfaces commit error in status and ends as needs_attention", async t => {
	const f = serviceFixture(t, ["helper", "after"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);

	const run = await f.service.generate({
		topology: "graph",
		task: "Damaged ladder specs",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" },
			{ node_id: "after", persona: "after", depends_on: ["build"], sub_task: "After" },
		],
	}, model);
	const root = run.pane_manifest.find(e => e.node_id === "build")!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed", detail: "err" });
	markReadyExited(run.session_dir, root.instance_id);

	// Corrupt `<root>.ladder-specs.json`.
	writeFileSync(ladderSpecsPath(run.session_dir, root.instance_id), "{not valid json");

	const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
	const build = st.agents.find(a => a.node_id === "build")!;
	assert.equal(existsSync(ladderCommitErrorPath(run.session_dir, root.instance_id)), true);
	assert.equal(build.execution, "needs_attention");
	assert.equal(build.waiting_for_next_agent, false);
	assert.match(build.error ?? "", /could not commit next agent/i);
	assert.ok(st.worker_errors.some(err => /could not commit next agent/i.test(err)));
	assert.equal(f.configs.length, 2, "no second builder agent started");
	const own = parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root));
	assert.equal(own.state, "admitted", "write paths stay held on commit error");
});

test("D3: dispatcher-finalized standing partial publishes offer AND sends wake-up to dependent", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-ladder-d3-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1 x2, m2"]);
	writePersona(cwd, "after", ["model: test-provider/cheap"]);

	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	const wakeCommands: string[][] = [];
	let seq = 0;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1, pane_id: tab.pane_id, host_ref: { tab_id: tab.tab_id, pane_id: tab.pane_id, terminal_id: tab.terminal_id, label: tab.label } };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args.some(a => a.includes("BOOTSTRAP_WAKE"))) {
				wakeCommands.push([...args]);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") return ok();
			return ok();
		},
	});

	const run = await service.generate({
		topology: "graph",
		task: "Dispatcher-finalized partial wake",
		project_cwd: cwd,
		cleanup: "manual",
		max_total_attempts: 2,
		agents: [
			{ node_id: "build", persona: "helper", sub_task: "Build" },
			{ node_id: "after", persona: "after", depends_on: ["build"], dependency_policy: "allow_partial", sub_task: "After" },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const build = by.get("build")!;
	const after = by.get("after")!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${build.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const wa = workerFromConfig(t, join(run.session_dir, `${after.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await wa.start();
	// Preserve fake Herdr pane metadata even when run-tests.ts strips ambient HERDR_PANE_ID.
	const afterReadyPath = readyPath(run.session_dir, after.instance_id);
	const afterTab = tabs.find(item => item.label.endsWith(`:${after.instance_id}`))!;
	atomicJson(afterReadyPath, {
		...readJson<Record<string, unknown>>(afterReadyPath),
		pane_id: afterTab.pane_id,
		host_ref: { tab_id: afterTab.tab_id, pane_id: afterTab.pane_id, terminal_id: afterTab.terminal_id, label: afterTab.label },
	});
	await w1.beforeStart();
	await w1.complete({ status: "partial", summary: "partial delivery", detail: "usable work" });

	const offerFile = handoffOfferPath(run.session_dir, after.instance_id, build.instance_id);
	// Simulate worker having suppressed offer before cap cut the ladder short.
	if (existsSync(offerFile)) rmSync(offerFile);
	const finalFile = join(run.session_dir, `${build.instance_id}.ladder-final.json`);
	if (existsSync(finalFile)) rmSync(finalFile);

	await service.statusWithCleanup(run.task_id, cwd);
	assert.equal(existsSync(offerFile), true, "offer published by dispatcher");
	const offer = readJson<{ state: string; transport?: string; handoff_id: string }>(offerFile);
	assert.ok(wakeCommands.some(args => args.some(a => a.includes(offer.handoff_id))), "dispatcher must send pane wake-up containing handoff_id when publishing offer");
	assert.equal(offer.state, "queued");
});

test("D4: steering note and broadcast address active rung-2 ladder agent even when root exited", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "helper", ["models: m1, m2"]);

	const run = await f.service.generate({
		topology: "graph",
		task: "Steer rung-2 agent",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed", detail: "err" });
	markReadyExited(run.session_dir, root.instance_id);

	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
	await f.service.statusWithCleanup(run.task_id, f.cwd);

	// Steer the node while root is exited and rung-2 is alive & working.
	const note = f.service.addSteeringNote(run.task_id, "build", "Use the simpler parser", f.cwd);
	assert.equal(note.instance_id, succ.successor_instance_id, "note must target active rung-2 agent");
	assert.equal(note.concurrently_finished, undefined);

	const bc = f.service.broadcastSteeringNote(run.task_id, { kind: "all" }, "Keep tests green", f.cwd);
	assert.equal(bc.created.length, 1);
	assert.equal(bc.created[0]!.instance_id, succ.successor_instance_id, "broadcast must target active rung-2 agent");
});

test("Write scope violation: blocking mode ends ladder as needs_attention; warning-only climbs normally", async t => {
	// Blocking mode
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, {
			writeScope: { mode: "blocking" },
			modelAliases: {
				m1: { model: "test-provider/cheap" },
				m2: { model: "test-provider/strong" },
			},
		});
		writePersona(f.cwd, "helper", ["models: m1, m2"]);
		mkdirSync(join(f.cwd, "src"), { recursive: true });
		mkdirSync(join(f.cwd, "other"), { recursive: true });
		writeFileSync(join(f.cwd, "other", "forbidden.txt"), "before\n");

		const run = await f.service.generate({
			topology: "graph",
			task: "Blocking write scope violation",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
		}, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start();
		await w1.beforeStart();
		// Violate write scope outside src/**.
		writeFileSync(join(f.cwd, "other", "forbidden.txt"), "after\n");
		await w1.complete({ status: "success", summary: "done", detail: "modified outside scope" });

		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		const build = st.agents.find(a => a.node_id === "build")!;
		assert.equal(build.execution, "needs_attention");
		assert.equal(f.configs.length, 1, "blocking write scope violation must not start another agent");
		assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id).length, 0);
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined);
		const own = parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root));
		assert.equal(own.state, "admitted", "write paths stay held on blocking write scope violation");
	}

	// Warning-only mode
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, {
			writeScope: { mode: "warning_only" },
			modelAliases: {
				m1: { model: "test-provider/cheap" },
				m2: { model: "test-provider/strong" },
			},
		});
		writePersona(f.cwd, "helper", ["models: m1, m2"]);
		mkdirSync(join(f.cwd, "src"), { recursive: true });
		mkdirSync(join(f.cwd, "other"), { recursive: true });
		writeFileSync(join(f.cwd, "other", "outside.txt"), "before\n");

		const run = await f.service.generate({
			topology: "graph",
			task: "Warning-only write scope violation",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
		}, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
		await w1.start();
		await w1.beforeStart();
		writeFileSync(join(f.cwd, "other", "outside.txt"), "after\n");
		await w1.complete({ status: "failure", summary: "attempt 1 failed", detail: "err" });
		markReadyExited(run.session_dir, root.instance_id);

		await f.service.statusWithCleanup(run.task_id, f.cwd);
		const succs = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id);
		assert.equal(succs.length, 1, "warning-only write scope must not stop the ladder");
		const w2 = workerFromConfig(t, join(run.session_dir, `${succs[0]!.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succs[0]!.successor_instance_id, succs[0]!.successor_attempt_id, succs[0]!));
		await w2.complete({ status: "success", summary: "fixed on rung 2", detail: "ok" });
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "succeeded");
	}
});

test("Previous agent unproven stopped ends ladder as needs_attention and keeps write paths held", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "helper", ["models: m1, m2"]);

	const run = await f.service.generate({
		topology: "graph",
		task: "Unproven stop",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	// Refuse close so the previous agent cannot be proven stopped!
	f.onTabClose.set(root.tab_id!, () => { throw new Error("pane close refused"); });
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "attempt 1 failed", detail: "err" });

	const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.configs.length, 1, "must NOT launch second writer when previous agent cannot be proven stopped");
	const build = st.agents.find(a => a.node_id === "build")!;
	assert.equal(build.execution, "needs_attention");
	const own = parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root));
	assert.equal(own.state, "admitted", "write paths stay held");
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	assert.equal(succ.phase, "uncertain");
});

test("Interruption at each succession step (including N4 dead launch owner in fencing_original and launching)", async t => {
	// Case 1: dispatcher closed before commit -> continues safely on return without repeating or skipping.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Closed dispatcher", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		assert.equal(f.configs.length, 1, "no agent starts while dispatcher is closed");
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(f.configs.length, 2, "dispatcher return launches attempt 2 once");
		assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!.sequence, 1);
	}

	// Case 2: interrupted at `fencing_original` with dead launch owner -> needs_attention, no second writer.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Dead owner fencing_original", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);

		const rec = commitNodeSuccession({
			dir: run.session_dir,
			run_id: run.task_id,
			node_id: "build",
			root_instance_id: root.instance_id,
			sequence: 1,
			predecessor_instance_id: root.instance_id,
			predecessor_attempt_id: `${root.instance_id}.1`,
			predecessor_persona: "helper",
			successor_instance_id: `${root.instance_id}-s2`,
			successor_attempt_id: `${root.instance_id}-s2.2`,
			successor_persona: "helper",
			successor_model: "test-provider/strong",
			trigger_reason: "a1 fail",
		});
		updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, rec.sequence, () => ({ phase: "fencing_original" }));
		// Write a DEAD launch owner (N4).
		atomicJson(launchOwnerPath(run.session_dir, root.instance_id), { pid: DEAD_PID, updated_at: Date.now() });

		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		assert.equal(f.configs.length, 1, "no second writer started after dead-owner fencing interruption");
		assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!.phase, "uncertain");
	}

	// Case 3: interrupted at `launching` before ready with dead launch owner -> needs_attention, no second writer.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Dead owner launching", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);

		const rec = commitNodeSuccession({
			dir: run.session_dir,
			run_id: run.task_id,
			node_id: "build",
			root_instance_id: root.instance_id,
			sequence: 1,
			predecessor_instance_id: root.instance_id,
			predecessor_attempt_id: `${root.instance_id}.1`,
			predecessor_persona: "helper",
			successor_instance_id: `${root.instance_id}-s2`,
			successor_attempt_id: `${root.instance_id}-s2.2`,
			successor_persona: "helper",
			successor_model: "test-provider/strong",
			trigger_reason: "a1 fail",
		});
		updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, rec.sequence, () => ({ phase: "fencing_original" }));
		updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, rec.sequence, () => ({ phase: "launching" }));
		atomicJson(launchOwnerPath(run.session_dir, root.instance_id), { pid: DEAD_PID, updated_at: Date.now() });

		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		assert.equal(f.configs.length, 1, "no second writer started after dead-owner launching interruption");
		assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!.phase, "uncertain");
	}

	// Case 4: interrupted at `committed` (after commit, before fencing) -> continues safely, launches attempt 2 once.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Interrupted at committed", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		const specs = readJson<Record<string, unknown>>(ladderSpecsPath(run.session_dir, root.instance_id));
		atomicJson(join(run.session_dir, `${root.instance_id}-s2.succession-spec.json`), {
			...specs, sequence: 1, predecessor_instance_id: root.instance_id, predecessor_attempt_id: `${root.instance_id}.1`,
			successor_instance_id: `${root.instance_id}-s2`, successor_attempt_id: `${root.instance_id}-s2.2`,
			model: "test-provider/strong",
		});
		commitNodeSuccession({
			dir: run.session_dir, run_id: run.task_id, node_id: "build", root_instance_id: root.instance_id, sequence: 1,
			predecessor_instance_id: root.instance_id, predecessor_attempt_id: `${root.instance_id}.1`, predecessor_persona: "helper",
			successor_instance_id: `${root.instance_id}-s2`, successor_attempt_id: `${root.instance_id}-s2.2`,
			successor_persona: "helper", successor_model: "test-provider/strong", trigger_reason: "a1 fail",
		});
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(f.configs.length, 2, "committed succession resumes and launches attempt 2 once");
		assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id).length, 1);
	}

	// Case 5: interrupted at `launching` after ready.json written (live, unclaimed) -> stays waiting safely, no second writer.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Launching with live ready", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		const rec = commitNodeSuccession({
			dir: run.session_dir, run_id: run.task_id, node_id: "build", root_instance_id: root.instance_id, sequence: 1,
			predecessor_instance_id: root.instance_id, predecessor_attempt_id: `${root.instance_id}.1`, predecessor_persona: "helper",
			successor_instance_id: `${root.instance_id}-s2`, successor_attempt_id: `${root.instance_id}-s2.2`,
			successor_persona: "helper", successor_model: "test-provider/strong", trigger_reason: "a1 fail",
		});
		updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, rec.sequence, () => ({ phase: "fencing_original" }));
		updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, rec.sequence, () => ({ phase: "launching" }));
		atomicJson(readyPath(run.session_dir, rec.successor_instance_id), {
			task_id: run.task_id, token: run.token, instance_id: rec.successor_instance_id, name: rec.successor_instance_id,
			pid: process.pid, session_id: `session-${rec.successor_instance_id}`, endpoint: "/tmp/fake-coms", model: "test-provider/strong",
		});
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(f.configs.length, 1, "must NOT launch a second writer when successor already reported ready");
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "waiting");
		assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!.phase, "launching");
	}
});

test("Run cancel before, during (committed), and after succession step prevents further agents and never uses a try", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
	const run = await f.service.generate({ topology: "graph", task: "Run cancel during committed succession", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
	markReadyExited(run.session_dir, root.instance_id);
	commitNodeSuccession({
		dir: run.session_dir, run_id: run.task_id, node_id: "build", root_instance_id: root.instance_id, sequence: 1,
		predecessor_instance_id: root.instance_id, predecessor_attempt_id: `${root.instance_id}.1`, predecessor_persona: "helper",
		successor_instance_id: `${root.instance_id}-s2`, successor_attempt_id: `${root.instance_id}-s2.2`,
		successor_persona: "helper", successor_model: "test-provider/cheap", trigger_reason: "a1 fail",
	});
	await f.service.cancel(run.task_id, { reason: "cancel run mid-succession", cwd: f.cwd });
	const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(f.configs.length, 1, "run cancel during committed succession must prevent successor launch");
	assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled");
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
	const collected = collectLadderAttempts({
		sessionDir: run.session_dir,
		runId: run.task_id,
		nodeId: "build",
		personaName: "helper",
		rootInstanceId: root.instance_id,
		ladder: root.model_ladder!,
		hasReviewPlan: false,
		version: run.version,
	});
	assert.equal(collected.attempts.filter(a => a.outcome !== "not_counted").length, 1, "cancel must not use up a try");
	assert.equal(collected.attempts.at(-1)?.outcome, "not_counted");
});

test("Finding I & succession recovery: resend unclaimed offer without spending a try, refuse once claimed", async t => {
	const f = serviceFixture(t, ["helper", "after"]);
	writeProjectConfig(f.cwd, {
		modelAliases: {
			m1: { model: "test-provider/cheap" },
			m2: { model: "test-provider/strong" },
		},
	});
	writePersona(f.cwd, "helper", ["models: m1, m2"]);

	const run = await f.service.generate({
		topology: "graph",
		task: "Recovery for succession and rung-2 winner",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" },
			{ node_id: "after", persona: "after", depends_on: ["build"], sub_task: "After" },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const root = by.get("build")!;
	const after = by.get("after")!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const wa = workerFromConfig(t, join(run.session_dir, `${after.instance_id}.config.json`));
	f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
	await w1.start();
	await wa.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
	markReadyExited(run.session_dir, root.instance_id);

	// Launch rung-2 successor; it starts and reports ready, but has NOT claimed its succession offer yet.
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();

	const inspSucc = await f.service.recover(run.task_id, { action: "inspect", agent: "build" }, { cwd: f.cwd } as never);
	const succEdge = inspSucc.assessments.find(a => a.destination.instance_id === succ.successor_instance_id);
	assert.equal(succEdge?.verdict, "retry_delivery", "unclaimed succession offer must be retryable");

	let succWakes = 0;
	const retriedSucc = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "build" }, {
		senderSession: "session-dispatcher",
		wake: async () => { succWakes++; },
	});
	assert.equal(succWakes, 1);
	assert.equal(retriedSucc.delivery?.handoff_id, succ.handoff_id);
	assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id).length, 1, "recovery must not spend a try");

	// Immediate repeat is refused.
	const repeatSucc = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "build" }, {
		senderSession: "session-dispatcher",
		wake: async () => { succWakes++; },
	});
	assert.ok(repeatSucc.refused);
	assert.equal(succWakes, 1);

	// Once s2 claims the succession offer, recovery refuses.
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
	assert.equal(existsSync(handoffClaimPath(run.session_dir, succ.successor_instance_id, root.instance_id)), true);
	const afterClaim = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "build" }, {
		senderSession: "session-dispatcher",
		wake: async () => { succWakes++; },
	});
	assert.ok(afterClaim.refused, "recovery must refuse after succession offer is claimed");
	assert.equal(succWakes, 1);

	// Rung-2 wins; now inspect and recover the downstream edge (Finding I: NOT incompatible_plan!).
	await w2.complete({ status: "success", summary: "rung 2 win", detail: "ok" });
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const inspDown = await f.service.recover(run.task_id, { action: "inspect", agent: "after" }, { cwd: f.cwd } as never);
	const downEdge = inspDown.assessments[0]!;
	assert.notEqual(downEdge.stage, "incompatible_plan", "Finding I: rung-2 winner must not report incompatible_plan");
	assert.equal(downEdge.verdict, "retry_delivery");

	let downWakes = 0;
	const retriedDown = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "after" }, {
		senderSession: "session-dispatcher",
		wake: async () => { downWakes++; },
	});
	assert.equal(downWakes, 1);
	assert.ok(retriedDown.delivery?.handoff_id);

	// Once downstream claims it, recovery refuses.
	await wa.beforeStart(wakeFrom(w2, after.instance_id));
	const downAfterClaim = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "after" }, {
		senderSession: "session-dispatcher",
		wake: async () => { downWakes++; },
	});
	assert.ok(downAfterClaim.refused);
	assert.equal(downWakes, 1);
});

test("Cleanup closes terminals of every agent started by the ladder and removes stale launch-owner.json", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-ladder-cleanup-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1 x2, m2"]);

	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	const closedLabels: string[] = [];
	let seq = 0;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1, pane_id: tab.pane_id, host_ref: { tab_id: tab.tab_id, pane_id: tab.pane_id, terminal_id: tab.terminal_id, label: tab.label } };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
				const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
				if (idx >= 0) {
					const [removed] = tabs.splice(idx, 1);
					closedLabels.push(removed!.label);
				}
				return ok();
			}
			return ok();
		},
	});

	const run = await service.generate({
		topology: "graph",
		task: "Cleanup all ladder terminals",
		project_cwd: cwd,
		cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
	markReadyExited(run.session_dir, root.instance_id);

	await service.statusWithCleanup(run.task_id, cwd);
	const s1 = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(run.session_dir, `${s1.successor_instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w2.start();
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, s1.successor_instance_id, s1.successor_attempt_id, s1));
	await w2.complete({ status: "failure", summary: "a2 fail", detail: "d" });
	w2.shutdown("quit");
	markReadyExited(run.session_dir, s1.successor_instance_id);

	await service.statusWithCleanup(run.task_id, cwd);
	const s2 = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[1]!;
	const w3 = workerFromConfig(t, join(run.session_dir, `${s2.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w3.start();
	await w3.beforeStart(successionWake(run.session_dir, run.token, s1.successor_instance_id, s2.successor_instance_id, s2.successor_attempt_id, s2));
	await w3.complete({ status: "success", summary: "a3 win", detail: "ok" });
	w3.shutdown("quit");

	// Leave a stale dead launch-owner.json to verify N6 cleanup removes it.
	atomicJson(launchOwnerPath(run.session_dir, root.instance_id), { pid: DEAD_PID, updated_at: Date.now() });

	await service.cleanup(run.task_id, undefined, false, cwd);
	for (const id of [root.instance_id, s1.successor_instance_id, s2.successor_instance_id]) {
		assert.ok(closedLabels.some(lbl => lbl.endsWith(`:${id}`)), `expected cleanup to close ${id}, closed: ${closedLabels.join(", ")}`);
	}
	assert.equal(existsSync(launchOwnerPath(run.session_dir, root.instance_id)), false, "stale launch-owner.json must be removed on cleanup");
});

test("N1, N2, N4: chain wait excuses live unbroken checkout/human waits, resets after checkout wait, never excuses dead middle step", async t => {
	const f = serviceFixture(t, ["first", "middle", "third"]);
	const run = await f.service.generate({
		topology: "chain",
		task: "Chain wait rules",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "first", persona: "first", sub_task: "First" },
			{ node_id: "middle", persona: "middle", sub_task: "Middle" },
			{ node_id: "third", persona: "third", sub_task: "Third" },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const first = by.get("first")!;
	const middle = by.get("middle")!;
	const third = by.get("third")!;
	const thirdCfg = readJson<WorkerConfig>(join(run.session_dir, `${third.instance_id}.config.json`));
	const now = Date.now();
	const ready = (id: string, pid = process.pid) => atomicJson(readyPath(run.session_dir, id), {
		task_id: run.task_id, token: run.token, instance_id: id, pid,
		session_id: `session-${id}`, name: id, endpoint: "/fake/sock", model: "test-provider/model",
	});
	ready(first.instance_id);
	ready(middle.instance_id);

	// N1 + N2: live root checkout wait protects live waiting middle -> resetSources names middle!
	atomicJson(join(run.session_dir, `${first.instance_id}.progress.json`), { token: run.token, updated_at: now, state: "waiting", checkout_wait_since: now - 1000 });
	atomicJson(join(run.session_dir, `${middle.instance_id}.progress.json`), { token: run.token, updated_at: now, state: "waiting" });
	const waitOk = evaluateDependentWait({
		config: thirdCfg, inboundSources: [middle.instance_id], waitingSince: now - 10_000, dependencyWaitMs: 500, nowMs: now,
	});
	assert.deepEqual(waitOk, { action: "wait", resetSources: [middle.instance_id] });

	// N1: dead middle step MUST NOT be excused by live root checkout wait!
	ready(middle.instance_id, DEAD_PID);
	const waitDead = evaluateDependentWait({
		config: thirdCfg, inboundSources: [middle.instance_id], waitingSince: now - 10_000, dependencyWaitMs: 500, nowMs: now,
	});
	assert.equal(waitDead.action, "timeout");

	// N4: three-step chain with live human wait on first step protects third step!
	ready(middle.instance_id, process.pid);
	atomicJson(join(run.session_dir, `${first.instance_id}.progress.json`), { token: run.token, updated_at: now, state: "working", waiting_for_human_since: now - 5000 });
	const humanOk = evaluateDependentWait({
		config: thirdCfg, inboundSources: [middle.instance_id], waitingSince: now - 10_000, dependencyWaitMs: 500, nowMs: now,
	});
	assert.equal(humanOk.action, "wait");
});

test("Finding 1 (non-ladder join): stalled sibling times out while other sibling waits for checkout", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = serviceFixture(t, ["a", "b", "j"]);
	const run = await f.service.generate({
		topology: "graph",
		task: "Join stalled sibling beside checkout wait",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [
			{ node_id: "a", persona: "a", sub_task: "A" },
			{ node_id: "b", persona: "b", sub_task: "B" },
			{ node_id: "j", persona: "j", depends_on: ["a", "b"], sub_task: "J" },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const a = by.get("a")!;
	const b = by.get("b")!;
	const j = by.get("j")!;
	const jCfgPath = join(run.session_dir, `${j.instance_id}.config.json`);
	atomicJson(jCfgPath, { ...readJson<WorkerConfig>(jCfgPath), dependency_wait_timeout_ms: 5000 });
	const ready = (id: string) => atomicJson(readyPath(run.session_dir, id), {
		task_id: run.task_id, token: run.token, instance_id: id, pid: process.pid,
		session_id: `session-${id}`, name: id, endpoint: "/tmp/fake-coms", model: "test-provider/model",
	});
	ready(a.instance_id);
	ready(b.instance_id);
	const jw = workerFromConfig(t, jCfgPath);
	await jw.start();
	const dispFile = dispositionPath(run.session_dir, j.instance_id);
	let settledAt: number | undefined;
	for (let s = 1; s <= 15; s++) {
		t.mock.timers.tick(1000);
		atomicJson(join(run.session_dir, `${a.instance_id}.progress.json`), { token: run.token, updated_at: Date.now(), state: "waiting" });
		atomicJson(join(run.session_dir, `${b.instance_id}.progress.json`), { token: run.token, updated_at: Date.now(), state: "waiting", checkout_wait_since: 1_000_000 });
		if (existsSync(dispFile)) { settledAt = s; break; }
	}
	assert.ok(settledAt !== undefined && settledAt <= 8, `join must time out on stalled sibling a, settledAt=${settledAt}`);
	const disp = readJson<{ state: string; reason: string }>(dispFile);
	assert.equal(disp.state, "needs_attention");
	assert.match(disp.reason, /a\b|a1-a/);
});

test("Finding 9 (real worker & command runner): dependent gets fresh wait limit after live checkout wait ends", async t => {
	// Agent dependent
	{
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 2_000_000 });
		const f = serviceFixture(t, ["first", "second"]);
		const run = await f.service.generate({
			topology: "chain",
			task: "Agent fresh wait limit after checkout wait",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "first", persona: "first", sub_task: "First" },
				{ node_id: "second", persona: "second", sub_task: "Second" },
			],
		}, model);
		const first = run.pane_manifest.find(e => e.node_id === "first")!;
		const second = run.pane_manifest.find(e => e.node_id === "second")!;
		const sCfgPath = join(run.session_dir, `${second.instance_id}.config.json`);
		atomicJson(sCfgPath, { ...readJson<WorkerConfig>(sCfgPath), dependency_wait_timeout_ms: 5000 });
		atomicJson(readyPath(run.session_dir, first.instance_id), {
			task_id: run.task_id, token: run.token, instance_id: first.instance_id, pid: process.pid,
			session_id: `session-${first.instance_id}`, name: first.instance_id, endpoint: "/tmp/fake-coms", model: "test-provider/model",
		});
		const w2 = workerFromConfig(t, sCfgPath);
		await w2.start();
		const dispFile = dispositionPath(run.session_dir, second.instance_id);
		// Checkout wait lasts 8s (> 5s limit).
		for (let s = 1; s <= 8; s++) {
			t.mock.timers.tick(1000);
			atomicJson(join(run.session_dir, `${first.instance_id}.progress.json`), { token: run.token, updated_at: Date.now(), state: "waiting", checkout_wait_since: 2_000_000 });
		}
		assert.equal(existsSync(dispFile), false, "agent dependent waits during checkout wait");
		// Checkout wait ends; dependent MUST get a fresh 5s window before timing out.
		atomicJson(join(run.session_dir, `${first.instance_id}.progress.json`), { token: run.token, updated_at: Date.now(), state: "waiting" });
		t.mock.timers.tick(2000);
		assert.equal(existsSync(dispFile), false, "agent dependent must have a fresh wait limit after checkout wait ends");
		t.mock.timers.tick(5000);
		assert.equal(existsSync(dispFile), true, "agent dependent times out after fresh limit expires");
		t.mock.timers.reset();
	}
	// Command dependent
	{
		const f = serviceFixture(t, ["first"]);
		const run = await f.service.generate({
			topology: "graph",
			task: "Command fresh wait limit after checkout wait",
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "first", persona: "first", sub_task: "First" },
				{ node_id: "cmd", kind: "command", command: "echo", args: ["ok"], depends_on: ["first"], sub_task: "Cmd" },
			],
		}, model);
		const first = run.pane_manifest.find(e => e.node_id === "first")!;
		const cmd = run.pane_manifest.find(e => e.node_id === "cmd")!;
		const cCfgPath = join(run.session_dir, `${cmd.instance_id}.config.json`);
		atomicJson(cCfgPath, { ...readJson<WorkerConfig>(cCfgPath), dependency_wait_timeout_ms: 900 });
		atomicJson(readyPath(run.session_dir, first.instance_id), {
			task_id: run.task_id, token: run.token, instance_id: first.instance_id, pid: process.pid,
			session_id: `session-${first.instance_id}`, name: first.instance_id, endpoint: "/tmp/fake-coms", model: "test-provider/model",
		});
		const startWait = Date.now();
		atomicJson(join(run.session_dir, `${first.instance_id}.progress.json`), { token: run.token, updated_at: startWait, state: "waiting", checkout_wait_since: startWait });
		const cmdDriver = commandFromConfig(t, cCfgPath, { pollMs: 50 });
		await cmdDriver.start();
		const dispFile = dispositionPath(run.session_dir, cmd.instance_id);
		await new Promise(resolve => setTimeout(resolve, 1200));
		assert.equal(existsSync(dispFile), false, "command dependent waits while checkout wait is live");
		// End checkout wait; must stay alive past multiple polls (< 900ms fresh limit), then time out after fresh limit.
		atomicJson(join(run.session_dir, `${first.instance_id}.progress.json`), { token: run.token, updated_at: Date.now(), state: "waiting" });
		await new Promise(resolve => setTimeout(resolve, 500));
		assert.equal(existsSync(dispFile), false, "command dependent must have a fresh wait limit after checkout wait ends");
		const timeoutDeadline = Date.now() + 4500;
		while (!existsSync(dispFile) && Date.now() < timeoutDeadline) {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
		assert.equal(existsSync(dispFile), true, "command dependent times out after fresh limit expires");
	}
});

test("Finding 2 (non-ladder review loop): dependent waits in chain and graph while builder revision waits for checkout", async t => {
	for (const topology of ["chain", "graph"] as const) {
		t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 3_000_000 });
		const f = serviceFixture(t, ["build", "review", "publish"]);
		const run = await f.service.generate({
			topology,
			task: `Loop checkout wait (${topology})`,
			project_cwd: f.cwd,
			cleanup: "manual",
			agents: [
				{ node_id: "n1", persona: "build", write_paths: ["src/**"], sub_task: "Build" },
				{ node_id: "n2", persona: "review", ...(topology === "graph" ? { depends_on: ["n1"] } : {}), sub_task: "Review", decision: { on_reject: "n1", max_revisions: 2 } },
				{ node_id: "publish", persona: "publish", ...(topology === "graph" ? { depends_on: ["n2"] } : {}), sub_task: "Publish" },
			],
		}, model);
		const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
		const n1 = by.get("n1")!;
		const n2 = by.get("n2")!;
		const pub = by.get("publish")!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${n1.instance_id}.config.json`));
		const w2 = workerFromConfig(t, join(run.session_dir, `${n2.instance_id}.config.json`));
		await w1.start();
		await w2.start();
		await w1.beforeStart();
		await w1.complete({ status: "success", summary: "b1", detail: "b1" });
		await w2.beforeStart(wakeFrom(w1, n2.instance_id));
		await w2.complete({ status: "success", summary: "r1 reject", detail: "fix", outputs: { verdict: "changes_requested" } });
		// Builder claims attempt 2 (matching real review loop) and waits for checkout while reviewer stays parked at attempt 1.
		await w1.beforeStart(wakeFrom(w2, n1.instance_id));
		// Advance time past wait limit AFTER reviewer saved its result (4a: fails if review-loop walk is removed).
		t.mock.timers.tick(5000);
		const now = Date.now();
		atomicJson(join(run.session_dir, `${n1.instance_id}.progress.json`), {
			token: run.token, updated_at: now, state: "waiting", attempt_id: `${n1.instance_id}.2`, checkout_wait_since: now,
		});
		const pubCfg = readJson<WorkerConfig>(join(run.session_dir, `${pub.instance_id}.config.json`));
		const decision = evaluateDependentWait({
			config: pubCfg, inboundSources: [n2.instance_id], waitingSince: now - 5000, dependencyWaitMs: 500, nowMs: now,
		});
		assert.equal(decision.action, "wait", `${topology}: dependent must wait while builder revision waits for checkout`);
		t.mock.timers.reset();
	}
});

test("Finding 3 (D3 live Coms socket): dispatcher-finalized standing partial writes recovery record and dependent claims", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-ladder-d3-coms-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1 x2, m2"]);
	writePersona(cwd, "after", ["model: test-provider/cheap"]);

	const sockPath = join(rootDir, "after.sock");
	const received: Array<{ sender_session?: string; prompt?: string }> = [];
	let recoveryExistedAtSend = false;
	let expectedRecoveryFile: string | undefined;
	const server = createServer(socket => {
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			// 4e: assert redelivery record already exists BEFORE acking/returning from sendViaUnixComs.
			recoveryExistedAtSend = Boolean(expectedRecoveryFile && existsSync(expectedRecoveryFile));
			const msg = JSON.parse(buf.slice(0, nl)) as { sender_session?: string; prompt?: string; msg_id?: string };
			received.push(msg);
			socket.write(JSON.stringify({ type: "ack" }) + "\n");
			socket.end();
		});
	});
	await new Promise<void>(resolve => server.listen(sockPath, resolve));
	t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: instance.includes("after") ? sockPath : "/tmp/fake-coms", model: config.expected_model, steering: 1 };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			return ok();
		},
	});

	const run = await service.generate({
		topology: "graph", task: "D3 live Coms", project_cwd: cwd, cleanup: "manual", max_total_attempts: 2,
		agents: [
			{ node_id: "build", persona: "helper", sub_task: "Build" },
			{ node_id: "after", persona: "after", depends_on: ["build"], dependency_policy: "allow_partial", sub_task: "After" },
		],
	}, model);
	const by = new Map(run.pane_manifest.map(e => [e.node_id, e]));
	const build = by.get("build")!;
	const after = by.get("after")!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${build.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const wa = workerFromConfig(t, join(run.session_dir, `${after.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await wa.start();
	// Preserve fake Herdr pane metadata even when run-tests.ts strips ambient HERDR_PANE_ID.
	const afterReadyPath = readyPath(run.session_dir, after.instance_id);
	const afterTab = tabs.find(item => item.label.endsWith(`:${after.instance_id}`))!;
	atomicJson(afterReadyPath, {
		...readJson<Record<string, unknown>>(afterReadyPath),
		pane_id: afterTab.pane_id,
		host_ref: { tab_id: afterTab.tab_id, pane_id: afterTab.pane_id, terminal_id: afterTab.terminal_id, label: afterTab.label },
	});
	await w1.beforeStart();
	await w1.complete({ status: "partial", summary: "usable partial", detail: "d" });
	const offerFile = handoffOfferPath(run.session_dir, after.instance_id, build.instance_id);
	if (existsSync(offerFile)) rmSync(offerFile);
	const finalFile = join(run.session_dir, `${build.instance_id}.ladder-final.json`);
	if (existsSync(finalFile)) rmSync(finalFile);

	const rf = readyPath(run.session_dir, after.instance_id);
	const rd = readJson<Record<string, unknown>>(rf);
	atomicJson(rf, { ...rd, endpoint: sockPath });
	const recFile = handoffRecoveryPath(run.session_dir, after.instance_id, build.instance_id);
	expectedRecoveryFile = recFile;
	await advanceModelLadders(run, {
		dispatcher: () => ({ session_id: "session-dispatcher", endpoint: "", name: "bootstrap" }),
		hostForManifest: () => ({ sendWakeUp: async () => ({ outcome: "skipped", reason: "unexpected pane fallback" }) }) as never,
	});
	assert.equal(received.length, 1, "dispatcher must send wake-up over live Coms socket");
	assert.equal(recoveryExistedAtSend, true, "recovery record must exist BEFORE Coms message is sent");
	assert.equal(received[0]!.sender_session, "session-dispatcher");
	assert.equal(existsSync(recFile), true, "recovery record must be written before sending");
	const msg = received[0]!;
	const waStart = await wa.beforeStart({
		systemPrompt: "BASE",
		messageType: "custom",
		message: { customType: "coms-inbound", details: { sender_session: msg.sender_session }, content: msg.prompt },
	});
	assert.ok(waStart?.systemPrompt, "dependent must start on dispatcher wake-up");
	assert.equal(existsSync(handoffClaimPath(run.session_dir, after.instance_id, build.instance_id)), true, "dependent must accept and claim dispatcher wake-up");
	assert.equal(existsSync(handoffRejectionsPath(run.session_dir, after.instance_id, build.instance_id)), false, "dependent must record no rejection");
});

test("Findings 4 & 10: soft cancel reports cancelling for working rung-2, force_close checks grace and closes terminal", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-ladder-force-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1, m2"]);

	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	const closedLabels: string[] = [];
	let seq = 0;
	let killSuccessorOnClose = false;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
				const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
				if (idx >= 0) {
					const [removed] = tabs.splice(idx, 1);
					closedLabels.push(removed!.label);
					if (killSuccessorOnClose && removed!.label.includes("-s2")) {
						const [task, inst] = removed!.label.split(":");
						markReadyExited(join(cwd, ".pi", "agent-sessions", task!), inst!);
					}
				}
				return ok();
			}
			return ok();
		},
	});

	const run = await service.generate({
		topology: "graph", task: "Force close working rung 2", project_cwd: cwd, cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
	markReadyExited(run.session_dir, root.instance_id);

	await service.statusWithCleanup(run.task_id, cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
	await service.statusWithCleanup(run.task_id, cwd);

	// force_close without prior cancel must be refused.
	await assert.rejects(
		() => service.cancel(run.task_id, { agents: ["build"], force_close: true, cwd }),
		/cancellation must be requested first/i,
	);

	// Soft cancel while rung-2 is working reports cancelling (not cancelled).
	const soft = await service.cancel(run.task_id, { agents: ["build"], reason: "stop rung 2", grace_ms: 0, cwd });
	assert.deepEqual(soft.cancelled, []);
	assert.equal(soft.cancelling.length, 1);
	assert.equal(soft.cancelling[0]!.instance_id, succ.successor_instance_id);

	// force_close when successor process dies on close reports force_closed + cancelled.
	killSuccessorOnClose = true;
	const forced = await service.cancel(run.task_id, { agents: ["build"], reason: "force rung 2", force_close: true, grace_ms: 0, cwd });
	assert.ok(forced.force_closed.includes("build"));
	assert.ok(forced.cancelled.includes("build"));
	assert.ok(closedLabels.some(lbl => lbl.endsWith(`:${succ.successor_instance_id}`)));
});

test("Finding 5: cancel after permanent commit error finalizes cancelled; transient EACCES retries; stale error ignored", async t => {
	// Permanent commit error -> cancel finalizes cleanly and releases write paths.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Commit err cancel", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		writeFileSync(ladderSpecsPath(run.session_dir, root.instance_id), "{broken");

		const s1 = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(s1.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		// 4c: permanent error stops further retry attempts while ladder-specs.json stays damaged.
		const errFile = ladderCommitErrorPath(run.session_dir, root.instance_id);
		const firstRecordedAt = readJson<{ recorded_at: string }>(errFile).recorded_at;
		assert.equal(ladderEntryNeedsAdvance(run, root), false, "permanent error must not keep retrying while damaged");
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(readJson<{ recorded_at: string }>(errFile).recorded_at, firstRecordedAt, "permanent error must not retry on next status call");

		await f.service.cancel(run.task_id, { agents: ["build"], reason: "cancel after commit error", cwd: f.cwd });
		const s2 = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(s2.agents.find(a => a.node_id === "build")?.execution, "cancelled");
		assert.equal(s2.outcome.terminal, true);
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	}
	// Transient EACCES -> restoring permission retries and launches attempt 2.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Transient EACCES", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
		await w1.start();
		await w1.beforeStart();
		await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		const specsFile = ladderSpecsPath(run.session_dir, root.instance_id);
		chmodSync(specsFile, 0o000);
		t.after(() => { try { chmodSync(specsFile, 0o644); } catch { /* ignore */ } });

		const s1 = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(s1.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		chmodSync(specsFile, 0o644);
		const s2 = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(f.configs.length, 2, "transient commit error must retry once readable");
		assert.equal(s2.agents.find(a => a.node_id === "build")?.execution, "waiting");
		assert.equal(readLadderCommitError(run.session_dir, run.task_id, root.instance_id), undefined);
	}
	// Stale commit error is ignored once a succession record exists for that attempt.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Stale commit error", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		atomicJson(ladderCommitErrorPath(run.session_dir, root.instance_id), {
			version: 1, run_id: run.task_id, node_id: "build", root_instance_id: root.instance_id,
			after_attempt: 1, error: "stale", permanent: true, recorded_at: new Date().toISOString(),
		});
		assert.ok(readLadderCommitError(run.session_dir, run.task_id, root.instance_id));
		commitNodeSuccession({
			dir: run.session_dir, run_id: run.task_id, node_id: "build", root_instance_id: root.instance_id, sequence: 1,
			predecessor_instance_id: root.instance_id, predecessor_attempt_id: `${root.instance_id}.1`, predecessor_persona: "helper",
			successor_instance_id: `${root.instance_id}-s2`, successor_attempt_id: `${root.instance_id}-s2.2`,
			successor_persona: "helper", successor_model: "test-provider/cheap", trigger_reason: "a1 fail",
		});
		assert.equal(readLadderCommitError(run.session_dir, run.task_id, root.instance_id), undefined, "stale error ignored once succession exists");
	}
});

test("Finding 6: blocking Write scope violation stays needs_attention even after node or run cancel", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, {
		writeScope: { mode: "blocking" },
		modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } },
	});
	writePersona(f.cwd, "helper", ["models: m1, m2"]);
	mkdirSync(join(f.cwd, "src"), { recursive: true });
	mkdirSync(join(f.cwd, "other"), { recursive: true });
	writeFileSync(join(f.cwd, "other", "x.txt"), "before\n");

	const run = await f.service.generate({
		topology: "graph", task: "Write scope then cancel", project_cwd: f.cwd, cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start();
	await w1.beforeStart();
	writeFileSync(join(f.cwd, "other", "x.txt"), "after\n");
	await w1.complete({ status: "success", summary: "done", detail: "bad scope" });

	const s0 = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(s0.agents.find(a => a.node_id === "build")?.execution, "needs_attention");

	await f.service.cancel(run.task_id, { agents: ["build"], reason: "node cancel", cwd: f.cwd });
	const s1 = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(s1.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
	assert.equal(s1.outcome.terminal, false);
	assert.ok(s1.worker_errors.length > 0);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");

	await f.service.cancel(run.task_id, { reason: "run cancel", cwd: f.cwd });
	const s2 = await f.service.statusWithCleanup(run.task_id, f.cwd);
	assert.equal(s2.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
	assert.equal(s2.outcome.terminal, false);
});

test("Finding 7: review-plan run resends unclaimed succession offer for ladder node", async t => {
	const f = serviceFixture(t, ["helper", "b", "r"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f.cwd, "helper", ["models: m1, m2"]);

	const run = await f.service.generate({
		topology: "graph", task: "Review plan succession recovery", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" },
			{ node_id: "b", persona: "b", depends_on: ["build"], sub_task: "B" },
			{ node_id: "r", persona: "r", depends_on: ["b"], sub_task: "R", decision: { on_reject: "b", max_revisions: 1 } },
		],
	}, model);
	const root = run.pane_manifest.find(e => e.node_id === "build")!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
	await w1.start();
	await w1.beforeStart();
	await w1.complete({ status: "failure", summary: "a1 fail", detail: "d" });
	markReadyExited(run.session_dir, root.instance_id);

	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();

	const insp = await f.service.recover(run.task_id, { action: "inspect", agent: "build" });
	assert.equal(insp.assessments.find(a => a.destination.instance_id === succ.successor_instance_id)?.verdict, "retry_delivery");
	let wakes = 0;
	const retried = await f.service.recover(run.task_id, { action: "retry_delivery", agent: "build" }, {
		senderSession: "session-dispatcher",
		wake: async () => { wakes++; },
	});
	assert.equal(wakes, 1);
	assert.equal(retried.refused, undefined);
	assert.equal(retried.delivery?.handoff_id, succ.handoff_id);
});

test("Findings 8, 9, 14: launch-owner interruption, readiness mtime, claim start evidence, join sibling recovery, starting inspect", async t => {
	// Finding 8: interruptedSuccessionReason respects live vs dead launch owner in fencing_original and launching.
	const dir = mkdtempSync(join(tmpdir(), "bootstrap-n4-"));
	t.after(() => fsRmSync(dir, { recursive: true, force: true }));
	assert.match(interruptedSuccessionReason(dir, "s2", "fencing_original", false, false) ?? "", /interrupted/);
	assert.match(interruptedSuccessionReason(dir, "s2", "launching", false, false) ?? "", /interrupted/);
	assert.equal(interruptedSuccessionReason(dir, "s2", "fencing_original", true, false), undefined);
	assert.equal(interruptedSuccessionReason(dir, "s2", "launching", true, false), undefined);

	// Finding 8: launching successor readiness mtime bumps readInstanceProgress activity.
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f.cwd, "helper", ["models: m1, m2"]);
	const run = await f.service.generate({ topology: "graph", task: "N4 rules", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
	const root = run.pane_manifest[0]!;
	const rec = commitNodeSuccession({
		dir: run.session_dir, run_id: run.task_id, node_id: "build", root_instance_id: root.instance_id, sequence: 1,
		predecessor_instance_id: root.instance_id, predecessor_attempt_id: `${root.instance_id}.1`, predecessor_persona: "helper",
		successor_instance_id: `${root.instance_id}-s2`, successor_attempt_id: `${root.instance_id}-s2.2`,
		successor_persona: "helper", successor_model: "test-provider/strong", trigger_reason: "a1 fail",
	});
	// Finding 14: committed with no ready.json reports wait (not needs_attention).
	assert.equal(assessNodeSuccessionHandoff(run, rec).verdict, "wait");
	updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, 1, () => ({ phase: "fencing_original" }));
	writeLaunchOwner(run.session_dir, root.instance_id);
	assert.equal(assessNodeSuccessionHandoff(run, { ...rec, phase: "fencing_original" }).verdict, "wait");
	updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, 1, () => ({ phase: "launching" }));
	assert.equal(assessNodeSuccessionHandoff(run, { ...rec, phase: "launching" }).verdict, "wait");
	atomicJson(launchOwnerPath(run.session_dir, root.instance_id), { pid: DEAD_PID, updated_at: Date.now() });
	assert.equal(assessNodeSuccessionHandoff(run, { ...rec, phase: "launching" }).verdict, "needs_attention");

	const rdyFile = readyPath(run.session_dir, rec.successor_instance_id);
	atomicJson(rdyFile, { task_id: run.task_id, token: run.token, instance_id: rec.successor_instance_id, pid: process.pid, session_id: "s", name: rec.successor_instance_id, endpoint: "/tmp/x", model: "test-provider/strong" });
	const future = new Date(Date.now() + 60_000);
	utimesSync(rdyFile, future, future);
	const rootCfg = readJson<WorkerConfig>(join(run.session_dir, `${root.instance_id}.config.json`));
	const prog = readInstanceProgress(rootCfg, root.instance_id);
	assert.ok((prog.activity ?? 0) >= future.getTime() - 1000, "launching successor readiness mtime must bump activity");

	// Finding 8: accepted handoff claim counts as root start evidence (root_ever_admitted).
	const f2 = serviceFixture(t, ["first", "second"]);
	writeProjectConfig(f2.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f2.cwd, "second", ["models: m1, m2"]);
	const run2 = await f2.service.generate({
		topology: "graph", task: "Claim start evidence", project_cwd: f2.cwd, cleanup: "manual",
		agents: [
			{ node_id: "first", persona: "first", sub_task: "First" },
			{ node_id: "second", persona: "second", depends_on: ["first"], sub_task: "Second" },
		],
	}, model);
	const second = run2.pane_manifest.find(e => e.node_id === "second")!;
	const first = run2.pane_manifest.find(e => e.node_id === "first")!;
	atomicJson(handoffClaimPath(run2.session_dir, second.instance_id, first.instance_id), {
		version: 1, handoff_id: "h-1", state: "accepted", run_id: run2.task_id,
		source: { node_id: "first", attempt_id: first.attempt_id, instance_id: first.instance_id, session_id: "s1" },
		destination: { node_id: "second", attempt_id: second.attempt_id, instance_id: second.instance_id },
		input_digest: "0".repeat(64), offer: "matched", accepted_at: new Date().toISOString(),
	});
	const collected = collectLadderAttempts({
		sessionDir: run2.session_dir, runId: run2.task_id, nodeId: "second", personaName: "second",
		rootInstanceId: second.instance_id, ladder: second.model_ladder!, hasReviewPlan: false, version: run2.version,
	});
	assert.equal(collected.root_ever_admitted, true, "accepted handoff claim must count as root start evidence");

	// Finding 9: join sibling recovery resolves winning rung-2 ladder agent.
	const f3 = serviceFixture(t, ["lad", "plain", "j"]);
	writeProjectConfig(f3.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f3.cwd, "lad", ["models: m1, m2"]);
	const run3 = await f3.service.generate({
		topology: "graph", task: "Join sibling recovery", project_cwd: f3.cwd, cleanup: "manual",
		agents: [
			{ node_id: "lad", persona: "lad", sub_task: "Lad" },
			{ node_id: "plain", persona: "plain", sub_task: "Plain" },
			{ node_id: "j", persona: "j", depends_on: ["lad", "plain"], sub_task: "J" },
		],
	}, model);
	const by3 = new Map(run3.pane_manifest.map(e => [e.node_id, e]));
	const lad = by3.get("lad")!;
	const plain = by3.get("plain")!;
	const j3 = by3.get("j")!;
	const wl1 = workerFromConfig(t, join(run3.session_dir, `${lad.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	const wp = workerFromConfig(t, join(run3.session_dir, `${plain.instance_id}.config.json`));
	const wj = workerFromConfig(t, join(run3.session_dir, `${j3.instance_id}.config.json`));
	f3.onTabClose.set(lad.tab_id!, () => wl1.shutdown("quit"));
	await wl1.start(); await wp.start(); await wj.start();
	await wl1.beforeStart();
	// Crash attempt 1 without a saved result so turning off resolveLadderNodeSpeaker in assessHandoff fails this test (r3 finding 5).
	await wl1.shutdown("quit");
	rmSync(join(run3.session_dir, `${lad.instance_id}.result.json`), { force: true });
	rmSync(dispositionPath(run3.session_dir, lad.instance_id), { force: true });
	markLeaseExited(f3.cwd, run3.session_dir, lad.instance_id);
	markReadyExited(run3.session_dir, lad.instance_id);
	await f3.service.statusWithCleanup(run3.task_id, f3.cwd);
	const lSucc = readNodeSuccessions(run3.session_dir, run3.task_id, lad.instance_id)[0]!;
	const wl2 = workerFromConfig(t, join(run3.session_dir, `${lSucc.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await wl2.start();
	await wl2.beforeStart(successionWake(run3.session_dir, run3.token, lad.instance_id, lSucc.successor_instance_id, lSucc.successor_attempt_id, lSucc));
	await wl2.complete({ status: "success", summary: "l2 win", detail: "ok" });
	await wp.beforeStart();
	await wp.complete({ status: "success", summary: "plain win", detail: "ok" });
	await f3.service.statusWithCleanup(run3.task_id, f3.cwd);
	const assessPlain = assessHandoff(run3, plain, j3);
	assert.equal(assessPlain.stage, "deliverable", "join sibling recovery must resolve rung-2 ladder winner");
	assert.equal(assessPlain.problems.length, 0);
	assert.equal(assessPlain.verdict, "retry_delivery");
});

test("Round 2 Blocking 1: force-close stops working rung-2 regardless of how attempt 1 ended (crash, timeout, unreachable, partial)", async t => {
	for (const kind of ["crash", "timeout", "unreachable", "partial", "run-crash"] as const) {
		const isRunCancel = kind === "run-crash";
		const baseKind = kind === "run-crash" ? "crash" : kind;
		const rootDir = mkdtempSync(join(tmpdir(), `bootstrap-r2-b1-${kind}-`));
		const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		const obsDir = join(rootDir, "obs");
		fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
		process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
		t.after(() => {
			if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
			else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
			fsRmSync(rootDir, { recursive: true, force: true });
		});
		const cwd = join(rootDir, "project");
		const home = join(rootDir, "home");
		const bin = join(rootDir, "bin");
		const stateDir = join(rootDir, "state");
		const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
		for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
		fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
		writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(cwd, "helper", ["models: m1, m2"]);
		const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
		const closedLabels: string[] = [];
		let seq = 0;
		const service = new BootstrapService({
			extensionDir, stateDir, home, pollMs: 5,
			env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
			exec: async (_cmd, args) => {
				const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
				if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
				if (args[0] === "tab" && args[1] === "create") {
					seq++;
					const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
					tabs.push(tab);
					return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
				}
				if (args[0] === "pane" && args[1] === "run") {
					const tab = tabs.find(item => item.pane_id === args[2])!;
					const [task, instance] = tab.label.split(":");
					const sessionDir = join(cwd, ".pi", "agent-sessions", task);
					const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
					const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
					atomicJson(readyPath(sessionDir, instance), ready);
					const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
					fsMkdirSync(regDir, { recursive: true });
					atomicJson(join(regDir, `${instance}.json`), ready);
					return ok();
				}
				if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
				if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
				if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
				if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
				if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
					const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
					if (idx >= 0) {
						const [removed] = tabs.splice(idx, 1);
						closedLabels.push(removed!.label);
						if (removed!.label.includes("-s2")) {
							const [task, inst] = removed!.label.split(":");
							markReadyExited(join(cwd, ".pi", "agent-sessions", task!), inst!);
						}
					}
					return ok();
				}
				return ok();
			},
		});
		const run = await service.generate({
			topology: "graph", task: `Force close after ${kind}`, project_cwd: cwd, cleanup: "manual",
			agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
		}, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start();
		await w1.beforeStart();
		if (baseKind === "partial") {
			await w1.complete({ status: "partial", summary: "p1", detail: "d" });
		} else if (baseKind === "unreachable") {
			atomicJson(join(run.session_dir, `${root.instance_id}.error.json`), { error: "Could not connect to the model provider", model_failure_cause: "connection" });
			await w1.shutdown("quit");
			markLeaseExited(cwd, run.session_dir, root.instance_id);
		} else if (baseKind === "timeout") {
			atomicJson(join(run.session_dir, `${root.instance_id}.cancel.json`), {
				version: 1, scope: "node", cause: "task_timeout",
				identity: { run_id: run.task_id, node_id: "build", persona_name: "helper", instance_id: root.instance_id, attempt_id: root.attempt_id },
				reason: "Task duration deadline exceeded", requested_at: new Date().toISOString(), grace_ms: 0, force_close_after: new Date().toISOString(),
			});
			atomicJson(dispositionPath(run.session_dir, root.instance_id), dispositionRecord(
				{ ...root, task_id: run.task_id, attempt_id: root.attempt_id },
				"cancelled",
				"Task duration deadline exceeded",
				[],
				new Date().toISOString(),
			));
			await w1.shutdown("quit");
			markLeaseExited(cwd, run.session_dir, root.instance_id);
		} else {
			await w1.shutdown("quit");
			markLeaseExited(cwd, run.session_dir, root.instance_id);
			rmSync(join(run.session_dir, `${root.instance_id}.result.json`), { force: true });
			rmSync(dispositionPath(run.session_dir, root.instance_id), { force: true });
		}
		markReadyExited(run.session_dir, root.instance_id);
		await service.statusWithCleanup(run.task_id, cwd);
		const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0];
		assert.ok(succ, `${kind}: expected succession record to be created`);
		const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		await service.statusWithCleanup(run.task_id, cwd);

		const cancelOpts = isRunCancel ? { reason: "stop run", grace_ms: 0, cwd } : { agents: ["build"], reason: "stop node", grace_ms: 0, cwd };
		const soft = await service.cancel(run.task_id, cancelOpts);
		assert.deepEqual(soft.cancelled, [], `${kind}: soft cancel must not report cancelled while rung-2 works`);
		assert.equal(soft.cancelling[0]?.instance_id, succ.successor_instance_id, `${kind}: soft cancel must report cancelling for rung-2`);

		const forced = await service.cancel(run.task_id, { ...cancelOpts, force_close: true });
		assert.ok(forced.force_closed.includes("build"), `${kind}: force_close must close rung-2 tab`);
		assert.ok(forced.cancelled.includes("build"), `${kind}: force_close must report cancelled`);
		assert.ok(closedLabels.some(lbl => lbl.endsWith(`:${succ.successor_instance_id}`)), `${kind}: must close rung-2 label`);
		const after = await service.statusWithCleanup(run.task_id, cwd);
		assert.equal(after.agents.find(a => a.node_id === "build")?.execution, "cancelled", `${kind}: status must be cancelled`);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released", `${kind}: ownership released`);
	}
});

test("Round 2 Blocking 2 & Non-blocking 5: late-exiting real process, failed-once tab close, and between-attempts force-close", async t => {
	// Real child process exiting 200ms after closeNode returns.
	const mkSvc = (onClose: (label: string, task: string, inst: string) => void | Promise<void>) => {
		const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-r2-b2-"));
		const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		const obsDir = join(rootDir, "obs");
		fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
		process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
		t.after(() => {
			if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
			else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
			fsRmSync(rootDir, { recursive: true, force: true });
		});
		const cwd = join(rootDir, "project");
		const home = join(rootDir, "home");
		const bin = join(rootDir, "bin");
		const stateDir = join(rootDir, "state");
		const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
		for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
		fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
		writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(cwd, "helper", ["models: m1, m2"]);
		const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
		const closedLabels: string[] = [];
		let seq = 0;
		const service = new BootstrapService({
			extensionDir, stateDir, home, pollMs: 5,
			env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
			exec: async (_cmd, args) => {
				const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
				if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
				if (args[0] === "tab" && args[1] === "create") {
					seq++;
					const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
					tabs.push(tab);
					return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
				}
				if (args[0] === "pane" && args[1] === "run") {
					const tab = tabs.find(item => item.pane_id === args[2])!;
					const [task, instance] = tab.label.split(":");
					const sessionDir = join(cwd, ".pi", "agent-sessions", task);
					const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
					const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
					atomicJson(readyPath(sessionDir, instance), ready);
					const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
					fsMkdirSync(regDir, { recursive: true });
					atomicJson(join(regDir, `${instance}.json`), ready);
					return ok();
				}
				if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
				if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
				if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
				if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
				if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
					const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
					if (idx >= 0) {
						const tab = tabs[idx]!;
						const [task, inst] = tab.label.split(":");
						await onClose(tab.label, task!, inst!);
						tabs.splice(idx, 1);
						closedLabels.push(tab.label);
					}
					return ok();
				}
				return ok();
			},
		});
		return { cwd, service, closedLabels };
	};

	// Late-exiting real child process (200ms after closeNode returns).
	{
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
		t.after(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
		const { cwd, service } = mkSvc((label) => {
			if (label.includes("-s2")) setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 200);
		});
		const run = await service.generate({ topology: "graph", task: "Late exit 200ms", project_cwd: cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		await service.statusWithCleanup(run.task_id, cwd);
		const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		// Point ready.json to the real child PID (no start_time mismatch).
		const rf = readyPath(run.session_dir, succ.successor_instance_id);
		const rd = readJson<Record<string, unknown>>(rf);
		delete rd.start_time;
		atomicJson(rf, { ...rd, pid: child.pid });
		await service.statusWithCleanup(run.task_id, cwd);
		await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd });
		const forced = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", force_close: true, grace_ms: 0, cwd });
		assert.deepEqual(forced.cancelled, ["build"]);
		assert.deepEqual(forced.force_closed, ["build"]);
		const st = await service.statusWithCleanup(run.task_id, cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	}

	// Tab close fails once, retry succeeds -> must NOT latch permanent uncertain/needs_attention.
	{
		let failedOnce = false;
		const { cwd, service } = mkSvc((label, task, inst) => {
			if (!label.includes("-s2")) return;
			if (!failedOnce) { failedOnce = true; throw new Error("herdr socket hiccup"); }
			markReadyExited(join(cwd, ".pi", "agent-sessions", task), inst);
		});
		const run = await service.generate({ topology: "graph", task: "Close fails once", project_cwd: cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		await service.statusWithCleanup(run.task_id, cwd);
		const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		await service.statusWithCleanup(run.task_id, cwd);
		await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd });
		const f1 = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", force_close: true, grace_ms: 0, cwd });
		assert.deepEqual(f1.cancelled, []);
		assert.ok(f1.record_errors?.some(e => e.includes("herdr socket hiccup")));
		await service.statusWithCleanup(run.task_id, cwd);
		const f2 = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", force_close: true, grace_ms: 0, cwd });
		assert.deepEqual(f2.cancelled, ["build"]);
		assert.deepEqual(f2.force_closed, ["build"]);
		const st = await service.statusWithCleanup(run.task_id, cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	}

	// Non-blocking 5: force-close between attempts with root process still alive closes root tab.
	{
		const { cwd, service, closedLabels } = mkSvc(() => {});
		const run = await service.generate({ topology: "graph", task: "Force close between attempts", project_cwd: cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd });
		const forced = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", force_close: true, grace_ms: 0, cwd });
		assert.deepEqual(forced.cancelled, ["build"]);
		assert.deepEqual(forced.force_closed, ["build"]);
		assert.deepEqual(forced.already_completed, []);
		assert.ok(closedLabels.some(lbl => lbl.endsWith(`:${root.instance_id}`)));
	}
});

test("Round 2 Blocking 3 & Non-blocking 6, 7: transient commit errors defer dependents & retry; repaired specs resume; pane_fallback recorded", async t => {
	// Blocking 3: lock timeout, ENOSPC, EDQUOT are transient; corrupt/missing specs are permanent.
	assert.equal(isPermanentLadderCommitError(new Error("Bootstrap run is locked by another process (pid 99). Retry later")), false);
	assert.equal(isPermanentLadderCommitError(Object.assign(new Error("no space"), { code: "ENOSPC" })), false);
	assert.equal(isPermanentLadderCommitError(Object.assign(new Error("quota exceeded"), { code: "EDQUOT" })), false);
	assert.equal(isPermanentLadderCommitError(new SyntaxError("Unexpected token")), true);
	assert.equal(isPermanentLadderCommitError(Object.assign(new Error("missing a1-build.ladder-specs.json"), { code: "ENOENT" })), true);

	// Blocking 3: transient EACCES keeps dependent deferring (ladderCanStillMove === true).
	{
		const f = serviceFixture(t, ["helper", "after"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({
			topology: "graph", task: "Transient error defers dependent", project_cwd: f.cwd, cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "helper", sub_task: "Build" },
				{ node_id: "after", persona: "after", depends_on: ["build"], sub_task: "After" },
			],
		}, model);
		const root = run.pane_manifest.find(e => e.node_id === "build")!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		const specsFile = ladderSpecsPath(run.session_dir, root.instance_id);
		chmodSync(specsFile, 0o000);
		t.after(() => { try { chmodSync(specsFile, 0o644); } catch { /* ignore */ } });
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(ladderCanStillMove(run.session_dir, run.task_id, root.instance_id, run.version), true, "dependents must keep deferring during transient commit error");
		chmodSync(specsFile, 0o644);
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(f.configs.length, 3, "resumes and launches attempt 2 once EACCES clears");
	}

	// Non-blocking 6: repairing damaged ladder-specs.json resumes ladder.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Repair damaged specs", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		const specsFile = ladderSpecsPath(run.session_dir, root.instance_id);
		const originalSpecs = readFileSync(specsFile, "utf8");
		writeFileSync(specsFile, "{broken");
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(ladderEntryNeedsAdvance(run, root), false);
		writeFileSync(specsFile, originalSpecs);
		assert.equal(ladderEntryNeedsAdvance(run, root), true, "repaired specs must allow ladder to resume");
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(f.configs.length, 2, "attempt 2 launches after specs repair");
	}

	// Non-blocking 7: pane fallback after Coms failure updates recovery record to pane_fallback.
	{
		const f = serviceFixture(t, ["helper", "after"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({
			topology: "graph", task: "Pane fallback recovery record", project_cwd: f.cwd, cleanup: "manual", max_total_attempts: 2,
			agents: [
				{ node_id: "build", persona: "helper", sub_task: "Build" },
				{ node_id: "after", persona: "after", depends_on: ["build"], dependency_policy: "allow_partial", sub_task: "After" },
			],
		}, model);
		const build = run.pane_manifest.find(e => e.node_id === "build")!;
		const after = run.pane_manifest.find(e => e.node_id === "after")!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${build.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		const wa = workerFromConfig(t, join(run.session_dir, `${after.instance_id}.config.json`));
		await w1.start(); await wa.start(); await w1.beforeStart();
		await w1.complete({ status: "partial", summary: "p", detail: "d" });
		rmSync(handoffOfferPath(run.session_dir, after.instance_id, build.instance_id), { force: true });
		rmSync(join(run.session_dir, `${build.instance_id}.ladder-final.json`), { force: true });
		await advanceModelLadders(run, {
			dispatcher: () => ({ session_id: "session-dispatcher", endpoint: "", name: "d" }),
			hostForManifest: () => ({ sendWakeUp: async () => ({ outcome: "sent" }) }) as never,
		});
		const rec = readJson<{ retries: Array<{ transport: string }> }>(handoffRecoveryPath(run.session_dir, after.instance_id, build.instance_id));
		assert.equal(rec.retries.at(-1)?.transport, "pane_fallback");
	}

	// Non-blocking 7 covered above; Non-blocking 8 is in the test below.
});

test("Round 2 Non-blocking 8: cancelled ladder after unreachable rungs preserves last_rung_index", async t => {
	const f = serviceFixture(t, ["helper"]);
	writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(f.cwd, "helper", ["models: m1, m2, m1"]);
	const run = await f.service.generate({ topology: "graph", task: "Preserved rung index", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
	await w1.start(); await w1.beforeStart();
	atomicJson(join(run.session_dir, `${root.instance_id}.error.json`), { error: "Could not connect to the model provider", model_failure_cause: "connection" });
	await w1.shutdown("quit");
	markLeaseExited(f.cwd, run.session_dir, root.instance_id);
	markReadyExited(run.session_dir, root.instance_id);
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides("test-provider/strong"));
	await w2.start();
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
	atomicJson(join(run.session_dir, `${succ.successor_instance_id}.error.json`), { error: "Could not connect to the model provider", model_failure_cause: "connection" });
	await w2.shutdown("quit");
	markLeaseExited(f.cwd, run.session_dir, succ.successor_instance_id);
	markReadyExited(run.session_dir, succ.successor_instance_id);
	await f.service.cancel(run.task_id, { agents: ["build"], reason: "stop", cwd: f.cwd });
	await f.service.statusWithCleanup(run.task_id, f.cwd);
	const final = readLadderFinal(run.session_dir, run.task_id, root.instance_id)!;
	assert.equal(final.last_model, "test-provider/strong");
	assert.equal(final.last_rung_index, 1, "cancelled ladder must keep rung index 1 from succession record");
});

test("Round 3 Blocking 1: ladder with two rungs on the same model climbs past both (failing and unreachable)", async t => {
	// Failing: m1:low x1, m1:high x1, m2 with cap 8 must use 3 agents (m1, m1, m2), ending exhausted.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1:low x1, m1:high x1, m2"]);
		const run = await f.service.generate({
			topology: "graph", task: "Shared model failing", project_cwd: f.cwd, cleanup: "manual", max_total_attempts: 8,
			agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
		}, model);
		const root = run.pane_manifest[0]!;
		let prev = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		let inst = root.instance_id;
		const used: string[] = ["test-provider/cheap"];
		await prev.start();
		await prev.beforeStart();
		for (let n = 1; n <= 5; n++) {
			await prev.complete({ status: "failure", summary: `f${n}`, detail: "d" });
			await prev.shutdown("quit");
			markLeaseExited(f.cwd, run.session_dir, inst);
			markReadyExited(run.session_dir, inst);
			await f.service.statusWithCleanup(run.task_id, f.cwd);
			if (readLadderFinal(run.session_dir, run.task_id, root.instance_id)) break;
			const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id).at(-1)!;
			used.push(succ.successor_model!);
			prev = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
			inst = succ.successor_instance_id;
			await prev.start();
			await prev.beforeStart(successionWake(run.session_dir, run.token, succ.predecessor_instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		}
		assert.deepEqual(used, ["test-provider/cheap", "test-provider/cheap", "test-provider/strong"]);
		const final = readLadderFinal(run.session_dir, run.task_id, root.instance_id)!;
		assert.equal(final.final_outcome, "failure");
		assert.equal(final.last_attempt, 3);
		assert.equal(final.last_model, "test-provider/strong");
		assert.equal(final.last_rung_index, 2);
	}
	// Unreachable: m1:low x1, m1:high x1 with cap 8 must stop after 2 agents (not 8).
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" } } });
		writePersona(f.cwd, "helper", ["models: m1:low x1, m1:high x1"]);
		const run = await f.service.generate({
			topology: "graph", task: "Shared model unreachable", project_cwd: f.cwd, cleanup: "manual", max_total_attempts: 8,
			agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
		}, model);
		const root = run.pane_manifest[0]!;
		let prev = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		let inst = root.instance_id;
		let count = 1;
		await prev.start();
		await prev.beforeStart();
		for (; count <= 5; count++) {
			await prev.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
			await prev.hooks.get("agent_settled")!({ aborted: false });
			await prev.shutdown("quit");
			markLeaseExited(f.cwd, run.session_dir, inst);
			markReadyExited(run.session_dir, inst);
			await f.service.statusWithCleanup(run.task_id, f.cwd);
			if (readLadderFinal(run.session_dir, run.task_id, root.instance_id)) break;
			const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id).at(-1)!;
			prev = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
			inst = succ.successor_instance_id;
			await prev.start();
			await prev.beforeStart(successionWake(run.session_dir, run.token, succ.predecessor_instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		}
		assert.equal(count, 2);
		const final = readLadderFinal(run.session_dir, run.task_id, root.instance_id)!;
		assert.equal(final.final_outcome, "failure");
		assert.equal(final.ended_unreachable, true);
		assert.equal(final.last_attempt, 2);
		assert.equal(final.last_rung_index, 1);
	}
});

test("Round 3 Non-blocking 2, 3, 4, 6, 7: needs_attention preserved, single-node force-close finalizes cancelled, uncertain retries prev close, non-regular specs permanent, just-succeeded ladder not cancelled", async t => {
	// Non-blocking 2: rung-2's own needs_attention disposition is not overwritten by force_close.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Preserve r2 needs_attention", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		atomicJson(dispositionPath(run.session_dir, succ.successor_instance_id), dispositionRecord(
			{ ...root, task_id: run.task_id, instance_id: succ.successor_instance_id, attempt_id: succ.successor_attempt_id },
			"needs_attention",
			"Write scope could not be verified",
			[],
			new Date().toISOString(),
		));
		f.onTabClose.set(succ.tab_id!, async () => { markReadyExited(run.session_dir, succ.successor_instance_id); });
		await f.service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd: f.cwd });
		await f.service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, force_close: true, cwd: f.cwd });
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		assert.match(st.agents.find(a => a.node_id === "build")?.execution_reason ?? "", /Write scope could not be verified/);
	}

	// Non-blocking 3: single ladder node force-closed between attempts finalizes cancelled and releases ownership.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Single node force close", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, async () => { markReadyExited(run.session_dir, root.instance_id); });
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd: f.cwd });
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, force_close: true, cwd: f.cwd });
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled");
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	}

	// Non-blocking 4: uncertain succession (no rung-2 handle) retries closing previous agent on force_close.
	{
		const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-r3-nb4-"));
		const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		const obsDir = join(rootDir, "obs");
		fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
		process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
		t.after(() => {
			if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
			else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
			fsRmSync(rootDir, { recursive: true, force: true });
		});
		const cwd = join(rootDir, "project");
		const home = join(rootDir, "home");
		const bin = join(rootDir, "bin");
		const stateDir = join(rootDir, "state");
		const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
		for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
		fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
		writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(cwd, "helper", ["models: m1 x2, m2"]);
		const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
		let seq = 0;
		let tries = 0;
		let allowClose = false;
		const service = new BootstrapService({
			extensionDir, stateDir, home, pollMs: 5,
			env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
			exec: async (_cmd, args) => {
				const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
				if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
				if (args[0] === "tab" && args[1] === "create") {
					seq++;
					const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
					tabs.push(tab);
					return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
				}
				if (args[0] === "pane" && args[1] === "run") {
					const tab = tabs.find(item => item.pane_id === args[2])!;
					const [task, instance] = tab.label.split(":");
					const sessionDir = join(cwd, ".pi", "agent-sessions", task);
					const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
					const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
					atomicJson(readyPath(sessionDir, instance), ready);
					const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
					fsMkdirSync(regDir, { recursive: true });
					atomicJson(join(regDir, `${instance}.json`), ready);
					return ok();
				}
				if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
				if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
				if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
				if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
				if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
					const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
					if (idx >= 0) {
						tries++;
						if (!allowClose) return { code: 1, stdout: "", stderr: "refused" };
						tabs.splice(idx, 1);
					}
					return ok();
				}
				return ok();
			},
		});
		const run = await service.generate({ topology: "graph", task: "Uncertain force close retries prev", project_cwd: cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
		await service.statusWithCleanup(run.task_id, cwd);
		assert.equal(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]?.phase, "uncertain");
		allowClose = true;
		await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd });
		const forced = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, force_close: true, cwd });
		assert.equal(tries, 2, "force_close must retry closing the previous agent tab");
		assert.deepEqual(forced.cancelled, [], "uncertain node must not falsely report cancelled");
		assert.ok(forced.force_closed.includes("build"));
		const st = await service.statusWithCleanup(run.task_id, cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");
	}

	// Non-blocking 6: directory or symlinked ladder-specs.json is permanent (dependents stop deferring).
	for (const kind of ["directory", "symlink"] as const) {
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: `Non-regular specs ${kind}`, project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		const specsFile = ladderSpecsPath(run.session_dir, root.instance_id);
		if (kind === "directory") {
			rmSync(specsFile);
			mkdirSync(specsFile);
		} else {
			const real = `${specsFile}.real`;
			renameSync(specsFile, real);
			symlinkSync(real, specsFile);
		}
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(readLadderCommitError(run.session_dir, run.task_id, root.instance_id)?.permanent, true, `${kind} specs must be permanent`);
		assert.equal(ladderCanStillMove(run.session_dir, run.task_id, root.instance_id, run.version), false, `${kind} specs must stop dependents deferring`);
	}

	// Non-blocking 7: cancel just after rung 2 saved success (before ladder-final.json) reports already_completed and does not close tab.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Just succeeded cancel", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, () => w1.shutdown("quit"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		markReadyExited(run.session_dir, root.instance_id);
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
		let closed = 0;
		f.onTabClose.set(succ.tab_id!, async () => { closed++; markReadyExited(run.session_dir, succ.successor_instance_id); });
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		await w2.complete({ status: "success", summary: "won", detail: "d" });
		rmSync(join(run.session_dir, `${root.instance_id}.ladder-final.json`), { force: true });
		const soft = await f.service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd: f.cwd });
		assert.deepEqual(soft.cancelled, []);
		assert.deepEqual(soft.already_completed, ["build"]);
		assert.equal(closed, 0);
	}
});

test("Round 4 Blocking 1: cancelled ladder closed via force-close or cleanup ends cancelled and terminal (incl. commit error)", async t => {
	// Working single ladder node: cancel + force_close -> cancelled, terminal, released.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Working force close", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		f.onTabClose.set(root.tab_id!, async () => { await w1.shutdown("quit"); markLeaseExited(f.cwd, run.session_dir, root.instance_id); markReadyExited(run.session_dir, root.instance_id); });
		await w1.start(); await w1.beforeStart();
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd: f.cwd });
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, force_close: true, cwd: f.cwd });
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled");
		assert.equal(st.outcome.state, "cancelled");
		assert.equal(st.outcome.terminal, true);
		assert.deepEqual(st.worker_errors, []);
	}
	// Crash, failure, unreachable, timeout: cancel + cleanup without status call in between -> cancelled, terminal, released.
	for (const kind of ["crash", "failure", "unreachable", "timeout"] as const) {
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: `Cancel cleanup ${kind}`, project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart();
		if (kind === "failure") {
			await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
			await w1.shutdown("quit");
		} else if (kind === "unreachable") {
			await w1.hooks.get("agent_end")!({ messages: [{ role: "assistant", stopReason: "error", errorMessage: "Connection error.: connect ECONNREFUSED 127.0.0.1:1234" }] });
			await w1.hooks.get("agent_settled")!({ aborted: false });
			await w1.shutdown("quit");
		} else if (kind === "timeout") {
			await w1.shutdown("reload");
			atomicJson(join(run.session_dir, `${root.instance_id}.cancel.json`), {
				version: 1, scope: "node", cause: "task_timeout",
				identity: { run_id: run.task_id, node_id: "build", persona_name: "helper", instance_id: root.instance_id, attempt_id: root.attempt_id },
				reason: "Task duration deadline exceeded", requested_at: new Date().toISOString(), grace_ms: 0, force_close_after: new Date().toISOString(),
			});
			atomicJson(dispositionPath(run.session_dir, root.instance_id), dispositionRecord(
				{ ...root, task_id: run.task_id, attempt_id: root.attempt_id },
				"cancelled", "Task duration deadline exceeded", [], new Date().toISOString(),
			));
		} else {
			await w1.shutdown("reload");
		}
		markLeaseExited(f.cwd, run.session_dir, root.instance_id);
		markReadyExited(run.session_dir, root.instance_id);
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd: f.cwd });
		await f.service.cleanup(run.task_id, undefined, false, f.cwd);
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled", `${kind}: execution`);
		assert.equal(st.outcome.state, "cancelled", `${kind}: outcome`);
		assert.equal(st.outcome.terminal, true, `${kind}: terminal`);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released", `${kind}: ownership`);
	}
	// Saved commit error: damaged specs, status records error, cancel, cleanup -> cancelled, terminal, released.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({ topology: "graph", task: "Commit error cancel cleanup", project_cwd: f.cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
		await w1.shutdown("quit");
		markLeaseExited(f.cwd, run.session_dir, root.instance_id);
		markReadyExited(run.session_dir, root.instance_id);
		writeFileSync(ladderSpecsPath(run.session_dir, root.instance_id), "{");
		await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.ok(readLadderCommitError(run.session_dir, run.task_id, root.instance_id));
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd: f.cwd });
		await f.service.cleanup(run.task_id, undefined, false, f.cwd);
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled");
		assert.equal(st.outcome.state, "cancelled");
		assert.equal(st.outcome.terminal, true);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	}
});

test("Round 4 Non-blocking 2 & 5: refused close between attempts stays retryable with holds kept; finalizeCancelledLadderEntry guards write scope & uncertain", async t => {
	// Non-blocking 2: refused close between attempts keeps ownership admitted and no final record; retry succeeds.
	{
		const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-r4-nb2-"));
		const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		const obsDir = join(rootDir, "obs");
		fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
		process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
		t.after(() => {
			if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
			else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
			fsRmSync(rootDir, { recursive: true, force: true });
		});
		const cwd = join(rootDir, "project");
		const home = join(rootDir, "home");
		const bin = join(rootDir, "bin");
		const stateDir = join(rootDir, "state");
		const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
		for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
		fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
		writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(cwd, "helper", ["models: m1 x2, m2"]);
		writePersona(cwd, "plain", ["model: test-provider/cheap"]);
		const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
		let seq = 0;
		let allowClose = false;
		let closeAttempts = 0;
		const service = new BootstrapService({
			extensionDir, stateDir, home, pollMs: 5,
			env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
			exec: async (_cmd, args) => {
				const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
				if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
				if (args[0] === "tab" && args[1] === "create") {
					seq++;
					const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
					tabs.push(tab);
					return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
				}
				if (args[0] === "pane" && args[1] === "run") {
					const tab = tabs.find(item => item.pane_id === args[2])!;
					const [task, instance] = tab.label.split(":");
					const sessionDir = join(cwd, ".pi", "agent-sessions", task);
					const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
					const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
					atomicJson(readyPath(sessionDir, instance), ready);
					const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
					fsMkdirSync(regDir, { recursive: true });
					atomicJson(join(regDir, `${instance}.json`), ready);
					return ok();
				}
				if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
				if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
				if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
				if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
				if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
					const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
					if (idx >= 0) {
						closeAttempts++;
						if (!allowClose) return { code: 1, stdout: "", stderr: "refused" };
						tabs.splice(idx, 1);
					}
					return ok();
				}
				return ok();
			},
		});
		const run = await service.generate({
			topology: "graph", task: "Refused close retry", project_cwd: cwd, cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" },
				{ node_id: "other", persona: "plain", sub_task: "Other" },
			],
		}, model);
		const root = run.pane_manifest.find(e => e.node_id === "build")!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
		await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd });
		const f1 = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, force_close: true, cwd });
		assert.deepEqual(f1.force_closed, []);
		assert.equal(closeAttempts, 1);
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined, "refused close must not finalize ladder");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted", "refused close must keep ownership held");
		allowClose = true;
		const f2 = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, force_close: true, cwd });
		assert.equal(closeAttempts, 2, "retry must close the refused tab");
		assert.deepEqual(f2.force_closed, ["build"]);
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	}
	// Non-blocking 5: finalizeCancelledLadderEntry refuses to finalize blocking write scope violations or uncertain successions.
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, {
			writeScope: { mode: "blocking" },
			modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } },
		});
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		mkdirSync(join(f.cwd, "src"), { recursive: true });
		mkdirSync(join(f.cwd, "other"), { recursive: true });
		writeFileSync(join(f.cwd, "other", "x.txt"), "before\n");
		const run = await f.service.generate({
			topology: "graph", task: "Guard write scope", project_cwd: f.cwd, cleanup: "manual",
			agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
		}, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart();
		writeFileSync(join(f.cwd, "other", "x.txt"), "after\n");
		await w1.complete({ status: "success", summary: "done", detail: "bad scope" });
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd: f.cwd });
		await f.service.cancel(run.task_id, { reason: "stop", grace_ms: 0, force_close: true, cwd: f.cwd });
		assert.equal(finalizeCancelledLadderEntry(run, root), false, "must refuse to finalize write scope violation");
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");
		const st = await f.service.statusWithCleanup(run.task_id, f.cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
	}
	{
		const f = serviceFixture(t, ["helper"]);
		writeProjectConfig(f.cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(f.cwd, "helper", ["models: m1 x2, m2"]);
		const run = await f.service.generate({
			topology: "graph", task: "Guard uncertain", project_cwd: f.cwd, cleanup: "manual",
			agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
		}, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "f", detail: "d" });
		commitNodeSuccession({
			dir: run.session_dir, run_id: run.task_id, node_id: "build", root_instance_id: root.instance_id, sequence: 1,
			predecessor_instance_id: root.instance_id, predecessor_attempt_id: root.attempt_id, predecessor_persona: "helper",
			successor_instance_id: `${root.instance_id}-s2`, successor_attempt_id: `${root.instance_id}-s2.2`,
			successor_persona: "helper", successor_model: "test-provider/cheap", trigger_reason: "f",
		});
		updateNodeSuccession(run.session_dir, run.task_id, root.instance_id, 1, () => ({ phase: "uncertain", error: "still alive" }));
		atomicJson(join(run.session_dir, `${root.instance_id}.cancel.json`), {
			version: 1, scope: "node", cause: "operator",
			identity: { run_id: run.task_id, node_id: "build", persona_name: "helper", instance_id: root.instance_id, attempt_id: root.attempt_id },
			reason: "stop", requested_at: new Date().toISOString(), grace_ms: 0, force_close_after: new Date().toISOString(),
		});
		assert.equal(finalizeCancelledLadderEntry(run, root), false, "must refuse to finalize uncertain succession");
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");
	}
});

test("Round 5 Blocking 1: cancel then cleanup keeps write paths held while rung-2 is alive and finalizes cleanly on late exit", async t => {
	const mkSvc = (onClose: (label: string, task: string, inst: string) => void | Promise<void>) => {
		const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-r5-b1-"));
		const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		const obsDir = join(rootDir, "obs");
		fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
		process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
		t.after(() => {
			if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
			else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
			fsRmSync(rootDir, { recursive: true, force: true });
		});
		const cwd = join(rootDir, "project");
		const home = join(rootDir, "home");
		const bin = join(rootDir, "bin");
		const stateDir = join(rootDir, "state");
		const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
		for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
		fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
		writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(cwd, "helper", ["models: m1 x2, m2"]);
		const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
		let seq = 0;
		const service = new BootstrapService({
			extensionDir, stateDir, home, pollMs: 5,
			env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
			exec: async (_cmd, args) => {
				const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
				if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
				if (args[0] === "tab" && args[1] === "create") {
					seq++;
					const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
					tabs.push(tab);
					return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
				}
				if (args[0] === "pane" && args[1] === "run") {
					const tab = tabs.find(item => item.pane_id === args[2])!;
					const [task, instance] = tab.label.split(":");
					const sessionDir = join(cwd, ".pi", "agent-sessions", task);
					const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
					const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
					atomicJson(readyPath(sessionDir, instance), ready);
					const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
					fsMkdirSync(regDir, { recursive: true });
					atomicJson(join(regDir, `${instance}.json`), ready);
					return ok();
				}
				if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
				if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
				if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
				if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
				if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
					const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
					if (idx >= 0) {
						const tab = tabs[idx]!;
						const [task, inst] = tab.label.split(":");
						await onClose(tab.label, task!, inst!);
						tabs.splice(idx, 1);
					}
					return ok();
				}
				return ok();
			},
		});
		return { cwd, service };
	};

	const spawnAlive = () => {
		const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
		t.after(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
		return child;
	};

	const attachChildPid = (sessionDir: string, instanceId: string, pid: number) => {
		const rf = readyPath(sessionDir, instanceId);
		const rd = readJson<Record<string, unknown>>(rf);
		delete rd.start_time;
		atomicJson(rf, { ...rd, pid });
	};

	// Refused tab close while rung 2 is alive (node and run cleanup).
	for (const scope of ["node", "run"] as const) {
		const child = spawnAlive();
		const { cwd, service } = mkSvc(label => {
			if (label.includes("-s2")) throw new Error("refused");
		});
		const run = await service.generate({ topology: "graph", task: `R5 refused ${scope}`, project_cwd: cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
		await w1.shutdown("quit");
		markLeaseExited(cwd, run.session_dir, root.instance_id);
		markReadyExited(run.session_dir, root.instance_id);
		await service.statusWithCleanup(run.task_id, cwd);
		const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		attachChildPid(run.session_dir, succ.successor_instance_id, child.pid!);
		await service.statusWithCleanup(run.task_id, cwd);
		await service.cancel(run.task_id, { ...(scope === "node" ? { agents: ["build"] } : {}), reason: "stop", grace_ms: 0, cwd });
		await service.cleanup(run.task_id, undefined, false, cwd, undefined, scope === "node" ? ["build"] : undefined);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted", `refused ${scope}: write paths must stay held while rung-2 is alive`);
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined, `refused ${scope}: must not write ladder-final.json while rung-2 is alive`);
	}

	// Late exit (300ms after tab close) while rung 2 is alive (node and run cleanup).
	for (const scope of ["node", "run"] as const) {
		const child = spawnAlive();
		const { cwd, service } = mkSvc(label => {
			if (label.includes("-s2")) setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 300);
		});
		const run = await service.generate({ topology: "graph", task: `R5 late exit ${scope}`, project_cwd: cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
		const root = run.pane_manifest[0]!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
		await w1.shutdown("quit");
		markLeaseExited(cwd, run.session_dir, root.instance_id);
		markReadyExited(run.session_dir, root.instance_id);
		await service.statusWithCleanup(run.task_id, cwd);
		const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
		const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
		await w2.start();
		await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
		attachChildPid(run.session_dir, succ.successor_instance_id, child.pid!);
		await service.statusWithCleanup(run.task_id, cwd);
		await service.cancel(run.task_id, { ...(scope === "node" ? { agents: ["build"] } : {}), reason: "stop", grace_ms: 0, cwd });
		await service.cleanup(run.task_id, undefined, false, cwd, undefined, scope === "node" ? ["build"] : undefined);
		const final = readLadderFinal(run.session_dir, run.task_id, root.instance_id);
		assert.equal(final?.final_outcome, "cancelled", `late exit ${scope}: must finalize cancelled`);
		assert.equal(final?.last_instance_id, succ.successor_instance_id, `late exit ${scope}: must record rung 2 as last_instance_id`);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released", `late exit ${scope}: ownership released`);
		const st = await service.statusWithCleanup(run.task_id, cwd);
		assert.equal(st.agents.find(a => a.node_id === "build")?.execution, "cancelled", `late exit ${scope}: not stuck at needs_attention`);
		if (scope === "run") {
			assert.equal(st.outcome.state, "cancelled", "late exit run: outcome cancelled");
			assert.equal(st.outcome.terminal, true, "late exit run: outcome terminal");
		}
	}
});

test("refused force-close of the only ladder node shows needs_attention with close error until retried (BUG-47)", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-bug47-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1 x2, m2"]);
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	let allowClose = false;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
				const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
				if (idx >= 0) {
					if (!allowClose) return { code: 1, stdout: "", stderr: "tab close refused by host" };
					tabs.splice(idx, 1);
				}
				return ok();
			}
			return ok();
		},
	});
	const run = await service.generate({
		topology: "graph", task: "Single node refused force-close", project_cwd: cwd, cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "attempt 1 fail", detail: "d" });
	await service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd });
	const f1 = await service.cancel(run.task_id, { reason: "stop", grace_ms: 0, force_close: true, cwd });
	assert.deepEqual(f1.force_closed, []);
	assert.equal(f1.cleanup_errors.length, 1);
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");
	const stRefused = await service.statusWithCleanup(run.task_id, cwd);
	const buildRefused = stRefused.agents.find(a => a.node_id === "build")!;
	assert.equal(buildRefused.execution, "needs_attention", "must not report failed while tab is open after refused force-close");
	assert.match(buildRefused.error ?? "", /tab close refused by host/);
	assert.match(buildRefused.execution_reason ?? "", /tab close refused by host/);
	assert.equal(stRefused.outcome.state, "needs_attention");
	assert.equal(stRefused.outcome.terminal, false);
	assert.ok(stRefused.worker_errors.some(err => err.includes("tab close refused by host")));

	allowClose = true;
	const f2 = await service.cancel(run.task_id, { reason: "stop", grace_ms: 0, force_close: true, cwd });
	assert.deepEqual(f2.force_closed, ["build"]);
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
	const stDone = await service.statusWithCleanup(run.task_id, cwd);
	assert.equal(stDone.agents.find(a => a.node_id === "build")?.execution, "cancelled");
	assert.equal(stDone.outcome.state, "cancelled");
	assert.equal(stDone.outcome.terminal, true);
});

test("refused force-close on attempt 2 persists close error without latching uncertain, survives subset cleanup of another node, and clears on retry (BUG-47, BUG-194)", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-bug47-r2-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1 x2, m2"]);
	writePersona(cwd, "plain", ["model: test-provider/cheap"]);
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	let allowSuccClose = false;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
				const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
				if (idx >= 0) {
					const tab = tabs[idx]!;
					if (tab.label.includes("-s2") && !allowSuccClose) return { code: 1, stdout: "", stderr: "successor close refused by host" };
					tabs.splice(idx, 1);
				}
				return ok();
			}
			return ok();
		},
	});
	const run = await service.generate({
		topology: "graph", task: "Attempt 2 refused force-close + subset cleanup", project_cwd: cwd, cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" },
			{ node_id: "third", persona: "helper", write_paths: ["lib/**"], sub_task: "Third" },
			{ node_id: "other", persona: "plain", sub_task: "Other" },
		],
	}, model);
	const root = run.pane_manifest.find(e => e.node_id === "build")!;
	const third = run.pane_manifest.find(e => e.node_id === "third")!;
	const other = run.pane_manifest.find(e => e.node_id === "other")!;
	const wOther = workerFromConfig(t, join(run.session_dir, `${other.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await wOther.start(); await wOther.beforeStart(); await wOther.complete({ status: "success", summary: "other done", detail: "ok" });
	await wOther.shutdown("quit");
	markReadyExited(run.session_dir, other.instance_id);

	// Attempt 1 fails -> launches attempt 2 (closing root entry's tab).
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "attempt 1 fail", detail: "d" });
	await w1.shutdown("quit");
	markLeaseExited(cwd, run.session_dir, root.instance_id);
	markReadyExited(run.session_dir, root.instance_id);
	await service.statusWithCleanup(run.task_id, cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;

	// Attempt 2 fails and exits while its tab stays open.
	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
	await w2.start();
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
	await w2.complete({ status: "failure", summary: "attempt 2 fail", detail: "d" });
	await w2.shutdown("quit");
	markLeaseExited(cwd, run.session_dir, succ.successor_instance_id);
	markReadyExited(run.session_dir, succ.successor_instance_id);

	// Cancel and refuse force-close on attempt 2 (root entry is already closed).
	await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd });
	const f1 = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, force_close: true, cwd });
	assert.deepEqual(f1.force_closed, []);
	assert.ok(f1.cleanup_errors.some(err => err.includes("successor close refused by host")));
	assert.equal(f1.manifest.status, "applied", "refused successor close must leave run applied");
	assert.notEqual(readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!.phase, "uncertain", "refused close must not latch succession uncertain");
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");

	const stRefused = await service.statusWithCleanup(run.task_id, cwd);
	const buildRefused = stRefused.agents.find(a => a.node_id === "build")!;
	assert.equal(buildRefused.execution, "needs_attention");
	assert.match(buildRefused.error ?? "", /successor close refused by host/);
	assert.equal(stRefused.outcome.state, "needs_attention");
	assert.equal(stRefused.outcome.terminal, false);
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined, "statusWithCleanup must not finalize while close error is open");

	// Subset cleanup of ONLY `other` must NOT wipe `build`'s refused-close error AND must leave run status applied (BUG-194).
	const cOther = await service.cleanup(run.task_id, undefined, false, cwd, undefined, ["other"]);
	assert.equal(cOther.status, "applied", "successful subset close must keep run applied so other ladders can still advance");
	assert.equal(cOther.phase, "partially-cleaned");
	assert.ok(cOther.cleanup_errors?.some(err => err.includes("successor close refused by host")));
	assert.equal(cOther.pane_manifest.find(e => e.node_id === "other")?.status, "closed");
	const stAfterOther = await service.statusWithCleanup(run.task_id, cwd);
	const buildAfterOther = stAfterOther.agents.find(a => a.node_id === "build")!;
	assert.equal(buildAfterOther.execution, "needs_attention");
	assert.match(buildAfterOther.error ?? "", /successor close refused by host/);
	assert.equal(stAfterOther.outcome.state, "needs_attention");
	assert.equal(stAfterOther.outcome.terminal, false);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");

	// Successful retry of force-close clears the close error, keeps run applied, and finalizes `build` cancelled.
	allowSuccClose = true;
	const f2 = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, force_close: true, cwd });
	assert.deepEqual(f2.force_closed, ["build"]);
	assert.deepEqual(f2.cleanup_errors, []);
	assert.equal(f2.manifest.status, "applied");
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");

	// Unrelated ladder `third` must still advance after `other` was closed and `build` was retried.
	const wThird = workerFromConfig(t, join(run.session_dir, `${third.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await wThird.start(); await wThird.beforeStart(); await wThird.complete({ status: "failure", summary: "third fail", detail: "d" });
	await wThird.shutdown("quit");
	markLeaseExited(cwd, run.session_dir, third.instance_id);
	markReadyExited(run.session_dir, third.instance_id);
	const stThird = await service.statusWithCleanup(run.task_id, cwd);
	assert.equal(stThird.agents.find(a => a.node_id === "build")?.execution, "cancelled");
	assert.equal(readNodeSuccessions(run.session_dir, run.task_id, third.instance_id).length, 1, "unrelated ladder must advance to attempt 2");
});

test("cleanup whose tab close is refused does not finalize a cancelled ladder or release its hold (BUG-196)", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-bug196-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1 x2, m2"]);
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	let allowSuccClose = false;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
				const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
				if (idx >= 0) {
					const tab = tabs[idx]!;
					if (tab.label.includes("-s2") && !allowSuccClose) return { code: 1, stdout: "", stderr: "tab close refused during cleanup" };
					tabs.splice(idx, 1);
				}
				return ok();
			}
			return ok();
		},
	});
	const run = await service.generate({
		topology: "graph", task: "Cleanup refused close", project_cwd: cwd, cleanup: "manual",
		agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }],
	}, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "attempt 1 fail", detail: "d" });
	await w1.shutdown("quit");
	markLeaseExited(cwd, run.session_dir, root.instance_id);
	markReadyExited(run.session_dir, root.instance_id);
	await service.statusWithCleanup(run.task_id, cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;

	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
	await w2.start();
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
	await w2.complete({ status: "failure", summary: "attempt 2 fail", detail: "d" });
	await w2.shutdown("quit");
	markLeaseExited(cwd, run.session_dir, succ.successor_instance_id);
	markReadyExited(run.session_dir, succ.successor_instance_id);

	await service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd });
	const c1 = await service.cleanup(run.task_id, undefined, false, cwd);
	assert.equal(c1.status, "error");
	assert.ok(c1.cleanup_errors?.some(err => err.includes("tab close refused during cleanup")));
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined, "refused cleanup close must not finalize ladder");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted", "refused cleanup close must keep ownership held");
	const stRefused = service.statusWithCleanup(run.task_id, cwd);
	assert.equal(stRefused.agents.find(a => a.node_id === "build")?.execution, "needs_attention");
	assert.equal(stRefused.outcome.terminal, false);

	allowSuccClose = true;
	const c2 = await service.cleanup(run.task_id, undefined, false, cwd);
	assert.equal(c2.status, "cleaned");
	assert.deepEqual(c2.cleanup_errors, []);
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id)?.final_outcome, "cancelled");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	const stDone = service.statusWithCleanup(run.task_id, cwd);
	assert.equal(stDone.agents.find(a => a.node_id === "build")?.execution, "cancelled");
	assert.equal(stDone.outcome.state, "cancelled");
	assert.equal(stDone.outcome.terminal, true);
});

test("second cleanup finalizes closed ladder entry after a slow successor exits (>1s after first cleanup) (BUG-50)", async t => {
	const rootDir = mkdtempSync(join(tmpdir(), "bootstrap-bug50-"));
	const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
	const obsDir = join(rootDir, "obs");
	fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
	process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
	t.after(() => {
		if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
		fsRmSync(rootDir, { recursive: true, force: true });
	});
	const cwd = join(rootDir, "project");
	const home = join(rootDir, "home");
	const bin = join(rootDir, "bin");
	const stateDir = join(rootDir, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
	fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
	writePersona(cwd, "helper", ["models: m1 x2, m2"]);
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	const service = new BootstrapService({
		extensionDir, stateDir, home, pollMs: 5,
		env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
		exec: async (_cmd, args) => {
			const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(cwd, ".pi", "agent-sessions", task);
				const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
				atomicJson(readyPath(sessionDir, instance), ready);
				const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				fsMkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok();
			}
			if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
			if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
			if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
			if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
			if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
				const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
				if (idx >= 0) tabs.splice(idx, 1);
				return ok();
			}
			return ok();
		},
	});
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
	t.after(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
	const run = await service.generate({ topology: "graph", task: "Slow agent cleanup", project_cwd: cwd, cleanup: "manual", agents: [{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" }] }, model);
	const root = run.pane_manifest[0]!;
	const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
	await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "a fail", detail: "d" });
	await w1.shutdown("quit");
	markLeaseExited(cwd, run.session_dir, root.instance_id);
	markReadyExited(run.session_dir, root.instance_id);
	await service.statusWithCleanup(run.task_id, cwd);
	const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
	const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
	await w2.start();
	await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_instance_id, succ.successor_attempt_id, succ));
	const rf = readyPath(run.session_dir, succ.successor_instance_id);
	const rd = readJson<Record<string, unknown>>(rf);
	delete rd.start_time;
	atomicJson(rf, { ...rd, pid: child.pid! });
	await service.statusWithCleanup(run.task_id, cwd);
	await service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd });

	// First cleanup finishes while rung-2 is still alive past the 1s wait: run is cleaned, hold stays kept, no final record yet.
	const c1 = await service.cleanup(run.task_id, undefined, false, cwd);
	assert.equal(c1.status, "cleaned");
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined);

	// A second cleanup while rung-2 is still alive must still keep the hold and leave ladder unfinalized.
	await service.cleanup(run.task_id, undefined, false, cwd);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted");
	assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined);

	// Once the slow agent exits, the run is stuck at needs_attention until the second cleanup finalizes it.
	const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
	child.kill("SIGKILL");
	await exited;
	assert.equal(service.statusWithCleanup(run.task_id, cwd).outcome.state, "needs_attention");
	await service.cleanup(run.task_id, undefined, false, cwd);
	const final = readLadderFinal(run.session_dir, run.task_id, root.instance_id);
	assert.equal(final?.final_outcome, "cancelled");
	assert.equal(final?.last_instance_id, succ.successor_instance_id);
	assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "released");
	const stDone = await service.statusWithCleanup(run.task_id, cwd);
	assert.equal(stDone.agents.find(a => a.node_id === "build")?.execution, "cancelled");
	assert.equal(stDone.outcome.state, "cancelled");
	assert.equal(stDone.outcome.terminal, true);
});

test("reviewer-only cleanup in a fallback loop preserves refused builder close errors for first and replacement agents", async t => {
	for (const which of ["first", "replacement"] as const) {
		const rootDir = mkdtempSync(join(tmpdir(), `bootstrap-fb-close-${which}-`));
		const prevObs = process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
		const obsDir = join(rootDir, "obs");
		fsMkdirSync(obsDir, { recursive: true, mode: 0o700 });
		process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = obsDir;
		t.after(() => {
			if (prevObs === undefined) delete process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR;
			else process.env.PI_BOOTSTRAP_TEST_CHECKOUT_OBSERVATION_DIR = prevObs;
			fsRmSync(rootDir, { recursive: true, force: true });
		});
		const cwd = join(rootDir, "project");
		const home = join(rootDir, "home");
		const bin = join(rootDir, "bin");
		const stateDir = join(rootDir, "state");
		const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
		for (const d of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), bin]) fsMkdirSync(d, { recursive: true });
		fsWriteFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		fsWriteFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
		writeProjectConfig(cwd, { modelAliases: { m1: { model: "test-provider/cheap" }, m2: { model: "test-provider/strong" } } });
		writePersona(cwd, "helper", ["models: m1 x2, m2"]);
		writePersona(cwd, "reviewer", ["model: test-provider/rev"]);
		writePersona(cwd, "fb", ["model: test-provider/strong"]);
		const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
		let seq = 0;
		const closeErrText = `builder close refused (${which})`;
		const service = new BootstrapService({
			extensionDir, stateDir, home, pollMs: 5,
			env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller" },
			exec: async (_cmd, args) => {
				const ok = (v: unknown = "") => ({ code: 0, stdout: typeof v === "string" ? v : JSON.stringify({ result: v }), stderr: "" });
				if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
				if (args[0] === "tab" && args[1] === "create") {
					seq++;
					const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
					tabs.push(tab);
					return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
				}
				if (args[0] === "pane" && args[1] === "run") {
					const tab = tabs.find(item => item.pane_id === args[2])!;
					const [task, instance] = tab.label.split(":");
					const sessionDir = join(cwd, ".pi", "agent-sessions", task);
					const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
					const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model, steering: 1 };
					atomicJson(readyPath(sessionDir, instance), ready);
					const regDir = join(config.coms_dir, "projects", config.coms_project, "agents");
					fsMkdirSync(regDir, { recursive: true });
					atomicJson(join(regDir, `${instance}.json`), ready);
					return ok();
				}
				if (args[0] === "api" && args[1] === "snapshot") return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs });
				if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
				if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
				if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
				if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
					const idx = tabs.findIndex(tab => tab.tab_id === args[2] || tab.pane_id === args[2]);
					if (idx >= 0) {
						const tab = tabs[idx]!;
						const refuse = which === "first"
							? tab.label.includes("-build") && !tab.label.includes("-s2")
							: tab.label.includes("-s2");
						if (refuse) return { code: 1, stdout: "", stderr: closeErrText };
						tabs.splice(idx, 1);
					}
					return ok();
				}
				return ok();
			},
		});
		const run = await service.generate({
			topology: "graph", task: `Fallback loop reviewer cleanup (${which})`, project_cwd: cwd, cleanup: "manual",
			agents: [
				{ node_id: "build", persona: "helper", write_paths: ["src/**"], sub_task: "Build" },
				{
					node_id: "review", persona: "reviewer", depends_on: ["build"], sub_task: "Review",
					decision: {
						structured_review: true, field: "verdict", approve: "approve", reject: "changes_requested",
						on_reject: "build", fallback: { persona: "fb" },
					},
				},
			],
		}, model);
		const root = run.pane_manifest.find(e => e.node_id === "build")!;
		const w1 = workerFromConfig(t, join(run.session_dir, `${root.instance_id}.config.json`), makeModelOverrides("test-provider/cheap"));
		await w1.start(); await w1.beforeStart(); await w1.complete({ status: "failure", summary: "attempt 1 fail", detail: "d" });
		await w1.shutdown("quit");
		markLeaseExited(cwd, run.session_dir, root.instance_id);
		markReadyExited(run.session_dir, root.instance_id);

		if (which === "first") {
			await service.cancel(run.task_id, { reason: "stop", grace_ms: 0, cwd });
			const c1 = await service.cleanup(run.task_id, undefined, false, cwd);
			assert.equal(c1.status, "error");
			assert.ok(c1.cleanup_errors?.some(err => err.includes(closeErrText)), `${which}: expected builder close error`);
		} else {
			await service.statusWithCleanup(run.task_id, cwd);
			const succ = readNodeSuccessions(run.session_dir, run.task_id, root.instance_id)[0]!;
			const w2 = workerFromConfig(t, join(run.session_dir, `${succ.successor_instance_id}.config.json`), makeModelOverrides(succ.successor_model!));
			await w2.start();
			await w2.beforeStart(successionWake(run.session_dir, run.token, root.instance_id, succ.successor_attempt_id, succ.successor_attempt_id, succ));
			await w2.complete({ status: "failure", summary: "attempt 2 fail", detail: "d" });
			await w2.shutdown("quit");
			markLeaseExited(cwd, run.session_dir, succ.successor_instance_id);
			markReadyExited(run.session_dir, succ.successor_instance_id);
			await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, cwd });
			const f1 = await service.cancel(run.task_id, { agents: ["build"], reason: "stop", grace_ms: 0, force_close: true, cwd });
			assert.deepEqual(f1.force_closed, []);
			assert.ok(f1.cleanup_errors.some(err => err.includes(closeErrText)), `${which}: expected successor close error`);
		}

		// Reviewer-only cleanup must NOT erase the builder's refused-close error or mark the run cleaned.
		const cRev = await service.cleanup(run.task_id, undefined, false, cwd, undefined, ["review"]);
		assert.notEqual(cRev.status, "cleaned", `${which}: run must not become cleaned after reviewer-only cleanup`);
		assert.equal(cRev.pane_manifest.find(e => e.node_id === "review")?.status, "closed");
		assert.ok(cRev.cleanup_errors?.some(err => err.includes(closeErrText)), `${which}: builder close error must survive reviewer-only cleanup`);
		assert.equal(readLadderFinal(run.session_dir, run.task_id, root.instance_id), undefined, `${which}: ladder must not finalize`);
		assert.equal(parseOwnershipRecord(readJson(ownershipPath(run.session_dir, root.instance_id)), expectedOwn(run, root)).state, "admitted", `${which}: ownership must stay held`);
		const st = await service.statusWithCleanup(run.task_id, cwd);
		const buildState = st.agents.find(a => a.node_id === "build")!;
		assert.equal(buildState.execution, "needs_attention", `${which}: build must stay needs_attention`);
		assert.match(buildState.error ?? "", new RegExp(closeErrText.replace(/[()]/g, "\\$&")));
		assert.equal(st.outcome.state, "needs_attention", `${which}: run outcome must stay needs_attention`);
		assert.equal(st.outcome.terminal, false, `${which}: run outcome must stay non-terminal`);
	}
});
