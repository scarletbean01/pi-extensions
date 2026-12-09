import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, chmodSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BootstrapService, HOST_LAUNCH_CONCURRENCY, launchCommand, normalizeAgents, shellQuote, STAGED_PLAN_MAX_BYTES, STAGED_PLAN_MAX_CLOCK_SKEW_MS, STAGED_PLAN_TTL_MS, type ExecResult, type GenerateRequest } from "./lifecycle.ts";
import { scanAgents } from "./bootstrap-utils.ts";
import { handoffClaimPath, offerHandoff } from "./handoff.ts";
import type { Host, HostCloseResult, HostDiscoveredNode, HostExecutor, HostLaunchNodeRequest, HostNodeExistence, HostNodeHandle, HostNodeTarget, HostPreflightResult } from "./host.ts";
import { modelMatches } from "./model-utils.ts";
import { atomicJson, completionRecord, lockHeld, processAlive, publishExclusive, readJson, readStartupJson, readyPath, resultPath, withRunLock, type WorkerConfig } from "./session-store.ts";
import { gate, probeCommand } from "./test-harness.ts";
import { buildMarkdownReport, formatAgentStates, formatLaunch, formatPlan, formatReportDigest, formatRunList } from "./reporting.ts";

interface FakeTab { tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }
/** Tests that really spawn processes report an UNVERIFIED skip (or a strict-mode infrastructure failure) when spawning is denied, never a pass. */
const spawnReady = await probeCommand("/bin/sh", ["-c", "exit 0"]);

function fixture(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project ' $ space");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const stateDir = join(root, "state");
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	mkdirSync(join(cwd, "extensions"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	const argsFile = join(root, "pi-args.json");
	writeFileSync(join(bin, "pi"), `#!/usr/bin/node\nrequire('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o700 });
	writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	for (const name of ["first", "second"]) writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), `---\nname: ${name}\nmodel: provider/model\ntools: read,bash\n---\nExact persona ${name}\n`);
	const calls: string[][] = [];
	const tabs: FakeTab[] = [];
	let sequence = 0;
	const behavior = { failCreate: 0, malformedCreate: 0, failRun: false, failClose: false, acknowledge: true, runLauncher: false, snapshot: false, afterCreate: undefined as ((tab: FakeTab) => void) | undefined, holdCreate: undefined as (() => Promise<void>) | undefined };
	const configs: WorkerConfig[] = [];
	const exec = async (_command: string, args: string[], options: { signal?: AbortSignal }): Promise<ExecResult> => {
		calls.push(args);
		assert.ok(!options.signal?.aborted);
		const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
		if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
		if (args[0] === "tab" && args[1] === "create") {
			const id = ++sequence;
			await behavior.holdCreate?.();
			const tab = { tab_id: `t${id}`, pane_id: `p${id}`, terminal_id: `term${id}`, label: args[args.indexOf("--label") + 1], cwd: args[args.indexOf("--cwd") + 1] };
			tabs.push(tab);
			behavior.afterCreate?.(tab);
			assert.equal(args[args.indexOf("--workspace") + 1], "origin-workspace");
			assert.ok(args.includes("PI_COMS_TIMEOUT_MS=300000"));
			if (behavior.failCreate === id) return { code: 1, stdout: "", stderr: "create timed out after side effect", killed: true };
			if (behavior.malformedCreate === id) return ok({ tab: { tab_id: tab.tab_id } });
			return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
		}
		if (args[0] === "pane" && args[1] === "run") {
			if (behavior.failRun) return { code: 1, stdout: "", stderr: "pane rejected command" };
			const tab = tabs.find(tab => tab.pane_id === args[2])!;
			const [task, instance] = tab.label.split(":");
			const sessionDir = join(cwd, ".pi", "agent-sessions", task);
			assert.equal(existsSync(join(sessionDir, "release.json")), false, "work must not be released during launch submission");
			const config = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
			configs.push(config);
			if (behavior.runLauncher) execFileSync("/bin/sh", [join(sessionDir, `${instance}.sh`)]);
			if (behavior.acknowledge) {
				const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model };
				atomicJson(readyPath(sessionDir, instance), ready);
				const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
				mkdirSync(registryDir, { recursive: true });
				atomicJson(join(registryDir, `${instance}.json`), ready);
			}
			return ok();
		}
		if (args[0] === "api" && args[1] === "snapshot" && behavior.snapshot) return ok({ workspaces: [{ workspace_id: "origin-workspace" }], tabs, panes: tabs, layouts: [], agents: [] });
		if (args[0] === "workspace" && args[1] === "list") return ok({ workspaces: [{ workspace_id: "origin-workspace" }] });
		if (args[0] === "tab" && args[1] === "list") return ok({ tabs });
		if (args[0] === "pane" && args[1] === "list") return ok({ panes: tabs });
		if ((args[0] === "tab" || args[0] === "pane") && args[1] === "close") {
			if (behavior.failClose) return { code: 1, stdout: "", stderr: "close failed" };
			const index = tabs.findIndex(tab => (args[0] === "pane" ? tab.pane_id : tab.tab_id) === args[2]);
			assert.notEqual(index, -1);
			tabs.splice(index, 1);
			// Simulate compacting public IDs after a close.
			tabs.forEach((tab, i) => { tab.tab_id = `t${i + 1}`; tab.pane_id = `p${i + 1}`; });
			return ok();
		}
		throw new Error(`Unexpected fake Herdr command: ${args.join(" ")}`);
	};
	const options = { exec, extensionDir, stateDir, home, env: { PATH: bin, HERDR_ENV: "1", HERDR_PANE_ID: "caller", HERDR_WORKSPACE_ID: "stale-focused-workspace" }, pollMs: 5 };
	const service = new BootstrapService(options);
	const request: GenerateRequest = { task: "Test launch", topology: "team", project_cwd: cwd, agents: [{ name: "first", sub_task: "First task" }, { name: "second", sub_task: "Second task" }], ready_timeout_ms: 100 };
	return { root, cwd, home, argsFile, options, service, request, calls, tabs, behavior, configs };
}

test("Host executor adapter honors caller timeouts without injecting a new default", async t => {
	const f = fixture(t);
	const observedTimeouts: Array<number | undefined> = [];
	let hostExec: HostExecutor | undefined;
	const service = new BootstrapService({
		...f.options,
		exec: async (_command, _args, options) => {
			observedTimeouts.push(options.timeout);
			return { code: 0, stdout: "", stderr: "" };
		},
		createHost: (backend, options) => {
			hostExec = options.exec;
			return { backend } as Host;
		},
	});
	const hostForBackend = Reflect.get(service, "hostForBackend") as (backend: "herdr") => Host;
	hostForBackend.call(service, "herdr");
	assert.ok(hostExec);

	await hostExec("probe", [], { timeoutMs: 60_000 });
	await hostExec("probe", [], { timeout: 20_000, timeoutMs: 60_000 });
	await hostExec("probe", [], {});
	assert.deepEqual(observedTimeouts, [60_000, 60_000, undefined]);
});

test("preflight rejects an empty run before creating session files or tabs", async t => {
	const f = fixture(t);
	await assert.rejects(f.service.generate({ ...f.request, agents: [] }), /between 1 and 32/);
	assert.equal(f.calls.length, 0);
	assert.equal(existsSync(join(f.cwd, ".pi", "agent-sessions")), false);
});

test("preflight validates duplicate names, topology and dependencies before launch", async t => {
	const f = fixture(t);
	await assert.rejects(f.service.generate({ ...f.request, agents: [{ name: "first", sub_task: "a" }, { name: "FIRST", sub_task: "b" }] }), /Duplicate/);
	await assert.rejects(f.service.generate({ ...f.request, topology: "chain", agents: [{ name: "first", sub_task: "a", step: 2 }] }), /contiguous/);
	await assert.rejects(f.service.generate({ ...f.request, topology: "chain", agents: [{ name: "first", sub_task: "a", successor: "missing" }, { name: "second", sub_task: "b" }] }), /Invalid successor/);
	rmSync(join(f.cwd, "extensions", "coms.ts"));
	await assert.rejects(f.service.generate({ ...f.request, coms_extension: join(f.root, "missing-coms.ts") }), /Required Coms extension not found/);
	assert.equal(f.calls.length, 0);
});

test("launch uses the originating workspace and releases only after every child is ready", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request, { provider: "provider", id: "model" });
	assert.equal(run.status, "applied");
	assert.ok(run.pane_manifest.every(entry => entry.status === "released"));
	assert.ok(existsSync(join(run.session_dir, "release.json")));
	assert.equal(f.service.status(run.task_id).pending.length, 2);
	assert.equal(f.configs[0].persona, "Exact persona first");
	assert.ok(f.configs.every(config => config.coms_project === `boot-${run.task_id}`));
});

test("launchers keep task metacharacters out of CLI parsing and preserve quoted paths", async t => {
	if (!gate(t, spawnReady)) return;
	const f = fixture(t);
	f.behavior.runLauncher = true;
	const marker = join(f.root, "SHOULD_NOT_EXIST");
	const task = `Explain $(touch ${marker}) and \`touch ${marker}\` and $HOME\n'quoted' "double" \\`;
	const run = await f.service.generate({ ...f.request, agents: [{ name: "first", sub_task: task }] });
	assert.equal(run.status, "applied");
	const args = readJson<string[]>(f.argsFile);
	assert.equal(args[args.indexOf("--purpose") + 1], `Bootstrap ${run.task_id}: first`);
	assert.equal(f.configs[0].sub_task, task);
	assert.ok(!args.includes(task), "arbitrary task text stays out of CLI parsing");
	assert.equal(args[args.indexOf("--bootstrap-worker-config") + 1], join(run.session_dir, "a1-first.config.json"));
	assert.equal(existsSync(marker), false);
	assert.equal(f.calls.find(args => args[1] === "run")!.length, 4);
});

test("launchers pass named, empty and omitted allowed skills; omitted skills advertise none by default", async t => {
	const f = fixture(t);
	const dir = join(f.cwd, ".pi", "agents");
	writeFileSync(join(dir, "first.md"), "---\nmodel: provider/model\nskills: Review, search\n---\nReview.");
	writeFileSync(join(dir, "second.md"), "---\nmodel: provider/model\nskills:\n---\nScout.");
	writeFileSync(join(dir, "third.md"), "---\nmodel: provider/model\n---\nHelp.");
	const run = await f.service.generate({ ...f.request, agents: [...f.request.agents, { name: "third", sub_task: "Help out" }] });
	assert.equal(run.status, "applied", run.error);
	const launcher = (id: string) => readFileSync(join(run.session_dir, `${id}.sh`), "utf8");
	assert.match(launcher("a1-first"), /'--allowed-skills' 'Review,search'/);
	assert.match(launcher("a2-second"), /'--allowed-skills' 'none'/);
	for (const [index, id] of ["a1-first", "a2-second"].entries()) {
		const message = f.configs[index].startup_message;
		assert.ok(launcher(id).endsWith(`'/bootstrap-launch ${message}' '${message}'\n`));
	}
	// Omitting `skills:` behaves exactly like an explicit empty `skills:` (ADR 0008): no ambient skills are advertised.
	assert.match(launcher("a3-third"), /'--no-skills'/);
	assert.match(launcher("a3-third"), /'--allowed-skills' 'none'/);
	const thirdMessage = f.configs[2].startup_message;
	assert.ok(launcher("a3-third").endsWith(`'/bootstrap-launch ${thirdMessage}' '${thirdMessage}'\n`));
});

test("dry-run preview shows no advertised skills for an omitted skills field and keeps the declared list explicit", async t => {
	const f = fixture(t);
	const dir = join(f.cwd, ".pi", "agents");
	writeFileSync(join(dir, "first.md"), "---\nmodel: provider/model\n---\nOmitted.");
	writeFileSync(join(dir, "second.md"), "---\nmodel: provider/model\nskills: review, search\n---\nDeclared.");
	const plan = f.service.plan(f.request);
	assert.deepEqual(plan.agents[0].allowed_skills, []);
	assert.equal(plan.agents[0].inherit_skills, false);
	assert.deepEqual(plan.agents[1].allowed_skills, ["review", "search"]);
	assert.equal(plan.agents[1].inherit_skills, false);
	assert.match(formatPlan(plan), /allowed skills: none/);
	assert.doesNotMatch(formatPlan(plan), /allowed skills: all/);
});

test("inherit_skills and isolation.inheritSkills follow persona, project, global, false precedence and omit --no-skills when inheriting", async t => {
	const f = fixture(t);
	const dir = join(f.cwd, ".pi", "agents");
	const projectConfig = join(f.cwd, ".pi", "bootstrap.json");
	const globalConfig = join(f.home, ".pi", "agent", "bootstrap.json");
	mkdirSync(dirname(globalConfig), { recursive: true });
	const persona = (name: string, frontmatter: string) => writeFileSync(join(dir, `${name}.md`), `---\nmodel: provider/model\n${frontmatter}---\n${name}.`);
	const inheritFlags = (plan: ReturnType<BootstrapService["plan"]>) => plan.agents.map(agent => [agent.inherit_skills, agent.allowed_skills]);

	// Built-in default: no ambient skills.
	persona("first", "");
	persona("second", "");
	assert.deepEqual(inheritFlags(f.service.plan(f.request)), [[false, []], [false, []]]);

	// Global opt-in applies to both; project false overrides global; persona overrides project.
	writeFileSync(globalConfig, JSON.stringify({ isolation: { inheritSkills: true } }));
	assert.deepEqual(inheritFlags(f.service.plan(f.request)), [[true, undefined], [true, undefined]]);
	writeFileSync(projectConfig, JSON.stringify({ isolation: { inheritSkills: false } }));
	assert.deepEqual(inheritFlags(f.service.plan(f.request)), [[false, []], [false, []]]);
	persona("first", "inherit_skills: true\n");
	assert.deepEqual(inheritFlags(f.service.plan(f.request)), [[true, undefined], [false, []]]);
	writeFileSync(projectConfig, JSON.stringify({ isolation: { inheritSkills: true } }));
	persona("second", "inherit_skills: false\n");
	const preview = f.service.plan(f.request);
	assert.deepEqual(inheritFlags(preview), [[true, undefined], [false, []]]);
	assert.match(formatPlan(preview), /allowed skills: all; inherit: skills/);
	assert.match(formatPlan(preview), /allowed skills: none\n/);

	// Launchers: an inheriting node advertises everything (no --no-skills / --allowed-skills); the lean node keeps --no-skills.
	const run = await f.service.generate(f.request);
	assert.equal(run.status, "applied", run.error);
	const first = readFileSync(join(run.session_dir, "a1-first.sh"), "utf8");
	const second = readFileSync(join(run.session_dir, "a2-second.sh"), "utf8");
	assert.doesNotMatch(first, /--no-skills|--allowed-skills|\/bootstrap-launch/);
	assert.match(first, /'--no-extensions'/, "skill inheritance leaves the other isolation flags alone");
	assert.match(second, /'--no-skills'/);
	assert.match(second, /'--allowed-skills' 'none'/);
});

test("an explicit skills field wins over configured skill inheritance, while persona inherit_skills true conflicts with it", async t => {
	const f = fixture(t);
	const dir = join(f.cwd, ".pi", "agents");
	const persona = (name: string, frontmatter: string) => writeFileSync(join(dir, `${name}.md`), `---\nmodel: provider/model\n${frontmatter}---\n${name}.`);
	writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify({ isolation: { inheritSkills: true } }));
	persona("first", "skills: review\n");
	persona("second", "skills:\n");
	const preview = f.service.plan(f.request);
	assert.deepEqual(preview.agents.map(agent => [agent.inherit_skills, agent.allowed_skills]), [[false, ["review"]], [false, []]]);
	const run = await f.service.generate(f.request);
	assert.equal(run.status, "applied", run.error);
	assert.match(readFileSync(join(run.session_dir, "a1-first.sh"), "utf8"), /'--allowed-skills' 'review'/);
	assert.match(readFileSync(join(run.session_dir, "a2-second.sh"), "utf8"), /'--no-skills'/);
	// An explicit persona `inherit_skills: false` next to an explicit list is harmless.
	persona("first", "skills: review\ninherit_skills: false\n");
	assert.deepEqual(f.service.plan(f.request).agents[0].allowed_skills, ["review"]);

	// Contradiction: an explicit skills field (non-empty or empty) with inherit_skills: true fails closed naming file and keys.
	for (const [skills, label] of [["skills: review\n", "non-empty"], ["skills:\n", "empty"]] as const) {
		persona("first", `${skills}inherit_skills: true\n`);
		const personaPath = join(dir, "first.md");
		const attempt = () => f.service.plan(f.request);
		assert.throws(attempt, error => error instanceof Error && error.message.includes(personaPath) && error.message.includes('"skills"') && error.message.includes('"inherit_skills"') && error.message.includes("Node first"), label);
		await assert.rejects(f.service.generate(f.request), /inherit_skills/, label);
	}
	assert.equal(f.calls.filter(args => args[0] === "tab" && args[1] === "create").length, 2, "a rejected plan creates no tabs");
});

test("duplicate or non-boolean inherit_skills and isolation.inheritSkills fail closed naming the source and key", t => {
	const f = fixture(t);
	const dir = join(f.cwd, ".pi", "agents");
	const personaPath = join(dir, "first.md");
	const projectConfig = join(f.cwd, ".pi", "bootstrap.json");
	const globalConfig = join(f.home, ".pi", "agent", "bootstrap.json");
	mkdirSync(dirname(globalConfig), { recursive: true });
	const persona = (frontmatter: string) => writeFileSync(personaPath, `---\nmodel: provider/model\n${frontmatter}---\nPersona.`);
	persona("inherit_skills: true\ninherit_skills: false\n");
	assert.throws(() => f.service.plan(f.request), error => error instanceof Error && error.message.includes(personaPath) && error.message.includes('"inherit_skills"') && /duplicate frontmatter key/.test(error.message));
	persona("inherit_skills: yes\n");
	assert.throws(() => f.service.plan(f.request), error => error instanceof Error && error.message.includes(personaPath) && error.message.includes('"inherit_skills"') && error.message.includes('expected "true" or "false"'));
	persona("");
	writeFileSync(projectConfig, JSON.stringify({ isolation: { inheritSkills: "true" } }));
	assert.throws(() => f.service.plan(f.request), error => error instanceof Error && error.message.includes(projectConfig) && error.message.includes('"isolation.inheritSkills" must be a boolean'));
	rmSync(projectConfig);
	writeFileSync(globalConfig, JSON.stringify({ isolation: { inheritSkills: 1 } }));
	assert.throws(() => f.service.plan(f.request), error => error instanceof Error && error.message.includes(globalConfig) && error.message.includes('"isolation.inheritSkills" must be a boolean'));
});

test("changing inherit_skills changes the request fingerprint while defaults leave it unchanged", async t => {
	const f = fixture(t);
	const request = { ...f.request, request_id: "inherit-skills-fp" };
	const file = join(f.cwd, ".pi", "agents", "first.md");
	const persona = (frontmatter: string) => writeFileSync(file, `---\nmodel: provider/model\ntools: read,bash\n${frontmatter}---\nExact persona first\n`);
	persona("");
	const original = await f.service.generate(request);
	assert.equal(original.status, "applied");
	// An explicit `inherit_skills: false` is the default and matches the original plan.
	persona("inherit_skills: false\n");
	assert.equal((await f.service.generate(request)).task_id, original.task_id);
	persona("inherit_skills: true\n");
	await assert.rejects(f.service.generate(request), /different bootstrap plan/);
	const staged = (extra: string) => { persona(extra); return readJson<{ fingerprint: string }>(join(f.options.stateDir, "staged-plans", `${f.service.stagePlan(f.request).plan_id}.json`)).fingerprint; };
	assert.notEqual(staged("inherit_skills: true\n"), staged(""));
	assert.equal(staged("inherit_skills: false\n"), staged(""));
});

test("context_files and isolation.contextFiles follow persona, project, global, true precedence and emit --no-context-files when false", async t => {
	const f = fixture(t);
	const dir = join(f.cwd, ".pi", "agents");
	const projectConfig = join(f.cwd, ".pi", "bootstrap.json");
	const globalConfig = join(f.home, ".pi", "agent", "bootstrap.json");
	mkdirSync(dirname(globalConfig), { recursive: true });
	const persona = (name: string, frontmatter: string) => writeFileSync(join(dir, `${name}.md`), `---\nmodel: provider/model\n${frontmatter}---\n${name}.`);
	const contextFlags = (plan: ReturnType<BootstrapService["plan"]>) => plan.agents.map(agent => agent.context_files);

	// Built-in default: repository context files are loaded.
	persona("first", "");
	persona("second", "");
	assert.deepEqual(contextFlags(f.service.plan(f.request)), [true, true]);

	// Global false disables both; project true overrides global; persona false overrides project.
	writeFileSync(globalConfig, JSON.stringify({ isolation: { contextFiles: false } }));
	assert.deepEqual(contextFlags(f.service.plan(f.request)), [false, false]);
	writeFileSync(projectConfig, JSON.stringify({ isolation: { contextFiles: true } }));
	assert.deepEqual(contextFlags(f.service.plan(f.request)), [true, true]);
	persona("first", "context_files: false\n");
	assert.deepEqual(contextFlags(f.service.plan(f.request)), [false, true]);

	// Project false disables both; coding persona with context_files: true opts back in.
	writeFileSync(projectConfig, JSON.stringify({ isolation: { contextFiles: false } }));
	persona("first", "context_files: true\n");
	persona("second", "");
	assert.deepEqual(contextFlags(f.service.plan(f.request)), [true, false]);

	// Launchers: false adds --no-context-files while true omits it.
	const run = await f.service.generate(f.request);
	assert.equal(run.status, "applied", run.error);
	const first = readFileSync(join(run.session_dir, "a1-first.sh"), "utf8");
	const second = readFileSync(join(run.session_dir, "a2-second.sh"), "utf8");
	assert.doesNotMatch(first, /--no-context-files/);
	assert.match(second, /'--no-context-files'/);
	assert.match(first, /'--no-extensions'/, "context_files leaves the other isolation flags alone");
});

test("duplicate or non-boolean context_files and isolation.contextFiles fail closed, and staged plans detect context_files drift", async t => {
	const f = fixture(t);
	const dir = join(f.cwd, ".pi", "agents");
	const personaPath = join(dir, "first.md");
	const projectConfig = join(f.cwd, ".pi", "bootstrap.json");
	const globalConfig = join(f.home, ".pi", "agent", "bootstrap.json");
	mkdirSync(dirname(globalConfig), { recursive: true });
	const persona = (frontmatter: string) => writeFileSync(personaPath, `---\nmodel: provider/model\n${frontmatter}---\nPersona.`);

	persona("context_files: true\ncontext_files: false\n");
	assert.throws(() => f.service.plan(f.request), error =>
		error instanceof Error && error.message.includes(personaPath) && error.message.includes('"context_files"') && /duplicate frontmatter key/.test(error.message));
	persona("context_files: yes\n");
	assert.throws(() => f.service.plan(f.request), error =>
		error instanceof Error && error.message.includes(personaPath) && error.message.includes('"context_files"') && error.message.includes('expected "true" or "false"'));
	persona("");
	writeFileSync(projectConfig, JSON.stringify({ isolation: { contextFiles: "false" } }));
	assert.throws(() => f.service.plan(f.request), error =>
		error instanceof Error && error.message.includes(projectConfig) && error.message.includes('"isolation.contextFiles" must be a boolean'));
	rmSync(projectConfig);
	writeFileSync(globalConfig, JSON.stringify({ isolation: { contextFiles: 0 } }));
	assert.throws(() => f.service.plan(f.request), error =>
		error instanceof Error && error.message.includes(globalConfig) && error.message.includes('"isolation.contextFiles" must be a boolean'));
	rmSync(globalConfig);

	// Staged plan drift detects context_files changes in bootstrap.json or persona frontmatter.
	const staged = f.service.stagePlan(f.request);
	writeFileSync(projectConfig, JSON.stringify({ isolation: { contextFiles: false } }));
	await assert.rejects(() => f.service.generateFromPlanId(staged.plan_id, "ctx-drift-1"), /drifted since dry_run/i);
	rmSync(projectConfig);
	persona("context_files: false\n");
	await assert.rejects(() => f.service.generateFromPlanId(staged.plan_id, "ctx-drift-2"), /drifted since dry_run/i);
});

test("changing context_files changes the request fingerprint while defaults leave it unchanged", async t => {
	const f = fixture(t);
	const request = { ...f.request, request_id: "context-files-fp" };
	const file = join(f.cwd, ".pi", "agents", "first.md");
	const persona = (frontmatter: string) => writeFileSync(file, `---\nmodel: provider/model\ntools: read,bash\n${frontmatter}---\nExact persona first\n`);
	persona("");
	const original = await f.service.generate(request);
	assert.equal(original.status, "applied");
	// An explicit `context_files: true` is the default and matches the original plan.
	persona("context_files: true\n");
	assert.equal((await f.service.generate(request)).task_id, original.task_id);
	// Opting out changes the fingerprint so retrying with the same request_id fails closed.
	persona("context_files: false\n");
	await assert.rejects(f.service.generate(request), /different bootstrap plan/);
	const staged = (extra: string) => { persona(extra); return readJson<{ fingerprint: string }>(join(f.options.stateDir, "staged-plans", `${f.service.stagePlan(f.request).plan_id}.json`)).fingerprint; };
	assert.notEqual(staged("context_files: false\n"), staged(""));
	assert.equal(staged("context_files: true\n"), staged(""));

	// Configured isolation.contextFiles: true matches omitted; isolation.contextFiles: false differentiates it.
	persona("");
	const cfgPath = join(f.cwd, ".pi", "bootstrap.json");
	writeFileSync(cfgPath, JSON.stringify({ isolation: { contextFiles: true } }));
	assert.equal((await f.service.generate(request)).task_id, original.task_id);
	writeFileSync(cfgPath, JSON.stringify({ isolation: { contextFiles: false } }));
	await assert.rejects(f.service.generate(request), /different bootstrap plan/);
});

test("chain order derives safe instance links and explicit follower startup messages", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, topology: "chain", agents: [{ name: "second", sub_task: "b", step: 2 }, { name: "first", sub_task: "a", step: 1 }] });
	assert.equal(run.status, "applied");
	assert.deepEqual(run.pane_manifest.map(entry => entry.persona_name), ["first", "second"]);
	assert.equal(f.configs[0].successor, "a2-second");
	assert.equal(f.configs[1].predecessor, "a1-first");
	assert.ok(f.configs.every(config => config.startup_message.startsWith("bootstrap-start:")));
});

test("second-agent create timeout retains partial progress and supports reconciliation cleanup", async t => {
	const f = fixture(t);
	f.behavior.failCreate = 2;
	const run = await f.service.generate(f.request);
	assert.equal(run.status, "error");
	assert.equal(run.pane_manifest.length, 2);
	assert.equal(run.pane_manifest[0].status, "launch_submitted");
	assert.equal(run.pane_manifest[1].status, "creating");
	assert.equal(existsSync(join(run.session_dir, "release.json")), false);
	assert.ok(existsSync(join(run.session_dir, "abort.json")));
	assert.equal(f.service.store.load(run.task_id).pane_manifest[0].tab_id, "t1");
	const cleaned = await f.service.cleanup(run.task_id);
	assert.equal(cleaned.status, "cleaned");
	assert.equal(f.tabs.length, 0);
});

test("malformed create responses never issue pane run with unknown identifiers", async t => {
	const f = fixture(t);
	f.behavior.malformedCreate = 1;
	const run = await f.service.generate(f.request);
	assert.equal(run.status, "error");
	assert.match(run.error!, /pane_id/);
	assert.equal(f.calls.some(args => args[1] === "run" && (!args[2] || args[2] === "p1")), false);
	assert.equal(run.pane_manifest[0].tab_id, "t1");
	assert.equal((await f.service.cleanup(run.task_id)).status, "cleaned");
});

test("pane-run failure keeps the newly created tab recoverable", async t => {
	const f = fixture(t);
	f.behavior.failRun = true;
	const run = await f.service.generate(f.request);
	assert.equal(run.status, "error");
	assert.equal(run.pane_manifest[0].status, "tab_created");
	assert.equal((await f.service.cleanup(run.task_id)).status, "cleaned");
});

test("readiness timeout and cancellation preserve state without releasing work", async t => {
	const f = fixture(t);
	f.behavior.acknowledge = false;
	const timeout = await f.service.generate(f.request);
	assert.match(timeout.error!, /Readiness timeout/);
	assert.equal(existsSync(join(timeout.session_dir, "release.json")), false);
	const controller = new AbortController();
	const pending = f.service.generate({ ...f.request, ready_timeout_ms: 5000 }, undefined, controller.signal, manifest => {
		if (manifest.phase === "waiting-ready") controller.abort();
	});
	const cancelled = await pending;
	assert.equal(cancelled.phase, "cancelled");
	assert.equal(existsSync(join(cancelled.session_dir, "release.json")), false);
});

test("idempotent retries return the same fleet, including from a fresh service instance", async t => {
	const f = fixture(t);
	const request = { ...f.request, request_id: "retry-key" };
	const [first, second] = await Promise.all([f.service.generate(request), f.service.generate(request)]);
	assert.equal(first.task_id, second.task_id);
	assert.equal(f.tabs.length, 2);
	const restarted = new BootstrapService(f.options);
	assert.equal((await restarted.generate(request)).task_id, first.task_id);
	await assert.rejects(restarted.generate({ ...request, task: "different task" }), /different bootstrap plan/);
	assert.equal(f.tabs.length, 2);
});

test("reports resolve the recorded project from any dispatcher cwd and collect worker files", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	await assert.rejects(f.service.report(run.task_id, undefined, false, buildMarkdownReport, "/elsewhere"), /not complete/);
	for (const entry of run.pane_manifest) atomicJson(resultPath(run.session_dir, entry.instance_id), {
		result: { agent_name: entry.persona_name, status: "success", summary: "Done", detail: "Validated" }, delivery: "not_required", completed_at: new Date().toISOString(),
	});
	const paths = await new BootstrapService(f.options).report(run.task_id, undefined, true, buildMarkdownReport, "/elsewhere");
	assert.equal(readJson<unknown[]>(paths.report_json).length, 2);
	assert.match(readFileSync(paths.report_md!, "utf8"), /2 success, 0 partial, 0 failure/);
	await assert.rejects(f.service.report(run.task_id, [{ agent_name: "unknown", status: "success", summary: "x", detail: "" }], false, buildMarkdownReport), /Unknown/);
});

test("cleanup refuses unrelated tabs and follows owned labels through ID compaction", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	await assert.rejects(f.service.cleanup(run.task_id, ["unrelated"]), /not owned/);
	assert.equal(f.tabs.length, 2);
	const cleaned = await f.service.cleanup(run.task_id);
	assert.equal(cleaned.status, "cleaned");
	assert.equal(f.tabs.length, 0);
	assert.ok(existsSync(run.session_dir));
	assert.equal((await f.service.cleanup(run.task_id)).status, "cleaned");
});

test("cleanup failures retain manifests and reports for a successful retry", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	writeFileSync(join(run.session_dir, "report.json"), "[]");
	f.behavior.failClose = true;
	const failed = await f.service.cleanup(run.task_id, undefined, true);
	assert.equal(failed.status, "error");
	assert.equal(failed.session_dir_removed, undefined);
	assert.ok(existsSync(join(run.session_dir, "report.json")));
	f.behavior.failClose = false;
	const cleaned = await f.service.cleanup(run.task_id, undefined, true);
	assert.equal(cleaned.status, "cleaned");
	assert.equal(cleaned.session_dir_removed, true);
	assert.equal(existsSync(run.session_dir), false);
	assert.equal((await new BootstrapService(f.options).cleanup(run.task_id, undefined, true)).status, "cleaned");
});

test("cleanup refuses a replaced terminal even when its tab label matches", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	f.tabs[0].terminal_id = "replacement-terminal";
	const cleaned = await f.service.cleanup(run.task_id);
	assert.equal(cleaned.status, "error");
	assert.ok(cleaned.cleanup_errors?.some(error => error.includes("ownership mismatch")));
	assert.equal(f.tabs.length, 1);
});

test("session traversal and symlink substitution are rejected", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	assert.throws(() => f.service.status("../outside"), /Invalid bootstrap task_id/);
	const target = join(f.root, "outside");
	mkdirSync(target);
	rmSync(run.session_dir, { recursive: true });
	symlinkSync(target, run.session_dir);
	await assert.rejects(f.service.cleanup(run.task_id, undefined, true), /symlinked/);
	assert.ok(existsSync(target));
});

test("cleanup tracks renamed terminals without closing their surrounding tab blindly", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	f.tabs[0].label = "user renamed this tab";
	assert.equal((await f.service.cleanup(run.task_id)).status, "cleaned");
	assert.ok(f.calls.some(args => args[0] === "pane" && args[1] === "close" && args[2] === "p1"));
	assert.equal(f.tabs.length, 0);
});

test("recovery index permits cleanup after project session files disappear", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	rmSync(run.session_dir, { recursive: true });
	const cleaned = await f.service.cleanup(run.task_id);
	assert.equal(cleaned.status, "cleaned");
	assert.equal(cleaned.session_dir_removed, true);
	assert.equal(f.tabs.length, 0);
});

test("a persistence failure after tab creation still returns its partial manifest", async t => {
	const f = fixture(t);
	f.behavior.afterCreate = tab => {
		const taskId = tab.label.split(":")[0];
		rmSync(join(f.cwd, ".pi", "agent-sessions", taskId), { recursive: true });
	};
	const run = await f.service.generate(f.request);
	assert.equal(run.status, "error");
	assert.equal(run.pane_manifest[0].terminal_id, "term1");
	assert.match(run.error!, /persistence failed/);
	assert.equal((await f.service.cleanup(run.task_id)).status, "cleaned");
});

test("readiness acknowledgements must match the planned model and run token", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request, undefined, undefined, manifest => {
		if (manifest.phase !== "waiting-ready") return;
		const entry = manifest.pane_manifest[0];
		const path = readyPath(manifest.session_dir, entry.instance_id);
		const ready = readJson<any>(path);
		atomicJson(path, { ...ready, model: "unexpected/model", token: "wrong-token" });
	});
	assert.equal(run.status, "error");
	assert.match(run.error!, /Invalid readiness/);
	assert.equal(existsSync(join(run.session_dir, "release.json")), false);
});

test("pending deliveries and unexpected worker exits are visible and block automatic reports", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	for (const entry of run.pane_manifest) atomicJson(resultPath(run.session_dir, entry.instance_id), {
		result: { agent_name: entry.persona_name, status: "success", summary: "Done", detail: "" }, delivery: "pending", completed_at: new Date().toISOString(),
	});
	atomicJson(join(run.session_dir, `${run.pane_manifest[0].instance_id}.error.json`), { error: "worker exited" });
	const status = f.service.status(run.task_id);
	assert.equal(status.pending.length, 2);
	assert.match(status.worker_errors[0], /worker exited/);
	await assert.rejects(f.service.report(run.task_id, undefined, false, buildMarkdownReport), /not complete/);
});

test("changing a persona's allowed skills changes the request fingerprint", async t => {
	const f = fixture(t);
	const request = { ...f.request, request_id: "allowed-skills" };
	const file = join(f.cwd, ".pi", "agents", "first.md");
	const persona = (skills: string) => writeFileSync(file, `---\nmodel: provider/model\n${skills}---\nPersona`);
	const original = await f.service.generate(request);
	assert.equal(original.status, "applied");
	persona("skills:\n");
	assert.deepEqual(f.service.plan(request).agents[0].allowed_skills, []);
	await assert.rejects(f.service.generate(request), /different bootstrap plan/);

	const explicit = { ...request, request_id: "explicit-skills" };
	persona("skills: review, search\n");
	const run = await f.service.generate(explicit);
	assert.equal(run.status, "applied");
	assert.equal((await f.service.generate(explicit)).task_id, run.task_id);
	persona("skills: review\n");
	assert.deepEqual(f.service.plan(explicit).agents[0].allowed_skills, ["review"]);
	await assert.rejects(f.service.generate(explicit), /different bootstrap plan/);
});

test("unknown explicit model aliases fail before creating tabs", async t => {
	const f = fixture(t);
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: typo-model\n---\nPersona");
	await assert.rejects(f.service.generate(f.request), /Unknown model alias/);
	assert.equal(f.calls.length, 0);
	assert.equal(existsSync(join(f.cwd, ".pi", "agent-sessions")), false);
});

test("markdown reports replace leaf symlinks without overwriting their targets", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const unrelated = join(f.root, "unrelated.md");
	writeFileSync(unrelated, "Do not overwrite");
	symlinkSync(unrelated, join(run.session_dir, "report.md"));
	const results = run.pane_manifest.map(entry => ({ agent_name: entry.persona_name, status: "success" as const, summary: "Done", detail: "" }));
	await f.service.report(run.task_id, results, true, buildMarkdownReport);
	assert.equal(readFileSync(unrelated, "utf8"), "Do not overwrite");
	assert.match(readFileSync(join(run.session_dir, "report.md"), "utf8"), /Bootstrap Results/);
});

test("worker Coms identities are revalidated immediately before releasing work", async t => {
	const f = fixture(t);
	let invalidated = false;
	const run = await f.service.generate(f.request, undefined, undefined, manifest => {
		if (invalidated || manifest.phase !== "waiting-ready" || !manifest.pane_manifest.every(entry => entry.status === "ready")) return;
		invalidated = true;
		const entry = manifest.pane_manifest[0];
		const path = join(f.home, ".pi", "coms", "projects", manifest.coms_project, "agents", `${entry.instance_id}.json`);
		const record = readJson<any>(path);
		atomicJson(path, { ...record, session_id: "replacement-session" });
	});
	assert.equal(run.status, "error");
	assert.match(run.error!, /identity changed before release/);
	assert.equal(existsSync(join(run.session_dir, "release.json")), false);
});

test("status detects abrupt worker death even when no shutdown hook could write an error", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const entry = run.pane_manifest[0];
	const path = readyPath(run.session_dir, entry.instance_id);
	const ready = readJson<any>(path);
	atomicJson(path, { ...ready, pid: 2147483647 });
	assert.ok(f.service.status(run.task_id).worker_errors.some(error => error.includes("process exited")));
});

test("chain ends may be named dispatcher or left empty", () => {
	const agents = normalizeAgents("chain", [{ name: "first", sub_task: "a", predecessor: "dispatcher" }, { name: "second", sub_task: "b", predecessor: "FIRST", successor: "" }]);
	assert.deepEqual(agents.map(agent => [agent.predecessor, agent.successor]), [[undefined, "second"], ["first", undefined]]);
	assert.throws(() => normalizeAgents("chain", [{ name: "first", sub_task: "a", predecessor: "someone" }]), /Invalid predecessor/);
});

test("the command typed into the pane needs no shell-specific quoting", () => {
	assert.equal(launchCommand("/plain/project", "/plain/project/.pi/agent-sessions/t-1/a1-x.sh"), "/bin/sh /plain/project/.pi/agent-sessions/t-1/a1-x.sh");
	assert.equal(launchCommand("/odd 'dir\\x", "/odd 'dir\\x/.pi/agent-sessions/t-1/a1-x.sh"), "/bin/sh ./.pi/agent-sessions/t-1/a1-x.sh");
	assert.throws(() => launchCommand("/a", "/elsewhere/odd dir/x.sh"), /portably/);
});

test("model matching tolerates thinking suffixes and dated snapshots only", () => {
	assert.ok(modelMatches("anthropic/claude-opus-5-5:high", "anthropic/claude-opus-5-5"));
	assert.ok(modelMatches("anthropic/claude-haiku-4-5", "anthropic/claude-haiku-4-5-20251001"));
	assert.ok(!modelMatches("anthropic/claude-opus-5", "anthropic/claude-opus-5-5"));
});

test("a successful subset cleanup is not a failure and does not abort the run", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const partial = await f.service.cleanup(run.task_id, [run.pane_manifest[0].tab_id!]);
	assert.equal(partial.status, "applied");
	assert.equal(partial.phase, "partially-cleaned");
	assert.deepEqual(partial.cleanup_errors, []);
	assert.equal(existsSync(join(run.session_dir, "abort.json")), false);
	assert.equal(f.tabs.length, 1);
	const full = await f.service.cleanup(run.task_id);
	assert.equal(full.status, "cleaned");
});

test("cleanup notes agents whose tabs were already gone instead of claiming a close", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	f.tabs.splice(0, f.tabs.length);
	const cleaned = await f.service.cleanup(run.task_id);
	assert.equal(cleaned.status, "cleaned");
	assert.equal(cleaned.cleanup_notes?.length, 2);
	assert.match(cleaned.cleanup_notes![0], /already closed/);
});

test("an undelivered handoff to a successor that already finished does not block reports", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, topology: "chain" });
	const [first, second] = run.pane_manifest;
	atomicJson(resultPath(run.session_dir, first.instance_id), { result: { agent_name: first.persona_name, status: "failure", summary: "Broke", detail: "" }, delivery: "failed", delivery_error: "receiver gone", completed_at: new Date().toISOString() });
	atomicJson(resultPath(run.session_dir, second.instance_id), { result: { agent_name: second.persona_name, status: "failure", summary: "Upstream", detail: "" }, delivery: "not_required", completed_at: new Date().toISOString() });
	const status = f.service.status(run.task_id);
	assert.deepEqual(status.delivery_errors, []);
	assert.deepEqual(status.pending, []);
	await f.service.report(run.task_id, undefined, false, buildMarkdownReport);
});

test("a report without markdown removes a stale report.md", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const results = run.pane_manifest.map(entry => ({ agent_name: entry.persona_name, status: "success" as const, summary: "Done", detail: "" }));
	await f.service.report(run.task_id, results, true, buildMarkdownReport);
	assert.ok(existsSync(join(run.session_dir, "report.md")));
	const paths = await f.service.report(run.task_id, results, false, buildMarkdownReport);
	assert.equal(paths.report_md, undefined);
	assert.equal(existsSync(join(run.session_dir, "report.md")), false);
});

test("deleted and missing session files are reported distinctly", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const cleaned = await f.service.cleanup(run.task_id, undefined, true);
	assert.equal(cleaned.session_files_deleted, true);
	const other = await f.service.generate({ ...f.request, request_id: "second-run" });
	await f.service.cleanup(other.task_id);
	rmSync(other.session_dir, { recursive: true });
	const missing = await f.service.cleanup(other.task_id, undefined, true);
	assert.equal(missing.session_dir_removed, true);
	assert.notEqual(missing.session_files_deleted, true);
});

test("cleanup resolves live IDs from one Herdr snapshot and reuses it until something is closed", async t => {
	const f = fixture(t);
	f.behavior.snapshot = true;
	const run = await f.service.generate(f.request);
	f.calls.length = 0;
	const cleaned = await f.service.cleanup(run.task_id);
	assert.equal(cleaned.status, "cleaned");
	assert.equal(f.tabs.length, 0);
	assert.ok(!f.calls.some(args => args[1] === "list"), "per-workspace listings are not needed when the snapshot is available");
	assert.equal(f.calls.filter(args => args[0] === "api").length, 2, "one fresh snapshot per close");
	const gone = await f.service.generate({ ...f.request, request_id: "gone" });
	f.tabs.splice(0, f.tabs.length);
	f.calls.length = 0;
	await f.service.cleanup(gone.task_id);
	assert.equal(f.calls.filter(args => args[0] === "api").length, 1, "nothing was closed, so one view serves every agent");
});

test("cleanup falls back to per-workspace listings when the snapshot API is unavailable", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	f.calls.length = 0;
	assert.equal((await f.service.cleanup(run.task_id)).status, "cleaned");
	assert.equal(f.calls.filter(args => args[0] === "api").length, 1, "an unsupported snapshot is not retried for every agent");
	assert.ok(f.calls.some(args => args[0] === "pane" && args[1] === "list"));
});

test("subset cleanup selects agents by stable name or instance ID", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	await assert.rejects(f.service.cleanup(run.task_id, undefined, false, undefined, undefined, ["nobody"]), /Unknown agent/);
	await assert.rejects(f.service.cleanup(run.task_id, undefined, false, undefined, undefined, []), /must not be empty/);
	const partial = await f.service.cleanup(run.task_id, undefined, false, undefined, undefined, ["SECOND"]);
	assert.equal(partial.phase, "partially-cleaned");
	assert.deepEqual(partial.pane_manifest.map(entry => entry.status), ["released", "closed"]);
	assert.equal(existsSync(join(run.session_dir, "abort.json")), false);
	// Tab IDs compacted after the close (t1 survives); the instance ID still names the remaining agent.
	const full = await f.service.cleanup(run.task_id, undefined, false, undefined, undefined, [run.pane_manifest[0].instance_id]);
	assert.equal(full.status, "cleaned");
});

test("status reports per-agent state, heartbeat age and result summaries", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const [first, second] = run.pane_manifest;
	atomicJson(join(run.session_dir, `${first.instance_id}.progress.json`), { token: run.token, updated_at: Date.now() - 4000, state: "working" });
	atomicJson(join(run.session_dir, `${second.instance_id}.progress.json`), { token: "foreign", updated_at: Date.now(), state: "working" });
	atomicJson(resultPath(run.session_dir, second.instance_id), { result: { agent_name: second.persona_name, status: "partial", summary: "Half done", detail: "" }, delivery: "not_required", completed_at: new Date().toISOString() });
	const status = f.service.status(run.task_id);
	assert.equal(status.agents[0].state, "working");
	assert.ok(status.agents[0].heartbeat_age_ms! >= 4000);
	assert.equal(status.agents[1].state, "done");
	assert.equal(status.agents[1].heartbeat_age_ms, undefined, "a foreign token is ignored");
	const text = formatAgentStates(status.agents);
	assert.match(text, /working \(heartbeat \d+s ago\)/);
	assert.match(text, /done partial: Half done/);
	writeFileSync(join(run.session_dir, `${first.instance_id}.error.json`), "{torn");
	const torn = f.service.status(run.task_id);
	assert.equal(torn.agents[0].state, "error");
	assert.match(torn.worker_errors[0], /unreadable error record/);
});

test("waitForStatus returns as soon as the run settles, needs attention, or the wait expires", async t => {
	const f = fixture(t);
	const service = new BootstrapService({ ...f.options, statusPollMs: 5 });
	const run = await service.generate(f.request);
	const expired = await service.waitForStatus(run.task_id, 30);
	assert.equal(expired.timed_out, true);
	assert.equal(expired.pending.length, 2);
	setTimeout(() => {
		for (const entry of run.pane_manifest) atomicJson(resultPath(run.session_dir, entry.instance_id), { result: { agent_name: entry.persona_name, status: "success", summary: "Done", detail: "" }, delivery: "not_required", completed_at: new Date().toISOString() });
	}, 20);
	const settled = await service.waitForStatus(run.task_id, 5000);
	assert.equal(settled.timed_out, false);
	assert.deepEqual(settled.pending, []);
	const other = await service.generate({ ...f.request, request_id: "attention" });
	atomicJson(join(other.session_dir, `${other.pane_manifest[0].instance_id}.error.json`), { error: "Required tool is unavailable: bash" });
	const started = Date.now();
	const attention = await service.waitForStatus(other.task_id, 5000);
	assert.ok(Date.now() - started < 1000);
	assert.equal(attention.timed_out, false);
	assert.equal(attention.worker_errors.length, 1);
	await assert.rejects(service.waitForStatus(other.task_id, -1), /wait_ms/);
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 10);
	const waiting = await service.generate({ ...f.request, request_id: "abortable" });
	await assert.rejects(service.waitForStatus(waiting.task_id, 5000, undefined, controller.signal), /cancelled/);
});

test("model-facing texts carry identifiers and outcomes", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, topology: "chain" });
	const launch = formatLaunch(run);
	assert.match(launch, new RegExp(`${run.pane_manifest[0].instance_id} \\(first\\) step 1: released, tab t1`));
	const digest = formatReportDigest([{ agent_name: "first", status: "success", summary: "Fixed\nparser", detail: "", next_steps: ["ship"] }, { agent_name: "second", status: "failure", summary: "x".repeat(500), detail: "" }]);
	assert.match(digest, /^1 success, 0 partial, 1 failure\./);
	assert.match(digest, /first: success — Fixed parser \(next: ship\)/);
	assert.ok(digest.split("\n")[3].length < 300, "summaries are clipped");
});

test("session directories are private and a PID owned by another user is not our worker", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	assert.equal(statSync(run.session_dir).mode & 0o777, 0o700);
	// A container's PID 1 can belong to the test user. Exercise the foreign-PID error directly.
	const kill = t.mock.method(process, "kill", () => {
		throw Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
	});
	assert.equal(processAlive({ pid: 1 }), false);
	assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[1, 0]]);
});

test("an equivalent retry is the same plan regardless of key order or explicit defaults", async t => {
	const f = fixture(t);
	const first = await f.service.generate({ ...f.request, request_id: "stable" });
	const reordered = { ready_timeout_ms: 100, request_id: "stable", agents: f.request.agents.map(agent => ({ sub_task: agent.sub_task, name: agent.name.toUpperCase() })), project_cwd: f.cwd, topology: "team" as const, task: f.request.task };
	const again = await f.service.generate(reordered);
	assert.equal(again.task_id, first.task_id);
	const defaulted = await f.service.generate({ ...f.request, request_id: "defaults", ready_timeout_ms: undefined });
	assert.equal((await f.service.generate({ ...f.request, request_id: "defaults", ready_timeout_ms: 60_000 })).task_id, defaulted.task_id);
	await assert.rejects(f.service.generate({ ...f.request, request_id: "stable", task: "Different" }), /different bootstrap plan/);
});

test("request replay does not require write access to create a new managed session", async t => {
	const f = fixture(t);
	const original = await f.service.generate({ ...f.request, request_id: "replay-read-only" });
	const sessions = join(f.cwd, ".pi", "agent-sessions");
	chmodSync(sessions, 0o500);
	try {
		const replay = await f.service.generate({ ...f.request, request_id: "replay-read-only" });
		assert.equal(replay.task_id, original.task_id);
	} finally { chmodSync(sessions, 0o700); }
});

test("reservations are published complete and exclusively", async t => {
	const f = fixture(t);
	const path = join(f.root, "reservation.json");
	assert.equal(publishExclusive(path, '{"a":1}'), true);
	assert.equal(publishExclusive(path, '{"a":2}'), false);
	assert.deepEqual(readJson(path), { a: 1 });
	assert.deepEqual(readdirSync(f.root).filter(file => file.endsWith(".tmp")), [], "no temporary files remain");
});

test("run locks coordinate processes: a live owner blocks, a dead owner's lock is recovered", async t => {
	if (!gate(t, spawnReady)) return;
	const f = fixture(t);
	const key = join(f.root, "locks", "run");
	mkdirSync(dirname(key), { recursive: true });
	const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
	t.after(() => sleeper.kill());
	writeFileSync(`${key}.lock`, JSON.stringify({ pid: sleeper.pid, instance: "other", acquired_at: Date.now() }));
	assert.equal(lockHeld(key), true);
	await assert.rejects(withRunLock(key, async () => "ran", 100), /locked by another process/);
	writeFileSync(`${key}.lock`, JSON.stringify({ pid: 2147483647, instance: "dead", acquired_at: Date.now() }));
	assert.equal(lockHeld(key), false);
	assert.equal(await withRunLock(key, async () => { assert.equal(lockHeld(key), true); return "ran"; }, 1000), "ran");
	assert.equal(existsSync(`${key}.lock`), false, "released after the action");
});

test("a launch interrupted before release is reconciled to an error and children are aborted", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const index = join(f.options.stateDir, `${run.task_id}.json`);
	// Simulate a launcher that died while waiting for readiness.
	atomicJson(index, { ...readJson<any>(index), status: "launching", phase: "waiting-ready" });
	rmSync(join(run.session_dir, "release.json"));
	const viewed = f.service.status(run.task_id);
	assert.equal(viewed.manifest.status, "error");
	assert.equal(viewed.manifest.phase, "interrupted");
	assert.match(viewed.manifest.error!, /last phase: waiting-ready/);
	assert.equal(existsSync(join(run.session_dir, "abort.json")), false, "a read-only status does not write");
	const cleaned = await f.service.cleanup(run.task_id);
	assert.equal(cleaned.status, "cleaned");
	assert.equal(cleaned.reconciled, true);
});

test("a launch interrupted after release is reconciled to released, and retries return the reconciled run", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, request_id: "crashy" });
	const index = join(f.options.stateDir, `${run.task_id}.json`);
	atomicJson(index, { ...readJson<any>(index), status: "launching", phase: "waiting-ready" });
	const retried = await f.service.generate({ ...f.request, request_id: "crashy" });
	assert.equal(retried.status, "applied");
	assert.ok(retried.pane_manifest.every(entry => entry.status === "released"));
	assert.equal(readJson<any>(index).status, "applied", "the reconciled state is persisted");
	assert.equal(existsSync(join(run.session_dir, "abort.json")), false);
});

test("a malformed or foreign result file is reported for that agent only", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	const [first, second] = run.pane_manifest;
	writeFileSync(resultPath(run.session_dir, first.instance_id), "{not json");
	atomicJson(resultPath(run.session_dir, second.instance_id), { result: { agent_name: second.persona_name, status: "success", summary: "Fine", detail: "" }, delivery: "not_required", completed_at: new Date().toISOString() });
	const status = f.service.status(run.task_id);
	assert.equal(status.results.length, 1);
	assert.equal(status.agents[0].state, "error");
	assert.match(status.worker_errors[0], /unusable result file/);
	atomicJson(resultPath(run.session_dir, first.instance_id), { result: { agent_name: "second", status: "success", summary: "Wrong", detail: "" }, delivery: "not_required", completed_at: new Date().toISOString() });
	assert.match(f.service.status(run.task_id).worker_errors[0], /identity mismatch/);
});

test("dry run resolves the full plan without Herdr calls or files", async t => {
	const f = fixture(t);
	const plan = f.service.plan({ ...f.request, topology: "chain" });
	assert.equal(f.calls.length, 0);
	assert.equal(existsSync(join(f.cwd, ".pi", "agent-sessions")), false);
	assert.deepEqual(plan.agents.map(agent => [agent.instance_id, agent.predecessor, agent.successor]), [["a1-first", undefined, "a2-second"], ["a2-second", "a1-first", undefined]]);
	assert.deepEqual(plan.agents[0].tools, ["read", "bash"]);
	const text = formatPlan(plan);
	assert.match(text, /plan · chain · 2 nodes\n◌ first ──▶ ◌ second/);
	assert.throws(() => f.service.plan({ ...f.request, agents: [{ name: "ghost", sub_task: "x" }] }), /not found/);
});

test("launched workers receive the overall task and roster; recent runs are listed newest first", async t => {
	const f = fixture(t);
	const run = await f.service.generate(f.request);
	assert.equal(f.configs[0].task, "Test launch");
	assert.deepEqual(f.configs[1].roster!.map(member => member.instance_id), run.pane_manifest.map(entry => entry.instance_id));
	const later = await f.service.generate({ ...f.request, request_id: "later" });
	assert.deepEqual(f.service.store.list().map(item => item.task_id), [later.task_id, run.task_id]);
	assert.match(formatRunList(f.service.store.list(1)), new RegExp(`${later.task_id} \\[applied/released\\]`));
});

// ---- ticket 03: several assignments sharing one persona ----

const reviewers = [
	{ node_id: "review-api", persona: "first", sub_task: "Review the API surface" },
	{ node_id: "review-ui", persona: "FIRST", sub_task: "Review the UI flows" },
];

test("two nodes can use one persona with separate run, node, persona, attempt and worker identities", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, agents: reviewers });
	assert.equal(run.status, "applied");
	assert.equal(run.version, 2);
	assert.deepEqual(run.pane_manifest.map(entry => [entry.node_id, entry.persona_name]), [["review-api", "first"], ["review-ui", "first"]]);
	assert.equal(new Set(run.pane_manifest.map(entry => entry.attempt_id)).size, 2);
	assert.equal(new Set(run.pane_manifest.map(entry => entry.instance_id)).size, 2);
	assert.equal(new Set(run.pane_manifest.map(entry => entry.label)).size, 2);
	assert.equal(f.tabs.length, 2);
	assert.deepEqual(f.configs.map(config => [config.version, config.task_id, config.node_id, config.persona_name, config.sub_task]),
		[[2, run.task_id, "review-api", "first", "Review the API surface"], [2, run.task_id, "review-ui", "first", "Review the UI flows"]]);
	assert.deepEqual(f.configs.map(config => config.attempt_id), run.pane_manifest.map(entry => entry.attempt_id));
	assert.equal(f.configs[0].persona, f.configs[1].persona, "both nodes run the same persona snapshot");
	assert.deepEqual(f.configs[1].roster!.map(member => [member.node_id, member.persona_name]), [["review-api", "first"], ["review-ui", "first"]]);
	// The persisted plan is the new format and can be read back (and survives a fresh service).
	assert.equal(new BootstrapService(f.options).store.load(run.task_id).pane_manifest[1].node_id, "review-ui");
});

test("duplicate node IDs are rejected before launch while duplicate persona names are allowed", async t => {
	const f = fixture(t);
	await assert.rejects(f.service.generate({ ...f.request, agents: [reviewers[0], { ...reviewers[1], node_id: "REVIEW-API" }] }), /Duplicate node ID: REVIEW-API/);
	// A legacy request names the persona and the node at once, so repeating a persona there is a duplicate node.
	await assert.rejects(f.service.generate({ ...f.request, agents: [{ name: "first", sub_task: "a" }, { name: "First", sub_task: "b" }] }), /Duplicate node ID/);
	// Omitting node_id defaults it to the persona name, so a repeated persona must be disambiguated explicitly.
	await assert.rejects(f.service.generate({ ...f.request, agents: [{ persona: "first", sub_task: "a" }, { persona: "first", sub_task: "b" }] }), /Duplicate node ID: first.*distinct node_id/);
	await assert.rejects(f.service.generate({ ...f.request, agents: [{ name: "first", persona: "first", sub_task: "a" }] }), /either name .* or persona/);
	await assert.rejects(f.service.generate({ ...f.request, agents: [{ node_id: "solo", sub_task: "a" }] }), /persona/);
	await assert.rejects(f.service.generate({ ...f.request, agents: [{ node_id: "bad node!", persona: "first", sub_task: "a" }] }), /Unsafe node ID/);
	await assert.rejects(f.service.generate({ ...f.request, agents: [{ node_id: "ok", persona: "ghost", sub_task: "a" }] }), /Agent "ghost" not found/);
	assert.equal(f.calls.length, 0);
});

test("a legacy name/sub_task request normalizes to the same plan as the explicit node form and keeps chain order", async t => {
	const f = fixture(t);
	// Legacy defaults to allow_partial + legacy messaging; explicit node form defaults to require_success + independent mode.
	const legacy = { ...f.request, topology: "chain" as const, collaboration_mode: "independent", agents: [{ name: "second", sub_task: "b", step: 2 }, { name: "first", sub_task: "a", step: 1 }] };
	const explicit = { ...f.request, topology: "chain" as const, agents: [{ node_id: "second", persona: "second", sub_task: "b", step: 2, dependency_policy: "allow_partial" }, { node_id: "first", persona: "first", sub_task: "a", step: 1 }] };
	const [planLegacy, planExplicit] = [f.service.plan(legacy), f.service.plan(explicit)];
	assert.deepEqual(planLegacy, planExplicit);
	assert.deepEqual(planLegacy.agents.map(agent => [agent.node_id, agent.persona_name, agent.instance_id, agent.step]), [["first", "first", "a1-first", 1], ["second", "second", "a2-second", 2]]);
	const run = await f.service.generate({ ...legacy, request_id: "equivalent" });
	const again = await f.service.generate({ ...explicit, request_id: "equivalent" });
	assert.equal(again.task_id, run.task_id, "equivalent forms share an idempotency fingerprint");
	assert.equal(f.tabs.length, 2);
	assert.equal(run.request_form, "legacy");
	assert.deepEqual(run.pane_manifest.map(entry => [entry.node_id, entry.successor]), [["first", "a2-second"], ["second", undefined]]);
	// Chain consistency checks refer to nodes.
	assert.throws(() => f.service.plan({ ...explicit, agents: [{ node_id: "x", persona: "first", sub_task: "a", successor: "z" }, { node_id: "y", persona: "first", sub_task: "b" }] }), /Invalid successor/);
});

test("a request key reserved by the previous plan fingerprint still resolves to the original run", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, request_id: "upgraded" });
	// Rewrite the reservation exactly as the previous (pre-node) release wrote it.
	const previous = createHash("sha256").update(JSON.stringify({
		v: 2, topology: "team", task: "Test launch", project_cwd: realpathSync(f.cwd), ready_timeout_ms: 100, coms_extension: null,
		agents: [["first", "First task", null], ["second", "Second task", null]], model: null,
	})).digest("hex");
	atomicJson(join(f.options.stateDir, `request-${createHash("sha256").update("upgraded").digest("hex")}.json`), { fingerprint: previous, task_id: run.task_id });
	const retry = await new BootstrapService(f.options).generate({ ...f.request, request_id: "upgraded" });
	assert.equal(retry.task_id, run.task_id);
	assert.equal(f.tabs.length, 2);
	// A plan that gives the same persona a different node identity is a different plan.
	await assert.rejects(f.service.generate({ ...f.request, request_id: "upgraded", agents: [{ node_id: "x", persona: "first", sub_task: "First task" }, { node_id: "second", persona: "second", sub_task: "Second task" }] }), /different bootstrap plan/);
});

/** The durable record a finished worker writes for its node (the same builder the worker uses). */
function finish(run: { session_dir: string }, config: WorkerConfig, status: "success" | "partial" | "failure", summary: string): void {
	atomicJson(resultPath(run.session_dir, config.instance_id), completionRecord(config, { agent_name: config.persona_name, status, summary, detail: `${summary} (detail)` }, "not_required", new Date().toISOString()));
}

test("two reviewers with different assignments produce two distinct, attributable results", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, agents: reviewers });
	finish(run, f.configs[0], "success", "API is sound");
	finish(run, f.configs[1], "partial", "UI has two problems");
	const status = f.service.status(run.task_id);
	assert.deepEqual(status.pending, []);
	assert.deepEqual(status.results.map(result => [result.node_id, result.agent_name, result.status, result.summary]), [
		["review-api", "first", "success", "API is sound"], ["review-ui", "first", "partial", "UI has two problems"]]);
	assert.deepEqual(status.agents.map(agent => [agent.node_id, agent.persona_name, agent.state, agent.attempt_id]), [
		["review-api", "first", "done", "a1-review-api.1"], ["review-ui", "first", "done", "a2-review-ui.1"]]);
	const text = formatAgentStates(status.agents);
	assert.match(text, /a1-review-api \(review-api, persona first\): done success: API is sound/);
	assert.match(text, /a2-review-ui \(review-ui, persona first\): done partial: UI has two problems/);
	const paths = await f.service.report(run.task_id, undefined, true, buildMarkdownReport);
	assert.deepEqual(readJson<any[]>(paths.report_json).map(result => [result.node_id, result.summary]), [["review-api", "API is sound"], ["review-ui", "UI has two problems"]]);
	const markdown = readFileSync(paths.report_md!, "utf8");
	assert.match(markdown, /### .* review-api \(persona first\)/);
	assert.match(markdown, /### .* review-ui \(persona first\)/);
	assert.match(formatReportDigest(paths.results), /- review-ui \(persona first\): partial — UI has two problems/);
});

test("explicit report results are attributed by node ID; a shared persona name alone is ambiguous", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, agents: reviewers });
	const api = { node_id: "review-api", agent_name: "first", status: "success" as const, summary: "API", detail: "" };
	const ui = { node_id: "REVIEW-UI", status: "success" as const, summary: "UI", detail: "" };
	await assert.rejects(f.service.report(run.task_id, [{ agent_name: "first", status: "success", summary: "x", detail: "" }, ui], false, buildMarkdownReport), /persona first, which is used by nodes review-api, review-ui; supply node_id/);
	await assert.rejects(f.service.report(run.task_id, [api, { ...ui, agent_name: "second" }], false, buildMarkdownReport), /names persona second, but that node runs first/);
	await assert.rejects(f.service.report(run.task_id, [api, api], false, buildMarkdownReport), /Unknown or duplicate result agent: review-api/);
	await assert.rejects(f.service.report(run.task_id, [api, { node_id: "nobody", status: "success", summary: "x", detail: "" }], false, buildMarkdownReport), /Unknown or duplicate/);
	await assert.rejects(f.service.report(run.task_id, [api], false, buildMarkdownReport), /exactly one result for each planned agent/);
	const paths = await f.service.report(run.task_id, [ui, api], false, buildMarkdownReport);
	assert.deepEqual(readJson<any[]>(paths.report_json).map(result => [result.node_id, result.agent_name]), [["review-ui", "first"], ["review-api", "first"]]);
});

test("a result file with malformed or foreign identity is reported for that node only", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, agents: reviewers });
	finish(run, f.configs[0], "success", "API is sound");
	// The UI node's file carries the API node's identity (a copied or misplaced record).
	atomicJson(resultPath(run.session_dir, f.configs[1].instance_id), JSON.parse(readFileSync(resultPath(run.session_dir, f.configs[0].instance_id), "utf8")));
	const status = f.service.status(run.task_id);
	assert.deepEqual(status.results.map(result => result.node_id), ["review-api"], "the healthy node stays visible");
	assert.equal(status.agents[1].state, "error");
	assert.match(status.worker_errors.join("\n"), /review-ui \(persona first\): unusable result file: result identity mismatch \(node_id "review-api", expected "review-ui"\)/);
	// Dropping the identity, a bad run, or an unknown version are all rejected rather than guessed at.
	const record = JSON.parse(readFileSync(resultPath(run.session_dir, f.configs[0].instance_id), "utf8"));
	for (const [broken, pattern] of [
		[{ ...record, identity: undefined }, /no identity recorded/],
		[{ ...record, identity: { ...record.identity, run_id: "another-run" } }, /run_id "another-run"/],
		[{ ...record, identity: { ...record.identity, attempt_id: "a1-review-api.2" } }, /attempt_id "a1-review-api.2"/],
		[{ ...record, version: 3 }, /Unsupported result record version 3/],
		[{ ...record, result: { ...record.result, node_id: "review-ui" } }, /identity mismatch/],
	] as const) {
		atomicJson(resultPath(run.session_dir, f.configs[0].instance_id), broken);
		const damaged = f.service.status(run.task_id);
		assert.equal(damaged.agents[0].state, "error");
		assert.match(damaged.agents[0].error!, pattern);
	}
	// A version 1 (persona-only) result cannot say which of two same-persona nodes it belongs to.
	atomicJson(resultPath(run.session_dir, f.configs[0].instance_id), { result: { agent_name: "first", status: "success", summary: "old", detail: "" }, delivery: "not_required", completed_at: new Date().toISOString() });
	assert.match(f.service.status(run.task_id).agents[0].error!, /ambiguous: persona first is shared/);
});

test("cleanup selects one node of a shared persona by node ID or instance ID and rejects an ambiguous persona selector", async t => {
	const f = fixture(t);
	const run = await f.service.generate({ ...f.request, agents: [...reviewers, { node_id: "triage", persona: "second", sub_task: "Triage findings" }] });
	const ambiguity = /Ambiguous agent selector "(first|FIRST)": persona first is used by nodes review-api \(a1-review-api\), review-ui \(a2-review-ui\)\. Select by node ID or instance ID/;
	await assert.rejects(f.service.cleanup(run.task_id, undefined, false, undefined, undefined, ["first"]), ambiguity);
	await assert.rejects(f.service.cleanup(run.task_id, undefined, false, undefined, undefined, ["triage", "FIRST"]), ambiguity);
	assert.equal(f.tabs.length, 3, "an ambiguous selector closes nothing");
	assert.equal(existsSync(join(run.session_dir, "abort.json")), false);
	// A persona that names exactly one node is still a valid selector.
	const byPersona = await f.service.cleanup(run.task_id, undefined, false, undefined, undefined, ["second"]);
	assert.deepEqual(byPersona.pane_manifest.map(entry => [entry.node_id, entry.status]), [["review-api", "released"], ["review-ui", "released"], ["triage", "closed"]]);
	const byNode = await f.service.cleanup(run.task_id, undefined, false, undefined, undefined, ["Review-UI"]);
	assert.deepEqual(byNode.pane_manifest.map(entry => entry.status), ["released", "closed", "closed"]);
	assert.equal(f.tabs.length, 1);
	assert.equal(byNode.phase, "partially-cleaned");
	// Instance IDs stay selectable after tab IDs compacted.
	const last = await f.service.cleanup(run.task_id, undefined, false, undefined, undefined, [run.pane_manifest[0].instance_id]);
	assert.equal(last.status, "cleaned");
	assert.equal(f.tabs.length, 0);
});

test("a node ID outranks a persona name, and a selector matching two stable identities is rejected", async t => {
	const f = fixture(t);
	// Node "second" runs persona "first"; node "other" runs persona "second".
	const run = await f.service.generate({ ...f.request, agents: [{ node_id: "second", persona: "first", sub_task: "a" }, { node_id: "other", persona: "second", sub_task: "b" }] });
	const partial = await f.service.cleanup(run.task_id, undefined, false, undefined, undefined, ["second"]);
	assert.deepEqual(partial.pane_manifest.map(entry => [entry.node_id, entry.status]), [["second", "closed"], ["other", "released"]], "the node ID wins over another node's persona");
	await f.service.cleanup(run.task_id);
	const clash = await f.service.generate({ ...f.request, request_id: "clash", agents: [{ node_id: "a2-other", persona: "first", sub_task: "a" }, { node_id: "other", persona: "second", sub_task: "b" }] });
	assert.equal(clash.pane_manifest[1].instance_id, "a2-other");
	await assert.rejects(f.service.cleanup(clash.task_id, undefined, false, undefined, undefined, ["a2-other"]), /Ambiguous agent selector "a2-other": it matches a2-other \(a1-a2-other\), other \(a2-other\)\. Use an instance ID/);
});

// ---- ticket 03: persisted-format versions and compatibility fixtures ----

/** A run exactly as the previous release persisted it: version 1, persona-keyed, no nodes or attempts. */
function writeVersion1Run(f: ReturnType<typeof fixture>, taskId = "legacy-run-1") {
	const sessionDir = join(f.cwd, ".pi", "agent-sessions", taskId);
	mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
	const manifest = {
		version: 1, task_id: taskId, task: "Legacy chain", topology: "chain", project_cwd: realpathSync(f.cwd), session_dir: join(realpathSync(f.cwd), ".pi", "agent-sessions", taskId),
		workspace_id: "origin-workspace", coms_project: `boot-${taskId}`, status: "applied", phase: "released", token: "legacy-token",
		created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
		pane_manifest: [
			{ agent_name: "first", instance_id: "a1-first", expected_coms_name: "a1-first", expected_model: "provider/model", label: `${taskId}:a1-first`, step: 1, successor: "a2-second", tab_id: "t1", pane_id: "p1", terminal_id: "term1", status: "released" },
			{ agent_name: "second", instance_id: "a2-second", expected_coms_name: "a2-second", expected_model: "provider/model", label: `${taskId}:a2-second`, step: 2, predecessor: "a1-first", tab_id: "t2", pane_id: "p2", terminal_id: "term2", status: "released" },
		],
	};
	const text = JSON.stringify(manifest, null, 2) + "\n";
	mkdirSync(f.options.stateDir, { recursive: true });
	writeFileSync(join(f.options.stateDir, `${taskId}.json`), text);
	writeFileSync(join(manifest.session_dir, "manifest.json"), text);
	for (const entry of manifest.pane_manifest) f.tabs.push({ tab_id: entry.tab_id, pane_id: entry.pane_id, terminal_id: entry.terminal_id, label: entry.label, cwd: f.cwd });
	for (const [instance, agent_name, summary] of [["a1-first", "first", "Found two issues"], ["a2-second", "second", "Fixed both"]]) {
		writeFileSync(join(manifest.session_dir, `${instance}.result.json`), JSON.stringify({ result: { agent_name, status: "success", summary, detail: "" }, delivery: "not_required", completed_at: "2026-01-01T00:01:00.000Z" }));
	}
	return { taskId, manifest, text, sessionDir: manifest.session_dir };
}

test("a version 1 run can still be inspected, reported and cleaned up, and stays in the version 1 format", async t => {
	const f = fixture(t);
	const legacy = writeVersion1Run(f);
	const status = f.service.status(legacy.taskId);
	assert.deepEqual(status.agents.map(agent => [agent.node_id, agent.persona_name, agent.attempt_id, agent.state]), [["first", "first", undefined, "done"], ["second", "second", undefined, "done"]]);
	assert.deepEqual(status.pending, []);
	assert.match(formatAgentStates(status.agents), /a1-first \(first\): done success: Found two issues/);
	assert.deepEqual(f.service.store.list().map(run => run.task_id), [legacy.taskId]);
	const paths = await f.service.report(legacy.taskId, undefined, true, buildMarkdownReport);
	assert.deepEqual(readJson<any[]>(paths.report_json).map(result => result.agent_name), ["first", "second"]);
	assert.match(readFileSync(paths.report_md!, "utf8"), /### .* first\n/);
	const partial = await f.service.cleanup(legacy.taskId, undefined, false, undefined, undefined, ["FIRST"]);
	assert.equal(partial.phase, "partially-cleaned");
	const full = await f.service.cleanup(legacy.taskId);
	assert.equal(full.status, "cleaned");
	assert.equal(f.tabs.length, 0);
	// Persisted changes keep the version 1 shape: identities are never rewritten in place.
	for (const path of [join(f.options.stateDir, `${legacy.taskId}.json`), join(legacy.sessionDir, "manifest.json")]) {
		const stored = readJson<any>(path);
		assert.equal(stored.version, 1);
		assert.equal(stored.status, "cleaned");
		assert.deepEqual(stored.pane_manifest.map((entry: any) => [entry.agent_name, entry.node_id, entry.persona_name, entry.attempt_id]), [["first", undefined, undefined, undefined], ["second", undefined, undefined, undefined]]);
	}
});

test("an unsupported or malformed manifest fails clearly and its ownership evidence is never rewritten", async t => {
	const f = fixture(t);
	const legacy = writeVersion1Run(f);
	const future = { ...legacy.manifest, version: 3 };
	const indexPath = join(f.options.stateDir, `${legacy.taskId}.json`);
	writeFileSync(indexPath, JSON.stringify(future));
	const before = readFileSync(indexPath, "utf8");
	assert.throws(() => f.service.status(legacy.taskId), /Unsupported bootstrap manifest version 3 for "legacy-run-1": this release reads versions 1 and 2/);
	await assert.rejects(f.service.cleanup(legacy.taskId), /Unsupported bootstrap manifest version 3/);
	await assert.rejects(f.service.report(legacy.taskId, undefined, false, buildMarkdownReport), /Unsupported bootstrap manifest version 3/);
	assert.equal(readFileSync(indexPath, "utf8"), before, "the record is untouched");
	assert.equal(f.tabs.length, 2, "nothing was closed on uncertain ownership");
	assert.deepEqual(f.service.store.list(), [], "unsupported records do not appear as runs");
	// A version 2 manifest must carry complete, unique identities.
	const run = await f.service.generate(f.request);
	const index = join(f.options.stateDir, `${run.task_id}.json`);
	const good = readJson<any>(index);
	for (const [mutate, pattern] of [
		[(m: any) => { delete m.pane_manifest[1].node_id; }, /agent 2: node_id must be a non-empty string/],
		[(m: any) => { m.pane_manifest[1].node_id = "FIRST"; }, /agent 2: duplicate node ID FIRST/],
		[(m: any) => { m.pane_manifest[0].attempt_id = ""; }, /agent 1: attempt_id must be a non-empty string/],
		[(m: any) => { m.pane_manifest[1].instance_id = m.pane_manifest[0].instance_id; }, /duplicate instance/],
		[(m: any) => { m.pane_manifest = {}; }, /Invalid bootstrap manifest/],
	] as Array<[(m: any) => void, RegExp]>) {
		const broken = structuredClone(good);
		mutate(broken);
		writeFileSync(index, JSON.stringify(broken));
		assert.throws(() => f.service.status(run.task_id), pattern);
	}
});

test("retrying a request after changing only the alias thinking level is a different plan", async t => {
	const f = fixture(t);
	const config = join(f.cwd, ".pi", "bootstrap.json");
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nmodel: review\n---\nReview.");
	const setLevel = (thinking?: string) => writeFileSync(config, JSON.stringify({
		modelAliases: { review: { model: "provider/model", thinking } },
	}));
	const request = { ...f.request, request_id: "review-thinking" };
	setLevel("low");
	const run = await f.service.generate(request);
	assert.equal(run.status, "applied");
	assert.equal((await f.service.generate(request)).task_id, run.task_id);
	for (const changedLevel of ["high", undefined]) {
		setLevel(changedLevel);
		await assert.rejects(f.service.generate(request), /different bootstrap plan/);
	}
});

test("the launcher passes the persona thinking level explicitly with an inherited model", async t => {
	const f = fixture(t);
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nthinking: max\n---\nReview.");
	const request = { ...f.request, agents: [f.request.agents[0]] };
	const inherited = { provider: "provider", id: "model" };
	const plan = f.service.plan(request, inherited);
	assert.equal(plan.agents[0].model, "provider/model");
	assert.equal(plan.agents[0].thinking, "max");

	const run = await f.service.generate(request, inherited);
	assert.equal(run.status, "applied");
	const launcher = readFileSync(join(run.session_dir, "a1-first.sh"), "utf8");
	assert.match(launcher, /'--model' 'provider\/model' '--thinking' 'max'/);
});

test("planned nodes carry inbound edges for chains and none for teams without changing records, fingerprints, dry-run or status", async t => {
	const chainNodes = normalizeAgents("chain", [
		{ node_id: "plan", persona: "first", sub_task: "a" },
		{ node_id: "build", persona: "second", sub_task: "b" },
		{ node_id: "check", persona: "first", sub_task: "c" },
	]);
	assert.deepEqual(chainNodes.map(node => [node.node_id, node.inbound_edges]), [
		["plan", []],
		["build", ["plan"]],
		["check", ["build"]],
	]);
	const teamNodes = normalizeAgents("team", [
		{ node_id: "a", persona: "first", sub_task: "x" },
		{ node_id: "b", persona: "second", sub_task: "y" },
	]);
	assert.deepEqual(teamNodes.map(node => [node.node_id, node.inbound_edges]), [
		["a", []],
		["b", []],
	]);

	// Compatibility against literals captured from HEAD before the inbound-edges refactor.
	const f = fixture(t);
	const compatRoot = "/tmp/bootstrap-compat-fp";
	rmSync(compatRoot, { recursive: true, force: true });
	t.after(() => rmSync(compatRoot, { recursive: true, force: true }));
	const cwd = join(compatRoot, "proj");
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "agents", "first.md"), "---\nmodel: provider/model\ntools: read, bash\n---\nFirst persona.");
	writeFileSync(join(cwd, ".pi", "agents", "second.md"), "---\nmodel: provider/model\ntools: read, write\n---\nSecond persona.");
	const coms = join(compatRoot, "coms.ts");
	writeFileSync(coms, "");
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string }> = [];
	let seq = 0;
	const service = new BootstrapService({
		...f.options,
		exec: async (_cmd, args) => {
			const ok = (value: unknown = "") => ({ code: 0, stdout: JSON.stringify({ result: value }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-workspace" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1] };
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sessionDir = join(realpathSync(cwd), ".pi", "agent-sessions", task);
				const cfg = readJson<WorkerConfig>(join(sessionDir, `${instance}.config.json`));
				const ready = { task_id: task, token: cfg.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: cfg.expected_model };
				atomicJson(readyPath(sessionDir, instance), ready);
				const registryDir = join(cfg.coms_dir, "projects", cfg.coms_project, "agents");
				mkdirSync(registryDir, { recursive: true });
				atomicJson(join(registryDir, `${instance}.json`), ready);
				return ok();
			}
			return ok();
		},
	});
	const realCwd = realpathSync(cwd);
	const normalizeValue = (value: unknown, run: { task_id: string; token: string; session_dir: string }) => JSON.parse(
		JSON.stringify(value)
			.replaceAll(run.task_id, "<TASK_ID>")
			.replaceAll(run.token, "<TOKEN>")
			.replaceAll(run.session_dir, "<SESSION_DIR>")
			.replaceAll(realCwd, "<CWD>")
			.replaceAll(f.home, "<HOME>")
			.replaceAll(f.options.extensionDir, "<EXT_DIR>"),
	);
	const reservationFp = (requestId: string) =>
		readJson<{ fingerprint: string }>(join(service.store.indexRoot, `request-${createHash("sha256").update(requestId).digest("hex")}.json`)).fingerprint;

	const mixed = service.plan({
		topology: "graph", task: "Compat mixed", project_cwd: cwd, coms_extension: coms,
		agents: [
			{ node_id: "plan", persona: "first", sub_task: "Plan it" },
			{ kind: "command", node_id: "check", command: "/bin/true", depends_on: ["plan"] },
		],
	}, { provider: "session", id: "model" });
	// Captured on ticket 06 base (272c0d4), including the dispatcher model.
	assert.equal(mixed.fingerprint, "0ef064fd0496c5decb25a838a4507e50e5b164d5a4b974da73f78f697b2913bd");

	const chainReq: GenerateRequest = {
		topology: "chain", task: "Compat chain", project_cwd: cwd, coms_extension: coms, ready_timeout_ms: 100, request_id: "compat-chain",
		agents: [
			{ node_id: "plan", persona: "first", sub_task: "Plan it" },
			{ node_id: "build", persona: "second", sub_task: "Build it" },
			{ node_id: "check", persona: "first", sub_task: "Check it" },
		],
	};
	assert.equal(
		formatPlan(service.plan(chainReq)).replaceAll(realCwd, "<CWD>").replaceAll(realpathSync(compatRoot), "<EXT_DIR>"),
		"chain in <CWD> (workspace: shared_cwd; readiness timeout 100ms; Coms <EXT_DIR>/coms.ts)\n" +
		"  collaboration: independent; failure_policy: independent\n" +
		"  ownership_contract: shared-cwd path declarations are an advisory scheduling contract unless backed by external enforcement or separate workspaces\n" +
		"plan · chain · 3 nodes\n" +
		"◌ plan ──▶ ◌ build ──▶ ◌ check\n" +
		"- a1-plan (step 1): node plan, persona first from <CWD>/.pi/agents/first.md [.pi]\n" +
		"  model provider/model; thinking (default); tools read, bash; allowed skills: none\n" +
		"  task: Plan it\n" +
		"- a2-build (step 2): node build, persona second from <CWD>/.pi/agents/second.md [.pi]\n" +
		"  model provider/model; thinking (default); tools read, write; allowed skills: none\n" +
		"  dependency: require_success\n" +
		"  task: Build it\n" +
		"- a3-check (step 3): node check, persona first from <CWD>/.pi/agents/first.md [.pi]\n" +
		"  model provider/model; thinking (default); tools read, bash; allowed skills: none\n" +
		"  dependency: require_success\n" +
		"  task: Check it",
	);
	const chainRun = await service.generate(chainReq);
	assert.equal(reservationFp("compat-chain"), "63dfc429bdbb32242578d3265aded9e904790ce547afbbbf16bfae215a644263");
	assert.deepEqual(normalizeValue(chainRun.pane_manifest, chainRun), [
		{
			node_id: "plan", persona_name: "first", attempt_id: "a1-plan.1", instance_id: "a1-plan", expected_coms_name: "a1-plan",
			expected_model: "provider/model", label: "<TASK_ID>:a1-plan", step: 1, successor: "a2-build", status: "released",
			tab_id: "t1", pane_id: "p1", terminal_id: "term1",
			host_ref: { tab_id: "t1", pane_id: "p1", terminal_id: "term1", label: "<TASK_ID>:a1-plan" },
		},
		{
			node_id: "build", persona_name: "second", attempt_id: "a2-build.1", instance_id: "a2-build", expected_coms_name: "a2-build",
			expected_model: "provider/model", label: "<TASK_ID>:a2-build", step: 2, predecessor: "a1-plan", successor: "a3-check",
			status: "released", dependency_policy: "require_success", tab_id: "t2", pane_id: "p2", terminal_id: "term2",
			host_ref: { tab_id: "t2", pane_id: "p2", terminal_id: "term2", label: "<TASK_ID>:a2-build" },
		},
		{
			node_id: "check", persona_name: "first", attempt_id: "a3-check.1", instance_id: "a3-check", expected_coms_name: "a3-check",
			expected_model: "provider/model", label: "<TASK_ID>:a3-check", step: 3, predecessor: "a2-build", status: "released",
			dependency_policy: "require_success", tab_id: "t3", pane_id: "p3", terminal_id: "term3",
			host_ref: { tab_id: "t3", pane_id: "p3", terminal_id: "term3", label: "<TASK_ID>:a3-check" },
		},
	]);
	const chainRoster = [
		{ instance_id: "a1-plan", node_id: "plan", persona_name: "first", step: 1, sub_task: "Plan it" },
		{ instance_id: "a2-build", node_id: "build", persona_name: "second", step: 2, sub_task: "Build it" },
		{ instance_id: "a3-check", node_id: "check", persona_name: "first", step: 3, sub_task: "Check it" },
	];
	assert.deepEqual(
		normalizeValue(chainRun.pane_manifest.map(entry => readJson<WorkerConfig>(join(chainRun.session_dir, `${entry.instance_id}.config.json`))), chainRun),
		[
			{
				version: 2, task_id: "<TASK_ID>", token: "<TOKEN>", session_dir: "<CWD>/.pi/agent-sessions/<TASK_ID>", project_cwd: "<CWD>",
				coms_dir: "<HOME>/.pi/coms", coms_project: "boot-<TASK_ID>", instance_id: "a1-plan", node_id: "plan", persona_name: "first",
				attempt_id: "a1-plan.1", persona: "First persona.", expected_model: "provider/model", tools: ["read", "bash"], sub_task: "Plan it",
				topology: "chain", step: 1, successor: "a2-build", collaboration_mode: "independent", failure_policy: "independent", handoff_protocol: 1,
				startup_message: "bootstrap-start:<TOKEN>:a1-plan", ready_timeout_ms: 105100, task: "Compat chain", roster: chainRoster,
			},
			{
				version: 2, task_id: "<TASK_ID>", token: "<TOKEN>", session_dir: "<CWD>/.pi/agent-sessions/<TASK_ID>", project_cwd: "<CWD>",
				coms_dir: "<HOME>/.pi/coms", coms_project: "boot-<TASK_ID>", instance_id: "a2-build", node_id: "build", persona_name: "second",
				attempt_id: "a2-build.1", persona: "Second persona.", expected_model: "provider/model", tools: ["read", "write"], sub_task: "Build it",
				topology: "chain", step: 2, predecessor: "a1-plan", successor: "a3-check", dependency_policy: "require_success",
				collaboration_mode: "independent", failure_policy: "independent", handoff_protocol: 1,
				startup_message: "bootstrap-start:<TOKEN>:a2-build", ready_timeout_ms: 105100, task: "Compat chain", roster: chainRoster,
			},
			{
				version: 2, task_id: "<TASK_ID>", token: "<TOKEN>", session_dir: "<CWD>/.pi/agent-sessions/<TASK_ID>", project_cwd: "<CWD>",
				coms_dir: "<HOME>/.pi/coms", coms_project: "boot-<TASK_ID>", instance_id: "a3-check", node_id: "check", persona_name: "first",
				attempt_id: "a3-check.1", persona: "First persona.", expected_model: "provider/model", tools: ["read", "bash"], sub_task: "Check it",
				topology: "chain", step: 3, predecessor: "a2-build", dependency_policy: "require_success",
				collaboration_mode: "independent", failure_policy: "independent", handoff_protocol: 1,
				startup_message: "bootstrap-start:<TOKEN>:a3-check", ready_timeout_ms: 105100, task: "Compat chain", roster: chainRoster,
			},
		],
	);

	const teamReq: GenerateRequest = {
		topology: "team", task: "Compat team", project_cwd: cwd, coms_extension: coms, ready_timeout_ms: 100, request_id: "compat-team",
		agents: [
			{ node_id: "a", persona: "first", sub_task: "Task A" },
			{ node_id: "b", persona: "second", sub_task: "Task B" },
		],
	};
	assert.equal(
		formatPlan(service.plan(teamReq)).replaceAll(realCwd, "<CWD>").replaceAll(realpathSync(compatRoot), "<EXT_DIR>"),
		"team in <CWD> (workspace: shared_cwd; readiness timeout 100ms; Coms <EXT_DIR>/coms.ts)\n" +
		"  collaboration: independent; failure_policy: independent\n" +
		"  ownership_contract: shared-cwd path declarations are an advisory scheduling contract unless backed by external enforcement or separate workspaces\n" +
		"plan · team · 2 nodes\n" +
		"◌ a\n" +
		"◌ b\n" +
		"- a1-a: node a, persona first from <CWD>/.pi/agents/first.md [.pi]\n" +
		"  model provider/model; thinking (default); tools read, bash; allowed skills: none\n" +
		"  task: Task A\n" +
		"- a2-b: node b, persona second from <CWD>/.pi/agents/second.md [.pi]\n" +
		"  model provider/model; thinking (default); tools read, write; allowed skills: none\n" +
		"  task: Task B",
	);
	const teamRun = await service.generate(teamReq);
	assert.equal(reservationFp("compat-team"), "f8d75559d16ce723321689e78a5e7add84acc26f08e051ceb22ce5ac4d7081e7");
	assert.deepEqual(normalizeValue(teamRun.pane_manifest, teamRun), [
		{
			node_id: "a", persona_name: "first", attempt_id: "a1-a.1", instance_id: "a1-a", expected_coms_name: "a1-a",
			expected_model: "provider/model", label: "<TASK_ID>:a1-a", status: "released", tab_id: "t4", pane_id: "p4", terminal_id: "term4",
			host_ref: { tab_id: "t4", pane_id: "p4", terminal_id: "term4", label: "<TASK_ID>:a1-a" },
		},
		{
			node_id: "b", persona_name: "second", attempt_id: "a2-b.1", instance_id: "a2-b", expected_coms_name: "a2-b",
			expected_model: "provider/model", label: "<TASK_ID>:a2-b", status: "released", tab_id: "t5", pane_id: "p5", terminal_id: "term5",
			host_ref: { tab_id: "t5", pane_id: "p5", terminal_id: "term5", label: "<TASK_ID>:a2-b" },
		},
	]);
	const teamRoster = [
		{ instance_id: "a1-a", node_id: "a", persona_name: "first", sub_task: "Task A" },
		{ instance_id: "a2-b", node_id: "b", persona_name: "second", sub_task: "Task B" },
	];
	assert.deepEqual(
		normalizeValue(teamRun.pane_manifest.map(entry => readJson<WorkerConfig>(join(teamRun.session_dir, `${entry.instance_id}.config.json`))), teamRun),
		[
			{
				version: 2, task_id: "<TASK_ID>", token: "<TOKEN>", session_dir: "<CWD>/.pi/agent-sessions/<TASK_ID>", project_cwd: "<CWD>",
				coms_dir: "<HOME>/.pi/coms", coms_project: "boot-<TASK_ID>", instance_id: "a1-a", node_id: "a", persona_name: "first",
				attempt_id: "a1-a.1", persona: "First persona.", expected_model: "provider/model", tools: ["read", "bash"], sub_task: "Task A",
				topology: "team", collaboration_mode: "independent", failure_policy: "independent",
				startup_message: "bootstrap-start:<TOKEN>:a1-a", ready_timeout_ms: 75100, task: "Compat team", roster: teamRoster,
			},
			{
				version: 2, task_id: "<TASK_ID>", token: "<TOKEN>", session_dir: "<CWD>/.pi/agent-sessions/<TASK_ID>", project_cwd: "<CWD>",
				coms_dir: "<HOME>/.pi/coms", coms_project: "boot-<TASK_ID>", instance_id: "a2-b", node_id: "b", persona_name: "second",
				attempt_id: "a2-b.1", persona: "Second persona.", expected_model: "provider/model", tools: ["read", "write"], sub_task: "Task B",
				topology: "team", collaboration_mode: "independent", failure_policy: "independent",
				startup_message: "bootstrap-start:<TOKEN>:a2-b", ready_timeout_ms: 75100, task: "Compat team", roster: teamRoster,
			},
		],
	);

	await service.generate({
		topology: "chain", task: "Legacy chain", project_cwd: cwd, coms_extension: coms, ready_timeout_ms: 100, request_id: "legacy-chain",
		agents: [{ name: "first", sub_task: "a" }, { name: "second", sub_task: "b" }],
	});
	assert.equal(reservationFp("legacy-chain"), "2c099aedfac8c605854df66f9fbdb35c726fa4b3030c31fa3a07e37efd33aac5");

	await service.generate({
		topology: "team", task: "Legacy team", project_cwd: cwd, coms_extension: coms, ready_timeout_ms: 100, request_id: "legacy-team",
		agents: [{ name: "first", sub_task: "a" }, { name: "second", sub_task: "b" }],
	});
	assert.equal(reservationFp("legacy-team"), "006429304fc0f19bb8b1ee9ca547d339e09b4ceb9edbc1aa7183b9cd52d470c8");

	await t.test("a pure-command request_id reserved before model-independent fingerprints still replays", async () => {
		const request: GenerateRequest = {
			topology: "graph", task: "Compat command replay", project_cwd: cwd, coms_extension: coms, request_id: "old-command",
			agents: [{ kind: "command", node_id: "check", command: "/bin/true" }],
		};
		const originalModel = { provider: "session", id: "model" };
		const run = await service.generate(request, originalModel);
		assert.equal(run.status, "applied", run.error);
		// Captured on 272c0d4, when pure-command reservations still hashed the dispatcher model.
		const oldFingerprint = "9fb1e6d461f1d03d5795c8c67d39a3881d3353f61e3aed2862016df2287c79d7";
		assert.notEqual(reservationFp("old-command"), oldFingerprint);
		assert.equal((await service.generate(request, { provider: "other", id: "model" })).task_id, run.task_id);
		const file = join(service.store.indexRoot, `request-${createHash("sha256").update("old-command").digest("hex")}.json`);
		atomicJson(file, { ...readJson<Record<string, unknown>>(file), fingerprint: oldFingerprint });
		const tabCreations = seq;
		assert.equal((await service.generate(request, originalModel)).task_id, run.task_id);
		await assert.rejects(service.generate(request, { provider: "other", id: "model" }), /different bootstrap plan/);
		await assert.rejects(service.generate({ ...request, agents: [{ ...request.agents[0], args: ["different"] }] }, originalModel), /different bootstrap plan/);
		assert.equal(seq, tabCreations, "replay must not launch another Host terminal");
		assert.equal(reservationFp("old-command"), oldFingerprint, "replay must not rewrite the reservation");
	});
});

function decisionChain(f: ReturnType<typeof fixture>): GenerateRequest {
	return {
		...f.request, topology: "chain", request_id: "review-loop",
		agents: [
			{ persona: "first", node_id: "builder", sub_task: "Build" },
			{
				persona: "second", node_id: "reviewer", sub_task: "Review",
				output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
				decision: { field: "verdict", approve: "approve", reject: "revise", on_reject: "builder" },
			},
		],
	};
}

test("dry run shows a decision loop with its built-in limits", t => {
	const f = fixture(t);
	const request = decisionChain(f);
	const text = formatPlan(f.service.plan(request));
	assert.match(text, /↺ 1\/4.*↺ 1\/4/);
	assert.match(text, /max_revisions: 3 \(built-in\)/);
	assert.match(text, /max_total_attempts: 8 \(built-in\)/);
	assert.match(text, /loop body: builder, reviewer/);
	assert.match(text, /on_exhausted: needs_attention/);
});

test("launch sets Coms hop limit from the bound attempt budget for agents, not command nodes", async t => {
	const f = fixture(t);
	const decisionRun = await f.service.generate(decisionChain(f));
	assert.equal(decisionRun.status, "applied", decisionRun.error);
	const decisionCreates = f.calls.filter(args => args[0] === "tab" && args[1] === "create");
	assert.equal(decisionCreates.length, 2);
	for (const args of decisionCreates) assert.equal(args.some(arg => arg.startsWith("PI_COMS_MAX_HOPS=")), false);
	for (const instance of ["a1-builder", "a2-reviewer"]) {
		const launcher = readFileSync(join(decisionRun.session_dir, `${instance}.sh`), "utf8");
		assert.match(launcher, /export PI_COMS_MAX_HOPS='10'/, "max_total_attempts=8 must set max(5, 8 + 2)");
	}
	const floorRun = await f.service.generate({ ...f.request, agents: [{ name: "first", sub_task: "Only node" }] });
	assert.equal(floorRun.status, "applied", floorRun.error);
	const floorLauncher = readFileSync(join(floorRun.session_dir, "a1-first.sh"), "utf8");
	assert.match(floorLauncher, /export PI_COMS_MAX_HOPS='5'/, "a one-attempt plan stays at the minimum hop limit of five");

	const commandRequest: GenerateRequest = {
		...f.request,
		topology: "graph",
		agents: [{ kind: "command", node_id: "verify", command: process.execPath, args: ["-e", "process.exit(0)"], sub_task: "Verify" }],
	};
	f.behavior.failCreate = f.calls.filter(args => args[0] === "tab" && args[1] === "create").length + 1;
	const commandRun = await f.service.generate(commandRequest);
	assert.equal(commandRun.status, "error");
	const commandCreate = f.calls.filter(args => args[0] === "tab" && args[1] === "create").at(-1)!;
	assert.equal(commandCreate.some(arg => arg.startsWith("PI_COMS_MAX_HOPS=")), false);
	const commandLauncher = readFileSync(join(commandRun.session_dir, "a1-verify.sh"), "utf8");
	assert.doesNotMatch(commandLauncher, /PI_COMS_MAX_HOPS/);
});

test("plans without a decision loop size the Coms hop limit from the node count", async t => {
	const f = fixture(t);
	const agents = Array.from({ length: 6 }, (_, index) => ({
		persona: index % 2 ? "second" : "first",
		node_id: `node-${index + 1}`,
		sub_task: `Work ${index + 1}`,
	}));
	const run = await f.service.generate({ ...f.request, topology: "graph", agents });
	assert.equal(run.status, "applied", run.error);
	const creates = f.calls.filter(args => args[0] === "tab" && args[1] === "create");
	assert.equal(creates.length, 6);
	for (let index = 0; index < agents.length; index++) {
		const launcher = readFileSync(join(run.session_dir, `a${index + 1}-node-${index + 1}.sh`), "utf8");
		assert.match(launcher, /export PI_COMS_MAX_HOPS='8'/, "six nodes plus two must set the hop limit to eight");
	}
});

test("dry run resolves each decision limit independently and fingerprints resolved changes", t => {
	const f = fixture(t);
	const agentDir = join(f.root, "custom-agent");
	mkdirSync(agentDir);
	const service = new BootstrapService({ ...f.options, env: { ...f.options.env, PI_CODING_AGENT_DIR: agentDir } });
	const projectConfig = join(f.cwd, ".pi", "bootstrap.json");
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		graph: { defaults: { maxRevisions: 2, maxTotalAttempts: 20 }, ceilings: { maxRevisions: 4, maxTotalAttempts: 25 } },
	}));
	const request = decisionChain(f);
	const global = service.plan(request);
	assert.match(formatPlan(global), /max_revisions: 2 \(global\)/);
	assert.match(formatPlan(global), /max_total_attempts: 20 \(global\)/);
	assert.ok(global.fingerprint);

	writeFileSync(projectConfig, JSON.stringify({
		graph: { defaults: { maxRevisions: 3 }, ceilings: { maxRevisions: 6, maxTotalAttempts: 22 } },
	}));
	const project = service.plan(request);
	assert.match(formatPlan(project), /max_revisions: 3 \(project\)/);
	assert.match(formatPlan(project), /max_total_attempts: 20 \(global\)/);
	assert.notEqual(project.fingerprint, global.fingerprint);
	assert.equal(service.plan(request).fingerprint, project.fingerprint);
	const reviewer = request.agents[1];
	reviewer.decision!.max_revisions = 4;
	request.max_total_attempts = 21;
	assert.match(formatPlan(service.plan(request)), /max_revisions: 4 \(request\)/);
	assert.match(formatPlan(service.plan(request)), /max_total_attempts: 21 \(request\)/);
	reviewer.decision!.max_revisions = 5;
	assert.throws(() => service.plan(request), /max_revisions.*ceiling \(4\)/);
	reviewer.decision!.max_revisions = 4;
	request.max_total_attempts = 23;
	assert.throws(() => service.plan(request), /max_total_attempts.*ceiling \(22\)/);
});

test("planning checks malformed graph limits even for a team with no decision", t => {
	const f = fixture(t);
	const path = join(f.cwd, ".pi", "bootstrap.json");
	for (const [graph, key] of [
		[null, "graph"],
		[{ ceiling: {} }, "graph.ceiling"],
		[{ Ceilings: {} }, "graph.Ceilings"],
		[{ defaults: [] }, "graph.defaults"],
		[{ ceilings: { maxTotalAttempts: 1.5 } }, "graph.ceilings.maxTotalAttempts"],
		[{ defaults: { maxRevisions: 3 }, ceilings: { maxRevisions: 2 } }, "graph.defaults.maxRevisions"],
	] as const) {
		writeFileSync(path, JSON.stringify({ graph }));
		assert.throws(() => f.service.plan(f.request), error =>
			error instanceof Error && error.message.includes(path) && error.message.includes(`"${key}"`));
	}
});

test("planning checks the decision contract, feedback target and revision bounds", t => {
	const f = fixture(t);
	const request = decisionChain(f);
	const [builder, reviewer] = request.agents;
	const withDecision = (decision: Partial<NonNullable<typeof reviewer.decision>>) => ({
		...request, agents: [builder, { ...reviewer, decision: { ...reviewer.decision!, ...decision } }],
	});
	assert.throws(() => f.service.plan(withDecision({ on_reject: "reviewer" })), /strict ancestor/);
	assert.throws(() => f.service.plan(withDecision({ on_reject: "nonexistent" })), /strict ancestor/);
	assert.throws(() => f.service.plan(withDecision({ max_revisions: 0 })), /max_revisions.*between 1 and 10/);
	assert.throws(() => f.service.plan(withDecision({ approve: "ship_it" })), /output_contract.*enum/);
	assert.throws(() => f.service.plan(withDecision({ reject: "approve" })), /output_contract.*enum/);
	assert.throws(() => f.service.plan(withDecision({ max_revisions: 11 })), /max_revisions.*between 1 and 10/);
	assert.throws(() => f.service.plan(withDecision({ on_exhausted: "invalid" as "failed" })), /on_exhausted.*needs_attention or failed/);
	assert.throws(() => f.service.plan({
		...request, agents: [builder, { name: "second", sub_task: "Review", decision: reviewer.decision }],
	}), /decision.*node-form chains/);
	assert.throws(() => f.service.plan({ ...request, topology: "team" }), /decision.*node-form chains/);
	assert.throws(() => f.service.plan({ ...request, agents: [
		builder, reviewer, { ...reviewer, node_id: "second-reviewer" },
	] }), /loop bodies overlap/);
});

test("decision shorthand defaults, output_contract auto-merge, conflict rejection, and staged plan round-trip", async t => {
	const f = fixture(t);
	const shorthandReq: GenerateRequest = {
		...f.request,
		topology: "graph",
		agents: [
			{ persona: "first", node_id: "builder", sub_task: "Build" },
			{
				persona: "second",
				node_id: "reviewer",
				depends_on: ["builder"],
				sub_task: "Review",
				decision: { on_reject: "builder" },
			},
		],
	};
	const explicitReq: GenerateRequest = {
		...f.request,
		topology: "graph",
		agents: [
			{ persona: "first", node_id: "builder", sub_task: "Build" },
			{
				persona: "second",
				node_id: "reviewer",
				depends_on: ["builder"],
				sub_task: "Review",
				output_contract: {
					required_fields: ["verdict"],
					properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
				},
				decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "builder" },
			},
		],
	};

	const shortPlan = f.service.plan(shorthandReq);
	const explicitPlan = f.service.plan(explicitReq);
	const shortReviewer = shortPlan.agents.find(a => a.node_id === "reviewer")!;
	assert.deepEqual(shortReviewer.decision, {
		field: "verdict",
		approve: "approve",
		reject: "changes_requested",
		on_reject: "builder",
		on_exhausted: "needs_attention",
		loop_body: ["builder", "reviewer"],
		max_revisions: 3,
		max_revisions_source: "built-in",
	});
	assert.deepEqual(shortReviewer.output_contract, {
		required_fields: ["verdict"],
		properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
	});
	assert.equal(shortPlan.fingerprint, explicitPlan.fingerprint, "shorthand defaults must match explicit decision+contract fingerprint");

	// Existing output_contract fields/artifacts are preserved when auto-merging verdict.
	const mergedReq: GenerateRequest = {
		...shorthandReq,
		agents: [
			shorthandReq.agents[0],
			{
				...shorthandReq.agents[1],
				output_contract: {
					required_fields: ["notes"],
					properties: { notes: { type: "string" } },
					require_artifacts: true,
				},
			},
		],
	};
	const mergedReviewer = f.service.plan(mergedReq).agents.find(a => a.node_id === "reviewer")!;
	assert.deepEqual(mergedReviewer.output_contract, {
		required_fields: ["notes", "verdict"],
		properties: {
			notes: { type: "string" },
			verdict: { type: "string", enum: ["approve", "changes_requested"] },
		},
		require_artifacts: true,
	});

	// Already-explicit required:true property keeps output_contract unmutated.
	const requiredPropReq: GenerateRequest = {
		...shorthandReq,
		agents: [
			shorthandReq.agents[0],
			{
				...shorthandReq.agents[1],
				output_contract: {
					properties: { verdict: { type: "string", required: true, enum: ["approve", "changes_requested"] } },
				},
			},
		],
	};
	const requiredPropReviewer = f.service.plan(requiredPropReq).agents.find(a => a.node_id === "reviewer")!;
	assert.equal(requiredPropReviewer.output_contract?.required_fields, undefined);

	// Conflicting explicit output_contract.properties[field] fails planning closed.
	for (const badContract of [
		{ required_fields: ["verdict"], properties: { verdict: { type: "boolean" as const } } },
		{ required_fields: ["verdict"], properties: { verdict: { type: "string" as const, enum: ["approve", "reject"] } } },
		{ required_fields: ["verdict"], properties: { verdict: { type: "string" as const, enum: ["approve", "changes_requested", "extra"] } } },
		{ required_fields: ["verdict"], properties: { verdict: { type: "string" as const, enum: ["approve", "changes_requested"], min_length: 10 } } },
	]) {
		assert.throws(() => f.service.plan({
			...shorthandReq,
			agents: [shorthandReq.agents[0], { ...shorthandReq.agents[1], output_contract: badContract }],
		}), /output_contract.*enum/);
	}
	assert.throws(() => f.service.plan({
		...shorthandReq,
		agents: [shorthandReq.agents[0], { ...shorthandReq.agents[1], decision: { approve: "same", reject: "same", on_reject: "builder" } }],
	}), /approve and reject/);

	// Staged plan round-trip works with shorthand decision.
	const staged = f.service.stagePlan(shorthandReq);
	const launched = await f.service.generateFromPlanId(staged.plan_id, "staged-shorthand-1");
	assert.equal(launched.status, "applied", launched.error);
	assert.equal(launched.review_plan?.loops[0]?.field, "verdict");
	assert.equal(launched.review_plan?.loops[0]?.approve, "approve");
	assert.equal(launched.review_plan?.loops[0]?.reject, "changes_requested");
});

test("reject_exit_codes planning validation allows deduplicated 1..255 on command nodes and rejects invalid or agent usage", t => {
	const f = fixture(t);
	// Forbidden on agent nodes
	assert.throws(() => f.service.plan({
		...f.request,
		topology: "graph",
		agents: [
			{ persona: "first", node_id: "builder", sub_task: "Build" },
			{ persona: "second", node_id: "reviewer", depends_on: ["builder"], sub_task: "Review", decision: { on_reject: "builder", reject_exit_codes: [1] } },
		],
	}), /reviewer.*reject_exit_codes/i);

	// Invalid reject_exit_codes values on command nodes fail planning closed
	for (const badCodes of [[], [0], [256], [-1], [1.5], ["1"], null] as unknown[]) {
		assert.throws(() => f.service.plan({
			...f.request,
			topology: "graph",
			agents: [
				{ persona: "first", node_id: "builder", sub_task: "Build" },
				{ kind: "command", node_id: "gate", command: process.execPath, depends_on: ["builder"], decision: { on_reject: "builder", reject_exit_codes: badCodes as number[] } },
			],
		}), /reject_exit_codes/);
	}

	// Valid reject_exit_codes deduplicates & sorts and auto-merges output_contract
	const cmdPlan = f.service.plan({
		...f.request,
		topology: "graph",
		agents: [
			{ persona: "first", node_id: "builder", sub_task: "Build" },
			{ kind: "command", node_id: "gate", command: process.execPath, depends_on: ["builder"], decision: { on_reject: "builder", reject_exit_codes: [2, 1, 2] } },
		],
	});
	const gate = cmdPlan.agents.find(a => a.node_id === "gate")!;
	assert.deepEqual(gate.decision?.reject_exit_codes, [1, 2]);
	assert.equal(gate.decision?.field, "verdict");
	assert.equal(gate.decision?.approve, "approve");
	assert.equal(gate.decision?.reject, "changes_requested");
	assert.deepEqual(gate.output_contract, {
		required_fields: ["verdict"],
		properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
	});
});

test("a decision verdict must be a required output field", t => {
	const f = fixture(t);
	const request = decisionChain(f);
	const reviewer = request.agents[1];
	const verdict = reviewer.output_contract!.properties!.verdict;
	reviewer.output_contract = { properties: { verdict } };
	assert.throws(() => f.service.plan(request), /output_contract.*verdict.*required/);

	reviewer.output_contract = { properties: { verdict: { ...verdict, required: true } } };
	assert.match(formatPlan(f.service.plan(request)), /decision: verdict approves/);
});

test("a built-in limit above a ceiling suggests setting a default", t => {
	const f = fixture(t);
	const path = join(f.cwd, ".pi", "bootstrap.json");
	const request = decisionChain(f);
	writeFileSync(path, JSON.stringify({ graph: { ceilings: { maxRevisions: 2 } } }));
	assert.throws(() => f.service.plan(request), /max_revisions.*built-in.*ceiling.*set a default.*graph.defaults.maxRevisions/i);
	writeFileSync(path, JSON.stringify({ graph: { ceilings: { maxTotalAttempts: 7 } } }));
	assert.throws(() => f.service.plan(request), /max_total_attempts.*built-in.*ceiling.*set a default.*graph.defaults.maxTotalAttempts/i);
});

test("staged dry-run plans persist under staged-plans, enforce TTL/lazy pruning, and fail closed on traversal, corruption, FIFOs, symlinks, and drift", async t => {
	t.mock.timers.enable({ apis: ["Date"], now: 10_000_000_000 });
	const f = fixture(t);
	const outsideMarker = join(f.root, "state", "outside-marker.json");
	mkdirSync(join(f.root, "state"), { recursive: true });
	writeFileSync(outsideMarker, JSON.stringify({ keep: true }));

	const req: GenerateRequest = {
		topology: "graph",
		task: "Staged plan test",
		project_cwd: f.cwd,
		agents: [
			{ node_id: "step1", persona: "first", sub_task: "Do work" },
		],
	};

	const staged = f.service.stagePlan(req, { provider: "provider", id: "model" });
	assert.match(staged.plan_id, /^plan-[0-9a-f]{32}$/);
	const stagedDir = join(f.service.store.indexRoot, "staged-plans");
	const stagedFile = join(stagedDir, `${staged.plan_id}.json`);
	assert.equal(existsSync(stagedFile), true);
	assert.equal(statSync(stagedFile).mode & 0o777, 0o600);
	assert.equal(staged.plan.topology, "graph");

	// Same plan_id + request_id launches once and replays idempotently.
	const launched1 = await f.service.generateFromPlanId(staged.plan_id, "staged-req-1", { provider: "provider", id: "model" });
	assert.equal(launched1.status, "applied");
	const createCountAfterFirst = f.calls.filter(c => c[0] === "tab" && c[1] === "create").length;
	const launched2 = await f.service.generateFromPlanId(staged.plan_id, "staged-req-1", { provider: "provider", id: "model" });
	assert.equal(launched2.task_id, launched1.task_id);
	assert.equal(f.calls.filter(c => c[0] === "tab" && c[1] === "create").length, createCountAfterFirst);

	// Drift detection: changing persona model, skills, OR persona body content fails closed.
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/other-model\ntools: read,bash\n---\nExact persona first\n");
	await assert.rejects(
		() => f.service.generateFromPlanId(staged.plan_id, "staged-req-drift-1", { provider: "provider", id: "model" }),
		/drifted since dry_run.*dry_run: true/i,
	);
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/model\nskills: \ntools: read,bash\n---\nExact persona first\n");
	await assert.rejects(
		() => f.service.generateFromPlanId(staged.plan_id, "staged-req-drift-2", { provider: "provider", id: "model" }),
		/drifted since dry_run/i,
	);
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/model\ntools: read,bash\n---\nChanged persona instructions!\n");
	// Post-launch retry with the already-launched request_id answers from the existing reservation despite drift.
	const replayedDuringDrift = await f.service.generateFromPlanId(staged.plan_id, "staged-req-1", { provider: "provider", id: "model" });
	assert.equal(replayedDuringDrift.task_id, launched1.task_id);
	await assert.rejects(
		() => f.service.generateFromPlanId(staged.plan_id, "staged-req-drift-3", { provider: "provider", id: "model" }),
		/drifted since dry_run/i,
	);
	// Whitespace-only body edit (same trimmed systemPrompt) also triggers drift via carried contentSha256.
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/model\ntools: read,bash\n---\nExact persona first   \n\n");
	assert.equal(scanAgents(f.cwd)[0]?.contentSha256, createHash("sha256").update("---\nname: first\nmodel: provider/model\ntools: read,bash\n---\nExact persona first   \n\n", "utf8").digest("hex"));
	await assert.rejects(
		() => f.service.generateFromPlanId(staged.plan_id, "staged-req-drift-ws", { provider: "provider", id: "model" }),
		/drifted since dry_run/i,
	);
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/model\ntools: read,bash\n---\nExact persona first\n");
	const launchedDefault = await f.service.generateFromPlanId(staged.plan_id, undefined, { provider: "provider", id: "model" });
	assert.equal(launchedDefault.status, "applied");

	// Simple-identifier / traversal rejection.
	for (const badId of ["", "../outside-marker", "a/b", "a\\b", "/etc/passwd", "..", ".hidden"]) {
		await assert.rejects(
			() => f.service.generateFromPlanId(badId, "bad-id"),
			/plan_id|non-empty|simple identifier/i,
		);
	}

	// Corrupt, missing prereq_digest, future-dated created_at, oversized, symlinked, and FIFO staged plan files fail closed without blocking.
	writeFileSync(join(stagedDir, "corrupt-plan.json"), "{not-json");
	await assert.rejects(() => f.service.generateFromPlanId("corrupt-plan", "c1"), /Unusable staged plan/i);

	const { prereq_digest: _omitPrereq, ...withoutPrereq } = readJson<any>(stagedFile);
	writeFileSync(join(stagedDir, "missing-prereq.json"), JSON.stringify({ ...withoutPrereq, plan_id: "missing-prereq" }));
	await assert.rejects(() => f.service.generateFromPlanId("missing-prereq", "c1b"), /prerequisite digest/i);

	writeFileSync(join(stagedDir, "future-created.json"), JSON.stringify({
		...readJson<any>(stagedFile),
		plan_id: "future-created",
		created_at: new Date(Date.now() + STAGED_PLAN_MAX_CLOCK_SKEW_MS + 60_000).toISOString(),
		expires_at: new Date(Date.now() + STAGED_PLAN_MAX_CLOCK_SKEW_MS + 120_000).toISOString(),
	}));
	await assert.rejects(() => f.service.generateFromPlanId("future-created", "c1c"), /invalid TTL window/i);

	writeFileSync(join(stagedDir, "tampered-ttl.json"), JSON.stringify({
		...readJson<any>(stagedFile),
		plan_id: "tampered-ttl",
		expires_at: new Date(Date.now() + STAGED_PLAN_TTL_MS * 10).toISOString(),
	}));
	await assert.rejects(() => f.service.generateFromPlanId("tampered-ttl", "c2"), /invalid TTL window/i);

	writeFileSync(join(stagedDir, "oversized-plan.json"), "x".repeat(STAGED_PLAN_MAX_BYTES + 64));
	await assert.rejects(() => f.service.generateFromPlanId("oversized-plan", "c3"), /oversized/i);

	const linkTarget = join(f.root, "outside-staged.json");
	writeFileSync(linkTarget, readFileSync(stagedFile));
	symlinkSync(linkTarget, join(stagedDir, "linked-plan.json"));
	await assert.rejects(() => f.service.generateFromPlanId("linked-plan", "c4"), /symlink/i);

	const fifoPlan = join(stagedDir, "fifo-plan.json");
	execFileSync("mkfifo", [fifoPlan], { timeout: 5_000 });
	await assert.rejects(() => f.service.generateFromPlanId("fifo-plan", "c5"), /non-regular file|blocking read/i);

	// Orphaned *.tmp pruning: old .tmp is pruned while fresh .tmp is kept.
	const oldTmp = join(stagedDir, "plan-old.json.1.tmp");
	const freshTmp = join(stagedDir, "plan-fresh.json.2.tmp");
	writeFileSync(oldTmp, "partial");
	writeFileSync(freshTmp, "partial");
	const nowSec = Date.now() / 1000;
	const expiredMtimeSec = nowSec - 10;
	const freshMtimeSec = nowSec + (STAGED_PLAN_TTL_MS / 1000);
	utimesSync(oldTmp, expiredMtimeSec, expiredMtimeSec);
	utimesSync(freshTmp, freshMtimeSec, freshMtimeSec);

	// Expiry and lazy pruning: advance clock past 1 hour TTL, stage a second plan, and verify expired plan, future-dated plan, and old .tmp are pruned while outside, fresh .tmp & symlink/FIFO files are left alone.
	t.mock.timers.tick(STAGED_PLAN_TTL_MS);
	// Existing request_id reservations replay cleanly even after staged plan TTL expires.
	assert.equal((await f.service.generateFromPlanId(staged.plan_id, "staged-req-1")).task_id, launched1.task_id);
	assert.equal((await f.service.generateFromPlanId(staged.plan_id, undefined)).task_id, launchedDefault.task_id);
	await assert.rejects(() => f.service.generateFromPlanId(staged.plan_id, "expired-launch"), /expired.*dry_run: true/i);
	assert.equal(existsSync(stagedFile), false);
	// Even after stagedFile was pruned, explicit launched request_id still replays the existing run.
	assert.equal((await f.service.generateFromPlanId(staged.plan_id, "staged-req-1")).task_id, launched1.task_id);

	const staged2 = f.service.stagePlan(req, { provider: "provider", id: "model" });
	assert.equal(existsSync(join(stagedDir, `${staged2.plan_id}.json`)), true);
	assert.equal(existsSync(join(stagedDir, "future-created.json")), false, "future-dated staged plan must be pruned");
	assert.equal(existsSync(oldTmp), false, "expired orphaned .tmp must be pruned");
	assert.equal(existsSync(freshTmp), true, "fresh .tmp must not be pruned");
	assert.equal(existsSync(outsideMarker), true, "pruning must never delete outside staged-plans");
	assert.equal(existsSync(linkTarget), true, "pruning must never follow symlinks");

	// Reservation/plan_id mismatch & missing/corrupt/old-style reservations:
	// 1. Different missing plan_id with an already-launched request_id must fail "not found or expired", never replay plan A.
	await assert.rejects(
		() => f.service.generateFromPlanId("plan-" + "0".repeat(32), "staged-req-1"),
		/not found or expired/i,
	);
	// 2. Corrupt staged file for a different plan_id with an already-launched request_id must fail cleanly, never replay plan A.
	const corruptOtherId = "plan-" + "f".repeat(32);
	writeFileSync(join(stagedDir, `${corruptOtherId}.json`), "{broken");
	await assert.rejects(
		() => f.service.generateFromPlanId(corruptOtherId, "staged-req-1"),
		/Unusable staged plan/i,
	);
	// 3. Different valid staged plan_id (even with identical request parameters, or different task) must fail "different bootstrap plan".
	const stagedDiffTask = f.service.stagePlan({ ...req, task: "Other task" }, { provider: "provider", id: "model" });
	await assert.rejects(
		() => f.service.generateFromPlanId(stagedDiffTask.plan_id, "staged-req-1", { provider: "provider", id: "model" }),
		/different bootstrap plan/i,
	);
	const stagedSameReq = f.service.stagePlan(req, { provider: "provider", id: "model" });
	await assert.rejects(
		() => f.service.generateFromPlanId(stagedSameReq.plan_id, "staged-req-1", { provider: "provider", id: "model" }),
		/different bootstrap plan/i,
	);
	// 4. Old-style reservation without plan_id: replays ONLY when staged file is readable & fingerprint matches; fails when missing/corrupt/mismatched.
	const legacyReqId = "legacy-no-plan-id-req";
	const legacyReqKey = createHash("sha256").update(legacyReqId).digest("hex");
	const legacyReqPath = join(f.service.store.indexRoot, `request-${legacyReqKey}.json`);
	const stagedForLegacy = f.service.stagePlan(req, { provider: "provider", id: "model" });
	const stagedRec = readJson<any>(join(stagedDir, `${stagedForLegacy.plan_id}.json`));
	writeFileSync(legacyReqPath, JSON.stringify({ fingerprint: stagedRec.fingerprint, task_id: launched1.task_id }));
	assert.equal((await f.service.generateFromPlanId(stagedForLegacy.plan_id, legacyReqId)).task_id, launched1.task_id);
	// Mismatched fingerprint on another valid staged plan fails closed:
	await assert.rejects(
		() => f.service.generateFromPlanId(stagedDiffTask.plan_id, legacyReqId, { provider: "provider", id: "model" }),
		/different bootstrap plan/i,
	);
	// Missing or corrupt staged plan file against an old-style reservation without plan_id fails closed:
	writeFileSync(join(stagedDir, `${stagedForLegacy.plan_id}.json`), "{corrupt");
	await assert.rejects(
		() => f.service.generateFromPlanId(stagedForLegacy.plan_id, legacyReqId),
		/Unusable staged plan/i,
	);
	rmSync(join(stagedDir, `${stagedForLegacy.plan_id}.json`), { force: true });
	await assert.rejects(
		() => f.service.generateFromPlanId(stagedForLegacy.plan_id, legacyReqId),
		/not found or expired/i,
	);
});

test("waitForStatus waits out cleanup_settle_ms on succeeded on_success runs (bounded by wait_ms) and skips wait on errors or wait_ms=0", async t => {
	const f = fixture(t);
	// 1. wait_ms > cleanup_settle_ms: waits out settle window and completes automatic cleanup before returning.
	const run = await f.service.generate({
		topology: "graph",
		task: "Settle wait test",
		project_cwd: f.cwd,
		cleanup: "on_success",
		cleanup_settle_ms: 60,
		request_id: "settle-wait-1",
		agents: [{ node_id: "only", persona: "first", sub_task: "Work" }],
	}, { provider: "provider", id: "model" });
	const cfg = readJson<WorkerConfig>(join(run.session_dir, "a1-only.config.json"));
	atomicJson(resultPath(run.session_dir, cfg.instance_id), completionRecord(cfg, {
		node_id: "only", agent_name: "first", status: "success", summary: "Done", detail: "",
	}, "not_required", new Date().toISOString()));

	// wait_ms = 0 does not wait out cleanup_settle_ms.
	const immediate = await f.service.waitForStatus(run.task_id, 0, f.cwd);
	assert.equal(immediate.manifest.status, "applied");
	assert.equal(immediate.timed_out, false);

	// wait_ms = 20 expires before 60ms settle window completes.
	const shortWait = await f.service.waitForStatus(run.task_id, 20, f.cwd);
	assert.equal(shortWait.manifest.status, "applied");
	assert.equal(shortWait.timed_out, true);
	assert.match(shortWait.cleanup_wait_reason ?? "", /cleanup_settle_ms/);

	// wait_ms = 2000 completes settle wait and auto-cleans before returning.
	const fullWait = await f.service.waitForStatus(run.task_id, 2000, f.cwd);
	assert.equal(fullWait.timed_out, false);
	assert.equal(fullWait.manifest.status, "cleaned");
	assert.equal(fullWait.manifest.cleanup_trigger, "auto");

	// 2. Non-succeeded terminal outcome returns immediately without waiting out cleanup_settle_ms.
	const failedRun = await f.service.generate({
		topology: "graph",
		task: "Settle skip on failure",
		project_cwd: f.cwd,
		cleanup: "on_success",
		cleanup_settle_ms: 5000,
		request_id: "settle-wait-fail",
		agents: [{ node_id: "only", persona: "first", sub_task: "Work" }],
	}, { provider: "provider", id: "model" });
	const failCfg = readJson<WorkerConfig>(join(failedRun.session_dir, "a1-only.config.json"));
	atomicJson(resultPath(failedRun.session_dir, failCfg.instance_id), completionRecord(failCfg, {
		node_id: "only", agent_name: "first", status: "failure", summary: "Broke", detail: "",
	}, "not_required", new Date().toISOString()));
	const t0 = Date.now();
	const failedStatus = await f.service.waitForStatus(failedRun.task_id, 3000, f.cwd);
	assert.ok(Date.now() - t0 < 2000, "failed run should return immediately without waiting 5000ms settle");
	assert.equal(failedStatus.timed_out, false);
	assert.equal(failedStatus.manifest.status, "applied");

	// 3. Live agent with settled handoff claim but pending delivery flag never holds waitForStatus up to wait_ms.
	const pendingDelivRun = await f.service.generate({
		topology: "chain",
		task: "Live pending delivery",
		project_cwd: f.cwd,
		cleanup: "on_success",
		cleanup_settle_ms: 20,
		request_id: "settle-wait-pending-delivery",
		agents: [
			{ node_id: "n1", persona: "first", sub_task: "Step 1" },
			{ node_id: "n2", persona: "second", sub_task: "Step 2" },
		],
	}, { provider: "provider", id: "model" });
	const firstCfg = readJson<WorkerConfig>(join(pendingDelivRun.session_dir, "a1-n1.config.json"));
	const secondCfg = readJson<WorkerConfig>(join(pendingDelivRun.session_dir, "a2-n2.config.json"));
	const firstResPath = resultPath(firstCfg.session_dir, firstCfg.instance_id);
	const firstCompletion = completionRecord(firstCfg, {
		node_id: "n1", agent_name: "first", status: "success", summary: "Done 1", detail: "",
	}, "pending", new Date().toISOString());
	atomicJson(firstResPath, firstCompletion);
	const offer = offerHandoff(firstCfg, firstCompletion, firstResPath);
	atomicJson(handoffClaimPath(secondCfg.session_dir, secondCfg.instance_id), {
		version: 1,
		handoff_id: offer.handoff_id,
		state: "accepted",
		run_id: secondCfg.task_id,
		source: { node_id: firstCfg.node_id, attempt_id: firstCfg.attempt_id, instance_id: firstCfg.instance_id, session_id: `session-${firstCfg.instance_id}` },
		destination: offer.destination,
		input_digest: offer.input_digest,
		offer: "matched",
		accepted_at: new Date().toISOString(),
	});
	atomicJson(resultPath(secondCfg.session_dir, secondCfg.instance_id), completionRecord(secondCfg, {
		node_id: "n2", agent_name: "second", status: "success", summary: "Done 2", detail: "",
	}, "not_required", new Date().toISOString()));
	const t1 = Date.now();
	const pendingDelivStatus = await f.service.waitForStatus(pendingDelivRun.task_id, 10_000, f.cwd);
	assert.ok(Date.now() - t1 < 3000, "pending delivery on live agent must not hold waitForStatus for wait_ms");
	assert.equal(pendingDelivStatus.timed_out, false);
	assert.deepEqual(pendingDelivStatus.pending, []);
	assert.match(pendingDelivStatus.cleanup_wait_reason ?? "", /delivery \(pending\) to settle/);

	// 4. Cleanup-settle hold with unparseable completed_at is capped at cleanup_settle_ms + slack (never full wait_ms).
	const badTsRun = await f.service.generate({
		topology: "graph",
		task: "Capped settle hold",
		project_cwd: f.cwd,
		cleanup: "on_success",
		cleanup_settle_ms: 40,
		request_id: "settle-wait-bad-ts",
		agents: [{ node_id: "only", persona: "first", sub_task: "Work" }],
	}, { provider: "provider", id: "model" });
	const badTsCfg = readJson<WorkerConfig>(join(badTsRun.session_dir, "a1-only.config.json"));
	atomicJson(resultPath(badTsCfg.session_dir, badTsCfg.instance_id), {
		...completionRecord(badTsCfg, { node_id: "only", agent_name: "first", status: "success", summary: "Done", detail: "" }, "not_required", "invalid-timestamp"),
		completed_at: "not-a-date",
	});
	const t2 = Date.now();
	const cappedStatus = await f.service.waitForStatus(badTsRun.task_id, 10_000, f.cwd);
	assert.ok(Date.now() - t2 < 3000, "cleanup-settle hold must be capped at cleanup_settle_ms + slack");
	assert.equal(cappedStatus.timed_out, false);
	assert.equal(cappedStatus.manifest.status, "applied");
	assert.match(cappedStatus.cleanup_wait_reason ?? "", /cleanup_settle_ms/);
});

test("isolation policy validation rejects malformed bootstrap.json, FIFOs, symlinks, and bad persona frontmatter", t => {
	const f = fixture(t);
	const projectConfig = join(f.cwd, ".pi", "bootstrap.json");
	const globalConfig = join(f.home, ".pi", "agent", "bootstrap.json");
	mkdirSync(dirname(globalConfig), { recursive: true });

	for (const [isolation, key] of [
		[null, "isolation"],
		[[], "isolation"],
		["isolated", "isolation"],
		[{ inherit_extensions: true }, "isolation.inherit_extensions"],
		[{ unknownKey: false }, "isolation.unknownKey"],
		[{ inheritExtensions: "true" }, "isolation.inheritExtensions"],
		[{ inheritMcp: 1 }, "isolation.inheritMcp"],
	] as const) {
		writeFileSync(projectConfig, JSON.stringify({ isolation }));
		assert.throws(() => f.service.plan(f.request), error =>
			error instanceof Error && error.message.includes(projectConfig) && error.message.includes(`"${key}"`));
	}
	rmSync(projectConfig, { force: true });

	// Global bootstrap.json also fails closed on malformed isolation.
	writeFileSync(globalConfig, JSON.stringify({ isolation: { inheritMcp: "yes" } }));
	assert.throws(() => f.service.plan(f.request), error =>
		error instanceof Error && error.message.includes(globalConfig) && error.message.includes('"isolation.inheritMcp"'));
	rmSync(globalConfig, { force: true });

	// Symlinked bootstrap.json and symlinked parent dirs pointing to regular files are read safely;
	// dangling bootstrap.json symlinks fail closed (never silently fall back to {}),
	// genuinely absent bootstrap.json stays "no config",
	// FIFOs (including symlinks to FIFOs) and directories are still refused without blocking,
	// while readStartupJson itself keeps rejecting symlinks for startup/run-discovery records.
	const target = join(f.root, "real-bootstrap.json");
	writeFileSync(target, JSON.stringify({ isolation: { inheritExtensions: true } }));
	symlinkSync(target, projectConfig);
	assert.equal(f.service.plan(f.request).agents[0].inherit_extensions, true);
	assert.throws(() => readStartupJson(projectConfig, "startup record"), /symlink/i);
	rmSync(projectConfig, { force: true });

	// Genuinely absent bootstrap.json (ENOENT on path itself, no symlink) falls back to defaults.
	assert.equal(f.service.plan(f.request).agents[0].inherit_extensions, false);
	assert.equal(f.service.plan(f.request).agents[0].inherit_mcp, false);

	// Dangling project or global bootstrap.json symlink must fail closed rather than silently falling back to {}.
	symlinkSync(join(f.root, "missing-bootstrap-target.json"), projectConfig);
	assert.throws(() => f.service.plan(f.request), /configuration file could not be read|unresolvable symlink/i);
	rmSync(projectConfig, { force: true });
	symlinkSync(join(f.root, "missing-global-target.json"), globalConfig);
	assert.throws(() => f.service.plan(f.request), /configuration file could not be read|unresolvable symlink/i);
	rmSync(globalConfig, { force: true });

	const fifoTarget = join(f.root, "config.fifo");
	execFileSync("mkfifo", [fifoTarget], { timeout: 5_000 });
	execFileSync("mkfifo", [projectConfig], { timeout: 5_000 });
	assert.throws(() => f.service.plan(f.request), /non-regular file|configuration file could not be read/i);
	rmSync(projectConfig, { force: true });
	symlinkSync(fifoTarget, projectConfig);
	assert.throws(() => f.service.plan(f.request), /non-regular file|configuration file could not be read/i);
	rmSync(projectConfig, { force: true });
	mkdirSync(projectConfig);
	assert.throws(() => f.service.plan(f.request), /non-regular file|configuration file could not be read/i);
	rmSync(projectConfig, { recursive: true, force: true });

	// Symlinked parent directory (.pi -> real-pi-dir) with regular bootstrap.json also works.
	const realPiDir = join(f.root, "real-pi-dir");
	mkdirSync(join(realPiDir, "agents"), { recursive: true });
	writeFileSync(join(realPiDir, "agents", "first.md"), readFileSync(join(f.cwd, ".pi", "agents", "first.md"), "utf8"));
	writeFileSync(join(realPiDir, "agents", "second.md"), readFileSync(join(f.cwd, ".pi", "agents", "second.md"), "utf8"));
	writeFileSync(join(realPiDir, "bootstrap.json"), JSON.stringify({ isolation: { inheritMcp: true } }));
	const symProj = join(f.root, "sym-proj");
	mkdirSync(symProj, { recursive: true });
	symlinkSync(realPiDir, join(symProj, ".pi"));
	const symPreview = f.service.plan({ ...f.request, project_cwd: symProj, coms_extension: join(f.cwd, "extensions", "coms.ts") });
	assert.equal(symPreview.agents[0].inherit_mcp, true);

	// Malformed persona frontmatter fails planning with persona file and field name.
	const badPersona = join(f.cwd, ".pi", "agents", "first.md");
	writeFileSync(badPersona, "---\nname: first\nmodel: provider/model\ninherit_extensions: yes\n---\nPrompt.\n");
	assert.throws(() => f.service.plan(f.request), error =>
		error instanceof Error && error.message.includes(badPersona) && error.message.includes('"inherit_extensions"'));
	writeFileSync(badPersona, "---\nname: first\nmodel: provider/model\ninherit_mcp: 0\n---\nPrompt.\n");
	assert.throws(() => f.service.plan(f.request), error =>
		error instanceof Error && error.message.includes(badPersona) && error.message.includes('"inherit_mcp"'));
});

test("isolation precedence, launcher flags, legacy fingerprints, and staged plan drift", async t => {
	const f = fixture(t);
	const projectConfig = join(f.cwd, ".pi", "bootstrap.json");
	const globalConfig = join(f.home, ".pi", "agent", "bootstrap.json");
	mkdirSync(dirname(globalConfig), { recursive: true });
	const extraExt = join(f.cwd, "extensions", "extra.ts");
	writeFileSync(extraExt, "export default function () {}\n");

	// Built-in defaults: isolated extensions, disabled MCP, --no-skills when skills: is empty, explicit -e only for coms, persona ext, worker.
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/model\nskills:\nextensions: extra\n---\nFirst.\n");
	writeFileSync(join(f.cwd, ".pi", "agents", "second.md"), "---\nname: second\nmodel: provider/model\nskills: alpha\n---\nSecond.\n");
	const defaultRun = await f.service.generate(f.request);
	assert.equal(defaultRun.status, "applied", defaultRun.error);
	const firstSh = readFileSync(join(defaultRun.session_dir, "a1-first.sh"), "utf8");
	const secondSh = readFileSync(join(defaultRun.session_dir, "a2-second.sh"), "utf8");
	for (const flag of ["'--no-extensions'", "'--no-mcp'", "'--no-prompt-templates'", "'--no-themes'", "'--offline'", "'--no-skills'"]) {
		assert.ok(firstSh.includes(flag), `missing ${flag} in ${firstSh}`);
	}
	const expectedExtArgs = `'-e' ${shellQuote(realpathSync(join(f.cwd, "extensions", "coms.ts")))} '-e' ${shellQuote(realpathSync(extraExt))} '-e' ${shellQuote(realpathSync(join(f.options.extensionDir, "bootstrap", "worker.ts")))}`;
	assert.ok(firstSh.includes(expectedExtArgs), `expected explicit -e args in ${firstSh}`);
	assert.equal(firstSh.match(/ '-e' /g)?.length, 3, "only coms, declared extension, and worker must get -e flags");
	assert.ok(secondSh.includes("'--no-extensions'"));
	assert.ok(secondSh.includes("'--no-mcp'"));
	assert.equal(secondSh.includes("'--no-skills'"), false, "non-empty allowed_skills must not pass --no-skills");

	// Precedence: persona -> project -> global -> (false, false).
	writeFileSync(globalConfig, JSON.stringify({ isolation: { inheritExtensions: true, inheritMcp: true } }));
	writeFileSync(projectConfig, JSON.stringify({ isolation: { inheritExtensions: false } }));
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/model\ninherit_extensions: true\ninherit_mcp: false\n---\nFirst.\n");
	writeFileSync(join(f.cwd, ".pi", "agents", "second.md"), "---\nname: second\nmodel: provider/model\n---\nSecond.\n");
	const preview = f.service.plan(f.request);
	assert.equal(preview.agents[0].inherit_extensions, true);  // persona true overrides project false
	assert.equal(preview.agents[0].inherit_mcp, false);        // persona false overrides global true
	assert.equal(preview.agents[1].inherit_extensions, false); // project false overrides global true
	assert.equal(preview.agents[1].inherit_mcp, true);         // global true inherited when project & persona omit

	const staged = f.service.stagePlan(f.request);
	const stagedRun = await f.service.generateFromPlanId(staged.plan_id, "iso-prec-1");
	assert.equal(stagedRun.status, "applied");
	const precFirstSh = readFileSync(join(stagedRun.session_dir, "a1-first.sh"), "utf8");
	const precSecondSh = readFileSync(join(stagedRun.session_dir, "a2-second.sh"), "utf8");
	assert.equal(precFirstSh.includes("'--no-extensions'"), false, "inherit_extensions:true omits --no-extensions");
	assert.ok(precFirstSh.includes("'--no-mcp'"));
	assert.ok(precFirstSh.includes("'--no-prompt-templates'"));
	assert.ok(precFirstSh.includes("'--no-themes'"));
	assert.ok(precFirstSh.includes("'--offline'"));
	assert.ok(precSecondSh.includes("'--no-extensions'"));
	assert.equal(precSecondSh.includes("'--no-mcp'"), false, "inheritMcp:true omits --no-mcp");

	// Staged plan drift rejects if bootstrap.json isolation changes after dry_run.
	writeFileSync(projectConfig, JSON.stringify({ isolation: { inheritExtensions: true } }));
	await assert.rejects(
		() => f.service.generateFromPlanId(staged.plan_id, "iso-prec-drift"),
		/drifted since dry_run/i,
	);

	// Legacy chain/team fingerprints in a per-test temp dir remain identical to the pre-ticket-05 canonical payload (no isolation fields).
	const compatRoot = mkdtempSync(join(tmpdir(), "bootstrap-legacy-iso-fp-"));
	t.after(() => rmSync(compatRoot, { recursive: true, force: true }));
	mkdirSync(join(compatRoot, "proj", ".pi", "agents"), { recursive: true });
	const compatCwd = realpathSync(join(compatRoot, "proj"));
	const compatBin = join(compatRoot, "bin");
	mkdirSync(compatBin, { recursive: true });
	writeFileSync(join(compatCwd, ".pi", "agents", "first.md"), "---\nmodel: provider/model\ntools: read\n---\nFirst.\n");
	writeFileSync(join(compatCwd, ".pi", "agents", "second.md"), "---\nmodel: provider/model\ntools: read\n---\nSecond.\n");
	writeFileSync(join(compatRoot, "coms.ts"), "");
	const compatComs = realpathSync(join(compatRoot, "coms.ts"));
	writeFileSync(join(compatBin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(compatBin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	const compatService = new BootstrapService({
		extensionDir: f.options.extensionDir,
		stateDir: join(compatRoot, "state"),
		home: join(compatRoot, "home"),
		env: { PATH: compatBin, HERDR_ENV: "1", HERDR_PANE_ID: "p0" },
		exec: f.options.exec,
	});
	const legacyChainStaged = compatService.stagePlan({
		topology: "chain", task: "Legacy chain", project_cwd: compatCwd, coms_extension: compatComs,
		agents: [{ name: "first", sub_task: "Step 1" }, { name: "second", sub_task: "Step 2" }],
	});
	const legacyTeamStaged = compatService.stagePlan({
		topology: "team", task: "Legacy team", project_cwd: compatCwd, coms_extension: compatComs,
		agents: [{ name: "first", sub_task: "Task 1" }, { name: "second", sub_task: "Task 2" }],
	});
	const chainRecord = readJson<{ fingerprint: string }>(join(compatRoot, "state", "staged-plans", `${legacyChainStaged.plan_id}.json`));
	const teamRecord = readJson<{ fingerprint: string }>(join(compatRoot, "state", "staged-plans", `${legacyTeamStaged.plan_id}.json`));
	const buildPreTicket05Hash = (topology: "chain" | "team", task: string, subTasks: [string, string]) => {
		const canonical = {
			v: 2,
			topology,
			task,
			project_cwd: compatCwd,
			ready_timeout_ms: 60_000,
			coms_extension: compatComs,
			agents: [
				["first", subTasks[0], topology === "chain" ? 1 : null],
				["second", subTasks[1], topology === "chain" ? 2 : null],
			],
			model: null,
		};
		return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
	};
	assert.equal(chainRecord.fingerprint, buildPreTicket05Hash("chain", "Legacy chain", ["Step 1", "Step 2"]));
	assert.equal(teamRecord.fingerprint, buildPreTicket05Hash("team", "Legacy team", ["Task 1", "Task 2"]));

	// Explicit default isolation (false, false) keeps the exact same fingerprint as omitted; overriding changes it.
	writeFileSync(join(compatCwd, ".pi", "bootstrap.json"), JSON.stringify({ isolation: { inheritExtensions: false, inheritMcp: false } }));
	const explicitDefaultStaged = compatService.stagePlan({
		topology: "chain", task: "Legacy chain", project_cwd: compatCwd, coms_extension: compatComs,
		agents: [{ name: "first", sub_task: "Step 1" }, { name: "second", sub_task: "Step 2" }],
	});
	assert.equal(readJson<{ fingerprint: string }>(join(compatRoot, "state", "staged-plans", `${explicitDefaultStaged.plan_id}.json`)).fingerprint, chainRecord.fingerprint);

	writeFileSync(join(compatCwd, ".pi", "bootstrap.json"), JSON.stringify({ isolation: { inheritExtensions: true } }));
	const overrideChainStaged = compatService.stagePlan({
		topology: "chain", task: "Legacy chain", project_cwd: compatCwd, coms_extension: compatComs,
		agents: [{ name: "first", sub_task: "Step 1" }, { name: "second", sub_task: "Step 2" }],
	});
	assert.notEqual(
		readJson<{ fingerprint: string }>(join(compatRoot, "state", "staged-plans", `${overrideChainStaged.plan_id}.json`)).fingerprint,
		chainRecord.fingerprint,
	);
});

for (const backend of ["herdr", "hc"] as const) {
	test(`bounded parallel Host launches (${backend}): concurrency <= 4, out-of-order determinism, partial fail draining, abort, and zero-orphan cleanup`, async t => {
		const f = fixture(t);
		const bin = join(f.root, `bin-${backend}`);
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(bin, backend), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

		type FakeHostState = {
			terminals: Map<string, { label: string; instanceId: string; runId: string; tab_id?: string; pane_id?: string; terminal_id?: string; address?: string }>;
			inFlight: number;
			maxInFlight: number;
			saveManifestCount: number;
			seq: number;
			launchMode: "success" | "fail-early" | "fail-late" | "abort-mid";
			abortController?: AbortController;
		};
		const state: FakeHostState = {
			terminals: new Map(),
			inFlight: 0,
			maxInFlight: 0,
			saveManifestCount: 0,
			seq: 0,
			launchMode: "success",
		};

		const createFakeHost = (): Host => ({
			backend,
			checkAvailable() {},
			async preflight(): Promise<HostPreflightResult> {
				return { backend, workspace_id: backend === "herdr" ? "origin-workspace" : "hc" };
			},
			async launchNode(request: HostLaunchNodeRequest, signal?: AbortSignal): Promise<HostNodeHandle> {
				state.inFlight++;
				state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
				const mySeq = ++state.seq;
				const nodeIdx = Number(/^a(\d+)-/.exec(request.instanceId ?? "")?.[1] ?? mySeq);
				try {
					// Reverse delay within batches so higher-index nodes finish before lower-index nodes;
					// fail-early / abort-mid fail fast on node 2 while nodes 1, 3, 4 are still in flight.
					const delayMs = (state.launchMode === "fail-early" || state.launchMode === "abort-mid") && nodeIdx === 2
						? 5
						: (state.launchMode === "fail-early" || state.launchMode === "abort-mid") && nodeIdx <= 4
						? 35
						: (10 - (nodeIdx % 10)) * 5;
					await new Promise(resolve => setTimeout(resolve, delayMs));

					if (state.launchMode === "fail-early" && nodeIdx === 2) {
						// Partial handle before failure (tab_created, then pane run fails)
						if (backend === "herdr") {
							const handle = { tab_id: `t-${mySeq}`, pane_id: `p-${mySeq}`, terminal_id: `term-${mySeq}`, host_ref: { tab_id: `t-${mySeq}`, pane_id: `p-${mySeq}`, terminal_id: `term-${mySeq}`, label: request.name } };
							state.terminals.set(request.instanceId!, { label: request.name, instanceId: request.instanceId!, runId: request.runId!, tab_id: handle.tab_id, pane_id: handle.pane_id, terminal_id: handle.terminal_id });
							request.onUpdate?.({ ...handle, phase: "created" });
						}
						throw new Error("Simulated early Host failure on node 2");
					}
					if (state.launchMode === "fail-late" && nodeIdx === 6) {
						throw new Error("Simulated late Host failure on node 6");
					}
					if (state.launchMode === "abort-mid" && nodeIdx === 2) {
						state.abortController?.abort();
					}

					const sessionDir = join(realpathSync(f.cwd), ".pi", "agent-sessions", request.runId!);
					const cfg = readJson<WorkerConfig>(join(sessionDir, `${request.instanceId}.config.json`));
					const ready = { task_id: request.runId!, token: cfg.token, instance_id: request.instanceId!, name: request.instanceId!, pid: process.pid, session_id: `session-${request.instanceId}`, endpoint: "/tmp/fake-coms", model: cfg.expected_model };
					atomicJson(readyPath(sessionDir, request.instanceId!), ready);
					const regDir = join(cfg.coms_dir, "projects", cfg.coms_project, "agents");
					mkdirSync(regDir, { recursive: true });
					atomicJson(join(regDir, `${request.instanceId}.json`), ready);

					if (backend === "herdr") {
						const tab_id = `t-${mySeq}`;
						const pane_id = `p-${mySeq}`;
						const terminal_id = `term-${mySeq}`;
						const host_ref = { tab_id, pane_id, terminal_id, label: request.name };
						state.terminals.set(request.instanceId!, { label: request.name, instanceId: request.instanceId!, runId: request.runId!, tab_id, pane_id, terminal_id });
						request.onUpdate?.({ tab_id, pane_id, terminal_id, host_ref, phase: "created" });
						await new Promise(resolve => setTimeout(resolve, 10));
						if (signal?.aborted) throw new Error("Aborted during pane run");
						request.onUpdate?.({ tab_id, pane_id, terminal_id, host_ref, phase: "submitted" });
						return { tab_id, pane_id, terminal_id, host_ref };
					}
					const address = `t-${mySeq}`;
					const host_ref = { name: `boot-${mySeq}`, address };
					state.terminals.set(request.instanceId!, { label: request.name, instanceId: request.instanceId!, runId: request.runId!, address });
					request.onUpdate?.({ host_ref, phase: "submitted" });
					return { host_ref };
				} finally {
					state.inFlight--;
				}
			},
			async nodeExists(node: HostNodeTarget): Promise<HostNodeExistence> {
				const rec = state.terminals.get(node.instance_id);
				return rec ? { state: "present", ref: node.host_ref } : { state: "gone" };
			},
			async closeNode(node: HostNodeTarget): Promise<HostCloseResult> {
				const deleted = state.terminals.delete(node.instance_id);
				return deleted ? { outcome: "closed" } : { outcome: "already_gone", note: `${node.instance_id}: gone` };
			},
			async sendWakeUp() { return { outcome: "skipped" as const, reason: "unused" }; },
			async discoverOwnedNodes(nodes: ReadonlyArray<HostNodeTarget>): Promise<HostDiscoveredNode[]> {
				return nodes.map(target => ({ target, existence: state.terminals.has(target.instance_id) ? { state: "present", ref: target.host_ref } : { state: "gone" } }));
			},
		});

		const svc = new BootstrapService({
			...f.options,
			env: {
				PATH: bin,
				PI_BOOTSTRAP_HOST: backend,
				...(backend === "herdr" ? { HERDR_ENV: "1", HERDR_PANE_ID: "caller" } : { HC_TERMINAL_ID: "caller-t0" }),
			},
			createHost: () => createFakeHost(),
		});

		const makeNodes = (count: number) => Array.from({ length: count }, (_, idx) => ({
			node_id: `node-${idx + 1}`,
			persona: idx % 2 === 0 ? "first" : "second",
			sub_task: `Subtask ${idx + 1}`,
		}));

		// 1. All 9 nodes succeed: concurrency reaches 4, never exceeds 4, deterministic pane_manifest order despite out-of-order completions.
		state.launchMode = "success";
		const okRun = await svc.generate({ topology: "team", task: "Parallel 9", project_cwd: f.cwd, agents: makeNodes(9), ready_timeout_ms: 5000 });
		assert.equal(okRun.status, "applied", okRun.error);
		assert.equal(HOST_LAUNCH_CONCURRENCY, 4);
		assert.equal(state.maxInFlight, 4, "concurrency must reach 4 and never exceed 4");
		assert.deepEqual(okRun.pane_manifest.map(e => e.node_id), makeNodes(9).map(n => n.node_id));
		assert.equal(state.terminals.size, 9);
		assert.equal((await svc.cleanup(okRun.task_id)).status, "cleaned");
		assert.equal(state.terminals.size, 0);

		// 2. One fails early (node 2 fails while nodes 1, 3, 4 are in-flight; nodes 5..8 must not start; in-flight drained & persisted; cleanup leaves 0 terminals).
		state.maxInFlight = 0; state.seq = 0; state.launchMode = "fail-early";
		const earlyFail = await svc.generate({ topology: "team", task: "Early fail", project_cwd: f.cwd, agents: makeNodes(8), ready_timeout_ms: 5000 });
		assert.equal(earlyFail.status, "error");
		assert.match(earlyFail.error ?? "", /early Host failure/i);
		const reloadedEarly = svc.store.load(earlyFail.task_id);
		assert.deepEqual(reloadedEarly.pane_manifest, JSON.parse(JSON.stringify(earlyFail.pane_manifest)));
		for (const idx of [0, 2, 3]) {
			assert.equal(reloadedEarly.pane_manifest[idx].status, "launch_submitted", `in-flight node ${idx + 1} must be drained and persisted`);
			assert.ok(reloadedEarly.pane_manifest[idx].host_ref, `node ${idx + 1} host_ref must be persisted`);
		}
		for (const idx of [4, 5, 6, 7]) {
			assert.equal(reloadedEarly.pane_manifest[idx].status, "planned", `unstarted node ${idx + 1} must stay planned`);
		}
		assert.equal((await svc.cleanup(earlyFail.task_id)).status, "cleaned");
		assert.equal(state.terminals.size, 0, "cleanup after early partial failure must leave zero terminals");

		// 3. One fails late (6 nodes: batch 1 completes, node 6 fails while node 5 is in-flight; node 5 is drained and persisted; cleanup leaves 0 terminals).
		state.maxInFlight = 0; state.seq = 0; state.launchMode = "fail-late";
		const lateFail = await svc.generate({ topology: "team", task: "Late fail", project_cwd: f.cwd, agents: makeNodes(6), ready_timeout_ms: 5000 });
		assert.equal(lateFail.status, "error");
		assert.match(lateFail.error ?? "", /late Host failure/i);
		const reloadedLate = svc.store.load(lateFail.task_id);
		for (const idx of [0, 1, 2, 3, 4]) {
			assert.equal(reloadedLate.pane_manifest[idx].status, "launch_submitted", `node ${idx + 1} must be drained and persisted`);
		}
		assert.equal((await svc.cleanup(lateFail.task_id)).status, "cleaned");
		assert.equal(state.terminals.size, 0, "cleanup after late partial failure must leave zero terminals");

		// 4. Abort mid-launch: drains all 4 in-flight launches, persists every created handle, marks cancelled, and cleanup leaves 0 terminals.
		state.maxInFlight = 0; state.seq = 0; state.launchMode = "abort-mid";
		state.abortController = new AbortController();
		const abortedRun = await svc.generate({ topology: "team", task: "Abort mid", project_cwd: f.cwd, agents: makeNodes(8), ready_timeout_ms: 5000 }, undefined, state.abortController.signal);
		assert.equal(abortedRun.status, "error");
		assert.equal(abortedRun.phase, "cancelled");
		const reloadedAborted = svc.store.load(abortedRun.task_id);
		for (const [idx, entry] of reloadedAborted.pane_manifest.entries()) {
			if (state.terminals.has(entry.instance_id)) {
				assert.ok(entry.host_ref, `created terminal for node ${idx + 1} must be persisted in manifest`);
				assert.notEqual(entry.status, "planned");
			}
		}
		for (const idx of [4, 5, 6, 7]) {
			assert.equal(reloadedAborted.pane_manifest[idx].status, "planned");
		}
		assert.equal((await svc.cleanup(abortedRun.task_id)).status, "cleaned");
		assert.equal(state.terminals.size, 0, "cleanup after mid-launch abort must leave zero terminals");
	});
}

test("buildAgentPiArgs and launchers include builtin:mcp + companion builtins, and gate project herdr-agent-state.ts on project trust", async t => {
	const f = fixture(t);
	const agentDir = join(f.home, ".pi", "agent");
	const agentExtDir = join(agentDir, "extensions");
	mkdirSync(agentExtDir, { recursive: true });
	const globalHerdrState = join(agentExtDir, "herdr-agent-state.ts");
	writeFileSync(globalHerdrState, "// global herdr state\n");

	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: llama.cpp/qwen\ntools: read, codemode, tool_search\ninherit_extensions: false\ninherit_mcp: true\n---\nFirst.\n");
	writeFileSync(join(f.cwd, ".pi", "agents", "second.md"), "---\nname: second\nmodel: provider/model\ninherit_extensions: true\ninherit_mcp: true\n---\nSecond.\n");

	// Herdr backend: isolated node gets builtin:mcp, builtin:llama.cpp, builtin:codemode, builtin:tool-search (deduplicated), and herdr-agent-state.ts.
	const herdrRun = await f.service.generate(f.request);
	assert.equal(herdrRun.status, "applied", herdrRun.error);
	const h1 = readFileSync(join(herdrRun.session_dir, "a1-first.sh"), "utf8");
	const h2 = readFileSync(join(herdrRun.session_dir, "a2-second.sh"), "utf8");
	assert.ok(h1.includes("'--no-extensions'"));
	assert.equal(h1.includes("'--no-mcp'"), false);
	for (const builtin of ["'builtin:mcp'", "'builtin:llama.cpp'", "'builtin:codemode'", "'builtin:tool-search'"]) {
		assert.ok(h1.includes(`'-e' ${builtin}`), `missing -e ${builtin} in ${h1}`);
		assert.equal(h1.split(`'-e' ${builtin}`).length - 1, 1, `duplicate -e ${builtin} in ${h1}`);
	}
	assert.ok(h1.includes(`'-e' ${shellQuote(realpathSync(globalHerdrState))}`), `missing herdr-agent-state.ts in ${h1}`);
	assert.equal(h2.includes("'builtin:"), false, "inherit_extensions: true must not inject builtin:* -e flags");
	assert.equal(h2.includes("herdr-agent-state.ts"), false, "inherit_extensions: true must not duplicate herdr-agent-state.ts");

	// inherit_mcp: true alone (without codemode/tool_search in tools:) still gets builtin:codemode and builtin:tool-search;
	// inherit_mcp: false keeps all three MCP built-ins out.
	writeFileSync(join(f.cwd, ".pi", "agents", "first.md"), "---\nname: first\nmodel: provider/model\ntools: read\ninherit_extensions: false\ninherit_mcp: true\n---\nFirst.\n");
	writeFileSync(join(f.cwd, ".pi", "agents", "second.md"), "---\nname: second\nmodel: provider/model\ntools: read\ninherit_extensions: false\ninherit_mcp: false\n---\nSecond.\n");
	const mcpCompanionsRun = await f.service.generate(f.request);
	assert.equal(mcpCompanionsRun.status, "applied", mcpCompanionsRun.error);
	const mc1 = readFileSync(join(mcpCompanionsRun.session_dir, "a1-first.sh"), "utf8");
	const mc2 = readFileSync(join(mcpCompanionsRun.session_dir, "a2-second.sh"), "utf8");
	for (const builtin of ["'builtin:mcp'", "'builtin:codemode'", "'builtin:tool-search'"]) {
		assert.ok(mc1.includes(`'-e' ${builtin}`), `inherit_mcp alone must inject -e ${builtin} in ${mc1}`);
		assert.equal(mc2.includes(builtin), false, `inherit_mcp: false must not inject ${builtin} in ${mc2}`);
	}

	// Global <agentDir>/extensions/herdr-agent-state.ts is preferred over project .pi/extensions/herdr-agent-state.ts even when project is trusted.
	const projExtDir = join(f.cwd, ".pi", "extensions");
	mkdirSync(projExtDir, { recursive: true });
	const projHerdrState = join(projExtDir, "herdr-agent-state.ts");
	writeFileSync(projHerdrState, "// project herdr state\n");
	writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(f.cwd)]: true }));
	const herdrBothRun = await f.service.generate(f.request);
	const hb1 = readFileSync(join(herdrBothRun.session_dir, "a1-first.sh"), "utf8");
	assert.ok(hb1.includes(`'-e' ${shellQuote(realpathSync(globalHerdrState))}`));
	assert.equal(hb1.includes(realpathSync(projHerdrState)), false);

	// Without global copy: untrusted project herdr-agent-state.ts is skipped; trusted project copy is loaded.
	rmSync(globalHerdrState);
	rmSync(join(agentDir, "trust.json"));
	const herdrUntrustedRun = await f.service.generate(f.request);
	const hu1 = readFileSync(join(herdrUntrustedRun.session_dir, "a1-first.sh"), "utf8");
	assert.equal(hu1.includes("herdr-agent-state.ts"), false, "untrusted project herdr-agent-state.ts must be skipped");

	writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(f.cwd)]: false }));
	const herdrDeniedRun = await f.service.generate(f.request);
	const hd1 = readFileSync(join(herdrDeniedRun.session_dir, "a1-first.sh"), "utf8");
	assert.equal(hd1.includes("herdr-agent-state.ts"), false, "explicitly denied project herdr-agent-state.ts must be skipped");

	writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(f.cwd)]: true }));
	const herdrTrustedRun = await f.service.generate(f.request);
	const ht1 = readFileSync(join(herdrTrustedRun.session_dir, "a1-first.sh"), "utf8");
	assert.ok(ht1.includes(`'-e' ${shellQuote(realpathSync(projHerdrState))}`), "trusted project herdr-agent-state.ts must load when global copy is absent");

	rmSync(join(agentDir, "trust.json"));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
	const herdrDefaultAlwaysRun = await f.service.generate(f.request);
	const ha1 = readFileSync(join(herdrDefaultAlwaysRun.session_dir, "a1-first.sh"), "utf8");
	assert.ok(ha1.includes(`'-e' ${shellQuote(realpathSync(projHerdrState))}`), "defaultProjectTrust: always trusts project herdr-agent-state.ts");

	// Restore global copy for hc check below.
	writeFileSync(globalHerdrState, "// global herdr state\n");

	// hc backend: never injects herdr-agent-state.ts, still injects builtin:mcp / companion builtins when isolated.
	const hcBin = join(f.root, "bin-hc-ext");
	mkdirSync(hcBin, { recursive: true });
	writeFileSync(join(hcBin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(hcBin, "hc"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	let hcSeq = 0;
	const hcSvc = new BootstrapService({
		extensionDir: f.options.extensionDir,
		stateDir: join(f.root, "state-hc-ext"),
		home: f.home,
		env: { PATH: hcBin, PI_BOOTSTRAP_HOST: "hc" },
		pollMs: 5,
		exec: async (_cmd, args) => {
			const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: "" });
			if (args[0] === "server" && args[1] === "status") return ok({ core: { id: "c1", name: "n" }, version: "0.1.22" });
			if (args[0] === "run") {
				const idx = ++hcSeq;
				const label = args[args.indexOf("--label") + 1]!;
				const node = args[args.indexOf("--label", args.indexOf("--label") + 1) + 1]!;
				const task = label.split("=")[1]!;
				const instance = node.split("=")[1]!;
				const sDir = join(f.cwd, ".pi", "agent-sessions", task);
				const cfg = readJson<WorkerConfig>(join(sDir, `${instance}.config.json`));
				const regDir = join(cfg.coms_dir, "projects", cfg.coms_project, "agents");
				mkdirSync(regDir, { recursive: true });
				const ready = { task_id: task, token: cfg.token, instance_id: instance, name: instance, pid: process.pid, session_id: `s-${idx}`, endpoint: "/tmp/e", model: cfg.expected_model };
				atomicJson(readyPath(sDir, instance), ready);
				atomicJson(join(regDir, `${instance}.json`), ready);
				return ok({ address: `addr-${idx}`, name: instance, agent: null, cwd: f.cwd, state: "live", turn: 0 });
			}
			return ok({});
		},
	});
	const hcRun = await hcSvc.generate(f.request);
	assert.equal(hcRun.status, "applied", hcRun.error);
	const hc1 = readFileSync(join(hcRun.session_dir, "a1-first.sh"), "utf8");
	assert.ok(hc1.includes("'-e' 'builtin:mcp'"));
	assert.ok(hc1.includes("'-e' 'builtin:codemode'"));
	assert.ok(hc1.includes("'-e' 'builtin:tool-search'"));
	assert.equal(hc1.includes("herdr-agent-state.ts"), false, "hc backend must never add herdr-agent-state.ts");
});

test("prepare failure in parallel launchWorker surfaces original error promptly without readiness timeout and leaves 0 orphans", async t => {
	const f = fixture(t);
	const liveTerminals = new Set<string>();
	let seq = 0;
	const svc = new BootstrapService({
		...f.options,
		createHost: (): Host => ({
			backend: "herdr",
			checkAvailable() {},
			async preflight() { return { backend: "herdr", workspace_id: "origin-workspace" }; },
			async launchNode(req): Promise<HostNodeHandle> {
				const id = ++seq;
				await new Promise(r => setTimeout(r, 25));
				liveTerminals.add(req.instanceId!);
				const handle = { backend: "herdr" as const, tab_id: `t-${id}`, pane_id: `p-${id}`, terminal_id: `term-${id}`, host_ref: { backend: "herdr" as const, tab_id: `t-${id}`, pane_id: `p-${id}` } };
				req.onUpdate?.({ ...handle, phase: "created" });
				return handle;
			},
			async nodeExists() { return { state: "gone" }; },
			async discoverOwnedNodes(nodes) { return nodes.map(target => ({ target, existence: liveTerminals.has(target.instance_id) ? { state: "present", ref: target.host_ref } : { state: "gone" } })); },
			async closeNode(node) { liveTerminals.delete(node.instance_id); return { outcome: "closed" }; },
			async sendWakeUp() { throw new Error("unused"); },
		}),
	});
	const task = "Prepare EISDIR fail";
	const agents = Array.from({ length: 6 }, (_, idx) => ({ node_id: `n${idx + 1}`, persona: "first", sub_task: `Sub ${idx + 1}` }));
	// Pre-create a5-n5.config.json as a directory after session dir creation fails? Intercept at manifest update on node 5's config write!
	let createdDir = false;
	const startedAt = Date.now();
	const run = await svc.generate({
		topology: "team", task, project_cwd: f.cwd, ready_timeout_ms: 15_000, agents,
	}, undefined, undefined, manifest => {
		if (!createdDir && manifest.pane_manifest.some(e => e.status === "creating")) {
			createdDir = true;
			mkdirSync(join(manifest.session_dir, "a5-n5.config.json"), { recursive: true });
		}
	});
	const elapsed = Date.now() - startedAt;
	assert.equal(run.status, "error");
	assert.equal(/Readiness timeout/i.test(run.error ?? ""), false, `must not degrade into readiness timeout: ${run.error}`);
	assert.match(run.error ?? "", /EISDIR|illegal operation on a directory/i);
	assert.ok(elapsed < 5_000, `prepare failure must fail fast without waiting ready_timeout_ms (elapsed=${elapsed}ms)`);
	assert.equal((await svc.cleanup(run.task_id)).status, "cleaned");
	assert.equal(liveTerminals.size, 0, "all created terminals must be closed after prepare failure cleanup");
});

for (const backend of ["herdr", "hc"] as const) {
	test(`ManagedManifestContradictionError while in-flight (${backend}) preserves tampered manifest and durably records all handles for zero-orphan cleanup`, async t => {
		const f = fixture(t);
		const bin = join(f.root, `bin-contra-${backend}`);
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(bin, backend), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

		const liveTerminals = new Map<string, HostNodeHandle>();
		let seq = 0;
		let sessionDirRef = "";
		let tamperedBytes = "";
		let indexBeforeContra = "";
		let stateRootRef = "";

		const makeHandle = (id: number, instanceId: string): HostNodeHandle => backend === "herdr"
			? { backend: "herdr", tab_id: `t-${id}`, pane_id: `p-${id}`, terminal_id: `term-${id}`, host_ref: { backend: "herdr", tab_id: `t-${id}`, pane_id: `p-${id}`, terminal_id: `term-${id}` } }
			: { backend: "hc", host_ref: { backend: "hc", address: `hc-addr-${id}`, name: `hc-${instanceId}` } };

		const hostImpl: Host = {
			backend,
			checkAvailable() {},
			async preflight() { return { backend, workspace_id: backend === "herdr" ? "origin-workspace" : "hc" }; },
			async launchNode(req): Promise<HostNodeHandle> {
				const id = ++seq;
				const idx = Number(/^a(\d+)-/.exec(req.instanceId ?? "")?.[1] ?? id);
				// Node 1 finishes quickly (saved to index & local manifest pre-contradiction).
				// Node 2 finishes next, tampers local manifest before returning so its save throws ManagedManifestContradictionError.
				// Nodes 3 & 4 finish LATER (after preserveManifests = true!).
				await new Promise(r => setTimeout(r, idx === 1 ? 5 : idx === 2 ? 25 : 65));
				const handle = makeHandle(id, req.instanceId!);
				liveTerminals.set(req.instanceId!, handle);
				if (idx === 2) {
					indexBeforeContra = readFileSync(join(stateRootRef, `${req.runId}.json`), "utf8");
					const localPath = join(sessionDirRef, "manifest.json");
					const localRaw = readJson<Record<string, unknown>>(localPath);
					atomicJson(localPath, { ...localRaw, token: "tampered-contradiction-token" });
					tamperedBytes = readFileSync(localPath, "utf8");
				}
				req.onUpdate?.({ ...handle, phase: "created" });
				return handle;
			},
			async nodeExists() { return { state: "present" }; },
			async discoverOwnedNodes(nodes) {
				return nodes.map(target => ({
					target,
					existence: liveTerminals.has(target.instance_id) ? { state: "present", ref: liveTerminals.get(target.instance_id)!.host_ref } : { state: "gone" },
				}));
			},
			async closeNode(node) {
				const existing = liveTerminals.get(node.instance_id);
				if (!existing) return { outcome: "already_gone", note: "gone" };
				assert.deepEqual(node.host_ref, existing.host_ref, "closeNode must receive recovered host_ref");
				liveTerminals.delete(node.instance_id);
				return { outcome: "closed" };
			},
			async sendWakeUp() { throw new Error("unused"); },
		};

		const svc = new BootstrapService({
			extensionDir: f.options.extensionDir,
			stateDir: f.options.stateDir,
			home: f.home,
			env: { PATH: bin, PI_BOOTSTRAP_HOST: backend, ...(backend === "herdr" ? { HERDR_ENV: "1", HERDR_PANE_ID: "caller" } : {}) },
			pollMs: 10,
			createHost: () => hostImpl,
		});
		stateRootRef = svc.store.indexRoot;

		const def = svc.prepareDefinition({
			topology: "graph",
			task: "Managed parallel contradiction",
			project_cwd: f.cwd,
			agents: [1, 2, 3, 4].map(i => ({ persona: "first", node_id: `n${i}`, sub_task: `Sub ${i}` })),
		}, { provider: "provider", id: "model", thinkingLevel: "medium" });
		const fixedTaskId = "factory_run_contra-05";
		sessionDirRef = join(f.cwd, ".pi", "agent-sessions", fixedTaskId);

		const manifest = await svc.launchFromDefinition({
			definition: def,
			submittedBrief: "Run contradiction test",
			reserveAttempt: () => ({
				request_id: "req-contra-05",
				task_id: fixedTaskId,
				factory_managed: {
					version: 1,
					factory_id: "fac-contra",
					factory_name: "fac-contra",
					input_id: "in-1",
					attempt_id: "att-1",
					request_id: "req-contra-05",
					bound_version: "v1",
					canonical_checkout: f.cwd,
					checkout_key: "dev:1:ino:1",
					state_db_path: join(f.root, "fac.sqlite"),
					coord_db_path: join(f.root, "coord.sqlite"),
				},
			}),
		});

		assert.equal(manifest.status, "error");
		assert.match(manifest.error ?? "", /token mismatch/i);
		// Preserved manifests stay byte-identical.
		assert.equal(readFileSync(join(sessionDirRef, "manifest.json"), "utf8"), tamperedBytes);
		assert.equal(readFileSync(join(stateRootRef, `${fixedTaskId}.json`), "utf8"), indexBeforeContra);
		// Pre-release catch path closes owned entries immediately even when manifests are preserved, leaving recovery handles as fallback.
		assert.equal(liveTerminals.size, 0, "pre-release contradiction path must close created terminals immediately");
		assert.ok(existsSync(svc.store.launchHandlesRecoveryPath(fixedTaskId)));
		// Direct cleanup remains refused on factory-managed runs (no factory bypass).
		await assert.rejects(() => svc.cleanup(fixedTaskId, undefined, false, f.cwd), /factory-managed/i);
		const freshSvc = new BootstrapService({ ...svc.options, createHost: () => hostImpl });
		const reloaded = freshSvc.store.load(fixedTaskId, f.cwd, true);
		for (let i = 0; i < 4; i++) {
			assert.ok(reloaded.pane_manifest[i].host_ref, `node ${i + 1} handle must be recovered after contradiction`);
			assert.notEqual(reloaded.pane_manifest[i].status, "planned");
		}
	});

	test(`ManagedManifestContradictionError partial close failure (${backend}) keeps launch-handles fallback for zero-orphan recovery`, async t => {
		const f = fixture(t);
		const bin = join(f.root, `bin-contra-part-${backend}`);
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(bin, backend), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

		const liveTerminals = new Map<string, HostNodeHandle>();
		let seq = 0;
		let sessionDirRef = "";
		let failCloseOnce = true;

		const makeHandle = (id: number, instanceId: string): HostNodeHandle => backend === "herdr"
			? { backend: "herdr", tab_id: `tp-${id}`, pane_id: `pp-${id}`, terminal_id: `termp-${id}`, host_ref: { backend: "herdr", tab_id: `tp-${id}`, pane_id: `pp-${id}`, terminal_id: `termp-${id}` } }
			: { backend: "hc", host_ref: { backend: "hc", address: `hc-p-${id}`, name: `hc-p-${instanceId}` } };

		const hostImpl: Host = {
			backend,
			checkAvailable() {},
			async preflight() { return { backend, workspace_id: backend === "herdr" ? "origin-workspace" : "hc" }; },
			async launchNode(req): Promise<HostNodeHandle> {
				const id = ++seq;
				const idx = Number(/^a(\d+)-/.exec(req.instanceId ?? "")?.[1] ?? id);
				await new Promise(r => setTimeout(r, idx === 1 ? 5 : 25));
				const handle = makeHandle(id, req.instanceId!);
				liveTerminals.set(req.instanceId!, handle);
				if (idx === 2) {
					const localPath = join(sessionDirRef, "manifest.json");
					const localRaw = readJson<Record<string, unknown>>(localPath);
					atomicJson(localPath, { ...localRaw, token: "tampered-partial-token" });
				}
				req.onUpdate?.({ ...handle, phase: "created" });
				return handle;
			},
			async nodeExists() { return { state: "present" }; },
			async discoverOwnedNodes(nodes) {
				return nodes.map(target => ({
					target,
					existence: liveTerminals.has(target.instance_id) ? { state: "present", ref: liveTerminals.get(target.instance_id)!.host_ref } : { state: "gone" },
				}));
			},
			async closeNode(node) {
				const existing = liveTerminals.get(node.instance_id);
				if (!existing) return { outcome: "already_gone", note: "gone" };
				if (failCloseOnce && node.node_id === "n2") {
					failCloseOnce = false;
					throw new Error("transient host close failure");
				}
				liveTerminals.delete(node.instance_id);
				return { outcome: "closed" };
			},
			async sendWakeUp() { throw new Error("unused"); },
		};

		const svc = new BootstrapService({
			extensionDir: f.options.extensionDir,
			stateDir: f.options.stateDir,
			home: f.home,
			env: { PATH: bin, PI_BOOTSTRAP_HOST: backend, ...(backend === "herdr" ? { HERDR_ENV: "1", HERDR_PANE_ID: "caller" } : {}) },
			pollMs: 10,
			createHost: () => hostImpl,
		});
		const def = svc.prepareDefinition({
			topology: "graph",
			task: "Managed partial close contradiction",
			project_cwd: f.cwd,
			agents: [1, 2].map(i => ({ persona: "first", node_id: `n${i}`, sub_task: `Sub ${i}` })),
		}, { provider: "provider", id: "model", thinkingLevel: "medium" });
		const fixedTaskId = `factory_run_contra-part-${backend}`;
		sessionDirRef = join(f.cwd, ".pi", "agent-sessions", fixedTaskId);

		const manifest = await svc.launchFromDefinition({
			definition: def,
			submittedBrief: "Run partial close test",
			reserveAttempt: () => ({
				request_id: `req-contra-part-${backend}`,
				task_id: fixedTaskId,
				factory_managed: {
					version: 1,
					factory_id: "fac-part",
					factory_name: "fac-part",
					input_id: "in-p",
					attempt_id: "att-p",
					request_id: `req-contra-part-${backend}`,
					bound_version: "v1",
					canonical_checkout: f.cwd,
					checkout_key: "dev:1:ino:1",
					state_db_path: join(f.root, "fac.sqlite"),
					coord_db_path: join(f.root, "coord.sqlite"),
				},
			}),
		});

		assert.equal(manifest.status, "error");
		assert.ok(manifest.cleanup_errors?.some(err => /transient host close failure/i.test(err)), JSON.stringify(manifest.cleanup_errors));
		assert.equal(liveTerminals.size, 1);
		assert.ok(existsSync(svc.store.launchHandlesRecoveryPath(fixedTaskId)));
		const reloaded = svc.store.load(fixedTaskId, f.cwd, true);
		for (const entry of reloaded.pane_manifest) {
			await hostImpl.closeNode({
				run_id: fixedTaskId, node_id: entry.node_id, persona_name: entry.persona_name,
				instance_id: entry.instance_id, label: entry.label, tab_id: entry.tab_id,
				pane_id: entry.pane_id, terminal_id: entry.terminal_id, host_ref: entry.host_ref,
			});
		}
		assert.equal(liveTerminals.size, 0);
	});

	test(`ManagedManifestContradictionError with unwritable launch-handles (${backend}) surfaces error/cleanup_errors and closes created terminals`, async t => {
		const f = fixture(t);
		const bin = join(f.root, `bin-contra-ro-${backend}`);
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(bin, backend), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

		const liveTerminals = new Map<string, HostNodeHandle>();
		let seq = 0;
		let sessionDirRef = "";
		let tamperedBytes = "";
		let indexBeforeContra = "";

		const makeHandle = (id: number, instanceId: string): HostNodeHandle => backend === "herdr"
			? { backend: "herdr", tab_id: `tr-${id}`, pane_id: `pr-${id}`, terminal_id: `termr-${id}`, host_ref: { backend: "herdr", tab_id: `tr-${id}`, pane_id: `pr-${id}`, terminal_id: `termr-${id}` } }
			: { backend: "hc", host_ref: { backend: "hc", address: `hc-ro-${id}`, name: `hc-ro-${instanceId}` } };

		const hostImpl: Host = {
			backend,
			checkAvailable() {},
			async preflight() { return { backend, workspace_id: backend === "herdr" ? "origin-workspace" : "hc" }; },
			async launchNode(req): Promise<HostNodeHandle> {
				const id = ++seq;
				const idx = Number(/^a(\d+)-/.exec(req.instanceId ?? "")?.[1] ?? id);
				await new Promise(r => setTimeout(r, idx === 1 ? 5 : idx === 2 ? 25 : 65));
				const handle = makeHandle(id, req.instanceId!);
				liveTerminals.set(req.instanceId!, handle);
				if (idx === 2) {
					indexBeforeContra = readFileSync(join(f.options.stateDir, `${req.runId}.json`), "utf8");
					const localPath = join(sessionDirRef, "manifest.json");
					const localRaw = readJson<Record<string, unknown>>(localPath);
					atomicJson(localPath, { ...localRaw, token: "tampered-ro-token" });
					tamperedBytes = readFileSync(localPath, "utf8");
				}
				req.onUpdate?.({ ...handle, phase: "created" });
				return handle;
			},
			async nodeExists() { return { state: "present" }; },
			async discoverOwnedNodes(nodes) {
				return nodes.map(target => ({
					target,
					existence: liveTerminals.has(target.instance_id) ? { state: "present", ref: liveTerminals.get(target.instance_id)!.host_ref } : { state: "gone" },
				}));
			},
			async closeNode(node) {
				const existing = liveTerminals.get(node.instance_id);
				if (!existing) return { outcome: "already_gone", note: "gone" };
				assert.deepEqual(node.host_ref, existing.host_ref, "emergency closeNode must receive handle");
				liveTerminals.delete(node.instance_id);
				return { outcome: "closed" };
			},
			async sendWakeUp() { throw new Error("unused"); },
		};

		const svc = new BootstrapService({
			extensionDir: f.options.extensionDir,
			stateDir: f.options.stateDir,
			home: f.home,
			env: { PATH: bin, PI_BOOTSTRAP_HOST: backend, ...(backend === "herdr" ? { HERDR_ENV: "1", HERDR_PANE_ID: "caller" } : {}) },
			pollMs: 10,
			createHost: () => hostImpl,
		});
		const fixedTaskId = `factory_run_contra-ro-${backend}`;
		sessionDirRef = join(f.cwd, ".pi", "agent-sessions", fixedTaskId);
		const launchHandlesDir = dirname(svc.store.launchHandlesRecoveryPath(fixedTaskId));
		mkdirSync(launchHandlesDir, { recursive: true });
		chmodSync(launchHandlesDir, 0o500);
		t.after(() => { try { chmodSync(launchHandlesDir, 0o700); } catch { /* ignore */ } });
		// Also test deterministic error propagation if running as uid 0 where chmod 0500 may not block writes.
		const origSaveRecovery = svc.store.saveLaunchHandlesRecovery.bind(svc.store);
		svc.store.saveLaunchHandlesRecovery = (m, d) => {
			origSaveRecovery(m, d);
			throw new Error("EACCES: injected launch-handles write failure");
		};

		const def = svc.prepareDefinition({
			topology: "graph",
			task: "Managed contradiction read-only recovery test",
			project_cwd: f.cwd,
			agents: [1, 2, 3, 4].map(i => ({ persona: "first", node_id: `n${i}`, sub_task: `Sub ${i}` })),
		}, { provider: "provider", id: "model", thinkingLevel: "medium" });

		const manifest = await svc.launchFromDefinition({
			definition: def,
			submittedBrief: "Run read-only recovery test",
			reserveAttempt: () => ({
				request_id: `req-contra-ro-${backend}`,
				task_id: fixedTaskId,
				factory_managed: {
					version: 1,
					factory_id: "fac-contra-ro",
					factory_name: "fac-contra-ro",
					input_id: "in-ro",
					attempt_id: "att-ro",
					request_id: `req-contra-ro-${backend}`,
					bound_version: "v1",
					canonical_checkout: f.cwd,
					checkout_key: "dev:1:ino:1",
					state_db_path: join(f.root, "fac.sqlite"),
					coord_db_path: join(f.root, "coord.sqlite"),
				},
			}),
		});

		assert.equal(manifest.status, "error");
		assert.match(manifest.error ?? "", /token mismatch/i);
		assert.match(manifest.error ?? "", /launch handle recovery persistence failed/i);
		assert.ok(manifest.cleanup_errors?.some(err => /launch handle recovery persistence failed/i.test(err)), JSON.stringify(manifest.cleanup_errors));
		assert.equal(readFileSync(join(sessionDirRef, "manifest.json"), "utf8"), tamperedBytes, "preserved local manifest must remain untouched");
		assert.equal(readFileSync(join(f.options.stateDir, `${fixedTaskId}.json`), "utf8"), indexBeforeContra, "preserved index manifest must remain untouched");
		assert.equal(liveTerminals.size, 0, "emergency close must leave zero orphan terminals when launch-handles write fails");
		const laterStatus = svc.status(fixedTaskId, f.cwd);
		assert.ok(laterStatus.manifest.cleanup_errors?.some(err => /launch handle recovery persistence failed/i.test(err)), JSON.stringify(laterStatus.manifest.cleanup_errors));
		assert.ok(laterStatus.worker_errors.some(err => /launch handle recovery persistence failed/i.test(err)), JSON.stringify(laterStatus.worker_errors));
	});

	test(`session-dir launch-recovery-error.json (${backend}) is sanitized/bounded on read and cleared on cleanup`, async t => {
		const f = fixture(t);
		const bin = join(f.root, `bin-err-clean-${backend}`);
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(bin, backend), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const liveTerminals = new Map<string, HostNodeHandle>();
		let seq = 0;
		const makeHandle = (id: number, instanceId: string): HostNodeHandle => backend === "herdr"
			? { backend: "herdr", tab_id: `te-${id}`, pane_id: `pe-${id}`, terminal_id: `terme-${id}`, host_ref: { backend: "herdr", tab_id: `te-${id}`, pane_id: `pe-${id}`, terminal_id: `terme-${id}` } }
			: { backend: "hc", host_ref: { backend: "hc", address: `hc-e-${id}`, name: `hc-e-${instanceId}` } };
		const svc = new BootstrapService({
			extensionDir: f.options.extensionDir,
			stateDir: f.options.stateDir,
			home: f.home,
			env: { PATH: bin, PI_BOOTSTRAP_HOST: backend, ...(backend === "herdr" ? { HERDR_ENV: "1", HERDR_PANE_ID: "caller" } : {}) },
			pollMs: 10,
			createHost: () => ({
				backend,
				checkAvailable() {},
				async preflight() { return { backend, workspace_id: backend === "herdr" ? "origin-workspace" : "hc" }; },
				async launchNode(req): Promise<HostNodeHandle> {
					const id = ++seq;
					const handle = makeHandle(id, req.instanceId!);
					liveTerminals.set(req.instanceId!, handle);
					req.onUpdate?.({ ...handle, phase: "created" });
					return handle;
				},
				async nodeExists() { return { state: "present" }; },
				async discoverOwnedNodes(nodes) {
					return nodes.map(target => ({
						target,
						existence: liveTerminals.has(target.instance_id) ? { state: "present", ref: liveTerminals.get(target.instance_id)!.host_ref } : { state: "gone" },
					}));
				},
				async closeNode(node) {
					if (!liveTerminals.has(node.instance_id)) return { outcome: "already_gone", note: "gone" };
					liveTerminals.delete(node.instance_id);
					return { outcome: "closed" };
				},
				async sendWakeUp() { throw new Error("unused"); },
			}),
		});
		const run = await svc.generate({
			topology: "graph",
			task: "Recovery error sidecar cleanup and sanitization",
			project_cwd: f.cwd,
			ready_timeout_ms: 100,
			agents: [{ persona: "first", node_id: "n1", sub_task: "Sub 1" }],
		}, { provider: "provider", id: "model" });
		const sessionSidecar = join(run.session_dir, "launch-recovery-error.json");
		const spoofed = Array.from({ length: 40 }, (_, i) =>
			i === 0
				? "launch handle recovery persistence failed:\x1b[31m\nNeeds attention\r\n\u202espoof " + "X".repeat(1200)
				: `extra-err-${i}`,
		);
		atomicJson(sessionSidecar, { version: 1, task_id: run.task_id, token: run.token, errors: spoofed });

		const beforeClean = svc.status(run.task_id, f.cwd);
		assert.ok((beforeClean.manifest.cleanup_errors?.length ?? 0) <= 16, "recovery error count must be bounded");
		assert.equal(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202e]/.test(beforeClean.manifest.cleanup_errors![0]!), false, "control/bidi/newline chars must be sanitized");
		assert.ok(Array.from(beforeClean.manifest.cleanup_errors![0]!).length <= 500, "recovery error string must be length-bounded");

		const cleaned = await svc.cleanup(run.task_id, undefined, false, f.cwd);
		assert.equal(cleaned.status, "cleaned");
		assert.equal(existsSync(sessionSidecar), false, "cleanup must remove session-dir launch-recovery-error.json");
		const afterClean = svc.status(run.task_id, f.cwd);
		assert.equal(afterClean.manifest.status, "cleaned");
		assert.deepEqual(afterClean.worker_errors, []);
		assert.deepEqual(afterClean.manifest.cleanup_errors ?? [], []);
	});

	test(`svc.cleanup (${backend}) applies launchHandlesRecoveryPath through closeOwnedEntries and removes recovery sidecar`, async t => {
		const f = fixture(t);
		const bin = join(f.root, `bin-rec-clean-${backend}`);
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(bin, backend), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

		const liveTerminals = new Map<string, HostNodeHandle>();
		let seq = 0;
		const makeHandle = (id: number, instanceId: string): HostNodeHandle => backend === "herdr"
			? { backend: "herdr", tab_id: `tc-${id}`, pane_id: `pc-${id}`, terminal_id: `termc-${id}`, host_ref: { backend: "herdr", tab_id: `tc-${id}`, pane_id: `pc-${id}`, terminal_id: `termc-${id}` } }
			: { backend: "hc", host_ref: { backend: "hc", address: `hc-c-${id}`, name: `hc-c-${instanceId}` } };

		const hostImpl: Host = {
			backend,
			checkAvailable() {},
			async preflight() { return { backend, workspace_id: backend === "herdr" ? "origin-workspace" : "hc" }; },
			async launchNode(req): Promise<HostNodeHandle> {
				const id = ++seq;
				const handle = makeHandle(id, req.instanceId!);
				liveTerminals.set(req.instanceId!, handle);
				req.onUpdate?.({ ...handle, phase: "created" });
				return handle;
			},
			async nodeExists() { return { state: "present" }; },
			async discoverOwnedNodes(nodes) {
				return nodes.map(target => ({
					target,
					existence: liveTerminals.has(target.instance_id) ? { state: "present", ref: liveTerminals.get(target.instance_id)!.host_ref } : { state: "gone" },
				}));
			},
			async closeNode(node) {
				const existing = liveTerminals.get(node.instance_id);
				if (!existing) return { outcome: "already_gone", note: "gone" };
				assert.deepEqual(node.host_ref, existing.host_ref, "closeOwnedEntries must receive recovered host_ref");
				liveTerminals.delete(node.instance_id);
				return { outcome: "closed" };
			},
			async sendWakeUp() { throw new Error("unused"); },
		};

		const svc = new BootstrapService({
			extensionDir: f.options.extensionDir,
			stateDir: f.options.stateDir,
			home: f.home,
			env: { PATH: bin, PI_BOOTSTRAP_HOST: backend, ...(backend === "herdr" ? { HERDR_ENV: "1", HERDR_PANE_ID: "caller" } : {}) },
			pollMs: 10,
			createHost: () => hostImpl,
		});
		const run = await svc.generate({
			topology: "graph",
			task: "Standalone recovery sidecar cleanup",
			project_cwd: f.cwd,
			ready_timeout_ms: 100,
			agents: [1, 2].map(i => ({ persona: "first", node_id: `n${i}`, sub_task: `Sub ${i}` })),
		}, { provider: "provider", id: "model" });
		assert.equal(run.status, "error");
		assert.equal(liveTerminals.size, 2);

		// Simulate pre-handle manifest state paired with handles persisted only in launch-handles/<task>.json.
		const persisted = svc.store.load(run.task_id, f.cwd, true);
		svc.store.saveLaunchHandlesRecovery(persisted, true);
		for (const entry of persisted.pane_manifest) {
			delete entry.tab_id;
			delete entry.pane_id;
			delete entry.terminal_id;
			delete entry.host_ref;
			entry.status = "creating";
		}
		svc.store.save(persisted, true);
		const recoveryFile = svc.store.launchHandlesRecoveryPath(run.task_id);
		assert.ok(existsSync(recoveryFile));

		const freshSvc = new BootstrapService({ ...svc.options, createHost: () => hostImpl });
		const cleaned = await freshSvc.cleanup(run.task_id, undefined, false, f.cwd);
		assert.equal(cleaned.status, "cleaned");
		assert.equal(liveTerminals.size, 0, "cleanup via closeOwnedEntries must close all terminals recovered from launchHandlesRecoveryPath");
		assert.equal(existsSync(recoveryFile), false, "cleanup must remove launchHandlesRecoveryPath once cleaned");
	});
}

test("prepareFromDefinition rejects mixed retained isolation/mcp shapes fail-closed", t => {
	const f = fixture(t);
	const def = f.service.prepareDefinition({
		topology: "graph",
		task: "Mixed retained test",
		project_cwd: f.cwd,
		agents: [{ persona: "first", node_id: "n1", sub_task: "Step 1" }],
	}, { provider: "provider", id: "model", thinkingLevel: "medium" });

	// 1. isolated extensions with missing mcp must fail closed.
	const missingMcp = structuredClone(def) as any;
	delete missingMcp.agents[0].mcp;
	assert.throws(() => f.service.prepareFromDefinition(missingMcp, { checkHerdrEnv: false }), /retained mcp policy/i);

	// 2. inherit_with_additions combined with explicit mcp or context_files must fail closed.
	const mixedLegacy = structuredClone(def) as any;
	mixedLegacy.agents[0].extensions.mode = "inherit_with_additions";
	assert.throws(() => f.service.prepareFromDefinition(mixedLegacy, { checkHerdrEnv: false }), /mix.*inherit_with_additions/i);

	// 3. invalid retained context_files policy must fail closed.
	const badCtx = structuredClone(def) as any;
	badCtx.agents[0].context_files = { mode: "enabled" };
	assert.throws(() => f.service.prepareFromDefinition(badCtx, { checkHerdrEnv: false }), /invalid retained context_files policy/i);
});

for (const backend of ["herdr", "hc"] as const) {
	test(`concurrent real ${backend === "herdr" ? "HerdrHost" : "HcHost"} launchNode pool enforces concurrency <= 4, drains partial failure, and cleans up zero orphans`, async t => {
		const f = fixture(t);
		const bin = join(f.root, `bin-realhost-${backend}`);
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		writeFileSync(join(bin, backend), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

		let inFlight = 0;
		let maxInFlight = 0;
		let seq = 0;
		let failOnCreate = false;
		const live = new Map<string, { tab_id?: string; pane_id?: string; terminal_id?: string; address?: string; label: string; instance: string; runId: string }>();

		const svc = new BootstrapService({
			extensionDir: f.options.extensionDir,
			stateDir: join(f.root, `state-realhost-${backend}`),
			home: f.home,
			env: { PATH: bin, PI_BOOTSTRAP_HOST: backend, ...(backend === "herdr" ? { HERDR_ENV: "1", HERDR_PANE_ID: "caller-pane" } : {}) },
			pollMs: 10,
			// Uses default real HerdrHost / HcHost via exec (NO createHost override)!
			exec: async (_cmd, args) => {
				const ok = (val: unknown = "") => ({ code: 0, stdout: JSON.stringify(backend === "herdr" ? { result: val } : val), stderr: "" });
				if (backend === "herdr") {
					if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "origin-ws" } });
					if (args[0] === "tab" && args[1] === "create") {
						inFlight++;
						maxInFlight = Math.max(maxInFlight, inFlight);
						const id = ++seq;
						const label = args[args.indexOf("--label") + 1]!;
						const [runId, instance] = label.split(":");
						const idx = Number(/^a(\d+)-/.exec(instance!)?.[1] ?? id);
						await new Promise(r => setTimeout(r, (8 - (idx % 8)) * 5));
						if (failOnCreate && idx === 3) {
							inFlight--;
							return { code: 1, stdout: "", stderr: "herdr tab create simulated error" };
						}
						const rec = { tab_id: `ht-${id}`, pane_id: `hp-${id}`, terminal_id: `hterm-${id}`, label, instance: instance!, runId: runId! };
						live.set(rec.pane_id, rec);
						return ok({ tab: { tab_id: rec.tab_id }, root_pane: { pane_id: rec.pane_id, terminal_id: rec.terminal_id } });
					}
					if (args[0] === "pane" && args[1] === "run") {
						const paneId = args[2]!;
						const rec = live.get(paneId)!;
						await new Promise(r => setTimeout(r, 15));
						inFlight--;
						const sDir = join(f.cwd, ".pi", "agent-sessions", rec.runId);
						const cfg = readJson<WorkerConfig>(join(sDir, `${rec.instance}.config.json`));
						const regDir = join(cfg.coms_dir, "projects", cfg.coms_project, "agents");
						mkdirSync(regDir, { recursive: true });
						const ready = { task_id: rec.runId, token: cfg.token, instance_id: rec.instance, name: rec.instance, pid: process.pid, session_id: `s-${paneId}`, endpoint: "/tmp/e", model: cfg.expected_model };
						atomicJson(readyPath(sDir, rec.instance), ready);
						atomicJson(join(regDir, `${rec.instance}.json`), ready);
						return ok({});
					}
					if (args[0] === "api" && args[1] === "snapshot") {
						const panes = [...live.values()].map(r => ({ workspace_id: "origin-ws", tab_id: r.tab_id, pane_id: r.pane_id, terminal_id: r.terminal_id }));
						const tabs = [...live.values()].map(r => ({ workspace_id: "origin-ws", tab_id: r.tab_id, label: r.label }));
						return ok({ snapshot: { workspaces: [{ workspace_id: "origin-ws" }], tabs, panes } });
					}
					if (args[0] === "tab" && args[1] === "close") {
						for (const [k, v] of live) if (v.tab_id === args[2]) live.delete(k);
						return ok({});
					}
					if (args[0] === "pane" && args[1] === "close") {
						live.delete(args[2]!);
						return ok({});
					}
				} else {
					if (args[0] === "server" && args[1] === "status") return ok({ core: { id: "core-1", name: "realhc" }, version: "0.1.22" });
					if (args[0] === "run") {
						inFlight++;
						maxInFlight = Math.max(maxInFlight, inFlight);
						const id = ++seq;
						const labelRun = args.find(a => a.startsWith("bootstrap_run="))!;
						const labelNode = args.find(a => a.startsWith("bootstrap_node="))!;
						const runId = labelRun.slice("bootstrap_run=".length);
						const instance = labelNode.slice("bootstrap_node=".length);
						const idx = Number(/^a(\d+)-/.exec(instance)?.[1] ?? id);
						await new Promise(r => setTimeout(r, (8 - (idx % 8)) * 5));
						inFlight--;
						if (failOnCreate && idx === 3) return { code: 1, stdout: "", stderr: "hc run simulated error" };
						const addr = `hc-addr-${id}`;
						const name = args[args.indexOf("--name") + 1]!;
						live.set(addr, { address: addr, label: name, instance, runId });
						const sDir = join(f.cwd, ".pi", "agent-sessions", runId);
						const cfg = readJson<WorkerConfig>(join(sDir, `${instance}.config.json`));
						const regDir = join(cfg.coms_dir, "projects", cfg.coms_project, "agents");
						mkdirSync(regDir, { recursive: true });
						const ready = { task_id: runId, token: cfg.token, instance_id: instance, name: instance, pid: process.pid, session_id: `s-${addr}`, endpoint: "/tmp/e", model: cfg.expected_model };
						atomicJson(readyPath(sDir, instance), ready);
						atomicJson(join(regDir, `${instance}.json`), ready);
						return ok({ address: addr, name, agent: null, cwd: f.cwd, state: "live", turn: 0 });
					}
					if (args[0] === "ls") {
						const terminals = [...live.values()].map(r => ({ address: r.address, name: r.label, cwd: f.cwd, state: "live", turn: 0 }));
						return ok({ hidden_finished: 0, terminals });
					}
					if (args[0] === "get") {
						const rec = live.get(args[args.length - 1]!);
						if (!rec) return { code: 3, stdout: JSON.stringify({ error: { kind: "not_found" } }), stderr: "" };
						return ok({ address: rec.address, name: rec.label, cwd: f.cwd, state: "live", turn: 0, labels: { bootstrap_run: rec.runId, bootstrap_node: rec.instance } });
					}
					if (args[0] === "kill" || args[0] === "rm") {
						live.delete(args[args.length - 1]!);
						return ok({});
					}
				}
				return ok({});
			},
		});

		const nodes6 = Array.from({ length: 6 }, (_, i) => ({ persona: "first", node_id: `h${i + 1}`, sub_task: `Sub ${i + 1}` }));
		const okRun = await svc.generate({ topology: "team", task: "RealHost 6", project_cwd: f.cwd, agents: nodes6, ready_timeout_ms: 5000 });
		assert.equal(okRun.status, "applied", okRun.error);
		assert.equal(maxInFlight, 4);
		assert.equal(live.size, 6);
		assert.equal((await svc.cleanup(okRun.task_id)).status, "cleaned");
		assert.equal(live.size, 0);

		inFlight = 0; maxInFlight = 0; seq = 0; failOnCreate = true;
		const failRun = await svc.generate({ topology: "team", task: "RealHost 6 fail", project_cwd: f.cwd, agents: nodes6, ready_timeout_ms: 5000 });
		assert.equal(failRun.status, "error");
		assert.equal(inFlight, 0, "all in-flight launches must drain");
		assert.equal((await svc.cleanup(failRun.task_id)).status, "cleaned");
		assert.equal(live.size, 0, "cleanup after partial failure on real Host leaves 0 orphans");
	});
}
