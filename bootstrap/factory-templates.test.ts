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

test("bundled catalog lists review-droid, rejects unknown template names listing catalog, and validates review-droid through dry-run and publish", async t => {
	const { listBundledTemplates, materializeTemplateDraft } = await import("../factory/templates.ts");
	assert.deepEqual(listBundledTemplates(), ["review-droid"]);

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
	const tplEqCompletions = factoryCmd.getArgumentCompletions("publish --template=");
	assert.ok(tplEqCompletions?.some(c => c.value === "publish --template=review-droid"));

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

