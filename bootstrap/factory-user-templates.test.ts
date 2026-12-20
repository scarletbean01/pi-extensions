import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	listBundledTemplates,
	listTemplates,
	materializeTemplate,
	materializeTemplateDraft,
	MAX_USER_TEMPLATE_BYTES,
} from "../factory/templates.ts";

import "./test-support/chain-fixture.ts"; // installs the TypeBox shim bootstrap.ts needs outside Pi

const { default: registerBootstrap } = await import("../bootstrap.ts");

function fixture(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "factory-user-templates-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectCwd = join(root, "project");
	const agentDir = join(root, "agent");
	const projectDir = join(projectCwd, ".pi", "factory", "templates");
	const globalDir = join(agentDir, "factory", "templates");
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(globalDir, { recursive: true });
	return { root, projectCwd, agentDir, projectDir, globalDir };
}

const minimal = (task: string) => JSON.stringify({
	topology: "chain",
	task,
	agents: [{ id: "solo", persona: "scout", assignment: "Do the thing." }],
});

test("lists project, then global, then bundled blueprints, each name once and labelled with its source", t => {
	const f = fixture(t);
	writeFileSync(join(f.projectDir, "beta.json"), minimal("project beta"));
	writeFileSync(join(f.projectDir, "alpha.json"), minimal("project alpha"));
	writeFileSync(join(f.globalDir, "gamma.json"), minimal("global gamma"));
	writeFileSync(join(f.globalDir, "alpha.json"), minimal("global alpha"));
	writeFileSync(join(f.projectDir, "review-droid.json"), minimal("project review"));

	const entries = listTemplates({ projectCwd: f.projectCwd, agentDir: f.agentDir });
	assert.deepEqual(
		entries.map(e => [e.name, e.source]),
		[
			["alpha", "project"],
			["beta", "project"],
			["review-droid", "project"],
			["gamma", "global"],
			["code-droid-fast", "bundled"],
			["code-droid-verified", "bundled"],
		],
	);
});

test("with no user folders the listing is exactly the bundled catalog", t => {
	const root = mkdtempSync(join(tmpdir(), "factory-user-templates-empty-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const entries = listTemplates({ projectCwd: join(root, "nope"), agentDir: join(root, "also-nope") });
	assert.deepEqual(entries.map(e => e.name), listBundledTemplates());
	assert.ok(entries.every(e => e.source === "bundled"));
});

test("a project blueprint shadows a global one, which shadows a bundled one", t => {
	const f = fixture(t);
	writeFileSync(join(f.projectDir, "shared-name.json"), minimal("from project"));
	writeFileSync(join(f.globalDir, "shared-name.json"), minimal("from global"));
	writeFileSync(join(f.globalDir, "review-droid.json"), minimal("global review"));

	const loc = { projectCwd: f.projectCwd, agentDir: f.agentDir };
	const project = materializeTemplate("shared-name", loc);
	assert.equal(project.source, "project");
	assert.equal(project.path, join(f.projectDir, "shared-name.json"));
	assert.equal(project.draft.task, "from project");
	assert.equal(project.draft.project_cwd, f.projectCwd);

	const shadowedBundled = materializeTemplate("review-droid", loc);
	assert.equal(shadowedBundled.source, "global");
	assert.equal(shadowedBundled.draft.task, "global review");

	assert.equal(materializeTemplate("code-droid-fast", loc).source, "bundled");
});

test("materializeTemplateDraft stays bundled-only, ignoring user folders, while materializeTemplate lists every available name for unknown ones", t => {
	const f = fixture(t);
	writeFileSync(join(f.projectDir, "mine.json"), minimal("mine"));
	writeFileSync(join(f.projectDir, "review-droid.json"), minimal("shadow"));
	const bundled = materializeTemplateDraft("review-droid", { projectCwd: f.projectCwd });
	assert.notEqual(bundled.task, "shadow");
	assert.throws(
		() => materializeTemplateDraft("mine", { projectCwd: f.projectCwd }),
		err => err instanceof Error && /mine/.test(err.message) && /review-droid/.test(err.message),
	);
	assert.throws(
		() => materializeTemplate("absent", { projectCwd: f.projectCwd, agentDir: f.agentDir }),
		err => err instanceof Error && /absent/.test(err.message) && /mine/.test(err.message) && /review-droid/.test(err.message),
	);
});

test("names that could leave the folder or are malformed are rejected before any file access", t => {
	const f = fixture(t);
	writeFileSync(join(f.root, "escape.json"), minimal("escaped"));
	const loc = { projectCwd: f.projectCwd, agentDir: f.agentDir };
	for (const bad of ["../../../escape", "..", "a/b", "", "UPPER", "-lead", "has space", ".hidden"]) {
		assert.throws(
			() => materializeTemplate(bad, loc),
			err => err instanceof Error && /invalid factory template name/i.test(err.message) && /Available templates:.*review-droid/.test(err.message),
			JSON.stringify(bad),
		);
	}
});

test("listing ignores entries that are not valid names, not .json, symlinks, directories or oversized", t => {
	const f = fixture(t);
	writeFileSync(join(f.projectDir, "ok.json"), minimal("ok"));
	writeFileSync(join(f.projectDir, "notes.txt"), "nope");
	writeFileSync(join(f.projectDir, "Bad Name.json"), minimal("bad"));
	mkdirSync(join(f.projectDir, "dir.json"));
	writeFileSync(join(f.root, "outside.json"), minimal("outside"));
	symlinkSync(join(f.root, "outside.json"), join(f.projectDir, "linked.json"));
	writeFileSync(join(f.projectDir, "huge.json"), "x".repeat(MAX_USER_TEMPLATE_BYTES + 1));

	const names = listTemplates({ projectCwd: f.projectCwd, agentDir: f.agentDir })
		.filter(e => e.source === "project").map(e => e.name);
	assert.deepEqual(names, ["ok"]);
});

test("requesting a symlinked, directory or oversized blueprint by name fails naming the file", t => {
	const f = fixture(t);
	const loc = { projectCwd: f.projectCwd, agentDir: f.agentDir };
	writeFileSync(join(f.root, "outside.json"), minimal("outside"));
	symlinkSync(join(f.root, "outside.json"), join(f.projectDir, "linked.json"));
	mkdirSync(join(f.projectDir, "dir.json"));
	writeFileSync(join(f.projectDir, "huge.json"), "x".repeat(MAX_USER_TEMPLATE_BYTES + 1));
	symlinkSync(join(f.root, "missing-target.json"), join(f.projectDir, "dangling.json"));
	for (const name of ["linked", "dir", "huge", "dangling"]) {
		assert.throws(
			() => materializeTemplate(name, loc),
			err => err instanceof Error && err.message.includes(join(f.projectDir, `${name}.json`)),
			name,
		);
	}
});

test("a FIFO is never opened: it is skipped by listing and rejected by name without blocking", t => {
	const f = fixture(t);
	const made = spawnSync("mkfifo", [join(f.projectDir, "pipe.json")]);
	if (made.status !== 0) { t.skip("mkfifo unavailable"); return; }
	const loc = { projectCwd: f.projectCwd, agentDir: f.agentDir };
	assert.ok(!listTemplates(loc).some(e => e.name === "pipe"));
	assert.throws(() => materializeTemplate("pipe", loc), err => err instanceof Error && err.message.includes(join(f.projectDir, "pipe.json")));
});

test("a project templates folder that resolves outside the project is refused, while a symlinked global folder is allowed", t => {
	const f = fixture(t);
	const outside = join(f.root, "outside-templates");
	mkdirSync(outside);
	writeFileSync(join(outside, "smuggled.json"), minimal("smuggled"));
	rmSync(f.projectDir, { recursive: true });
	symlinkSync(outside, f.projectDir);
	const loc = { projectCwd: f.projectCwd, agentDir: f.agentDir };
	assert.ok(!listTemplates(loc).some(e => e.name === "smuggled"));
	assert.throws(() => materializeTemplate("smuggled", loc), err => err instanceof Error && /outside the project/.test(err.message) && err.message.includes(f.projectDir));
	assert.equal(materializeTemplate("review-droid", loc).source, "bundled", "an escaping project folder does not block other sources");

	const dotfiles = join(f.root, "dotfiles-templates");
	mkdirSync(dotfiles);
	writeFileSync(join(dotfiles, "stowed.json"), minimal("stowed"));
	rmSync(f.globalDir, { recursive: true });
	symlinkSync(dotfiles, f.globalDir);
	assert.equal(materializeTemplate("stowed", loc).source, "global");

	// A symlink that stays inside the project is fine.
	const inside = join(f.projectCwd, "shared-blueprints");
	mkdirSync(inside);
	writeFileSync(join(inside, "internal.json"), minimal("internal"));
	rmSync(f.projectDir);
	symlinkSync(inside, f.projectDir);
	assert.equal(materializeTemplate("internal", loc).source, "project");
});

test("the unknown-name error names the folders that were searched", t => {
	const f = fixture(t);
	assert.throws(
		() => materializeTemplate("absent", { projectCwd: f.projectCwd, agentDir: f.agentDir }),
		err => err instanceof Error && err.message.includes(f.projectDir) && err.message.includes(f.globalDir),
	);
});

test("a malformed blueprint fails only when selected, naming its path, and leaves the others usable", t => {
	const f = fixture(t);
	const loc = { projectCwd: f.projectCwd, agentDir: f.agentDir };
	writeFileSync(join(f.projectDir, "broken.json"), "{ not json");
	writeFileSync(join(f.projectDir, "wrong-shape.json"), JSON.stringify({ task: "no agents" }));
	writeFileSync(join(f.projectDir, "fine.json"), minimal("fine"));

	writeFileSync(join(f.projectDir, "null-agent.json"), JSON.stringify({ topology: "chain", task: "x", agents: [null] }));
	writeFileSync(join(f.projectDir, "string-agent.json"), JSON.stringify({ topology: "chain", task: "x", agents: ["scout"] }));
	for (const name of ["null-agent", "string-agent"]) {
		assert.throws(
			() => materializeTemplate(name, loc),
			err => err instanceof Error && err.message.includes(join(f.projectDir, `${name}.json`)) && /agents\[0\] must be an object/.test(err.message),
			name,
		);
	}
	assert.ok(listTemplates(loc).some(e => e.name === "broken"));
	assert.throws(() => materializeTemplate("broken", loc), err => err instanceof Error && err.message.includes(join(f.projectDir, "broken.json")));
	assert.throws(() => materializeTemplate("wrong-shape", loc), err => err instanceof Error && err.message.includes(join(f.projectDir, "wrong-shape.json")));
	assert.equal(materializeTemplate("fine", loc).draft.task, "fine");
	assert.ok(materializeTemplate("review-droid", loc).draft.agents.length > 0);
});

test("user blueprints can reference the bundled $shared fragments and the protected-test gate placeholder", t => {
	const f = fixture(t);
	writeFileSync(join(f.projectDir, "custom-code.json"), JSON.stringify({
		topology: "graph",
		task: "custom",
		agents: [
			{ $shared: "test-author", id: "tests" },
			{ id: "gate", kind: "command", command: "node", args: ["__PROTECTED_TEST_GATE__"] },
		],
	}));
	const { draft } = materializeTemplate("custom-code", { projectCwd: f.projectCwd, agentDir: f.agentDir });
	assert.equal(draft.agents[0]!.id, "tests");
	assert.ok(draft.agents[0]!.persona, "shared node keeps its persona");
	assert.ok(draft.personas && Object.keys(draft.personas).length > 0, "shared persona is pulled in");
	const gate = draft.agents[1]!;
	assert.ok(gate.kind === "command" && gate.args?.[0] && gate.args[0] !== "__PROTECTED_TEST_GATE__" && gate.args[0].endsWith("protected-test-gate.ts"));

	writeFileSync(join(f.projectDir, "bad-shared.json"), JSON.stringify({ topology: "graph", task: "x", agents: [{ $shared: "nope" }] }));
	assert.throws(
		() => materializeTemplate("bad-shared", { projectCwd: f.projectCwd, agentDir: f.agentDir }),
		err => err instanceof Error && err.message.includes(join(f.projectDir, "bad-shared.json")) && /nope/.test(err.message),
	);
});

test("user blueprints are re-read from disk on every use", t => {
	const f = fixture(t);
	const loc = { projectCwd: f.projectCwd, agentDir: f.agentDir };
	writeFileSync(join(f.projectDir, "live.json"), minimal("first"));
	assert.equal(materializeTemplate("live", loc).draft.task, "first");
	writeFileSync(join(f.projectDir, "live.json"), minimal("second"));
	assert.equal(materializeTemplate("live", loc).draft.task, "second");
	const a = materializeTemplate("live", loc).draft;
	a.task = "mutated";
	assert.equal(materializeTemplate("live", loc).draft.task, "second");
});

test("/factory publish --template resolves user blueprints, names the source in the editor title, and completion labels sources", async t => {
	const f = fixture(t);
	const saved = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR };
	process.env.PI_CODING_AGENT_DIR = f.agentDir;
	process.env.PI_FACTORY_STATE_DIR = join(f.root, "factory-state");
	t.after(() => {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	});
	writeFileSync(join(f.projectDir, "mine.json"), minimal("my task"));
	writeFileSync(join(f.globalDir, "theirs.json"), minimal("their task"));

	type Ctx = Record<string, unknown>;
	const commands = new Map<string, { handler: (args: string, ctx: Ctx) => Promise<void>; getArgumentCompletions: (p: string) => Array<{ value: string; label?: string; description?: string }> | null }>();
	const hooks = new Map<string, (event: unknown, ctx: Ctx) => unknown>();
	const fakePi = {
		registerTool: () => {},
		registerCommand: (name: string, cmd: never) => commands.set(name, cmd),
		on: (name: string, fn: (event: unknown, ctx: Ctx) => unknown) => hooks.set(name, fn),
		sendMessage: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		getActiveTools: () => [] as string[],
		setActiveTools: () => {},
	};
	registerBootstrap(fakePi as unknown as Parameters<typeof registerBootstrap>[0]);
	const factoryCmd = commands.get("factory")!;

	const notifications: Array<[string, string]> = [];
	const editorCalls: Array<{ title: string; prefill?: string }> = [];
	const ctx: Ctx = {
		cwd: f.projectCwd,
		hasUI: true,
		model: { provider: "p", id: "m" },
		thinkingLevel: "medium",
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "s", getSessionFile: () => join(f.root, "s.jsonl") },
		ui: {
			notify: (msg: string, level: string) => notifications.push([msg, level]),
			editor: async (title: string, prefill?: string) => { editorCalls.push({ title, prefill }); return undefined; },
			confirm: async () => { throw new Error("confirm must not run on editor cancel"); },
			setStatus: () => {},
			setWidget: () => {},
			setTheme: () => ({ success: true }),
			setTitle: () => {},
		},
	};
	await hooks.get("session_start")!({ reason: "startup" }, ctx);

	await factoryCmd.handler("publish --template mine", ctx);
	assert.equal(editorCalls.length, 1, JSON.stringify(notifications));
	assert.ok(editorCalls[0]!.title.includes(join(f.projectDir, "mine.json")), editorCalls[0]!.title);
	assert.equal(JSON.parse(editorCalls[0]!.prefill!).draft.task, "my task");
	assert.equal(JSON.parse(editorCalls[0]!.prefill!).draft.project_cwd, f.projectCwd);

	await factoryCmd.handler("publish --template=theirs", ctx);
	assert.equal(JSON.parse(editorCalls[1]!.prefill!).draft.task, "their task");

	await factoryCmd.handler("publish --template review-droid", ctx);
	assert.match(editorCalls[2]!.title, /bundled/);

	// The confirm dialog names the source and path, so a shadowed blueprint is visible at the last gate.
	const confirms: Array<[string, string]> = [];
	const ui = ctx.ui as { confirm: (title: string, msg: string) => Promise<boolean>; editor: (title: string, prefill?: string) => Promise<string | undefined> };
	ui.editor = async (_title, prefill) => prefill;
	ui.confirm = async (title, msg) => { confirms.push([title, msg]); return false; };
	await factoryCmd.handler("publish --template mine", ctx);
	assert.equal(confirms.length, 1);
	assert.ok(confirms[0]![1].includes("project") && confirms[0]![1].includes(join(f.projectDir, "mine.json")), confirms[0]![1]);

	// Completion and publish agree on the global folder even when the process environment differs.
	const otherAgentDir = join(f.root, "other-agent");
	mkdirSync(join(otherAgentDir, "factory", "templates"), { recursive: true });
	writeFileSync(join(otherAgentDir, "factory", "templates", "elsewhere.json"), minimal("elsewhere"));
	process.env.PI_CODING_AGENT_DIR = otherAgentDir;
	assert.ok(factoryCmd.getArgumentCompletions("publish --template ")!.some(c => c.label === "elsewhere"));
	process.env.PI_CODING_AGENT_DIR = f.agentDir;

	// A headless session reports the missing UI before touching any blueprint file.
	writeFileSync(join(f.projectDir, "broken.json"), "{ not json");
	notifications.length = 0;
	await factoryCmd.handler("publish --template broken", { ...ctx, hasUI: false });
	assert.match(notifications.at(-1)![0], /interactive confirmation/);

	const completions = factoryCmd.getArgumentCompletions("publish --template ")!;
	const byName = new Map(completions.map(c => [c.value.replace("publish --template ", ""), c]));
	assert.match(byName.get("mine")?.description ?? "", /project/);
	assert.match(byName.get("theirs")?.description ?? "", /global/);
	assert.match(byName.get("review-droid")?.description ?? "", /bundled/);
	assert.ok(factoryCmd.getArgumentCompletions("publish --template m")!.every(c => c.label!.startsWith("m")));
});
