import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync } from "node:fs";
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
	const load = (cwd = f.cwd) => {
		let active = ["read", "other_active"];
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

test("session startup and reload discover only current-cwd open or uncleaned runs without creating state", async t => {
	const f = dispatcherFixture(t);
	const fresh = f.load();
	await fresh.start();
	assert.deepEqual(fresh.active, ["read", "other_active", "bootstrap_generate"]);
	assert.equal(existsSync(defaultFactoryStorePath()), false);
	assert.equal(existsSync(f.stateDir), false);
	const manifest = await f.service.generate({ topology: "team", task: "Inspect", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const resumed = f.load();
	await resumed.start();
	for (const tool of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) assert.ok(resumed.active.includes(tool), tool);
	assert.ok(!resumed.active.includes("bootstrap_recover"));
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
	const before = f.load(); await before.start();
	assert.ok(before.active.includes("factory_inspect"));
	assert.ok(!before.active.includes("bootstrap_status"), "publishing a factory creates no run");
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
	const d = f.load(); await d.start();
	assert.ok(!d.active.includes("bootstrap_recover"));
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
		const dispatcher = f.load();
		await dispatcher.start();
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
		for (const trigger of ["factory_inspect", "queue", "receipt", "bootstrap_status", "/factory"] as const) {
			const d = f.load();
			await d.start();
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
		assert.deepEqual(ops({ action: "proposals", factory_id: factory.factory_id }), [], "discovery does not create proposals");
		assert.equal(ops.canProposeConstraint(factory.factory_id, "missing-run"), false);
	});
}
