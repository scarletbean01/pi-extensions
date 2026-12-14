import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { defaultFactoryStorePath } from "../factory/operations.ts";
import { handoffClaimPath, handoffOfferPath, handoffRecoveryPath, handoffRejectionsPath } from "./handoff.ts";
import { claimPendingSteeringNotes, createSteeringNoteRecord } from "./steering.ts";
import { atomicJson, completionRecord, resultPath, STARTUP_EVIDENCE_MAX_BYTES } from "./session-store.ts";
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
		return { tools, commands, ctx, get active() { return [...active]; }, start: async () => {
			await hooks.get("session_start")!({}, ctx);
			await hooks.get("resources_discover")?.({ cwd, reason: "startup" }, ctx);
		}, call: (name: string, params: unknown) => tools.get(name).execute("call", params, undefined, undefined, ctx) };
	};
	return { ...f, load };
}
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { notification, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

function directorySnapshot(root: string) {
	const entries: string[] = [];
	const files: Record<string, string> = {};
	const visit = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const path = join(dir, entry.name);
			const name = relative(root, path);
			entries.push(`${entry.isDirectory() ? "dir" : "file"}:${name}`);
			if (entry.isDirectory()) visit(path);
			else files[name] = readFileSync(path, "base64");
		}
	};
	visit(root);
	return { entries, files };
}

test("startup discovery is passive for a dead parked writer", async t => {
	const f = dispatcherFixture(t);
	const manifest = await f.service.generate({
		topology: "graph", task: "Dead parked writer discovery", project_cwd: f.cwd, cleanup: "manual",
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build", write_paths: ["src/a"] },
			{ node_id: "review", persona: "reviewer", sub_task: "Review", depends_on: ["build"],
				output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } } },
				decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build" } },
			{ node_id: "peer", persona: "builder", sub_task: "Peer" },
			{ node_id: "merge", persona: "reviewer", sub_task: "Merge", depends_on: ["review", "peer"] },
		],
	}, { provider: "provider", id: "model" });
	const node = (id: string) => manifest.pane_manifest.find(entry => entry.node_id === id)!;
	const worker = (id: string) => workerFromConfig(t, join(manifest.session_dir, `${node(id).instance_id}.config.json`));
	const build = worker("build");
	const review = worker("review");
	const peer = worker("peer");
	const merge = worker("merge");
	await Promise.all([build.start(), review.start(), peer.start(), merge.start()]);
	await Promise.all([build.beforeStart(), review.beforeStart(), peer.beforeStart(), merge.beforeStart()]);
	await build.complete({ status: "success", summary: "Built", detail: "Built" });
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();
	await review.complete({ status: "success", summary: "Needs revision", detail: "Needs revision", outputs: { verdict: "changes_requested" } });
	await peer.complete({ status: "success", summary: "Peer", detail: "Peer" });
	await merge.beforeStart(notification(peer, merge));
	await merge.deliverFollowUps();
	build.vanish();

	const factoryStateDir = join(f.root, "factory-state");
	const snap = (dir: string) => existsSync(dir) ? directorySnapshot(dir) : undefined;
	const beforeSession = snap(manifest.session_dir);
	const beforeState = snap(f.stateDir);
	const beforeFactory = snap(factoryStateDir);
	const dispatcher = f.load(f.cwd, ["read", "other_active"]);
	await dispatcher.start();
	assert.deepEqual(snap(manifest.session_dir), beforeSession, "discovery must not create transition/finalization files or alter ownership/result bytes");
	assert.deepEqual(snap(f.stateDir), beforeState, "discovery must not modify bootstrap state index");
	assert.deepEqual(snap(factoryStateDir), beforeFactory, "discovery must not create or modify factory state");
	for (const name of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) assert.ok(dispatcher.active.includes(name), name);
});

test("session startup skips malformed index records and still reconciles valid runs", async t => {
	const f = dispatcherFixture(t);
	const manifest = await f.service.generate({ topology: "team", task: "Valid alongside corrupt index", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const valid = JSON.parse(readFileSync(join(f.stateDir, `${manifest.task_id}.json`), "utf8"));
	writeFileSync(join(f.stateDir, "corrupt-cwd.json"), JSON.stringify({ ...valid, task_id: "corrupt-cwd", project_cwd: null }));
	writeFileSync(join(f.stateDir, "corrupt-date.json"), JSON.stringify({ ...valid, task_id: "corrupt-date", updated_at: 17 }));
	const dispatcher = f.load(f.cwd, ["read", "other_active", "bootstrap_recover", "factory_inspect"]);
	await dispatcher.start();
	for (const name of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) assert.ok(dispatcher.active.includes(name), name);
	assert.ok(!dispatcher.active.includes("bootstrap_recover"));
	assert.ok(!dispatcher.active.includes("factory_inspect"));
});

test("session startup skips FIFO, directory, and symlink index entries and local FIFOs without blocking", async t => {
	const f = dispatcherFixture(t);
	const manifest = await f.service.generate({ topology: "team", task: "Valid alongside non-regular index entries", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const valid = join(f.stateDir, `${manifest.task_id}.json`);
	const fifo = join(f.stateDir, "corrupt-fifo.json");
	const linkedRun = await f.service.generate({ topology: "team", task: "Run behind symlink", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const linked = join(f.stateDir, `${linkedRun.task_id}.json`);
	const target = join(f.root, "linked-target.json");
	// Only index entries can provide run evidence in this test.
	for (const run of [manifest, linkedRun]) unlinkSync(join(run.session_dir, "manifest.json"));
	renameSync(linked, target);
	symlinkSync(target, linked);
	mkdirSync(join(f.stateDir, "corrupt-directory.json"));
	const local = join(f.cwd, ".pi", "agent-sessions", "local-fifo");
	mkdirSync(local);
	const localFifo = join(local, "manifest.json");
	execFileSync("mkfifo", [fifo, localFifo], { timeout: 5_000 });
	try {
		// A synchronous FIFO read would block in-process test timers. Kill the probe process on timeout instead.
		const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
			import ${JSON.stringify(new URL("./test-support/chain-fixture.ts", import.meta.url).href)};
			import assert from "node:assert/strict";
			import { unlinkSync } from "node:fs";
			const { default: registerBootstrap } = await import(${JSON.stringify(new URL("../bootstrap.ts", import.meta.url).href)});
			const ctx = { cwd: process.argv[1], hasUI: false, ui: { notify() {}, setTheme: () => ({ success: true }) } };
			const lifecycle = ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"];
			const startup = async () => {
				let active = ["read", ...lifecycle];
				const hooks = new Map();
				registerBootstrap({
					getActiveTools: () => [...active], setActiveTools: names => { active = names; },
					registerTool: tool => { if (tool.defaultActive !== false) active.push(tool.name); }, registerCommand() {},
					on: (name, hook) => hooks.set(name, hook),
					exec: async () => { throw new Error("Unexpected Host operation during startup"); },
				});
				await hooks.get("session_start")({}, ctx);
				await hooks.get("resources_discover")({ cwd: ctx.cwd, reason: "reload" }, ctx);
				await hooks.get("session_shutdown")({}, ctx);
				return active;
			};
			assert.deepEqual(await startup(), ["read", ...lifecycle, "bootstrap_generate"]);
			unlinkSync(process.argv[2]);
			assert.deepEqual(await startup(), ["read", "bootstrap_generate"]);
		`, f.cwd, valid], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
		assert.ifError(probe.error);
		assert.equal(probe.status, 0, probe.stderr);
	} finally { unlinkSync(fifo); unlinkSync(localFifo); }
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

test("reload keeps lifecycle tools for a valid local-only run, but not cleaned or invalid local manifests", async t => {
	const f = dispatcherFixture(t);
	const launch = (task: string) => f.service.generate({ topology: "team", task, project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const open = await launch("Open local-only run");
	const cleaned = await launch("Cleaned local-only run");
	const invalid = await launch("Invalid local-only run");
	const linked = await launch("Symlinked local-only manifest");
	await f.service.cleanup(cleaned.task_id);
	for (const run of [open, cleaned, invalid, linked]) unlinkSync(join(f.stateDir, `${run.task_id}.json`));
	writeFileSync(join(invalid.session_dir, "manifest.json"), "not JSON");
	const linkedPath = join(linked.session_dir, "manifest.json");
	const target = join(f.root, "local-target.json");
	renameSync(linkedPath, target);
	symlinkSync(target, linkedPath);

	const lifecycle = ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"];
	const restored = ["read", "other_active", ...lifecycle];
	const before = directorySnapshot(open.session_dir);
	const resumed = f.load(f.cwd, restored);
	await resumed.start();
	assert.deepEqual(resumed.active, [...restored, "bootstrap_generate"]);
	assert.deepEqual(directorySnapshot(open.session_dir), before);
	assert.equal(existsSync(join(f.stateDir, `${open.task_id}.json`)), false, "startup must not rebuild the index");
	const elsewhere = f.load(f.root, restored);
	await elsewhere.start();
	assert.deepEqual(elsewhere.active, ["read", "other_active", "bootstrap_generate"]);

	// An indexed cleanup takes precedence even if the old local manifest still says open.
	await f.service.cleanup(open.task_id, undefined, false, f.cwd);
	writeFileSync(join(open.session_dir, "manifest.json"), Buffer.from(before.files["manifest.json"], "base64"));
	const reloaded = f.load(f.cwd, restored);
	await reloaded.start();
	assert.deepEqual(reloaded.active, ["read", "other_active", "bootstrap_generate"]);
});

test("startup ignores cleaned-only local manifests without activating run tools", async t => {
	const f = dispatcherFixture(t);
	const cleaned = await f.service.generate({ topology: "team", task: "Cleaned local-only run", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	await f.service.cleanup(cleaned.task_id);
	unlinkSync(join(f.stateDir, `${cleaned.task_id}.json`));
	const restored = ["read", "other_active", "bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"];
	const idle = f.load(f.cwd, restored);
	await idle.start();
	assert.deepEqual(idle.active, ["read", "other_active", "bootstrap_generate"]);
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

test("handoff evidence errors activate recovery via bootstrap_status without startup walking handoff evidence", async t => {
	const f = dispatcherFixture(t);
	const manifest = await f.service.generate({ topology: "chain", task: "Inspect", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }, { persona: "reviewer", sub_task: "Review" }] }, { provider: "provider", id: "model" });
	atomicJson(handoffClaimPath(manifest.session_dir, manifest.pane_manifest[1].instance_id), { version: 999 });
	const d = f.load(f.cwd, ["read", "other_active", "bootstrap_recover"]); await d.start();
	assert.ok(!d.active.includes("bootstrap_recover"), "startup reconciles without walking handoff evidence");
	for (const tool of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) assert.ok(d.active.includes(tool), tool);
	const status = await d.call("bootstrap_status", { task_id: manifest.task_id });
	assert.equal(status.isError, undefined, JSON.stringify(status));
	assert.ok(status.details.agents.some((a: any) => a.handoff?.problems.length));
	assert.ok(d.active.includes("bootstrap_recover"));
});

test("startup skips FIFOs at progress, indexed local manifest, handoff, and lock paths and reconciles promptly", async t => {
	const f = dispatcherFixture(t);
	const manifest = await f.service.generate({ topology: "chain", task: "FIFOs on deeper evidence", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }, { persona: "reviewer", sub_task: "Review" }] }, { provider: "provider", id: "model" });
	const [src, dst] = manifest.pane_manifest;
	const localManifest = join(manifest.session_dir, "manifest.json");
	unlinkSync(localManifest);
	const fifos = [...new Set([
		join(manifest.session_dir, `${src.instance_id}.progress.json`),
		localManifest,
		handoffOfferPath(manifest.session_dir, dst.instance_id),
		handoffClaimPath(manifest.session_dir, dst.instance_id),
		handoffRecoveryPath(manifest.session_dir, dst.instance_id),
		handoffRejectionsPath(manifest.session_dir, dst.instance_id),
		join(f.stateDir, `${manifest.task_id}.lock`),
	])];
	execFileSync("mkfifo", fifos, { timeout: 5_000 });
	try {
		const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
			import ${JSON.stringify(new URL("./test-support/chain-fixture.ts", import.meta.url).href)};
			import assert from "node:assert/strict";
			const { default: registerBootstrap } = await import(${JSON.stringify(new URL("../bootstrap.ts", import.meta.url).href)});
			const ctx = { cwd: process.argv[1], hasUI: false, ui: { notify() {}, setTheme: () => ({ success: true }) } };
			let active = ["read", "bootstrap_recover"];
			const hooks = new Map();
			registerBootstrap({
				getActiveTools: () => [...active], setActiveTools: names => { active = names; },
				registerTool: tool => { if (tool.defaultActive !== false) active.push(tool.name); }, registerCommand() {},
				on: (name, hook) => hooks.set(name, hook),
				exec: async () => { throw new Error("Unexpected Host operation during startup"); },
			});
			await hooks.get("session_start")({}, ctx);
			await hooks.get("resources_discover")({ cwd: ctx.cwd, reason: "startup" }, ctx);
			await hooks.get("session_shutdown")({}, ctx);
			assert.deepEqual(active, ["read", "bootstrap_generate", "bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]);
		`, f.cwd], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
		assert.ifError(probe.error);
		assert.equal(probe.status, 0, probe.stderr);
	} finally {
		for (const fifo of fifos) {
			try { unlinkSync(fifo); } catch { /* already cleaned */ }
		}
	}
});

test("startup rejects oversized regular index and local manifests while reconciling valid runs", async t => {
	const f = dispatcherFixture(t);
	const good = await f.service.generate({ topology: "team", task: "Good run", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const rawGood = JSON.parse(readFileSync(join(f.stateDir, `${good.task_id}.json`), "utf8"));
	const oversizedPadding = "x".repeat(STARTUP_EVIDENCE_MAX_BYTES + 1024);

	const bigIndexPath = join(f.stateDir, "oversized-index.json");
	writeFileSync(bigIndexPath, JSON.stringify({ ...rawGood, task_id: "oversized-index", task: oversizedPadding }));

	const bigLocalDir = join(f.cwd, ".pi", "agent-sessions", "oversized-local");
	mkdirSync(bigLocalDir, { recursive: true });
	writeFileSync(join(bigLocalDir, "manifest.json"), JSON.stringify({
		...rawGood, task_id: "oversized-local", session_dir: bigLocalDir, task: oversizedPadding,
	}));

	const withGood = f.load(f.cwd, ["read", "other_active"]);
	await withGood.start();
	for (const tool of ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"]) assert.ok(withGood.active.includes(tool), tool);

	unlinkSync(join(f.stateDir, `${good.task_id}.json`));
	unlinkSync(join(good.session_dir, "manifest.json"));
	const withoutGood = f.load(f.cwd, ["read", "other_active", "bootstrap_status"]);
	await withoutGood.start();
	assert.deepEqual(withoutGood.active, ["read", "other_active", "bootstrap_generate"], "oversized index and local manifests alone do not activate run tools");
});

test("local-only run admission rejects parent-relative instance_id, missing token/phase, empty roster, mismatched dir, and symlinked sessions root", async t => {
	const f = dispatcherFixture(t);
	const templateRun = await f.service.generate({ topology: "team", task: "Template", project_cwd: f.cwd,
		agents: [{ persona: "builder", sub_task: "Inspect" }] }, { provider: "provider", id: "model" });
	const base = JSON.parse(readFileSync(join(f.stateDir, `${templateRun.task_id}.json`), "utf8"));
	unlinkSync(join(f.stateDir, `${templateRun.task_id}.json`));
	unlinkSync(join(templateRun.session_dir, "manifest.json"));

	// Sibling evidence directory with a valid run manifest and progress FIFO to ensure no sibling escape happens.
	const siblingDir = join(f.cwd, ".pi", "agent-sessions", "sibling-run");
	mkdirSync(siblingDir, { recursive: true });
	writeFileSync(join(siblingDir, "node.progress.json"), JSON.stringify({ token: "sib", updated_at: Date.now(), state: "working" }));

	const writeLocal = (dirName: string, manifest: Record<string, unknown>) => {
		const dir = join(f.cwd, ".pi", "agent-sessions", dirName);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
		return dir;
	};

	const parentRelDir = writeLocal("bad-parent-rel", {
		...base, task_id: "bad-parent-rel",
		session_dir: join(base.project_cwd, ".pi", "agent-sessions", "bad-parent-rel"),
		pane_manifest: [{ ...base.pane_manifest[0], instance_id: "../sibling-run/node" }],
	});
	assert.ok(existsSync(parentRelDir));
	writeLocal("missing-token", {
		...base, task_id: "missing-token", token: undefined,
		session_dir: join(base.project_cwd, ".pi", "agent-sessions", "missing-token"),
	});
	writeLocal("missing-phase", {
		...base, task_id: "missing-phase", phase: "",
		session_dir: join(base.project_cwd, ".pi", "agent-sessions", "missing-phase"),
	});
	writeLocal("empty-roster", {
		...base, task_id: "empty-roster",
		session_dir: join(base.project_cwd, ".pi", "agent-sessions", "empty-roster"),
		pane_manifest: [],
	});
	writeLocal("dir-mismatch", {
		...base, task_id: "other-id",
		session_dir: join(base.project_cwd, ".pi", "agent-sessions", "other-id"),
	});

	const lifecycle = ["bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup"];
	const rejected = f.load(f.cwd, ["read", "other_active", ...lifecycle]);
	await rejected.start();
	assert.deepEqual(rejected.active, ["read", "other_active", "bootstrap_generate"], "invalid local-only manifests must not activate run tools");

	// Also verify symlinked sessions root rejects a valid local-only manifest inside it.
	const validDir = writeLocal("valid-local", {
		...base, task_id: "valid-local",
		session_dir: join(base.project_cwd, ".pi", "agent-sessions", "valid-local"),
	});
	const goodCheck = f.load(f.cwd, ["read", "other_active"]);
	await goodCheck.start();
	for (const tool of lifecycle) assert.ok(goodCheck.active.includes(tool), tool);

	const realSessions = join(f.cwd, ".pi", "agent-sessions");
	const relocatedSessions = join(f.root, "relocated-sessions");
	renameSync(realSessions, relocatedSessions);
	symlinkSync(relocatedSessions, realSessions);
	assert.ok(existsSync(join(validDir, "manifest.json")));
	const symlinkedRoot = f.load(f.cwd, ["read", "other_active", ...lifecycle]);
	await symlinkedRoot.start();
	assert.deepEqual(symlinkedRoot.active, ["read", "other_active", "bootstrap_generate"], "symlinked sessions root must be rejected");
});

// The authoritative proposal predicate must be read-only and match proposal admission,
// including first-pass, unfinished, revision, human-response, and consumed-Steering-note cases.
for (const kind of ["first-pass", "revision", "intervention", "steering"] as const) {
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
		if (kind === "steering") {
			const note = createSteeringNoteRecord({
				sessionDir: launch.manifest.session_dir,
				taskId: launch.task_id,
				runToken: launch.manifest.token,
				nodeId: buildEntry.node_id,
				instanceId: buildEntry.instance_id,
				text: "Keep the implementation within the existing assignment.",
				durable: true,
			});
			claimPendingSteeringNotes({
				sessionDir: launch.manifest.session_dir,
				taskId: launch.task_id,
				runToken: launch.manifest.token,
				nodeId: buildEntry.node_id,
				instanceId: buildEntry.instance_id,
				attemptId: buildEntry.attempt_id,
				deliveryMode: "steer",
				durable: true,
			});
			assert.ok(note.note_id);
		}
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
		if (kind === "revision" || kind === "intervention") {
			const steeringDir = join(launch.manifest.session_dir, "steering");
			mkdirSync(steeringDir, { recursive: true });
			writeFileSync(join(steeringDir, "junk.note.json"), "{ malformed");
		}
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
		assert.ok(!reloaded.active.includes("factory_propose_constraint"), "reload keeps proposal tool inactive until eligibility is observed");
		assert.deepEqual(ops({ action: "proposals", factory_id: factory.factory_id }), [], "discovery does not create proposals");
		assert.equal(ops.canProposeConstraint(factory.factory_id, "missing-run"), false);
	});
}

test("startup skips FIFO at a finished factory run progress file without blocking or activating proposal tool", async t => {
	const f = dispatcherFixture(t);
	const ops = factoryOperations(defaultFactoryStorePath(), f.service);
	const model = { provider: "provider", id: "model", thinkingLevel: "medium" as const };
	const factory = ops({ action: "publish", name: "fifo-prop", sessionModel: model, draft: {
		topology: "graph", task: "Build and review", project_cwd: f.cwd,
		agents: [
			{ node_id: "build", persona: "builder", sub_task: "Build" },
			{ node_id: "review", persona: "reviewer", sub_task: "Review", depends_on: ["build"],
				output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "reject"] } } },
				decision: { field: "verdict", approve: "approve", reject: "reject", on_reject: "build" } },
		],
	} });
	const authority = createManagerAuthority();
	ops({ action: "resume", factory_id: factory.factory_id, authority });
	ops({ action: "submit", factory_id: factory.factory_id, reference: "input", brief: "Build", authority });
	const launch = await ops({ action: "launch", factory_id: factory.factory_id, authority });
	const [buildEntry, reviewEntry] = launch.manifest.pane_manifest;
	const build = workerFromConfig(t, join(launch.manifest.session_dir, `${buildEntry.instance_id}.config.json`));
	const review = workerFromConfig(t, join(launch.manifest.session_dir, `${reviewEntry.instance_id}.config.json`));
	await build.start(); await review.start();
	await build.beforeStart(); await review.beforeStart();
	await build.complete({ status: "success", summary: "Built", detail: "" });
	await review.beforeStart(notification(build, review)); await review.deliverFollowUps();
	await review.complete({ status: "success", summary: "Fix", detail: "", outputs: { verdict: "reject" } });
	await build.beforeStart(notification(review, build)); await build.deliverFollowUps();
	await build.complete({ status: "success", summary: "Fixed", detail: "" });
	await review.beforeStart(notification(build, review)); await review.deliverFollowUps();
	await review.complete({ status: "success", summary: "Approved", detail: "", outputs: { verdict: "approve" } });
	assert.equal(ops.canProposeConstraint(factory.factory_id, launch.task_id), true);

	const progressFifo = join(launch.manifest.session_dir, `${buildEntry.instance_id}.progress.json`);
	try { unlinkSync(progressFifo); } catch { /* absent */ }
	execFileSync("mkfifo", [progressFifo], { timeout: 5_000 });
	try {
		const probe = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
			import ${JSON.stringify(new URL("./test-support/chain-fixture.ts", import.meta.url).href)};
			import assert from "node:assert/strict";
			const { default: registerBootstrap } = await import(${JSON.stringify(new URL("../bootstrap.ts", import.meta.url).href)});
			const ctx = { cwd: process.argv[1], hasUI: false, ui: { notify() {}, setTheme: () => ({ success: true }) } };
			let active = ["read", "bootstrap_recover", "factory_propose_constraint"];
			const hooks = new Map();
			registerBootstrap({
				getActiveTools: () => [...active], setActiveTools: names => { active = names; },
				registerTool: tool => { if (tool.defaultActive !== false) active.push(tool.name); }, registerCommand() {},
				on: (name, hook) => hooks.set(name, hook),
				exec: async () => { throw new Error("Unexpected Host operation during startup"); },
			});
			await hooks.get("session_start")({}, ctx);
			await hooks.get("resources_discover")({ cwd: ctx.cwd, reason: "startup" }, ctx);
			await hooks.get("session_shutdown")({}, ctx);
			assert.deepEqual(active, ["read", "bootstrap_generate", "bootstrap_status", "bootstrap_report", "bootstrap_cancel", "bootstrap_cleanup", "factory_inspect"]);
		`, f.cwd], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" });
		assert.ifError(probe.error);
		assert.equal(probe.status, 0, probe.stderr);
	} finally {
		try { unlinkSync(progressFifo); } catch { /* already cleaned */ }
	}
});

test("factory list validates busy_timeout_ms bounds and startup discovery passes busy_timeout_ms: 200", async t => {
	const f = dispatcherFixture(t);
	const ops = factoryOperations(defaultFactoryStorePath(), f.service);
	assert.deepEqual(ops({ action: "list", busy_timeout_ms: 0 }), []);
	assert.deepEqual(ops({ action: "list", busy_timeout_ms: 5000 }), []);
	for (const bad of [5001, -1, 1.5, "7"]) {
		assert.throws(
			() => ops({ action: "list", busy_timeout_ms: bad as any }),
			/busy_timeout_ms.*integer between 0 and 5000/,
			`expected validation error for busy_timeout_ms=${JSON.stringify(bad)}`,
		);
	}

	const model = { provider: "provider", id: "model", thinkingLevel: "medium" as const };
	ops({ action: "publish", name: "lock-probe", sessionModel: model, draft: {
		topology: "team", task: "Lock test", project_cwd: f.cwd,
		agents: [{ node_id: "b", persona: "builder", sub_task: "Build" }],
	} });
	const dbPath = defaultFactoryStorePath();
	const { spawn } = await import("node:child_process");
	const holder = spawn(process.execPath, ["-e", `
		const { DatabaseSync } = require("node:sqlite");
		const db = new DatabaseSync(process.argv[1]);
		db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;");
		process.stdout.write("LOCKED\\n");
		setInterval(() => {}, 1000);
	`, dbPath], { stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => { try { holder.kill("SIGKILL"); } catch { /* ignore */ } });
	await new Promise<void>((resolve, reject) => {
		let out = "";
		holder.stdout.on("data", d => {
			out += d.toString();
			if (out.includes("LOCKED")) resolve();
		});
		holder.once("error", reject);
		holder.once("exit", code => reject(new Error(`lock holder exited early: ${code}`)));
	});

	const startedAt = Date.now();
	const d = f.load(f.cwd);
	await d.start();
	const elapsed = Date.now() - startedAt;
	// With busy_timeout_ms: 200, startup gives up quickly (~200ms) instead of stalling for 5000ms.
	assert.ok(elapsed < 2000, `startup discovery stalled under SQLite lock (${elapsed}ms); expected busy_timeout_ms: 200`);
	assert.ok(!d.active.includes("factory_inspect"), "exclusive-locked store during startup timeout stays fail-closed");
});
