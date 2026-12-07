import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { writeCancelRecord, writeRunCancelRecord } from "./cancellation.ts";
import { buildTaskInputRecord, taskInputPath } from "./contracts.ts";
import { handoffOfferPath, inputDigest, markHandoffQueued, offerHandoff } from "./handoff.ts";
import { BootstrapService } from "./lifecycle.ts";
import { reserveRevision } from "./review-loop.ts";
import {
	atomicJson, completionRecord, readyPath, resultPath, SessionStore,
	type BootstrapManifest, type WorkerConfig,
} from "./session-store.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";

const typeboxUrl = `data:text/javascript,${encodeURIComponent(`
const optional = Symbol("optional");
export const Type = {
  String: (o = {}) => ({type: "string", ...o}), Number: (o = {}) => ({type: "number", ...o}),
  Integer: (o = {}) => ({type: "integer", ...o}), Boolean: (o = {}) => ({type: "boolean", ...o}),
  Any: (o = {}) => o, Literal: value => ({const: value, type: typeof value}),
  Optional: schema => ({...schema, [optional]: true}),
  Union: (anyOf, o = {}) => ({anyOf, ...o}),
  Array: (items, o = {}) => ({type: "array", items, ...o}),
  Record: (_key, value, o = {}) => ({type: "object", patternProperties: {"^.*$": value}, ...o}),
  Object: (properties, o = {}) => {
    const required = Object.keys(properties).filter(key => !properties[key][optional]);
    return {type: "object", properties, ...(required.length ? {required} : {}), ...o};
  },
};`)}`;
registerHooks({
	resolve(specifier, context, next) {
		return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, context);
	},
});

const { default: registerBootstrap } = await import("../bootstrap.ts");
const { default: registerWorker } = await import("./worker.ts");
const steering = await import("./steering.ts");

function setupDispatcherEnv(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-steering-disp-"));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const agentDir = join(root, "agent");
	const stateDir = join(root, "state");
	for (const dir of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), home, bin, agentDir, stateDir]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(cwd, ".pi", "agents", "implementer.md"), "---\nname: implementer\ntools: read\nthinking: medium\n---\nImplement.\n");
	writeFileSync(join(cwd, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\ntools: read\nthinking: medium\n---\nReview.\n");
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	for (const name of ["pi", "herdr"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

	const saved = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_PANE_ID: process.env.HERDR_PANE_ID,
		PI_BOOTSTRAP_HOST: process.env.PI_BOOTSTRAP_HOST,
	};
	process.env.HOME = home;
	process.env.PATH = bin;
	process.env.PI_BOOTSTRAP_STATE_DIR = stateDir;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_BOOTSTRAP_HOST = "herdr";
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	t.after(() => {
		process.env.PATH = saved.PATH;
		if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
		if (saved.PI_BOOTSTRAP_STATE_DIR === undefined) delete process.env.PI_BOOTSTRAP_STATE_DIR; else process.env.PI_BOOTSTRAP_STATE_DIR = saved.PI_BOOTSTRAP_STATE_DIR;
		if (saved.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.PI_CODING_AGENT_DIR;
		if (saved.HERDR_ENV === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = saved.HERDR_ENV;
		if (saved.HERDR_PANE_ID === undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID = saved.HERDR_PANE_ID;
		if (saved.PI_BOOTSTRAP_HOST === undefined) delete process.env.PI_BOOTSTRAP_HOST; else process.env.PI_BOOTSTRAP_HOST = saved.PI_BOOTSTRAP_HOST;
		rmSync(root, { recursive: true, force: true });
	});

	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const hooks = new Map<string, Function>();
	const widgets = new Map<string, { render(width: number): string[] }>();
	const notifications: Array<[string, string]> = [];
	let activeTools = ["read"];

	registerBootstrap({
		getActiveTools: () => [...activeTools],
		setActiveTools: (names: string[]) => { activeTools = [...names]; },
		sendMessage: () => {},
		registerTool: (tool: any) => { tools.set(tool.name, tool); if (tool.defaultActive !== false) activeTools.push(tool.name); },
		registerCommand: (name: string, command: any) => commands.set(name, command),
		on: (name: string, handler: Function) => hooks.set(name, handler),
		registerFlag: () => {},
		getFlag: () => undefined,
		exec: async () => ({ stdout: "", stderr: "", code: 0 }),
	} as any);

	const ctx = {
		cwd,
		model: { provider: "provider", id: "model" },
		hasUI: true,
		ui: {
			notify: (message: string, level: string) => notifications.push([message, level]),
			setTheme: () => ({ success: true }),
			setWidget(key: string, factory?: Function) {
				if (factory) widgets.set(key, factory({ requestRender: () => {} }, { fg: (_c: string, txt: string) => txt }));
				else widgets.delete(key);
			},
		},
	};
	const store = new SessionStore(stateDir);
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	const service = new BootstrapService({ exec: async () => ({ stdout: "", stderr: "", code: 0 }), extensionDir });
	return { root, cwd, home, stateDir, agentDir, store, service, tools, commands, hooks, widgets, notifications, ctx };
}

function seedRunManifest(
	store: SessionStore,
	cwd: string,
	taskId: string,
	options: {
		status?: BootstrapManifest["status"];
		phase?: string;
		topology?: BootstrapManifest["topology"];
		nodes?: Array<{
			node_id: string;
			instance_id: string;
			kind?: "agent" | "command";
			persona_name?: string;
			predecessor?: string;
			successor?: string;
			inbound_edges?: string[];
		}>;
		reviewPlan?: BootstrapManifest["review_plan"];
		factoryManaged?: BootstrapManifest["factory_managed"];
		sessionDirRemoved?: boolean;
	} = {},
): BootstrapManifest {
	const sessionDir = join(cwd, ".pi", "agent-sessions", taskId);
	mkdirSync(sessionDir, { recursive: true });
	const now = new Date().toISOString();
	const nodes = options.nodes ?? [
		{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
	];
	const manifest: BootstrapManifest = {
		version: options.nodes?.some(n => n.kind === "command") ? 7 : options.reviewPlan ? 5 : options.topology === "graph" ? 3 : 2,
		task_id: taskId,
		task: `Task ${taskId}`,
		topology: options.topology ?? "chain",
		project_cwd: cwd,
		session_dir: sessionDir,
		workspace_id: "ws-1",
		coms_project: `boot-${taskId}`,
		status: options.status ?? "applied",
		phase: options.phase ?? "released",
		created_at: now,
		updated_at: now,
		token: `tok-${taskId}`,
		...(options.reviewPlan ? { review_plan: options.reviewPlan } : {}),
		...(options.factoryManaged ? { factory_managed: options.factoryManaged } : {}),
		...(options.sessionDirRemoved ? { session_dir_removed: true } : {}),
		pane_manifest: nodes.map((node, index) => ({
			kind: node.kind ?? "agent",
			...(node.kind === "command" ? { command: "/bin/true", args: [], working_directory: cwd } : {}),
			node_id: node.node_id,
			persona_name: node.kind === "command" ? node.node_id : (node.persona_name ?? "implementer"),
			instance_id: node.instance_id,
			attempt_id: options.reviewPlan ? `${node.instance_id}.1` : node.instance_id,
			expected_coms_name: node.instance_id,
			expected_model: node.kind === "command" ? "" : "provider/model",
			label: `${taskId}:${node.instance_id}`,
			...(options.topology !== "graph" ? { step: index + 1 } : {}),
			...(node.predecessor ? { predecessor: node.predecessor } : {}),
			...(node.successor ? { successor: node.successor } : {}),
			...(node.inbound_edges ? { inbound_edges: node.inbound_edges } : {}),
			status: "released",
		})),
	};
	store.save(manifest);
	atomicJson(join(sessionDir, "release.json"), { task_id: taskId, token: manifest.token });
	for (const entry of manifest.pane_manifest) {
		atomicJson(readyPath(sessionDir, entry.instance_id), {
			version: 2,
			direction_incarnation: `inc-${entry.instance_id}`,
			task_id: taskId,
			token: manifest.token,
			instance_id: entry.instance_id,
			pid: process.pid,
			session_id: `sess-${entry.instance_id}`,
			name: entry.instance_id,
			endpoint: `/tmp/sock-${entry.instance_id}`,
			model: "provider/model",
		});
	}
	return manifest;
}

function workerFixture(t: test.TestContext, overrides: Partial<WorkerConfig> = {}, sameRoot?: string) {
	const root = sameRoot ?? mkdtempSync(join(tmpdir(), "bootstrap-steering-worker-"));
	t.after(async () => {
		await hooks.get("session_shutdown")?.({ reason: "test_cleanup" }, context);
		if (!sameRoot) rmSync(root, { recursive: true, force: true });
	});
	const config: WorkerConfig = {
		version: 2,
		task_id: "run-worker-1",
		token: "token-w1",
		session_dir: root,
		project_cwd: root,
		coms_dir: join(root, "coms"),
		coms_project: "boot-run-worker-1",
		instance_id: "a1-build",
		node_id: "build",
		persona_name: "implementer",
		attempt_id: "a1-build.1",
		persona: "EXACT PERSONA TEXT",
		tools: ["read"],
		sub_task: "Build the feature cleanly.",
		topology: "team",
		startup_message: "bootstrap-start:token-w1:a1-build",
		ready_timeout_ms: 1000,
		...overrides,
	};
	const configPath = join(root, "config.json");
	atomicJson(configPath, config);
	const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	atomicJson(join(registryDir, `${config.instance_id}.json`), {
		pid: process.pid,
		name: config.instance_id,
		session_id: "own-session",
		endpoint: "/fake/socket",
		model: "model",
	});
	atomicJson(join(root, "release.json"), { task_id: config.task_id, token: config.token });
	const hooks = new Map<string, Function>();
	const tools = new Map<string, any>();
	const commands = new Map<string, Function>();
	let active = ["read", "bash", "coms_send", "coms_get", "coms_await", "bootstrap_generate"];
	let shutdowns = 0;
	let aborts = 0;
	const sentMessages: Array<{ message: any; options: any }> = [];
	const context = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} },
		shutdown: () => { shutdowns++; },
		abort: () => { aborts++; },
		executeTool: async () => ({ content: [], details: { msg_id: "msg-1" } }),
	};
	registerWorker({
		registerFlag: () => {},
		getFlag: (name: string) => name === "bootstrap-worker-config" ? configPath : undefined,
		registerCommand: (name: string, command: { handler: Function }) => commands.set(name, command.handler),
		on: (name: string, handler: Function) => hooks.set(name, (event: unknown, ctx = context) => handler(event, ctx)),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		sendMessage: (message: any, options: any) => sentMessages.push({ message, options }),
		getActiveTools: () => active,
		getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
		setActiveTools: (names: string[]) => { active = names; },
	} as any);
	return {
		root, config, configPath, hooks, tools, commands, context, sentMessages,
		get active() { return active; },
		get shutdowns() { return shutdowns; },
		get aborts() { return aborts; },
		start: () => hooks.get("session_start")!({}, context),
		complete: (params = { status: "success", summary: "Done", detail: "Work complete" }) =>
			tools.get("bootstrap_complete").execute("call-complete", params, undefined, undefined, context),
	};
}

test("steering store persists atomic FIFO notes, exclusive claims, and fails closed on symlinks or malformed records", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-steering-store-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });

	// Missing steering/ resolves cleanly to empty records.
	const empty = steering.readSteeringRecords(sessionDir, { task_id: "run-1", run_token: "tok-1" });
	assert.deepEqual(empty.notes, []);
	assert.equal(empty.cancels.size, 0);
	assert.equal(empty.claims.size, 0);

	const n1 = steering.createSteeringNoteRecord({
		sessionDir,
		taskId: "run-1",
		runToken: "tok-1",
		nodeId: "build",
		instanceId: "a1-build",
		text: "First note",
	});
	const n2 = steering.createSteeringNoteRecord({
		sessionDir,
		taskId: "run-1",
		runToken: "tok-1",
		nodeId: "build",
		instanceId: "a1-build",
		text: "Second note",
	});
	assert.ok(n2.seq > n1.seq, "monotonic sequence number must strictly increase");
	assert.equal(n1.author, "human");
	assert.equal(n1.version, 1);

	const loaded = steering.readSteeringRecords(sessionDir, { task_id: "run-1", run_token: "tok-1" });
	assert.deepEqual(loaded.notes.map(n => n.note_id), [n1.note_id, n2.note_id]);

	// Exclusive claims guarantee at-most-once consumption.
	const claimed1 = steering.claimPendingSteeringNotes({
		sessionDir,
		taskId: "run-1",
		runToken: "tok-1",
		nodeId: "build",
		instanceId: "a1-build",
		attemptId: "a1-build.1",
		deliveryMode: "startup",
	});
	assert.deepEqual(claimed1.map(n => n.note_id), [n1.note_id, n2.note_id]);

	const claimedAgain = steering.claimPendingSteeringNotes({
		sessionDir,
		taskId: "run-1",
		runToken: "tok-1",
		nodeId: "build",
		instanceId: "a1-build",
		attemptId: "a1-build.1",
		deliveryMode: "startup",
	});
	assert.deepEqual(claimedAgain, []);

	// Malformed note record fails with an explicit validation error.
	writeFileSync(join(sessionDir, "steering", "bad-note.note.json"), "{not-json");
	assert.throws(() => steering.readSteeringRecords(sessionDir), /Steering|JSON|malformed/i);
	rmSync(join(sessionDir, "steering", "bad-note.note.json"));

	// Orphan claim record without matching note fails explicitly.
	atomicJson(join(sessionDir, "steering", "orphan.claim.json"), {
		version: 1, note_id: "orphan", task_id: "run-1", run_token: "tok-1",
		node_id: "build", instance_id: "a1-build", attempt_id: "a1-build.1",
		claimed_at: new Date().toISOString(), delivery_mode: "startup",
	});
	assert.throws(() => steering.readSteeringRecords(sessionDir), /orphan|without.*note/i);
	rmSync(join(sessionDir, "steering", "orphan.claim.json"));

	// Symlinked steering file fails no-symlink check.
	const targetFile = join(root, "outside.json");
	writeFileSync(targetFile, JSON.stringify(n1));
	symlinkSync(targetFile, join(sessionDir, "steering", "sym.note.json"));
	assert.throws(() => steering.readSteeringRecords(sessionDir), /symlink/i);
	rmSync(join(sessionDir, "steering", "sym.note.json"));

	// Symlinked steering/ directory fails no-symlink check.
	const symSession = join(root, "sym-session");
	mkdirSync(symSession, { recursive: true });
	const outsideDir = join(root, "outside-dir");
	mkdirSync(outsideDir, { recursive: true });
	symlinkSync(outsideDir, join(symSession, "steering"));
	assert.throws(() => steering.readSteeringRecords(symSession), /symlink/i);
});

test("pure projection derives pending, consumed, cancelled, and unconsumed without mutating historical records", () => {
	const baseNotes = [
		{
			version: 1 as const, note_id: "sn-1", seq: 1, task_id: "r1", run_token: "t1",
			node_id: "build", instance_id: "a1-build", created_at: "2026-12-07T00:00:01.000Z", author: "human" as const, text: "n1",
		},
		{
			version: 1 as const, note_id: "sn-2", seq: 2, task_id: "r1", run_token: "t1",
			node_id: "build", instance_id: "a1-build", created_at: "2026-12-07T00:00:02.000Z", author: "human" as const, text: "n2",
		},
		{
			version: 1 as const, note_id: "sn-3", seq: 3, task_id: "r1", run_token: "t1",
			node_id: "build", instance_id: "a1-build", created_at: "2026-12-07T00:00:03.000Z", author: "human" as const, text: "n3",
		},
	];
	const cancels = new Map([[
		"sn-2",
		{ version: 1 as const, note_id: "sn-2", task_id: "r1", run_token: "t1", cancelled_at: "2026-12-07T00:00:04.000Z", cancelled_by: "human" as const },
	]]);
	const claims = new Map([[
		"sn-1",
		{
			version: 1 as const, note_id: "sn-1", task_id: "r1", run_token: "t1", node_id: "build", instance_id: "a1-build",
			attempt_id: "a1-build.1", claimed_at: "2026-12-07T00:00:05.000Z", delivery_mode: "startup" as const,
		},
	]]);
	const snapshot = JSON.stringify({ baseNotes, cancels: [...cancels], claims: [...claims] });

	const waitingRun = { status: "applied" as const, phase: "released", session_dir_removed: false, run_cancelled: false, outcome_terminal: false };
	const waitingNodes = new Map([["a1-build", { node_id: "build", instance_id: "a1-build", kind: "agent" as const, execution: "waiting" as const, state: "waiting" as const }]]);
	const projectedActive = steering.projectSteeringNotes({ notes: baseNotes, cancels, claims }, waitingRun, waitingNodes);
	assert.deepEqual(projectedActive.map(n => [n.note_id, n.state]), [
		["sn-1", "consumed"],
		["sn-2", "cancelled"],
		["sn-3", "pending"],
	]);

	// Parked node keeps unclaimed/uncancelled note pending.
	const parkedNodes = new Map([["a1-build", { node_id: "build", instance_id: "a1-build", kind: "agent" as const, execution: "succeeded" as const, parked: true, finalized: false, state: "done" as const }]]);
	const projectedParked = steering.projectSteeringNotes({ notes: baseNotes, cancels, claims }, waitingRun, parkedNodes);
	assert.equal(projectedParked[2]?.state, "pending");

	// Finalized or terminal node projects unclaimed/uncancelled note as unconsumed.
	const finalizedNodes = new Map([["a1-build", { node_id: "build", instance_id: "a1-build", kind: "agent" as const, execution: "succeeded" as const, parked: false, finalized: true, state: "done" as const }]]);
	const settledRun = { status: "applied" as const, phase: "released", session_dir_removed: false, run_cancelled: false, outcome_terminal: true };
	const projectedDone = steering.projectSteeringNotes({ notes: baseNotes, cancels, claims }, settledRun, finalizedNodes);
	assert.deepEqual(projectedDone.map(n => [n.note_id, n.state]), [
		["sn-1", "consumed"],
		["sn-2", "cancelled"],
		["sn-3", "unconsumed"],
	]);

	// Pure projection does not mutate inputs.
	assert.equal(JSON.stringify({ baseNotes, cancels: [...cancels], claims: [...claims] }), snapshot);
});

test("note creation validates text boundaries and shared scrubber bounds and cleans display output", () => {
	assert.throws(() => steering.validateSteeringNoteText(""), /blank|whitespace/i);
	assert.throws(() => steering.validateSteeringNoteText("   \n\t  "), /blank|whitespace/i);
	assert.throws(() => steering.validateSteeringNoteText("a".repeat(2001)), /2,000/);
	assert.throws(() => steering.validateSteeringNoteText("bad\u0000nul"), /NUL|control/i);
	assert.throws(() => steering.validateSteeringNoteText("bad\x1b[31mred\x1b[0m"), /control|escape/i);
	assert.throws(() => steering.validateSteeringNoteText("bad\u202Ebidi"), /control|format|bidi/i);

	// Preserves normal newlines and tabs and allows exactly 2,000 characters.
	const multiline = "Line 1\n\tIndented line 2";
	assert.equal(steering.validateSteeringNoteText(`  ${multiline}  `), multiline);
	assert.equal(steering.validateSteeringNoteText("x".repeat(2000)).length, 2000);

	// Shared scrubbed, bounded display helper scrubs control chars, blocked paths, and caps length.
	const scrubbed = steering.scrubSteeringNoteText(
		"Check /secret/session/file and \x1b[31mred\x1b[0m\u202E\nnext line " + "z".repeat(300),
		{ maxChars: 80, blockedPaths: ["/secret/session"] },
	);
	assert.doesNotMatch(scrubbed, /\/secret\/session/);
	assert.doesNotMatch(scrubbed, /\x1b|\u202E/);
	assert.ok(scrubbed.includes("[redacted-path]"));
	assert.ok(scrubbed.includes("[ctrl]"));
	assert.ok(Array.from(scrubbed).length <= 80);
});

test("lifecycle steering validates targets uniformly across direct and factory runs without mutating factory versions", async t => {
	const f = setupDispatcherEnv(t);

	// Direct run with waiting agent, command node, and completed node.
	const direct = seedRunManifest(f.store, f.cwd, "direct-run-1", {
		topology: "graph",
		nodes: [
			{ node_id: "prep", instance_id: "a1-prep", kind: "command" },
			{ node_id: "build", instance_id: "a2-build", persona_name: "implementer", inbound_edges: ["a1-prep"] },
			{ node_id: "done-node", instance_id: "a3-done-node", persona_name: "reviewer" },
		],
	});
	atomicJson(resultPath(direct.session_dir, "a3-done-node"), completionRecord({
		version: direct.version, task_id: direct.task_id, instance_id: "a3-done-node",
		node_id: "done-node", persona_name: "reviewer", attempt_id: "a3-done-node",
	} as WorkerConfig, { agent_name: "reviewer", node_id: "done-node", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));

	assert.throws(() => f.service.addSteeringNote("unknown-run", "build", "Hello", f.cwd), /No bootstrap session/i);
	assert.throws(() => f.service.addSteeringNote(direct.task_id, "missing-node", "Hello", f.cwd), /Unknown node_id/i);
	assert.throws(() => f.service.addSteeringNote(direct.task_id, "prep", "Hello", f.cwd), /command node/i);
	assert.throws(() => f.service.addSteeringNote(direct.task_id, "done-node", "Hello", f.cwd), /succeeded/i);

	const directNote = f.service.addSteeringNote(direct.task_id, "build", "Focus on validation.", f.cwd);
	assert.equal(directNote.state, "pending");
	assert.equal(directNote.node_id, "build");

	// Factory run with published definition; steering must not mutate the bound factory version.
	const sf = serviceFixture(t, ["implementer", "reviewer"]);
	const storePath = join(sf.root, "factories.sqlite");
	const coordPath = join(sf.root, "factory-coordination.sqlite");
	const factory = factoryOperations(storePath, sf.service, { coordinationPath: coordPath });
	const authority = createManagerAuthority({ pi_session_id: "s1" });
	const pub = factory({
		action: "publish",
		name: "steer-factory",
		sessionModel: { provider: "provider", id: "model", thinkingLevel: "medium" },
		draft: {
			topology: "chain",
			task: "Factory build task",
			project_cwd: sf.cwd,
			agents: [{ node_id: "build", persona: "implementer", sub_task: "Build." }],
		},
	});
	factory({ action: "resume", factory_id: pub.factory_id, authority });
	factory({ action: "submit", factory_id: pub.factory_id, reference: "steer-ref-1", brief: "Implement safely.", authority });
	const launched = await factory({ action: "launch", factory_id: pub.factory_id, authority });
	const beforeInspect = JSON.stringify(factory({ action: "inspect", factory_id: pub.factory_id }));
	const factoryNote = sf.service.addSteeringNote(launched.task_id, "build", "Check factory edge cases.", sf.cwd);
	assert.equal(factoryNote.state, "pending");
	assert.equal(sf.service.listSteeringNotes(launched.task_id, { cwd: sf.cwd }).length, 1);
	const afterInspect = JSON.stringify(factory({ action: "inspect", factory_id: pub.factory_id }));
	assert.equal(afterInspect, beforeInspect, "steering must never mutate a factory definition version");

	// Settled/cancelled run rejects new steering notes and projects pending notes as unconsumed.
	writeRunCancelRecord(direct.session_dir, {
		run_id: direct.task_id,
		reason: "Operator cancelled",
		requestedAt: new Date().toISOString(),
		graceMs: 1000,
	});
	assert.throws(() => f.service.addSteeringNote(direct.task_id, "build", "Too late", f.cwd), /cancelled/i);
	const afterCancel = f.service.listSteeringNotes(direct.task_id, { cwd: f.cwd });
	assert.equal(afterCancel[0]?.state, "unconsumed");
});

test("inline /bootsteer supports active-run defaulting, disambiguation, list, cancel, race safety, and registers no LLM tool", async t => {
	const f = setupDispatcherEnv(t);
	// No coordinator LLM tool registered (8 existing dispatcher tools).
	assert.equal(f.tools.has("bootstrap_steer"), false);
	assert.equal(f.tools.size, 8);

	const bootsteer = f.commands.get("bootsteer");
	assert.ok(bootsteer, "/bootsteer command must be registered");

	// Zero active runs error cleanly.
	f.notifications.length = 0;
	await bootsteer.handler("build Check error", f.ctx);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /No active steerable runs/i);
	assert.equal(f.notifications.at(-1)?.[1], "error");

	// Single active run is selected automatically when task_id is omitted.
	const runA = seedRunManifest(f.store, f.cwd, "run-a", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	f.notifications.length = 0;
	await bootsteer.handler("build Keep functions small", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	let notesA = f.service.listSteeringNotes("run-a", { cwd: f.cwd });
	assert.equal(notesA.length, 1);
	assert.equal(notesA[0]?.text, "Keep functions small");

	// Second active run makes omitted task_id ambiguous.
	seedRunManifest(f.store, f.cwd, "run-b", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	f.notifications.length = 0;
	await bootsteer.handler("build Ambiguous note", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Multiple active runs/i);

	// Attaching one run in /bootgraph resolves the ambiguity automatically.
	await f.commands.get("bootgraph").handler("run-b", f.ctx);
	f.notifications.length = 0;
	await bootsteer.handler("build Defaulted via bootgraph", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.equal(f.service.listSteeringNotes("run-b", { cwd: f.cwd })[0]?.text, "Defaulted via bootgraph");

	// Explicit <task_id> <node_id> <instruction> overrides attached /bootgraph run.
	await bootsteer.handler("run-a build Explicit run-a note", f.ctx);
	notesA = f.service.listSteeringNotes("run-a", { cwd: f.cwd });
	assert.equal(notesA.length, 2);
	assert.equal(notesA[1]?.text, "Explicit run-a note");

	// /bootsteer list shows note IDs, node, state, and scrubbed text.
	f.notifications.length = 0;
	await bootsteer.handler("list run-a build", f.ctx);
	const listOutput = f.notifications.at(-1)?.[0] ?? "";
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.ok(listOutput.includes(notesA[0]!.note_id));
	assert.ok(listOutput.includes("pending"));
	assert.ok(listOutput.includes("Keep functions small"));

	// Cancel pending note prevents worker from claiming it; cancelling already cancelled refuses.
	await bootsteer.handler(`cancel run-a ${notesA[0]!.note_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	f.notifications.length = 0;
	await bootsteer.handler(`cancel run-a ${notesA[0]!.note_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /already cancelled/i);

	// Remaining note is claimed by worker; cancelling consumed note is refused and preserves audit history.
	const claimed = steering.claimPendingSteeringNotes({
		sessionDir: runA.session_dir,
		taskId: "run-a",
		runToken: runA.token,
		nodeId: "build",
		instanceId: "a1-build",
		attemptId: "a1-build.1",
		deliveryMode: "startup",
	});
	assert.deepEqual(claimed.map(n => n.note_id), [notesA[1]!.note_id]);
	f.notifications.length = 0;
	await bootsteer.handler(`cancel run-a ${notesA[1]!.note_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /consumed/i);
});

test("worker claims Waiting FIFO steering notes on Attempt 1 startup without mutating systemPrompt", async t => {
	const f = workerFixture(t);
	const n1 = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "First instruction",
	});
	const n2 = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Second instruction",
	});
	const nCancel = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Cancelled instruction",
	});
	steering.cancelSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token, noteId: nCancel.note_id,
	});

	await f.start();
	const turn = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.ok(turn);
	// ADR 0005: systemPrompt must NOT contain any steering text.
	assert.doesNotMatch(turn.systemPrompt, /First instruction|Second instruction|Human steering notes/i);
	// Steering notes arrive in turn message in FIFO order with authority framing.
	assert.equal(turn.message?.customType, "bootstrap-attempt-context");
	const msgText = turn.message?.content ?? "";
	const idx1 = msgText.indexOf("First instruction");
	const idx2 = msgText.indexOf("Second instruction");
	assert.ok(idx1 >= 0 && idx2 > idx1, "notes must appear in strict FIFO order");
	assert.doesNotMatch(msgText, /Cancelled instruction/);
	assert.match(msgText, /Authority boundary/i);
	assert.match(msgText, /write_paths|write scope/i);
	assert.match(msgText, /bootstrap_complete/);

	// Verify byte-identical systemPrompt compared to an unsteered worker with same config.
	const unsteered = workerFixture(t, { task_id: f.config.task_id, token: f.config.token, attempt_id: f.config.attempt_id });
	await unsteered.start();
	const unsteeredTurn = await unsteered.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.equal(turn.systemPrompt, unsteeredTurn.systemPrompt, "ADR 0005: systemPrompt must stay byte-identical");

	// Claim records reflect startup delivery mode.
	const records = steering.readSteeringRecords(f.root);
	assert.equal(records.claims.get(n1.note_id)?.delivery_mode, "startup");
	assert.equal(records.claims.get(n2.note_id)?.attempt_id, "a1-build.1");
	assert.equal(records.claims.has(nCancel.note_id), false);
});

test("Parked loop node queues steering passively without triggering revision, claims new notes on Attempt 2, never replays Attempt 1 notes, and keeps systemPrompt byte-identical", async t => {
	const reviewPlan = {
		max_total_attempts: 6,
		max_total_attempts_source: "request" as const,
		node_count: 2,
		loops: [{
			target: "a1-build",
			reviewer: "a2-review",
			members: ["a1-build", "a2-review"],
			field: "verdict",
			approve: "approve",
			reject: "changes_requested",
			on_reject: "build",
			max_revisions: 2,
			on_exhausted: "needs_attention" as const,
		}],
	};
	const f = workerFixture(t, {
		version: 5,
		topology: "chain",
		successor: "a2-review",
		handoff_protocol: 1,
		review_plan: reviewPlan,
		attempt_id: "a1-build.1",
	});
	// Seed Attempt 1 reviewer readiness + note.
	atomicJson(readyPath(f.root, "a2-review"), {
		version: 2, direction_incarnation: "inc-r", task_id: f.config.task_id, token: f.config.token,
		instance_id: "a2-review", pid: process.pid, session_id: "rev-sess", name: "a2-review",
		endpoint: "/tmp/rev.sock", model: "provider/model",
	});
	atomicJson(taskInputPath(f.root, "a1-build.1"), buildTaskInputRecord({
		identity: { run_id: f.config.task_id, node_id: "build", persona_name: "implementer", attempt_id: "a1-build.1", instance_id: "a1-build" },
		brief: { task: "Build and review", acceptance_criteria: [], constraints: [] },
		assignment: { node_id: "build", persona_name: "implementer", sub_task: "Build the feature cleanly.", acceptance_criteria: [], constraints: [], required_checks: [], read_paths: [], write_paths: [] },
		roster: [],
	}));
	atomicJson(taskInputPath(f.root, "a2-review.1"), buildTaskInputRecord({
		identity: { run_id: f.config.task_id, node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1", instance_id: "a2-review" },
		brief: { task: "Build and review", acceptance_criteria: [], constraints: [] },
		assignment: { node_id: "review", persona_name: "reviewer", sub_task: "Review the build.", acceptance_criteria: [], constraints: [], required_checks: [], read_paths: [], write_paths: [] },
		roster: [],
	}));
	const nAttempt1 = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Attempt 1 guidance",
	});

	await f.start();
	const turn1 = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.match(turn1.message?.content ?? "", /Attempt 1 guidance/);

	await f.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "v1", detail: "Built v1" } });
	const comp1 = await f.complete({ status: "success", summary: "v1", detail: "Built v1" });
	assert.equal(comp1.details.status, "saved", comp1.content?.[0]?.text);
	assert.equal(f.shutdowns, 0, "loop-body worker must park rather than shut down");

	// Adding a note while Parked queues it without sending messages or triggering revision.
	const beforeMessages = f.sentMessages.length;
	const nParked = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Attempt 2 parked guidance",
	});
	assert.equal(f.sentMessages.length, beforeMessages, "adding note to Parked node must not trigger wake-up or revision");
	assert.equal(existsSync(resultPath(f.root, "a1-build.2")), false);

	// Reviewer rejects Attempt 1 and offers revision handoff to a1-build.2.
	const revComp = completionRecord({
		version: 5, review_plan: reviewPlan,
		task_id: f.config.task_id, node_id: "review", persona_name: "reviewer",
		attempt_id: "a2-review.1", instance_id: "a2-review",
	} as WorkerConfig, {
		agent_name: "reviewer", node_id: "review", status: "success",
		summary: "Needs changes", detail: "Fix error handling", outputs: { verdict: "changes_requested" },
	}, "pending", new Date().toISOString());
	const revResultFile = resultPath(f.root, "a2-review.1");
	atomicJson(revResultFile, revComp);
	await reserveRevision(f.root, f.config.task_id, reviewPlan, reviewPlan.loops[0]!, 2, false);
	const offer = offerHandoff({
		...f.config, instance_id: "a2-review", node_id: "review", persona_name: "reviewer",
		attempt_id: "a2-review.1",
	}, revComp, revResultFile, undefined, undefined, "a1-build", "a2-review", 2);
	markHandoffQueued(f.config, offer, "a2-review", 2);

	const turn2 = await f.hooks.get("before_agent_start")!({
		systemPrompt: "BASE_PROMPT",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: "rev-sess" },
			content: `bootstrap-handoff:${f.config.token}:a2-review ${offer.handoff_id} ${inputDigest(revComp.result)}`,
		},
	});
	assert.ok(turn2);
	// ADR 0005: systemPrompt stays byte-identical across parked loop revisions.
	assert.equal(turn2.systemPrompt, turn1.systemPrompt, "ADR 0005: revision systemPrompt must stay byte-identical");
	assert.equal(turn2.message?.customType, "bootstrap-revision-assignment");
	const revMsg = turn2.message?.content ?? "";
	assert.match(revMsg, /Attempt 2 parked guidance/);
	assert.doesNotMatch(revMsg, /Attempt 1 guidance/, "Attempt 1 consumed note must not be re-injected verbatim on Attempt 2");

	const records = steering.readSteeringRecords(f.root);
	assert.equal(records.claims.get(nAttempt1.note_id)?.attempt_id, "a1-build.1");
	assert.equal(records.claims.get(nParked.note_id)?.attempt_id, "a1-build.2");
	assert.equal(records.claims.get(nParked.note_id)?.delivery_mode, "revision");
});

test("default bootstrap_cleanup preserves steering records while explicit delete_session_files=true removes them", async t => {
	const f = setupDispatcherEnv(t);
	const run = seedRunManifest(f.store, f.cwd, "cleanup-run-1", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});

	const note = f.service.addSteeringNote(run.task_id, "build", "Preserve during default cleanup", f.cwd);
	const steeringDir = join(run.session_dir, "steering");
	assert.equal(existsSync(steeringDir), true);

	// Mark node closed/completed so cleanup can finish cleanly.
	atomicJson(resultPath(run.session_dir, "a1-build"), completionRecord({
		version: run.version, task_id: run.task_id, node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build", instance_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
	const loaded = f.store.load(run.task_id, f.cwd);
	loaded.pane_manifest[0]!.status = "closed";
	f.store.save(loaded);

	const afterDefaultCleanup = await f.service.cleanup(run.task_id, undefined, false, f.cwd);
	assert.equal(afterDefaultCleanup.status, "cleaned");
	assert.equal(Boolean(afterDefaultCleanup.session_dir_removed), false);
	assert.equal(existsSync(steeringDir), true, "default bootstrap_cleanup must preserve steering records");
	assert.ok(readdirSync(steeringDir).some(name => name.includes(note.note_id)));

	const afterDeleteCleanup = await f.service.cleanup(run.task_id, undefined, true, f.cwd);
	assert.equal(afterDeleteCleanup.session_dir_removed, true);
	assert.equal(existsSync(steeringDir), false, "delete_session_files=true must remove steering records");
});

test("concurrent claim-vs-cancel resolves deterministically without double-claiming, and cancelling unconsumed is refused", async t => {
	const f = setupDispatcherEnv(t);
	const run = seedRunManifest(f.store, f.cwd, "race-run-1", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	const n1 = f.service.addSteeringNote(run.task_id, "build", "Race note 1", f.cwd);
	const n2 = f.service.addSteeringNote(run.task_id, "build", "Race note 2", f.cwd);

	// Case 1: cancel wins before claim -> worker skips cancelled note and claims only remaining pending note.
	f.service.cancelSteeringNote(run.task_id, n1.note_id, f.cwd);
	const claimedByWorker = steering.claimPendingSteeringNotes({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		runToken: run.token,
		nodeId: "build",
		instanceId: "a1-build",
		attemptId: "a1-build.1",
		deliveryMode: "startup",
	});
	assert.deepEqual(claimedByWorker.map(n => n.note_id), [n2.note_id]);

	// Case 2: claim wins before cancel -> cancel refuses with consumed, no double-claim on second poll.
	assert.throws(() => f.service.cancelSteeringNote(run.task_id, n2.note_id, f.cwd), /consumed/i);
	const secondPoll = steering.claimPendingSteeringNotes({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		runToken: run.token,
		nodeId: "build",
		instanceId: "a1-build",
		attemptId: "a1-build.1",
		deliveryMode: "startup",
	});
	assert.deepEqual(secondPoll, []);

	// Case 3: unconsumed note after run settles/cancels cannot be cancelled.
	const n3 = f.service.addSteeringNote(run.task_id, "build", "Unconsumed note", f.cwd);
	writeCancelRecord(run.session_dir, {
		identity: { run_id: run.task_id, node_id: "build", persona_name: "implementer", attempt_id: "a1-build", instance_id: "a1-build" },
		scope: "node",
		reason: "Stopped",
		requestedAt: new Date().toISOString(),
		graceMs: 1000,
	});
	assert.throws(() => f.service.cancelSteeringNote(run.task_id, n3.note_id, f.cwd), /unconsumed/i);
	// Cancelled worker never claims pending notes.
	const afterCancelClaim = steering.claimPendingSteeringNotes({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		runToken: run.token,
		nodeId: "build",
		instanceId: "a1-build",
		attemptId: "a1-build.1",
		deliveryMode: "startup",
	});
	assert.deepEqual(afterCancelClaim, []);
});

test("follower Waiting node claims pending FIFO steering notes on Attempt 1 handoff admission without mutating systemPrompt", async t => {
	const f = workerFixture(t, {
		version: 2,
		topology: "chain",
		instance_id: "a2-review",
		node_id: "review",
		persona_name: "reviewer",
		attempt_id: "a2-review.1",
		predecessor: "a1-build",
		handoff_protocol: 1,
		startup_message: "bootstrap-start:token-w1:a2-review",
	});
	atomicJson(readyPath(f.root, "a1-build"), {
		version: 2, direction_incarnation: "inc-b", task_id: f.config.task_id, token: f.config.token,
		instance_id: "a1-build", pid: process.pid, session_id: "build-sess", name: "a1-build",
		endpoint: "/tmp/build.sock", model: "provider/model",
	});
	atomicJson(taskInputPath(f.root, "a2-review"), buildTaskInputRecord({
		identity: { run_id: f.config.task_id, node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1", instance_id: "a2-review" },
		brief: { task: "Build and review", acceptance_criteria: [], constraints: [] },
		assignment: { node_id: "review", persona_name: "reviewer", sub_task: "Review carefully.", acceptance_criteria: [], constraints: [], required_checks: [], read_paths: [], write_paths: [] },
		roster: [],
	}));
	const predComp = completionRecord({
		version: 2, task_id: f.config.task_id, node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build", instance_id: "a1-build",
	} as WorkerConfig, {
		agent_name: "implementer", node_id: "build", status: "success",
		summary: "Built it", detail: "All good",
	}, "sent", new Date().toISOString());
	const predFile = resultPath(f.root, "a1-build");
	atomicJson(predFile, predComp);
	const offer = offerHandoff({
		...f.config, instance_id: "a1-build", node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build", successor: "a2-review",
	}, predComp, predFile);
	markHandoffQueued(f.config, offer);

	steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "review", instanceId: "a2-review", text: "Check boundary conditions",
	});

	await f.start();
	const turn = await f.hooks.get("before_agent_start")!({
		systemPrompt: "BASE_PROMPT",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: "build-sess" },
			content: `bootstrap-handoff:${f.config.token}:a1-build ${offer.handoff_id} ${inputDigest(predComp.result)}`,
		},
	});
	assert.ok(turn);
	assert.doesNotMatch(turn.systemPrompt, /Check boundary conditions|Human steering notes/i);
	assert.equal(turn.message?.customType, "bootstrap-attempt-context");
	assert.match(turn.message?.content ?? "", /Check boundary conditions/);
	assert.match(turn.message?.content ?? "", /Authority boundary/i);
});

test("finalized loop node rejects new steering notes, /bootsteer list and cancel support omitted task_id, and deleted session files refuse listing", async t => {
	const f = setupDispatcherEnv(t);
	const reviewPlan = {
		max_total_attempts: 6,
		max_total_attempts_source: "request" as const,
		node_count: 2,
		loops: [{
			target: "a1-build",
			reviewer: "a2-review",
			members: ["a1-build", "a2-review"],
			field: "verdict",
			approve: "approve",
			reject: "changes_requested",
			on_reject: "build",
			max_revisions: 2,
			on_exhausted: "needs_attention" as const,
		}],
	};
	const run = seedRunManifest(f.store, f.cwd, "loop-final-1", {
		topology: "chain",
		reviewPlan,
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer", successor: "a2-review" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer", predecessor: "a1-build" },
		],
	});
	const bootsteer = f.commands.get("bootsteer");

	// Queue a note on Waiting build, then list and cancel with omitted task_id via single active run.
	await bootsteer.handler("build Check finalized behavior", f.ctx);
	await bootsteer.handler("list build", f.ctx);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Check finalized behavior/);
	const pendingNote = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd })[0]!;
	await bootsteer.handler(`cancel ${pendingNote.note_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd })[0]?.state, "cancelled");

	// Add another note while waiting, then mark build + review completed and finalized.
	const unconsumedNote = f.service.addSteeringNote(run.task_id, "build", "Left unconsumed on finalization", f.cwd);
	atomicJson(resultPath(run.session_dir, "a1-build.1"), completionRecord({
		version: 5, review_plan: reviewPlan, task_id: run.task_id, node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build.1", instance_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Built", detail: "Ok" }, "sent", new Date().toISOString()));
	atomicJson(resultPath(run.session_dir, "a2-review.1"), completionRecord({
		version: 5, review_plan: reviewPlan, task_id: run.task_id, node_id: "review", persona_name: "reviewer",
		attempt_id: "a2-review.1", instance_id: "a2-review",
	} as WorkerConfig, { agent_name: "reviewer", node_id: "review", status: "success", summary: "Approved", detail: "Ok", outputs: { verdict: "approve" } }, "not_required", new Date().toISOString()));
	const { finalizeReview, finalizeMemberAfterDecision } = await import("./review-loop.ts");
	finalizeReview(run.session_dir, run.task_id, reviewPlan.loops[0]!, 1, undefined, "a2-review");
	finalizeMemberAfterDecision(run.session_dir, run.task_id, reviewPlan.loops[0]!, "a1-build", 1, "a2-review");

	// Finalized node rejects new notes and projects unclaimed notes as unconsumed.
	assert.throws(() => f.service.addSteeringNote(run.task_id, "build", "After finalization", f.cwd), /settled|finalized/i);
	const settledNotes = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd });
	assert.equal(settledNotes.find(n => n.note_id === unconsumedNote.note_id)?.state, "unconsumed");

	// /bootsteer list <task_id> still works on settled runs before delete_session_files=true.
	f.notifications.length = 0;
	await bootsteer.handler(`list ${run.task_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /unconsumed/);

	// After delete_session_files=true cleanup, listing rejects clearly instead of returning bogus data.
	const loaded = f.store.load(run.task_id, f.cwd);
	for (const entry of loaded.pane_manifest) entry.status = "closed";
	f.store.save(loaded);
	await f.service.cleanup(run.task_id, undefined, true, f.cwd);
	assert.throws(() => f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }), /unavailable/i);
});


