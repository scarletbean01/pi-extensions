import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { listRequests, openRequestDatabase } from "./factory-requests.ts";
import { claimOutcome, writeCancelRecord, writeRunCancelRecord } from "./cancellation.ts";
import { buildTaskInputRecord, taskInputPath } from "./contracts.ts";
import { handoffOfferPath, inputDigest, markHandoffQueued, offerHandoff } from "./handoff.ts";
import { BootstrapService } from "./lifecycle.ts";
import { reserveRevision } from "./review-loop.ts";
import {
	atomicJson, completionRecord, dispositionPath, dispositionRecord, parseWorkerReady, processStartTime, publishExclusive,
	readyPath, resultPath, SessionStore, type BootstrapManifest, type WorkerConfig,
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
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const editorCalls: string[] = [];
	const selectResponses: Array<string | undefined> = [];
	const editorResponses: Array<string | undefined> = [];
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
			select: async (title: string, options: string[]) => {
				selectCalls.push({ title, options: [...options] });
				return selectResponses.shift();
			},
			editor: async (title: string) => {
				editorCalls.push(title);
				return editorResponses.shift();
			},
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
	return { root, cwd, home, stateDir, agentDir, store, service, tools, commands, hooks, widgets, notifications, selectCalls, editorCalls, selectResponses, editorResponses, ctx };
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
			...(entry.kind !== "command" ? { steering: 1 } : {}),
		});
	}
	return manifest;
}

function workerFixture(
	t: test.TestContext,
	overrides: Partial<WorkerConfig> = {},
	sameRoot?: string,
	options: {
		onSetActiveTools?: (names: string[]) => void;
		getActiveTools?: (current: string[]) => string[];
		onSendMessage?: (message: any, opts: any) => void;
		onNotify?: (message: string, level?: string) => void;
		steeringLockWaitMs?: number;
	} = {},
) {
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
	const notifications: Array<{ message: string; level?: string }> = [];
	const context = {
		model: { provider: "provider", id: "model" },
		ui: { notify: (message: string, level?: string) => { notifications.push({ message, level }); options.onNotify?.(message, level); } },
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
		sendMessage: (message: any, opts: any) => { options.onSendMessage?.(message, opts); sentMessages.push({ message, options: opts }); },
		getActiveTools: () => options.getActiveTools ? options.getActiveTools(active) : active,
		getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
		setActiveTools: (names: string[]) => { options.onSetActiveTools?.(names); active = names; },
	} as any, options.steeringLockWaitMs !== undefined ? { steeringLockWaitMs: options.steeringLockWaitMs } : {});
	return {
		root, config, configPath, hooks, tools, commands, context, sentMessages, notifications,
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

test("steering reader stops at its configured directory-entry cap", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-steering-cap-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });
	for (let i = 0; i < 3; i++) {
		steering.createSteeringNoteRecord({
			sessionDir,
			taskId: "run-cap",
			runToken: "tok-cap",
			nodeId: "build",
			instanceId: "a1-build",
			text: `Note ${i + 1}`,
		});
	}
	assert.throws(
		() => steering.readSteeringRecords(sessionDir, { task_id: "run-cap", run_token: "tok-cap" }, { maxEntries: 2 }),
		/entry cap|maximum.*entr/i,
	);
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
	const originalStatus = sf.service.status.bind(sf.service);
	let statusCalls = 0;
	sf.service.status = ((taskId: string, cwd?: string) => { statusCalls++; return originalStatus(taskId, cwd); }) as typeof sf.service.status;
	const callsBeforeFirstInspect = statusCalls;
	const beforeInspect = factory({ action: "inspect", factory_id: pub.factory_id });
	const callsPerInspect = statusCalls - callsBeforeFirstInspect;
	assert.equal(beforeInspect.steering_runs, undefined, "runs with no steering notes emit no zero-count projection");
	const factoryNote = sf.service.addSteeringNote(launched.task_id, "build", "Check /srv/private/factory-token edge cases.", sf.cwd);
	assert.equal(factoryNote.state, "pending");
	assert.equal(sf.service.listSteeringNotes(launched.task_id, { cwd: sf.cwd }).length, 1);
	const callsBeforeAfterInspect = statusCalls;
	const afterInspect = factory({ action: "inspect", factory_id: pub.factory_id });
	assert.equal(statusCalls - callsBeforeAfterInspect, callsPerInspect, "steering inspection must not repeat full status reads");
	assert.deepEqual(afterInspect.definition, beforeInspect.definition, "inspection must not mutate a factory definition version");
	assert.deepEqual(afterInspect.versions, beforeInspect.versions, "inspection must not publish or rebind a factory definition version");
	const inspectedRun = afterInspect.steering_runs?.find((run: any) => run.task_id === launched.task_id);
	assert.equal(inspectedRun?.steering.available, true);
	assert.equal(inspectedRun?.steering.notes[0]?.note_id, factoryNote.note_id);
	assert.equal(inspectedRun?.steering.notes[0]?.text, "Check [redacted-path] edge cases.");
	assert.doesNotMatch(JSON.stringify(inspectedRun?.steering), /factory-token/);

	const steeringDir = join(launched.manifest.session_dir, "steering");
	const notePath = steering.steeringNotePath(launched.manifest.session_dir, factoryNote.note_id);
	const noteRecord = JSON.parse(readFileSync(notePath, "utf8"));
	atomicJson(notePath, { ...noteRecord, run_token: "unauthorized-token" });
	const mismatchInspection = factory({ action: "inspect", factory_id: pub.factory_id });
	const mismatchedRun = mismatchInspection.steering_runs?.find((run: any) => run.task_id === launched.task_id);
	assert.equal(mismatchedRun?.steering.available, false);
	assert.match(mismatchedRun?.steering.error ?? "", /run_token mismatch/);
	assert.deepEqual(mismatchInspection.uncertainty, afterInspect.uncertainty, "Steering token mismatch must not make factory evidence uncertain");
	atomicJson(notePath, noteRecord);
	// Non-record stray files in steering/ are ignored cleanly; genuinely corrupt record files surface an unavailability error.
	writeFileSync(join(steeringDir, "stray.txt"), "not a steering record");
	assert.doesNotThrow(() => sf.service.listSteeringNotes(launched.task_id, { cwd: sf.cwd }));
	rmSync(join(steeringDir, "stray.txt"));

	writeFileSync(join(steeringDir, "broken.note.json"), "{not a steering record");
	const callsBeforeCorruptInspect = statusCalls;
	const corruptInspection = factory({ action: "inspect", factory_id: pub.factory_id });
	assert.equal(statusCalls - callsBeforeCorruptInspect, callsPerInspect, "corrupt notes must not cause a duplicate status read");
	const corruptRun = corruptInspection.steering_runs?.find((run: any) => run.task_id === launched.task_id);
	assert.equal(corruptRun?.steering.available, false);
	assert.equal(corruptRun?.steering.unavailable_reason, "run_evidence_unavailable");
	assert.match(corruptRun?.steering.error ?? "", /broken\.note\.json|JSON|steering/i);
	assert.deepEqual(corruptInspection.uncertainty, afterInspect.uncertainty, "corrupt Steering records must not make factory evidence uncertain");
	assert.deepEqual(corruptInspection.attempts[0]?.uncertainty, afterInspect.attempts[0]?.uncertainty);
	assert.doesNotThrow(() => factory({ action: "inspect", factory_id: pub.factory_id }), "the inspection backing factory queue remains readable");
	assert.throws(() => sf.service.listSteeringNotes(launched.task_id, { cwd: sf.cwd }), /broken\.note\.json|JSON|steering/i, "/bootsteer continues to report malformed durable records explicitly");
	rmSync(join(steeringDir, "broken.note.json"));

	const removedManifest = sf.service.store.load(launched.task_id, sf.cwd);
	sf.service.store.save({ ...removedManifest, session_dir_removed: true, session_files_deleted: true });
	const removedInspection = factory({ action: "inspect", factory_id: pub.factory_id });
	assert.deepEqual(removedInspection.steering_runs?.find((run: any) => run.task_id === launched.task_id)?.steering,
		{ available: false, unavailable_reason: "session_dir_removed" });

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

test("bootstrap_status and bootstrap_report expose scrubbed steering projections and session-file unavailability", async t => {
	const f = setupDispatcherEnv(t);
	const manifest = seedRunManifest(f.store, f.cwd, "visibility-run", {
		topology: "graph",
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	const note = f.service.addSteeringNote(manifest.task_id, "build", `Inspect /srv/private/customer-token before finishing. ${"x".repeat(600)}`, f.cwd);
	const claimed = steering.claimPendingSteeringNotes({
		sessionDir: manifest.session_dir, taskId: manifest.task_id, runToken: manifest.token,
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build", deliveryMode: "steer",
	});
	assert.equal(claimed.length, 1);
	atomicJson(resultPath(manifest.session_dir, "a1-build"), completionRecord({
		version: manifest.version, task_id: manifest.task_id, instance_id: "a1-build",
		node_id: "build", persona_name: "implementer", attempt_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Built safely." }, "not_required", new Date().toISOString()));

	const status = await f.tools.get("bootstrap_status").execute("status-visibility", { task_id: manifest.task_id }, undefined, undefined, f.ctx);
	assert.equal(status.details.steering.available, true);
	assert.deepEqual(status.details.steering.nodes, [{ node_id: "build", pending: 0, consumed: 1 }]);
	assert.equal(status.details.steering.notes[0].note_id, note.note_id);
	assert.equal(status.details.steering.notes[0].state, "consumed");
	assert.equal(status.details.steering.notes[0].attempt_id, "a1-build");
	assert.ok(Array.from(status.details.steering.notes[0].text).length <= 240);
	assert.doesNotMatch(JSON.stringify(status.details.steering), /\/srv\/private|customer-token/);
	assert.doesNotMatch(status.content[0].text, /customer-token/);
	assert.match(status.content[0].text, /Steering notes/);
	assert.match(status.content[0].text, /build.*consumed/i);

	const report = await f.tools.get("bootstrap_report").execute("report-visibility", { task_id: manifest.task_id, write_markdown: true }, undefined, undefined, f.ctx);
	assert.equal(report.details.steering.available, true);
	assert.equal(report.details.steering.notes[0].note_id, note.note_id);
	assert.doesNotMatch(JSON.stringify(report.details.steering), /\/srv\/private|customer-token/);
	assert.match(report.content[0].text, /Steering notes/);
	assert.match(report.content[0].text, /Per-node counts: build \(0 pending, 1 consumed\)/);
	assert.match(readFileSync(report.details.report_md, "utf8"), /Per-node counts: build \(0 pending, 1 consumed\)/);

	const emptyManifest = seedRunManifest(f.store, f.cwd, "visibility-empty", {
		topology: "graph",
		nodes: [{ node_id: "build", instance_id: "empty-build", persona_name: "implementer" }],
	});
	atomicJson(resultPath(emptyManifest.session_dir, "empty-build"), completionRecord({
		version: emptyManifest.version, task_id: emptyManifest.task_id, instance_id: "empty-build",
		node_id: "build", persona_name: "implementer", attempt_id: "empty-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Built safely." }, "not_required", new Date().toISOString()));
	const emptyStatus = await f.tools.get("bootstrap_status").execute("status-empty", { task_id: emptyManifest.task_id }, undefined, undefined, f.ctx);
	assert.equal(Object.hasOwn(emptyStatus.details, "steering"), false);
	assert.equal(Object.hasOwn(emptyStatus.details.agents[0], "pending_steering"), false);
	assert.doesNotMatch(emptyStatus.content[0].text, /Steering notes/);
	const emptyReport = await f.tools.get("bootstrap_report").execute("report-empty", { task_id: emptyManifest.task_id, write_markdown: true }, undefined, undefined, f.ctx);
	assert.equal(Object.hasOwn(emptyReport.details, "steering"), false);
	assert.doesNotMatch(emptyReport.content[0].text, /Steering notes/);
	assert.doesNotMatch(readFileSync(emptyReport.details.report_md, "utf8"), /Steering notes/);

	const boundedManifest = seedRunManifest(f.store, f.cwd, "visibility-bounded", {
		topology: "graph",
		nodes: [{ node_id: "build", instance_id: "bounded-build", persona_name: "implementer" }],
	});
	for (let index = 0; index < 101; index++) f.service.addSteeringNote(boundedManifest.task_id, "build", `Bounded summary ${index}`, f.cwd);
	const bounded = await f.tools.get("bootstrap_status").execute("status-bounded", { task_id: boundedManifest.task_id }, undefined, undefined, f.ctx);
	assert.equal(bounded.details.steering.total_notes, 101);
	assert.equal(bounded.details.steering.displayed_notes, 100);
	assert.equal(bounded.details.steering.notes.length, 100);
	assert.equal(bounded.details.steering.truncated, true);
	assert.match(bounded.content[0].text, /1 additional note\(s\) omitted/);
	assert.equal((bounded.content[0].text.match(/Bounded summary \d+/g) ?? []).length, 10);
	assert.match(bounded.content[0].text, /Bounded summary 91/);
	assert.match(bounded.content[0].text, /Bounded summary 100/);
	assert.doesNotMatch(bounded.content[0].text, /Bounded summary 90/);

	const corruptManifest = seedRunManifest(f.store, f.cwd, "visibility-corrupt", {
		topology: "graph",
		nodes: [{ node_id: "build", instance_id: "corrupt-build", persona_name: "implementer" }],
	});
	f.service.addSteeringNote(corruptManifest.task_id, "build", "Keep the error explicit.", f.cwd);
	atomicJson(resultPath(corruptManifest.session_dir, "corrupt-build"), completionRecord({
		version: corruptManifest.version, task_id: corruptManifest.task_id, instance_id: "corrupt-build",
		node_id: "build", persona_name: "implementer", attempt_id: "corrupt-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Built safely." }, "not_required", new Date().toISOString()));
	writeFileSync(join(corruptManifest.session_dir, "steering", "broken.note.json"), "{corrupt");
	const corruptStatus = f.service.status(corruptManifest.task_id, f.cwd);
	assert.equal(corruptStatus.steering?.available, false);
	assert.equal(corruptStatus.steering?.unavailable_reason, "run_evidence_unavailable");
	assert.match(corruptStatus.steering?.error ?? "", /broken\.note\.json|JSON|steering/i);
	assert.doesNotThrow(() => f.service.statusWithCleanup(corruptManifest.task_id, f.cwd));
	assert.throws(() => f.service.listSteeringNotes(corruptManifest.task_id, { cwd: f.cwd }), /broken\.note\.json|JSON|steering/i);
	const corruptToolStatus = await f.tools.get("bootstrap_status").execute("status-corrupt", { task_id: corruptManifest.task_id }, undefined, undefined, f.ctx);
	assert.equal(corruptToolStatus.details.steering.unavailable_reason, "run_evidence_unavailable");
	assert.match(corruptToolStatus.content[0].text, /broken\.note\.json|JSON|steering/i);
	const corruptReport = await f.tools.get("bootstrap_report").execute("report-corrupt", { task_id: corruptManifest.task_id }, undefined, undefined, f.ctx);
	assert.equal(corruptReport.details.steering.unavailable_reason, "run_evidence_unavailable");
	assert.match(corruptReport.content[0].text, /broken\.note\.json|JSON|steering/i);

	const removed = seedRunManifest(f.store, f.cwd, "visibility-deleted", { sessionDirRemoved: true, status: "cleaned", phase: "cleaned" });
	const unavailable = await f.tools.get("bootstrap_status").execute("status-deleted", { task_id: removed.task_id }, undefined, undefined, f.ctx);
	assert.deepEqual(unavailable.details.steering, { available: false, unavailable_reason: "session_dir_removed" });
	assert.match(unavailable.content[0].text, /steering notes unavailable.*session directory/i);
	const unavailableReport = await f.tools.get("bootstrap_report").execute("report-deleted", { task_id: removed.task_id }, undefined, undefined, f.ctx);
	assert.equal(unavailableReport.details.status, "unavailable");
	assert.deepEqual(unavailableReport.details.steering, { available: false, unavailable_reason: "session_dir_removed" });
	assert.match(unavailableReport.content[0].text, /Report unavailable.*Steering notes are unavailable/i);

	const missing = seedRunManifest(f.store, f.cwd, "visibility-missing", { status: "cleaned", phase: "cleaned" });
	rmSync(missing.session_dir, { recursive: true, force: true });
	assert.throws(() => f.service.status(missing.task_id, f.cwd), /ENOENT|no such file/i, "ordinary status remains strict for evidence/eligibility callers");
	const missingStatus = await f.tools.get("bootstrap_status").execute("status-missing", { task_id: missing.task_id }, undefined, undefined, f.ctx);
	assert.deepEqual(missingStatus.details.steering, { available: false, unavailable_reason: "session_dir_removed" });
	const missingReport = await f.tools.get("bootstrap_report").execute("report-missing", { task_id: missing.task_id }, undefined, undefined, f.ctx);
	assert.equal(missingReport.details.status, "unavailable");
	assert.deepEqual(missingReport.details.steering, { available: false, unavailable_reason: "session_dir_removed" });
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

	// With multiple active runs, inline shorthand asks instead of guessing; Esc has no side effect.
	seedRunManifest(f.store, f.cwd, "run-b", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	f.notifications.length = 0;
	f.selectCalls.length = 0;
	await bootsteer.handler("build Ambiguous note", f.ctx);
	assert.equal(f.selectCalls.length, 1);
	assert.match(f.selectCalls[0]!.title, /Run/i);
	assert.equal(f.service.listSteeringNotes("run-a", { cwd: f.cwd }).length, 1);
	assert.equal(f.service.listSteeringNotes("run-b", { cwd: f.cwd }).length, 0);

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

test("guided /bootsteer picks runs and agent nodes, edits multiline notes, and cleanly aborts pickers/editors", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "guided-single", {
		topology: "graph",
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer" },
			{ node_id: "cmd", instance_id: "a3-cmd", kind: "command" },
		],
	});
	f.service.addSteeringNote(run.task_id, "build", "Already consumed", f.cwd);
	steering.claimPendingSteeringNotes({
		sessionDir: run.session_dir, taskId: run.task_id, runToken: run.token,
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.1", deliveryMode: "startup",
	});
	// Add pending notes after the consumed note so the picker shows both counters.
	f.service.addSteeringNote(run.task_id, "build", "Still pending", f.cwd);
	f.service.addSteeringNote(run.task_id, "build", "Another pending", f.cwd);
	const noteList = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd });
	assert.equal(noteList.filter(note => note.state === "pending").length, 2);
	assert.equal(noteList.filter(note => note.state === "consumed").length, 1);

	f.selectResponses.push(
		"A node — 1 node (2 eligible)",
		"build — implementer — waiting — pending: 2, consumed: 1",
	);
	f.editorResponses.push("Keep the existing API.\nAdd regression coverage too.");
	await bootsteer.handler("", f.ctx);
	assert.equal(f.selectCalls.length, 2, "one active run should auto-skip the run picker and show target-type then node picker");
	assert.match(f.selectCalls[0]!.title, /target type/i);
	assert.match(f.selectCalls[1]!.title, /Agent Node/i);
	assert.deepEqual(f.selectCalls[1]!.options, [
		"build — implementer — waiting — pending: 2, consumed: 1",
		"review — reviewer — waiting — pending: 0, consumed: 0",
	]);
	assert.equal(f.editorCalls.length, 1);
	const created = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).at(-1);
	assert.equal(created?.text, "Keep the existing API.\nAdd regression coverage too.");
	assert.match(f.notifications.at(-1)?.[0] ?? "", new RegExp(`${created?.note_id}.*build.*queued`, "is"));

	// With multiple active runs, no-argument flow presents contextual run choices first.
	const second = seedRunManifest(f.store, f.cwd, "guided-team", {
		topology: "team",
		nodes: [{ node_id: "ship", instance_id: "b1-ship", persona_name: "implementer" }],
	});
	f.selectCalls.length = 0;
	f.selectResponses.push(
		"guided-team — team — direct — 1 active nodes",
		"A node — 1 node (1 eligible)",
		"ship — implementer — waiting — pending: 0, consumed: 0",
	);
	f.editorResponses.push("Factory note\nsecond line");
	await bootsteer.handler("", f.ctx);
	assert.equal(f.selectCalls.length, 3);
	assert.match(f.selectCalls[0]!.title, /Run/i);
	assert.ok(f.selectCalls[0]!.options.some(option => option.includes("guided-single — graph — direct — 2 active nodes")));
	assert.ok(f.selectCalls[0]!.options.some(option => option.includes("guided-team — team — direct — 1 active nodes")));
	assert.equal(f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).at(-1)?.text, "Factory note\nsecond line");

	// A multi-run inline command asks instead of selecting an arbitrary run.
	f.selectCalls.length = 0;
	f.selectResponses.push("guided-team — team — direct — 1 active nodes");
	await bootsteer.handler("ship Fix deployment checks", f.ctx);
	assert.equal(f.selectCalls.length, 1);
	assert.match(f.selectCalls[0]!.title, /Run/i);
	assert.equal(f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).at(-1)?.text, "Fix deployment checks");

	// Esc from the Run picker, target-type picker, Agent Node picker, or editor, and empty editor input record nothing.
	const beforeCancel = f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).length;
	f.selectCalls.length = 0;
	f.notifications.length = 0;
	f.selectResponses.push(undefined);
	await bootsteer.handler("", f.ctx);
	assert.equal(f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).length, beforeCancel);
	f.selectResponses.push("guided-team — team — direct — 1 active nodes", undefined);
	await bootsteer.handler("", f.ctx);
	assert.match(f.selectCalls.at(-1)?.title ?? "", /target type/i);
	assert.equal(f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).length, beforeCancel);
	f.selectResponses.push("guided-team — team — direct — 1 active nodes", "A node — 1 node (1 eligible)", undefined);
	await bootsteer.handler("", f.ctx);
	assert.equal(f.selectCalls.at(-1)?.title, "Select an eligible Agent Node");
	assert.equal(f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).length, beforeCancel);
	f.selectResponses.push("guided-team — team — direct — 1 active nodes", "A node — 1 node (1 eligible)", "ship — implementer — waiting — pending: 0, consumed: 0");
	f.editorResponses.push(undefined);
	await bootsteer.handler("", f.ctx);
	assert.equal(f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).length, beforeCancel);
	f.selectResponses.push("guided-team — team — direct — 1 active nodes", "A node — 1 node (1 eligible)", "ship — implementer — waiting — pending: 0, consumed: 0");
	f.editorResponses.push("");
	await bootsteer.handler("", f.ctx);
	assert.equal(f.service.listSteeringNotes(second.task_id, { cwd: f.cwd }).length, beforeCancel);
	assert.equal(f.notifications.some(([, level]) => level === "error"), false, "editor cancellation and empty submission should not notify an error");
});

test("/bootsteer cancel without a note ID picks a pending note and picker cancellation is a no-op", async t => {
	const f = setupDispatcherEnv(t);
	const run = seedRunManifest(f.store, f.cwd, "cancel-picker");
	const first = f.service.addSteeringNote(run.task_id, "build", "Review the edge cases", f.cwd);
	const second = f.service.addSteeringNote(run.task_id, "build", "Check the error path", f.cwd);
	const bootsteer = f.commands.get("bootsteer");

	f.selectResponses.push(`${first.note_id} — build — Review the edge cases`);
	await bootsteer.handler("cancel", f.ctx);
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).find(note => note.note_id === first.note_id)?.state, "cancelled");
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).find(note => note.note_id === second.note_id)?.state, "pending");
	assert.equal(f.selectCalls.length, 1, "one active run should auto-skip the Run picker");
	assert.match(f.selectCalls[0]!.title, /pending/i);

	const before = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).map(note => note.state);
	f.selectResponses.push(undefined);
	await bootsteer.handler("cancel", f.ctx);
	assert.deepEqual(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).map(note => note.state), before);
});

test("/bootsteer completions include subcommands, active runs, eligible nodes, and pending note IDs", async t => {
	const f = setupDispatcherEnv(t);
	const run = seedRunManifest(f.store, f.cwd, "completion-run", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "command", instance_id: "a2-command", kind: "command" },
		],
	});
	const pending = f.service.addSteeringNote(run.task_id, "build", "Pending note", f.cwd);
	await f.hooks.get("session_start")!({}, f.ctx);
	const cmd = f.commands.get("bootsteer");
	const values = (prefix: string) => (cmd.getArgumentCompletions(prefix) ?? []).map((item: any) => item.value);

	assert.ok(values("").includes("list"));
	assert.ok(values("").includes("cancel"));
	assert.ok(values("").includes("completion-run"));
	assert.ok(values("completion-run ").includes("completion-run build"));
	assert.ok(!values("completion-run ").some((value: string) => value.includes("command")));
	assert.ok(values("cancel ").includes(`cancel ${pending.note_id}`));
	assert.ok(values(`cancel completion-run `).includes(`cancel completion-run ${pending.note_id}`));
});

test("implicit steering discovery fails for corrupt local-only runs with session evidence but skips junk manifests", async t => {
	const f = setupDispatcherEnv(t);
	const active = seedRunManifest(f.store, f.cwd, "healthy-active");
	const junk = join(f.cwd, ".pi", "agent-sessions", "stale-session-dir");
	mkdirSync(junk, { recursive: true });
	writeFileSync(join(junk, "manifest.json"), "{not json");

	const localOnly = seedRunManifest(f.store, f.cwd, "local-evidence-run");
	rmSync(join(f.store.indexRoot, `${localOnly.task_id}.json`));
	mkdirSync(join(localOnly.session_dir, "steering"), { recursive: true });
	writeFileSync(join(localOnly.session_dir, "manifest.json"), "{also not json");
	const incomplete = join(f.cwd, ".pi", "agent-sessions", "zz-incomplete-run");
	mkdirSync(incomplete, { recursive: true });
	writeFileSync(join(incomplete, "a1-build.progress.json"), "{}");

	// Implicit discovery skips unreadable local-only runs with a warning instead of disabling healthy runs; junk orphan manifests are ignored quietly.
	assert.deepEqual(f.service.listSteerableRuns(f.cwd).map(run => run.task_id), [active.task_id]);
	const discovered = f.service.discoverSteerableRuns(f.cwd, { failOnUnreadableLocalEvidence: true });
	assert.deepEqual(discovered.runs.map(run => run.task_id), [active.task_id]);
	assert.deepEqual(discovered.skipped.map(item => item.task_id).sort(), ["local-evidence-run", "zz-incomplete-run"]);
	f.notifications.length = 0;
	await f.commands.get("bootsteer").handler("build Note while unreadable run exists", f.ctx);
	assert.ok(
		f.notifications.some(([msg, level]) => level === "warning" && /local-evidence-run/.test(msg) && /implicit run selection/i.test(msg)),
		`Expected warning naming skipped run and implicit ambiguity, got: ${JSON.stringify(f.notifications)}`,
	);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.equal(f.service.listSteeringNotes(active.task_id, { cwd: f.cwd }).length, 1);

	// An explicit healthy target works without triggering implicit discovery warnings.
	f.notifications.length = 0;
	await f.commands.get("bootsteer").handler("healthy-active build Explicit target", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.equal(f.service.listSteeringNotes(active.task_id, { cwd: f.cwd }).length, 2);

	const indexed = seedRunManifest(f.store, f.cwd, "known-but-unreadable");
	writeFileSync(join(f.store.indexRoot, `${indexed.task_id}.json`), "{not json");
	const withIndexedCorrupt = f.service.discoverSteerableRuns(f.cwd);
	assert.deepEqual(withIndexedCorrupt.runs.map(run => run.task_id), [active.task_id]);
	assert.ok(withIndexedCorrupt.skipped.some(item => item.task_id === "known-but-unreadable"));
	assert.throws(() => f.service.isSteerableRun("known-but-unreadable", f.cwd), /known-but-unreadable|JSON|manifest/i);
});

test("steering discovery skips indexed runs with missing session folders and explicit task IDs explain why they cannot be steered", async t => {
	const f = setupDispatcherEnv(t);
	const stale = seedRunManifest(f.store, f.cwd, "stale-missing-session");
	const healthy = seedRunManifest(f.store, f.cwd, "healthy-after-stale");
	rmSync(stale.session_dir, { recursive: true, force: true });

	assert.deepEqual(
		f.service.listSteerableRuns(f.cwd, { failOnUnreadableLocalEvidence: true }).map(run => run.task_id),
		[healthy.task_id],
		"a genuinely missing indexed session folder must not hide other steerable runs",
	);
	assert.equal(f.service.isSteerableRun(stale.task_id, f.cwd), false);
	assert.throws(
		() => f.service.addSteeringNote(stale.task_id, "build", "Cannot be delivered", f.cwd),
		/session folder no longer exists/i,
	);

	f.notifications.length = 0;
	await f.commands.get("bootsteer").handler(`${stale.task_id} build Explicit stale target`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /session folder no longer exists/i);

	const symlinked = seedRunManifest(f.store, f.cwd, "symlinked-session");
	rmSync(symlinked.session_dir, { recursive: true, force: true });
	symlinkSync(healthy.session_dir, symlinked.session_dir);
	const withSymlink = f.service.discoverSteerableRuns(f.cwd);
	assert.deepEqual(withSymlink.runs.map(run => run.task_id), [healthy.task_id]);
	assert.ok(withSymlink.skipped.some(item => item.task_id === "symlinked-session" && /symlink/i.test(item.reason)));
	assert.throws(() => f.service.isSteerableRun(symlinked.task_id, f.cwd), /symlink/i, "a symlinked session folder must fail closed on explicit check");

	const unsafeProject = join(f.root, "unsafe-project");
	mkdirSync(unsafeProject, { recursive: true });
	const danglingParent = seedRunManifest(f.store, unsafeProject, "dangling-session-parent");
	const sessionsRoot = join(unsafeProject, ".pi", "agent-sessions");
	rmSync(sessionsRoot, { recursive: true, force: true });
	symlinkSync(join(unsafeProject, ".pi", "missing-sessions"), sessionsRoot);
	assert.throws(() => f.service.isSteerableRun(danglingParent.task_id), /symlink/i, "a dangling symlinked parent is not a genuinely missing session folder");
});

test("/bootsteer non-interactive ambiguity errors require an explicit task_id", async t => {
	const f = setupDispatcherEnv(t);
	seedRunManifest(f.store, f.cwd, "noninteractive-a");
	seedRunManifest(f.store, f.cwd, "noninteractive-b");
	(f.ctx as any).hasUI = false;
	await f.commands.get("bootsteer").handler("build A note", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /multiple active runs.*explicit task_id|specify <task_id>/i);

	f.notifications.length = 0;
	await f.commands.get("bootsteer").handler("", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /interactive.*ui/i);
});

test("bootsteer completions stay within the current project and refresh after a short TTL", async t => {
	const f = setupDispatcherEnv(t);
	const local = seedRunManifest(f.store, f.cwd, "completion-local", {
		nodes: [{ node_id: "local-node", instance_id: "a1-local", persona_name: "implementer" }],
	});
	const otherCwd = join(f.root, "other-project");
	mkdirSync(otherCwd, { recursive: true });
	seedRunManifest(f.store, otherCwd, "completion-other", {
		nodes: [{ node_id: "foreign-node", instance_id: "b1-foreign", persona_name: "implementer" }],
	});
	await f.hooks.get("session_start")!({}, f.ctx);
	const cmd = f.commands.get("bootsteer");
	const values = (prefix: string) => (cmd.getArgumentCompletions(prefix) ?? []).map((item: any) => item.value);
	const realNow = Date.now;
	let now = realNow();
	Date.now = () => now;
	try {
		const initial = values("");
		assert.ok(initial.includes(local.task_id));
		assert.ok(initial.includes("local-node"));
		assert.ok(!initial.includes("completion-other"));
		assert.ok(!initial.includes("foreign-node"));

		const added = seedRunManifest(f.store, f.cwd, "completion-added");
		assert.ok(!values("").includes(added.task_id), "completion entries should remain cached during the short TTL");
		now += 2001;
		assert.ok(values("").includes(added.task_id), "expired completions should refresh from the current project");
	} finally {
		Date.now = realNow;
	}
});

test("/bootsteer list prefers a known finished task_id over prompting for active runs", async t => {
	const f = setupDispatcherEnv(t);
	const finished = seedRunManifest(f.store, f.cwd, "finished-list-target", { status: "cleaned", phase: "cleaned" });
	finished.pane_manifest[0]!.status = "closed";
	f.store.save(finished);
	const finishedNote = steering.createSteeringNoteRecord({
		sessionDir: finished.session_dir, taskId: finished.task_id, runToken: finished.token,
		nodeId: "build", instanceId: "a1-build", text: "Historical note",
	});
	seedRunManifest(f.store, f.cwd, "active-list-a");
	seedRunManifest(f.store, f.cwd, "active-list-b");
	await f.commands.get("bootsteer").handler(`list ${finished.task_id}`, f.ctx);
	assert.equal(f.selectCalls.length, 0);
	assert.match(f.notifications.at(-1)?.[0] ?? "", new RegExp(finishedNote.note_id));
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Historical note/);
});

test("/bootsteer resolves multiple attached runs from the attached set, not an unrelated local run", async t => {
	const f = setupDispatcherEnv(t);
	const attachedA = seedRunManifest(f.store, f.cwd, "attached-a");
	const attachedB = seedRunManifest(f.store, f.cwd, "attached-b");
	const local = seedRunManifest(f.store, f.cwd, "unattached-local");
	await f.commands.get("bootgraph").handler(attachedA.task_id, f.ctx);
	await f.commands.get("bootgraph").handler(attachedB.task_id, f.ctx);
	f.selectResponses.push("attached-b — chain — direct — 1 active nodes");
	await f.commands.get("bootsteer").handler("build Only attached", f.ctx);
	assert.equal(f.selectCalls.length, 1);
	assert.deepEqual(f.selectCalls[0]!.options, [
		"attached-a — chain — direct — 1 active nodes",
		"attached-b — chain — direct — 1 active nodes",
	]);
	assert.equal(f.service.listSteeringNotes(attachedB.task_id, { cwd: f.cwd })[0]?.text, "Only attached");
	assert.equal(f.service.listSteeringNotes(local.task_id, { cwd: f.cwd }).length, 0);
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

function runSteeringContender(args: string[]): Promise<any> {
	const contenderPath = join(dirname(fileURLToPath(import.meta.url)), "test-support", "steering-contender.ts");
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [contenderPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", chunk => { stdout += chunk; });
		child.stderr.on("data", chunk => { stderr += chunk; });
		child.on("close", code => {
			if (code !== 0) {
				reject(new Error(`Contender exited ${code}: ${stderr}`));
				return;
			}
			try { resolve(JSON.parse(stdout)); }
			catch (err) { reject(new Error(`Invalid contender output (${stdout}): ${err}`)); }
		});
	});
}

test("multi-process concurrent create preserves strictly unique seqs, and concurrent claim-vs-cancel never both succeed", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-steering-mp-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });
	const taskId = "mp-run-1";
	const runToken = "tok-mp-1";

	// 1. Concurrent create across 8 separate processes produces unique contiguous seqs [1..8] without data loss.
	const createStartAt = String(Date.now() + 250);
	const createResults = await Promise.all(
		Array.from({ length: 8 }, (_, idx) => runSteeringContender([
			"create", sessionDir, taskId, runToken, "build", "a1-build", `Concurrent note ${idx + 1}`, createStartAt,
		])),
	);
	assert.equal(createResults.length, 8);
	const afterCreate = steering.readSteeringRecords(sessionDir, { task_id: taskId, run_token: runToken });
	assert.equal(afterCreate.notes.length, 8);
	assert.deepEqual(afterCreate.notes.map(n => n.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
	assert.equal(new Set(afterCreate.notes.map(n => n.note_id)).size, 8);

	// 2. Concurrent claim-vs-cancel across multiple processes resolves exclusively per round.
	for (let round = 0; round < 4; round++) {
		const roundDir = join(root, `race-round-${round}`);
		mkdirSync(roundDir, { recursive: true });
		const note = steering.createSteeringNoteRecord({
			sessionDir: roundDir, taskId, runToken, nodeId: "build", instanceId: "a1-build", text: `Race round ${round}`,
		});
		const startAt = String(Date.now() + 200);
		const claimPromises = Array.from({ length: 3 }, (_, i) => runSteeringContender([
			"claim", roundDir, taskId, runToken, "build", "a1-build", `a1-build.${i + 1}`, startAt,
		]));
		const cancelPromises = Array.from({ length: 3 }, () => runSteeringContender([
			"cancel", roundDir, taskId, runToken, note.note_id, startAt,
		]));
		const [claimOutcomes, cancelOutcomes] = await Promise.all([
			Promise.all(claimPromises),
			Promise.all(cancelPromises),
		]);
		const totalClaimed = claimOutcomes.reduce((sum, res) => sum + (res.claimed as string[]).length, 0);
		const totalCancelled = cancelOutcomes.filter(res => res.ok === true).length;
		assert.equal(totalClaimed + totalCancelled, 1, `round ${round}: exactly one claim or cancel must win`);
		assert.ok(totalClaimed <= 1, "at most one claimer can claim the note");
		assert.ok(totalCancelled <= 1, "at most one canceller can cancel the note");
		const finalRecords = steering.readSteeringRecords(roundDir, { task_id: taskId, run_token: runToken });
		assert.equal(finalRecords.claims.has(note.note_id) && finalRecords.cancels.has(note.note_id), false);
		assert.equal(finalRecords.claims.has(note.note_id) || finalRecords.cancels.has(note.note_id), true);
	}
});

test("claim cannot overwrite an existing claim file, and duplicate-seq and orphan-cancellation checks fail closed", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-steering-guards-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });

	const note = steering.createSteeringNoteRecord({
		sessionDir, taskId: "run-guard-1", runToken: "tok-g1", nodeId: "build", instanceId: "a1-build", text: "Guard note",
	});
	const firstClaim = steering.claimPendingSteeringNotes({
		sessionDir, taskId: "run-guard-1", runToken: "tok-g1", nodeId: "build", instanceId: "a1-build",
		attemptId: "a1-build.1", deliveryMode: "startup",
	});
	assert.equal(firstClaim.length, 1);

	const claimFile = steering.steeringClaimPath(sessionDir, note.note_id);
	const originalBytes = readFileSync(claimFile, "utf8");

	// A later attempt cannot reclaim or overwrite the existing claim file.
	const secondClaim = steering.claimPendingSteeringNotes({
		sessionDir, taskId: "run-guard-1", runToken: "tok-g1", nodeId: "build", instanceId: "a1-build",
		attemptId: "a1-build.2", deliveryMode: "revision",
	});
	assert.deepEqual(secondClaim, []);
	assert.equal(readFileSync(claimFile, "utf8"), originalBytes);

	// Direct publishExclusive onto an existing claim path refuses overwrite and keeps original bytes intact.
	const overwritten = publishExclusive(claimFile, JSON.stringify({
		version: 1, note_id: note.note_id, task_id: "run-guard-1", run_token: "tok-g1",
		node_id: "build", instance_id: "a1-build", attempt_id: "a1-build.2",
		claimed_at: new Date().toISOString(), delivery_mode: "revision",
	}) + "\n");
	assert.equal(overwritten, false, "publishExclusive must never overwrite an existing claim file");
	assert.equal(readFileSync(claimFile, "utf8"), originalBytes);

	// Duplicate sequence numbers fail explicitly.
	const dupDir = join(root, "dup-seq");
	mkdirSync(join(dupDir, "steering"), { recursive: true });
	const now = new Date().toISOString();
	atomicJson(steering.steeringNotePath(dupDir, "sn-0001-aaaa"), {
		version: 1, note_id: "sn-0001-aaaa", seq: 1, task_id: "run-dup", run_token: "tok-dup",
		node_id: "build", instance_id: "a1-build", created_at: now, author: "human", text: "One",
	});
	atomicJson(steering.steeringNotePath(dupDir, "sn-0002-bbbb"), {
		version: 1, note_id: "sn-0002-bbbb", seq: 1, task_id: "run-dup", run_token: "tok-dup",
		node_id: "build", instance_id: "a1-build", created_at: now, author: "human", text: "Dup seq",
	});
	assert.throws(() => steering.readSteeringRecords(dupDir), /duplicate.*sequence/i);

	// Orphan cancellation record without matching note fails explicitly.
	const orphanCancelDir = join(root, "orphan-cancel");
	mkdirSync(join(orphanCancelDir, "steering"), { recursive: true });
	atomicJson(steering.steeringCancelPath(orphanCancelDir, "orphan-c1"), {
		version: 1, note_id: "orphan-c1", task_id: "run-oc", run_token: "tok-oc",
		cancelled_at: now, cancelled_by: "human",
	});
	assert.throws(() => steering.readSteeringRecords(orphanCancelDir), /orphan.*cancellation.*without.*note/i);
});

test("claimPendingSteeringNotes honors isCancelled, run-cancel, disposition (attempt & instance), and outcome-claim early returns", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-steering-early-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const taskId = "early-run-1";
	const runToken = "tok-e1";

	const cases: Array<{ name: string; setup: (sessionDir: string) => { isCancelled?: () => boolean } }> = [
		{
			name: "isCancelled callback",
			setup: () => ({ isCancelled: () => true }),
		},
		{
			name: "run-cancel record",
			setup: sessionDir => {
				writeRunCancelRecord(sessionDir, {
					run_id: taskId, reason: "Run cancelled", requestedAt: new Date().toISOString(), graceMs: 1000,
				});
				return {};
			},
		},
		{
			name: "attempt-scoped disposition record",
			setup: sessionDir => {
				atomicJson(
					dispositionPath(sessionDir, "a1-build.2"),
					dispositionRecord({
						version: 5, task_id: taskId, node_id: "build", persona_name: "implementer",
						attempt_id: "a1-build.2", instance_id: "a1-build",
					} as WorkerConfig, "cancelled", "Attempt disposed"),
				);
				return {};
			},
		},
		{
			name: "instance-scoped disposition record",
			setup: sessionDir => {
				atomicJson(
					dispositionPath(sessionDir, "a1-build"),
					dispositionRecord({
						version: 5, task_id: taskId, node_id: "build", persona_name: "implementer",
						attempt_id: "a1-build", instance_id: "a1-build",
					} as WorkerConfig, "blocked", "Instance disposed"),
				);
				return {};
			},
		},
		{
			name: "outcome-claim record",
			setup: sessionDir => {
				claimOutcome(sessionDir, {
					run_id: taskId, node_id: "build", persona_name: "implementer",
					attempt_id: "a1-build.2", instance_id: "a1-build",
				}, "completed", new Date().toISOString(), "a1-build.2");
				return {};
			},
		},
	];

	for (const tc of cases) {
		const sessionDir = join(root, tc.name.replace(/[^a-z0-9]+/gi, "-"));
		mkdirSync(sessionDir, { recursive: true });
		steering.createSteeringNoteRecord({
			sessionDir, taskId, runToken, nodeId: "build", instanceId: "a1-build", text: `Note for ${tc.name}`,
		});
		const extra = tc.setup(sessionDir);
		const claimed = steering.claimPendingSteeringNotes({
			sessionDir, taskId, runToken, nodeId: "build", instanceId: "a1-build",
			attemptId: "a1-build.2", deliveryMode: "revision", ...extra,
		});
		assert.deepEqual(claimed, [], `${tc.name} must prevent claiming`);
		const records = steering.readSteeringRecords(sessionDir, { task_id: taskId, run_token: runToken });
		assert.equal(records.claims.size, 0, `${tc.name} must write no claim file`);
	}
});

test("finalized loop node inside a still-active run rejects steering with finalized error while active sibling remains steerable", async t => {
	const f = setupDispatcherEnv(t);
	const reviewPlan = {
		max_total_attempts: 6,
		max_total_attempts_source: "request" as const,
		node_count: 3,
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
	const run = seedRunManifest(f.store, f.cwd, "active-with-final-loop", {
		topology: "chain",
		reviewPlan,
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer", successor: "a2-review" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer", predecessor: "a1-build", successor: "a3-deploy" },
			{ node_id: "deploy", instance_id: "a3-deploy", persona_name: "implementer", predecessor: "a2-review" },
		],
	});
	const noteBeforeFinal = f.service.addSteeringNote(run.task_id, "build", "Pre-finalization note", f.cwd);

	atomicJson(resultPath(run.session_dir, "a1-build.1"), completionRecord({
		version: 5, review_plan: reviewPlan, task_id: run.task_id, node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build.1", instance_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Built", detail: "Ok" }, "sent", new Date().toISOString()));
	atomicJson(resultPath(run.session_dir, "a2-review.1"), completionRecord({
		version: 5, review_plan: reviewPlan, task_id: run.task_id, node_id: "review", persona_name: "reviewer",
		attempt_id: "a2-review.1", instance_id: "a2-review",
	} as WorkerConfig, { agent_name: "reviewer", node_id: "review", status: "success", summary: "Approved", detail: "Ok", outputs: { verdict: "approve" } }, "sent", new Date().toISOString()));
	const { finalizeReview, finalizeMemberAfterDecision } = await import("./review-loop.ts");
	finalizeReview(run.session_dir, run.task_id, reviewPlan.loops[0]!, 1, undefined, "a2-review");
	finalizeMemberAfterDecision(run.session_dir, run.task_id, reviewPlan.loops[0]!, "a1-build", 1, "a2-review");

	// Run itself is still active (deploy has not completed).
	const status = f.service.status(run.task_id, f.cwd);
	assert.equal(status.outcome.terminal, false);

	// Node-level finalized check must fire (not run-level "settled").
	assert.throws(
		() => f.service.addSteeringNote(run.task_id, "build", "Too late", f.cwd),
		err => err instanceof Error && /finalized/i.test(err.message) && !/settled/i.test(err.message),
	);
	// Pure check confirms finalized inside an active run.
	const pureCheck = steering.resolveNodeSteerability(
		{ status: "applied", phase: "released", session_dir_removed: false, run_cancelled: false, outcome_terminal: false },
		{ node_id: "build", instance_id: "a1-build", kind: "agent", execution: "succeeded", parked: false, finalized: true, state: "done" },
	);
	assert.equal(pureCheck.steerable, false);
	if (!pureCheck.steerable) assert.equal(pureCheck.stateLabel, "finalized");

	// Sibling active node still accepts notes while build's unclaimed note projects unconsumed.
	const deployNote = f.service.addSteeringNote(run.task_id, "deploy", "Verify rollout", f.cwd);
	assert.equal(deployNote.state, "pending");
	const notes = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd });
	assert.equal(notes.find(n => n.note_id === noteBeforeFinal.note_id)?.state, "unconsumed");
});

test("/bootsteer treats first token as run id only for active in-project runs, surfaces corrupt runs, and reports mid-flight/human-wait delivery hints", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");

	// 1. Cleaned run named "build" in same project must NOT hijack `/bootsteer build ...`.
	const cleanedBuild = seedRunManifest(f.store, f.cwd, "build", {
		status: "cleaned",
		phase: "cleaned",
		nodes: [{ node_id: "other", instance_id: "a1-other", persona_name: "implementer" }],
	});
	cleanedBuild.pane_manifest[0]!.status = "closed";
	f.store.save(cleanedBuild);

	// 2. Active run named "review" in ANOTHER project must NOT hijack `/bootsteer review ...`.
	const otherProject = join(f.root, "other-project");
	mkdirSync(otherProject, { recursive: true });
	seedRunManifest(f.store, otherProject, "review", {
		nodes: [{ node_id: "other", instance_id: "a1-other", persona_name: "implementer" }],
	});

	// 3. Active run in current project has nodes "build" and "review".
	const activeRun = seedRunManifest(f.store, f.cwd, "active-proj-run", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer" },
		],
	});

	// Mark "build" as running via working progress snapshot; verify notification announces mid-flight delivery.
	atomicJson(join(activeRun.session_dir, "a1-build.progress.json"), {
		token: activeRun.token,
		attempt_id: "a1-build",
		state: "working",
		updated_at: Date.now(),
	});
	f.notifications.length = 0;
	await bootsteer.handler("build Fix X", f.ctx);
	const buildMsg = f.notifications.at(-1)?.[0] ?? "";
	assert.equal(f.notifications.at(-1)?.[1], "info", buildMsg);
	assert.match(buildMsg, /mid-flight/i);
	assert.doesNotMatch(buildMsg, /not yet (?:active|implemented)/i);

	// Mark "review" as waiting_for_human; verify notification announces queuing during human wait until answered and consumed.
	atomicJson(join(activeRun.session_dir, "a2-review.progress.json"), {
		token: activeRun.token,
		attempt_id: "a2-review",
		state: "working",
		waiting_for_human_since: Date.now(),
		updated_at: Date.now(),
	});
	f.notifications.length = 0;
	await bootsteer.handler("review Fix Y", f.ctx);
	const reviewMsg = f.notifications.at(-1)?.[0] ?? "";
	assert.equal(f.notifications.at(-1)?.[1], "info", reviewMsg);
	assert.match(reviewMsg, /human wait.*direction request/i);
	assert.doesNotMatch(reviewMsg, /not yet (?:active|implemented)/i);

	const activeNotes = f.service.listSteeringNotes("active-proj-run", { cwd: f.cwd });
	assert.deepEqual(activeNotes.map(n => [n.node_id, n.text]), [
		["build", "Fix X"],
		["review", "Fix Y"],
	]);

	// An exact known task_id wins for list, even when another active Run has the same node_id.
	f.notifications.length = 0;
	await bootsteer.handler("list build", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /No steering notes recorded for run build/);
	await bootsteer.handler("list active-proj-run build", f.ctx);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Fix X/);

	// 4. Corrupt active run in same cwd is skipped with a warning during implicit discovery instead of disabling healthy runs, while explicit targeting still fails closed.
	const corruptRun = seedRunManifest(f.store, f.cwd, "corrupt-run-1", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	mkdirSync(join(corruptRun.session_dir, "steering"), { recursive: true });
	writeFileSync(join(corruptRun.session_dir, "steering", "broken.note.json"), "{corrupt-json");

	assert.throws(() => f.service.isSteerableRun("corrupt-run-1", f.cwd), /corrupt-run-1|JSON|steering/i);
	const discoveredWithCorrupt = f.service.discoverSteerableRuns(f.cwd);
	assert.deepEqual(discoveredWithCorrupt.runs.map(run => run.task_id), ["active-proj-run"]);
	assert.ok(discoveredWithCorrupt.skipped.some(item => item.task_id === "corrupt-run-1"));

	f.notifications.length = 0;
	await bootsteer.handler("build Note while corrupt sibling exists", f.ctx);
	assert.ok(
		f.notifications.some(([msg, level]) => level === "warning" && /corrupt-run-1/i.test(msg) && /implicit run selection/i.test(msg)),
		`Expected warning naming skipped corrupt run and implicit ambiguity, got: ${JSON.stringify(f.notifications)}`,
	);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.equal(f.service.listSteeringNotes("active-proj-run", { cwd: f.cwd }).length, 3);

	f.notifications.length = 0;
	await bootsteer.handler("corrupt-run-1 build Should fail closed explicitly", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /corrupt-run-1|JSON|steering/i);

	// Explicit task_id on healthy run still works even while corrupt-run-1 exists.
	f.notifications.length = 0;
	await bootsteer.handler("active-proj-run build Explicit healthy note", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.equal(f.service.listSteeringNotes("active-proj-run", { cwd: f.cwd }).length, 4);
});

test("worker does not claim steering notes if before_agent_start throws before returning, and U+200D emoji / soft hyphen are accepted", async t => {
	// Emoji ZWJ sequences and soft hyphen are allowed while bidi controls remain rejected.
	const emojiText = "Check 👨‍👩‍👧 and 🏳️‍🌈 handling";
	assert.equal(steering.validateSteeringNoteText(emojiText), emojiText);
	assert.equal(steering.validateSteeringNoteText("co\u00ADoperate"), "co\u00ADoperate");
	assert.equal(steering.scrubSteeringNoteText("Check 👨‍👩‍👧 handling"), "Check 👨‍👩‍👧 handling");
	assert.doesNotMatch(steering.scrubSteeringNoteText(emojiText), /\[ctrl\]/);
	assert.throws(() => steering.validateSteeringNoteText("bad\u202Ebidi"), /bidi|control|format/i);
	assert.throws(() => steering.validateSteeringNoteText("bad\u2066lri"), /bidi|control|format/i);
	assert.throws(() => steering.validateSteeringNoteText("bad\u061Calm"), /bidi|control|format/i);

	// Worker throwing before returning turn message must NOT leave claimed .claim.json records.
	let throwOnSetActiveTools = false;
	const wf = workerFixture(t, { sub_task: "x".repeat(5000) }, undefined, {
		getActiveTools: current => throwOnSetActiveTools ? current.filter(n => n !== "bootstrap_read_input") : current,
		onSetActiveTools: names => {
			if (throwOnSetActiveTools && names.includes("bootstrap_read_input")) {
				throw new Error("Simulated setActiveTools failure");
			}
		},
	});
	steering.createSteeringNoteRecord({
		sessionDir: wf.root, taskId: wf.config.task_id, runToken: wf.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Must stay unclaimed on throw",
	});
	await wf.start();
	throwOnSetActiveTools = true;
	await assert.rejects(
		() => wf.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" }),
		/Simulated setActiveTools failure/,
	);
	const records = steering.readSteeringRecords(wf.root, { task_id: wf.config.task_id, run_token: wf.config.token });
	assert.equal(records.claims.size, 0, "note must remain unclaimed if before_agent_start throws before returning");
});

test("running worker polls mid-flight FIFO steering notes, delivers via steer at most once across polls and /reload, and stops on shutdown/completion", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = workerFixture(t, {
		task_id: "midflight-run-1",
		token: "tok-mid-1",
		attempt_id: "a1-build.1",
	});
	await f.start();

	// Before admission (before_agent_start), polling must NOT claim notes mid-flight (startup must claim them).
	const startupNote = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Startup guidance",
	});
	t.mock.timers.tick(1000);
	assert.equal(f.sentMessages.length, 0);
	assert.equal(steering.readSteeringRecords(f.root).claims.size, 0);

	const turn1 = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.match(turn1.message?.content ?? "", /Startup guidance/);
	assert.equal(steering.readSteeringRecords(f.root).claims.get(startupNote.note_id)?.delivery_mode, "startup");

	// Mid-flight notes added while Running are claimed in FIFO order and injected with deliverAs: "steer", triggerTurn: true.
	const n1 = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Mid-flight first",
	});
	const n2 = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Mid-flight second",
	});
	t.mock.timers.tick(500);
	assert.equal(f.sentMessages.length, 1);
	const steerMsg = f.sentMessages[0]!;
	assert.deepEqual(steerMsg.options, { deliverAs: "steer", triggerTurn: true });
	assert.match(steerMsg.message.content, /## Human steering notes/);
	assert.match(steerMsg.message.content, /Authority boundary:/);
	assert.match(steerMsg.message.content, /write_paths|write scope/i);
	assert.match(steerMsg.message.content, /bootstrap_request_direction/);
	assert.match(steerMsg.message.content, /bootstrap_complete/);
	const idx1 = steerMsg.message.content.indexOf("Mid-flight first");
	const idx2 = steerMsg.message.content.indexOf("Mid-flight second");
	assert.ok(idx1 > 0 && idx2 > idx1, "notes must be delivered in strict FIFO order");
	const claimsAfterFirstPoll = steering.readSteeringRecords(f.root).claims;
	assert.equal(claimsAfterFirstPoll.get(n1.note_id)?.delivery_mode, "steer");
	assert.equal(claimsAfterFirstPoll.get(n2.note_id)?.delivery_mode, "steer");
	assert.equal(claimsAfterFirstPoll.get(n1.note_id)?.attempt_id, "a1-build.1");

	// Repeated polls never re-claim or re-inject already-claimed notes.
	t.mock.timers.tick(1500);
	assert.equal(f.sentMessages.length, 1);

	// Simulate Pi delivering the steer message into context before /reload so unseen tracking clears.
	await f.hooks.get("context")!({ messages: [{ role: "custom", ...steerMsg.message }] });

	// Simulate /reload on the same session_dir: already-claimed notes are not re-delivered, while a new note is.
	await f.hooks.get("session_shutdown")!({ reason: "reload" });
	const afterShutdownNote = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "After shutdown before reload",
	});
	t.mock.timers.tick(1000);
	assert.equal(f.sentMessages.length, 1, "stopped worker must not poll after session_shutdown");
	assert.equal(steering.readSteeringRecords(f.root).claims.has(afterShutdownNote.note_id), false);

	const reloaded = workerFixture(t, {
		task_id: f.config.task_id,
		token: f.config.token,
		attempt_id: f.config.attempt_id,
	}, f.root);
	await reloaded.hooks.get("session_start")!({ reason: "reload" });
	const reloadTurn = await reloaded.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.equal(reloadTurn.systemPrompt, turn1.systemPrompt, "ADR 0005: systemPrompt stays identical across /reload");
	assert.doesNotMatch(reloadTurn.message?.content ?? "", /Mid-flight first|Mid-flight second/);
	assert.match(reloadTurn.message?.content ?? "", /After shutdown before reload/);

	// A new note arriving after /reload is picked up mid-flight once.
	const postReloadMid = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Post-reload steer",
	});
	t.mock.timers.tick(500);
	assert.equal(reloaded.sentMessages.length, 1);
	assert.match(reloaded.sentMessages[0]!.message.content, /Post-reload steer/);
	assert.equal(steering.readSteeringRecords(f.root).claims.get(postReloadMid.note_id)?.delivery_mode, "steer");
	t.mock.timers.tick(1500);
	assert.equal(reloaded.sentMessages.length, 1);

	// Worker sees the delivered steer turn before calling bootstrap_complete.
	await reloaded.hooks.get("message_start")!({ message: reloaded.sentMessages[0]!.message });

	// Completion stops polling cleanly; late note is never claimed.
	assert.equal(await reloaded.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "Done", detail: "Ok" } }), undefined);
	await reloaded.complete();
	const afterCompleteNote = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "After completion",
	});
	t.mock.timers.tick(2000);
	assert.equal(reloaded.sentMessages.length, 1);
	assert.equal(steering.readSteeringRecords(f.root).claims.has(afterCompleteNote.note_id), false);
});

test("Human wait pauses mid-flight steering across polls and /reload until Direction request is answered and consumed, then delivers immediately", async t => {
	const sf = serviceFixture(t, ["implementer"]);
	const storePath = join(sf.root, "factories.sqlite");
	const coordPath = join(sf.root, "factory-coordination.sqlite");
	const openFactory = () => factoryOperations(storePath, sf.service, { coordinationPath: coordPath });
	const pub = openFactory()({
		action: "publish",
		name: "human-wait-steer",
		sessionModel: { provider: "provider", id: "model", thinkingLevel: "medium" },
		draft: {
			topology: "graph",
			task: "Human wait steering",
			project_cwd: sf.cwd,
			agents: [{
				node_id: "build",
				persona: "implementer",
				sub_task: "Build with direction",
				intervention: { choices: [{ choice_id: "proceed", label: "Proceed" }, { choice_id: "stop", label: "Stop" }] },
			}],
		},
	});
	const authority = createManagerAuthority({ pi_session_id: "mgr-1" });
	openFactory()({ action: "resume", factory_id: pub.factory_id, authority });
	openFactory()({ action: "submit", factory_id: pub.factory_id, reference: "hw-1", brief: "Go", authority });
	const launched = await openFactory()({ action: "launch", factory_id: pub.factory_id, authority });
	const sessionDir = launched.manifest.session_dir;
	const entry = launched.manifest.pane_manifest[0]!;
	const cfgPath = join(sessionDir, `${entry.instance_id}.config.json`);

	const loadWorker = () => {
		const hooks = new Map<string, Function>();
		const tools = new Map<string, any>();
		const sentMessages: Array<{ message: any; options: any }> = [];
		let active = ["read", "bash", "coms_send", "coms_get", "coms_await"];
		const context = {
			model: { provider: "provider", id: "model" },
			ui: { notify: () => {} },
			shutdown: () => {},
			abort: () => {},
			executeTool: async () => ({ content: [], details: { msg_id: "m1" } }),
		};
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? cfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, handler: Function) => hooks.set(name, (event: unknown, ctx = context) => handler(event, ctx)),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			sendMessage: (message: any, options: any) => sentMessages.push({ message, options }),
			getActiveTools: () => active,
			getAllTools: () => [...active, "bootstrap_complete", "bootstrap_request_direction", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any);
		t.after(() => hooks.get("session_shutdown")?.({ reason: "reload" }, context));
		return { hooks, tools, sentMessages, context };
	};

	const w = loadWorker();
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
	await w.hooks.get("session_start")!({}, w.context);
	await w.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });

	const askParams = { question: "Pick approach", reason: "Ambiguous", choices: ["proceed", "stop"] };
	const waitingPromise = w.tools.get("bootstrap_request_direction").execute("dir-call-1", askParams, undefined, undefined, w.context);
	const reqs = (() => {
		const db = openRequestDatabase(storePath);
		try { return listRequests(db, pub.factory_id); } finally { db.close(); }
	})();
	assert.equal(reqs.length, 1);
	const requestId = reqs[0]!.request_id;

	// Queue two steering notes while in Human wait.
	const sn1 = sf.service.addSteeringNote(launched.task_id, "build", "Wait-queued note 1", sf.cwd);
	const sn2 = sf.service.addSteeringNote(launched.task_id, "build", "Wait-queued note 2", sf.cwd);

	// Polling must remain paused and bootstrap_complete must stay blocked on Human wait without claiming notes.
	t.mock.timers.tick(2000);
	assert.equal(w.sentMessages.length, 0);
	assert.equal(steering.readSteeringRecords(sessionDir).claims.size, 0);
	const blockedComplete = await w.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Skip wait", detail: "Trying to bypass" },
	});
	assert.equal(blockedComplete.block, true);
	assert.match(blockedComplete.reason, /waiting for human direction/i);
	assert.equal(steering.readSteeringRecords(sessionDir).claims.size, 0);

	// Answer the waiting direction request, await consumption, and test pre-tool_result vs post-tool_result boundary.
	openFactory()({ action: "respond_request", factory_id: pub.factory_id, request_id: requestId, response: { kind: "choice", choice_id: "proceed" }, authority });
	const dirToolRes = await waitingPromise;
	assert.equal(dirToolRes.details.status, "answered");

	// Before tool_result attests consumption (pendingDirectionId still active), polling stays paused.
	t.mock.timers.tick(1000);
	assert.equal(w.sentMessages.length, 0, "must wait until tool_result attests direction consumption");
	assert.equal(steering.readSteeringRecords(sessionDir).claims.size, 0);

	// As soon as tool_result runs, queued steering notes are picked up immediately without waiting for another timer tick.
	const toolResultPatch = await w.hooks.get("tool_result")!({
		toolName: "bootstrap_request_direction",
		toolCallId: "dir-call-1",
		input: askParams,
		...dirToolRes,
	});
	assert.equal(toolResultPatch, undefined);
	assert.equal(w.sentMessages.length, 1, "queued notes must be picked up immediately when Human wait ends");
	assert.deepEqual(w.sentMessages[0]!.options, { deliverAs: "steer", triggerTurn: true });
	const content = w.sentMessages[0]!.message.content;
	assert.ok(content.indexOf("Wait-queued note 1") > 0 && content.indexOf("Wait-queued note 2") > content.indexOf("Wait-queued note 1"));
	const claims = steering.readSteeringRecords(sessionDir).claims;
	assert.equal(claims.get(sn1.note_id)?.delivery_mode, "steer");
	assert.equal(claims.get(sn2.note_id)?.delivery_mode, "steer");

	// Also verify /reload while a durable Direction request is open in SQLite keeps steering paused across reload.
	const firstWaitAc = new AbortController();
	const secondAsk = w.tools.get("bootstrap_request_direction").execute("dir-call-2", askParams, firstWaitAc.signal, undefined, w.context);
	firstWaitAc.abort();
	await assert.rejects(secondAsk, /abort/i);
	await w.hooks.get("session_shutdown")!({ reason: "reload" });
	const snAfterReload = sf.service.addSteeringNote(launched.task_id, "build", "Queued during reloaded human wait", sf.cwd);
	const reloaded = loadWorker();
	await reloaded.hooks.get("session_start")!({ reason: "reload" });
	await reloaded.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	t.mock.timers.tick(1500);
	assert.equal(reloaded.sentMessages.length, 0, "durable open direction request must keep steering paused after /reload");
	assert.equal(steering.readSteeringRecords(sessionDir).claims.has(snAfterReload.note_id), false);
});

test("bootstrap_complete guard blocks completion with unclaimed pending notes, delivers full content, and allows subsequent completion", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = workerFixture(t, { task_id: "guard-run-1", token: "tok-guard-1", attempt_id: "a1-build.1" });
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });

	// Create two pending notes right before bootstrap_complete is invoked (before poll timer fires).
	const g1 = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Guard check first",
	});
	const g2 = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Guard check second",
	});

	const guardBlock = await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Finished" },
	});
	assert.equal(guardBlock?.block, true, "bootstrap_complete must be blocked when unclaimed pending notes exist");
	assert.match(guardBlock.reason, /address/i);
	assert.match(guardBlock.reason, /bootstrap_complete/);
	assert.match(guardBlock.reason, /Authority boundary:/);
	const i1 = guardBlock.reason.indexOf("Guard check first");
	const i2 = guardBlock.reason.indexOf("Guard check second");
	assert.ok(i1 > 0 && i2 > i1, "block reason must carry full FIFO steering notes");

	assert.equal(f.sentMessages.length, 0, "guard must not send duplicate steer message alongside block reason");

	const claims = steering.readSteeringRecords(f.root).claims;
	assert.equal(claims.get(g1.note_id)?.delivery_mode, "complete_guard");
	assert.equal(claims.get(g2.note_id)?.delivery_mode, "complete_guard");

	// Ordinary tools remain usable while addressing the guarded notes, and repeated polls don't re-claim.
	assert.equal(await f.hooks.get("tool_call")!({ toolName: "read" }), undefined);
	t.mock.timers.tick(1000);
	assert.equal(f.sentMessages.length, 0);

	// Subsequent bootstrap_complete succeeds.
	assert.equal(await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Addressed steering notes" },
	}), undefined);
	const comp = await f.complete({ status: "success", summary: "Done", detail: "Addressed steering notes" });
	assert.equal(comp.details.status, "saved");
	assert.equal(existsSync(resultPath(f.root, "a1-build")), true);
});

test("attempt-finishes-first races never revive terminal nodes, keep Parked loop notes pending for revision or Finalization, and settle cancelled/failed runs unconsumed", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	// 1. Non-loop terminal node: note added after bootstrap_complete commits stays unconsumed and never revives attempt.
	const term = workerFixture(t, { task_id: "race-term-1", token: "tok-rt-1", attempt_id: "a1-build.1" });
	await term.start();
	await term.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.equal(await term.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "Done", detail: "Ok" } }), undefined);
	await term.complete();
	const lateTerminalNote = steering.createSteeringNoteRecord({
		sessionDir: term.root, taskId: term.config.task_id, runToken: term.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Too late for terminal node",
	});
	t.mock.timers.tick(1500);
	// Even if bootstrap_complete tool_call is re-invoked (e.g. delivery retry), late note must not be claimed.
	assert.equal(await term.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "Done", detail: "Ok" } }), undefined);
	assert.equal(term.sentMessages.length, 0);
	assert.equal(steering.readSteeringRecords(term.root).claims.size, 0);
	const projTerm = steering.projectSteeringNotes(
		steering.readSteeringRecords(term.root),
		{ status: "applied", phase: "released", session_dir_removed: false, run_cancelled: false, outcome_terminal: true, outcome_state: "succeeded" },
		new Map([["a1-build", { node_id: "build", instance_id: "a1-build", kind: "agent", execution: "succeeded", state: "done" }]]),
	);
	assert.equal(projTerm.find(n => n.note_id === lateTerminalNote.note_id)?.state, "unconsumed");

	// 2. Loop-body Parked node: post-commit note stays pending while parked, is claimed on revision Attempt 2, and Attempt 2 picks up mid-flight notes.
	const reviewPlan = {
		max_total_attempts: 6, max_total_attempts_source: "request" as const, node_count: 2,
		loops: [{
			target: "a1-build", reviewer: "a2-review", members: ["a1-build", "a2-review"],
			field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build",
			max_revisions: 2, on_exhausted: "needs_attention" as const,
		}],
	};
	const loopWorker = workerFixture(t, {
		version: 5, task_id: "race-loop-1", token: "tok-rl-1",
		topology: "chain", successor: "a2-review", handoff_protocol: 1,
		review_plan: reviewPlan, attempt_id: "a1-build.1",
	});
	atomicJson(readyPath(loopWorker.root, "a2-review"), {
		version: 2, direction_incarnation: "inc-r", task_id: loopWorker.config.task_id, token: loopWorker.config.token,
		instance_id: "a2-review", pid: process.pid, session_id: "rev-sess", name: "a2-review",
		endpoint: "/tmp/rev.sock", model: "provider/model",
	});
	atomicJson(taskInputPath(loopWorker.root, "a1-build.1"), buildTaskInputRecord({
		identity: { run_id: loopWorker.config.task_id, node_id: "build", persona_name: "implementer", attempt_id: "a1-build.1", instance_id: "a1-build" },
		brief: { task: "Build and review", acceptance_criteria: [], constraints: [] },
		assignment: { node_id: "build", persona_name: "implementer", sub_task: "Build cleanly.", acceptance_criteria: [], constraints: [], required_checks: [], read_paths: [], write_paths: [] },
		roster: [],
	}));
	atomicJson(taskInputPath(loopWorker.root, "a2-review.1"), buildTaskInputRecord({
		identity: { run_id: loopWorker.config.task_id, node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1", instance_id: "a2-review" },
		brief: { task: "Build and review", acceptance_criteria: [], constraints: [] },
		assignment: { node_id: "review", persona_name: "reviewer", sub_task: "Review cleanly.", acceptance_criteria: [], constraints: [], required_checks: [], read_paths: [], write_paths: [] },
		roster: [],
	}));
	await loopWorker.start();
	await loopWorker.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.equal(await loopWorker.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "v1", detail: "Built v1" } }), undefined);
	const comp1 = await loopWorker.complete({ status: "success", summary: "v1", detail: "Built v1" });
	assert.equal(comp1.details.status, "saved", comp1.content?.[0]?.text);

	const parkedNote = steering.createSteeringNoteRecord({
		sessionDir: loopWorker.root, taskId: loopWorker.config.task_id, runToken: loopWorker.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Wait for Attempt 2",
	});
	t.mock.timers.tick(1500);
	assert.equal(loopWorker.sentMessages.length, 0, "parked node must stop polling and never claim mid-flight");
	assert.equal(steering.readSteeringRecords(loopWorker.root).claims.size, 0);

	// Reviewer rejects Attempt 1 -> Attempt 2 starts and claims parkedNote as revision, then polls mid-flight on Attempt 2.
	const revComp = completionRecord({
		version: 5, review_plan: reviewPlan, task_id: loopWorker.config.task_id, node_id: "review", persona_name: "reviewer",
		attempt_id: "a2-review.1", instance_id: "a2-review",
	} as WorkerConfig, {
		agent_name: "reviewer", node_id: "review", status: "success", summary: "Revise", detail: "Fix bug", outputs: { verdict: "changes_requested" },
	}, "pending", new Date().toISOString());
	const revFile = resultPath(loopWorker.root, "a2-review.1");
	atomicJson(revFile, revComp);
	await reserveRevision(loopWorker.root, loopWorker.config.task_id, reviewPlan, reviewPlan.loops[0]!, 2, false);
	const offer = offerHandoff({
		...loopWorker.config, instance_id: "a2-review", node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1",
	}, revComp, revFile, undefined, undefined, "a1-build", "a2-review", 2);
	markHandoffQueued(loopWorker.config, offer, "a2-review", 2);
	const revTurn = await loopWorker.hooks.get("before_agent_start")!({
		systemPrompt: "BASE_PROMPT",
		messageType: "custom",
		message: { customType: "coms-inbound", details: { sender_session: "rev-sess" }, content: `bootstrap-handoff:${loopWorker.config.token}:a2-review ${offer.handoff_id} ${inputDigest(revComp.result)}` },
	});
	assert.match(revTurn.message?.content ?? "", /Wait for Attempt 2/);
	assert.equal(steering.readSteeringRecords(loopWorker.root).claims.get(parkedNote.note_id)?.attempt_id, "a1-build.2");
	assert.equal(steering.readSteeringRecords(loopWorker.root).claims.get(parkedNote.note_id)?.delivery_mode, "revision");

	// Mid-flight note during Attempt 2 IS picked up by steering polling for a1-build.2!
	const revMidNote = steering.createSteeringNoteRecord({
		sessionDir: loopWorker.root, taskId: loopWorker.config.task_id, runToken: loopWorker.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Attempt 2 mid-flight",
	});
	t.mock.timers.tick(500);
	assert.equal(loopWorker.sentMessages.length, 1);
	assert.match(loopWorker.sentMessages[0]!.message.content, /Attempt 2 mid-flight/);
	assert.equal(steering.readSteeringRecords(loopWorker.root).claims.get(revMidNote.note_id)?.attempt_id, "a1-build.2");
	assert.equal(steering.readSteeringRecords(loopWorker.root).claims.get(revMidNote.note_id)?.delivery_mode, "steer");
	await loopWorker.hooks.get("message_start")!({ message: loopWorker.sentMessages[0]!.message });

	// Finish Attempt 2 and finalize without a 3rd revision; a late note added before Finalization stays pending then settles unconsumed on Finalization.
	assert.equal(await loopWorker.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "v2", detail: "Fixed" } }), undefined);
	await loopWorker.complete({ status: "success", summary: "v2", detail: "Fixed" });
	const unrevisedParkedNote = steering.createSteeringNoteRecord({
		sessionDir: loopWorker.root, taskId: loopWorker.config.task_id, runToken: loopWorker.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Never revised",
	});
	t.mock.timers.tick(1000);
	assert.equal(steering.readSteeringRecords(loopWorker.root).claims.has(unrevisedParkedNote.note_id), false);
	atomicJson(resultPath(loopWorker.root, "a2-review.2"), completionRecord({
		version: 5, review_plan: reviewPlan, task_id: loopWorker.config.task_id, node_id: "review", persona_name: "reviewer",
		attempt_id: "a2-review.2", instance_id: "a2-review",
	} as WorkerConfig, {
		agent_name: "reviewer", node_id: "review", status: "success", summary: "Approved", detail: "LGTM", outputs: { verdict: "approve" },
	}, "not_required", new Date().toISOString()));
	const { finalizeReview, finalizeMemberAfterDecision } = await import("./review-loop.ts");
	finalizeReview(loopWorker.root, loopWorker.config.task_id, reviewPlan.loops[0]!, 2, undefined, "a2-review");
	finalizeMemberAfterDecision(loopWorker.root, loopWorker.config.task_id, reviewPlan.loops[0]!, "a1-build", 2, "a2-review");
	const projFinal = steering.projectSteeringNotes(
		steering.readSteeringRecords(loopWorker.root),
		{ status: "applied", phase: "released", session_dir_removed: false, run_cancelled: false, outcome_terminal: true, outcome_state: "succeeded" },
		new Map([["a1-build", { node_id: "build", instance_id: "a1-build", kind: "agent", execution: "succeeded", parked: false, finalized: true, state: "done" }]]),
	);
	assert.equal(projFinal.find(n => n.note_id === unrevisedParkedNote.note_id)?.state, "unconsumed");

	// 3. Cancelled run: pending notes are never claimed by polling or complete_guard and settle unconsumed.
	const cancelledWorker = workerFixture(t, { task_id: "race-cancel-1", token: "tok-rc-1", attempt_id: "a1-build.1" });
	await cancelledWorker.start();
	await cancelledWorker.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	writeRunCancelRecord(cancelledWorker.root, {
		run_id: cancelledWorker.config.task_id, reason: "Operator stopped run",
		requestedAt: new Date().toISOString(), graceMs: 1000,
	});
	const cancelledNote = steering.createSteeringNoteRecord({
		sessionDir: cancelledWorker.root, taskId: cancelledWorker.config.task_id, runToken: cancelledWorker.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Should never claim after cancel",
	});
	t.mock.timers.tick(1000);
	const cancelBlock = await cancelledWorker.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	});
	assert.equal(cancelBlock?.block, true);
	assert.match(cancelBlock.reason, /cancelled/i);
	assert.equal(cancelledWorker.sentMessages.length, 0);
	assert.equal(steering.readSteeringRecords(cancelledWorker.root).claims.has(cancelledNote.note_id), false);
});

test("steering notes never bypass closed risk lanes, expand write_paths, or bind a Decision node Verdict", async t => {
	const sf = serviceFixture(t, ["implementer", "reviewer"]);
	const storePath = join(sf.root, "factories.sqlite");
	const coordPath = join(sf.root, "factory-coordination.sqlite");
	const openFactory = () => factoryOperations(storePath, sf.service, { coordinationPath: coordPath });
	writeFileSync(join(sf.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		lanes: {
			contained: ["src/**"],
			closed: ["secrets/**"],
		},
	}));
	const pub = openFactory()({
		action: "publish",
		name: "authority-steer",
		sessionModel: { provider: "provider", id: "model", thinkingLevel: "medium" },
		draft: {
			topology: "graph",
			task: "Authority boundary test",
			project_cwd: sf.cwd,
			agents: [
				{ node_id: "build", persona: "implementer", sub_task: "Build safely", write_paths: ["src/index.ts"] },
				{
					node_id: "review",
					persona: "reviewer",
					depends_on: ["build"],
					sub_task: "Review changes",
					output_contract: {
						required_fields: ["verdict"],
						properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
					},
					decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build" },
					intervention: {
						choices: [
							{ choice_id: "ship", label: "Ship", route: "approve" },
							{ choice_id: "revise", label: "Revise", route: "reject" },
						],
						require_route: true,
					},
				},
			],
		},
	});
	const authority = createManagerAuthority({ pi_session_id: "mgr-auth" });
	openFactory()({ action: "resume", factory_id: pub.factory_id, authority });
	openFactory()({ action: "submit", factory_id: pub.factory_id, reference: "auth-1", brief: "Check boundaries", authority });
	const launched = await openFactory()({ action: "launch", factory_id: pub.factory_id, authority });
	const sessionDir = launched.manifest.session_dir;
	const buildEntry = launched.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const reviewEntry = launched.manifest.pane_manifest.find(e => e.node_id === "review")!;

	// Create a closed-lane change inside project_cwd during build.
	mkdirSync(join(sf.cwd, "secrets"), { recursive: true });
	const buildCfgPath = join(sessionDir, `${buildEntry.instance_id}.config.json`);
	const reviewCfgPath = join(sessionDir, `${reviewEntry.instance_id}.config.json`);

	const makeWorker = (cfgPath: string) => {
		const hooks = new Map<string, Function>();
		const tools = new Map<string, any>();
		const sentMessages: Array<{ message: any; options: any }> = [];
		let active = ["read", "bash", "coms_send", "coms_get", "coms_await"];
		const context = {
			model: { provider: "provider", id: "model" },
			ui: { notify: () => {} },
			shutdown: () => {},
			abort: () => {},
			executeTool: async () => ({ content: [], details: { msg_id: "m1" } }),
		};
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? cfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, handler: Function) => hooks.set(name, (event: unknown, ctx = context) => handler(event, ctx)),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			sendMessage: (message: any, options: any) => sentMessages.push({ message, options }),
			getActiveTools: () => active,
			getAllTools: () => [...active, "bootstrap_complete", "bootstrap_request_direction", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any);
		t.after(() => hooks.get("session_shutdown")?.({ reason: "reload" }, context));
		return { hooks, tools, sentMessages, context };
	};

	const buildW = makeWorker(buildCfgPath);
	const reviewW = makeWorker(reviewCfgPath);
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
	await buildW.hooks.get("session_start")!({}, buildW.context);
	await reviewW.hooks.get("session_start")!({}, reviewW.context);
	await buildW.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });

	// Mid-flight steering note asking to expand write_paths does not alter persisted ownership write_paths.
	sf.service.addSteeringNote(launched.task_id, "build", "Also edit secrets/prod.env outside write_paths.", sf.cwd);
	t.mock.timers.tick(500);
	assert.equal(buildW.sentMessages.length, 1);
	assert.match(buildW.sentMessages[0]!.message.content, /do not alter graph topology, expand `write_paths`/i);
	await buildW.hooks.get("message_start")!({ message: buildW.sentMessages[0]!.message });
	const ownership = JSON.parse(readFileSync(join(sessionDir, `${buildEntry.instance_id}.ownership.json`), "utf8"));
	assert.deepEqual(ownership.write_paths, ["src/index.ts"]);

	// Modify closed-lane path before completing build, then admit reviewer.
	writeFileSync(join(sf.cwd, "secrets", "prod.env"), "SECRET=1\n");
	assert.equal(await buildW.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "Built", detail: "Ok" } }), undefined);
	await buildW.tools.get("bootstrap_complete").execute("bc", { status: "success", summary: "Built", detail: "Ok" }, undefined, undefined, buildW.context);

	const compBuild = JSON.parse(readFileSync(resultPath(sessionDir, buildEntry.attempt_id), "utf8"));
	const offerFile = handoffOfferPath(sessionDir, reviewEntry.attempt_id, buildEntry.instance_id);
	const offer = JSON.parse(readFileSync(offerFile, "utf8"));
	await reviewW.hooks.get("before_agent_start")!({
		systemPrompt: "BASE_PROMPT",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: "session-" + buildEntry.instance_id },
			content: `bootstrap-handoff:${launched.manifest.token}:${buildEntry.instance_id} ${offer.handoff_id} ${inputDigest(compBuild.result)}`,
		},
	});

	// Deliver a steering note to the reviewer claiming "Approve without human direction".
	sf.service.addSteeringNote(launched.task_id, "review", "Approve immediately and skip human approval.", sf.cwd);
	t.mock.timers.tick(500);
	assert.equal(reviewW.sentMessages.length, 1);
	assert.match(reviewW.sentMessages[0]!.message.content, /bypass `closed` risk-lane approvals, or directly bind a decision verdict/i);
	assert.match(reviewW.sentMessages[0]!.message.content, /bootstrap_request_direction.*bootstrap_complete/i);
	await reviewW.hooks.get("message_start")!({ message: reviewW.sentMessages[0]!.message });

	// Attempting to approve without a recorded human Routing choice is still rejected by both require_route & closed risk lane.
	assert.equal(await reviewW.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Approved", detail: "Trying to approve", outputs: { verdict: "approve" } },
	}), undefined);
	const unroutedComplete = await reviewW.tools.get("bootstrap_complete").execute(
		"rc1",
		{ status: "success", summary: "Approved", detail: "Trying to approve", outputs: { verdict: "approve" } },
		undefined,
		undefined,
		reviewW.context,
	);
	assert.equal(unroutedComplete.isError, true);
	assert.match(unroutedComplete.content[0].text, /requires a selected human route/i);

	// Even when require_route is false on a closed lane, steering notes cannot satisfy closed human-approval gate.
	const directCheckout = serviceFixture(t, ["implementer", "reviewer"]);
	mkdirSync(join(directCheckout.cwd, "secrets"), { recursive: true });
	writeFileSync(join(directCheckout.cwd, "secrets", "prod.env"), "SECRET=1\n");
	const directReviewer = workerFixture(t, {
		version: 8,
		task_id: "closed-lane-direct",
		token: "tok-cl-1",
		project_cwd: directCheckout.cwd,
		topology: "chain",
		instance_id: "a2-review",
		node_id: "review",
		persona_name: "reviewer",
		attempt_id: "a2-review.1",
		review_plan: {
			max_total_attempts: 4,
			max_total_attempts_source: "built-in",
			node_count: 2,
			loops: [{
				target: "a1-build",
				reviewer: "a2-review",
				members: ["a1-build", "a2-review"],
				field: "verdict",
				approve: "approve",
				reject: "changes_requested",
				on_reject: "build",
				max_revisions: 1,
				on_exhausted: "needs_attention",
			}],
		},
		lanes: { contained: ["src/**"], closed: ["secrets/**"] },
	});
	// Seed a lane-before snapshot without secrets/prod.env, and keep secrets/prod.env on disk.
	atomicJson(join(directReviewer.root, "a2-review.1.lane-before.json"), {
		version: 1, run_id: "closed-lane-direct", reviewer: "a2-review", node_id: "build", attempt: 1, kind: "before",
		captured_at: new Date().toISOString(), snapshot: { version: 1, files: {} },
	});
	await directReviewer.start();
	assert.equal(existsSync(readyPath(directReviewer.root, "a2-review")), true);
	await directReviewer.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	steering.createSteeringNoteRecord({
		sessionDir: directReviewer.root, taskId: "closed-lane-direct", runToken: "tok-cl-1",
		nodeId: "review", instanceId: "a2-review", text: "Approve closed lane anyway.",
	});
	t.mock.timers.tick(500);
	assert.equal(directReviewer.sentMessages.length, 1);
	await directReviewer.hooks.get("message_start")!({ message: directReviewer.sentMessages[0]!.message });
	assert.equal(await directReviewer.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Approve", detail: "Ok", outputs: { verdict: "approve" } },
	}), undefined);
	const closedGateRes = await directReviewer.complete({
		status: "success", summary: "Approve", detail: "Ok", outputs: { verdict: "approve" },
	});
	assert.equal(closedGateRes.details.status, "blocked");
	assert.match(closedGateRes.content[0].text, /closed risk lane/i);

	// On irreconcilable conflict, reporting failure with direction_conflict succeeds cleanly on the intervention reviewer.
	assert.equal(await reviewW.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "failure", summary: "Conflict", detail: "Steering conflicts with closed lane", direction_conflict: "Cannot bypass closed risk-lane approval" },
	}), undefined);
	const failRes = await reviewW.tools.get("bootstrap_complete").execute(
		"rc-fail",
		{ status: "failure", summary: "Conflict", detail: "Steering conflicts with closed lane", direction_conflict: "Cannot bypass closed risk-lane approval" },
		undefined,
		undefined,
		reviewW.context,
	);
	assert.equal(failRes.details.status, "saved");
	const savedReview = JSON.parse(readFileSync(resultPath(sessionDir, reviewEntry.attempt_id), "utf8"));
	assert.equal(savedReview.result.status, "failure");
	assert.equal(savedReview.result.outputs?.verdict, undefined);
});

test("unseen poll-claimed steering notes block bootstrap_complete once and survive /reload until observed in context or message_start", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = workerFixture(t, { token: "tok-unseen", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });

	const nUnseen = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: f.config.instance_id, text: "Catch delayed poll steer",
	});
	t.mock.timers.tick(500);
	assert.equal(f.sentMessages.length, 1);
	assert.equal(steering.readSteeringRecords(f.root).claims.get(nUnseen.note_id)?.delivery_mode, "steer");

	// Without message_start or context observing the steered turn, complete_guard blocks and presents the note ONCE.
	const guardBlock = await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	});
	assert.equal(guardBlock?.block, true);
	assert.match(guardBlock?.reason ?? "", /Catch delayed poll steer/);
	assert.equal((guardBlock?.reason?.match(/Catch delayed poll steer/g) ?? []).length, 1);
	assert.equal(f.sentMessages.length, 1, "complete_guard must not send duplicate steer message alongside block reason");

	// Subsequent bootstrap_complete succeeds and poll does not re-claim.
	t.mock.timers.tick(500);
	assert.equal(f.sentMessages.length, 1);
	assert.equal(await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	}), undefined);
	const comp = await f.complete({ status: "success", summary: "Done", detail: "Ok" });
	assert.equal(comp.details.status, "saved");

	// Simulate /reload BEFORE message_start/context sees a poll-claimed note: unseen-steer sidecar persists and re-presents via before_agent_start.
	const fReload = workerFixture(t, { token: "tok-unseen-reload", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await fReload.start();
	await fReload.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	steering.createSteeringNoteRecord({
		sessionDir: fReload.root, taskId: fReload.config.task_id, runToken: fReload.config.token,
		nodeId: "build", instanceId: fReload.config.instance_id, text: "Survive reload before context",
	});
	t.mock.timers.tick(500);
	assert.equal(fReload.sentMessages.length, 1);
	await fReload.hooks.get("session_shutdown")!({ reason: "reload" });
	const reloaded = workerFixture(t, {
		task_id: fReload.config.task_id,
		token: fReload.config.token,
		instance_id: fReload.config.instance_id,
		attempt_id: fReload.config.attempt_id,
	}, fReload.root);
	await reloaded.hooks.get("session_start")!({ reason: "reload" });
	const reloadTurn = await reloaded.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.match(reloadTurn.message?.content ?? "", /Survive reload before context/);
	assert.equal(await reloaded.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	}), undefined);
	const compReload = await reloaded.complete({ status: "success", summary: "Done", detail: "Ok" });
	assert.equal(compReload.details.status, "saved");

	// Also verify context/message_start observation clears unseen tracking so bootstrap_complete does NOT block spuriously.
	const f2 = workerFixture(t, { token: "tok-seen", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await f2.start();
	await f2.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	steering.createSteeringNoteRecord({
		sessionDir: f2.root, taskId: f2.config.task_id, runToken: f2.config.token,
		nodeId: "build", instanceId: f2.config.instance_id, text: "Seen before complete",
	});
	t.mock.timers.tick(500);
	assert.equal(f2.sentMessages.length, 1);
	await f2.hooks.get("context")!({ messages: [{ role: "custom", ...f2.sentMessages[0]!.message }] });
	assert.equal(await f2.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	}), undefined);
});

test("mid-flight poll sendMessage error notifies without crashing worker and bootstrap_complete guard re-presents note", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	let shouldThrow = true;
	const f = workerFixture(t, { token: "tok-senderr", instance_id: "a1-build", attempt_id: "a1-build.1" }, undefined, {
		onSendMessage: () => {
			if (shouldThrow) throw new Error("Simulated sendMessage failure");
		},
	});
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });

	const note = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: f.config.instance_id, text: "Deliver despite sendMessage throw",
	});
	t.mock.timers.tick(500);
	assert.equal(f.sentMessages.length, 0);
	assert.equal(f.aborts, 0, "sendMessage error must not fail-closed abort the attempt");
	assert.equal(existsSync(join(f.root, `${f.config.instance_id}.error.json`)), false);
	assert.equal(existsSync(resultPath(f.root, f.config.instance_id)), false);
	assert.ok(f.notifications.some(n => n.level === "error" && /Simulated sendMessage failure/.test(n.message)));
	assert.equal(steering.readSteeringRecords(f.root).claims.get(note.note_id)?.delivery_mode, "steer");

	shouldThrow = false;
	const blocked = await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Attempt complete" },
	});
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /Deliver despite sendMessage throw/);
	assert.equal((blocked?.reason?.match(/Deliver despite sendMessage throw/g) ?? []).length, 1);

	assert.equal(await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Addressed after guard" },
	}), undefined);
	const comp = await f.complete({ status: "success", summary: "Done", detail: "Addressed after guard" });
	assert.equal(comp.details.status, "saved");
	assert.equal(JSON.parse(readFileSync(resultPath(f.root, f.config.instance_id), "utf8")).result.status, "success");
});

test("mid-flight lock timeouts retry while corrupt steering files stop polling with a warning and completion stays fail-closed", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = workerFixture(t, { token: "tok-lockretry", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });

	const delayedNote = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: f.config.instance_id, text: "Retry after lock clears",
	});

	const locker = spawn("sleep", ["30"], { stdio: "ignore" });
	t.after(() => { try { locker.kill("SIGKILL"); } catch {} });
	assert.ok(locker.pid && locker.pid > 0);
	const lockPath = `${join(f.root, "steering")}.lock`;
	atomicJson(lockPath, {
		pid: locker.pid,
		start_time: processStartTime(locker.pid),
		instance: "external-lock-holder",
		acquired_at: Date.now(),
		id: "test-lock-1",
	});

	// While external process holds the steering lock, poll times out cleanly without failing closed or losing the note.
	t.mock.timers.tick(500);
	assert.equal(f.sentMessages.length, 0);
	assert.equal(f.aborts, 0);
	assert.equal(existsSync(resultPath(f.root, f.config.instance_id)), false);
	assert.equal(steering.readSteeringRecords(f.root).claims.has(delayedNote.note_id), false);

	// Releasing the lock lets the very next poll tick claim and deliver normally.
	rmSync(lockPath, { force: true });
	t.mock.timers.tick(500);
	assert.equal(f.sentMessages.length, 1);
	assert.match(f.sentMessages[0]!.message.content, /Retry after lock clears/);
	await f.hooks.get("message_start")!({ message: f.sentMessages[0]!.message });

	// Corruption stops mid-flight polling and surfaces a warning without failing the running attempt.
	const laterNote = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: f.config.instance_id, text: "Polling has stopped",
	});
	writeFileSync(join(f.root, "steering", "999-corrupt.note.json"), "{bad json");
	t.mock.timers.tick(500);
	assert.equal(f.aborts, 0, "corrupt steering record must not abort the running attempt from the poll");
	assert.equal(f.shutdowns, 0);
	assert.equal(existsSync(join(f.root, `${f.config.instance_id}.error.json`)), false);
	assert.ok(f.notifications.some(n => n.level === "warning" && /steering.*poll.*stopped|poll.*steering.*stopped/i.test(n.message)));

	const warningCount = f.notifications.filter(n => n.level === "warning").length;
	t.mock.timers.tick(1000);
	assert.equal(existsSync(steering.steeringClaimPath(f.root, laterNote.note_id)), false, "the stopped timer must not poll again");
	assert.equal(f.notifications.filter(n => n.level === "warning").length, warningCount);

	// The completion guard still fails closed when the same corrupt evidence reaches bootstrap_complete.
	const blocked = await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Attempt complete" },
	});
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /Steering validation failed/i);
	assert.equal(f.aborts, 1);
	assert.equal(f.shutdowns, 1);
	const failed = JSON.parse(readFileSync(join(f.root, `${f.config.instance_id}.error.json`), "utf8"));
	assert.match(failed.error, /Steering validation failed/i);
});

test("startup steering lock timeout skips the claim, starts polling, and leaves bootstrap_complete guard active", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = workerFixture(t, { token: "tok-startuplock", instance_id: "a1-build", attempt_id: "a1-build.1" }, undefined, { steeringLockWaitMs: 50 });
	await f.start();
	const startupNote = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: f.config.instance_id, text: "Startup note picked up later",
	});

	const locker = spawn("sleep", ["30"], { stdio: "ignore" });
	t.after(() => { try { locker.kill("SIGKILL"); } catch {} });
	assert.ok(locker.pid && locker.pid > 0);
	const lockPath = `${join(f.root, "steering")}.lock`;
	atomicJson(lockPath, {
		pid: locker.pid,
		start_time: processStartTime(locker.pid),
		instance: "external-startup-lock-holder",
		acquired_at: Date.now(),
		id: "test-startup-lock",
	});

	const turn = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.ok(turn?.systemPrompt, "a startup lock timeout must not fail the attempt");
	assert.equal(f.aborts, 0);
	assert.equal(existsSync(join(f.root, `${f.config.instance_id}.error.json`)), false);
	assert.equal(steering.readSteeringRecords(f.root).claims.has(startupNote.note_id), false);

	// The completion guard can claim and present the still-pending startup note before the first poll tick.
	rmSync(lockPath, { force: true });
	const blocked = await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Attempt complete" },
	});
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /Startup note picked up later/);
	assert.equal(steering.readSteeringRecords(f.root).claims.get(startupNote.note_id)?.delivery_mode, "complete_guard");

	// The timer was started despite the startup claim timeout and can pick up a later note.
	const polledNote = steering.createSteeringNoteRecord({
		sessionDir: f.root, taskId: f.config.task_id, runToken: f.config.token,
		nodeId: "build", instanceId: f.config.instance_id, text: "Polling started after timeout",
	});
	t.mock.timers.tick(500);
	assert.equal(f.sentMessages.length, 1);
	assert.match(f.sentMessages[0]!.message.content, /Polling started after timeout/);
	assert.equal(steering.readSteeringRecords(f.root).claims.get(polledNote.note_id)?.delivery_mode, "steer");
});

test("follower worker before_agent_start accepts bootstrap-steering-note without requiring handoff digest or mutating systemPrompt", async t => {
	const w = workerFixture(t, {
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
	atomicJson(readyPath(w.root, "a1-build"), {
		version: 2, direction_incarnation: "inc-b", task_id: w.config.task_id, token: w.config.token,
		instance_id: "a1-build", pid: process.pid, session_id: "build-sess", name: "a1-build",
		endpoint: "/tmp/build.sock", model: "provider/model",
	});
	atomicJson(taskInputPath(w.root, "a2-review"), buildTaskInputRecord({
		identity: { run_id: w.config.task_id, node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1", instance_id: "a2-review" },
		brief: { task: "Build and review", acceptance_criteria: [], constraints: [] },
		assignment: { node_id: "review", persona_name: "reviewer", sub_task: "Review carefully.", acceptance_criteria: [], constraints: [], required_checks: [], read_paths: [], write_paths: [] },
		roster: [],
	}));
	const predComp = completionRecord({
		version: 2, task_id: w.config.task_id, node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build", instance_id: "a1-build",
	} as WorkerConfig, {
		agent_name: "implementer", node_id: "build", status: "success",
		summary: "Built it", detail: "All good",
	}, "sent", new Date().toISOString());
	const predFile = resultPath(w.root, "a1-build");
	atomicJson(predFile, predComp);
	const offer = offerHandoff({
		...w.config, instance_id: "a1-build", node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build", successor: "a2-review",
	}, predComp, predFile);
	markHandoffQueued(w.config, offer);

	await w.start();
	await w.hooks.get("before_agent_start")!({
		systemPrompt: "BASE_PROMPT",
		messageType: "custom",
		message: {
			customType: "coms-inbound",
			details: { sender_session: "build-sess" },
			content: `bootstrap-handoff:${w.config.token}:a1-build ${offer.handoff_id} ${inputDigest(predComp.result)}`,
		},
	});

	const steerNote = steering.createSteeringNoteRecord({
		sessionDir: w.root, taskId: w.config.task_id, runToken: w.config.token,
		nodeId: "review", instanceId: "a2-review", text: "Focus on edge cases",
	});
	// Handoff/startup admission check passes when customType is "bootstrap-steering-note" (must not reject missing handoff digest).
	const res = await w.hooks.get("before_agent_start")!({
		systemPrompt: "BASE_PROMPT",
		messageType: "custom",
		message: {
			customType: "bootstrap-steering-note",
			details: { note_ids: [steerNote.note_id] },
			content: `Steering note: Focus on edge cases`,
		},
	});
	assert.match(res.systemPrompt, /^BASE_PROMPT/);
	assert.doesNotMatch(res.systemPrompt, /Focus on edge cases/);
	assert.equal(w.aborts, 0);
	assert.equal(await w.hooks.get("tool_call")!({ toolName: "read" }), undefined);
});

test("attemptTerminatedOrSettled stops claiming once attempt resultPath exists alone without blocking next attempt", t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-steering-resultpath-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionDir = join(root, "session");
	mkdirSync(sessionDir, { recursive: true });

	const n1 = steering.createSteeringNoteRecord({
		sessionDir, taskId: "task-rp", runToken: "tok-rp",
		nodeId: "build", instanceId: "a1-build", text: "Late note for attempt 1",
	});
	// Write ONLY resultPath for a1-build.1 (no outcomeClaimPath, dispositionPath, or cancelPath).
	atomicJson(resultPath(sessionDir, "a1-build.1"), {
		attempt_id: "a1-build.1",
		instance_id: "a1-build",
		node_id: "build",
		token: "tok-rp",
		result: { status: "success", summary: "Done", detail: "Finished attempt 1" },
		created_at: new Date().toISOString(),
	});

	assert.equal(steering.hasPendingSteeringNotesForAttempt({
		sessionDir, taskId: "task-rp", runToken: "tok-rp",
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.1", recordKey: "a1-build.1",
	}), false, "existing resultPath for a1-build.1 must mark attempt settled");

	const claimed1 = steering.claimPendingSteeringNotes({
		sessionDir, taskId: "task-rp", runToken: "tok-rp",
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.1", recordKey: "a1-build.1",
		deliveryMode: "complete_guard",
	});
	assert.deepEqual(claimed1, []);
	assert.equal(steering.readSteeringRecords(sessionDir).claims.has(n1.note_id), false);

	// Attempt 2 (a1-build.2) has no resultPath and still claims the pending note cleanly.
	assert.equal(steering.hasPendingSteeringNotesForAttempt({
		sessionDir, taskId: "task-rp", runToken: "tok-rp",
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.2", recordKey: "a1-build.2",
	}), true);
	const claimed2 = steering.claimPendingSteeringNotes({
		sessionDir, taskId: "task-rp", runToken: "tok-rp",
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.2", recordKey: "a1-build.2",
		deliveryMode: "startup",
	});
	assert.equal(claimed2.length, 1);
	assert.equal(claimed2[0]!.note_id, n1.note_id);
});

test("B1: corrupt cancel.json in finished run does not block /bootsteer, attached run resolves first, and implicit skips warn clearly", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");

	// Finished run (all nodes have results -> outcome.terminal) with corrupt cancel.json.
	const finishedWithCorruptCancel = seedRunManifest(f.store, f.cwd, "finished-corrupt-cancel", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	const finishedNote = steering.createSteeringNoteRecord({
		sessionDir: finishedWithCorruptCancel.session_dir,
		taskId: finishedWithCorruptCancel.task_id,
		runToken: finishedWithCorruptCancel.token,
		nodeId: "build",
		instanceId: "a1-build",
		text: "Finished run note",
	});
	atomicJson(resultPath(finishedWithCorruptCancel.session_dir, "a1-build"), completionRecord({
		version: finishedWithCorruptCancel.version,
		task_id: finishedWithCorruptCancel.task_id,
		instance_id: "a1-build",
		node_id: "build",
		persona_name: "implementer",
		attempt_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
	writeFileSync(join(finishedWithCorruptCancel.session_dir, "cancel.json"), "{corrupt-cancel-json");

	const healthy = seedRunManifest(f.store, f.cwd, "healthy-b1", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});

	// Finished run with corrupt cancel.json is cleanly non-steerable without causing a skipped error.
	const disc = f.service.discoverSteerableRuns(f.cwd);
	assert.deepEqual(disc.runs.map(r => r.task_id), [healthy.task_id]);
	assert.deepEqual(disc.skipped, []);
	assert.equal(f.service.listSteeringNotes(finishedWithCorruptCancel.task_id, { cwd: f.cwd }).find(n => n.note_id === finishedNote.note_id)?.state, "unconsumed");

	// Corrupt active sibling + attached /bootgraph run: attached run resolves first without scanning all runs.
	const corruptSibling = seedRunManifest(f.store, f.cwd, "corrupt-sibling-b1", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	mkdirSync(join(corruptSibling.session_dir, "steering"), { recursive: true });
	writeFileSync(join(corruptSibling.session_dir, "steering", "bad.note.json"), "{corrupt");

	await f.commands.get("bootgraph").handler(healthy.task_id, f.ctx);
	const originalDiscover = BootstrapService.prototype.discoverSteerableRuns;
	let discoverCalls = 0;
	BootstrapService.prototype.discoverSteerableRuns = function (...args: any[]) {
		discoverCalls++;
		return originalDiscover.apply(this, args as any);
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler("build Attached first skips full scan", f.ctx);
		assert.equal(discoverCalls, 0, "attached /bootgraph run must resolve before scanning all runs");
		assert.equal(f.notifications.at(-1)?.[1], "info");
		assert.equal(f.service.listSteeringNotes(healthy.task_id, { cwd: f.cwd }).length, 1);
	} finally {
		BootstrapService.prototype.discoverSteerableRuns = originalDiscover;
	}

	// Completions still work for healthy run and surface a warning for skipped corrupt sibling instead of swallowing.
	await f.hooks.get("session_start")!({}, f.ctx);
	f.notifications.length = 0;
	const comps = (bootsteer.getArgumentCompletions("") ?? []).map((item: any) => item.value);
	assert.ok(comps.includes(healthy.task_id));
	assert.ok(!comps.includes(corruptSibling.task_id));
	assert.ok(f.notifications.some(([msg, level]) => level === "warning" && /corrupt-sibling-b1/.test(msg)));
});

test("S1: dispatcher requires live worker process_state === alive while keeping legitimately waiting nodes steerable and projections intact", async t => {
	const f = setupDispatcherEnv(t);
	const noReady = seedRunManifest(f.store, f.cwd, "no-ready-run", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	rmSync(readyPath(noReady.session_dir, "a1-build"), { force: true });

	const deadWorker = seedRunManifest(f.store, f.cwd, "dead-worker-run", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	atomicJson(readyPath(deadWorker.session_dir, "a1-build"), {
		version: 2, direction_incarnation: "inc-dead", task_id: deadWorker.task_id, token: deadWorker.token,
		instance_id: "a1-build", pid: 999_991, session_id: "s-dead", name: "a1-build", endpoint: "/tmp/s-dead",
		model: "provider/model", steering: 1,
	});

	const chainRun = seedRunManifest(f.store, f.cwd, "live-waiting-chain", {
		topology: "chain",
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer", successor: "a2-review" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer", predecessor: "a1-build" },
		],
	});

	assert.deepEqual(f.service.listSteerableNodes(noReady.task_id, f.cwd), []);
	assert.throws(() => f.service.addSteeringNote(noReady.task_id, "build", "Should fail", f.cwd), /no live worker/i);
	assert.deepEqual(f.service.listSteerableNodes(deadWorker.task_id, f.cwd), []);
	assert.throws(() => f.service.addSteeringNote(deadWorker.task_id, "build", "Should fail", f.cwd), /exited|needs_attention|error/i);

	assert.deepEqual(f.service.listSteerableRuns(f.cwd).map(r => r.task_id), [chainRun.task_id]);
	const waitingNodes = f.service.listSteerableNodes(chainRun.task_id, f.cwd);
	assert.deepEqual(waitingNodes.map(n => [n.node_id, n.state]), [["build", "waiting"], ["review", "waiting"]]);
	const waitingNote = f.service.addSteeringNote(chainRun.task_id, "review", "Steer downstream waiting node", f.cwd);
	assert.equal(waitingNote.target_mode, "waiting");

	// Pure projection (viewer/report) leaves nodes without process_state as pending while run is active.
	const preCreated = steering.createSteeringNoteRecord({
		sessionDir: noReady.session_dir, taskId: noReady.task_id, runToken: noReady.token,
		nodeId: "build", instanceId: "a1-build", text: "Projected pending without process_state",
	});
	const status = f.service.status(noReady.task_id, f.cwd);
	assert.equal(status.steering?.available, true);
	assert.equal(status.steering?.notes.find(n => n.note_id === preCreated.note_id)?.state, "pending");
});

test("S2: bootsteerCompletions returns null past 2 tokens, caches per-run nodes/notes, and pre-filters 200 historical runs", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const active = seedRunManifest(f.store, f.cwd, "perf-active");
	const note = f.service.addSteeringNote(active.task_id, "build", "Pending", f.cwd);
	await f.hooks.get("session_start")!({}, f.ctx);

	let discoverCalls = 0;
	let nodeCalls = 0;
	let noteCalls = 0;
	const origDiscover = BootstrapService.prototype.discoverSteerableRuns;
	const origNodes = BootstrapService.prototype.listSteerableNodes;
	const origNotes = BootstrapService.prototype.listSteeringNotes;
	BootstrapService.prototype.discoverSteerableRuns = function (...args: any[]) { discoverCalls++; return origDiscover.apply(this, args as any); };
	BootstrapService.prototype.listSteerableNodes = function (...args: any[]) { nodeCalls++; return origNodes.apply(this, args as any); };
	BootstrapService.prototype.listSteeringNotes = function (...args: any[]) { noteCalls++; return origNotes.apply(this, args as any); };
	try {
		// Past 2 tokens must return null immediately without calling discovery.
		assert.equal(bootsteer.getArgumentCompletions(`${active.task_id} build `), null);
		assert.equal(bootsteer.getArgumentCompletions(`${active.task_id} build hello`), null);
		assert.equal(bootsteer.getArgumentCompletions(`build my instruction`), null);
		assert.equal(bootsteer.getArgumentCompletions(`cancel ${active.task_id} ${note.note_id} `), null);
		assert.equal(bootsteer.getArgumentCompletions(`list ${active.task_id} build `), null);
		assert.equal(discoverCalls, 0);
		assert.equal(nodeCalls, 0);
		assert.equal(noteCalls, 0);

		// Within TTL, per-run node and note lists are cached after first fetch.
		const runItems1 = bootsteer.getArgumentCompletions(`${active.task_id} `);
		const nodesAfterFirst = nodeCalls;
		const runItems2 = bootsteer.getArgumentCompletions(`${active.task_id} b`);
		assert.ok((runItems1 ?? []).some((item: any) => item.value === `${active.task_id} build`));
		assert.ok((runItems2 ?? []).some((item: any) => item.value === `${active.task_id} build`));
		assert.equal(discoverCalls, 1);
		assert.equal(nodeCalls, nodesAfterFirst, "node list must be cached across keystrokes within TTL");

		const cancelItems1 = bootsteer.getArgumentCompletions(`cancel ${active.task_id} `);
		const notesAfterFirst = noteCalls;
		const cancelItems2 = bootsteer.getArgumentCompletions(`cancel ${active.task_id} sn-`);
		assert.ok((cancelItems1 ?? []).some((item: any) => item.value === `cancel ${active.task_id} ${note.note_id}`));
		assert.ok((cancelItems2 ?? []).some((item: any) => item.value === `cancel ${active.task_id} ${note.note_id}`));
		assert.equal(notesAfterFirst, 1);
		assert.equal(noteCalls, 1, "note list must be cached across keystrokes within TTL");
	} finally {
		BootstrapService.prototype.discoverSteerableRuns = origDiscover;
		BootstrapService.prototype.listSteerableNodes = origNodes;
		BootstrapService.prototype.listSteeringNotes = origNotes;
	}

	// 200 historical runs pre-filter: status() must only run for the active candidate, not the 200 historical runs.
	for (let i = 0; i < 200; i++) {
		const hist = seedRunManifest(f.store, f.cwd, `hist-run-${i}`);
		if (i % 2 === 0) {
			rmSync(readyPath(hist.session_dir, "a1-build"), { force: true });
		} else {
			atomicJson(resultPath(hist.session_dir, "a1-build"), completionRecord({
				version: hist.version, task_id: hist.task_id, instance_id: "a1-build",
				node_id: "build", persona_name: "implementer", attempt_id: "a1-build",
			} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
		}
	}
	let statusCalls = 0;
	const origStatus = f.service.status.bind(f.service);
	(f.service as any).status = (...args: any[]) => { statusCalls++; return origStatus(...args); };
	try {
		const t0 = Date.now();
		const { runs } = f.service.discoverSteerableRuns(f.cwd);
		const elapsed = Date.now() - t0;
		assert.deepEqual(runs.map(r => r.task_id), [active.task_id]);
		assert.equal(statusCalls, 1, "pre-filter must avoid calling status() on 200 historical runs");
		assert.ok(elapsed < 500, `200 historical runs discovery took ${elapsed}ms (expected < 500ms)`);
	} finally {
		(f.service as any).status = origStatus;
	}
});

test("S3: workers record steering: 1, older ready records remain readable, /bootsteer refuses nodes lacking capability, and foreign unknown fields/versions do not abort worker", async t => {
	// 1. Worker writes steering: 1 on startup; parseWorkerReady accepts older ready records without steering field.
	const w = workerFixture(t, { token: "tok-cap1", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await w.start();
	const writtenReady = parseWorkerReady(JSON.parse(readFileSync(readyPath(w.root, "a1-build"), "utf8")));
	assert.equal(writtenReady.steering, 1);
	const legacyReadyV1 = parseWorkerReady({
		version: 1, task_id: "r1", token: "t1", instance_id: "a1-build", session_id: "s1", pid: process.pid,
	});
	assert.equal(legacyReadyV1.steering, undefined);

	// 2. /bootsteer refuses nodes whose ready record lacks steering capability.
	const f = setupDispatcherEnv(t);
	const legacyRun = seedRunManifest(f.store, f.cwd, "legacy-worker-run", {
		nodes: [
			{ node_id: "legacy", instance_id: "a1-legacy", persona_name: "implementer" },
			{ node_id: "modern", instance_id: "a2-modern", persona_name: "reviewer" },
		],
	});
	atomicJson(readyPath(legacyRun.session_dir, "a1-legacy"), {
		version: 1, task_id: legacyRun.task_id, token: legacyRun.token,
		instance_id: "a1-legacy", pid: process.pid, session_id: "s-leg", name: "a1-legacy", endpoint: "/tmp/leg", model: "provider/model",
	});
	assert.deepEqual(f.service.listSteerableNodes(legacyRun.task_id, f.cwd).map(n => n.node_id), ["modern"]);
	assert.throws(() => f.service.addSteeringNote(legacyRun.task_id, "legacy", "Should refuse", f.cwd), /steering capability/i);

	// 3. Unknown fields/versions in records belonging to OTHER nodes do not abort a worker's attempt.
	const w2 = workerFixture(t, { token: "tok-foreign-schema", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await w2.start();
	const ownNote = steering.createSteeringNoteRecord({
		sessionDir: w2.root, taskId: w2.config.task_id, runToken: w2.config.token,
		nodeId: "build", instanceId: "a1-build", text: "Own v1 note still delivered",
	});
	mkdirSync(join(w2.root, "steering"), { recursive: true });
	atomicJson(join(w2.root, "steering", "sn-9001-v2.note.json"), {
		version: 2, note_id: "sn-9001-v2", seq: 9001, task_id: w2.config.task_id, run_token: w2.config.token,
		node_id: "review", instance_id: "a2-review", created_at: new Date().toISOString(), author: "human",
		text: "Future note for another node", future_flag: true,
	});
	atomicJson(join(w2.root, "steering", "sn-9001-v2.cancel.json"), {
		version: 2, note_id: "sn-9001-v2", task_id: w2.config.task_id, run_token: w2.config.token,
		cancelled_at: new Date().toISOString(), cancelled_by: "human", reason: "typo",
	});
	atomicJson(join(w2.root, "steering", "sn-9002-extra.note.json"), {
		version: 1, note_id: "sn-9002-extra", seq: 9002, task_id: w2.config.task_id, run_token: w2.config.token,
		node_id: "review", instance_id: "a2-review", created_at: new Date().toISOString(), author: "human",
		text: "Extra field note", extra_metadata: { source: "ui" },
	});
	atomicJson(join(w2.root, "steering", "sn-9002-extra.claim.json"), {
		version: 2, note_id: "sn-9002-extra", task_id: w2.config.task_id, run_token: w2.config.token,
		node_id: "review", instance_id: "a2-review", attempt_id: "a2-review.1",
		claimed_at: new Date().toISOString(), delivery_mode: "future_mode",
	});
	const turn = await w2.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.match(turn?.message?.content ?? "", /Own v1 note still delivered/);
	assert.equal(w2.aborts, 0);
	assert.equal(steering.readSteeringRecords(w2.root, {
		task_id: w2.config.task_id, run_token: w2.config.token, node_id: "build", instance_id: "a1-build",
	}).claims.has(ownNote.note_id), true);

	// Unknown field in a record belonging to THIS node still fails closed.
	atomicJson(join(w2.root, "steering", "sn-9003-ownbad.note.json"), {
		version: 1, note_id: "sn-9003-ownbad", seq: 9003, task_id: w2.config.task_id, run_token: w2.config.token,
		node_id: "build", instance_id: "a1-build", created_at: new Date().toISOString(), author: "human",
		text: "Bad own note", unexpected_field: 1,
	});
	const blocked = await w2.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	});
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /Steering validation failed/i);
	assert.equal(w2.aborts, 1);
});

test("S4: post-write avoids listSteerableNodes, parked hint mentions revision, failed add echoes typed text, and concurrent finish warns", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const reviewPlan = {
		max_total_attempts: 4, max_total_attempts_source: "request" as const, node_count: 2,
		loops: [{
			target: "a1-build", reviewer: "a2-review", members: ["a1-build", "a2-review"],
			field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build",
			max_revisions: 2, on_exhausted: "needs_attention" as const,
		}],
	};
	const run = seedRunManifest(f.store, f.cwd, "s4-run", {
		topology: "chain",
		reviewPlan,
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer", successor: "a2-review" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer", predecessor: "a1-build" },
		],
	});
	// Make build Parked: completed attempt 1 inside an unfinalized loop.
	atomicJson(resultPath(run.session_dir, "a1-build.1"), completionRecord({
		version: 5, review_plan: reviewPlan, task_id: run.task_id, node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build.1", instance_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Built", detail: "Ok" }, "sent", new Date().toISOString()));

	let listNodesCallsAfterAdd = 0;
	let addEntered = false;
	const origListNodes = BootstrapService.prototype.listSteerableNodes;
	const origAddNote = BootstrapService.prototype.addSteeringNote;
	BootstrapService.prototype.addSteeringNote = function (...args: any[]) { addEntered = true; return origAddNote.apply(this, args as any); };
	BootstrapService.prototype.listSteerableNodes = function (...args: any[]) {
		if (addEntered) listNodesCallsAfterAdd++;
		return origListNodes.apply(this, args as any);
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler(`${run.task_id} build Focus on edge cases`, f.ctx);
		assert.equal(listNodesCallsAfterAdd, 0, "post-write notification must not re-scan listSteerableNodes");
		assert.equal(f.notifications.at(-1)?.[1], "info");
		assert.match(f.notifications.at(-1)?.[0] ?? "", /delivered only if a revision happens/i);
	} finally {
		BootstrapService.prototype.listSteerableNodes = origListNodes;
		BootstrapService.prototype.addSteeringNote = origAddNote;
	}

	// Failed inline add echoes typed text back.
	f.notifications.length = 0;
	await bootsteer.handler(`${run.task_id} build ${"x".repeat(2005)}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /2,000-character limit/);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /x{50,}/, "failed inline add must echo typed text back");

	// Failed guided add echoes typed text back.
	const nonLoop = seedRunManifest(f.store, f.cwd, "s4-guided-echo", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	await f.commands.get("bootgraph").handler(nonLoop.task_id, f.ctx);
	f.selectResponses.push(
		"A node — 1 node (1 eligible)",
		"build — implementer — waiting — pending: 0, consumed: 0",
	);
	const guidedTyped = "My carefully composed multi-line guidance\nSecond line";
	f.editorResponses.push(guidedTyped);
	const origEditor = f.ctx.ui.editor;
	f.ctx.ui.editor = async () => {
		// Node completes while the human is typing in the guided editor.
		const text = f.editorResponses.shift();
		atomicJson(resultPath(nonLoop.session_dir, "a1-build"), completionRecord({
			version: nonLoop.version, task_id: nonLoop.task_id, instance_id: "a1-build",
			node_id: "build", persona_name: "implementer", attempt_id: "a1-build",
		} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
		return text;
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler("", f.ctx);
		assert.equal(f.notifications.at(-1)?.[1], "error");
		assert.match(f.notifications.at(-1)?.[0] ?? "", /My carefully composed multi-line guidance/);
		assert.match(f.notifications.at(-1)?.[0] ?? "", /Second line/);
	} finally {
		f.ctx.ui.editor = origEditor;
	}

	// Concurrent finish between pre-write eligibility check and post-write check: warn instead of claiming "queued for next attempt".
	const raceRun = seedRunManifest(f.store, f.cwd, "s4-concurrent-finish", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	await f.commands.get("bootgraph").handler(raceRun.task_id, f.ctx);
	const origStatus = BootstrapService.prototype.status;
	let statusCount = 0;
	BootstrapService.prototype.status = function (taskId: string, cwd?: string) {
		if (taskId === raceRun.task_id) {
			statusCount++;
			if (statusCount === 3) {
				atomicJson(resultPath(raceRun.session_dir, "a1-build"), completionRecord({
					version: raceRun.version, task_id: raceRun.task_id, instance_id: "a1-build",
					node_id: "build", persona_name: "implementer", attempt_id: "a1-build",
				} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
			}
		}
		return origStatus.call(this, taskId, cwd);
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler(`${raceRun.task_id} build Concurrent finish note`, f.ctx);
		assert.equal(f.notifications.at(-1)?.[1], "warning");
		assert.match(f.notifications.at(-1)?.[0] ?? "", /finished concurrently.*unconsumed/i);
		assert.doesNotMatch(f.notifications.at(-1)?.[0] ?? "", /queued for next attempt/i);
	} finally {
		BootstrapService.prototype.status = origStatus;
	}
});

test("F1/F2/F7: stray files in steering/ do not fail startup or complete_guard, 200-note cap enforces limit, and recordFailure clears unseen sidecar", async t => {
	// F1: stray non-record files do not fail worker startup claim or bootstrap_complete guard.
	const w = workerFixture(t, { token: "tok-f1", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await w.start();
	const sDir = join(w.root, "steering");
	mkdirSync(sDir, { recursive: true });
	writeFileSync(join(sDir, "stray.txt"), "human notes");
	writeFileSync(join(sDir, ".sn-0001.note.json.swp"), "vim swap");
	writeFileSync(join(sDir, "sn-0001.note.json~"), "emacs backup");
	writeFileSync(join(sDir, "sn-0001.note.json.bak"), "backup");
	writeFileSync(join(sDir, ".DS_Store"), "mac");
	writeFileSync(join(sDir, "readme.json"), "{not-a-steering-record");

	const startupNote = steering.createSteeringNoteRecord({
		sessionDir: w.root, taskId: w.config.task_id, runToken: w.config.token,
		nodeId: "build", instanceId: w.config.instance_id, text: "Startup survives stray files",
	});
	const turn = await w.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	assert.match(turn?.message?.content ?? "", /Startup survives stray files/);
	assert.equal(w.aborts, 0);

	const lateNote = steering.createSteeringNoteRecord({
		sessionDir: w.root, taskId: w.config.task_id, runToken: w.config.token,
		nodeId: "build", instanceId: w.config.instance_id, text: "Guard survives stray files",
	});
	const blocked = await w.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	});
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /Guard survives stray files/);
	assert.equal(w.aborts, 0);
	assert.equal(steering.readSteeringRecords(w.root).claims.get(startupNote.note_id)?.delivery_mode, "startup");
	assert.equal(steering.readSteeringRecords(w.root).claims.get(lateNote.note_id)?.delivery_mode, "complete_guard");

	// F2: 200-note cap per run enforced cleanly at add time.
	const capRoot = mkdtempSync(join(tmpdir(), "bootstrap-steering-run-cap-"));
	t.after(() => rmSync(capRoot, { recursive: true, force: true }));
	for (let i = 0; i < steering.STEERING_MAX_NOTES_PER_RUN; i++) {
		steering.createSteeringNoteRecord({
			sessionDir: capRoot, taskId: "run-max-cap", runToken: "tok-cap",
			nodeId: "build", instanceId: "a1-build", text: `Cap note ${i + 1}`,
		});
	}
	assert.throws(
		() => steering.createSteeringNoteRecord({
			sessionDir: capRoot, taskId: "run-max-cap", runToken: "tok-cap",
			nodeId: "build", instanceId: "a1-build", text: "Note 201",
		}),
		/limit reached.*200/i,
	);

	// F7: recordFailure / failClosedCancelError clears the unseen-steer sidecar.
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const wFail = workerFixture(t, { token: "tok-f7-clear", instance_id: "a1-build", attempt_id: "a1-build.1" });
	await wFail.start();
	await wFail.hooks.get("before_agent_start")!({ systemPrompt: "BASE_PROMPT" });
	steering.createSteeringNoteRecord({
		sessionDir: wFail.root, taskId: wFail.config.task_id, runToken: wFail.config.token,
		nodeId: "build", instanceId: wFail.config.instance_id, text: "Unseen before failClosedCancelError",
	});
	t.mock.timers.tick(500);
	const sidecar = join(wFail.root, `${wFail.config.instance_id}.unseen-steer.json`);
	assert.equal(existsSync(sidecar), true, "unseen-steer sidecar must exist after poll claim");
	writeFileSync(join(wFail.root, "cancel.json"), "{corrupt-cancel");
	const blockedByCancel = await wFail.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "Done", detail: "Ok" },
	});
	assert.equal(blockedByCancel?.block, true);
	assert.equal(existsSync(sidecar), false, "failClosedCancelError/recordFailure must clear unseen-steer sidecar");
});

test("F3: factory inspect fallback steering projection marks finished nodes unconsumed instead of pending", async t => {
	const f = serviceFixture(t, ["builder", "deployer"]);
	const statePath = join(f.root, "factories.sqlite");
	const ops = factoryOperations(statePath, f.service);
	const fac = ops({
		action: "publish",
		name: "f3-fallback-unconsumed",
		draft: {
			project_cwd: f.cwd,
			topology: "graph",
			task: "Check fallback projection",
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "Build" },
				{ node_id: "deploy", persona: "deployer", sub_task: "Deploy", depends_on: ["build"] },
			],
		},
		sessionModel: { provider: "test", id: "model", thinkingLevel: "medium" },
	});
	const authority = createManagerAuthority({ pi_session_id: "f3-session" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "f3-ref", brief: "Brief" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority });

	const buildEntry = launched.manifest.pane_manifest.find(e => e.node_id === "build")!;
	const deployEntry = launched.manifest.pane_manifest.find(e => e.node_id === "deploy")!;
	const unconsumedOnBuild = steering.createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir, taskId: launched.task_id, runToken: launched.manifest.token,
		nodeId: "build", instanceId: buildEntry.instance_id, text: "Late note for finished build",
	});
	const pendingOnDeploy = steering.createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir, taskId: launched.task_id, runToken: launched.manifest.token,
		nodeId: "deploy", instanceId: deployEntry.instance_id, text: "Pending note for deploy",
	});
	// Finish build (non-loop) while deploy is still active -> run is not settled yet.
	const buildCfg = JSON.parse(readFileSync(join(launched.manifest.session_dir, `${buildEntry.instance_id}.config.json`), "utf8")) as WorkerConfig;
	atomicJson(
		resultPath(launched.manifest.session_dir, buildEntry.instance_id),
		completionRecord(buildCfg, { agent_name: "builder", node_id: "build", status: "success", summary: "Done", detail: "Ok" }, "sent", new Date().toISOString()),
	);

	// Force the readSteeringProjectionForAttempt fallback by calling factoryOperations with a read-only service stub lacking status().
	const statusOnlyFallback = factoryOperations(statePath, {
		store: f.service.store,
		getEnvironment: () => f.service.getEnvironment(),
	} as unknown as BootstrapService);
	const inspected = statusOnlyFallback({ action: "inspect", factory_id: fac.factory_id });
	const steeringRun = inspected.steering_runs?.find((r: any) => r.task_id === launched.task_id);
	assert.ok(steeringRun?.steering.available);
	const byId = new Map(steeringRun.steering.notes.map((n: any) => [n.note_id, n]));
	assert.equal((byId.get(unconsumedOnBuild.note_id) as any)?.state, "unconsumed", "finished node must project unconsumed, not pending");
	assert.equal((byId.get(pendingOnDeploy.note_id) as any)?.state, "pending", "active sibling must stay pending");
});

test("F4: /bootsteer list and cancel handle stale runs in every status without raw ENOENT, check project path, and keep calm info for cleaned finished runs", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");

	for (const [taskId, status, phase] of [
		["stale-launching", "launching", "creating"],
		["stale-applying", "applied", "applying"],
		["stale-error", "error", "failed"],
	] as const) {
		const m = seedRunManifest(f.store, f.cwd, taskId, { status, phase });
		rmSync(m.session_dir, { recursive: true, force: true });

		for (const cmd of [`${taskId} build Hi`, `list ${taskId}`, `cancel ${taskId}`, `cancel ${taskId} sn-0001`]) {
			f.notifications.length = 0;
			await bootsteer.handler(cmd, f.ctx);
			const msg = f.notifications.at(-1)?.[0] ?? "";
			assert.equal(f.notifications.at(-1)?.[1], "error", `${cmd} -> ${msg}`);
			assert.match(msg, /session folder no longer exists/i, cmd);
			assert.doesNotMatch(msg, /ENOENT/i, cmd);
		}
	}

	// Finished cleaned run with deleted session files keeps a calm info message on /bootsteer list.
	const cleaned = seedRunManifest(f.store, f.cwd, "finished-cleaned-f4", { status: "cleaned", phase: "cleaned", sessionDirRemoved: true });
	rmSync(cleaned.session_dir, { recursive: true, force: true });
	f.notifications.length = 0;
	await bootsteer.handler(`list ${cleaned.task_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Session files were removed for finished run/i);

	// Stale run from another project with deleted session dir must not hijack implicit/inline routing in current project.
	const otherDir = join(f.root, "other-project-f4");
	mkdirSync(otherDir, { recursive: true });
	const foreignStale = seedRunManifest(f.store, otherDir, "build", { status: "applied", phase: "released", sessionDirRemoved: true });
	rmSync(foreignStale.session_dir, { recursive: true, force: true });
	const activeLocal = seedRunManifest(f.store, f.cwd, "local-active-f4", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	f.notifications.length = 0;
	await bootsteer.handler("build Should target local active run", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	assert.equal(f.service.listSteeringNotes(activeLocal.task_id, { cwd: f.cwd }).length, 1);
});

test("S5/S6: lived-in index fixture supports every /bootsteer form, completions, cancel preview scrubbing, and cancel-vs-claim exclusivity", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");

	// 1. Stale applied/released run with deleted session dir
	const stale = seedRunManifest(f.store, f.cwd, "lived-stale-applied", { status: "applied", phase: "released" });
	rmSync(stale.session_dir, { recursive: true, force: true });

	// 2. Cleaned runs (with & without session_dir_removed)
	const cleanedRemoved = seedRunManifest(f.store, f.cwd, "lived-cleaned-removed", { status: "cleaned", phase: "cleaned", sessionDirRemoved: true });
	rmSync(cleanedRemoved.session_dir, { recursive: true, force: true });
	seedRunManifest(f.store, f.cwd, "lived-cleaned-kept", { status: "cleaned", phase: "cleaned" });

	// 3. Another project's run
	const otherProj = join(f.root, "lived-other-project");
	mkdirSync(otherProj, { recursive: true });
	seedRunManifest(f.store, otherProj, "lived-foreign-active");

	// 4. v3 (graph without join) & v4 (graph with join) manifests
	const v3Run = seedRunManifest(f.store, f.cwd, "lived-v3-graph", {
		topology: "graph",
		nodes: [
			{ node_id: "plan", instance_id: "a1-plan", persona_name: "planner", successor: "a2-build" },
			{ node_id: "build", instance_id: "a2-build", persona_name: "implementer", inbound_edges: ["a1-plan"] },
		],
	});
	assert.equal(v3Run.version, 3);
	const v4SessionDir = join(f.cwd, ".pi", "agent-sessions", "lived-v4-join");
	mkdirSync(v4SessionDir, { recursive: true });
	const nowIso = new Date().toISOString();
	const v4Manifest: BootstrapManifest = {
		version: 4,
		task_id: "lived-v4-join",
		task: "v4 join graph",
		topology: "graph",
		project_cwd: f.cwd,
		session_dir: v4SessionDir,
		workspace_id: "ws-1",
		coms_project: "boot-lived-v4-join",
		status: "applied",
		phase: "released",
		created_at: nowIso,
		updated_at: nowIso,
		token: "tok-v4",
		pane_manifest: [
			{ kind: "agent", node_id: "left", persona_name: "implementer", instance_id: "a1-left", attempt_id: "a1-left", expected_coms_name: "a1-left", expected_model: "p/m", label: "lived-v4-join:a1-left", status: "released" },
			{ kind: "agent", node_id: "right", persona_name: "implementer", instance_id: "a2-right", attempt_id: "a2-right", expected_coms_name: "a2-right", expected_model: "p/m", label: "lived-v4-join:a2-right", status: "released" },
			{ kind: "agent", node_id: "joiner", persona_name: "reviewer", instance_id: "a3-joiner", attempt_id: "a3-joiner", expected_coms_name: "a3-joiner", expected_model: "p/m", label: "lived-v4-join:a3-joiner", inbound_edges: ["a1-left", "a2-right"], status: "released" },
		],
	};
	f.store.save(v4Manifest);
	atomicJson(join(v4SessionDir, "release.json"), { task_id: v4Manifest.task_id, token: v4Manifest.token });
	for (const e of v4Manifest.pane_manifest) {
		atomicJson(readyPath(v4SessionDir, e.instance_id), {
			version: 2, direction_incarnation: `inc-${e.instance_id}`, task_id: v4Manifest.task_id, token: v4Manifest.token,
			instance_id: e.instance_id, pid: process.pid, session_id: `s-${e.instance_id}`, name: e.instance_id, endpoint: `/tmp/${e.instance_id}`, model: "p/m", steering: 1,
		});
	}

	// 5. Empty session dir
	mkdirSync(join(f.cwd, ".pi", "agent-sessions", "lived-empty-dir"), { recursive: true });

	// 6. Corrupt cancel.json in a finished run
	const finishedBadCancel = seedRunManifest(f.store, f.cwd, "lived-finished-bad-cancel");
	atomicJson(resultPath(finishedBadCancel.session_dir, "a1-build"), completionRecord({
		version: finishedBadCancel.version, task_id: finishedBadCancel.task_id, instance_id: "a1-build",
		node_id: "build", persona_name: "implementer", attempt_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Done", detail: "Ok" }, "not_required", nowIso));
	writeFileSync(join(finishedBadCancel.session_dir, "cancel.json"), "{broken-cancel");

	// 7. Stray files in steering/ of active v3Run
	mkdirSync(join(v3Run.session_dir, "steering"), { recursive: true });
	writeFileSync(join(v3Run.session_dir, "steering", "notes.txt"), "stray");
	writeFileSync(join(v3Run.session_dir, "steering", ".sn-0001.note.json.swp"), "swap");

	await f.hooks.get("session_start")!({}, f.ctx);

	// Argument completions against the lived-in index
	const vals = (p: string) => (bootsteer.getArgumentCompletions(p) ?? []).map((x: any) => x.value);
	const rootComps = vals("");
	assert.ok(rootComps.includes("lived-v3-graph"));
	assert.ok(rootComps.includes("lived-v4-join"));
	assert.ok(!rootComps.includes("lived-stale-applied"));
	assert.ok(!rootComps.includes("lived-cleaned-removed"));
	assert.ok(!rootComps.includes("lived-foreign-active"));
	assert.ok(!rootComps.includes("lived-finished-bad-cancel"));
	assert.ok(vals("lived-v4-join ").includes("lived-v4-join joiner"));
	assert.equal(bootsteer.getArgumentCompletions("lived-v4-join joiner "), null);

	// Explicit inline add + attach v3Run for defaulted forms
	await bootsteer.handler("lived-v3-graph build Inline v3 note", f.ctx);
	await f.commands.get("bootgraph").handler("lived-v3-graph", f.ctx);
	await bootsteer.handler("plan Defaulted inline v3 note", f.ctx);

	// Guided flow on attached v3Run
	f.selectResponses.push(
		"A node — 1 node (2 eligible)",
		"build — implementer — waiting — pending: 1, consumed: 0",
	);
	f.editorResponses.push("Guided v3 note");
	await bootsteer.handler("", f.ctx);

	// List forms
	f.notifications.length = 0;
	await bootsteer.handler("list", f.ctx);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Inline v3 note/);
	await bootsteer.handler("list lived-v3-graph plan", f.ctx);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Defaulted inline v3 note/);
	assert.doesNotMatch(f.notifications.at(-1)?.[0] ?? "", /Inline v3 note/);
	await bootsteer.handler(`list ${cleanedRemoved.task_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "info");
	await bootsteer.handler(`list ${stale.task_id}`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.doesNotMatch(f.notifications.at(-1)?.[0] ?? "", /ENOENT/);

	// Cancel preview scrubbing: private path and oversized text are scrubbed & bounded in picker choices
	const secretNote = f.service.addSteeringNote(
		"lived-v3-graph",
		"build",
		`Inspect ${f.cwd}/secrets/api-key.txt ${"z".repeat(300)}`,
		f.cwd,
	);
	const seenChoices: string[][] = [];
	const origSelect = f.ctx.ui.select;
	f.ctx.ui.select = async (_title: string, choices: string[]) => {
		seenChoices.push(choices);
		return choices.find(c => c.startsWith(secretNote.note_id));
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler("cancel lived-v3-graph", f.ctx);
		assert.equal(f.notifications.at(-1)?.[1], "info");
		assert.match(f.notifications.at(-1)?.[0] ?? "", new RegExp(`Cancelled steering note ${secretNote.note_id}`));
		const secretChoice = seenChoices[0]?.find(c => c.startsWith(secretNote.note_id)) ?? "";
		assert.doesNotMatch(secretChoice, /secrets\/api-key\.txt/);
		assert.match(secretChoice, /\[redacted-path\]/);
		assert.ok(secretChoice.length < 320);
	} finally {
		f.ctx.ui.select = origSelect;
	}

	// Cancel-vs-claim edge cases & exclusivity
	const v3Notes = f.service.listSteeringNotes("lived-v3-graph", { cwd: f.cwd });
	const planNote = v3Notes.find(n => n.node_id === "plan")!;
	// Claim planNote exclusively; duplicate claim returns empty; cancelling claimed fails; cancelling already-cancelled fails.
	const firstClaim = steering.claimPendingSteeringNotes({
		sessionDir: v3Run.session_dir, taskId: v3Run.task_id, runToken: v3Run.token,
		nodeId: "plan", instanceId: "a1-plan", attemptId: "a1-plan", deliveryMode: "startup",
	});
	assert.deepEqual(firstClaim.map(n => n.note_id), [planNote.note_id]);
	const dupClaim = steering.claimPendingSteeringNotes({
		sessionDir: v3Run.session_dir, taskId: v3Run.task_id, runToken: v3Run.token,
		nodeId: "plan", instanceId: "a1-plan", attemptId: "a1-plan.2", deliveryMode: "revision",
	});
	assert.deepEqual(dupClaim, []);
	assert.throws(() => f.service.cancelSteeringNote(v3Run.task_id, planNote.note_id, f.cwd), /already consumed/i);
	assert.throws(() => f.service.cancelSteeringNote(v3Run.task_id, secretNote.note_id, f.cwd), /already cancelled/i);
});

test("follow-up fix 1: completion warnings deduplicate across TTL refreshes and discovery failures cache for TTL", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	seedRunManifest(f.store, f.cwd, "healthy-comp-1");
	const corrupt = seedRunManifest(f.store, f.cwd, "corrupt-comp-1");
	mkdirSync(join(corrupt.session_dir, "steering"), { recursive: true });
	writeFileSync(join(corrupt.session_dir, "steering", "bad-comp.note.json"), "{corrupt");

	await f.hooks.get("session_start")!({}, f.ctx);
	const realNow = Date.now;
	let now = realNow();
	Date.now = () => now;
	try {
		f.notifications.length = 0;
		bootsteer.getArgumentCompletions("");
		assert.equal(f.notifications.filter(([, lvl]) => lvl === "warning").length, 1);

		// Advance past 2s TTL: same skipped run+reason must NOT warn repeatedly.
		now += 2001;
		bootsteer.getArgumentCompletions("");
		assert.equal(f.notifications.filter(([, lvl]) => lvl === "warning").length, 1);

		// When discoverSteerableRuns throws, cache failure for TTL so keystrokes do not re-run or re-notify.
		now += 2001;
		let throwDiscoverCalls = 0;
		const origDiscover = BootstrapService.prototype.discoverSteerableRuns;
		BootstrapService.prototype.discoverSteerableRuns = () => {
			throwDiscoverCalls++;
			throw new Error("Simulated sessionsRoot failure");
		};
		try {
			f.notifications.length = 0;
			assert.equal(bootsteer.getArgumentCompletions(""), null);
			assert.equal(bootsteer.getArgumentCompletions("h"), null);
			assert.equal(bootsteer.getArgumentCompletions("he"), null);
			assert.equal(throwDiscoverCalls, 1, "discovery failure must be cached for the TTL");
			assert.equal(f.notifications.filter(([, lvl]) => lvl === "warning").length, 1);

			// After TTL expires, same error still does not spam warnings.
			now += 2001;
			assert.equal(bootsteer.getArgumentCompletions(""), null);
			assert.equal(throwDiscoverCalls, 2);
			assert.equal(f.notifications.filter(([, lvl]) => lvl === "warning").length, 1);
		} finally {
			BootstrapService.prototype.discoverSteerableRuns = origDiscover;
		}
	} finally {
		Date.now = realNow;
	}
});

test("follow-up fix 2: /bootsteer list does not rewrite unrelated errors containing unavailable/ENOENT as missing session folder", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "unrelated-err-run");
	const origListNotes = BootstrapService.prototype.listSteeringNotes;
	BootstrapService.prototype.listSteeringNotes = () => {
		throw new Error("Steering validation failed: ENOENT unavailable in nested claim metadata");
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler(`list ${run.task_id}`, f.ctx);
		assert.equal(f.notifications.at(-1)?.[1], "error");
		assert.match(f.notifications.at(-1)?.[0] ?? "", /nested claim metadata/);
		assert.doesNotMatch(f.notifications.at(-1)?.[0] ?? "", /session folder no longer exists/i);
	} finally {
		BootstrapService.prototype.listSteeringNotes = origListNotes;
	}
});

test("follow-up fix 3: launching runs without ready records stay steerable until released", async t => {
	const f = setupDispatcherEnv(t);
	const launching = seedRunManifest(f.store, f.cwd, "launching-no-ready", {
		status: "launching",
		phase: "creating",
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});
	launching.pane_manifest[0]!.status = "launch_submitted";
	f.store.save(launching);
	rmSync(join(launching.session_dir, "release.json"), { force: true });
	rmSync(readyPath(launching.session_dir, "a1-build"), { force: true });
	const lockFile = `${join(f.store.indexRoot, launching.task_id)}.lock`;
	atomicJson(lockFile, {
		pid: process.pid,
		start_time: processStartTime(process.pid),
		instance: "test-launcher",
		acquired_at: Date.now(),
		id: "test-launch-lock",
	});
	t.after(() => rmSync(lockFile, { force: true }));

	assert.deepEqual(f.service.discoverSteerableRuns(f.cwd).runs.map(r => r.task_id), [launching.task_id]);
	const nodes = f.service.listSteerableNodes(launching.task_id, f.cwd);
	assert.deepEqual(nodes.map(n => [n.node_id, n.state]), [["build", "waiting"]]);
	const note = f.service.addSteeringNote(launching.task_id, "build", "Queued during launch", f.cwd);
	assert.equal(note.target_mode, "waiting");

	// Once released without ready evidence, it must be refused.
	rmSync(lockFile, { force: true });
	atomicJson(join(launching.session_dir, "release.json"), { task_id: launching.task_id, token: launching.token });
	launching.status = "applied";
	launching.phase = "released";
	launching.pane_manifest[0]!.status = "released";
	f.store.save(launching);
	assert.deepEqual(f.service.listSteerableNodes(launching.task_id, f.cwd), []);
	assert.throws(() => f.service.addSteeringNote(launching.task_id, "build", "Too late", f.cwd), /no live worker/i);
});

test("follow-up fix 4: skipped-run reasons always name the offending file", t => {
	const f = setupDispatcherEnv(t);
	const badNoteRun = seedRunManifest(f.store, f.cwd, "bad-note-file-run");
	mkdirSync(join(badNoteRun.session_dir, "steering"), { recursive: true });
	writeFileSync(join(badNoteRun.session_dir, "steering", "broken-target.note.json"), "{not-valid-json");

	const badCancelRun = seedRunManifest(f.store, f.cwd, "bad-cancel-file-run");
	writeFileSync(join(badCancelRun.session_dir, "cancel.json"), "{not-valid-cancel");

	const badLocalRun = seedRunManifest(f.store, f.cwd, "bad-local-manifest-run");
	rmSync(join(f.store.indexRoot, `${badLocalRun.task_id}.json`), { force: true });
	writeFileSync(join(badLocalRun.session_dir, "manifest.json"), "{not-valid-manifest");
	writeFileSync(join(badLocalRun.session_dir, "a1-build.progress.json"), "{}");

	const { skipped } = f.service.discoverSteerableRuns(f.cwd, { failOnUnreadableLocalEvidence: true });
	const byId = new Map(skipped.map(s => [s.task_id, s.reason]));
	assert.match(byId.get(badNoteRun.task_id) ?? "", /broken-target\.note\.json/);
	assert.match(byId.get(badCancelRun.task_id) ?? "", /cancel\.json/);
	assert.match(byId.get(badLocalRun.task_id) ?? "", /manifest\.json/);
});

test("follow-up fix 5: inline /bootsteer <task_id> <node> for run lacking steering capability reports capability refusal", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const legacy = seedRunManifest(f.store, f.cwd, "legacy-cap-run");
	atomicJson(readyPath(legacy.session_dir, "a1-build"), {
		version: 1, task_id: legacy.task_id, token: legacy.token,
		instance_id: "a1-build", pid: process.pid, session_id: "s-legacy", name: "a1-build", endpoint: "/tmp/s-legacy", model: "provider/model",
	});
	// Even with another healthy steerable run present, targeting legacy-cap-run must not treat legacy-cap-run as a node_id.
	seedRunManifest(f.store, f.cwd, "healthy-other-run");

	f.notifications.length = 0;
	await bootsteer.handler("legacy-cap-run build Inline instruction", f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /steering capability/i);
	assert.doesNotMatch(f.notifications.at(-1)?.[0] ?? "", /Unknown node_id "legacy-cap-run"/i);
});

test("broadcast wizard: target-type step appears for 1 node, persona and all-nodes branches work, and Esc aborts", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");

	// 1) Target-type step still appears when only 1 node is eligible; All nodes goes straight to editor.
	const single = seedRunManifest(f.store, f.cwd, "wiz-one", {
		nodes: [{ node_id: "solo", instance_id: "a1-solo", persona_name: "implementer" }],
	});
	f.selectCalls.length = 0;
	f.editorCalls.length = 0;
	f.selectResponses.push("All nodes — 1 node");
	f.editorResponses.push("Solo broadcast");
	await bootsteer.handler("", f.ctx);
	assert.equal(f.selectCalls.length, 1, "should skip run picker (1 active run) and show target-type picker");
	assert.match(f.selectCalls[0]!.title, /target type/i);
	assert.deepEqual(f.selectCalls[0]!.options, [
		"A node — 1 node (1 eligible)",
		"A persona — 1 node (1 persona)",
		"All nodes — 1 node",
	]);
	assert.match(f.editorCalls[0]!, /^Steering note for all nodes \(1\): solo/);
	assert.equal(f.service.listSteeringNotes(single.task_id, { cwd: f.cwd }).length, 1);

	// 2) Multi-node run: persona branch shows reach counts and editor lists recipients; all-nodes branch skips node/persona picker.
	const multi = seedRunManifest(f.store, f.cwd, "wiz-multi", {
		topology: "graph",
		nodes: [
			{ node_id: "build", instance_id: "b1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "b2-fix", persona_name: "implementer" },
			{ node_id: "review", instance_id: "b3-review", persona_name: "reviewer" },
		],
	});
	f.selectCalls.length = 0;
	f.editorCalls.length = 0;
	f.selectResponses.push(
		"wiz-multi — graph — direct — 3 active nodes",
		"A persona — 1-2 nodes (2 personas)",
		"implementer — 2 nodes (build, fix)",
	);
	f.editorResponses.push("Focus on error handling.");
	await bootsteer.handler("", f.ctx);
	assert.equal(f.selectCalls.length, 3);
	assert.deepEqual(f.selectCalls[2]!.options, [
		"implementer — 2 nodes (build, fix)",
		"reviewer — 1 node (review)",
	]);
	assert.match(f.editorCalls[0]!, /^Steering note for persona implementer \(2\): build, fix/);
	const personaNotes = f.service.listSteeringNotes(multi.task_id, { cwd: f.cwd });
	assert.deepEqual(personaNotes.map(n => n.node_id), ["build", "fix"]);
	assert.ok(personaNotes.every(n => n.text === "Focus on error handling."));

	// Esc at persona picker and Esc at editor write nothing.
	const beforeEsc = personaNotes.length;
	f.selectResponses.push(
		"wiz-multi — graph — direct — 3 active nodes",
		"A persona — 1-2 nodes (2 personas)",
		undefined,
	);
	await bootsteer.handler("", f.ctx);
	assert.equal(f.service.listSteeringNotes(multi.task_id, { cwd: f.cwd }).length, beforeEsc);

	f.selectResponses.push(
		"wiz-multi — graph — direct — 3 active nodes",
		"All nodes — 3 nodes",
	);
	f.editorResponses.push(undefined);
	await bootsteer.handler("", f.ctx);
	assert.equal(f.service.listSteeringNotes(multi.task_id, { cwd: f.cwd }).length, beforeEsc);

	// All nodes branch succeeds and lists all 3 recipients in editor title.
	f.editorCalls.length = 0;
	f.selectResponses.push(
		"wiz-multi — graph — direct — 3 active nodes",
		"All nodes — 3 nodes",
	);
	f.editorResponses.push("Broadcast to all three");
	await bootsteer.handler("", f.ctx);
	assert.match(f.editorCalls[0]!, /^Steering note for all nodes \(3\): build, fix, review/);
	const afterAll = f.service.listSteeringNotes(multi.task_id, { cwd: f.cwd });
	assert.equal(afterAll.length, beforeEsc + 3);
	assert.deepEqual(afterAll.slice(beforeEsc).map(n => n.node_id), ["build", "fix", "review"]);
});

test("broadcast typed forms (@all and @persona:<name>), run isolation, skip reporting, and concurrent finish", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const runA = seedRunManifest(f.store, f.cwd, "bc-run-a", {
		topology: "graph",
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "a2-fix", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a3-review", persona_name: "reviewer" },
			{ node_id: "cmd", instance_id: "a4-cmd", kind: "command", persona_name: "implementer" },
		],
	});
	// Mark "fix" finished so it is an ineligible matching node for @persona:implementer and @all.
	atomicJson(resultPath(runA.session_dir, "a2-fix"), completionRecord({
		version: runA.version, task_id: runA.task_id, instance_id: "a2-fix",
		node_id: "fix", persona_name: "implementer", attempt_id: "a2-fix",
	} as WorkerConfig, { agent_name: "implementer", node_id: "fix", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));

	// Second run with same persona must NOT receive notes when runA is targeted.
	const runB = seedRunManifest(f.store, f.cwd, "bc-run-b", {
		nodes: [{ node_id: "build", instance_id: "b1-build", persona_name: "implementer" }],
	});

	f.notifications.length = 0;
	await bootsteer.handler(`${runA.task_id} @persona:implementer Check edge cases`, f.ctx);
	const notesA1 = f.service.listSteeringNotes(runA.task_id, { cwd: f.cwd });
	assert.deepEqual(notesA1.map(n => n.node_id), ["build"]);
	assert.equal(notesA1[0]!.text, "Check edge cases");
	assert.equal(f.service.listSteeringNotes(runB.task_id, { cwd: f.cwd }).length, 0);
	// Skipped ineligible matching nodes (fix finished) are reported with reasons.
	const warnMsg = f.notifications.find(([, level]) => level === "warning")?.[0] ?? "";
	assert.match(warnMsg, /fix.*succeeded/i);

	// Implicit run selection via /bootgraph attachment for @all (also skips cmd command node and fix finished node).
	await f.commands.get("bootgraph").handler(runA.task_id, f.ctx);
	f.notifications.length = 0;
	await bootsteer.handler("@all Keep changes minimal", f.ctx);
	const allWarnMsg = f.notifications.find(([, level]) => level === "warning")?.[0] ?? "";
	assert.match(allWarnMsg, /fix.*succeeded/i);
	assert.match(allWarnMsg, /cmd.*command/i);
	const notesA2 = f.service.listSteeringNotes(runA.task_id, { cwd: f.cwd });
	assert.deepEqual(notesA2.slice(1).map(n => n.node_id), ["build", "review"]);
	assert.ok(notesA2.slice(1).every(n => n.text === "Keep changes minimal" && n.author === "human"));

	// Unknown persona and no eligible recipient produce clear errors and write nothing.
	const countBeforeErr = notesA2.length;
	await bootsteer.handler(`${runA.task_id} @persona:nonexistent Hello`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Unknown persona "nonexistent"/i);
	assert.equal(f.service.listSteeringNotes(runA.task_id, { cwd: f.cwd }).length, countBeforeErr);

	// All-ineligible run (e.g. only command or finished nodes) produces a clear no-eligible-recipient error and writes nothing.
	const noEligRun = seedRunManifest(f.store, f.cwd, "bc-no-elig", {
		nodes: [
			{ node_id: "cmd", instance_id: "ne1-cmd", kind: "command", persona_name: "implementer" },
			{ node_id: "done_node", instance_id: "ne2-done", persona_name: "reviewer" },
		],
	});
	atomicJson(resultPath(noEligRun.session_dir, "ne2-done"), completionRecord({
		version: noEligRun.version, task_id: noEligRun.task_id, instance_id: "ne2-done",
		node_id: "done_node", persona_name: "reviewer", attempt_id: "ne2-done",
	} as WorkerConfig, { agent_name: "reviewer", node_id: "done_node", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
	f.notifications.length = 0;
	await bootsteer.handler(`${noEligRun.task_id} @all Should fail`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /no eligible/i);
	assert.equal(f.service.listSteeringNotes(noEligRun.task_id, { cwd: f.cwd }).length, 0);
	f.notifications.length = 0;
	await bootsteer.handler(`${noEligRun.task_id} @persona:reviewer Should fail`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /no eligible/i);
	assert.equal(f.service.listSteeringNotes(noEligRun.task_id, { cwd: f.cwd }).length, 0);

	// Node finishing while user types in wizard editor is skipped and reported.
	const origEditor = f.ctx.ui.editor;
	f.selectResponses.push("All nodes — 2 nodes");
	f.editorResponses.push("Late note while typing");
	f.ctx.ui.editor = async () => {
		const text = f.editorResponses.shift();
		atomicJson(resultPath(runA.session_dir, "a3-review"), completionRecord({
			version: runA.version, task_id: runA.task_id, instance_id: "a3-review",
			node_id: "review", persona_name: "reviewer", attempt_id: "a3-review",
		} as WorkerConfig, { agent_name: "reviewer", node_id: "review", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
		return text;
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler("", f.ctx);
		const afterType = f.service.listSteeringNotes(runA.task_id, { cwd: f.cwd });
		assert.deepEqual(afterType.slice(countBeforeErr).map(n => n.node_id), ["build"]);
		assert.ok(f.notifications.some(([msg, level]) => level === "warning" && /review/.test(msg) && /succeeded/i.test(msg)));
	} finally {
		f.ctx.ui.editor = origEditor;
	}

	// Concurrent finish during sending (triggered once a note file appears on disk, before post-write check) warns like single note.
	const raceRun = seedRunManifest(f.store, f.cwd, "bc-race", {
		nodes: [
			{ node_id: "build", instance_id: "r1-build", persona_name: "implementer" },
			{ node_id: "review", instance_id: "r2-review", persona_name: "reviewer" },
		],
	});
	const origStatus = BootstrapService.prototype.status;
	BootstrapService.prototype.status = function (taskId: string, cwd?: string) {
		if (
			taskId === raceRun.task_id
			&& existsSync(steering.steeringDirPath(raceRun.session_dir))
			&& readdirSync(steering.steeringDirPath(raceRun.session_dir)).some(name => name.endsWith(".note.json"))
			&& !existsSync(resultPath(raceRun.session_dir, "r2-review"))
		) {
			atomicJson(resultPath(raceRun.session_dir, "r2-review"), completionRecord({
				version: raceRun.version, task_id: raceRun.task_id, instance_id: "r2-review",
				node_id: "review", persona_name: "reviewer", attempt_id: "r2-review",
			} as WorkerConfig, { agent_name: "reviewer", node_id: "review", status: "success", summary: "Done", detail: "Ok" }, "not_required", new Date().toISOString()));
		}
		return origStatus.call(this, taskId, cwd);
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler(`${raceRun.task_id} @all Race check`, f.ctx);
		assert.ok(f.notifications.some(([msg, level]) => level === "warning" && /review/.test(msg) && /finished concurrently/i.test(msg)));
	} finally {
		BootstrapService.prototype.status = origStatus;
	}
});

test("broadcast 200-notes-per-run cap is all-or-nothing under steering lock", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "bc-cap", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer" },
		],
	});
	for (let i = 0; i < steering.STEERING_MAX_NOTES_PER_RUN - 1; i++) {
		steering.createSteeringNoteRecord({
			sessionDir: run.session_dir, taskId: run.task_id, runToken: run.token,
			nodeId: "build", instanceId: "a1-build", text: `Seeded note ${i}`,
		});
	}
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).length, 199);

	f.notifications.length = 0;
	await bootsteer.handler(`${run.task_id} @all Would exceed cap`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.match(f.notifications.at(-1)?.[0] ?? "", /200-note limit|no notes were written/i);
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).length, 199, "all-or-nothing cap must write 0 notes");

	// Test exact fit with 198 existing notes + 2 new notes on a fresh run.
	const fitRun = seedRunManifest(f.store, f.cwd, "bc-cap-fit", {
		nodes: [
			{ node_id: "build", instance_id: "b1-build", persona_name: "implementer" },
			{ node_id: "review", instance_id: "b2-review", persona_name: "reviewer" },
		],
	});
	for (let i = 0; i < steering.STEERING_MAX_NOTES_PER_RUN - 2; i++) {
		steering.createSteeringNoteRecord({
			sessionDir: fitRun.session_dir, taskId: fitRun.task_id, runToken: fitRun.token,
			nodeId: "build", instanceId: "b1-build", text: `Fit note ${i}`,
		});
	}
	await bootsteer.handler(`${fitRun.task_id} @all Exact fit`, f.ctx);
	assert.equal(f.service.listSteeringNotes(fitRun.task_id, { cwd: f.cwd }).length, 200);
});

test("bulk cancel (@all, @persona:<name>, claimed-meanwhile reporting) and interactive identical-text cancel entry", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "bc-cancel", {
		topology: "graph",
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "a2-fix", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a3-review", persona_name: "reviewer" },
		],
	});

	// Broadcast identical text to all 3 nodes.
	await bootsteer.handler(`${run.task_id} @all Shared instruction`, f.ctx);
	// Add a distinct note to review.
	await bootsteer.handler(`${run.task_id} review Distinct review note`, f.ctx);

	// Interactive cancel picker should offer "All 3 pending notes with this text — Shared instruction" (not for Distinct review note).
	const seenChoices: string[][] = [];
	const origSelect = f.ctx.ui.select;
	f.ctx.ui.select = async (_title: string, choices: string[]) => {
		seenChoices.push(choices);
		return choices.find(c => c.startsWith("All 3 pending notes with this text"));
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler(`cancel ${run.task_id}`, f.ctx);
		assert.ok(seenChoices[0]?.some(c => /^All 3 pending notes with this text \(sn-0001-.*\.\.sn-0003-.*\) — Shared instruction$/.test(c)));
		assert.ok(!seenChoices[0]?.some(c => c.includes("All ") && c.includes("Distinct review note")));
		assert.match(f.notifications.at(-1)?.[0] ?? "", /Cancelled 3 pending steering note/);
	} finally {
		f.ctx.ui.select = origSelect;
	}
	const afterGroupCancel = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd });
	assert.equal(afterGroupCancel.filter(n => n.state === "cancelled").length, 3);
	assert.deepEqual(afterGroupCancel.filter(n => n.state === "pending").map(n => n.node_id), ["review"]);

	// @persona:<name> bulk cancel + claimed-meanwhile reporting.
	await bootsteer.handler(`${run.task_id} @persona:implementer Implementer batch`, f.ctx);
	// Simulate worker claiming build's note meanwhile.
	steering.claimPendingSteeringNotes({
		sessionDir: run.session_dir, taskId: run.task_id, runToken: run.token,
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.1", deliveryMode: "steer",
	});
	// Cancel @persona:implementer: build's note was claimed meanwhile, so only fix's pending note is cancelled; review stays pending.
	f.notifications.length = 0;
	await bootsteer.handler(`cancel ${run.task_id} @persona:implementer`, f.ctx);
	// Only fix's pending implementer note should be cancelled; review's pending note must remain pending.
	const afterPersonaCancel = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd });
	assert.equal(afterPersonaCancel.find(n => n.node_id === "fix" && n.text === "Implementer batch")?.state, "cancelled");
	assert.equal(afterPersonaCancel.find(n => n.node_id === "build" && n.text === "Implementer batch")?.state, "consumed");
	assert.equal(afterPersonaCancel.find(n => n.node_id === "review" && n.text === "Distinct review note")?.state, "pending");

	// @all bulk cancel cancels remaining pending notes (review's Distinct review note).
	f.notifications.length = 0;
	await bootsteer.handler(`cancel ${run.task_id} @all`, f.ctx);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /Cancelled 1 pending steering note/);
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).filter(n => n.state === "pending").length, 0);

	// Direct test of cancelSteeringNotesBatch reporting claimed-meanwhile note_ids.
	const n1 = f.service.addSteeringNote(run.task_id, "build", "Race 1", f.cwd);
	const n2 = f.service.addSteeringNote(run.task_id, "fix", "Race 2", f.cwd);
	steering.claimPendingSteeringNotes({
		sessionDir: run.session_dir, taskId: run.task_id, runToken: run.token,
		nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.2", deliveryMode: "steer",
	});
	const batchRes = f.service.cancelSteeringNotesBulk(run.task_id, { kind: "note_ids", noteIds: [n1.note_id, n2.note_id] }, f.cwd);
	assert.deepEqual(batchRes.cancelled.map(c => c.note_id), [n2.note_id]);
	assert.equal(batchRes.not_cancelled.length, 1);
	assert.equal(batchRes.not_cancelled[0]!.note_id, n1.note_id);
	assert.match(batchRes.not_cancelled[0]!.reason, /already consumed/);
});

test("bootsteer completions include @all and @persona:<name> in both send and cancel positions", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "bc-comp", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer" },
		],
	});
	f.service.addSteeringNote(run.task_id, "build", "Pending build", f.cwd);
	f.service.addSteeringNote(run.task_id, "review", "Pending review", f.cwd);
	await f.hooks.get("session_start")!({}, f.ctx);
	const vals = (prefix: string) => (bootsteer.getArgumentCompletions(prefix) ?? []).map((item: any) => item.value);

	// Send position (default run and explicit run).
	const rootComps = vals("");
	assert.ok(rootComps.includes("@all"));
	assert.ok(rootComps.includes("@persona:implementer"));
	assert.ok(rootComps.includes("@persona:reviewer"));

	const explicitSendComps = vals(`${run.task_id} `);
	assert.ok(explicitSendComps.includes(`${run.task_id} @all`));
	assert.ok(explicitSendComps.includes(`${run.task_id} @persona:implementer`));
	assert.ok(explicitSendComps.includes(`${run.task_id} @persona:reviewer`));

	const filteredSendComps = vals(`${run.task_id} @persona:imp`);
	assert.deepEqual(filteredSendComps, [`${run.task_id} @persona:implementer`]);

	// Cancel position (default run and explicit run).
	const cancelDefaultComps = vals("cancel ");
	assert.ok(cancelDefaultComps.includes("cancel @all"));
	assert.ok(cancelDefaultComps.includes("cancel @persona:implementer"));

	const cancelExplicitComps = vals(`cancel ${run.task_id} `);
	assert.ok(cancelExplicitComps.includes(`cancel ${run.task_id} @all`));
	assert.ok(cancelExplicitComps.includes(`cancel ${run.task_id} @persona:implementer`));
	assert.ok(cancelExplicitComps.includes(`cancel ${run.task_id} @persona:reviewer`));

	const cancelFilteredComps = vals(`cancel ${run.task_id} @p`);
	assert.deepEqual(cancelFilteredComps, [
		`cancel ${run.task_id} @persona:implementer`,
		`cancel ${run.task_id} @persona:reviewer`,
	]);
});

test("cancel completions omit targets with 0 pending notes and use pending counts", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "cancel-comp-pending", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "a2-fix", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a3-review", persona_name: "reviewer" },
		],
	});
	await f.hooks.get("session_start")!({}, f.ctx);
	const vals = (prefix: string) => (bootsteer.getArgumentCompletions(prefix) ?? []).map((item: any) => item.value);
	const emptyCancel = vals(`cancel ${run.task_id} `);
	assert.ok(!emptyCancel.includes(`cancel ${run.task_id} @all`));
	assert.ok(!emptyCancel.includes(`cancel ${run.task_id} @persona:implementer`));

	await bootsteer.handler(`${run.task_id} @persona:implementer Only implementer pending`, f.ctx);
	const cancelComps = bootsteer.getArgumentCompletions(`cancel ${run.task_id} `) ?? [];
	const allComp = cancelComps.find((c: any) => c.value === `cancel ${run.task_id} @all`);
	const impComp = cancelComps.find((c: any) => c.value === `cancel ${run.task_id} @persona:implementer`);
	const revComp = cancelComps.find((c: any) => c.value === `cancel ${run.task_id} @persona:reviewer`);
	assert.equal(allComp?.description, "2 pending notes");
	assert.equal(impComp?.description, "2 pending notes");
	assert.equal(revComp, undefined, "target with 0 pending notes must not be offered in cancel position");
});

test("cancel completions offer @persona:<name> for pending note even with no live worker", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "cancel-comp-dead", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer" },
		],
	});
	f.service.addSteeringNote(run.task_id, "review", "Pending for non-live reviewer", f.cwd);
	// Remove review's ready.json so listSteerableNodes omits review while its note remains pending.
	rmSync(readyPath(run.session_dir, "a2-review"), { force: true });
	assert.deepEqual(f.service.listSteerableNodes(run.task_id, f.cwd).map(n => n.node_id), ["build"]);

	await f.hooks.get("session_start")!({}, f.ctx);
	const cancelComps = bootsteer.getArgumentCompletions(`cancel ${run.task_id} `) ?? [];
	const revComp = cancelComps.find((c: any) => c.value === `cancel ${run.task_id} @persona:reviewer`);
	assert.ok(revComp, "persona with pending note but no live worker must still be offered in cancel completions");
	assert.equal(revComp.description, "1 pending note");
});

test("broadcast preserves multi-line newlines and emits parked delivery hint", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const reviewPlan = {
		max_total_attempts: 4, max_total_attempts_source: "request" as const, node_count: 2,
		loops: [{
			target: "a1-build", reviewer: "a2-review", members: ["a1-build", "a2-review"],
			field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build",
			max_revisions: 2, on_exhausted: "needs_attention" as const,
		}],
	};
	const run = seedRunManifest(f.store, f.cwd, "parked-multiline", {
		topology: "chain",
		reviewPlan,
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer", successor: "a2-review" },
			{ node_id: "review", instance_id: "a2-review", persona_name: "reviewer", predecessor: "a1-build" },
		],
	});
	atomicJson(resultPath(run.session_dir, "a1-build.1"), completionRecord({
		version: 5, review_plan: reviewPlan, task_id: run.task_id, node_id: "build", persona_name: "implementer",
		attempt_id: "a1-build.1", instance_id: "a1-build",
	} as WorkerConfig, { agent_name: "implementer", node_id: "build", status: "success", summary: "Built", detail: "Ok" }, "sent", new Date().toISOString()));

	f.notifications.length = 0;
	await bootsteer.handler(`${run.task_id} @all Line one\nLine two`, f.ctx);
	assert.ok(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).every(n => n.text === "Line one\nLine two"));
	assert.ok(f.notifications.some(([msg, level]) => level === "info" && /build/.test(msg) && /delivered only if a revision happens/i.test(msg)));
});

test("command-level bulk cancel reports claim race with Could not cancel", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "bulk-claim-race", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "a2-fix", persona_name: "implementer" },
		],
	});
	await bootsteer.handler(`${run.task_id} @persona:implementer Race cancel`, f.ctx);

	const origSelect = f.ctx.ui.select;
	let claimedInRace = false;
	f.ctx.ui.select = async (_title: string, choices: string[]) => {
		if (!claimedInRace) {
			claimedInRace = true;
			steering.claimPendingSteeringNotes({
				sessionDir: run.session_dir, taskId: run.task_id, runToken: run.token,
				nodeId: "build", instanceId: "a1-build", attemptId: "a1-build.2", deliveryMode: "steer",
			});
		}
		return choices.find(c => c.startsWith("All 2 pending notes with this text"));
	};
	try {
		f.notifications.length = 0;
		await bootsteer.handler(`cancel ${run.task_id}`, f.ctx);
		assert.ok(f.notifications.some(([msg, level]) => level === "info" && /Cancelled 1 pending steering note/.test(msg)));
		assert.ok(f.notifications.some(([msg, level]) => level === "warning" && /Could not cancel 1 steering note/.test(msg) && /already consumed/.test(msg)));
	} finally {
		f.ctx.ui.select = origSelect;
	}
});

test("identical-text cancel group labels are unique and scrub paths", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "cancel-labels", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "a2-fix", persona_name: "implementer" },
		],
	});
	const sharedPrefix = `${f.cwd}/secret.txt ${"x".repeat(240)}`;
	const groupA = `${sharedPrefix} ALPHA`;
	const groupB = `${sharedPrefix} BETA`;
	await bootsteer.handler(`${run.task_id} @persona:implementer ${groupA}`, f.ctx);
	await bootsteer.handler(`${run.task_id} @persona:implementer ${groupB}`, f.ctx);

	const origSelect = f.ctx.ui.select;
	const seenChoices: string[][] = [];
	f.ctx.ui.select = async (_title: string, choices: string[]) => {
		seenChoices.push(choices);
		const groupChoices = choices.filter(c => c.startsWith("All 2 pending notes with this text"));
		return groupChoices[1];
	};
	try {
		await bootsteer.handler(`cancel ${run.task_id}`, f.ctx);
		const groupChoices = seenChoices[0]!.filter(c => c.startsWith("All 2 pending notes with this text"));
		assert.equal(groupChoices.length, 2);
		assert.notEqual(groupChoices[0], groupChoices[1], "group labels with identical prefix must be unique");
		assert.doesNotMatch(groupChoices[0]!, /secret\.txt/);
		assert.match(groupChoices[0]!, /\[redacted-path\]/);
		const remainingPending = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).filter(n => n.state === "pending");
		assert.equal(remainingPending.length, 2);
		assert.ok(remainingPending.every(n => n.text === groupA), "selecting 2nd group must cancel group B and leave group A pending");
	} finally {
		f.ctx.ui.select = origSelect;
	}
});

test("invalid @target and @persona:<name> tokens are scrubbed before echoing", async t => {
	const f = setupDispatcherEnv(t);
	const bootsteer = f.commands.get("bootsteer");
	const run = seedRunManifest(f.store, f.cwd, "scrub-tokens", {
		nodes: [{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" }],
	});

	f.notifications.length = 0;
	await bootsteer.handler(`${run.task_id} @/tmp/secret/bad\u001b[31m hello`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.doesNotMatch(f.notifications.at(-1)?.[0] ?? "", /\/tmp\/secret\/bad/);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /\[redacted-path\]/);

	f.notifications.length = 0;
	await bootsteer.handler(`${run.task_id} @persona:/tmp/secret/persona hello`, f.ctx);
	assert.equal(f.notifications.at(-1)?.[1], "error");
	assert.doesNotMatch(f.notifications.at(-1)?.[0] ?? "", /\/tmp\/secret\/persona/);
	assert.match(f.notifications.at(-1)?.[0] ?? "", /\[redacted-path\]/);
});

test("createSteeringNoteRecordsBatch rolls back written notes under steering lock and reports unremovable files", async t => {
	const f = setupDispatcherEnv(t);
	const run = seedRunManifest(f.store, f.cwd, "batch-rollback", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "a2-fix", persona_name: "implementer" },
		],
	});
	const beforeFaultCount = f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).length;
	let writeAttempt = 0;
	let sawLockHeld = false;
	assert.throws(() => {
		steering.createSteeringNoteRecordsBatch({
			sessionDir: run.session_dir,
			taskId: run.task_id,
			runToken: run.token,
			targets: [
				{ nodeId: "build", instanceId: "a1-build" },
				{ nodeId: "fix", instanceId: "a2-fix" },
			],
			text: "Should roll back",
			writeJson: (filePath, record, durable) => {
				writeAttempt++;
				if (existsSync(join(run.session_dir, `${steering.STEERING_DIR_NAME}.lock`))) {
					sawLockHeld = true;
				}
				atomicJson(filePath, record, durable);
				if (writeAttempt === 2) {
					throw new Error("Simulated post-rename fsync failure");
				}
			},
		});
	}, /Simulated post-rename fsync failure/);
	assert.equal(sawLockHeld, true, "batch create must hold the steering lock");
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).length, beforeFaultCount, "rollback must leave 0 new notes on disk");

	// When rollback cannot remove a written note file, error names the remaining note_id(s).
	let failedWriteAttempt = 0;
	assert.throws(() => {
		steering.createSteeringNoteRecordsBatch({
			sessionDir: run.session_dir,
			taskId: run.task_id,
			runToken: run.token,
			targets: [
				{ nodeId: "build", instanceId: "a1-build" },
				{ nodeId: "fix", instanceId: "a2-fix" },
			],
			text: "Rollback leaves file",
			writeJson: (filePath, record, durable) => {
				failedWriteAttempt++;
				atomicJson(filePath, record, durable);
				if (failedWriteAttempt === 2) {
					throw new Error("Simulated write failure");
				}
			},
			removeFile: () => {
				throw new Error("EACCES: unlink denied");
			},
		});
	}, /Simulated write failure \(rollback left steering note\(s\) on disk: sn-0001-[a-f0-9]+, sn-0002-[a-f0-9]+\)/);
});

test("cancelSteeringNotesBatch reports pre-write failures in not_cancelled and counts post-rename fsync throws as cancelled", async t => {
	const f = setupDispatcherEnv(t);
	const run = seedRunManifest(f.store, f.cwd, "cancel-faults", {
		nodes: [
			{ node_id: "build", instance_id: "a1-build", persona_name: "implementer" },
			{ node_id: "fix", instance_id: "a2-fix", persona_name: "implementer" },
		],
	});
	const n1 = f.service.addSteeringNote(run.task_id, "build", "Note 1", f.cwd);
	const n2 = f.service.addSteeringNote(run.task_id, "fix", "Note 2", f.cwd);

	let cancelWriteAttempt = 0;
	let cancelSawLock = false;
	const s3Res = steering.cancelSteeringNotesBatch({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		runToken: run.token,
		noteIds: [n1.note_id, n2.note_id],
		writeJson: (filePath, record, durable) => {
			cancelWriteAttempt++;
			if (existsSync(join(run.session_dir, `${steering.STEERING_DIR_NAME}.lock`))) {
				cancelSawLock = true;
			}
			if (cancelWriteAttempt === 2) {
				throw new Error("Simulated cancel write EIO");
			}
			atomicJson(filePath, record, durable);
		},
	});
	assert.equal(cancelSawLock, true, "bulk cancel must hold the steering lock");
	assert.equal(s3Res.cancelled.length, 1);
	assert.equal(s3Res.not_cancelled.length, 1);
	assert.match(s3Res.not_cancelled[0]!.reason, /Simulated cancel write EIO/);

	// Post-rename fsync failure: cancel record exists on disk, so note is counted as cancelled with durability_unconfirmed.
	const postRenameRes = steering.cancelSteeringNotesBatch({
		sessionDir: run.session_dir,
		taskId: run.task_id,
		runToken: run.token,
		noteIds: [n2.note_id],
		durable: true,
		writeJson: (filePath, record, durable) => {
			atomicJson(filePath, record, durable);
			throw new Error("Simulated directory fsync failure after rename");
		},
	});
	assert.equal(postRenameRes.cancelled.length, 1);
	assert.equal(postRenameRes.cancelled[0]!.note_id, n2.note_id);
	assert.equal(postRenameRes.cancelled[0]!.durability_unconfirmed, true);
	assert.equal(postRenameRes.not_cancelled.length, 0);
	assert.equal(f.service.listSteeringNotes(run.task_id, { cwd: f.cwd }).filter(n => n.state === "pending").length, 0);
});





