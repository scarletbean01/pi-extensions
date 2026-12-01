import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultFactoryStorePath } from "../factory/operations.ts";
import { handoffClaimPath } from "./handoff.ts";
import { atomicJson, completionRecord, resultPath } from "./session-store.ts";
const { default: registerBootstrap } = await import("../bootstrap.ts");

function dispatcherFixture(t: test.TestContext) {
	const f = serviceFixture(t, ["builder", "reviewer"]);
	const values = { HOME: f.home, PI_CODING_AGENT_DIR: join(f.home, ".pi", "agent"), PI_BOOTSTRAP_STATE_DIR: f.stateDir, PI_FACTORY_STATE_DIR: join(f.root, "factory-state") };
	const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
	Object.assign(process.env, values);
	t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
	const load = (cwd = f.cwd, restoredActive = ["read", "other_active"]) => {
		let active = [...restoredActive];
		const tools = new Map<string, any>();
		const commands = new Map<string, any>();
		const hooks = new Map<string, Function>();
		registerBootstrap({
			getActiveTools: () => [...active], setActiveTools: (names: string[]) => { active = [...names]; },
			registerTool: (tool: any) => { tools.set(tool.name, tool); if (tool.defaultActive !== false) active.push(tool.name); },
			registerCommand: (name: string, command: any) => commands.set(name, command),
			on: (name: string, hook: Function) => hooks.set(name, hook),
			exec: async () => { throw new Error("Unexpected Host operation in read-only dispatcher test"); },
		} as any);
		const ctx = { cwd, hasUI: false, ui: { notify() {}, setTheme: () => ({ success: true }) } };
		t.after(() => hooks.get("session_shutdown")?.({}, ctx));
		return { tools, commands, ctx, get active() { return [...active]; }, start: () => hooks.get("session_start")!({}, ctx),
			call: (name: string, params: unknown) => tools.get(name).execute("call", params, undefined, undefined, ctx) };
	};
	return { ...f, load };
}
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import { isolatedPiEnvironment, spawnGroup } from "./test-harness.ts";

test("real Pi reload reconciles restored Bootstrap tools without a provider or Host launch", { timeout: 20_000 }, async t => {
	const probe = spawnSync("pi", ["--version"], { encoding: "utf8", timeout: 3_000 });
	if (probe.error?.code === "ENOENT") { t.skip("pi is not installed"); return; }
	assert.equal(probe.status, 0, probe.stderr || probe.error?.message);
	const iso = isolatedPiEnvironment();
	const logPath = join(iso.root, "active-tools.jsonl");
	const extensionPath = join(iso.root, "reload-probe.ts");
	writeFileSync(extensionPath, `
import { appendFileSync } from "node:fs";
export default function (pi: any) {
  pi.registerTool({ name: "probe_unrelated", label: "Probe", description: "Probe", parameters: { type: "object", properties: {} }, defaultActive: false, async execute() { return { content: [{ type: "text", text: "ok" }] }; } });
  pi.on("session_start", (event: any) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ reason: event.reason, active: pi.getActiveTools() }) + "\\n"));
  pi.registerCommand("seed-reload", { description: "Restore stale tool names then reload", handler: async (_args: any, ctx: any) => {
    pi.setActiveTools([...pi.getActiveTools(), "bootstrap_status", "bootstrap_report", "probe_unrelated"]);
    await ctx.reload();
  } });
}
`);
	const bootstrapPath = fileURLToPath(new URL("../bootstrap.ts", import.meta.url));
	const group = spawnGroup("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "--mode", "rpc",
		"-e", bootstrapPath, "-e", extensionPath,
	], { cwd: iso.root, env: iso.env });
	let stdout = "";
	let stderr = "";
	group.child.stdout.on("data", data => { stdout += data.toString(); });
	group.child.stderr.on("data", data => { stderr += data.toString(); });
	t.after(async () => { await group.stop(); iso.cleanup(); });
	const readEvents = () => existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
	const waitFor = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 8_000;
		while (!predicate()) {
			assert.ok(Date.now() < deadline, `${message}\n${stderr}\n${stdout}`);
			await new Promise(resolve => setTimeout(resolve, 20));
		}
	};
	await waitFor(() => readEvents().length >= 1 || group.child.exitCode !== null, "Pi did not start");
	assert.equal(group.child.exitCode, null, `Pi exited during startup\n${stderr}\n${stdout}`);
	const first = readEvents()[0]!;
	assert.equal(first.reason, "startup");
	assert.ok(first.active.includes("bootstrap_generate"));
	assert.ok(!first.active.includes("bootstrap_status"));
	group.child.stdin.write(JSON.stringify({ id: "seed-reload", type: "prompt", message: "/seed-reload" }) + "\n");
	await waitFor(() => readEvents().length >= 2 || group.child.exitCode !== null, "Pi did not finish reload");
	assert.equal(group.child.exitCode, null, `Pi exited during reload\n${stderr}\n${stdout}`);
	const reloaded = readEvents()[1]!;
	assert.equal(reloaded.reason, "reload");
	assert.ok(reloaded.active.includes("probe_unrelated"), "another extension's restored active tool is preserved");
	for (const name of ["bootstrap_status", "bootstrap_report", "bootstrap_recover", "bootstrap_cancel", "bootstrap_cleanup", "factory_inspect", "factory_propose_constraint"]) {
		assert.ok(!reloaded.active.includes(name), `${name} should not be restored without durable demand`);
	}
	assert.doesNotMatch(stdout, /agent_start|tool_execution_start/, "reload probe must not call a model or launch a Host node");
});

test("session start reconciles Pi-restored lazy tools against durable state without touching other tools", async t => {
	const f = dispatcherFixture(t);
	const restoredLazy = ["bootstrap_status", "bootstrap_report", "bootstrap_recover", "bootstrap_cancel", "bootstrap_cleanup", "factory_inspect", "factory_propose_constraint"];
	const restored = f.load(f.cwd, ["read", "extension_active", ...restoredLazy, "extension_also_active"]);
	await restored.start();
	assert.deepEqual(restored.active, ["read", "extension_active", "extension_also_active", "bootstrap_generate"], "stale restored lazy tools are removed while unrelated order is preserved");
	const fresh = f.load();
	await fresh.start();
	assert.deepEqual(fresh.active, ["read", "other_active", "bootstrap_generate"]);
	assert.equal(existsSync(defaultFactoryStorePath()), false);
	assert.equal(existsSync(f.stateDir), false);
	const manifest = await f.service.generate({ topology: "team", task: "Inspect", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const resumed = f.load(f.cwd, ["read", "other_active", "bootstrap_status", "bootstrap_report"]);
	await resumed.start();
	for (const tool of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) assert.ok(resumed.active.includes(tool), tool);
	assert.ok(!resumed.active.includes("bootstrap_recover"));
	assert.ok(!resumed.active.includes("factory_inspect"));
	const otherCwd = f.load(f.root);
	await otherCwd.start();
	assert.deepEqual(otherCwd.active, fresh.active, "other checkout's runs do not activate tools");
	await f.service.cleanup(manifest.task_id);
	// Activate-once holds in the current session, even after resource closure.
	await resumed.commands.get("boot").handler("", resumed.ctx);
	assert.ok(resumed.active.includes("bootstrap_cleanup"));
	const reloaded = f.load();
	await reloaded.start();
	assert.deepEqual(reloaded.active, fresh.active, "reload reevaluates cleaned runs from durable state");
});

test("factory discovery ignores deleted factories, while commands explicitly activate tools", async t => {
	const f = dispatcherFixture(t);
	const ops = factoryOperations(defaultFactoryStorePath(), f.service);
	const factory = ops({ action: "publish", name: "retired", sessionModel: { provider: "provider", id: "model", thinkingLevel: "medium" }, draft: {
		topology: "team", task: "Inspect", project_cwd: f.cwd, agents: [{ persona: "builder", sub_task: "Inspect" }],
	} });
	const before = f.load(f.cwd, ["read", "other_active", "factory_inspect", "bootstrap_status"]); await before.start();
	assert.ok(before.active.includes("factory_inspect"));
	assert.ok(!before.active.includes("bootstrap_status"), "a restored lifecycle tool is removed when no run exists");
	const authority = createManagerAuthority();
	ops({ action: "resume", factory_id: factory.factory_id, authority });
	await ops({ action: "delete", factory_id: factory.factory_id, authority, confirm: async () => true });
	await before.commands.get("factory").handler("list", before.ctx);
	assert.ok(before.active.includes("factory_inspect"), "deletion never deactivates mid-session");
	const after = f.load(); await after.start();
	assert.deepEqual(after.active, ["read", "other_active", "bootstrap_generate"]);
	await after.commands.get("bootgraph").handler("clear", after.ctx);
	for (const name of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) assert.ok(after.active.includes(name));
	assert.ok(!after.active.includes("factory_inspect"));
	await after.commands.get("factory").handler("list", after.ctx);
	assert.ok(after.active.includes("factory_inspect"));
});

test("status activates recovery only after observing delivery or handoff errors", async t => {
	const f = dispatcherFixture(t);
	const manifest = await f.service.generate({ topology: "chain", task: "Inspect", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }, { persona: "reviewer", sub_task: "Review" }] }, { provider: "provider", id: "model" });
	const d = f.load(); await d.start();
	let status = await d.call("bootstrap_status", { task_id: manifest.task_id });
	assert.equal(status.isError, undefined);
	assert.ok(!d.active.includes("bootstrap_recover"), "healthy pending status stays lean");
	const entry = manifest.pane_manifest[0];
	atomicJson(resultPath(manifest.session_dir, entry.instance_id), completionRecord(f.configs[0], {
		node_id: entry.node_id, agent_name: entry.persona_name, status: "success", summary: "Done", detail: "",
	}, "failed", new Date().toISOString()));
	status = await d.call("bootstrap_status", { task_id: manifest.task_id });
	assert.ok(status.details.delivery_errors.length > 0);
	assert.ok(d.active.includes("bootstrap_recover"));
	const tools = d.active;
	await d.call("bootstrap_status", { task_id: "missing" });
	assert.deepEqual(d.active, tools, "later observations never deactivate tools");
});

test("handoff evidence errors activate recovery even without a recorded delivery failure", async t => {
	const f = dispatcherFixture(t);
	const manifest = await f.service.generate({ topology: "chain", task: "Inspect", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }, { persona: "reviewer", sub_task: "Review" }] }, { provider: "provider", id: "model" });
	atomicJson(handoffClaimPath(manifest.session_dir, manifest.pane_manifest[1].instance_id), { version: 999 });
	const d = f.load(f.cwd, ["read", "other_active", "bootstrap_recover"]); await d.start();
	assert.ok(d.active.includes("bootstrap_recover"), "session start retains recovery when durable handoff evidence is broken");
	const status = await d.call("bootstrap_status", { task_id: manifest.task_id });
	assert.equal(status.isError, undefined, JSON.stringify(status));
	assert.ok(status.details.agents.some((a: any) => a.handoff?.problems.length));
	assert.ok(d.active.includes("bootstrap_recover"));
});

// The authoritative proposal predicate must be read-only and match proposal admission,
// including first-pass, unfinished, revision and human-response cases.
for (const kind of ["first-pass", "revision", "intervention"] as const) {
	test(`proposal discovery uses recorded ${kind} run evidence`, async t => {
		const f = dispatcherFixture(t);
		const ops = factoryOperations(defaultFactoryStorePath(), f.service);
		const model = { provider: "provider", id: "model", thinkingLevel: "medium" as const };
		const factory = ops({ action: "publish", name: "quality", sessionModel: model, draft: {
			topology: "graph", task: "Build and review", project_cwd: f.cwd,
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build", ...(kind === "intervention" ? { intervention: { choices: [{ choice_id: "proceed", label: "Proceed" }] } } : {}) },
				{ node_id: "review", persona: "reviewer", sub_task: "Review", depends_on: ["build"],
					output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "reject"] } } },
					decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" } },
			],
		} });
		const authority = createManagerAuthority();
		ops({ action: "resume", factory_id: factory.factory_id, authority });
		ops({ action: "submit", factory_id: factory.factory_id, reference: "input", brief: "Build", authority });
		const launch = await ops({ action: "launch", factory_id: factory.factory_id, authority });
		assert.equal(ops.canProposeConstraint(factory.factory_id, launch.task_id), false, "unfinished runs are ineligible");
		const triggers = ["factory_inspect", "queue", "receipt", "bootstrap_status", "/factory"] as const;
		const dispatchers = triggers.map(() => f.load());
		for (const dispatcher of dispatchers) await dispatcher.start();
		const dispatcher = dispatchers[0]!;
		assert.ok(dispatcher.active.includes("factory_inspect"), "published factory activates inspection at session start");
		assert.ok(dispatcher.active.includes("bootstrap_status"), "open run activates lifecycle tools");
		assert.ok(!dispatcher.active.includes("factory_propose_constraint"), "unfinished run does not activate proposal tool");
		const [buildEntry, reviewEntry] = launch.manifest.pane_manifest;
		const build = workerFromConfig(t, join(launch.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
		const review = workerFromConfig(t, join(launch.manifest.session_dir, `${reviewEntry.instance_id}.config.json`));
		await build.start(); await review.start();
		await build.beforeStart(); await review.beforeStart();
		if (kind === "intervention") {
			const waiting = build.requestDirection({ question: "Proceed?", reason: "Clarify", choices: ["proceed"] });
			let requestId: string | undefined;
			for (let n = 0; n < 50 && !requestId; n++) {
				requestId = ops({ action: "requests", factory_id: factory.factory_id }).find(r => r.state === "pending")?.request_id;
				if (!requestId) await new Promise(resolve => setTimeout(resolve, 15));
			}
			assert.ok(requestId);
			ops({ action: "respond_request", factory_id: factory.factory_id, request_id: requestId, authority, response: { kind: "choice", choice_id: "proceed" } });
			await waiting;
		}
		await build.complete({ status: "success", summary: "Built", detail: "" });
		await review.beforeStart(notification(build, review)); await review.deliverFollowUps();
		if (kind === "revision") {
			await review.complete({ status: "success", summary: "Fix", detail: "", outputs: { verdict: "reject" } });
			await build.beforeStart(notification(review, build)); await build.deliverFollowUps();
			await build.complete({ status: "success", summary: "Fixed", detail: "" });
			await review.beforeStart(notification(build, review)); await review.deliverFollowUps();
		}
		await review.complete({ status: "success", summary: "Approved", detail: "", outputs: { verdict: "approve" } });
		assert.equal(ops.canProposeConstraint(factory.factory_id, launch.task_id), kind !== "first-pass");
		for (const [index, trigger] of triggers.entries()) {
			const d = dispatchers[index]!;
			assert.ok(!d.active.includes("factory_propose_constraint"));
			if (trigger === "/factory") await d.commands.get("factory").handler(`inspect ${factory.factory_id}`, d.ctx);
			else {
				const result = await d.call(trigger === "bootstrap_status" ? trigger : "factory_inspect", trigger === "bootstrap_status" ? { task_id: launch.task_id }
					: { action: trigger === "factory_inspect" ? "inspect" : trigger, factory_id: factory.factory_id, ...(trigger === "receipt" ? { reference: "input" } : {}) });
				assert.equal(result.isError, undefined, JSON.stringify(result));
			}
			assert.equal(d.active.includes("factory_propose_constraint"), kind !== "first-pass", trigger);
			assert.ok(d.active.includes("other_active"));
			assert.ok(!d.active.includes("other_inactive"));
		}
		const lazyTools = ["bootstrap_status", "bootstrap_report", "bootstrap_recover", "bootstrap_cancel", "bootstrap_cleanup", "factory_inspect", "factory_propose_constraint"];
		const reloaded = f.load(f.cwd, ["read", "other_active", ...lazyTools]);
		await reloaded.start();
		for (const tool of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup", "factory_inspect"]) assert.ok(reloaded.active.includes(tool), tool);
		assert.ok(!reloaded.active.includes("bootstrap_recover"), "no delivery or handoff error exists");
		assert.equal(reloaded.active.includes("factory_propose_constraint"), kind !== "first-pass", "reload reconciles proposal activation from durable evidence");
		assert.deepEqual(ops({ action: "proposals", factory_id: factory.factory_id }), [], "discovery does not create proposals");
		assert.equal(ops.canProposeConstraint(factory.factory_id, "missing-run"), false);
	});
}
