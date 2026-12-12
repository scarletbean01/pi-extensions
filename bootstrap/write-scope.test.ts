import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cancelPath } from "./cancellation.ts";
import { acquireCheckoutObservation } from "./checkout-observation.ts";
import { createCommandDriver } from "./command-runner.ts";
import { buildMarkdownReport, formatPlan } from "./reporting.ts";
import { parseManifest, parseWorkerConfig, resultPath } from "./session-store.ts";
import { model, runFixture, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import {
	captureWriteScopeBefore, DEFAULT_WRITE_SCOPE_MODE, evaluateWriteScopePaths, matchesWriteScopePattern,
	normalizeWriteScopePaths, persistPreparedWriteScope, prepareWriteScopeCompletion, resolveWriteScopeMode,
	settleWriteScopeOnAbnormalEnd, validateWriteScopeConfig, writeScopeBeforePath, writeScopeModeOf,
	writeScopeObservingPath, writeScopePath,
} from "./write-scope.ts";

function writeProjectFile(root: string, relPath: string, content: string): void {
	const full = join(root, relPath);
	mkdirSync(join(full, ".."), { recursive: true });
	writeFileSync(full, content);
}

function cfgPath(run: { session_dir: string }, instanceId: string): string {
	return join(run.session_dir, `${instanceId}.config.json`);
}

test("mode resolution follows explicit -> project -> global -> built-in and validates writeScope config", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	const globalCfgPath = join(f.home, ".pi", "agent", "bootstrap.json");
	const projectCfgPath = join(f.cwd, ".pi", "bootstrap.json");
	mkdirSync(join(globalCfgPath, ".."), { recursive: true });
	mkdirSync(join(projectCfgPath, ".."), { recursive: true });

	// Built-in default is warning_only and omitted from manifest/WorkerConfig/plan when built-in.
	const builtInPlan = f.service.plan({
		topology: "team", task: "built-in mode", project_cwd: f.cwd,
		agents: [{ node_id: "worker", persona: "worker", sub_task: "check" }],
	}, model);
	assert.equal(builtInPlan.write_scope_mode, undefined);
	assert.doesNotMatch(formatPlan(builtInPlan), /write_scope:/);

	// Global config overrides built-in.
	writeFileSync(globalCfgPath, JSON.stringify({ writeScope: { mode: "blocking" } }));
	const globalPlan = f.service.plan({
		topology: "team", task: "global mode", project_cwd: f.cwd,
		agents: [{ node_id: "worker", persona: "worker", sub_task: "check" }],
	}, model);
	assert.equal(globalPlan.write_scope_mode, "blocking");
	assert.equal(globalPlan.write_scope_mode_source, "global");
	assert.match(formatPlan(globalPlan), /write_scope: blocking \(global\)/);

	// Project config overrides global.
	writeFileSync(projectCfgPath, JSON.stringify({ writeScope: { mode: "warning_only" } }));
	const projectPlan = f.service.plan({
		topology: "team", task: "project mode", project_cwd: f.cwd,
		agents: [{ node_id: "worker", persona: "worker", sub_task: "check" }],
	}, model);
	assert.equal(projectPlan.write_scope_mode, "warning_only");
	assert.equal(projectPlan.write_scope_mode_source, "project");

	// Explicit overrides project and global, and binds onto the Direct run manifest/WorkerConfig.
	const run = await f.service.generate({
		topology: "team", task: "explicit bound mode", project_cwd: f.cwd, cleanup: "manual",
		write_scope_mode: "blocking",
		agents: [{ node_id: "worker", persona: "worker", sub_task: "check" }],
	}, model);
	assert.equal(run.status, "applied", run.error);
	assert.equal(run.write_scope_mode, "blocking");
	assert.equal(writeScopeModeOf(f.configs[0]), "blocking");

	// Mutating .pi/bootstrap.json after launch must NOT change the Direct run's bound mode.
	writeFileSync(projectCfgPath, JSON.stringify({ writeScope: { mode: "warning_only" } }));
	writeFileSync(globalCfgPath, JSON.stringify({ writeScope: { mode: "warning_only" } }));
	const persistedManifest = parseManifest(JSON.parse(readFileSync(join(run.session_dir, "manifest.json"), "utf8")), run.task_id);
	const persistedConfig = parseWorkerConfig(JSON.parse(readFileSync(cfgPath(run, run.pane_manifest[0].instance_id), "utf8")));
	assert.equal(writeScopeModeOf(persistedManifest), "blocking");
	assert.equal(writeScopeModeOf(persistedConfig), "blocking");

	// Invalid config fails closed.
	assert.throws(() => validateWriteScopeConfig(projectCfgPath, { mode: "strict" }), /writeScope\.mode/);
	assert.throws(() => validateWriteScopeConfig(projectCfgPath, { extra: true }), /unknown writeScope key/);
	assert.deepEqual(resolveWriteScopeMode({}), { mode: DEFAULT_WRITE_SCOPE_MODE, source: "built-in" });
});

test("Direct run binds mode at launch and does not reread project/global config on revision or recovery", async t => {
	const f2 = serviceFixture(t, ["worker", "reviewer"], { independentStateRoots: true });
	const projectCfgPath = join(f2.cwd, ".pi", "bootstrap.json");
	mkdirSync(join(projectCfgPath, ".."), { recursive: true });
	writeFileSync(projectCfgPath, JSON.stringify({ writeScope: { mode: "blocking" } }));

	const run = await f2.service.generate({
		topology: "chain", task: "bound mode revision", project_cwd: f2.cwd, cleanup: "manual",
		agents: [
			{ node_id: "worker", persona: "worker", sub_task: "edit", step: 1, write_paths: ["src/**"] },
			{ node_id: "reviewer", persona: "reviewer", sub_task: "review", step: 2, decision: { on_reject: "worker", approve: "approve", reject: "reject", max_revisions: 1 } },
		],
	}, model);
	assert.equal(run.status, "applied", run.error);
	assert.equal(writeScopeModeOf(run), "blocking");

	// Flip project config to warning_only after launch.
	writeFileSync(projectCfgPath, JSON.stringify({ writeScope: { mode: "warning_only" } }));

	// Drive attempt 1 -> reject -> attempt 2 -> approve through real workers.
	const w = await workerFromConfig(t, cfgPath(run, run.pane_manifest[0].instance_id));
	const r = await workerFromConfig(t, cfgPath(run, run.pane_manifest[1].instance_id));
	await w.start();
	await r.start();
	await w.beforeStart();
	writeProjectFile(f2.cwd, "src/a.ts", "v1\n");
	await w.complete({ summary: "attempt 1", detail: "v1", status: "success" });

	const sentToR = w.sent.findLast(c => c.name === "coms_send");
	await r.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${w.config.instance_id}` }, content: sentToR?.params.prompt } });
	await r.complete({ summary: "reject 1", detail: "revise", status: "success", outputs: { verdict: "reject" } });

	const sentToW = r.sent.findLast(c => c.name === "coms_send");
	await w.hooks.get("agent_settled")?.({ aborted: false }, w.context);
	await w.beforeStart({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: `session-${r.config.instance_id}` }, content: sentToW?.params.prompt } });
	writeProjectFile(f2.cwd, "src/a.ts", "v2\n");
	await w.complete({ summary: "attempt 2", detail: "v2", status: "success" });

	const attempt2Key = `${run.pane_manifest[0].instance_id}.2`;
	const attempt2Record = JSON.parse(readFileSync(writeScopePath(run.session_dir, attempt2Key), "utf8"));
	assert.equal(attempt2Record.assessment.mode, "blocking");
	assert.equal(writeScopeModeOf(parseWorkerConfig(JSON.parse(readFileSync(cfgPath(run, run.pane_manifest[0].instance_id), "utf8")))), "blocking");
	const recovered = await f2.service.recover(run.task_id, { action: "inspect", cwd: f2.cwd });
	assert.equal(recovered.task_id, run.task_id);
	assert.equal(writeScopeModeOf((await f2.service.status(run.task_id, { cwd: f2.cwd })).manifest), "blocking");
});

test("Agent node: legitimate in-scope change is clean; out-of-scope change is flagged warning-only without failing attempt", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/ok.ts", "export const v = 1;\n");
	writeProjectFile(f.cwd, "other/untouched.ts", "export const x = 1;\n");

	const run = await f.service.generate({
		topology: "team", task: "agent write scope", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "in_scope", persona: "worker", sub_task: "modify src/ok.ts", write_paths: ["src/**"] },
		],
	}, model);
	assert.equal(run.status, "applied", run.error);

	const w = await workerFromConfig(t, cfgPath(run, run.pane_manifest[0].instance_id));
	await w.start();
	await w.beforeStart();
	writeProjectFile(f.cwd, "src/ok.ts", "export const v = 2;\n");
	await w.complete({ summary: "updated src/ok.ts", detail: "ok", status: "success" });

	const statusClean = await f.service.status(run.task_id, { cwd: f.cwd });
	assert.equal(statusClean.outcome.state, "succeeded");
	assert.equal(statusClean.agents[0].write_scope?.status, "clean");
	assert.deepEqual(statusClean.agents[0].write_scope?.changed_paths, ["src/ok.ts"]);
	assert.deepEqual(statusClean.agents[0].write_scope?.violations, []);
	assert.equal(statusClean.agents[0].write_scope?.attributable, true);

	// Second run: agent writes outside write_paths; warning-only still succeeds and surfaces violation in status & report.
	const run2 = await f.service.generate({
		topology: "team", task: "agent out of scope", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "out_scope", persona: "worker", sub_task: "modify other/untouched.ts", write_paths: ["src/**"] },
		],
	}, model);
	assert.equal(run2.status, "applied", run2.error);
	const w2 = await workerFromConfig(t, cfgPath(run2, run2.pane_manifest[0].instance_id));
	await w2.start();
	await w2.beforeStart();
	writeProjectFile(f.cwd, "other/untouched.ts", "export const x = 2;\n");
	await w2.complete({ summary: "updated outside", detail: "oops", status: "success" });

	const statusViol = await f.service.status(run2.task_id, { cwd: f.cwd });
	assert.equal(statusViol.outcome.state, "succeeded");
	assert.equal(statusViol.agents[0].execution, "succeeded");
	assert.equal(statusViol.agents[0].write_scope?.status, "violation");
	assert.deepEqual(statusViol.agents[0].write_scope?.violations, ["other/untouched.ts"]);
	const report = await f.service.report(run2.task_id, undefined, true, buildMarkdownReport, f.cwd);
	assert.equal(report.results[0].write_scope?.status, "violation");
	assert.match(readFileSync(report.report_md!, "utf8"), /Write scope: violation \(1 out-of-scope: other\/untouched\.ts/);
});

test("Command node: omitted and empty write_paths permit no change; in-scope change is clean", async t => {
	const f = serviceFixture(t, [], { independentStateRoots: true });
	writeProjectFile(f.cwd, "allowed/out.txt", "before\n");

	const run = await f.service.generate({
		topology: "team", task: "command write scope", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{
				kind: "command", node_id: "cmd_omitted",
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync('rogue.txt', 'hi')"],
			},
			{
				kind: "command", node_id: "cmd_empty",
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync('empty-rogue.txt', 'hi')"],
				write_paths: [],
			},
			{
				kind: "command", node_id: "cmd_allowed",
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync('allowed/out.txt', 'after')"],
				write_paths: ["allowed/out.txt"],
			},
		],
	});
	assert.equal(run.status, "applied", run.error);

	// Run sequentially so they don't overlap in the shared checkout.
	for (const entry of run.pane_manifest) {
		const drv = createCommandDriver(cfgPath(run, entry.instance_id), { pollMs: 10 });
		t.after(async () => { await drv.shutdown("reload"); });
		await drv.start();
		await drv.beforeStart();
		await drv.waitUntilSettled();
	}

	const status = await f.service.status(run.task_id, { cwd: f.cwd });
	assert.equal(status.outcome.state, "succeeded");
	const byId = new Map(status.agents.map(a => [a.node_id, a]));
	assert.equal(byId.get("cmd_omitted")?.write_scope?.status, "violation");
	assert.deepEqual(byId.get("cmd_omitted")?.write_scope?.violations, ["rogue.txt"]);
	assert.equal(byId.get("cmd_empty")?.write_scope?.status, "violation");
	assert.deepEqual(byId.get("cmd_empty")?.write_scope?.violations, ["empty-rogue.txt"]);
	assert.equal(byId.get("cmd_allowed")?.write_scope?.status, "clean");
	assert.deepEqual(byId.get("cmd_allowed")?.write_scope?.violations, []);
});

test("disjoint Direct Command branches cannot overlap a blocking checkout observation", async t => {
	const f = serviceFixture(t, [], { independentStateRoots: true });
	mkdirSync(join(f.cwd, "coordination", "exclusive"), { recursive: true });
	mkdirSync(join(f.cwd, "coordination", "warning"), { recursive: true });
	mkdirSync(join(f.cwd, "coordination", "no-scope"), { recursive: true });
	const blocking = await f.service.generate({
		topology: "team", task: "blocking observation", project_cwd: f.cwd, cleanup: "manual", write_scope_mode: "blocking",
		agents: [{
			kind: "command", node_id: "exclusive_writer", write_paths: ["coordination/exclusive/**"],
			command: process.execPath,
			args: ["-e", "const fs=require('node:fs'); fs.writeFileSync('coordination/exclusive/first-started', 'yes'); setTimeout(() => {}, 500);"],
		}],
	});
	const warningOnly = await f.service.generate({
		topology: "team", task: "warning observation", project_cwd: f.cwd, cleanup: "manual",
		agents: [{
			kind: "command", node_id: "warning_writer", write_paths: ["coordination/warning/**"],
			command: process.execPath,
			args: ["-e", "require('node:fs').writeFileSync('coordination/warning/second-started', 'yes')"],
		}],
	});
	assert.equal(blocking.status, "applied", blocking.error);
	assert.equal(warningOnly.status, "applied", warningOnly.error);
	const noScopeCommand = await f.service.generate({
		topology: "team", task: "unscoped warning observation", project_cwd: f.cwd, cleanup: "manual",
		agents: [{
			kind: "command", node_id: "unscoped_writer", command: process.execPath,
			args: ["-e", "require('node:fs').writeFileSync('coordination/no-scope/second-started', 'yes')"],
		}],
	});
	assert.equal(noScopeCommand.status, "applied", noScopeCommand.error);
	const exclusiveDriver = createCommandDriver(cfgPath(blocking, blocking.pane_manifest[0].instance_id), { pollMs: 10 });
	const warningDriver = createCommandDriver(cfgPath(warningOnly, warningOnly.pane_manifest[0].instance_id), { pollMs: 10 });
	const noScopeDriver = createCommandDriver(cfgPath(noScopeCommand, noScopeCommand.pane_manifest[0].instance_id), { pollMs: 10 });
	t.after(async () => { await exclusiveDriver.shutdown("reload"); await warningDriver.shutdown("reload"); await noScopeDriver.shutdown("reload"); });
	await exclusiveDriver.start();
	const exclusiveStart = exclusiveDriver.beforeStart();
	for (let attempt = 0; attempt < 100 && !existsSync(join(f.cwd, "coordination", "exclusive", "first-started")); attempt++) {
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	assert.equal(existsSync(join(f.cwd, "coordination", "exclusive", "first-started")), true, "exclusive Attempt should reach its command after admission");
	await warningDriver.start();
	const warningStart = warningDriver.beforeStart();
	await noScopeDriver.start();
	const noScopeStart = noScopeDriver.beforeStart();
	await new Promise(resolve => setTimeout(resolve, 100));
	assert.equal(existsSync(join(f.cwd, "coordination", "warning", "second-started")), false, "disjoint path ownership must not bypass the exclusive observation");
	assert.equal(existsSync(join(f.cwd, "coordination", "no-scope", "second-started")), false, "a Command node without write_paths must still join checkout admission");
	await exclusiveStart;
	await Promise.all([warningStart, noScopeStart]);
	await Promise.all([warningDriver.waitUntilSettled(), noScopeDriver.waitUntilSettled()]);
	const warningStatus = await f.service.status(warningOnly.task_id, { cwd: f.cwd });
	assert.equal(warningStatus.agents[0].execution, "succeeded", JSON.stringify(warningStatus, null, 2));
	assert.equal(existsSync(join(f.cwd, "coordination", "warning", "second-started")), true);
});

test("omitted write_paths on Agent, read_paths, and required_artifact_paths outside write_paths never grant writes", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "docs/spec.md", "spec\n");
	writeProjectFile(f.cwd, "src/ok.ts", "ok\n");

	const run = await f.service.generate({
		topology: "team", task: "non-granting fields", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{
				node_id: "omitted_agent", persona: "worker", sub_task: "write without write_paths",
				read_paths: ["docs/**"],
			},
			{
				node_id: "artifact_outside", persona: "worker", sub_task: "write required artifact outside write_paths",
				read_paths: ["docs/**"],
				write_paths: ["src/**"],
				output_contract: { required_artifact_paths: ["artifacts/out.json"] },
			},
		],
	}, model);
	assert.equal(run.status, "applied", run.error);

	const w1 = await workerFromConfig(t, cfgPath(run, run.pane_manifest[0].instance_id));
	await w1.start();
	await w1.beforeStart();
	writeProjectFile(f.cwd, "docs/spec.md", "mutated read_path\n");
	await w1.complete({ summary: "wrote read_path", detail: "done", status: "success" });

	const w2 = await workerFromConfig(t, cfgPath(run, run.pane_manifest[1].instance_id));
	await w2.start();
	await w2.beforeStart();
	writeProjectFile(f.cwd, "artifacts/out.json", "{\"ok\":true}\n");
	await w2.complete({
		summary: "wrote required artifact", detail: "done", status: "success",
		artifacts: [{ path: "artifacts/out.json", description: "artifact" }],
	});

	const status = await f.service.status(run.task_id, { cwd: f.cwd });
	assert.equal(status.outcome.state, "succeeded");
	const byId = new Map(status.agents.map(a => [a.node_id, a]));
	assert.equal(byId.get("omitted_agent")?.write_scope?.status, "violation");
	assert.deepEqual(byId.get("omitted_agent")?.write_scope?.violations, ["docs/spec.md"]);
	assert.equal(byId.get("artifact_outside")?.write_scope?.status, "violation");
	assert.deepEqual(byId.get("artifact_outside")?.write_scope?.violations, ["artifacts/out.json"]);
});

test("rename across scope boundary reports source and destination; create-then-delete and edit-then-revert are clean", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/move-out.ts", "export const a = 1;\n");
	writeProjectFile(f.cwd, "outside/move-in.ts", "export const b = 2;\n");
	writeProjectFile(f.cwd, "outside/reverted.ts", "original\n");

	const run = await f.service.generate({
		topology: "team", task: "rename and net-zero edits", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "in_to_out", persona: "worker", sub_task: "rename out", write_paths: ["src/**"] },
			{ node_id: "out_to_in", persona: "worker", sub_task: "rename in", write_paths: ["src/**"] },
			{ node_id: "net_zero", persona: "worker", sub_task: "create/delete and edit/revert", write_paths: ["src/**"] },
		],
	}, model);
	assert.equal(run.status, "applied", run.error);

	const w1 = await workerFromConfig(t, cfgPath(run, run.pane_manifest[0].instance_id));
	await w1.start();
	await w1.beforeStart();
	mkdirSync(join(f.cwd, "outside"), { recursive: true });
	renameSync(join(f.cwd, "src/move-out.ts"), join(f.cwd, "outside/moved-out.ts"));
	await w1.complete({ summary: "renamed out", detail: "done", status: "success" });

	const w2 = await workerFromConfig(t, cfgPath(run, run.pane_manifest[1].instance_id));
	await w2.start();
	await w2.beforeStart();
	renameSync(join(f.cwd, "outside/move-in.ts"), join(f.cwd, "src/moved-in.ts"));
	await w2.complete({ summary: "renamed in", detail: "done", status: "success" });

	const w3 = await workerFromConfig(t, cfgPath(run, run.pane_manifest[2].instance_id));
	await w3.start();
	await w3.beforeStart();
	writeProjectFile(f.cwd, "outside/temp.txt", "ephemeral\n");
	rmSync(join(f.cwd, "outside/temp.txt"));
	writeProjectFile(f.cwd, "outside/reverted.ts", "changed\n");
	writeProjectFile(f.cwd, "outside/reverted.ts", "original\n");
	await w3.complete({ summary: "net zero", detail: "done", status: "success" });

	const status = await f.service.status(run.task_id, { cwd: f.cwd });
	const byId = new Map(status.agents.map(a => [a.node_id, a]));
	assert.equal(byId.get("in_to_out")?.write_scope?.status, "violation");
	assert.deepEqual(byId.get("in_to_out")?.write_scope?.violations, ["outside/moved-out.ts"]);
	assert.equal(byId.get("out_to_in")?.write_scope?.status, "violation");
	assert.deepEqual(byId.get("out_to_in")?.write_scope?.violations, ["outside/move-in.ts"]);
	assert.equal(byId.get("net_zero")?.write_scope?.status, "clean");
	assert.deepEqual(byId.get("net_zero")?.write_scope?.changed_paths, []);
});

test("symlink path permission never authorizes its target (pre-existing or runtime-created)", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "real/secret.ts", "secret = 1\n");
	symlinkSync(join(f.cwd, "real"), join(f.cwd, "alias"));

	const normalizedLexical = normalizeWriteScopePaths(f.cwd, ["alias/**"]);
	assert.deepEqual(normalizedLexical, ["alias/**"]);
	assert.equal(matchesWriteScopePattern("real/secret.ts", "alias/**"), false);
	assert.deepEqual(evaluateWriteScopePaths(["real/secret.ts"], normalizedLexical), ["real/secret.ts"]);

	const run = await f.service.generate({
		topology: "team", task: "symlink target protection", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "sym_writer", persona: "worker", sub_task: "write through symlink target", write_paths: ["alias/**"] },
		],
	}, model);
	assert.equal(run.status, "applied", run.error);
	assert.deepEqual(f.configs[0].write_scope_paths, ["alias/**"]);

	const w = await workerFromConfig(t, cfgPath(run, run.pane_manifest[0].instance_id));
	await w.start();
	await w.beforeStart();
	writeProjectFile(f.cwd, "real/secret.ts", "secret = 2\n");
	await w.complete({ summary: "modified target", detail: "done", status: "success" });

	const status = await f.service.status(run.task_id, { cwd: f.cwd });
	assert.equal(status.outcome.state, "succeeded");
	assert.equal(status.agents[0].write_scope?.status, "violation");
	assert.deepEqual(status.agents[0].write_scope?.violations, ["real/secret.ts"]);
});

test("incomplete evidence and concurrent overlapping attempts report unknown scope without failing warning-only runs", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/a.ts", "a\n");
	writeProjectFile(f.cwd, "src/b.ts", "b\n");

	// 1. Incomplete snapshot due to snapshotOptions budget exhaustion on Command node.
	const runIncomplete = await f.service.generate({
		topology: "team", task: "incomplete snapshot", project_cwd: f.cwd, cleanup: "manual",
		agents: [{
			kind: "command", node_id: "budgeted",
			command: process.execPath,
			args: ["-e", "require('node:fs').writeFileSync('other.txt', 'mutated')"],
			write_paths: ["src/**"],
		}],
	}, model);
	assert.equal(runIncomplete.status, "applied", runIncomplete.error);
	const drvBudget = createCommandDriver(cfgPath(runIncomplete, runIncomplete.pane_manifest[0].instance_id), { pollMs: 10, snapshotOptions: { maxFiles: 1 } });
	t.after(async () => { await drvBudget.shutdown("reload"); });
	await drvBudget.start();
	await drvBudget.beforeStart();
	await drvBudget.waitUntilSettled();

	const statusIncomplete = await f.service.status(runIncomplete.task_id, { cwd: f.cwd });
	assert.equal(statusIncomplete.outcome.state, "succeeded");
	assert.equal(statusIncomplete.agents[0].write_scope?.status, "unknown");
	assert.equal(statusIncomplete.agents[0].write_scope?.attributable, false);
	assert.match(statusIncomplete.agents[0].write_scope?.reason ?? "", /incomplete/);
	const afterStoppedIncomplete = await acquireCheckoutObservation({
		projectCwd: f.cwd, runId: "after-incomplete", nodeId: "next", instanceId: "next", attemptId: "next.1",
		mode: "exclusive", waitMs: 200,
	});
	afterStoppedIncomplete.release();

	// 2. Concurrent overlapping warning-only attempts in shared checkout report unknown without failing.
	const runConcurrent = await f.service.generate({
		topology: "team", task: "concurrent overlap", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "writer_a", persona: "worker", sub_task: "write a", write_paths: ["src/a.ts"] },
			{ node_id: "writer_b", persona: "worker", sub_task: "write b", write_paths: ["src/b.ts"] },
		],
	}, model);
	assert.equal(runConcurrent.status, "applied", runConcurrent.error);
	const wa = await workerFromConfig(t, cfgPath(runConcurrent, runConcurrent.pane_manifest[0].instance_id));
	const wb = await workerFromConfig(t, cfgPath(runConcurrent, runConcurrent.pane_manifest[1].instance_id));
	await wa.start();
	await wb.start();
	await wa.beforeStart();
	await wb.beforeStart();
	writeProjectFile(f.cwd, "outside-shared.txt", "whose?\n");
	await wa.complete({ summary: "a done", detail: "done", status: "success" });
	await wb.complete({ summary: "b done", detail: "done", status: "success" });

	const statusConcurrent = await f.service.status(runConcurrent.task_id, { cwd: f.cwd });
	assert.equal(statusConcurrent.outcome.state, "succeeded");
	for (const agent of statusConcurrent.agents) {
		assert.equal(agent.write_scope?.status, "unknown");
		assert.equal(agent.write_scope?.attributable, false);
		assert.ok((agent.write_scope?.concurrent_writers?.length ?? 0) >= 1);
	}

	// 3. Direct unit check: missing before record or corrupt after record yields unknown.
	const missingSession = mkdtempSync(join(tmpdir(), "write-scope-missing-"));
	t.after(() => rmSync(missingSession, { recursive: true, force: true }));
	const preparedMissing = prepareWriteScopeCompletion({
		sessionDir: missingSession, projectCwd: f.cwd, key: "a1-node", instanceId: "a1-node", attemptId: "a1-node.1",
		mode: "warning_only", allowedPaths: ["src/**"],
	});
	assert.equal(preparedMissing.record.assessment.status, "unknown");
	assert.equal(preparedMissing.record.assessment.attributable, false);

	const lostObservationSession = mkdtempSync(join(tmpdir(), "write-scope-lost-observation-"));
	t.after(() => rmSync(lostObservationSession, { recursive: true, force: true }));
	captureWriteScopeBefore({ sessionDir: lostObservationSession, projectCwd: f.cwd, key: "lost", instanceId: "a1-lost", attemptId: "a1-lost.1" });
	writeProjectFile(f.cwd, "outside-shared.txt", "unknown source\n");
	const lostObservation = prepareWriteScopeCompletion({
		sessionDir: lostObservationSession, projectCwd: f.cwd, key: "lost", instanceId: "a1-lost", attemptId: "a1-lost.1",
		mode: "blocking", allowedPaths: ["src/**"], observationError: "Checkout observation lease was lost during the Attempt",
	});
	assert.equal(lostObservation.record.assessment.status, "unknown");
	assert.equal(lostObservation.record.assessment.attributable, false);
	assert.deepEqual(lostObservation.record.assessment.violations, []);
	assert.match(lostObservation.record.assessment.reason ?? "", /lease was lost/);

	// Corrupt .write-scope.json surfaces in worker_errors and marks status unknown without crashing status().
	const key = runIncomplete.pane_manifest[0].instance_id;
	const beforePath = writeScopeBeforePath(runIncomplete.session_dir, key);
	const afterPath = writeScopePath(runIncomplete.session_dir, key);
	assert.ok(existsSync(beforePath));
	writeFileSync(afterPath, "{corrupt json");
	const statusCorrupt = await f.service.status(runIncomplete.task_id, { cwd: f.cwd });
	assert.equal(statusCorrupt.agents[0].write_scope?.status, "unknown");
	assert.ok(statusCorrupt.worker_errors.some(err => err.includes("write-scope")));

	// 4. captureWriteScopeBefore is idempotent for the same attempt key.
	const bDir = mkdtempSync(join(tmpdir(), "write-scope-idem-"));
	t.after(() => rmSync(bDir, { recursive: true, force: true }));
	assert.equal(captureWriteScopeBefore({ sessionDir: bDir, projectCwd: f.cwd, key: "k1", instanceId: "a1-n", attemptId: "a1-n.1" }).captured, true);
	assert.equal(captureWriteScopeBefore({ sessionDir: bDir, projectCwd: f.cwd, key: "k1", instanceId: "a1-n", attemptId: "a1-n.1" }).alreadyExists, true);
	assert.ok(existsSync(resultPath(runIncomplete.session_dir, key)));
});

test("review loop captures independent per-attempt before/after snapshots across revisions", async t => {
	const f = await runFixture(t, {
		topology: "chain", task: "per-attempt snapshots", cleanup: "manual",
		agents: [
			{ node_id: "worker", persona: "worker", sub_task: "edit", step: 1, write_paths: ["src/**"] },
			{ node_id: "reviewer", persona: "reviewer", sub_task: "review", step: 2, decision: { on_reject: "worker", approve: "approve", reject: "reject", max_revisions: 1 } },
		],
	});
	writeProjectFile(f.cwd, "src/file.ts", "v0\n");
	writeProjectFile(f.cwd, "outside.txt", "v0\n");

	const worker = f.nodes.get("worker")!;
	const reviewer = f.nodes.get("reviewer")!;

	// Attempt 1: worker modifies outside.txt (violation).
	writeProjectFile(f.cwd, "outside.txt", "v1\n");
	await worker.complete({ summary: "attempt 1", detail: "wrote outside.txt", status: "success" });

	await reviewer.deliverNotification(worker);
	await reviewer.complete({ summary: "reject 1", detail: "fix scope", status: "success", outputs: { verdict: "reject" } });

	// Attempt 2: worker modifies only src/file.ts (clean for attempt 2, not contaminated by attempt 1's outside.txt).
	await worker.deliverNotification(reviewer);
	writeProjectFile(f.cwd, "src/file.ts", "v2\n");
	await worker.complete({ summary: "attempt 2", detail: "wrote src/file.ts", status: "success" });

	await reviewer.deliverNotification(worker);
	await reviewer.complete({ summary: "approve 2", detail: "ok", status: "success", outputs: { verdict: "approve" } });

	const report = await f.report();
	const workerReport = report.results.find(r => r.node_id === "worker")!;
	assert.equal(workerReport.review_history?.attempts.length, 2);
	assert.equal(workerReport.review_history?.attempts[0].write_scope?.status, "violation");
	assert.deepEqual(workerReport.review_history?.attempts[0].write_scope?.violations, ["outside.txt"]);
	assert.equal(workerReport.review_history?.attempts[1].write_scope?.status, "clean");
	assert.deepEqual(workerReport.review_history?.attempts[1].write_scope?.changed_paths, ["src/file.ts"]);
});

test("sibling starting, writing, and finishing during before-snapshot walk is flagged concurrent (unknown, not attributable violation)", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/a.txt", "a0\n");
	writeProjectFile(f.cwd, "b.txt", "b0\n");

	const sessionDir = mkdtempSync(join(tmpdir(), "write-scope-race-"));
	t.after(() => rmSync(sessionDir, { recursive: true, force: true }));

	let siblingRan = false;
	const aCapture = captureWriteScopeBefore({
		sessionDir,
		projectCwd: f.cwd,
		key: "a1-nodeA",
		instanceId: "a1-nodeA",
		attemptId: "a1-nodeA.1",
		snapshotOptions: {
			onBeforeRead(relPosix) {
				if (siblingRan || relPosix !== "src/a.txt") return;
				siblingRan = true;
				// Sibling B starts, writes b.txt, and finishes while A's before-snapshot is still walking.
				captureWriteScopeBefore({
					sessionDir,
					projectCwd: f.cwd,
					key: "a2-nodeB",
					instanceId: "a2-nodeB",
					attemptId: "a2-nodeB.1",
				});
				writeProjectFile(f.cwd, "b.txt", "b1-from-sibling\n");
				const bDone = prepareWriteScopeCompletion({
					sessionDir,
					projectCwd: f.cwd,
					key: "a2-nodeB",
					instanceId: "a2-nodeB",
					attemptId: "a2-nodeB.1",
					mode: "warning_only",
					allowedPaths: ["b.txt"],
				});
				persistPreparedWriteScope(bDone);
			},
		},
	});
	assert.equal(aCapture.captured, true);
	assert.equal(siblingRan, true);

	const aDone = prepareWriteScopeCompletion({
		sessionDir,
		projectCwd: f.cwd,
		key: "a1-nodeA",
		instanceId: "a1-nodeA",
		attemptId: "a1-nodeA.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	persistPreparedWriteScope(aDone);

	assert.equal(aDone.record.assessment.status, "unknown");
	assert.equal(aDone.record.assessment.attributable, false);
	assert.deepEqual(aDone.record.assessment.violations, []);
	assert.ok(aDone.record.assessment.concurrent_writers?.includes("a2-nodeB"));

	const bAfter = JSON.parse(readFileSync(writeScopePath(sessionDir, "a2-nodeB"), "utf8"));
	assert.equal(bAfter.assessment.status, "unknown");
	assert.equal(bAfter.assessment.attributable, false);
	assert.ok(bAfter.assessment.concurrent_writers?.includes("a1-nodeA"));
});

test("abnormal-end attempts (cancelled) settle write-scope as unknown without poisoning later attempts", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/ok.ts", "v0\n");

	const run = await f.service.generate({
		topology: "team", task: "abnormal end settlement", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "cancelled_node", persona: "worker", sub_task: "will be cancelled", write_paths: ["src/**"] },
			{ node_id: "later_node", persona: "worker", sub_task: "runs after cancel", write_paths: ["src/**"] },
		],
	}, model);
	assert.equal(run.status, "applied", run.error);

	// Attempt 1 captures before, then is cancelled via service.cancel() before completion.
	const w1 = await workerFromConfig(t, cfgPath(run, run.pane_manifest[0].instance_id));
	await w1.start();
	await w1.beforeStart();
	assert.ok(existsSync(writeScopeBeforePath(run.session_dir, run.pane_manifest[0].instance_id)));
	await f.service.cancel(run.task_id, { agents: ["cancelled_node"], reason: "aborted", cwd: f.cwd });
	await w1.beforeStart();

	// Cancelled node's write-scope record must be settled as unknown.
	const cancelledScope = JSON.parse(readFileSync(writeScopePath(run.session_dir, run.pane_manifest[0].instance_id), "utf8"));
	assert.equal(cancelledScope.assessment.status, "unknown");
	assert.equal(cancelledScope.assessment.attributable, false);

	// Attempt 2 starts after Attempt 1 settled and completes cleanly without being poisoned by Attempt 1.
	const w2 = await workerFromConfig(t, cfgPath(run, run.pane_manifest[1].instance_id));
	await w2.start();
	await w2.beforeStart();
	writeProjectFile(f.cwd, "src/ok.ts", "v1\n");
	await w2.complete({ summary: "later succeeded", detail: "ok", status: "success" });

	const status = await f.service.status(run.task_id, { cwd: f.cwd });
	const byId = new Map(status.agents.map(a => [a.node_id, a]));
	assert.equal(byId.get("cancelled_node")?.write_scope?.status, "unknown");
	assert.equal(byId.get("later_node")?.write_scope?.status, "clean");
	assert.equal(byId.get("later_node")?.write_scope?.attributable, true);
});

test("captureWriteScopeBefore errors degrade safely without throwing or changing attempt outcomes", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	const notADir = join(f.cwd, "not-a-dir");
	writeFileSync(notADir, "file");

	const res = captureWriteScopeBefore({
		sessionDir: notADir,
		projectCwd: f.cwd,
		key: "a1-err",
		instanceId: "a1-err",
		attemptId: "a1-err.1",
	});
	assert.equal(res.captured, false);
	assert.ok(res.error);

	const completion = prepareWriteScopeCompletion({
		sessionDir: notADir,
		projectCwd: f.cwd,
		key: "a1-err",
		instanceId: "a1-err",
		attemptId: "a1-err.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	assert.equal(completion.record.assessment.status, "unknown");
	assert.equal(completion.record.assessment.attributable, false);
});

test("writer_may_survive abnormal settlement and disposition-only attempts stay concurrent (unknown, not violation)", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/a.ts", "a0\n");
	writeProjectFile(f.cwd, "b.txt", "b0\n");

	// Probe 5: X settles abnormally with writer_may_survive: true, then X mutates b.txt after Y starts.
	const sess1 = mkdtempSync(join(tmpdir(), "write-scope-p5-"));
	t.after(() => rmSync(sess1, { recursive: true, force: true }));
	assert.equal(captureWriteScopeBefore({ sessionDir: sess1, projectCwd: f.cwd, key: "X", instanceId: "X", attemptId: "X.1" }).captured, true);
	settleWriteScopeOnAbnormalEnd({
		sessionDir: sess1,
		key: "X",
		instanceId: "X",
		attemptId: "X.1",
		mode: "warning_only",
		allowedPaths: ["b.txt"],
		reason: "process group may survive",
		writerMaySurvive: true,
	});
	const settledX = JSON.parse(readFileSync(writeScopePath(sess1, "X"), "utf8"));
	assert.equal(settledX.before_complete, true);
	assert.equal(settledX.after_complete, false);
	assert.equal(settledX.writer_may_survive, true);

	assert.equal(captureWriteScopeBefore({ sessionDir: sess1, projectCwd: f.cwd, key: "Y", instanceId: "Y", attemptId: "Y.1" }).captured, true);
	writeProjectFile(f.cwd, "b.txt", "late write by surviving X\n");
	const p5 = prepareWriteScopeCompletion({
		sessionDir: sess1,
		projectCwd: f.cwd,
		key: "Y",
		instanceId: "Y",
		attemptId: "Y.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	assert.equal(p5.record.assessment.status, "unknown");
	assert.equal(p5.record.assessment.attributable, false);
	assert.deepEqual(p5.record.assessment.violations, []);
	assert.ok(p5.record.assessment.concurrent_writers?.includes("X"));

	// Probe 6: X has only a disposition file (e.g. lifecycle-written while worker still alive).
	const sess2 = mkdtempSync(join(tmpdir(), "write-scope-p6-"));
	t.after(() => rmSync(sess2, { recursive: true, force: true }));
	assert.equal(captureWriteScopeBefore({ sessionDir: sess2, projectCwd: f.cwd, key: "X", instanceId: "X", attemptId: "X.1" }).captured, true);
	writeFileSync(join(sess2, "X.disposition.json"), "{}");
	assert.equal(captureWriteScopeBefore({ sessionDir: sess2, projectCwd: f.cwd, key: "Y", instanceId: "Y", attemptId: "Y.1" }).captured, true);
	writeProjectFile(f.cwd, "b.txt", "late write by X after disposition\n");
	const p6 = prepareWriteScopeCompletion({
		sessionDir: sess2,
		projectCwd: f.cwd,
		key: "Y",
		instanceId: "Y",
		attemptId: "Y.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	assert.equal(p6.record.assessment.status, "unknown");
	assert.equal(p6.record.assessment.attributable, false);
	assert.deepEqual(p6.record.assessment.violations, []);
	assert.ok(p6.record.assessment.concurrent_writers?.includes("X"));
});

test("command-runner unconfirmed kill marks writer_may_survive and keeps later attempts unknown", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/ok.ts", "v0\n");
	writeProjectFile(f.cwd, "b.txt", "b0\n");

	const run = await f.service.generate({
		topology: "team", task: "command unconfirmed kill", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{
				kind: "command",
				node_id: "cmd_surviving",
				command: process.execPath,
				args: ["-e", "setTimeout(() => {}, 10000)"],
				task_timeout_ms: 100,
				write_paths: ["b.txt"],
			},
			{
				kind: "command",
				node_id: "cmd_later",
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync('src/ok.ts', 'v1\\n')"],
				write_paths: ["src/**"],
			},
		],
	}, model);
	assert.equal(run.status, "applied", run.error);

	const drv1 = createCommandDriver(cfgPath(run, run.pane_manifest[0].instance_id), {
		pollMs: 10,
		processGroupAlive: () => true,
	});
	t.after(async () => { await drv1.shutdown("reload"); });
	await drv1.start();
	await drv1.beforeStart();
	await drv1.waitUntilSettled();

	const scope1 = JSON.parse(readFileSync(writeScopePath(run.session_dir, run.pane_manifest[0].instance_id), "utf8"));
	assert.equal(scope1.assessment.status, "unknown");
	assert.equal(scope1.before_complete, true);
	assert.equal(scope1.after_complete, false);
	assert.equal(scope1.writer_may_survive, true);

	// Simulate a surviving process mutating b.txt while cmd_later runs.
	const drv2 = createCommandDriver(cfgPath(run, run.pane_manifest[1].instance_id), {
		pollMs: 10,
		snapshotOptions: {
			onBeforeRead(relPosix) {
				if (relPosix === "src/ok.ts") {
					writeProjectFile(f.cwd, "b.txt", "mutated by surviving process\n");
				}
			},
		},
	});
	t.after(async () => { await drv2.shutdown("reload"); });
	await drv2.start();
	await drv2.beforeStart();
	await drv2.waitUntilSettled();

	const scope2 = JSON.parse(readFileSync(writeScopePath(run.session_dir, run.pane_manifest[1].instance_id), "utf8"));
	assert.equal(scope2.assessment.status, "unknown");
	assert.equal(scope2.assessment.attributable, false);
	assert.deepEqual(scope2.assessment.violations, []);
	assert.ok(scope2.assessment.concurrent_writers?.includes(run.pane_manifest[0].instance_id));
});

test("command-runner confirmed cancel settles write-scope as unknown without poisoning later attempts", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/ok.ts", "v0\n");

	const run = await f.service.generate({
		topology: "team", task: "command cancel settlement", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{
				kind: "command",
				node_id: "cmd_cancelled",
				command: process.execPath,
				args: ["-e", "setTimeout(() => {}, 10000)"],
				write_paths: ["src/**"],
			},
			{
				kind: "command",
				node_id: "cmd_clean",
				command: process.execPath,
				args: ["-e", "require('node:fs').writeFileSync('src/ok.ts', 'v1\\n')"],
				write_paths: ["src/**"],
			},
		],
	}, model);
	assert.equal(run.status, "applied", run.error);

	const drv1 = createCommandDriver(cfgPath(run, run.pane_manifest[0].instance_id), { pollMs: 10 });
	t.after(async () => { await drv1.shutdown("reload"); });
	await drv1.start();
	await drv1.beforeStart();
	await f.service.cancel(run.task_id, { agents: ["cmd_cancelled"], reason: "aborted", cwd: f.cwd });
	await drv1.waitUntilSettled();

	const scope1 = JSON.parse(readFileSync(writeScopePath(run.session_dir, run.pane_manifest[0].instance_id), "utf8"));
	assert.equal(scope1.assessment.status, "unknown");
	assert.equal(scope1.assessment.attributable, false);
	assert.equal(scope1.before_complete, true);
	assert.equal(scope1.writer_may_survive, undefined);

	const drv2 = createCommandDriver(cfgPath(run, run.pane_manifest[1].instance_id), { pollMs: 10 });
	t.after(async () => { await drv2.shutdown("reload"); });
	await drv2.start();
	await drv2.beforeStart();
	await drv2.waitUntilSettled();

	const status = await f.service.status(run.task_id, { cwd: f.cwd });
	const byId = new Map(status.agents.map(a => [a.node_id, a]));
	assert.equal(byId.get("cmd_cancelled")?.write_scope?.status, "unknown");
	assert.equal(byId.get("cmd_clean")?.write_scope?.status, "clean");
	assert.equal(byId.get("cmd_clean")?.write_scope?.attributable, true);
});

test("observing marker is preserved if before-snapshot capture fails before publishing before record", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/a.ts", "a0\n");
	writeProjectFile(f.cwd, "b.txt", "b0\n");
	const sessionDir = mkdtempSync(join(tmpdir(), "write-scope-obs-"));
	t.after(() => rmSync(sessionDir, { recursive: true, force: true }));

	const failed = captureWriteScopeBefore({
		sessionDir,
		projectCwd: f.cwd,
		key: "X",
		instanceId: "X",
		attemptId: "X.1",
		snapshotOptions: {
			onBeforeRead() {
				throw new Error("simulated snapshot failure");
			},
		},
	});
	assert.equal(failed.captured, false);
	assert.equal(existsSync(writeScopeBeforePath(sessionDir, "X")), false);
	assert.equal(existsSync(writeScopeObservingPath(sessionDir, "X")), true);

	assert.equal(captureWriteScopeBefore({ sessionDir, projectCwd: f.cwd, key: "Y", instanceId: "Y", attemptId: "Y.1" }).captured, true);
	writeProjectFile(f.cwd, "b.txt", "b1\n");
	const yDone = prepareWriteScopeCompletion({
		sessionDir,
		projectCwd: f.cwd,
		key: "Y",
		instanceId: "Y",
		attemptId: "Y.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	assert.equal(yDone.record.assessment.status, "unknown");
	assert.equal(yDone.record.assessment.attributable, false);
	assert.ok(yDone.record.assessment.concurrent_writers?.includes("X"));
});

test("command-runner restart with unconfirmed orphan kill marks writer_may_survive and keeps later attempts unknown", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/ok.ts", "v0\n");
	writeProjectFile(f.cwd, "b.txt", "b0\n");
	const pidFile = join(f.cwd, "..", `orphan-${process.pid}-${Date.now()}.pid`);
	const run = await f.service.generate({
		topology: "graph",
		task: "restart orphan",
		project_cwd: f.cwd,
		cancel_grace_ms: 20,
		agents: [{
			kind: "command",
			node_id: "orph",
			write_paths: ["b.txt"],
			command: process.execPath,
			args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`],
		}],
	}, model);
	assert.equal(run.status, "applied", run.error);
	const entry = run.pane_manifest[0];
	const cfg = cfgPath(run, entry.instance_id);
	rmSync(join(run.session_dir, `${entry.instance_id}.ready.json`), { force: true });
	const runnerPath = join(import.meta.dirname, "command-runner.ts");
	const p = spawn(process.execPath, ["--experimental-strip-types", runnerPath, "--bootstrap-worker-config", cfg], { cwd: f.cwd, stdio: "ignore" });
	for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise(r => setTimeout(r, 25));
	assert.ok(existsSync(pidFile), "orphan child should have written pid file");
	const orphan = Number(readFileSync(pidFile, "utf8").trim());
	t.after(() => { try { process.kill(orphan, "SIGKILL"); } catch { /* ignore */ } rmSync(pidFile, { force: true }); });
	p.kill("SIGKILL");
	await new Promise<void>(r => p.once("exit", () => r()));
	assert.equal(existsSync(writeScopeBeforePath(run.session_dir, entry.instance_id)), true);

	const d = createCommandDriver(cfg, { skipComsServer: true, pollMs: 10, killProcessGroup: async () => false, processGroupAlive: () => true });
	t.after(async () => { await d.shutdown("reload"); });
	await d.start();
	await d.waitUntilSettled();

	const rec = JSON.parse(readFileSync(writeScopePath(run.session_dir, entry.instance_id), "utf8"));
	assert.equal(rec.assessment.status, "unknown");
	assert.equal(rec.writer_may_survive, true);

	captureWriteScopeBefore({ sessionDir: run.session_dir, projectCwd: f.cwd, key: "LATER", instanceId: "LATER", attemptId: "LATER.1" });
	writeProjectFile(f.cwd, "b.txt", "orphan writes\n");
	const later = prepareWriteScopeCompletion({
		sessionDir: run.session_dir,
		projectCwd: f.cwd,
		key: "LATER",
		instanceId: "LATER",
		attemptId: "LATER.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	assert.equal(later.record.assessment.status, "unknown");
	assert.equal(later.record.assessment.attributable, false);
	assert.deepEqual(later.record.assessment.violations, []);
	assert.ok(later.record.assessment.concurrent_writers?.includes(entry.instance_id));
});

test("worker session_shutdown with replaced session after start marks writer_may_survive on failure and cancel.error branches", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/ok.ts", "v0\n");
	writeProjectFile(f.cwd, "b.txt", "b0\n");

	// 1. Replaced session (/new) after start without result -> recordFailure sets writer_may_survive: true.
	const run1 = await f.service.generate({
		topology: "team",
		task: "replaced session failure",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "w1", persona: "worker", sub_task: "edit", write_paths: ["src/**"] }],
	}, model);
	assert.equal(run1.status, "applied", run1.error);
	const w1 = await workerFromConfig(t, cfgPath(run1, run1.pane_manifest[0].instance_id));
	await w1.start();
	await w1.beforeStart();
	await w1.hooks.get("session_shutdown")?.({ reason: "new" }, w1.context);

	const rec1 = JSON.parse(readFileSync(writeScopePath(run1.session_dir, run1.pane_manifest[0].instance_id), "utf8"));
	assert.equal(rec1.assessment.status, "unknown");
	assert.equal(rec1.writer_may_survive, true);

	captureWriteScopeBefore({ sessionDir: run1.session_dir, projectCwd: f.cwd, key: "LATER1", instanceId: "LATER1", attemptId: "LATER1.1" });
	writeProjectFile(f.cwd, "b.txt", "late tool write 1\n");
	const later1 = prepareWriteScopeCompletion({
		sessionDir: run1.session_dir,
		projectCwd: f.cwd,
		key: "LATER1",
		instanceId: "LATER1",
		attemptId: "LATER1.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	assert.equal(later1.record.assessment.status, "unknown");
	assert.equal(later1.record.assessment.attributable, false);
	assert.deepEqual(later1.record.assessment.violations, []);

	// 2. Replaced session (/resume) after start with corrupt cancel record -> cancel.error branch sets writer_may_survive: true.
	const run2 = await f.service.generate({
		topology: "team",
		task: "replaced session cancel error",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "w2", persona: "worker", sub_task: "edit", write_paths: ["src/**"] }],
	}, model);
	assert.equal(run2.status, "applied", run2.error);
	const w2 = await workerFromConfig(t, cfgPath(run2, run2.pane_manifest[0].instance_id));
	await w2.start();
	await w2.beforeStart();
	writeFileSync(cancelPath(run2.session_dir, run2.pane_manifest[0].instance_id), "{corrupt");
	await w2.hooks.get("session_shutdown")?.({ reason: "resume" }, w2.context);

	const rec2 = JSON.parse(readFileSync(writeScopePath(run2.session_dir, run2.pane_manifest[0].instance_id), "utf8"));
	assert.equal(rec2.assessment.status, "unknown");
	assert.equal(rec2.writer_may_survive, true);
});

test("worker failClosedCancelError after start aborts before settling and marks writer_may_survive", async t => {
	const f = serviceFixture(t, ["worker"], { independentStateRoots: true });
	writeProjectFile(f.cwd, "src/ok.ts", "v0\n");
	writeProjectFile(f.cwd, "b.txt", "b0\n");

	const run = await f.service.generate({
		topology: "team",
		task: "failClosedCancelError after start",
		project_cwd: f.cwd,
		cleanup: "manual",
		agents: [{ node_id: "w1", persona: "worker", sub_task: "edit", write_paths: ["src/**"] }],
	}, model);
	assert.equal(run.status, "applied", run.error);
	const w = await workerFromConfig(t, cfgPath(run, run.pane_manifest[0].instance_id));
	await w.start();
	await w.beforeStart();

	writeFileSync(cancelPath(run.session_dir, run.pane_manifest[0].instance_id), "{corrupt");
	await w.complete({ summary: "done", detail: "ok", status: "success" });

	const rec = JSON.parse(readFileSync(writeScopePath(run.session_dir, run.pane_manifest[0].instance_id), "utf8"));
	assert.equal(rec.assessment.status, "unknown");
	assert.equal(rec.writer_may_survive, true);

	captureWriteScopeBefore({ sessionDir: run.session_dir, projectCwd: f.cwd, key: "LATER", instanceId: "LATER", attemptId: "LATER.1" });
	writeProjectFile(f.cwd, "b.txt", "late write after failClosedCancelError\n");
	const later = prepareWriteScopeCompletion({
		sessionDir: run.session_dir,
		projectCwd: f.cwd,
		key: "LATER",
		instanceId: "LATER",
		attemptId: "LATER.1",
		mode: "warning_only",
		allowedPaths: ["src/**"],
	});
	assert.equal(later.record.assessment.status, "unknown");
	assert.equal(later.record.assessment.attributable, false);
	assert.deepEqual(later.record.assessment.violations, []);
});
