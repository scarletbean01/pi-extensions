import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateDraftShape } from "../factory/draft.ts";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { BootstrapService, type GenerateRequest } from "./lifecycle.ts";
import { serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const { default: registerBootstrap } = await import("../bootstrap.ts");

const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
const sessionModel = { provider: "session-provider", id: "session-model", thinkingLevel: "medium" };

function createFixture(t: test.TestContext, options: {
	modelAliases?: Record<string, { model: string; thinking?: string }>;
	projectWriteScope?: "warning_only" | "blocking";
} = {}) {
	const root = mkdtempSync(join(tmpdir(), "factory-templates-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const stateDir = join(root, "state");
	const dbPath = join(root, "factory.sqlite");
	for (const dir of [join(cwd, ".pi"), join(home, ".pi", "agent"), bin, stateDir]) {
		mkdirSync(dir, { recursive: true });
	}
	writeFileSync(join(cwd, "README.md"), "# Fixture\n");
	for (const name of ["pi", "herdr"]) {
		writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	}
	const projectConfig: Record<string, unknown> = {};
	if (options.modelAliases) projectConfig.modelAliases = options.modelAliases;
	if (options.projectWriteScope) projectConfig.writeScope = { mode: options.projectWriteScope };
	if (Object.keys(projectConfig).length > 0) {
		writeFileSync(join(cwd, ".pi", "bootstrap.json"), JSON.stringify(projectConfig, null, 2));
	}
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: home,
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		PI_BOOTSTRAP_STATE_DIR: stateDir,
		PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
	};
	const service = new BootstrapService({
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		extensionDir,
		stateDir,
		home,
		env,
	});
	const ops = () => factoryOperations(dbPath, service);
	return { root, cwd, home, bin, stateDir, dbPath, env, service, ops };
}

test("inline personas resolve from the draft, write nothing to agents dirs, and never collide with operator personas", t => {
	const f = createFixture(t, {
		modelAliases: {
			fast: { model: "test-provider/fast-model", thinking: "low" },
			reason: { model: "test-provider/reason-model", thinking: "high" },
		},
	});
	// Create an operator persona with the same name ("reviewer") that would collide or fail if loaded.
	const projectAgents = join(f.cwd, ".pi", "agents");
	const globalAgents = join(f.home, ".pi", "agent", "agents");
	mkdirSync(projectAgents, { recursive: true });
	mkdirSync(globalAgents, { recursive: true });
	writeFileSync(
		join(projectAgents, "reviewer.md"),
		"---\nname: reviewer\ntools: edit, write\nmodel: nonexistent-operator-alias\n---\nOperator persona prompt that must NOT be used.\n",
	);

	const draft = {
		topology: "graph",
		task: "Review inline",
		project_cwd: f.cwd,
		write_scope_mode: "blocking",
		personas: {
			reviewer: {
				description: "Inline read-only reviewer",
				tools: ["read", "grep", "find", "ls"],
				model: "reason",
				thinking: "high",
				system_prompt: "Inline reviewer prompt: inspect changes and do not edit files.",
			},
		},
		agents: [
			{
				node_id: "reviewer",
				persona: "reviewer",
				read_paths: ["."],
				write_paths: [],
				sub_task: "Review the diff",
			},
		],
	} as unknown as GenerateRequest;

	validateDraftShape(draft);
	const preview = f.service.plan(draft, sessionModel);
	assert.equal(preview.agents[0]?.persona_name, "reviewer");
	assert.equal(preview.agents[0]?.model, "test-provider/reason-model");
	assert.deepEqual(preview.agents[0]?.tools, ["read", "grep", "find", "ls"]);

	const published = f.ops()({ action: "publish", name: "inline-test", draft, sessionModel });
	const inspected = f.ops()({ action: "inspect", factory_id: published.factory_id });
	const retained = inspected.definition.agents[0];
	assert.ok(retained && !("kind" in retained && retained.kind === "command"));
	assert.equal(retained.persona_name, "reviewer");
	assert.equal(retained.system_prompt, "Inline reviewer prompt: inspect changes and do not edit files.");
	assert.equal(retained.model, "test-provider/reason-model");
	assert.deepEqual(retained.tools, { mode: "declared", names: ["read", "grep", "find", "ls"] });
	assert.deepEqual(retained.skills, { mode: "declared", names: [] });

	// Nothing was written to project or global agents directories.
	assert.deepEqual(readdirSync(projectAgents), ["reviewer.md"]);
	assert.deepEqual(readdirSync(globalAgents), []);
});

test("bundled catalog lists review-droid, code-droid-fast, and code-droid-verified, rejects unknown template names listing catalog, and validates review-droid through dry-run and publish", async t => {
	const { listBundledTemplates, materializeTemplateDraft } = await import("../factory/templates.ts");
	assert.deepEqual(listBundledTemplates(), ["review-droid", "code-droid-fast", "code-droid-verified"]);

	const f = createFixture(t, {
		modelAliases: {
			fast: { model: "test-provider/fast-model", thinking: "low" },
			reason: { model: "test-provider/reason-model", thinking: "high" },
		},
		projectWriteScope: "warning_only",
	});

	assert.throws(
		() => materializeTemplateDraft("nonexistent-template", { projectCwd: f.cwd }),
		err => err instanceof Error && /nonexistent-template/.test(err.message) && /review-droid/.test(err.message),
	);

	const draft = materializeTemplateDraft("review-droid", { projectCwd: f.cwd });
	validateDraftShape(draft);

	// Dry run through launch planner
	const preview = f.service.plan(draft, sessionModel);
	assert.equal(preview.topology, "graph");
	assert.equal(preview.write_scope_mode, "blocking");
	assert.equal(preview.warnings ?? undefined, undefined, `unexpected warnings: ${JSON.stringify(preview.warnings)}`);

	const byNode = new Map(preview.agents.map(a => [a.node_id, a]));
	assert.deepEqual([...byNode.keys()], [
		"context-mapper",
		"correctness-reviewer",
		"security-boundary-reviewer",
		"mutation-probe-reviewer",
		"review-synthesizer",
	]);
	assert.equal(byNode.get("context-mapper")?.model, "test-provider/fast-model");
	assert.equal(byNode.get("correctness-reviewer")?.model, "test-provider/reason-model");
	assert.equal(byNode.get("security-boundary-reviewer")?.model, "test-provider/reason-model");
	assert.equal(byNode.get("mutation-probe-reviewer")?.model, "test-provider/reason-model");
	assert.equal(byNode.get("review-synthesizer")?.model, "test-provider/reason-model");

	for (const node of preview.agents) {
		assert.deepEqual(node.write_paths, [], `${node.node_id} must declare empty write scope`);
		assert.deepEqual(node.allowed_skills, [], `${node.node_id} must have no ambient skills`);
		assert.ok(!node.tools?.includes("edit") && !node.tools?.includes("write"), `${node.node_id} must not have edit/write tools`);
		if (node.node_id === "mutation-probe-reviewer") {
			assert.ok(node.tools?.includes("bash"), "mutation-probe-reviewer must have shell access for scratch probe");
		} else {
			assert.ok(!node.tools?.includes("bash"), `${node.node_id} must not have bash`);
		}
	}

	const synth = byNode.get("review-synthesizer")!;
	assert.equal(synth.join_policy, "all_success");
	assert.deepEqual(synth.inbound_edges, [
		"context-mapper",
		"correctness-reviewer",
		"security-boundary-reviewer",
		"mutation-probe-reviewer",
	]);
	assert.equal(synth.decision, undefined);
	assert.deepEqual(synth.output_contract?.required_fields, [
		"summary",
		"risk_class",
		"findings",
		"uncovered_acceptance_gaps",
	]);
	assert.equal(synth.output_contract?.properties?.verdict, undefined);

	// Publish freezes blocking Write scope and cannot be weakened by live project warning_only policy.
	const published = f.ops()({ action: "publish", name: "review-droid", draft, sessionModel });
	const inspected = f.ops()({ action: "inspect", factory_id: published.factory_id });
	assert.equal(inspected.definition.write_scope_mode, "blocking");
	const preparedFromRetained = f.service.prepareFromDefinition(inspected.definition, { checkHerdrEnv: false });
	assert.equal(preparedFromRetained.writeScope.mode, "blocking");

	for (const agent of inspected.definition.agents) {
		assert.ok(!("kind" in agent && agent.kind === "command"));
		assert.deepEqual(agent.skills, { mode: "declared", names: [] });
	}
});

test("publishing review-droid fails naming missing model alias with no fallback to sessionModel", async t => {
	const { materializeTemplateDraft } = await import("../factory/templates.ts");
	// Case 1: fast is missing
	const fMissingFast = createFixture(t, {
		modelAliases: { reason: { model: "test-provider/reason-model", thinking: "high" } },
	});
	assert.throws(
		() => fMissingFast.ops()({
			action: "publish",
			name: "missing-fast",
			draft: materializeTemplateDraft("review-droid", { projectCwd: fMissingFast.cwd }),
			sessionModel,
		}),
		/fast/,
	);
	// Case 2: reason is missing
	const fMissingReason = createFixture(t, {
		modelAliases: { fast: { model: "test-provider/fast-model", thinking: "low" } },
	});
	assert.throws(
		() => fMissingReason.ops()({
			action: "publish",
			name: "missing-reason",
			draft: materializeTemplateDraft("review-droid", { projectCwd: fMissingReason.cwd }),
			sessionModel,
		}),
		/reason/,
	);
});

test("/factory publish --template pre-fills editor, requires confirmation, handles unknown names, and keeps plain /factory publish unchanged", async t => {
	const f = createFixture(t, {
		modelAliases: {
			fast: { model: "test-provider/fast-model", thinking: "low" },
			reason: { model: "test-provider/reason-model", thinking: "high" },
		},
	});
	writeFileSync(join(f.cwd, "coms.ts"), ""); // Unused; ensure extension dir coms.ts is resolved.
	const saved = {
		HOME: process.env.HOME,
		PATH: process.env.PATH,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
	};
	const factoryStateDir = join(f.root, "factory-state");
	mkdirSync(factoryStateDir, { recursive: true });
	process.env.HOME = f.home;
	process.env.PATH = f.env.PATH;
	process.env.PI_BOOTSTRAP_STATE_DIR = f.stateDir;
	process.env.PI_CODING_AGENT_DIR = join(f.home, ".pi", "agent");
	process.env.PI_FACTORY_STATE_DIR = factoryStateDir;
	t.after(() => {
		process.env.HOME = saved.HOME;
		process.env.PATH = saved.PATH;
		if (saved.PI_BOOTSTRAP_STATE_DIR === undefined) delete process.env.PI_BOOTSTRAP_STATE_DIR;
		else process.env.PI_BOOTSTRAP_STATE_DIR = saved.PI_BOOTSTRAP_STATE_DIR;
		if (saved.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved.PI_CODING_AGENT_DIR;
		if (saved.PI_FACTORY_STATE_DIR === undefined) delete process.env.PI_FACTORY_STATE_DIR;
		else process.env.PI_FACTORY_STATE_DIR = saved.PI_FACTORY_STATE_DIR;
	});

	interface CompletionItem { value: string; label?: string; description?: string }
	interface FakeCommandCtx {
		cwd: string;
		hasUI: boolean;
		model: { provider: string; id: string };
		thinkingLevel: string;
		isProjectTrusted: () => boolean;
		sessionManager: { getSessionId: () => string; getSessionFile: () => string };
		ui: {
			notify: (msg: string, level: string) => void;
			editor: (title: string, prefill?: string) => Promise<string | undefined>;
			confirm: (title: string, msg: string) => Promise<boolean>;
			setStatus: () => void;
		};
	}
	interface FakeCommand {
		handler: (args: string, ctx: FakeCommandCtx) => Promise<void>;
		getArgumentCompletions: (prefix: string) => CompletionItem[] | null;
	}
	interface FakeTool {
		name: string;
		execute: (callId: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: FakeCommandCtx) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
	}
	const commands = new Map<string, FakeCommand>();
	const tools = new Map<string, FakeTool>();
	const fakePi = {
		registerTool: (tool: FakeTool) => tools.set(tool.name, tool),
		registerCommand: (name: string, cmd: FakeCommand) => commands.set(name, cmd),
		on: () => {},
		sendMessage: () => {},
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		getActiveTools: () => [] as string[],
		setActiveTools: () => {},
	};
	registerBootstrap(fakePi as unknown as Parameters<typeof registerBootstrap>[0]);
	const factoryCmd = commands.get("factory")!;
	assert.ok(factoryCmd);

	const makeCtx = (overrides: {
		editor?: (title: string, prefill?: string) => Promise<string | undefined>;
		confirm?: (title: string, msg: string) => Promise<boolean>;
	} = {}) => {
		const notifications: Array<[string, string]> = [];
		const ctx: FakeCommandCtx = {
			cwd: f.cwd,
			hasUI: true,
			model: { provider: sessionModel.provider, id: sessionModel.id },
			thinkingLevel: sessionModel.thinkingLevel,
			isProjectTrusted: () => true,
			sessionManager: {
				getSessionId: () => "sess-1",
				getSessionFile: () => join(f.root, "sess.jsonl"),
			},
			ui: {
				notify: (msg: string, level: string) => notifications.push([msg, level]),
				editor: overrides.editor ?? (async (_title, prefill) => prefill),
				confirm: overrides.confirm ?? (async () => true),
				setStatus: () => {},
			},
		};
		return { ctx, notifications };
	};

	const factoryDb = join(factoryStateDir, "factories.sqlite");

	// 1. Unknown template fails listing catalog without opening editor or creating SQLite store
	const unknownRun = makeCtx({
		editor: async () => { throw new Error("editor must not open for unknown template"); },
	});
	await factoryCmd.handler("publish --template does-not-exist", unknownRun.ctx);
	assert.equal(unknownRun.notifications.at(-1)?.[1], "error");
	assert.match(unknownRun.notifications.at(-1)?.[0] ?? "", /does-not-exist[\s\S]*review-droid/);
	assert.equal(existsSync(factoryDb), false);

	// 2. Cancelling editor writes nothing
	let seenPrefill: string | undefined;
	const cancelEditorRun = makeCtx({
		editor: async (_title, prefill) => { seenPrefill = prefill; return undefined; },
		confirm: async () => { throw new Error("confirm must not run on editor cancel"); },
	});
	await factoryCmd.handler("publish --template review-droid", cancelEditorRun.ctx);
	assert.ok(seenPrefill, "expected prefill JSON");
	const parsedPrefill = JSON.parse(seenPrefill!) as { name: string; draft: GenerateRequest };
	assert.equal(parsedPrefill.name, "review-droid");
	assert.equal(parsedPrefill.draft.project_cwd, f.cwd);
	assert.equal(existsSync(factoryDb), false);

	// 3. Declining confirmation writes nothing
	const declineConfirmRun = makeCtx({
		editor: async (_title, prefill) => prefill,
		confirm: async () => false,
	});
	await factoryCmd.handler("publish --template review-droid", declineConfirmRun.ctx);
	assert.equal(existsSync(factoryDb), false);

	// 4. Confirming commits v1 without writing to .pi/agents/
	const confirmRun = makeCtx({
		editor: async (_title, prefill) => prefill,
		confirm: async () => true,
	});
	await factoryCmd.handler("publish --template review-droid", confirmRun.ctx);
	assert.equal(confirmRun.notifications.at(-1)?.[1], "info", confirmRun.notifications.at(-1)?.[0]);
	const created = JSON.parse(confirmRun.notifications.at(-1)![0]) as { factory_id: string; name: string; current_version: string };
	assert.equal(created.name, "review-droid");
	assert.equal(created.current_version, "v1");
	assert.equal(existsSync(join(f.cwd, ".pi", "agents")), false);

	// 5. Plain /factory publish passes undefined prefill
	let plainPrefill: string | undefined = "sentinel";
	const plainRun = makeCtx({
		editor: async (_title, prefill) => { plainPrefill = prefill; return undefined; },
	});
	await factoryCmd.handler("publish", plainRun.ctx);
	assert.equal(plainPrefill, undefined);

	// 6. Completions suggest --template and review-droid (including empty prefix and --template= form)
	const emptyCompletions = factoryCmd.getArgumentCompletions("publish ");
	assert.ok(emptyCompletions?.some(c => c.value === "publish --template"));
	const flagCompletions = factoryCmd.getArgumentCompletions("publish --");
	assert.ok(flagCompletions?.some(c => c.value === "publish --template"));
	const tplCompletions = factoryCmd.getArgumentCompletions("publish --template ");
	assert.ok(tplCompletions?.some(c => c.value === "publish --template review-droid"));
	assert.ok(tplCompletions?.some(c => c.value === "publish --template code-droid-fast"));
	assert.ok(tplCompletions?.some(c => c.value === "publish --template code-droid-verified"));
	const tplEqCompletions = factoryCmd.getArgumentCompletions("publish --template=");
	assert.ok(tplEqCompletions?.some(c => c.value === "publish --template=review-droid"));
	assert.ok(tplEqCompletions?.some(c => c.value === "publish --template=code-droid-fast"));
	assert.ok(tplEqCompletions?.some(c => c.value === "publish --template=code-droid-verified"));

	// 7. Direct bootstrap_generate and staged/direct service paths reject inline personas (S1)
	const generateTool = tools.get("bootstrap_generate")!;
	assert.ok(generateTool);
	const baseDirect = {
		topology: "graph",
		task: "Direct with inline personas must fail",
		project_cwd: f.cwd,
		personas: { r: { system_prompt: "Inline prompt", model: "reason" } },
		agents: [{ node_id: "r", persona: "r", sub_task: "Review" }],
	};
	for (const dryRun of [true, false]) {
		const res = await generateTool.execute("call-inline", { ...baseDirect, dry_run: dryRun }, undefined, undefined, makeCtx().ctx);
		assert.equal(res.isError, true, `expected error for dry_run=${dryRun}`);
		assert.match(res.content[0]?.text ?? "", /Inline "personas" are only supported on Factory drafts/);
	}
	assert.throws(() => f.service.stagePlan(baseDirect as unknown as GenerateRequest, sessionModel), /Inline "personas" are only supported on Factory drafts/);
	await assert.rejects(() => f.service.generate(baseDirect as unknown as GenerateRequest, sessionModel), /Inline "personas" are only supported on Factory drafts/);
});

test("review-droid runtime: read-only write fails mechanically, blocks review-synthesizer with named cause, and clean fan-out admits synthesizer", async t => {
	const { materializeTemplateDraft } = await import("../factory/templates.ts");

	// Run 1: a read-only reviewer writes into project_cwd -> fails under blocking write scope -> blocks synthesizer with named cause.
	const fFail = serviceFixture(t, ["context-mapper"], { independentStateRoots: true });
	writeFileSync(
		join(fFail.cwd, ".pi", "bootstrap.json"),
		JSON.stringify({
			modelAliases: {
				fast: { model: "test-provider/fast-model", thinking: "low" },
				reason: { model: "test-provider/reason-model", thinking: "high" },
			},
			writeScope: { mode: "warning_only" }, // Must NOT weaken review-droid's frozen blocking mode
		}),
	);
	writeFileSync(
		join(fFail.cwd, ".pi", "agents", "context-mapper.md"),
		"---\nname: context-mapper\ntools: edit, write\nmodel: nonexistent-alias\n---\nOperator persona must be ignored.\n",
	);
	writeFileSync(join(fFail.cwd, "tracked.txt"), "before\n");

	const dbFail = join(fFail.root, "factory-fail.sqlite");
	const opsFail = () => factoryOperations(dbFail, fFail.service);
	const draftFail = materializeTemplateDraft("review-droid", { projectCwd: fFail.cwd });
	const facFail = opsFail()({ action: "publish", name: "review-droid-fail", draft: draftFail, sessionModel });
	const authFail = createManagerAuthority();
	opsFail()({ action: "resume", factory_id: facFail.factory_id, authority: authFail });
	opsFail()({ action: "submit", factory_id: facFail.factory_id, reference: "run-fail", brief: "Review PR #1", authority: authFail });
	const runFail = await opsFail()({ action: "launch", factory_id: facFail.factory_id, authority: authFail });
	assert.equal(runFail.manifest.write_scope_mode, "blocking");

	const fastModel = { provider: "test-provider", id: "fast-model" };
	const reasonModel = { provider: "test-provider", id: "reason-model" };
	const fakeRegisteredTools = ["read", "grep", "find", "ls", "bash", "coms_send"];
	const cfgByNodeFail = new Map(runFail.manifest.pane_manifest.map(e => [e.node_id, join(runFail.manifest.session_dir, `${e.instance_id}.config.json`)]));
	const mapperFail = await workerFromConfig(t, cfgByNodeFail.get("context-mapper")!, { model: fastModel, tools: fakeRegisteredTools });
	const correctnessFail = await workerFromConfig(t, cfgByNodeFail.get("correctness-reviewer")!, { model: reasonModel, tools: fakeRegisteredTools });
	const securityFail = await workerFromConfig(t, cfgByNodeFail.get("security-boundary-reviewer")!, { model: reasonModel, tools: fakeRegisteredTools });
	const probeFail = await workerFromConfig(t, cfgByNodeFail.get("mutation-probe-reviewer")!, { model: reasonModel, tools: fakeRegisteredTools });
	const synthFail = await workerFromConfig(t, cfgByNodeFail.get("review-synthesizer")!, { model: reasonModel, tools: fakeRegisteredTools });

	// Confirm inline persona won over operator .pi/agents/context-mapper.md
	assert.ok(!mapperFail.config.persona.includes("Operator persona must be ignored"));
	assert.deepEqual(mapperFail.config.tools, ["read", "grep", "find", "ls"]);

	await Promise.all([mapperFail.start(), correctnessFail.start(), securityFail.start(), probeFail.start(), synthFail.start()]);
	// Run sequential turns under blocking exclusive observation
	await mapperFail.beforeStart();
	await mapperFail.complete({ summary: "mapped", detail: "context mapped", status: "success" });

	await correctnessFail.beforeStart();
	await correctnessFail.complete({ summary: "correctness ok", detail: "no bugs", status: "success" });

	await securityFail.beforeStart();
	await securityFail.complete({ summary: "security ok", detail: "no boundary issues", status: "success" });

	await probeFail.beforeStart();
	// Read-only mutation-probe-reviewer violates write_paths: [] by writing inside project_cwd
	writeFileSync(join(fFail.cwd, "tracked.txt"), "mutated real checkout!\n");
	await probeFail.complete({ summary: "probe done", detail: "wrote real checkout", status: "success" });

	// Wait for predecessor watcher on synthesizer to block it
	await new Promise(resolve => setTimeout(resolve, 1200));
	const failStatus = fFail.service.status(runFail.task_id, fFail.cwd);
	const failByNode = new Map(failStatus.agents.map(a => [a.node_id, a]));
	assert.equal(failByNode.get("mutation-probe-reviewer")?.execution, "failed");
	assert.equal(failByNode.get("mutation-probe-reviewer")?.write_scope?.status, "violation");
	assert.deepEqual(failByNode.get("mutation-probe-reviewer")?.write_scope?.violations, ["tracked.txt"]);
	const synthFailState = failByNode.get("review-synthesizer")!;
	assert.equal(synthFailState.execution, "blocked");
	assert.ok(synthFailState.execution_causes.some(c => c.node_id === "mutation-probe-reviewer"), `expected named cause for mutation-probe-reviewer, got ${JSON.stringify(synthFailState.execution_causes)}`);
	// Synthesizer never ran
	assert.equal(synthFailState.result_status, undefined);

	// Run 2: all 4 reviewers succeed cleanly -> review-synthesizer is admitted and completes with advisory structured output.
	const fOk = serviceFixture(t, [], { independentStateRoots: true });
	writeFileSync(
		join(fOk.cwd, ".pi", "bootstrap.json"),
		JSON.stringify({
			modelAliases: {
				fast: { model: "test-provider/fast-model", thinking: "low" },
				reason: { model: "test-provider/reason-model", thinking: "high" },
			},
		}),
	);
	const dbOk = join(fOk.root, "factory-ok.sqlite");
	const opsOk = () => factoryOperations(dbOk, fOk.service);
	const facOk = opsOk()({ action: "publish", name: "review-droid-ok", draft: materializeTemplateDraft("review-droid", { projectCwd: fOk.cwd }), sessionModel });
	const authOk = createManagerAuthority();
	opsOk()({ action: "resume", factory_id: facOk.factory_id, authority: authOk });
	opsOk()({ action: "submit", factory_id: facOk.factory_id, reference: "run-ok", brief: "Review PR #2", authority: authOk });
	const runOk = await opsOk()({ action: "launch", factory_id: facOk.factory_id, authority: authOk });

	const cfgByNodeOk = new Map(runOk.manifest.pane_manifest.map(e => [e.node_id, join(runOk.manifest.session_dir, `${e.instance_id}.config.json`)]));
	const mapperOk = await workerFromConfig(t, cfgByNodeOk.get("context-mapper")!, { model: fastModel, tools: fakeRegisteredTools });
	const correctnessOk = await workerFromConfig(t, cfgByNodeOk.get("correctness-reviewer")!, { model: reasonModel, tools: fakeRegisteredTools });
	const securityOk = await workerFromConfig(t, cfgByNodeOk.get("security-boundary-reviewer")!, { model: reasonModel, tools: fakeRegisteredTools });
	const probeOk = await workerFromConfig(t, cfgByNodeOk.get("mutation-probe-reviewer")!, { model: reasonModel, tools: fakeRegisteredTools });
	const synthOk = await workerFromConfig(t, cfgByNodeOk.get("review-synthesizer")!, { model: reasonModel, tools: fakeRegisteredTools });

	await Promise.all([mapperOk.start(), correctnessOk.start(), securityOk.start(), probeOk.start(), synthOk.start()]);
	const synthMessages: Array<{ sender: string; content: unknown }> = [];
	for (const upstream of [mapperOk, correctnessOk, securityOk, probeOk]) {
		await upstream.beforeStart();
		await upstream.complete({ summary: `${upstream.config.node_id} clean`, detail: "ok", status: "success" });
		const sent = upstream.sent.findLast(c => c.name === "coms_send");
		assert.ok(sent, `${upstream.config.node_id} must send handoff to review-synthesizer`);
		synthMessages.push({ sender: `session-${upstream.config.instance_id}`, content: sent.params.prompt });
	}

	for (const msg of synthMessages) {
		await synthOk.beforeStart({
			systemPrompt: "BASE",
			messageType: "custom",
			message: { customType: "coms-inbound", details: { sender_session: msg.sender }, content: msg.content },
		});
	}
	const completedSynth = await synthOk.complete({
		summary: "Advisory review complete",
		detail: "Synthesized 4 parallel reviews",
		status: "success",
		outputs: {
			summary: "No blocking issues found",
			risk_class: "low",
			findings: [{ path: "src/app.ts", line: 12, severity: "advisory", finding: "Minor naming clarity", suggested_fix: "Rename helper" }],
			uncovered_acceptance_gaps: [],
		},
	});
	assert.equal(completedSynth.isError, undefined, JSON.stringify(completedSynth));

	const okStatus = fOk.service.status(runOk.task_id, fOk.cwd);
	assert.equal(okStatus.outcome.state, "succeeded");
	const reportOk = fOk.service.readOnlyReport(runOk.task_id, fOk.cwd);
	const synthEntry = reportOk.results.find(r => r.node_id === "review-synthesizer");
	assert.equal(synthEntry?.status, "success");
	assert.equal(synthEntry?.outputs?.risk_class, "low");
	assert.equal(synthEntry?.outputs?.summary, "No blocking issues found");
	assert.equal(synthEntry?.outputs?.verdict, undefined);
});

test("inline persona schema rejects malformed entries and bundled catalog only references fast/build/reason aliases", async t => {
	const { listBundledTemplates, materializeTemplateDraft } = await import("../factory/templates.ts");
	const allowedAliases = new Set(["fast", "build", "reason"]);
	for (const name of listBundledTemplates()) {
		const draft = materializeTemplateDraft(name, { projectCwd: "/tmp/example-cwd" });
		assert.ok(draft.personas, `${name} must declare inline personas`);
		for (const [personaName, persona] of Object.entries(draft.personas)) {
			assert.ok(persona.model && allowedAliases.has(persona.model), `${name}.${personaName} model ${JSON.stringify(persona.model)} must be one of fast, build, reason`);
			assert.equal(persona.skills, undefined, `${name}.${personaName} must not declare skills`);
			assert.equal(persona.inherit_skills, undefined, `${name}.${personaName} must not enable inherit_skills`);
		}
	}

	const f = createFixture(t);
	const base = (personas: unknown) => ({
		topology: "graph",
		task: "Bad inline persona",
		project_cwd: f.cwd,
		personas,
		agents: [{ node_id: "r", persona: "r", sub_task: "review" }],
	});
	assert.throws(() => validateDraftShape(base("not-an-object")), /personas must be an object/);
	assert.throws(() => validateDraftShape(base({ r: { system_prompt: "ok", bogus: true } })), /unknown setting "bogus"/);
	assert.throws(() => validateDraftShape(base({ r: { system_prompt: "ok", tools: null } })), /cannot be null/);
	assert.throws(() => validateDraftShape(base({ r: { system_prompt: "   " } })), /system_prompt/);
	assert.throws(() => validateDraftShape(base({ r: { system_prompt: "ok", skills: ["a"], inherit_skills: true } })), /inherit_skills/);
	assert.throws(() => validateDraftShape(base({ r: { system_prompt: "ok", skills: ["none"] } })), /"none"/);
	assert.throws(() => validateDraftShape(base(JSON.parse('{"__proto__":{"system_prompt":"ok"}}'))), /__proto__/);
});

test("code-droid-fast validates through dry-run and publish with blocking write scope, alias refusal, and shared test-author/acceptance-auditor definitions", async t => {
	const { materializeTemplateDraft, composeTemplateDraft } = await import("../factory/templates.ts");
	const f = createFixture(t, {
		modelAliases: {
			fast: { model: "test-provider/fast-model", thinking: "low" },
			build: { model: "test-provider/build-model", thinking: "medium" },
			reason: { model: "test-provider/reason-model", thinking: "high" },
		},
		projectWriteScope: "warning_only",
	});

	const draft = materializeTemplateDraft("code-droid-fast", { projectCwd: f.cwd });
	validateDraftShape(draft);

	const preview = f.service.plan(draft, sessionModel);
	assert.equal(preview.topology, "graph");
	assert.equal(preview.write_scope_mode, "blocking");
	assert.equal(preview.lanes, undefined, "templates must ship no Risk lane globs");
	assert.equal(preview.warnings ?? undefined, undefined, `unexpected warnings: ${JSON.stringify(preview.warnings)}`);

	const byNode = new Map(preview.agents.map(a => [a.node_id, a]));
	assert.deepEqual([...byNode.keys()], [
		"scout",
		"test-author",
		"pre-build-check",
		"implementer",
		"verify-cmd",
		"acceptance-auditor",
	]);
	assert.equal(byNode.get("scout")?.model, "test-provider/fast-model");
	assert.deepEqual(byNode.get("scout")?.write_paths, []);
	assert.equal(byNode.get("test-author")?.model, "test-provider/build-model");
	assert.deepEqual(byNode.get("test-author")?.inbound_edges, ["scout"]);
	assert.ok(byNode.get("test-author")?.write_paths?.length, "test-author must own test write_paths");
	assert.equal(byNode.get("pre-build-check")?.kind, "command");
	assert.deepEqual(byNode.get("pre-build-check")?.inbound_edges, ["test-author"]);
	assert.equal(byNode.get("implementer")?.model, "test-provider/build-model");
	assert.deepEqual(byNode.get("implementer")?.inbound_edges, ["pre-build-check"]);
	assert.ok(byNode.get("implementer")?.write_paths?.includes("src/**"));
	assert.equal(byNode.get("verify-cmd")?.kind, "command");
	assert.equal(byNode.get("verify-cmd")?.decision?.on_reject, "implementer");
	assert.deepEqual(byNode.get("verify-cmd")?.decision?.loop_body, ["implementer", "verify-cmd"]);
	assert.equal(byNode.get("acceptance-auditor")?.model, "test-provider/reason-model");
	assert.deepEqual(byNode.get("acceptance-auditor")?.write_paths, []);
	assert.equal(byNode.get("acceptance-auditor")?.decision, undefined);
	assert.deepEqual(byNode.get("acceptance-auditor")?.outbound_edges, []);
	assert.deepEqual(byNode.get("acceptance-auditor")?.output_contract?.required_fields, [
		"covered_criteria",
		"uncovered_criteria",
		"tautological_or_weak_tests",
	]);

	// Publish freezes blocking Write scope and fails naming any missing alias (fast, build, reason)
	const published = f.ops()({ action: "publish", name: "code-droid-fast", draft, sessionModel });
	const inspected = f.ops()({ action: "inspect", factory_id: published.factory_id });
	assert.equal(inspected.definition.write_scope_mode, "blocking");
	assert.equal(f.service.prepareFromDefinition(inspected.definition, { checkHerdrEnv: false }).writeScope.mode, "blocking");

	for (const missingAlias of ["fast", "build", "reason"] as const) {
		const partialAliases: Record<string, { model: string; thinking?: string }> = {
			fast: { model: "test-provider/fast-model", thinking: "low" },
			build: { model: "test-provider/build-model", thinking: "medium" },
			reason: { model: "test-provider/reason-model", thinking: "high" },
		};
		delete partialAliases[missingAlias];
		const fMissing = createFixture(t, { modelAliases: partialAliases });
		assert.throws(
			() => fMissing.ops()({
				action: "publish",
				name: `missing-${missingAlias}`,
				draft: materializeTemplateDraft("code-droid-fast", { projectCwd: fMissing.cwd }),
				sessionModel,
			}),
			new RegExp(missingAlias),
		);
	}

	// Sharing invariant: code-droid-fast JSON references the shared fragment rather than duplicating test-author / acceptance-auditor,
	// and composing a second blueprint (ticket 03 shape) yields identical test-author & acceptance-auditor definitions.
	const rawFast = JSON.parse(
		(await import("node:fs")).readFileSync(new URL("../factory/templates/code-droid-fast.json", import.meta.url), "utf8"),
	) as { personas?: Record<string, unknown>; agents: Array<{ $shared?: string; node_id?: string }> };
	assert.equal(rawFast.personas?.["test-author"], undefined, "code-droid-fast.json must not copy test-author persona");
	assert.equal(rawFast.personas?.["acceptance-auditor"], undefined, "code-droid-fast.json must not copy acceptance-auditor persona");
	assert.ok(rawFast.agents.some(a => a.$shared === "test-author"));
	assert.ok(rawFast.agents.some(a => a.$shared === "acceptance-auditor"));

	const verifiedLikeDraft = composeTemplateDraft({
		topology: "graph",
		task: "Ticket 03 shape reuse check",
		write_scope_mode: "blocking",
		personas: {
			scout: { description: "scout", tools: ["read"], model: "fast", thinking: "low", system_prompt: "Scout" },
			planner: { description: "planner", tools: ["read"], model: "reason", thinking: "high", system_prompt: "Plan" },
			implementer: { description: "impl", tools: ["read", "edit", "write"], model: "build", thinking: "medium", system_prompt: "Implement" },
			reviewer: { description: "rev", tools: ["read"], model: "reason", thinking: "high", system_prompt: "Review" },
		},
		agents: [
			{ node_id: "scout", persona: "scout", read_paths: ["."], write_paths: [], sub_task: "Scout" },
			{ node_id: "planner", persona: "planner", depends_on: ["scout"], read_paths: ["."], write_paths: [], sub_task: "Plan" },
			{ $shared: "test-author", depends_on: ["planner"] },
			{ node_id: "implementer", persona: "implementer", depends_on: ["test-author"], read_paths: ["."], write_paths: ["src/**"], sub_task: "Impl" },
			{ node_id: "reviewer", persona: "reviewer", depends_on: ["implementer"], read_paths: ["."], write_paths: [], sub_task: "Rev", decision: { on_reject: "implementer", max_revisions: 3 } },
			{ $shared: "acceptance-auditor", depends_on: ["reviewer"] },
		],
	}, { projectCwd: f.cwd });
	assert.deepEqual(verifiedLikeDraft.personas?.["test-author"], draft.personas?.["test-author"]);
	assert.deepEqual(verifiedLikeDraft.personas?.["acceptance-auditor"], draft.personas?.["acceptance-auditor"]);
	const fastAuthor = draft.agents.find(a => a.node_id === "test-author")!;
	const verifiedAuthor = verifiedLikeDraft.agents.find(a => a.node_id === "test-author")!;
	assert.deepEqual({ ...verifiedAuthor, depends_on: undefined }, { ...fastAuthor, depends_on: undefined });
	const fastAuditor = draft.agents.find(a => a.node_id === "acceptance-auditor")!;
	const verifiedAuditor = verifiedLikeDraft.agents.find(a => a.node_id === "acceptance-auditor")!;
	assert.deepEqual({ ...verifiedAuditor, depends_on: undefined }, { ...fastAuditor, depends_on: undefined });
});

test("code-droid-verified validates through dry-run and publish with gated reviewer, planner contract, blocking write scope, disjoint scopes, and shared definitions", async t => {
	const { materializeTemplateDraft } = await import("../factory/templates.ts");
	const { evaluateWriteScopePaths } = await import("./write-scope.ts");
	const { PROTECTED_TEST_WRITE_PATHS } = await import("../factory/protected-test-gate.ts");

	const f = createFixture(t, {
		modelAliases: {
			fast: { model: "test-provider/fast-model", thinking: "low" },
			build: { model: "test-provider/build-model", thinking: "medium" },
			reason: { model: "test-provider/reason-model", thinking: "high" },
		},
		projectWriteScope: "warning_only",
	});

	const draft = materializeTemplateDraft("code-droid-verified", { projectCwd: f.cwd });
	validateDraftShape(draft);

	const preview = f.service.plan(draft, sessionModel);
	assert.equal(preview.topology, "graph");
	assert.equal(preview.write_scope_mode, "blocking");
	assert.equal(preview.lanes, undefined, "templates must ship no Risk lane globs");
	assert.equal(preview.warnings ?? undefined, undefined, `unexpected warnings: ${JSON.stringify(preview.warnings)}`);

	const byNode = new Map(preview.agents.map(a => [a.node_id, a]));
	assert.deepEqual([...byNode.keys()], [
		"scout",
		"planner",
		"test-author",
		"implementer",
		"reviewer",
		"acceptance-auditor",
	]);

	assert.equal(byNode.get("scout")?.model, "test-provider/fast-model");
	assert.deepEqual(byNode.get("scout")?.write_paths, []);
	assert.equal(byNode.get("planner")?.model, "test-provider/reason-model");
	assert.deepEqual(byNode.get("planner")?.inbound_edges, ["scout"]);
	assert.deepEqual(byNode.get("planner")?.write_paths, []);
	assert.deepEqual(byNode.get("planner")?.output_contract?.required_fields, ["subgoals", "acceptance_map"]);
	const rawPlanner = draft.agents.find(a => a.node_id === "planner")!;
	assert.ok(rawPlanner.intervention?.choices.length, "planner must allow optional human Direction request");
	assert.ok(!rawPlanner.intervention?.choices.some(c => c.route), "non-decision planner must not declare routing choices");

	assert.equal(byNode.get("test-author")?.model, "test-provider/build-model");
	assert.deepEqual(byNode.get("test-author")?.inbound_edges, ["planner"]);
	assert.deepEqual(byNode.get("test-author")?.write_paths, [...PROTECTED_TEST_WRITE_PATHS]);

	assert.equal(byNode.get("implementer")?.model, "test-provider/build-model");
	assert.deepEqual(byNode.get("implementer")?.inbound_edges, ["test-author"]);
	assert.deepEqual(byNode.get("implementer")?.write_paths, ["src/**"]);
	assert.ok(byNode.get("implementer")?.required_checks?.includes("typecheck"), "implementer must declare typecheck required check");
	assert.ok((byNode.get("implementer")?.required_checks?.length ?? 0) >= 2, "implementer must run protected test and typecheck checks");

	assert.equal(byNode.get("reviewer")?.model, "test-provider/reason-model");
	assert.deepEqual(byNode.get("reviewer")?.inbound_edges, ["implementer"]);
	assert.deepEqual(byNode.get("reviewer")?.write_paths, []);
	assert.equal(byNode.get("reviewer")?.decision?.on_reject, "implementer");
	assert.equal(byNode.get("reviewer")?.decision?.max_revisions, 3);
	assert.equal(byNode.get("reviewer")?.decision?.on_exhausted, "needs_attention");
	assert.deepEqual(byNode.get("reviewer")?.decision?.loop_body, ["implementer", "reviewer"]);
	const rawReviewer = draft.agents.find(a => a.node_id === "reviewer")!;
	assert.ok(rawReviewer.intervention?.choices.some(c => c.route === "approve"), "reviewer must carry route: approve intervention for closed risk lanes");
	assert.equal(rawReviewer.intervention?.require_route, undefined, "reviewer must not require human routing outside closed lanes");

	assert.equal(byNode.get("acceptance-auditor")?.model, "test-provider/reason-model");
	assert.deepEqual(byNode.get("acceptance-auditor")?.inbound_edges, ["reviewer"]);
	assert.deepEqual(byNode.get("acceptance-auditor")?.write_paths, []);
	assert.equal(byNode.get("acceptance-auditor")?.decision, undefined);
	assert.deepEqual(byNode.get("acceptance-auditor")?.outbound_edges, []);

	for (const node of preview.agents) {
		assert.deepEqual(node.allowed_skills, [], `${node.node_id} must have no ambient skills`);
	}

	// Disjoint write scopes exactly as pinned in ticket 02
	const testAuthorPaths = draft.agents.find(a => a.node_id === "test-author")?.write_paths ?? [];
	const implementerPaths = draft.agents.find(a => a.node_id === "implementer")?.write_paths ?? [];
	for (const candidate of ["src/app.ts", "src/foo.test.ts", "test/foo.test.ts", "test/helpers/mock.ts", "README.md"]) {
		const authorAllowed = evaluateWriteScopePaths([candidate], testAuthorPaths).length === 0;
		const implAllowed = evaluateWriteScopePaths([candidate], implementerPaths).length === 0;
		assert.equal(authorAllowed && implAllowed, false, `write scopes overlap on ${candidate}`);
	}

	// Publish freezes blocking Write scope and fails naming any missing alias (fast, build, reason)
	const published = f.ops()({ action: "publish", name: "code-droid-verified", draft, sessionModel });
	const inspected = f.ops()({ action: "inspect", factory_id: published.factory_id });
	assert.equal(inspected.definition.write_scope_mode, "blocking");
	assert.equal(f.service.prepareFromDefinition(inspected.definition, { checkHerdrEnv: false }).writeScope.mode, "blocking");

	for (const missingAlias of ["fast", "build", "reason"] as const) {
		const partialAliases: Record<string, { model: string; thinking?: string }> = {
			fast: { model: "test-provider/fast-model", thinking: "low" },
			build: { model: "test-provider/build-model", thinking: "medium" },
			reason: { model: "test-provider/reason-model", thinking: "high" },
		};
		delete partialAliases[missingAlias];
		const fMissing = createFixture(t, { modelAliases: partialAliases });
		assert.throws(
			() => fMissing.ops()({
				action: "publish",
				name: `verified-missing-${missingAlias}`,
				draft: materializeTemplateDraft("code-droid-verified", { projectCwd: fMissing.cwd }),
				sessionModel,
			}),
			new RegExp(missingAlias),
		);
	}

	// Shared fragment invariant: code-droid-verified.json references $shared rather than copying test-author / acceptance-auditor
	const rawVerified = JSON.parse(
		(await import("node:fs")).readFileSync(new URL("../factory/templates/code-droid-verified.json", import.meta.url), "utf8"),
	) as { personas?: Record<string, unknown>; agents: Array<{ $shared?: string; node_id?: string }> };
	assert.equal(rawVerified.personas?.["test-author"], undefined, "code-droid-verified.json must not copy test-author persona");
	assert.equal(rawVerified.personas?.["acceptance-auditor"], undefined, "code-droid-verified.json must not copy acceptance-auditor persona");
	assert.ok(rawVerified.agents.some(a => a.$shared === "test-author"));
	assert.ok(rawVerified.agents.some(a => a.$shared === "acceptance-auditor"));

	const fastDraft = materializeTemplateDraft("code-droid-fast", { projectCwd: f.cwd });
	assert.deepEqual(draft.personas?.["test-author"], fastDraft.personas?.["test-author"]);
	assert.deepEqual(draft.personas?.["acceptance-auditor"], fastDraft.personas?.["acceptance-auditor"]);
	assert.deepEqual(
		{ ...draft.agents.find(a => a.node_id === "test-author")!, depends_on: undefined },
		{ ...fastDraft.agents.find(a => a.node_id === "test-author")!, depends_on: undefined },
	);
	assert.deepEqual(
		{ ...draft.agents.find(a => a.node_id === "acceptance-auditor")!, depends_on: undefined },
		{ ...fastDraft.agents.find(a => a.node_id === "acceptance-auditor")!, depends_on: undefined },
	);
});

test("code-droid-verified runtime: gated reviewer on required checks, revision loop, blocking write scope, defective-test exhaustion, planner direction, and closed risk-lane approval", async t => {
	const { materializeTemplateDraft } = await import("../factory/templates.ts");
	const { notification } = await import("./test-support/chain-fixture.ts");

	const fastModel = { provider: "test-provider", id: "fast-model" };
	const buildModel = { provider: "test-provider", id: "build-model" };
	const reasonModel = { provider: "test-provider", id: "reason-model" };
	const fakeRegisteredTools = ["read", "grep", "find", "ls", "edit", "write", "bash", "coms_send"];

	const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 4000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (fn()) return;
			await new Promise(r => setTimeout(r, 25));
		}
		assert.fail(`Timed out waiting for ${label}`);
	};

	const launchVerified = async (
		name: string,
		initialFiles: Record<string, string>,
		options: {
			lanes?: { contained?: string[]; closed?: string[] };
			projectWriteScope?: "warning_only" | "blocking";
			customizeDraft?: (draft: GenerateRequest) => void;
		} = {},
	) => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		const bootstrapCfg: Record<string, unknown> = {
			modelAliases: {
				fast: { model: "test-provider/fast-model", thinking: "low" },
				build: { model: "test-provider/build-model", thinking: "medium" },
				reason: { model: "test-provider/reason-model", thinking: "high" },
			},
		};
		if (options.lanes) bootstrapCfg.lanes = options.lanes;
		if (options.projectWriteScope) bootstrapCfg.writeScope = { mode: options.projectWriteScope };
		writeFileSync(join(f.cwd, ".pi", "bootstrap.json"), JSON.stringify(bootstrapCfg));
		for (const [relPath, content] of Object.entries(initialFiles)) {
			const full = join(f.cwd, relPath);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
		const dbPath = join(f.root, `${name}.sqlite`);
		const ops = () => factoryOperations(dbPath, f.service);
		const draft = materializeTemplateDraft("code-droid-verified", { projectCwd: f.cwd });
		options.customizeDraft?.(draft);
		const fac = ops()({ action: "publish", name, draft, sessionModel });
		const auth = createManagerAuthority({ pi_session_id: `mgr-${name}`, pi_session_file: join(f.root, `${name}-mgr.jsonl`) });
		ops()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		ops()({
			action: "submit",
			factory_id: fac.factory_id,
			reference: `ref-${name}`,
			brief: "Implement parseValue('') rejection and whitespace trimming.",
			authority: auth,
		});
		const run = await ops()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		assert.equal(run.manifest.write_scope_mode, "blocking");

		const cfg = (nodeId: string) => {
			const entry = run.manifest.pane_manifest.find(e => e.node_id === nodeId)!;
			return join(run.manifest.session_dir, `${entry.instance_id}.config.json`);
		};
		const scout = await workerFromConfig(t, cfg("scout"), { model: fastModel, tools: fakeRegisteredTools });
		const planner = await workerFromConfig(t, cfg("planner"), { model: reasonModel, tools: fakeRegisteredTools });
		const testAuthor = await workerFromConfig(t, cfg("test-author"), { model: buildModel, tools: fakeRegisteredTools });
		const implementer = await workerFromConfig(t, cfg("implementer"), { model: buildModel, tools: fakeRegisteredTools });
		const reviewer = await workerFromConfig(t, cfg("reviewer"), { model: reasonModel, tools: fakeRegisteredTools });
		const auditor = await workerFromConfig(t, cfg("acceptance-auditor"), { model: reasonModel, tools: fakeRegisteredTools });
		await Promise.all([scout.start(), planner.start(), testAuthor.start(), implementer.start(), reviewer.start(), auditor.start()]);
		return { f, ops, fac, auth, run, scout, planner, testAuthor, implementer, reviewer, auditor };
	};

	const completeScoutAndPlanner = async (
		s: Awaited<ReturnType<typeof launchVerified>>,
		options: { withDirection?: boolean } = {},
	) => {
		await s.scout.beforeStart();
		await s.scout.complete({ status: "success", summary: "Mapped src/parser.ts", detail: "Scout complete" });

		await s.planner.beforeStart(notification(s.scout, s.planner));
		assert.ok(s.planner.active.includes("bootstrap_request_direction"), "planner must expose optional bootstrap_request_direction");
		if (options.withDirection) {
			const waitDir = s.planner.requestDirection({
				question: "Should whitespace-only inputs be rejected too?",
				reason: "Brief leaves whitespace-only handling implicit",
				choices: ["proceed", "revise_plan"],
			});
			let req: { request_id: string; state: string } | undefined;
			for (let i = 0; i < 50; i++) {
				req = s.ops()({ action: "requests", factory_id: s.fac.factory_id }).find(r => r.state === "pending");
				if (req) break;
				await new Promise(r => setTimeout(r, 20));
			}
			assert.ok(req, "expected pending planner direction request");
			s.ops()({
				action: "respond_request",
				factory_id: s.fac.factory_id,
				request_id: req.request_id,
				response: { kind: "choice", choice_id: "revise_plan", guidance: "Reject whitespace-only inputs as empty." },
				authority: s.auth,
			});
			const dirRes = await waitDir;
			assert.equal(dirRes.isError, undefined, JSON.stringify(dirRes));
			assert.match(dirRes.content?.[0]?.text ?? "", /Reject whitespace-only inputs as empty/);
		}
		const badPlan = await s.planner.complete({ status: "success", summary: "Missing outputs", detail: "" });
		assert.equal(badPlan.isError, true, "planner contract must require subgoals and acceptance_map");
		const goodPlan = await s.planner.complete({
			status: "success",
			summary: "Planned subgoals and acceptance map",
			detail: "Ready for test-author",
			outputs: {
				subgoals: ["Reject empty input in src/parser.ts", "Trim surrounding whitespace"],
				acceptance_map: [{ criterion: "C1: empty input throws", subgoal: "SG1" }],
			},
		});
		assert.equal(goodPlan.isError, undefined, JSON.stringify(goodPlan));
	};

	const passChecks = async (implementer: Awaited<ReturnType<typeof workerFromConfig>>, testFile = "test/parser.test.ts") => {
		const testRes = await implementer.verify({
			action: "run",
			check_id: "tests",
			command: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --test ${JSON.stringify(testFile)}`,
		});
		assert.equal(testRes.isError, undefined, JSON.stringify(testRes));
		assert.equal(testRes.details.record.result, "pass");
		const typeRes = await implementer.verify({
			action: "run",
			check_id: "typecheck",
			command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
		});
		assert.equal(typeRes.isError, undefined, JSON.stringify(typeRes));
		assert.equal(typeRes.details.record.result, "pass");
	};

	// 1. Happy path + planner optional direction skipped/used + passing checks admit reviewer + rejection loop routes under budget + auditor
	{
		const s = await launchVerified("cdv-happy", {
			"src/parser.ts": "export function parseValue(input: string): string { return input; }\n",
		});
		await completeScoutAndPlanner(s, { withDirection: true });

		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			[
				'import test from "node:test";',
				'import assert from "node:assert/strict";',
				'import { parseValue } from "../src/parser.ts";',
				'test("rejects empty and trims", () => {',
				'  assert.throws(() => parseValue(""), /empty/);',
				'  assert.equal(parseValue("  ok  "), "ok");',
				'});',
				"",
			].join("\n"),
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote specification test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [{ file: "test/parser.test.ts", test_name: "rejects empty and trims" }] },
		});

		// Implementer attempt 1 passes checks -> reviewer is admitted and rejects with changes_requested -> routes back to implementer
		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		assert.ok(s.implementer.active.includes("bootstrap_verify"), "implementer must have bootstrap_verify active");
		writeFileSync(
			join(s.f.cwd, "src", "parser.ts"),
			'export function parseValue(input: string): string { if (!input) throw new Error("empty"); return input.trim(); }\n',
		);
		await passChecks(s.implementer);
		const impl1 = await s.implementer.complete({ status: "success", summary: "Attempt 1", detail: "Implemented basic empty check" });
		assert.equal(impl1.isError, undefined, JSON.stringify(impl1));

		await s.reviewer.beforeStart(notification(s.implementer, s.reviewer));
		assert.equal(s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "reviewer")?.execution, "running");
		const rev1 = await s.reviewer.complete({
			status: "success",
			summary: "Needs whitespace-only check",
			detail: "Handle whitespace-only input per planner guidance",
			outputs: { verdict: "changes_requested" },
		});
		assert.equal(rev1.isError, undefined, JSON.stringify(rev1));

		// Implementer attempt 2 revises src/** and re-passes checks -> reviewer approves -> acceptance-auditor succeeds
		await s.implementer.beforeStart(notification(s.reviewer, s.implementer));
		writeFileSync(
			join(s.f.cwd, "src", "parser.ts"),
			'export function parseValue(input: string): string { const t = input.trim(); if (!t) throw new Error("empty"); return t; }\n',
		);
		await passChecks(s.implementer);
		await s.implementer.complete({ status: "success", summary: "Attempt 2", detail: "Rejects whitespace-only too" });

		await s.reviewer.beforeStart(notification(s.implementer, s.reviewer));
		await s.reviewer.complete({
			status: "success",
			summary: "Approved verified change",
			detail: "Checks passed and criteria met",
			outputs: { verdict: "approve" },
		});

		await s.auditor.beforeStart(notification(s.reviewer, s.auditor));
		await s.auditor.complete({
			status: "success",
			summary: "Audit complete",
			detail: "",
			outputs: { covered_criteria: ["C1"], uncovered_criteria: [], tautological_or_weak_tests: [] },
		});
		assert.equal(s.f.service.status(s.run.task_id, s.f.cwd).outcome.state, "succeeded");
	}

	// 2a. Failing required check on implementer cannot complete success and failure never wakes reviewer
	{
		const s = await launchVerified("cdv-fail-check", {
			"src/parser.ts": "export function parseValue(input: string): string { return input; }\n",
		});
		await completeScoutAndPlanner(s);
		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseValue } from "../src/parser.ts";\ntest("throws", () => { assert.throws(() => parseValue(""), /empty/); });\n',
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [] },
		});

		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		const failTests = await s.implementer.verify({
			action: "run",
			check_id: "tests",
			command: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --test "test/parser.test.ts"`,
		});
		assert.equal(failTests.details.record.result, "fail");
		const passType = await s.implementer.verify({
			action: "run",
			check_id: "typecheck",
			command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
		});
		assert.equal(passType.details.record.result, "pass");
		const blockedComplete = await s.implementer.complete({ status: "success", summary: "Try bypass", detail: "" });
		assert.equal(blockedComplete.isError, true, "implementer cannot succeed with failing tests check");
		await s.implementer.complete({ status: "failure", summary: "Required check tests failed", detail: "" });

		await waitUntil(
			() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "reviewer")?.execution === "blocked",
			"reviewer blocked when implementer failed check",
		);
		const revState = s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "reviewer")!;
		assert.equal(revState.execution, "blocked");
		assert.equal(revState.result_status, undefined, "reviewer must never wake on failed check");
	}

	// 2c. Admission-time check gating blocks reviewer when implementer has a completion whose verification record is failed or missing
	{
		const { atomicJson, completionRecord, readJson, resultPath } = await import("./session-store.ts");
		const { verificationPath } = await import("./verification.ts");
		const s = await launchVerified("cdv-admission-gate", {
			"src/parser.ts": "export function parseValue(input: string): string { return input; }\n",
		});
		await completeScoutAndPlanner(s);
		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseValue } from "../src/parser.ts";\ntest("throws", () => { assert.throws(() => parseValue(""), /empty/); });\n',
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [] },
		});

		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		writeFileSync(
			join(s.f.cwd, "src", "parser.ts"),
			'export function parseValue(input: string): string { if (!input) throw new Error("empty"); return input; }\n',
		);
		await passChecks(s.implementer);
		await s.implementer.complete({ status: "success", summary: "Passed checks", detail: "" });

		// Rewrite implementer attempt 1's verification record so `tests` latest entry is `fail` while completion says `success`
		const verFile = verificationPath(s.implementer.config.session_dir, `${s.implementer.config.instance_id}.1`);
		const verJson = readJson<{ version: number; identity: unknown; records: Array<Record<string, unknown>> }>(verFile);
		const failedRecords = verJson.records.map(r => (r.check_id === "tests" ? { ...r, result: "fail", detail: "Injected failed check record" } : r));
		atomicJson(verFile, { ...verJson, records: failedRecords });
		const implComp = readJson<ReturnType<typeof completionRecord>>(resultPath(s.implementer.config.session_dir, `${s.implementer.config.instance_id}.1`));
		assert.equal(implComp.result.status, "success");

		await s.reviewer.beforeStart(notification(s.implementer, s.reviewer));
		const revState = s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "reviewer")!;
		assert.equal(revState.execution, "blocked", "admission check must block reviewer when check evidence is failed");
		assert.equal(revState.result_status, undefined, "reviewer must never wake when check evidence is failed");
		assert.ok(
			revState.execution_causes.some(c => c.check?.name === "tests" && c.check?.evidence === "failed"),
			`expected failed tests check cause, got ${JSON.stringify(revState.execution_causes)}`,
		);
	}

	// 2b. Stale required check (source modified after checks passed) blocks reviewer admission without waking reviewer
	{
		const s = await launchVerified("cdv-stale-check", {
			"src/parser.ts": "export function parseValue(input: string): string { return input; }\n",
		});
		await completeScoutAndPlanner(s);
		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseValue } from "../src/parser.ts";\ntest("throws", () => { assert.throws(() => parseValue(""), /empty/); });\n',
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [] },
		});

		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		writeFileSync(
			join(s.f.cwd, "src", "parser.ts"),
			'export function parseValue(input: string): string { if (!input) throw new Error("empty"); return input; }\n',
		);
		await passChecks(s.implementer);
		await s.implementer.complete({ status: "success", summary: "Passed checks", detail: "" });
		// Mutate source after implementer verified -> checks are now stale at reviewer admission
		writeFileSync(join(s.f.cwd, "src", "parser.ts"), "export function parseValue(input: string): string { return input; }\n");

		await s.reviewer.beforeStart(notification(s.implementer, s.reviewer));
		const revState = s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "reviewer")!;
		assert.equal(revState.execution, "blocked", "stale check must block reviewer admission");
		assert.equal(revState.result_status, undefined, "reviewer must never run when check evidence is stale");
		assert.ok(revState.execution_causes.some(c => c.check?.evidence === "stale"), `expected stale check cause, got ${JSON.stringify(revState.execution_causes)}`);
	}

	// 3. Blocking Write scope rejects implementer edits under test/** even when live project policy is warning_only
	{
		const s = await launchVerified(
			"cdv-write-scope",
			{ "src/parser.ts": "export function parseValue(input: string): string { return input; }\n" },
			{ projectWriteScope: "warning_only" },
		);
		await completeScoutAndPlanner(s);
		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.ok(true); });\n',
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [] },
		});

		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("weakened", () => { assert.ok(true); });\n',
		);
		await passChecks(s.implementer);
		await s.implementer.complete({ status: "success", summary: "Touched test file", detail: "" });
		await waitUntil(
			() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "reviewer")?.execution === "blocked",
			"reviewer blocked on implementer write-scope violation",
		);
		const st = s.f.service.status(s.run.task_id, s.f.cwd);
		const impl = st.agents.find(a => a.node_id === "implementer")!;
		assert.equal(impl.execution, "failed");
		assert.equal(impl.write_scope?.status, "violation");
		assert.deepEqual(impl.write_scope?.violations, ["test/parser.test.ts"]);
		assert.equal(st.agents.find(a => a.node_id === "reviewer")?.execution, "blocked");
	}

	// 4a. Unsatisfiable defective test fails implementer's required check on attempt 1 and settles run failed without waking reviewer or modifying test/**
	{
		const impossibleTestSource = [
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { parseValue } from "../src/parser.ts";',
			'test("unsatisfiable spec test", () => {',
			'  assert.equal(parseValue("abc"), "IMPOSSIBLE_VALUE");',
			'});',
			"",
		].join("\n");
		const s = await launchVerified(
			"cdv-unsatisfiable-test",
			{ "src/parser.ts": "export function parseValue(input: string): string { return input; }\n" },
		);
		await completeScoutAndPlanner(s);
		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(join(s.f.cwd, "test", "parser.test.ts"), impossibleTestSource);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote unsatisfiable test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [{ file: "test/parser.test.ts", test_name: "unsatisfiable spec test" }] },
		});

		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		writeFileSync(join(s.f.cwd, "src", "parser.ts"), 'export function parseValue(input: string): string { return input.trim(); }\n');
		const failTests = await s.implementer.verify({
			action: "run",
			check_id: "tests",
			command: `env -u NODE_TEST_CONTEXT ${JSON.stringify(process.execPath)} --test "test/parser.test.ts"`,
		});
		assert.equal(failTests.details.record.result, "fail");
		const passType = await s.implementer.verify({
			action: "run",
			check_id: "typecheck",
			command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
		});
		assert.equal(passType.details.record.result, "pass");
		const blockedSuccess = await s.implementer.complete({ status: "success", summary: "Try bypass", detail: "" });
		assert.equal(blockedSuccess.isError, true, "implementer cannot succeed when unsatisfiable test fails");
		await s.implementer.complete({ status: "failure", summary: "Protected test cannot be satisfied in src/**", detail: "" });

		await waitUntil(
			() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "acceptance-auditor")?.execution === "blocked",
			"acceptance-auditor blocked after implementer failure",
		);
		const st = s.f.service.status(s.run.task_id, s.f.cwd);
		assert.equal(st.outcome.state, "failed");
		assert.equal(st.agents.find(a => a.node_id === "implementer")?.execution, "failed");
		assert.equal(st.agents.find(a => a.node_id === "reviewer")?.execution, "blocked");
		assert.equal(st.agents.find(a => a.node_id === "reviewer")?.result_status, undefined);
		assert.equal(st.agents.find(a => a.node_id === "acceptance-auditor")?.execution, "blocked");
		assert.equal(
			(await import("node:fs")).readFileSync(join(s.f.cwd, "test", "parser.test.ts"), "utf8"),
			impossibleTestSource,
			"unsatisfiable test must remain unmodified",
		);
	}

	// 4b. Wrong-but-satisfiable defective test caught by reviewer exhausts loop to needs_attention without rewriting test/**
	{
		const defectiveTestSource = [
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { parseValue } from "../src/parser.ts";',
			'test("defective spec test", () => {',
			'  assert.equal(typeof parseValue("ok"), "string");',
			'});',
			"",
		].join("\n");
		const s = await launchVerified(
			"cdv-satisfiable-defective-exhaust",
			{ "src/parser.ts": "export function parseValue(input: string): string { return input; }\n" },
			{
				customizeDraft: draft => {
					const rev = draft.agents.find(a => a.node_id === "reviewer");
					if (rev?.decision) rev.decision.max_revisions = 1;
				},
			},
		);
		await completeScoutAndPlanner(s);
		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(join(s.f.cwd, "test", "parser.test.ts"), defectiveTestSource);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote defective spec test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [] },
		});

		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		writeFileSync(join(s.f.cwd, "src", "parser.ts"), 'export function parseValue(input: string): string { return input.trim(); }\n');
		await passChecks(s.implementer);
		await s.implementer.complete({ status: "success", summary: "Attempt 1", detail: "" });
		await s.reviewer.beforeStart(notification(s.implementer, s.reviewer));
		await s.reviewer.complete({ status: "success", summary: "Defective test mismatch", detail: "Tests do not cover spec", outputs: { verdict: "changes_requested" } });

		await s.implementer.beforeStart(notification(s.reviewer, s.implementer));
		writeFileSync(join(s.f.cwd, "src", "parser.ts"), 'export function parseValue(input: string): string { if (!input) throw new Error("empty"); return input.trim(); }\n');
		await passChecks(s.implementer);
		await s.implementer.complete({ status: "success", summary: "Attempt 2", detail: "" });
		await s.reviewer.beforeStart(notification(s.implementer, s.reviewer));
		await s.reviewer.complete({ status: "success", summary: "Still defective test", detail: "Loop cannot repair test/**", outputs: { verdict: "changes_requested" } });

		await waitUntil(
			() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "acceptance-auditor")?.execution === "blocked",
			"acceptance-auditor blocked on reviewer exhaustion",
		);
		const st = s.f.service.status(s.run.task_id, s.f.cwd);
		assert.equal(st.outcome.state, "needs_attention");
		assert.equal(st.agents.find(a => a.node_id === "reviewer")?.execution, "needs_attention");
		assert.equal(
			(await import("node:fs")).readFileSync(join(s.f.cwd, "test", "parser.test.ts"), "utf8"),
			defectiveTestSource,
			"defective test must remain unmodified",
		);
	}

	// 5. Risk lane approval depth applies at reviewer: closed lane requires recorded human approval at reviewer
	{
		const s = await launchVerified(
			"cdv-closed-lane",
			{
				"src/auth/guard.ts": "export function allow(): boolean { return false; }\n",
			},
			{
				lanes: { contained: ["docs/**"], closed: ["src/auth/**"] },
			},
		);
		const inspected = s.ops()({ action: "inspect", factory_id: s.fac.factory_id });
		assert.equal(inspected.definition.warnings, undefined, "reviewer intervention with route: approve must produce zero closed-lane warnings");

		await completeScoutAndPlanner(s);
		await s.testAuthor.beforeStart(notification(s.planner, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "guard.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { allow } from "../src/auth/guard.ts";\ntest("allows", () => { assert.equal(allow(), true); });\n',
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote auth test",
			detail: "",
			outputs: { test_files: ["test/guard.test.ts"], regression_tests: [] },
		});

		await s.implementer.beforeStart(notification(s.testAuthor, s.implementer));
		writeFileSync(join(s.f.cwd, "src", "auth", "guard.ts"), "export function allow(): boolean { return true; }\n");
		await passChecks(s.implementer, "test/guard.test.ts");
		await s.implementer.complete({ status: "success", summary: "Updated auth guard", detail: "" });

		await s.reviewer.beforeStart(notification(s.implementer, s.reviewer));
		const noHumanApprove = await s.reviewer.complete({
			status: "success",
			summary: "Approve",
			detail: "",
			outputs: { verdict: "approve" },
		});
		assert.equal(noHumanApprove.isError, true, "closed risk lane must require recorded human approval at reviewer");
		assert.match(noHumanApprove.content?.[0]?.text ?? "", /closed risk lane/i);

		const waitHuman = s.reviewer.requestDirection({
			question: "Approve closed auth lane change?",
			reason: "Implementer modified src/auth/guard.ts in closed risk lane",
			choices: ["approve_changes", "request_revisions"],
		});
		let revReq: { request_id: string; state: string; risk_lane?: { lane: string; deciding_paths: string[] } } | undefined;
		for (let i = 0; i < 50; i++) {
			revReq = s.ops()({ action: "requests", factory_id: s.fac.factory_id }).find(r => r.state === "pending");
			if (revReq) break;
			await new Promise(r => setTimeout(r, 20));
		}
		assert.ok(revReq, "expected pending closed-lane direction request at reviewer");
		assert.equal(revReq.risk_lane?.lane, "closed");
		assert.deepEqual(revReq.risk_lane?.deciding_paths, ["src/auth/guard.ts"]);

		s.ops()({
			action: "respond_request",
			factory_id: s.fac.factory_id,
			request_id: revReq.request_id,
			response: { kind: "choice", choice_id: "approve_changes" },
			authority: s.auth,
		});
		const dirDone = await waitHuman;
		assert.equal(dirDone.isError, undefined, JSON.stringify(dirDone));

		const approved = await s.reviewer.complete({
			status: "success",
			summary: "Approved with human closed-lane sign-off",
			detail: "",
		});
		assert.equal(approved.isError, undefined, JSON.stringify(approved));

		await s.auditor.beforeStart(notification(s.reviewer, s.auditor));
		await s.auditor.complete({
			status: "success",
			summary: "Audit complete",
			detail: "",
			outputs: { covered_criteria: ["auth guard"], uncovered_criteria: [], tautological_or_weak_tests: [] },
		});
		assert.equal(s.f.service.status(s.run.task_id, s.f.cwd).outcome.state, "succeeded");
	}
});

test("protected-test gate classifies node:test assertion failure vs already-passing, setup error, missing test, and non-assertion error", async t => {
	const { runProtectedTestGate } = await import("../factory/protected-test-gate.ts");
	const { resultHash } = await import("./contracts.ts");
	const { atomicJson } = await import("./session-store.ts");

	const makeGateFixture = (
		name: string,
		srcContent: string,
		testContent: string,
		regressionTests: Array<{ file?: string; test_name: string; expected_failure?: string }>,
	) => {
		const root = mkdtempSync(join(tmpdir(), `gate-${name}-`));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const projectCwd = join(root, "project");
		const sessionDir = join(projectCwd, ".pi", "agent-sessions", "run-1");
		mkdirSync(join(projectCwd, "src"), { recursive: true });
		mkdirSync(join(projectCwd, "test"), { recursive: true });
		mkdirSync(sessionDir, { recursive: true });
		writeFileSync(join(projectCwd, "src", "bug.ts"), srcContent);
		writeFileSync(join(projectCwd, "test", "bug.test.ts"), testContent);
		const result = {
			agent_name: "test-author",
			node_id: "test-author",
			status: "success" as const,
			summary: "Wrote regression test",
			detail: "",
			outputs: {
				test_files: ["test/bug.test.ts"],
				regression_tests: regressionTests,
			},
		};
		const resPath = join(sessionDir, "a2-test-author.1.result.json");
		atomicJson(resPath, { version: 7, identity: { run_id: "run-1", node_id: "test-author", persona_name: "test-author", attempt_id: "a2-test-author.1", instance_id: "a2-test-author" }, result, delivery: "sent", completed_at: new Date().toISOString() });
		const indexPath = join(sessionDir, "upstream-index.json");
		atomicJson(indexPath, {
			version: 2,
			run_id: "run-1",
			updated_at: new Date().toISOString(),
			entries: [{
				node_id: "test-author",
				persona_name: "test-author",
				attempt_id: "a2-test-author.1",
				instance_id: "a2-test-author",
				status: "success",
				summary: result.summary,
				completed_at: new Date().toISOString(),
				result_path: resPath,
				result_hash: resultHash(result),
				outputs: result.outputs,
			}],
		});
		return { projectCwd, sessionDir, resPath, indexPath };
	};

	// 1. Expected behavioral AssertionError -> pre-build admits (exit 0); post-build rejects (exit 1); after fix -> post-build approves (exit 0)
	const fExpected = makeGateFixture(
		"expected",
		`export function parseCount(s: string): number { return Number(s); }\n`,
		`import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseCount } from "../src/bug.ts";\ntest("rejects empty input", () => { assert.throws(() => parseCount(""), /empty/); });\n`,
		[{ file: "test/bug.test.ts", test_name: "rejects empty input", expected_failure: "Missing expected exception" }],
	);
	const preAdmit = await runProtectedTestGate({
		mode: "pre-build",
		projectCwd: fExpected.projectCwd,
		sessionDir: fExpected.sessionDir,
		upstreamIndexPath: fExpected.indexPath,
		predecessorPathsJson: JSON.stringify({ "test-author": fExpected.resPath }),
	});
	assert.equal(preAdmit.exitCode, 0, preAdmit.message);
	const postBeforeFix = await runProtectedTestGate({
		mode: "post-build",
		projectCwd: fExpected.projectCwd,
		sessionDir: fExpected.sessionDir,
		upstreamIndexPath: fExpected.indexPath,
	});
	assert.equal(postBeforeFix.exitCode, 1, postBeforeFix.message);
	writeFileSync(join(fExpected.projectCwd, "src", "bug.ts"), `export function parseCount(s: string): number { if (!s) throw new Error("empty"); return Number(s); }\n`);
	const postAfterFix = await runProtectedTestGate({
		mode: "post-build",
		projectCwd: fExpected.projectCwd,
		sessionDir: fExpected.sessionDir,
		upstreamIndexPath: fExpected.indexPath,
	});
	assert.equal(postAfterFix.exitCode, 0, postAfterFix.message);

	// 2. Already-green test -> pre-build blocks (exit 1)
	const fGreen = makeGateFixture(
		"green",
		`export function ok(): number { return 1; }\n`,
		`import test from "node:test";\nimport assert from "node:assert/strict";\nimport { ok } from "../src/bug.ts";\ntest("already passing", () => { assert.equal(ok(), 1); });\n`,
		[{ file: "test/bug.test.ts", test_name: "already passing" }],
	);
	const greenRes = await runProtectedTestGate({
		mode: "pre-build",
		projectCwd: fGreen.projectCwd,
		sessionDir: fGreen.sessionDir,
		upstreamIndexPath: fGreen.indexPath,
		predecessorPathsJson: JSON.stringify({ "test-author": fGreen.resPath }),
	});
	assert.equal(greenRes.exitCode, 1);
	assert.match(greenRes.message, /already passed/i);

	// 3. Setup / syntax error -> pre-build blocks (exit 1)
	const fSyntax = makeGateFixture(
		"syntax",
		`export function ok(): number { return 1; }\n`,
		`import test from "node:test";\nconst broken = ;\n`,
		[{ file: "test/bug.test.ts", test_name: "never runs" }],
	);
	const syntaxRes = await runProtectedTestGate({
		mode: "pre-build",
		projectCwd: fSyntax.projectCwd,
		sessionDir: fSyntax.sessionDir,
		upstreamIndexPath: fSyntax.indexPath,
		predecessorPathsJson: JSON.stringify({ "test-author": fSyntax.resPath }),
	});
	assert.equal(syntaxRes.exitCode, 1);
	assert.match(syntaxRes.message, /setup|load error/i);

	// 4. Hook setup error -> pre-build blocks (exit 1)
	const fHook = makeGateFixture(
		"hook",
		`export function ok(): number { return 1; }\n`,
		`import test from "node:test";\ntest.before(() => { throw new Error("fixture db missing"); });\ntest("regression", () => {});\n`,
		[{ file: "test/bug.test.ts", test_name: "regression" }],
	);
	const hookRes = await runProtectedTestGate({
		mode: "pre-build",
		projectCwd: fHook.projectCwd,
		sessionDir: fHook.sessionDir,
		upstreamIndexPath: fHook.indexPath,
		predecessorPathsJson: JSON.stringify({ "test-author": fHook.resPath }),
	});
	assert.equal(hookRes.exitCode, 1);
	assert.match(hookRes.message, /hook|setup/i);

	// 5. Unrecognized non-assertion TypeError -> pre-build blocks (exit 1)
	const fTypeErr = makeGateFixture(
		"typeerr",
		`export function ok(): number { return 1; }\n`,
		`import test from "node:test";\ntest("crashes with type error", () => { (null as unknown as { foo(): void }).foo(); });\n`,
		[{ file: "test/bug.test.ts", test_name: "crashes with type error" }],
	);
	const typeErrRes = await runProtectedTestGate({
		mode: "pre-build",
		projectCwd: fTypeErr.projectCwd,
		sessionDir: fTypeErr.sessionDir,
		upstreamIndexPath: fTypeErr.indexPath,
		predecessorPathsJson: JSON.stringify({ "test-author": fTypeErr.resPath }),
	});
	assert.equal(typeErrRes.exitCode, 1);
	assert.match(typeErrRes.message, /non-assertion|unrecognized/i);

	// 6. Missing / unmatched test name -> pre-build blocks (exit 1)
	const fMissingName = makeGateFixture(
		"missing",
		`export function ok(): number { return 1; }\n`,
		`import test from "node:test";\nimport assert from "node:assert/strict";\ntest("other test", () => { assert.equal(1, 2); });\n`,
		[{ file: "test/bug.test.ts", test_name: "nonexistent test" }],
	);
	const missingRes = await runProtectedTestGate({
		mode: "pre-build",
		projectCwd: fMissingName.projectCwd,
		sessionDir: fMissingName.sessionDir,
		upstreamIndexPath: fMissingName.indexPath,
		predecessorPathsJson: JSON.stringify({ "test-author": fMissingName.resPath }),
	});
	assert.equal(missingRes.exitCode, 1);
	assert.match(missingRes.message, /not found|did not execute/i);
});

test("run report digest and markdown surface acceptance-auditor covered, uncovered, and weak test gaps without auto-approving", async () => {
	const { formatReportDigest, buildMarkdownReport } = await import("./reporting.ts");
	const results = [
		{
			agent_name: "acceptance-auditor",
			node_id: "acceptance-auditor",
			status: "success" as const,
			summary: "Audit complete with uncovered criteria",
			detail: "Compared criteria against diff and executed tests.",
			outputs: {
				covered_criteria: ["C1: rejects empty input"],
				uncovered_criteria: ["C2: preserves trailing whitespace"],
				tautological_or_weak_tests: ["test/foo.test.ts: asserts truthy instead of exact value"],
			},
		},
	];
	const digest = formatReportDigest(results);
	assert.match(digest, /covered=1/);
	assert.match(digest, /uncovered=1/);
	assert.match(digest, /C2: preserves trailing whitespace/);
	assert.match(digest, /weak_tests=1/);
	assert.match(digest, /asserts truthy instead of exact value/);
	const md = buildMarkdownReport(results);
	assert.match(md, /C2: preserves trailing whitespace/);
	assert.match(md, /asserts truthy instead of exact value/);
});

test("code-droid-fast runtime: pre-build gate, zero-token post-build rejection loop, mechanical write-scope block, defective-test exhaustion, and auditor gap reporting", async t => {
	const { materializeTemplateDraft } = await import("../factory/templates.ts");
	const { commandFromConfig, notification } = await import("./test-support/chain-fixture.ts");
	const { formatReportDigest, buildMarkdownReport } = await import("./reporting.ts");

	const fastModel = { provider: "test-provider", id: "fast-model" };
	const buildModel = { provider: "test-provider", id: "build-model" };
	const reasonModel = { provider: "test-provider", id: "reason-model" };
	const fakeRegisteredTools = ["read", "grep", "find", "ls", "edit", "write", "bash", "coms_send"];

	const launchCodeDroidFast = async (
		name: string,
		initialFiles: Record<string, string>,
		customizeDraft?: (draft: GenerateRequest) => void,
	) => {
		const f = serviceFixture(t, [], { independentStateRoots: true });
		writeFileSync(
			join(f.cwd, ".pi", "bootstrap.json"),
			JSON.stringify({
				modelAliases: {
					fast: { model: "test-provider/fast-model", thinking: "low" },
					build: { model: "test-provider/build-model", thinking: "medium" },
					reason: { model: "test-provider/reason-model", thinking: "high" },
				},
			}),
		);
		for (const [relPath, content] of Object.entries(initialFiles)) {
			const full = join(f.cwd, relPath);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
		const dbPath = join(f.root, `${name}.sqlite`);
		const ops = () => factoryOperations(dbPath, f.service);
		const draft = materializeTemplateDraft("code-droid-fast", { projectCwd: f.cwd });
		customizeDraft?.(draft);
		const fac = ops()({ action: "publish", name, draft, sessionModel });
		const auth = createManagerAuthority();
		ops()({ action: "resume", factory_id: fac.factory_id, authority: auth });
		ops()({
			action: "submit",
			factory_id: fac.factory_id,
			reference: `ref-${name}`,
			brief: "Fix parseValue('') to throw on empty input and preserve trimmed output.",
			authority: auth,
		});
		const run = await ops()({ action: "launch", factory_id: fac.factory_id, authority: auth });
		assert.equal(run.manifest.write_scope_mode, "blocking");

		const cfg = (nodeId: string) => {
			const entry = run.manifest.pane_manifest.find(e => e.node_id === nodeId)!;
			return join(run.manifest.session_dir, `${entry.instance_id}.config.json`);
		};
		const scout = await workerFromConfig(t, cfg("scout"), { model: fastModel, tools: fakeRegisteredTools });
		const testAuthor = await workerFromConfig(t, cfg("test-author"), { model: buildModel, tools: fakeRegisteredTools });
		const preBuild = commandFromConfig(t, cfg("pre-build-check"));
		const implementer = await workerFromConfig(t, cfg("implementer"), { model: buildModel, tools: fakeRegisteredTools });
		const verifyCmd = commandFromConfig(t, cfg("verify-cmd"));
		const auditor = await workerFromConfig(t, cfg("acceptance-auditor"), { model: reasonModel, tools: fakeRegisteredTools });
		await Promise.all([scout.start(), testAuthor.start(), preBuild.start(), implementer.start(), verifyCmd.start(), auditor.start()]);
		return { f, ops, fac, auth, run, scout, testAuthor, preBuild, implementer, verifyCmd, auditor };
	};

	const waitUntil = async (fn: () => boolean, label: string, timeoutMs = 4000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (fn()) return;
			await new Promise(r => setTimeout(r, 25));
		}
		assert.fail(`Timed out waiting for ${label}`);
	};

	// 1. Happy path + zero-token post-build rejection loop + auditor contract & gap reporting (never auto-approved)
	{
		const s = await launchCodeDroidFast("cdf-happy", {
			"src/parser.ts": `export function parseValue(input: string): string { return input; }\n`,
		});
		await s.scout.beforeStart();
		await s.scout.complete({ status: "success", summary: "Mapped src/parser.ts", detail: "Found parseValue" });

		await s.testAuthor.beforeStart(notification(s.scout, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			[
				'import test from "node:test";',
				'import assert from "node:assert/strict";',
				'import { parseValue } from "../src/parser.ts";',
				'test("rejects empty input", () => {',
				'  assert.throws(() => parseValue(""), /empty/);',
				'});',
				"",
			].join("\n"),
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Added regression test",
			detail: "test/parser.test.ts fails on unfixed source",
			outputs: {
				test_files: ["test/parser.test.ts"],
				regression_tests: [{ file: "test/parser.test.ts", test_name: "rejects empty input" }],
			},
		});

		await s.preBuild.beforeStart(notification(s.testAuthor, s.preBuild));
		await s.preBuild.waitUntilSettled();
		const afterPre = s.f.service.status(s.run.task_id, s.f.cwd);
		assert.equal(afterPre.agents.find(a => a.node_id === "pre-build-check")?.execution, "succeeded");
		assert.equal(afterPre.agents.find(a => a.node_id === "pre-build-check")?.command_evidence?.exit_code, 0);

		// Attempt 1 of implementer leaves bug unfixed -> verify-cmd rejects with exit=1 (0 LLM tokens!) -> routes back to implementer
		await s.implementer.beforeStart(notification(s.preBuild, s.implementer));
		writeFileSync(join(s.f.cwd, "src", "parser.ts"), `export function parseValue(input: string): string { return input.trim(); }\n`);
		await s.implementer.complete({ status: "success", summary: "Attempt 1 partial trim", detail: "Trimmed input" });

		await s.verifyCmd.beforeStart(notification(s.implementer, s.verifyCmd));
		await waitUntil(() => {
			const st = s.f.service.status(s.run.task_id, s.f.cwd);
			return st.agents.find(a => a.node_id === "verify-cmd")?.last_verdict === "changes_requested";
		}, "verify-cmd attempt 1 changes_requested");
		const afterRev1 = s.f.service.status(s.run.task_id, s.f.cwd);
		const verify1 = afterRev1.agents.find(a => a.node_id === "verify-cmd")!;
		assert.equal(verify1.kind, "command");
		assert.equal(verify1.command_evidence?.exit_code, 1);

		// Attempt 2 of implementer fixes empty check -> verify-cmd approves (exit=0) -> admits acceptance-auditor
		await s.implementer.beforeStart(notification(s.verifyCmd, s.implementer));
		writeFileSync(
			join(s.f.cwd, "src", "parser.ts"),
			`export function parseValue(input: string): string { if (!input) throw new Error("empty"); return input.trim(); }\n`,
		);
		await s.implementer.complete({ status: "success", summary: "Attempt 2 fixed empty check", detail: "Throws on empty" });

		await s.verifyCmd.beforeStart(notification(s.implementer, s.verifyCmd));
		await s.verifyCmd.waitUntilSettled();
		const afterRev2 = s.f.service.status(s.run.task_id, s.f.cwd);
		assert.equal(afterRev2.agents.find(a => a.node_id === "verify-cmd")?.execution, "succeeded");
		assert.equal(afterRev2.agents.find(a => a.node_id === "verify-cmd")?.command_evidence?.exit_code, 0);
		assert.equal(afterRev2.agents.find(a => a.node_id === "verify-cmd")?.last_verdict, "approve");

		// acceptance-auditor contract rejects incomplete outputs and reports gaps without auto-approving
		await s.auditor.beforeStart(notification(s.verifyCmd, s.auditor));
		const invalidAudit = await s.auditor.complete({
			status: "success",
			summary: "Incomplete audit",
			detail: "",
			outputs: { covered_criteria: ["C1"] },
		});
		assert.equal(invalidAudit.isError, true, "auditor contract must require uncovered_criteria and tautological_or_weak_tests");

		const validAudit = await s.auditor.complete({
			status: "success",
			summary: "Audit complete with uncovered edge case",
			detail: "Checked task input, diff, and test/parser.test.ts",
			outputs: {
				covered_criteria: ["C1: parseValue('') throws empty error"],
				uncovered_criteria: ["C2: whitespace-only input handling"],
				tautological_or_weak_tests: [],
			},
		});
		assert.equal(validAudit.isError, undefined, JSON.stringify(validAudit));

		const finalStatus = s.f.service.status(s.run.task_id, s.f.cwd);
		assert.equal(finalStatus.outcome.state, "succeeded");
		const rep = s.f.service.readOnlyReport(s.run.task_id, s.f.cwd);
		const auditEntry = rep.results.find(r => r.node_id === "acceptance-auditor")!;
		assert.deepEqual(auditEntry.outputs?.uncovered_criteria, ["C2: whitespace-only input handling"]);
		assert.equal(auditEntry.outputs?.verdict, undefined, "auditor must never emit an approval verdict");
		const digest = formatReportDigest(rep.results);
		assert.match(digest, /uncovered=1/);
		assert.match(digest, /C2: whitespace-only input handling/);
		assert.match(buildMarkdownReport(rep.results), /C2: whitespace-only input handling/);
	}

	// 2. Implementer edit under test/** fails mechanically under blocking Write scope
	{
		const s = await launchCodeDroidFast("cdf-write-scope", {
			"src/parser.ts": `export function parseValue(input: string): string { return input; }\n`,
		});
		await s.scout.beforeStart();
		await s.scout.complete({ status: "success", summary: "Scouted", detail: "" });
		await s.testAuthor.beforeStart(notification(s.scout, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { parseValue } from "../src/parser.ts";\ntest("rejects empty", () => { assert.throws(() => parseValue(""), /empty/); });\n',
		);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote test",
			detail: "",
			outputs: { test_files: ["test/parser.test.ts"], regression_tests: [{ file: "test/parser.test.ts", test_name: "rejects empty" }] },
		});
		await s.preBuild.beforeStart(notification(s.testAuthor, s.preBuild));
		await s.preBuild.waitUntilSettled();

		await s.implementer.beforeStart(notification(s.preBuild, s.implementer));
		// Implementer attempts to weaken the protected test under test/**
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("rejects empty", () => { assert.ok(true); });\n',
		);
		await s.implementer.complete({ status: "success", summary: "Weakened test", detail: "" });
		await waitUntil(
			() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "acceptance-auditor")?.execution === "blocked",
			"acceptance-auditor blocked after write-scope violation",
		);
		const st = s.f.service.status(s.run.task_id, s.f.cwd);
		const implState = st.agents.find(a => a.node_id === "implementer")!;
		assert.equal(implState.execution, "failed");
		assert.equal(implState.write_scope?.status, "violation");
		assert.deepEqual(implState.write_scope?.violations, ["test/parser.test.ts"]);
		assert.equal(st.agents.find(a => a.node_id === "verify-cmd")?.execution, "blocked");
		assert.equal(st.agents.find(a => a.node_id === "acceptance-auditor")?.execution, "blocked");
	}

	// 3. Already-green test and setup error block implementer admission at pre-build-check
	for (const badCase of ["already_green", "setup_error"] as const) {
		const s = await launchCodeDroidFast(`cdf-${badCase}`, {
			"src/parser.ts": `export function parseValue(input: string): string { return input; }\n`,
		});
		await s.scout.beforeStart();
		await s.scout.complete({ status: "success", summary: "Scouted", detail: "" });
		await s.testAuthor.beforeStart(notification(s.scout, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(
			join(s.f.cwd, "test", "parser.test.ts"),
			badCase === "already_green"
				? 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("already passes", () => { assert.equal(1, 1); });\n'
				: 'import test from "node:test";\nimport { missing } from "./does-not-exist.ts";\ntest("broken setup", () => { void missing; });\n',
		);
		await s.testAuthor.complete({
			status: "success",
			summary: `Wrote ${badCase}`,
			detail: "",
			outputs: {
				test_files: ["test/parser.test.ts"],
				regression_tests: [{ file: "test/parser.test.ts", test_name: badCase === "already_green" ? "already passes" : "broken setup" }],
			},
		});
		await s.preBuild.beforeStart(notification(s.testAuthor, s.preBuild));
		await s.preBuild.waitUntilSettled();
		await waitUntil(
			() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "implementer")?.execution === "blocked",
			`${badCase} implementer blocked`,
		);
		const st = s.f.service.status(s.run.task_id, s.f.cwd);
		const preState = st.agents.find(a => a.node_id === "pre-build-check")!;
		assert.equal(preState.execution, "failed");
		assert.match(preState.command_evidence?.stderr_excerpt ?? "", badCase === "already_green" ? /already passed/i : /setup|load error/i);
		const implState = st.agents.find(a => a.node_id === "implementer")!;
		assert.equal(implState.execution, "blocked", `${badCase} must block implementer admission`);
		assert.equal(implState.result_status, undefined);
	}

	// 4. Defective test discovered inside loop exhausts revisions to needs_attention and is not rewritten
	{
		const defectiveTestSource = [
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { parseValue } from "../src/parser.ts";',
			'test("defective impossible expectation", () => {',
			'  assert.equal(parseValue("abc"), "IMPOSSIBLE_VALUE");',
			'});',
			"",
		].join("\n");
		const s = await launchCodeDroidFast(
			"cdf-defective-loop",
			{ "src/parser.ts": `export function parseValue(input: string): string { return input; }\n` },
			draft => {
				const verify = draft.agents.find(a => a.node_id === "verify-cmd");
				if (verify?.decision) verify.decision.max_revisions = 1;
			},
		);
		await s.scout.beforeStart();
		await s.scout.complete({ status: "success", summary: "Scouted", detail: "" });
		await s.testAuthor.beforeStart(notification(s.scout, s.testAuthor));
		mkdirSync(join(s.f.cwd, "test"), { recursive: true });
		writeFileSync(join(s.f.cwd, "test", "parser.test.ts"), defectiveTestSource);
		await s.testAuthor.complete({
			status: "success",
			summary: "Wrote defective test",
			detail: "",
			outputs: {
				test_files: ["test/parser.test.ts"],
				regression_tests: [{ file: "test/parser.test.ts", test_name: "defective impossible expectation" }],
			},
		});
		await s.preBuild.beforeStart(notification(s.testAuthor, s.preBuild));
		await s.preBuild.waitUntilSettled();

		await s.implementer.beforeStart(notification(s.preBuild, s.implementer));
		writeFileSync(join(s.f.cwd, "src", "parser.ts"), `export function parseValue(input: string): string { return input.trim(); }\n`);
		await s.implementer.complete({ status: "success", summary: "Attempt 1", detail: "" });
		await s.verifyCmd.beforeStart(notification(s.implementer, s.verifyCmd));
		await waitUntil(() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "verify-cmd")?.last_verdict === "changes_requested", "defective attempt 1 reject");

		await s.implementer.beforeStart(notification(s.verifyCmd, s.implementer));
		writeFileSync(join(s.f.cwd, "src", "parser.ts"), `export function parseValue(input: string): string { return input.toUpperCase(); }\n`);
		await s.implementer.complete({ status: "success", summary: "Attempt 2", detail: "" });
		await s.verifyCmd.beforeStart(notification(s.implementer, s.verifyCmd));
		await s.verifyCmd.waitUntilSettled();
		await waitUntil(
			() => s.f.service.status(s.run.task_id, s.f.cwd).agents.find(a => a.node_id === "acceptance-auditor")?.execution === "blocked",
			"acceptance-auditor blocked after loop exhaustion",
		);

		const st = s.f.service.status(s.run.task_id, s.f.cwd);
		assert.equal(st.outcome.state, "needs_attention");
		assert.equal(st.agents.find(a => a.node_id === "verify-cmd")?.execution, "needs_attention");
		assert.equal(st.agents.find(a => a.node_id === "acceptance-auditor")?.execution, "blocked");
		assert.equal(
			(await import("node:fs")).readFileSync(join(s.f.cwd, "test", "parser.test.ts"), "utf8"),
			defectiveTestSource,
			"defective test must never be rewritten by loop members",
		);
	}

	// 5. Optional operator-added human Direction request (intervention) on acceptance-auditor validates & enables bootstrap_request_direction
	{
		const s = await launchCodeDroidFast(
			"cdf-auditor-gate",
			{ "src/parser.ts": `export function parseValue(input: string): string { return input; }\n` },
			draft => {
				const auditorNode = draft.agents.find(a => a.node_id === "acceptance-auditor");
				assert.ok(auditorNode);
				auditorNode.intervention = {
					choices: [
						{ choice_id: "accept_gaps", label: "Accept uncovered criteria" },
						{ choice_id: "halt", label: "Stop run for follow-up" },
					],
				};
			},
		);
		assert.ok(s.auditor.tools.has("bootstrap_request_direction"), "operator-added intervention must activate bootstrap_request_direction on acceptance-auditor");
		assert.equal(s.auditor.config.decision, undefined, "acceptance-auditor remains non-decision");
	}
});

test("code-droid-fast write scopes are disjoint under evaluateWriteScopePaths and protected-test gate refuses files outside test/**", async t => {
	const { materializeTemplateDraft } = await import("../factory/templates.ts");
	const { evaluateWriteScopePaths } = await import("./write-scope.ts");
	const { PROTECTED_TEST_WRITE_PATHS, runProtectedTestGate } = await import("../factory/protected-test-gate.ts");
	const { resultHash } = await import("./contracts.ts");
	const { atomicJson } = await import("./session-store.ts");

	const draft = materializeTemplateDraft("code-droid-fast", { projectCwd: "/tmp/disjoint-check" });
	const testAuthorPaths = draft.agents.find(a => a.node_id === "test-author")?.write_paths ?? [];
	const implementerPaths = draft.agents.find(a => a.node_id === "implementer")?.write_paths ?? [];
	assert.deepEqual(testAuthorPaths, [...PROTECTED_TEST_WRITE_PATHS]);
	assert.deepEqual(implementerPaths, ["src/**"]);

	const samplePaths = [
		"src/app.ts",
		"src/foo.test.ts",
		"src/a/b.test.mjs",
		"test/foo.test.ts",
		"test/a/b.test.mts",
		"test/helpers/mock.ts",
		"foo.test.ts",
		"README.md",
	];
	for (const candidate of samplePaths) {
		const authorAllowed = evaluateWriteScopePaths([candidate], testAuthorPaths).length === 0;
		const implAllowed = evaluateWriteScopePaths([candidate], implementerPaths).length === 0;
		assert.equal(authorAllowed && implAllowed, false, `write scopes overlap on ${candidate}`);
	}
	assert.ok(evaluateWriteScopePaths(["src/foo.test.ts"], testAuthorPaths).length > 0, "colocated src test must be outside test-author scope");
	assert.ok(evaluateWriteScopePaths(["test/foo.test.ts"], implementerPaths).length > 0, "test/** must fail implementer write scope");

	// Gate also refuses any test_files entry outside test/** (direct or via symlink)
	const root = mkdtempSync(join(tmpdir(), "gate-b1-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const projectCwd = join(root, "project");
	const sessionDir = join(projectCwd, ".pi", "agent-sessions", "run-b1");
	mkdirSync(join(projectCwd, "src"), { recursive: true });
	mkdirSync(join(projectCwd, "test"), { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(join(projectCwd, "src", "colocated.test.ts"), 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("bug", () => { assert.equal(1, 2); });\n');
	(await import("node:fs")).symlinkSync("../src/colocated.test.ts", join(projectCwd, "test", "link.test.ts"));

	for (const declaredPath of ["src/colocated.test.ts", "test/link.test.ts"]) {
		const resPath = join(sessionDir, "a2-test-author.1.result.json");
		const result = {
			agent_name: "test-author",
			node_id: "test-author",
			status: "success" as const,
			summary: "Wrote test",
			detail: "",
			outputs: { test_files: [declaredPath], regression_tests: [{ file: declaredPath, test_name: "bug" }] },
		};
		atomicJson(resPath, { version: 7, identity: { run_id: "run-b1", node_id: "test-author", persona_name: "test-author", attempt_id: "a2-test-author.1", instance_id: "a2-test-author" }, result, delivery: "sent", completed_at: new Date().toISOString() });
		const indexPath = join(sessionDir, "upstream-index.json");
		atomicJson(indexPath, {
			version: 2,
			run_id: "run-b1",
			updated_at: new Date().toISOString(),
			entries: [{
				node_id: "test-author",
				persona_name: "test-author",
				attempt_id: "a2-test-author.1",
				instance_id: "a2-test-author",
				status: "success",
				summary: result.summary,
				completed_at: new Date().toISOString(),
				result_path: resPath,
				result_hash: resultHash(result),
				outputs: result.outputs,
			}],
		});
		const blocked = await runProtectedTestGate({
			mode: "pre-build",
			projectCwd,
			sessionDir,
			upstreamIndexPath: indexPath,
			predecessorPathsJson: JSON.stringify({ "test-author": resPath }),
		});
		assert.equal(blocked.exitCode, 1, `${declaredPath} must be blocked`);
		assert.match(blocked.message, /outside test-only write scope/i);
	}
});

test("protected-test gate kills remaining mutation branches, hash tampering, spoofed assertions, timeouts, and truncated reporter exits (M2/M8/M9/M10/M11/M20/M22 + S3/N3/N4/N5)", async t => {
	const {
		classifyPostBuildRun,
		parseTestAuthorProtectedSpec,
		runProtectedTestGate,
	} = await import("../factory/protected-test-gate.ts");
	const { resultHash } = await import("./contracts.ts");
	const { atomicJson } = await import("./session-store.ts");
	const { spawnSync } = await import("node:child_process");

	const makeGateRun = (
		label: string,
		files: Record<string, string>,
		outputs: Record<string, unknown>,
		options?: { indexFileName?: string; omitIndex?: boolean; tamperHash?: boolean },
	) => {
		const root = mkdtempSync(join(tmpdir(), `gate-s1-${label}-`));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const projectCwd = join(root, "project");
		const sessionDir = join(projectCwd, ".pi", "agent-sessions", "run-1");
		mkdirSync(sessionDir, { recursive: true });
		for (const [rel, content] of Object.entries(files)) {
			const full = join(projectCwd, rel);
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, content);
		}
		const result = {
			agent_name: "test-author",
			node_id: "test-author",
			status: "success" as const,
			summary: "Wrote tests",
			detail: "",
			outputs,
		};
		const resPath = join(sessionDir, "a2-test-author.1.result.json");
		atomicJson(resPath, {
			version: 7,
			identity: { run_id: "run-1", node_id: "test-author", persona_name: "test-author", attempt_id: "a2-test-author.1", instance_id: "a2-test-author" },
			result,
			delivery: "sent",
			completed_at: new Date().toISOString(),
		});
		const indexPath = join(sessionDir, options?.indexFileName ?? "upstream-index.json");
		if (!options?.omitIndex) {
			atomicJson(indexPath, {
				version: 2,
				run_id: "run-1",
				updated_at: new Date().toISOString(),
				entries: [{
					node_id: "test-author",
					persona_name: "test-author",
					attempt_id: "a2-test-author.1",
					instance_id: "a2-test-author",
					status: "success",
					summary: result.summary,
					completed_at: new Date().toISOString(),
					result_path: resPath,
					result_hash: options?.tamperHash ? "0".repeat(64) : resultHash(result),
					outputs,
				}],
			});
		}
		return { root, projectCwd, sessionDir, resPath, indexPath };
	};

	// M2: post-build rejects (exit 1) when another test passes while the named regression test did not run/pass
	{
		const g = makeGateRun(
			"m2",
			{ "test/bug.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("other passing test", () => { assert.equal(1, 1); });\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "named regression" }] },
		);
		const res = await runProtectedTestGate({ mode: "post-build", projectCwd: g.projectCwd, sessionDir: g.sessionDir, upstreamIndexPath: g.indexPath });
		assert.equal(res.exitCode, 1);
		assert.match(res.message, /did not pass/i);
	}

	// M8: pre-build blocks (exit 1) on expected_failure substring mismatch
	{
		const g = makeGateRun(
			"m8",
			{ "test/bug.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("regression", () => { assert.equal(1, 2); });\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "regression", expected_failure: "DIFFERENT_REASON" }] },
		);
		const res = await runProtectedTestGate({ mode: "pre-build", projectCwd: g.projectCwd, sessionDir: g.sessionDir, upstreamIndexPath: g.indexPath });
		assert.equal(res.exitCode, 1);
		assert.match(res.message, /unexpected assertion|instead of expected/i);
	}

	// M9: pre-build blocks { todo: true } / { skip: true }, and post-build rejects runtime t.skip() triggered by source change
	{
		const gTodo = makeGateRun(
			"m9-pre-todo",
			{ "test/bug.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("regression", { todo: true }, () => { assert.equal(1, 2); });\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "regression" }] },
		);
		const preTodo = await runProtectedTestGate({ mode: "pre-build", projectCwd: gTodo.projectCwd, sessionDir: gTodo.sessionDir, upstreamIndexPath: gTodo.indexPath });
		assert.equal(preTodo.exitCode, 1);
		assert.match(preTodo.message, /skipped or marked todo/i);

		const gRuntimeSkip = makeGateRun(
			"m9-post-skip",
			{
				"src/flag.ts": "export const SHOULD_SKIP = false;\nexport function compute(): number { return 0; }\n",
				"test/bug.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { SHOULD_SKIP, compute } from "../src/flag.ts";\ntest("regression", t => { if (SHOULD_SKIP) { t.skip("disabled by src"); return; } assert.equal(compute(), 42); });\n',
			},
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "regression" }] },
		);
		const preOk = await runProtectedTestGate({ mode: "pre-build", projectCwd: gRuntimeSkip.projectCwd, sessionDir: gRuntimeSkip.sessionDir, upstreamIndexPath: gRuntimeSkip.indexPath });
		assert.equal(preOk.exitCode, 0, preOk.message);
		// Implementer flips src/flag.ts so regression test skips at runtime instead of failing or truly passing
		writeFileSync(join(gRuntimeSkip.projectCwd, "src", "flag.ts"), "export const SHOULD_SKIP = true;\nexport function compute(): number { return 0; }\n");
		const postSkipped = await runProtectedTestGate({ mode: "post-build", projectCwd: gRuntimeSkip.projectCwd, sessionDir: gRuntimeSkip.sessionDir, upstreamIndexPath: gRuntimeSkip.indexPath });
		assert.equal(postSkipped.exitCode, 1);
		assert.match(postSkipped.message, /skipped or marked todo/i);
	}

	// M10: post-build rejects (exit 1) when named regression passes but an unrelated test in declared files fails
	{
		const g = makeGateRun(
			"m10",
			{
				"test/bug.test.ts": [
					'import test from "node:test";',
					'import assert from "node:assert/strict";',
					'test("named regression", () => { assert.equal(1, 1); });',
					'test("unrelated broken test", () => { assert.equal(2, 3); });',
					"",
				].join("\n"),
			},
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "named regression" }] },
		);
		const res = await runProtectedTestGate({ mode: "post-build", projectCwd: g.projectCwd, sessionDir: g.sessionDir, upstreamIndexPath: g.indexPath });
		assert.equal(res.exitCode, 1);
		assert.match(res.message, /declared protected test file\(s\) failed/i);
	}

	// M11: post-build runner failure (missing summary, spawnError, or signal) exits 2, never reject code 1
	{
		const g = makeGateRun(
			"m11",
			{ "test/bug.test.ts": 'import test from "node:test";\ntest("r", () => {});\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "r" }] },
		);
		const spec = parseTestAuthorProtectedSpec(
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "r" }] },
			g.projectCwd,
		);
		const missingSummary = classifyPostBuildRun(spec, {
			exitCode: 0,
			signal: null,
			stdout: "",
			stderr: "",
			events: [{ type: "test:pass", data: { name: "r", entryFile: join(g.projectCwd, "test", "bug.test.ts") } }],
		});
		assert.equal(missingSummary.exitCode, 2);
		assert.match(missingSummary.message, /no overall summary/i);

		const signalCrash = classifyPostBuildRun(spec, {
			exitCode: null,
			signal: "SIGSEGV",
			stdout: "",
			stderr: "crashed",
			events: [],
		});
		assert.equal(signalCrash.exitCode, 2);
	}

	// M20 + N4: tampered result_hash refuses; custom upstreamIndexPath honored; absent upstream-index.json fails closed
	{
		const gTampered = makeGateRun(
			"m20-tamper",
			{ "test/bug.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("r", () => { assert.equal(1, 2); });\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "r" }] },
			{ tamperHash: true },
		);
		const preTamper = await runProtectedTestGate({ mode: "pre-build", projectCwd: gTampered.projectCwd, sessionDir: gTampered.sessionDir, upstreamIndexPath: gTampered.indexPath });
		assert.equal(preTamper.exitCode, 1);
		assert.match(preTamper.message, /hash mismatch/i);
		const postTamper = await runProtectedTestGate({ mode: "post-build", projectCwd: gTampered.projectCwd, sessionDir: gTampered.sessionDir, upstreamIndexPath: gTampered.indexPath });
		assert.equal(postTamper.exitCode, 2);
		assert.match(postTamper.message, /hash mismatch/i);

		// Absent upstream-index.json fails closed even with predecessorPathsJson supplied
		const gAbsent = makeGateRun(
			"m20-absent",
			{ "test/bug.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("r", () => { assert.equal(1, 2); });\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "r" }] },
			{ omitIndex: true },
		);
		const preAbsent = await runProtectedTestGate({
			mode: "pre-build",
			projectCwd: gAbsent.projectCwd,
			sessionDir: gAbsent.sessionDir,
			predecessorPathsJson: JSON.stringify({ "test-author": gAbsent.resPath }),
		});
		assert.equal(preAbsent.exitCode, 1);
		assert.match(preAbsent.message, /missing upstream-index\.json/i);

		// N4: custom upstreamIndexPath name inside sessionDir is honored (without default upstream-index.json existing)
		const gCustom = makeGateRun(
			"n4-custom",
			{ "test/bug.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("r", () => { assert.equal(1, 2); });\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "r" }] },
			{ indexFileName: "custom-upstream-index.json" },
		);
		const preCustom = await runProtectedTestGate({
			mode: "pre-build",
			projectCwd: gCustom.projectCwd,
			sessionDir: gCustom.sessionDir,
			upstreamIndexPath: gCustom.indexPath,
		});
		assert.equal(preCustom.exitCode, 0, preCustom.message);
	}

	// M22: pre-build blocks zero regression_tests (empty array)
	{
		const g = makeGateRun(
			"m22",
			{ "test/bug.test.ts": 'import test from "node:test";\ntest("passing", () => {});\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [] },
		);
		const res = await runProtectedTestGate({ mode: "pre-build", projectCwd: g.projectCwd, sessionDir: g.sessionDir, upstreamIndexPath: g.indexPath });
		assert.equal(res.exitCode, 1);
		assert.match(res.message, /no regression_tests/i);
	}

	// N3: spoofed AssertionError (without ERR_ASSERTION) and TypeError with ERR_ASSERTION are both BLOCKED
	for (const spoofCase of ["custom_name", "fake_code"] as const) {
		const code = spoofCase === "custom_name"
			? 'import test from "node:test";\nclass AssertionError extends Error { constructor(m: string) { super(m); this.name = "AssertionError"; } }\ntest("spoof", () => { throw new AssertionError("fake"); });\n'
			: 'import test from "node:test";\ntest("spoof", () => { throw Object.assign(new TypeError("fake"), { code: "ERR_ASSERTION" }); });\n';
		const g = makeGateRun(`n3-${spoofCase}`, { "test/bug.test.ts": code }, {
			test_files: ["test/bug.test.ts"],
			regression_tests: [{ file: "test/bug.test.ts", test_name: "spoof" }],
		});
		const res = await runProtectedTestGate({ mode: "pre-build", projectCwd: g.projectCwd, sessionDir: g.sessionDir, upstreamIndexPath: g.indexPath });
		assert.equal(res.exitCode, 1, `${spoofCase} must be blocked`);
		assert.match(res.message, /non-assertion/i);
	}

	// S3: truncated reporter NDJSON line and unexpected CLI/main errors exit 2, never 1
	{
		const g = makeGateRun(
			"s3-trunc",
			{ "test/bug.test.ts": 'import test from "node:test";\ntest("ok", () => {});\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "ok" }] },
		);
		const truncReporter = join(g.root, "trunc-reporter.mjs");
		writeFileSync(
			truncReporter,
			'export default async function* (source) { let sent = false; for await (const _ of source) { if (!sent) { sent = true; yield "{\\"type\\":\\"test:pass\\"\\n"; } } }\n',
		);
		const truncRes = await runProtectedTestGate({
			mode: "post-build",
			projectCwd: g.projectCwd,
			sessionDir: g.sessionDir,
			upstreamIndexPath: g.indexPath,
			reporterPath: truncReporter,
		});
		assert.equal(truncRes.exitCode, 2, "truncated reporter output must exit 2, never post-build reject 1");
		assert.match(truncRes.message, /internal error/i);

		const cliRes = spawnSync(
			process.execPath,
			[fileURLToPath(new URL("../factory/protected-test-gate.ts", import.meta.url)), "--mode", "post-build"],
			{ encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
		);
		assert.equal(cliRes.status, 2);
	}

	// N5: hanging test exceeds timeoutMs and exits 2
	{
		const g = makeGateRun(
			"n5-timeout",
			{ "test/bug.test.ts": 'import test from "node:test";\ntest("hangs", async () => { await new Promise(r => setTimeout(r, 10000)); });\n' },
			{ test_files: ["test/bug.test.ts"], regression_tests: [{ file: "test/bug.test.ts", test_name: "hangs" }] },
		);
		const preTimeout = await runProtectedTestGate({
			mode: "pre-build",
			projectCwd: g.projectCwd,
			sessionDir: g.sessionDir,
			upstreamIndexPath: g.indexPath,
			timeoutMs: 250,
		});
		assert.equal(preTimeout.exitCode, 2);
		assert.match(preTimeout.message, /timed out/i);
		const postTimeout = await runProtectedTestGate({
			mode: "post-build",
			projectCwd: g.projectCwd,
			sessionDir: g.sessionDir,
			upstreamIndexPath: g.indexPath,
			timeoutMs: 250,
		});
		assert.equal(postTimeout.exitCode, 2);
		assert.match(postTimeout.message, /timed out/i);
	}
});
