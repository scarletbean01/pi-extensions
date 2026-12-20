import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTaskInputRecord, taskInputPath } from "./contracts.ts";
import { pinFactoryKnowledgeToSession, readProjectKnowledge } from "./knowledge.ts";
import { BootstrapService, executableOnPath, shellQuote, type GenerateRequest } from "./lifecycle.ts";
import { atomicJson, delay, KNOWLEDGE_VERSION, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
import { createSteeringNoteRecord, readSteeringRecords, steeringClaimPath } from "./steering.ts";
import { classifyFailure, fakeProviderExtensionSource, gate, isolatedPiEnvironment, probeCommand, runSupervised, spawnGroup, startFakeProvider, type Capability } from "./test-harness.ts";
import { captureProviderRequest, providerRequestCapture, readProviderRequest } from "./test-support/capture-provider-request.ts";

const comsOverride = process.env.PI_BOOTSTRAP_TEST_COMS_EXTENSION;
const coms = comsOverride ?? fileURLToPath(new URL("../coms.ts", import.meta.url));
const persona = "Review the proposed patch for correctness.";
const baseline = readFileSync(new URL("./test-support/fixtures/default-provider-prompt.txt", import.meta.url), "utf8")
	.trimEnd().replace(/\n\n<docs>\n[\s\S]+?\n<\/docs>/, "");

async function probeComsSocket(dir: string): Promise<Capability> {
	const server = createServer();
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(join(dir, "probe.sock"), resolve);
		});
		await new Promise<void>(resolve => server.close(() => resolve()));
		return { ok: true };
	} catch (error) {
		if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
		return { ok: false, reason: classifyFailure(error, "Coms socket binding") };
	}
}

async function setupCapture(t: test.TestContext, extraSkills: [string, string][] = []) {
	const iso = isolatedPiEnvironment();
	t.after(() => iso.cleanup());
	if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) return;
	if (!gate(t, { ok: existsSync(coms), reason: `Coms extension not found at ${coms} (set PI_BOOTSTRAP_TEST_COMS_EXTENSION)` })) return;
	if (!comsOverride && !gate(t, await probeComsSocket(iso.comsDir))) return;

	for (const [name, description] of [["capture-review", "Review a patch."], ["capture-search", "Search a codebase."], ...extraSkills]) {
		const dir = join(iso.agentDir, "skills", name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nFixture instructions.\n`);
	}

	const config: WorkerConfig = {
		version: 2, task_id: "capture", token: "capture-token", session_dir: iso.sessionDir, project_cwd: iso.root,
		coms_dir: iso.comsDir, coms_project: "bootstrap-capture", instance_id: "a1-review", node_id: "review",
		persona_name: "review", attempt_id: "a1-review.1", persona, tools: ["read"], sub_task: "Review the patch.",
		topology: "chain", startup_message: "bootstrap-start:capture-token:a1-review", ready_timeout_ms: 10_000,
	};
	return { iso, config };
}

function assertWorkerPrompt(systemPrompt: string) {
	assert.ok(systemPrompt.startsWith("You are a coding assistant running inside pi"), "The provider prompt should start with Pi's default instructions");
	assert.doesNotMatch(systemPrompt, /^<docs>$|^- Main documentation:/m);
	assert.doesNotMatch(systemPrompt, /^<model>$|^You are powered by the model /m);
	const contractIdx = systemPrompt.indexOf("\n\n## Bootstrap execution contract\n");
	const personaIdx = systemPrompt.indexOf(`\n\n${persona}\n\n`);
	const authIdx = systemPrompt.indexOf("\n\n## Authoritative assignment instructions\n");
	assert.ok(contractIdx > 0 && personaIdx > contractIdx && authIdx > personaIdx, systemPrompt);
	assert.match(systemPrompt, /Call bootstrap_complete exactly once per assigned attempt/);
}

test("a bootstrapped agent sends its persona and all discovered skills without Pi's documentation", { timeout: 45_000 }, async t => {
	const fixture = await setupCapture(t);
	if (!fixture) return;
	const { iso, config } = fixture;
	const { payload, systemPrompt, skillNames } = await captureProviderRequest(iso, config, coms);
	assertWorkerPrompt(systemPrompt);
	assert.deepEqual([...skillNames].sort(), ["capture-review", "capture-search"], systemPrompt);
	const [defaultPrompt] = systemPrompt.split("\n\n## Bootstrap execution contract", 1);
	const normalized = defaultPrompt
		.replaceAll(realpathSync(iso.root), "<fixture-root>")
		.replaceAll(iso.root, "<fixture-root>")
		.replace(/(?<=^<available_skills>\n)[\s\S]*?(?=\n<\/available_skills>$)/m,
			block => block.split(/(?<=<\/skill>)\n/).sort().join("\n"));
	assert.equal(normalized, baseline, "Pi's default prompt changed");
	const userMessage = payload.messages?.find(m => m.role === "user");
	const userText = typeof userMessage?.content === "string"
		? userMessage.content
		: Array.isArray(userMessage?.content)
			? userMessage.content.map(part => typeof part === "string" ? part : (part as { text?: string })?.text ?? "").join("")
			: "";
	assert.match(userText, /Run: capture\..*Attempt: a1-review\.1\./);
	assert.doesNotMatch(userText, /Review the patch\./);
	const repeated = await captureProviderRequest(iso, config, coms);
	assert.equal(repeated.systemPrompt, systemPrompt, "Identical launch inputs should produce the same provider prompt");
	assert.deepEqual(iso.homeLeaks(), []);
});

for (const { label, flag, expected } of [
	{ label: "one allowed skill", flag: "capture-review", expected: ["capture-review"] },
	{ label: "several allowed skills", flag: "capture-review,capture-search", expected: ["capture-review", "capture-search"] },
	{ label: "an empty list of allowed skills", flag: "none", expected: [] },
]) {
	test(`a bootstrapped agent applies ${label} to its provider prompt`, { timeout: 45_000 }, async t => {
		const fixture = await setupCapture(t, [["capture-build", "Build a project."], ["none", "Reserved skill name."]]);
		if (!fixture) return;
		const { iso, config } = fixture;
		const { systemPrompt, skillNames } = await captureProviderRequest(iso, config, coms, ["--allowed-skills", flag]);
		assertWorkerPrompt(systemPrompt);
		assert.deepEqual([...skillNames].sort(), expected, systemPrompt);
		assert.doesNotMatch(systemPrompt, /capture-build|Build a project\.|Reserved skill name\./);
		if (!expected.length) assert.doesNotMatch(systemPrompt, /<skills>|<available_skills>/);
		assert.deepEqual(iso.homeLeaks(), []);
	});
}

test("a bootstrapped agent with one selected skill omits Pi's documentation", { timeout: 30_000 }, async t => {
	const fixture = await setupCapture(t);
	if (!fixture) return;
	const { iso, config } = fixture;
	const skill = join(iso.agentDir, "skills", "capture-review", "SKILL.md");
	const { systemPrompt, skillNames } = await captureProviderRequest(iso, config, coms, ["--no-skills", "--skill", skill]);
	assertWorkerPrompt(systemPrompt);
	assert.deepEqual(skillNames, ["capture-review"], systemPrompt);
	assert.deepEqual(iso.homeLeaks(), []);
});

test("a migrated global persona applies its alias, thinking level and allowed skills in a real Pi child", { timeout: 45_000 }, async t => {
	const fixture = await setupCapture(t);
	if (!fixture) return;
	const { iso } = fixture;
	const legacyDir = join(iso.home, ".claude", "agents");
	const personaDir = join(iso.agentDir, "agents");
	mkdirSync(legacyDir, { recursive: true });
	mkdirSync(personaDir, { recursive: true });
	const { providerPath, extensionPath, capturePath } = providerRequestCapture(iso.root, true);
	const legacyPersona = join(legacyDir, "review.md");
	writeFileSync(legacyPersona, `---
model: ReviewModel
tools: read
skills: capture-review
extensions: ${providerPath}, ${extensionPath}
---
${persona}
`);
	copyFileSync(legacyPersona, join(personaDir, "review.md"));
	writeFileSync(join(iso.agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: { reviewmodel: { model: "bootstrap-fake/model", thinking: "high" } },
	}));
	const homeBeforeLaunch = iso.homeLeaks();

	// Replace the Herdr pane with a supervised process running the generated launcher in print mode.
	const bin = join(iso.root, "bin");
	const pi = executableOnPath("pi", iso.env);
	mkdirSync(bin);
	writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(bin, "pi"), `#!/bin/sh
exec ${shellQuote(pi)} --no-extensions --no-prompt-templates --no-mcp --no-context-files --offline --no-session -p "$@"
`, { mode: 0o700 });
	const env = { ...iso.env, HERDR_ENV: "1", HERDR_PANE_ID: "caller", PATH: [bin, iso.env.PATH].join(delimiter) };
	let child: ReturnType<typeof runSupervised> | undefined;
	const service = new BootstrapService({
		extensionDir: fileURLToPath(new URL("..", import.meta.url)),
		stateDir: iso.stateDir, home: iso.home, env, pollMs: 20,
		exec: async (_command, args) => {
			let result: unknown = {};
			if (args[0] === "pane" && args[1] === "get") result = { pane: { workspace_id: "workspace" } };
			else if (args[0] === "tab" && args[1] === "create") result = { tab: { tab_id: "tab" }, root_pane: { pane_id: "pane", terminal_id: "terminal" } };
			else if (args[0] === "pane" && args[1] === "run") {
				child = runSupervised("/bin/sh", ["-c", args[3]], { cwd: iso.root, env: iso.env, timeoutMs: 20_000 });
				void child.catch(() => {});
			} else assert.fail(`Unexpected Herdr command: ${args.join(" ")}`);
			return { code: 0, stdout: JSON.stringify({ result }), stderr: "" };
		},
	});
	const request: GenerateRequest = {
		topology: "chain", task: "Review", project_cwd: iso.root, coms_extension: coms, ready_timeout_ms: 15_000,
		agents: [{ persona: "review", sub_task: "Review the patch." }],
	};
	assert.equal(service.plan(request).agents[0].persona_file, join(personaDir, "review.md"));
	const run = await service.generate(request);
	assert.ok(child, run.error);
	const result = await child;
	const diagnostics = `\n${run.error ?? ""}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`;
	assert.equal(run.status, "applied", diagnostics);
	assert.equal(result.timedOut, false, diagnostics);
	assert.equal(result.code, 0, diagnostics);

	const capture = readProviderRequest(capturePath, diagnostics);
	assert.equal(capture.model, "bootstrap-fake/model");
	assert.equal(capture.payload.model, "model");
	assert.equal(capture.thinking, "high");
	assert.equal(capture.payload.reasoning_effort, "high");
	assert.deepEqual(capture.skillNames, ["capture-review"], capture.systemPrompt);
	assert.doesNotMatch(capture.systemPrompt, /capture-search|Search a codebase\./);
	assertWorkerPrompt(capture.systemPrompt);
	assert.deepEqual(iso.homeLeaks(), homeBeforeLaunch);
});

async function runTwoNodeReviewLoopWire(t: test.TestContext, withKnowledge: boolean): Promise<void> {
	const iso = isolatedPiEnvironment();
	const root = iso.root;
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) { iso.cleanup(); return; }
	if (!gate(t, { ok: existsSync(coms), reason: `Coms extension not found at ${coms}` })) { iso.cleanup(); return; }
	if (!comsOverride && !gate(t, await probeComsSocket(iso.comsDir))) { iso.cleanup(); return; }

	let pinnedKnowledge: NonNullable<ReturnType<typeof readProjectKnowledge>> | undefined;
	if (withKnowledge) {
		mkdirSync(join(root, ".pi", "factory-knowledge"), { recursive: true });
		writeFileSync(join(root, ".pi", "factory-knowledge", "arch.md"), "SECRET_LOOP_WIRE_SHARD\n", "utf8");
		writeFileSync(join(root, ".pi", "factory-knowledge", "index.json"), JSON.stringify({
			version: 1,
			topics: [{ id: "arch", path: "arch.md", summary: "Architecture" }],
		}));
		pinnedKnowledge = readProjectKnowledge(root)!;
		pinFactoryKnowledgeToSession(root, pinnedKnowledge, false);
	}

	const buildProvider = await startFakeProvider({
		replies: [
			{ toolCalls: [{ id: "call_b1", name: "bootstrap_complete", arguments: { status: "success", summary: "Build 1", detail: "Initial build" } }] },
			{ toolCalls: [{ id: "call_b2", name: "bootstrap_complete", arguments: { status: "success", summary: "Build 2" } }] },
		],
	});
	const reviewProvider = await startFakeProvider({
		replies: [
			{ toolCalls: [{ id: "call_r1", name: "bootstrap_complete", arguments: { status: "success", summary: "Missing edge-case test", detail: "Add an empty-input test", outputs: { verdict: "revise" } } }] },
			{ toolCalls: [{ id: "call_r2", name: "bootstrap_complete", arguments: { status: "success", summary: "Approved", detail: "All good", outputs: { verdict: "approve" } } }] },
		],
	});
	const buildProviderPath = join(root, "build-provider.ts");
	const reviewProviderPath = join(root, "review-provider.ts");
	writeFileSync(buildProviderPath, fakeProviderExtensionSource(buildProvider.baseUrl));
	writeFileSync(reviewProviderPath, fakeProviderExtensionSource(reviewProvider.baseUrl));

	const project = withKnowledge ? "bootstrap-wire-2node-loop-knowledge" : "bootstrap-wire-2node-loop";
	const taskId = withKnowledge ? "wire-2node-loop-knowledge" : "wire-2node-loop";
	const reviewPlan = {
		max_total_attempts: 6, max_total_attempts_source: "built-in" as const, node_count: 2,
		loops: [{ reviewer: "a2-review", target: "a1-build", members: ["a1-build", "a2-review"], field: "verdict", approve: "approve", reject: "revise", max_revisions: 2, on_exhausted: "needs_attention" as const }],
	};
	const roster = [
		{ instance_id: "a1-build", node_id: "build", persona_name: "builder", step: 1, sub_task: "Build the module" },
		{ instance_id: "a2-review", node_id: "review", persona_name: "reviewer", step: 2, sub_task: "Review the module" },
	];
	const knowledgeBrief = pinnedKnowledge
		? { digest: pinnedKnowledge.snapshot.digest, topic_ids: pinnedKnowledge.snapshot.topic_ids }
		: undefined;
	const buildConfig: WorkerConfig = {
		version: pinnedKnowledge ? KNOWLEDGE_VERSION : 5, task_id: taskId, token: "wire-2node-token", session_dir: root, project_cwd: root,
		coms_dir: iso.comsDir, coms_project: project, instance_id: "a1-build", node_id: "build", persona_name: "builder", attempt_id: "a1-build.1",
		persona: "You are the builder persona.", tools: [], task: "Ship module", goal: "Ship module", sub_task: "Build the module",
		topology: "chain", collaboration_mode: "independent", successor: "a2-review", outbound_edges: ["a2-review"], handoff_protocol: 1,
		startup_message: "bootstrap-start:wire-2node-token:a1-build", ready_timeout_ms: 15_000,
		roster, review_plan: reviewPlan,
		...(pinnedKnowledge ? { factory_knowledge: pinnedKnowledge.snapshot } : {}),
	};
	const reviewConfig: WorkerConfig = {
		version: pinnedKnowledge ? KNOWLEDGE_VERSION : 5, task_id: taskId, token: "wire-2node-token", session_dir: root, project_cwd: root,
		coms_dir: iso.comsDir, coms_project: project, instance_id: "a2-review", node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1",
		persona: "You are the reviewer persona.", tools: [], task: "Ship module", goal: "Ship module", sub_task: "Review the module",
		topology: "chain", collaboration_mode: "independent", predecessor: "a1-build", handoff_protocol: 1,
		output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
		startup_message: "bootstrap-start:wire-2node-token:a2-review", ready_timeout_ms: 15_000,
		roster, review_plan: reviewPlan,
		...(pinnedKnowledge ? { factory_knowledge: pinnedKnowledge.snapshot } : {}),
	};
	const buildConfigPath = join(root, "a1-build.config.json");
	const reviewConfigPath = join(root, "a2-review.config.json");
	atomicJson(buildConfigPath, buildConfig);
	atomicJson(reviewConfigPath, reviewConfig);
	atomicJson(taskInputPath(root, "a1-build.1"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "build", persona_name: "builder", attempt_id: "a1-build.1", instance_id: "a1-build" },
		brief: { task: "Ship module", goal: "Ship module", ...(knowledgeBrief ? { factory_knowledge: knowledgeBrief } : {}) },
		assignment: { sub_task: "Build the module" }, roster,
	}));
	atomicJson(taskInputPath(root, "a2-review.1"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1", instance_id: "a2-review" },
		brief: { task: "Ship module", goal: "Ship module", ...(knowledgeBrief ? { factory_knowledge: knowledgeBrief } : {}) },
		assignment: { sub_task: "Review the module" }, roster,
	}));
	atomicJson(join(root, "upstream-index.json"), { version: 2, run_id: taskId, updated_at: new Date().toISOString(), entries: [] });

	const isolatedArgs = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "--mode", "rpc"];
	const spawnWorker = (cfg: WorkerConfig, cfgPath: string, providerPath: string) => {
		const group = spawnGroup("pi", [
			...isolatedArgs, "-e", providerPath, "--model", "bootstrap-fake/model", "-e", coms, "-e", join(extensionDir, "bootstrap", "worker.ts"),
			"--cname", cfg.instance_id, "--project", cfg.coms_project, "--bootstrap-worker-config", cfgPath,
		], { cwd: root, env: iso.env });
		const out = { stdout: "", stderr: "" };
		group.child.stdout.on("data", data => { out.stdout += data.toString(); });
		group.child.stderr.on("data", data => { out.stderr += data.toString(); });
		return { group, out };
	};
	const buildWorker = spawnWorker(buildConfig, buildConfigPath, buildProviderPath);
	const reviewWorker = spawnWorker(reviewConfig, reviewConfigPath, reviewProviderPath);
	t.after(async () => {
		await buildWorker.group.stop();
		await reviewWorker.group.stop();
		await buildProvider.close();
		await reviewProvider.close();
		iso.cleanup();
	});

	const until = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 25_000;
		while (!predicate()) {
			assert.equal(buildWorker.group.child.exitCode, null, `${message}: builder exited\n${buildWorker.out.stderr}\n${buildWorker.out.stdout}`);
			assert.equal(reviewWorker.group.child.exitCode, null, `${message}: reviewer exited\n${reviewWorker.out.stderr}\n${reviewWorker.out.stdout}`);
			assert.ok(Date.now() < deadline, `${message}\nbuild stderr:${buildWorker.out.stderr}\nreview stderr:${reviewWorker.out.stderr}`);
			await delay(25);
		}
	};

	await until(() => existsSync(readyPath(root, "a1-build")) && existsSync(readyPath(root, "a2-review")), "Workers did not acknowledge readiness");
	atomicJson(join(root, "release.json"), { task_id: buildConfig.task_id, token: buildConfig.token });
	reviewWorker.group.child.stdin.write(JSON.stringify({ id: "activate-review", type: "prompt", message: reviewConfig.startup_message }) + "\n");
	await until(() => reviewWorker.out.stdout.includes('"id":"activate-review"'), "Reviewer did not consume follower startup prompt");
	buildWorker.group.child.stdin.write(JSON.stringify({ id: "activate-build", type: "prompt", message: buildConfig.startup_message }) + "\n");

	await until(() =>
		existsSync(resultPath(root, "a1-build.1")) &&
		existsSync(resultPath(root, "a2-review.1")) &&
		existsSync(resultPath(root, "a1-build.2")) &&
		existsSync(resultPath(root, "a2-review.2")) &&
		existsSync(join(root, "a2-review.finalize.json")) &&
		buildWorker.out.stdout.split('"type":"agent_settled"').length - 1 >= 2 &&
		reviewWorker.out.stdout.split('"type":"agent_settled"').length - 1 >= 2,
	"Two-node review loop did not complete");
	await delay(150);

	buildProvider.assertNoUnexpectedCalls();
	reviewProvider.assertNoUnexpectedCalls();
	assert.equal(buildProvider.requests().length, 2);
	assert.equal(reviewProvider.requests().length, 2);

	const msgText = (content: unknown): string => {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) return content.map(part => typeof part === "string" ? part : (part as { text?: string })?.text ?? "").join("");
		return "";
	};
	const parseWire = (rawBody: string) => {
		const payload = JSON.parse(rawBody) as {
			messages?: Array<{ role: string; content: unknown }>;
			tools?: Array<{ function?: { name?: string; description?: string; parameters?: { required?: string[]; properties?: Record<string, unknown> } } }>;
		};
		const messages = payload.messages ?? [];
		const sysMsg = messages.find(m => ["system", "developer"].includes(m.role));
		const tools = payload.tools ?? [];
		const toolNames = tools.map(tool => tool.function?.name).filter((name): name is string => typeof name === "string");
		return { messages, systemPrompt: msgText(sysMsg?.content), tools, toolNames };
	};

	const b1 = parseWire(buildProvider.requests()[0]!.body);
	const b2 = parseWire(buildProvider.requests()[1]!.body);
	const r1 = parseWire(reviewProvider.requests()[0]!.body);
	const r2 = parseWire(reviewProvider.requests()[1]!.body);

	// 0. Independent mode gates out all coms_* tools and unused bootstrap_verify while keeping internal handoffs working;
	//    bootstrap_complete omits detail from required and omits direction_conflict on non-intervention runs.
	for (const [label, wire] of [["build#1", b1], ["build#2", b2], ["review#1", r1], ["review#2", r2]] as const) {
		for (const omitted of ["coms_list", "coms_send", "coms_get", "coms_await", "bootstrap_verify"]) {
			assert.equal(wire.toolNames.includes(omitted), false, `${label}: ${omitted} must not be exposed on wire`);
		}
		assert.ok(wire.toolNames.includes("bootstrap_read_input"), `${label}: loop member must retain bootstrap_read_input`);
		const completeSchema = wire.tools.find(tool => tool.function?.name === "bootstrap_complete")?.function;
		assert.ok(completeSchema, `${label}: bootstrap_complete must be exposed`);
		assert.deepEqual(completeSchema.parameters?.required, ["status", "summary"], `${label}: detail must be optional`);
		assert.equal("direction_conflict" in (completeSchema.parameters?.properties ?? {}), false, `${label}: direction_conflict must be omitted`);
	}
	assert.equal(JSON.parse(readFileSync(resultPath(root, "a1-build.2"), "utf8")).result.detail, "", "omitted detail must persist as empty string");

	// 1. Byte-identical wire systemPrompt and tools across attempt 1 and attempt 2 for both parked loop agents!
	assert.equal(b2.systemPrompt, b1.systemPrompt, "Builder wire systemPrompt must be byte-identical across attempt 1 and attempt 2");
	assert.equal(r2.systemPrompt, r1.systemPrompt, "Reviewer wire systemPrompt must be byte-identical across attempt 1 and attempt 2");
	assert.deepEqual(b2.tools, b1.tools, "Builder wire tools must be identical across attempt 1 and attempt 2");
	assert.deepEqual(r2.tools, r1.tools, "Reviewer wire tools must be identical across attempt 1 and attempt 2");

	// 2. Shared prefix (Pi basePrompt + static Bootstrap contract) is byte-identical across builder and reviewer personas!
	const splitAtPersona = (sys: string, personaText: string) => sys.split(`\n\n${personaText}\n\n`)[0]!;
	const bPrefix = splitAtPersona(b1.systemPrompt, buildConfig.persona);
	const rPrefix = splitAtPersona(r1.systemPrompt, reviewConfig.persona);
	assert.equal(bPrefix, rPrefix, "Base prompt + static Bootstrap contract prefix must match byte-for-byte across personas");
	assert.doesNotMatch(bPrefix, /wire-2node-loop|a1-build|a2-review|coms_send|coms_await/);

	// 3. Deduplicated brief: no Goal: line when identical to task, no Run roster in independent mode, neighbor orientation only.
	assert.doesNotMatch(b1.systemPrompt, /^Goal:/m);
	assert.doesNotMatch(b1.systemPrompt, /Run roster/);
	assert.match(b1.systemPrompt, /^Downstream: review$/m);
	assert.match(r1.systemPrompt, /^Upstream: build$/m);

	// 4. Attempt 1 trigger message carries identity without repeating sub_task; attempt 2 revision message carries findings once.
	const b1User = msgText(b1.messages.find(m => m.role === "user")?.content);
	assert.match(b1User, /Attempt: a1-build\.1\./);
	assert.doesNotMatch(b1User, /Build the module/);
	assert.doesNotMatch(b1.systemPrompt, /Attempt:|wire-2node-token/);

	const b2RevMsg = msgText(b2.messages.at(-1)?.content);
	assert.match(b2RevMsg, /NEW REVISION ASSIGNMENT — Attempt a1-build\.2/);
	assert.match(b2RevMsg, /handoff notification only wakes you/i);
	assert.match(b2RevMsg, /Missing edge-case test/);
	assert.match(b2RevMsg, /Add an empty-input test/);
	assert.equal(b2RevMsg.split("Missing edge-case test").length - 1, 1, "Latest review findings must appear once in revision message");
	assert.doesNotMatch(b2.systemPrompt, /Missing edge-case test|Add an empty-input test/);

	const r2RevMsg = msgText(r2.messages.at(-1)?.content);
	assert.match(r2RevMsg, /NEW ATTEMPT ASSIGNMENT — Attempt a2-review\.2/);
	assert.match(r2RevMsg, /handoff notification only wakes you/i);

	// 5. Claimed handoff transport envelopes are filtered without collapsing mid-conversation system messages or breaking message prefix.
	assert.deepEqual(
		b2.messages.slice(0, b1.messages.length),
		b1.messages,
		"Builder attempt 2 must preserve attempt 1 message prefix (including system messages in place)",
	);
	assert.deepEqual(
		r2.messages.slice(0, r1.messages.length),
		r1.messages,
		"Reviewer attempt 2 must preserve attempt 1 message prefix (including system messages in place)",
	);
	for (const [label, wire] of [["build#2", b2], ["review#2", r2]] as const) {
		for (const message of wire.messages) {
			assert.doesNotMatch(
				msgText(message.content),
				/bootstrap-handoff:wire-2node-token:/,
				`${label}: claimed bootstrap-handoff transport envelope must be filtered from wire messages`,
			);
		}
	}

	if (withKnowledge) {
		for (const [label, wire] of [["build#1", b1], ["build#2", b2], ["review#1", r1], ["review#2", r2]] as const) {
			assert.match(wire.systemPrompt, /Factory knowledge topics/, `${label}: systemPrompt must include Factory knowledge topics directory line`);
			assert.doesNotMatch(wire.systemPrompt, /SECRET_LOOP_WIRE_SHARD/, `${label}: systemPrompt must never include knowledge shard text`);
		}
	}

	buildWorker.group.child.stdin.end();
	reviewWorker.group.child.stdin.end();
	await Promise.all([buildWorker.group.closed, reviewWorker.group.closed]);
	assert.equal(buildWorker.group.child.exitCode, 0, buildWorker.out.stderr);
	assert.equal(reviewWorker.group.child.exitCode, 0, reviewWorker.out.stderr);
	assert.deepEqual(iso.homeLeaks(), []);
}

test("real Pi 2-node review loop sends byte-identical wire systemPrompt on attempt 1 and attempt 2, shares static prefix across personas, and delivers revision findings once", { timeout: 45_000 }, async t => {
	await runTwoNodeReviewLoopWire(t, false);
});

test("real Pi 2-node review loop with pinned factory knowledge keeps wire systemPrompt and tools byte-identical across parked revisions without shard text", { timeout: 45_000 }, async t => {
	await runTwoNodeReviewLoopWire(t, true);
});

test("isolated independent root node exposes only persona tools plus bootstrap_complete on real Pi wire payload", { timeout: 45_000 }, async t => {
	const fixture = await setupCapture(t);
	if (!fixture) return;
	const { iso, config } = fixture;
	const independentRoot: WorkerConfig = {
		...config,
		collaboration_mode: "independent",
		task: "Short task",
		sub_task: "Review the patch.",
	};
	const { payload, systemPrompt } = await captureProviderRequest(iso, independentRoot, coms);
	const wireToolNames = ((payload as { tools?: Array<{ function?: { name?: string } }> }).tools ?? [])
		.map(tool => tool.function?.name)
		.filter((name): name is string => typeof name === "string");
	assert.deepEqual(wireToolNames, ["read", "bootstrap_complete"]);
	assert.doesNotMatch(systemPrompt, /bootstrap_read_input/);
	assert.deepEqual(iso.homeLeaks(), []);
});

test("isolated independent root node with pinned factory knowledge exposes bootstrap_read_input on real Pi wire payload without shard text in systemPrompt", { timeout: 45_000 }, async t => {
	const fixture = await setupCapture(t);
	if (!fixture) return;
	const { iso, config } = fixture;
	mkdirSync(join(iso.root, ".pi", "factory-knowledge"), { recursive: true });
	writeFileSync(join(iso.root, ".pi", "factory-knowledge", "arch.md"), "SECRET_WIRE_SHARD_CONTENT\n", "utf8");
	writeFileSync(join(iso.root, ".pi", "factory-knowledge", "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "arch", path: "arch.md", summary: "Architecture" }],
	}));
	const loaded = readProjectKnowledge(iso.root)!;
	pinFactoryKnowledgeToSession(iso.sessionDir, loaded, false);

	const rootWithKnowledge: WorkerConfig = {
		...config,
		version: KNOWLEDGE_VERSION,
		collaboration_mode: "independent",
		task: "Short task",
		sub_task: "Review the patch.",
		factory_knowledge: loaded.snapshot,
	};
	atomicJson(taskInputPath(iso.sessionDir, rootWithKnowledge.instance_id), buildTaskInputRecord({
		identity: {
			run_id: rootWithKnowledge.task_id,
			node_id: rootWithKnowledge.node_id,
			persona_name: rootWithKnowledge.persona_name,
			attempt_id: rootWithKnowledge.attempt_id ?? rootWithKnowledge.instance_id,
			instance_id: rootWithKnowledge.instance_id,
		},
		brief: {
			task: "Short task",
			factory_knowledge: { digest: loaded.snapshot.digest, topic_ids: loaded.snapshot.topic_ids },
		},
		assignment: { sub_task: "Review the patch." },
	}));
	const { payload, systemPrompt } = await captureProviderRequest(iso, rootWithKnowledge, coms);
	const wireToolNames = ((payload as { tools?: Array<{ function?: { name?: string } }> }).tools ?? [])
		.map(tool => tool.function?.name)
		.filter((name): name is string => typeof name === "string");
	assert.deepEqual(wireToolNames, ["read", "bootstrap_complete", "bootstrap_read_input"]);
	assert.match(systemPrompt, /Factory knowledge topics/);
	assert.doesNotMatch(systemPrompt, /SECRET_WIRE_SHARD_CONTENT/);
	assert.deepEqual(iso.homeLeaks(), []);
});

test("real Pi worker keeps wire systemPrompt byte-identical with startup and mid-flight steer notes and enforces bootstrap_complete guard", { timeout: 60_000 }, async t => {
	const iso = isolatedPiEnvironment();
	const root = iso.root;
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) { iso.cleanup(); return; }
	if (!gate(t, { ok: existsSync(coms), reason: `Coms extension not found at ${coms}` })) { iso.cleanup(); return; }
	if (!comsOverride && !gate(t, await probeComsSocket(iso.comsDir))) { iso.cleanup(); return; }

	const project = "bootstrap-wire-steering";
	const workerConfig: WorkerConfig = {
		version: 2, task_id: "wire-steer-1", token: "wire-steer-token", session_dir: root, project_cwd: root,
		coms_dir: iso.comsDir, coms_project: project, instance_id: "a1-build", node_id: "build", persona_name: "builder", attempt_id: "a1-build.1",
		persona: "You are the builder persona.", tools: ["bash"], task: "Ship steered module", goal: "Ship steered module", sub_task: "Build the module",
		topology: "chain", collaboration_mode: "independent", startup_message: "bootstrap-start:wire-steer-token:a1-build", ready_timeout_ms: 15_000,
	};

	// First capture baseline wire systemPrompt for an identical unsteered worker config.
	const baselineIso = isolatedPiEnvironment();
	t.after(() => baselineIso.cleanup());
	const baselineConfig: WorkerConfig = {
		...workerConfig,
		session_dir: baselineIso.sessionDir,
		project_cwd: baselineIso.root,
		coms_dir: baselineIso.comsDir,
	};
	const baselineCapture = await captureProviderRequest(baselineIso, baselineConfig, coms);

	// Queue a startup steering note before the steered worker starts.
	const nStartup = createSteeringNoteRecord({
		sessionDir: root, taskId: workerConfig.task_id, runToken: workerConfig.token,
		nodeId: workerConfig.node_id, instanceId: workerConfig.instance_id, text: "Startup steering instruction",
	});
	const markerFile = join(root, "tool-proceed.flag");
	let nGuardId = "";

	const calls: Array<{ body: string; expected: boolean }> = [];
	const server = createHttpServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", chunk => chunks.push(chunk));
		req.on("end", () => {
			const callIndex = calls.length;
			const body = Buffer.concat(chunks).toString("utf8");
			const expected = callIndex < 3;
			calls.push({ body, expected });
			if (!expected) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "unexpected model call", type: "unexpected_call" } }));
				return;
			}
			const chunk = (delta: object, finish: string | null) =>
				`data: ${JSON.stringify({ id: "chatcmpl-steer", object: "chat.completion.chunk", created: 0, model: "model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			let toolCall: { id: string; name: string; arguments: Record<string, unknown> };
			if (callIndex === 0) {
				// Hold tool execution open until the mid-flight steering poll claims and queues steer delivery.
				toolCall = {
					id: "call_wait_steer",
					name: "bash",
					arguments: { command: `i=0; while [ ! -f ${JSON.stringify(markerFile)} ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done` },
				};
			} else if (callIndex === 1) {
				// Record a late steering note right before sending bootstrap_complete so complete_guard intercepts it deterministically.
				nGuardId = createSteeringNoteRecord({
					sessionDir: root, taskId: workerConfig.task_id, runToken: workerConfig.token,
					nodeId: workerConfig.node_id, instanceId: workerConfig.instance_id, text: "Late complete-guard instruction",
				}).note_id;
				toolCall = {
					id: "call_complete_blocked",
					name: "bootstrap_complete",
					arguments: { status: "success", summary: "Early complete", detail: "Before late note" },
				};
			} else {
				toolCall = {
					id: "call_complete_final",
					name: "bootstrap_complete",
					arguments: { status: "success", summary: "Steered build complete", detail: "Addressed startup, mid-flight, and complete-guard notes" },
				};
			}
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write(chunk({
				role: "assistant",
				tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }],
			}, null));
			res.write(chunk({}, "tool_calls"));
			res.write(`data: ${JSON.stringify({ id: "chatcmpl-steer", object: "chat.completion.chunk", created: 0, model: "model", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const baseUrl = `http://127.0.0.1:${addr.port}`;

	const providerPath = join(root, "steer-provider.ts");
	writeFileSync(providerPath, fakeProviderExtensionSource(baseUrl));
	const configPath = join(root, "a1-build.config.json");
	atomicJson(configPath, workerConfig);
	atomicJson(taskInputPath(root, "a1-build"), buildTaskInputRecord({
		identity: { run_id: workerConfig.task_id, node_id: "build", persona_name: "builder", attempt_id: "a1-build.1", instance_id: "a1-build" },
		brief: { task: "Ship steered module", goal: "Ship steered module" },
		assignment: { sub_task: "Build the module" },
		roster: [{ instance_id: "a1-build", node_id: "build", persona_name: "builder", step: 1, sub_task: "Build the module" }],
	}));
	atomicJson(join(root, "upstream-index.json"), { version: 2, run_id: workerConfig.task_id, updated_at: new Date().toISOString(), entries: [] });

	const isolatedArgs = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "--mode", "rpc"];
	const worker = spawnGroup("pi", [
		...isolatedArgs, "-e", providerPath, "--model", "bootstrap-fake/model", "-e", coms, "-e", join(extensionDir, "bootstrap", "worker.ts"),
		"--cname", workerConfig.instance_id, "--project", workerConfig.coms_project, "--bootstrap-worker-config", configPath,
	], { cwd: root, env: iso.env });
	const out = { stdout: "", stderr: "" };
	worker.child.stdout.on("data", data => { out.stdout += data.toString(); });
	worker.child.stderr.on("data", data => { out.stderr += data.toString(); });
	t.after(async () => {
		await worker.stop();
		await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
		iso.cleanup();
	});

	const until = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 30_000;
		while (!predicate()) {
			assert.equal(worker.child.exitCode, null, `${message}: worker exited\n${out.stderr}\n${out.stdout}`);
			assert.ok(Date.now() < deadline, `${message}\nstderr: ${out.stderr}\nstdout: ${out.stdout}`);
			await delay(25);
		}
	};

	await until(() => existsSync(readyPath(root, "a1-build")), "Worker did not acknowledge readiness");
	atomicJson(join(root, "release.json"), { task_id: workerConfig.task_id, token: workerConfig.token });
	worker.child.stdin.write(JSON.stringify({ id: "activate-build", type: "prompt", message: workerConfig.startup_message }) + "\n");

	// Wait until the first provider request arrived and bash tool execution started.
	await until(() => calls.length >= 1, "Worker did not send initial provider request");
	// Create a mid-flight steering note while bash is executing, wait for worker poll to claim it, then release bash.
	const nMidFlight = createSteeringNoteRecord({
		sessionDir: root, taskId: workerConfig.task_id, runToken: workerConfig.token,
		nodeId: workerConfig.node_id, instanceId: workerConfig.instance_id, text: "Mid-flight steer instruction",
	});
	await until(() => existsSync(steeringClaimPath(root, nMidFlight.note_id)), "Worker did not claim mid-flight steering note via polling");
	writeFileSync(markerFile, "go\n");

	// Wait for completion after mid-flight steer + complete_guard turns.
	await until(() => existsSync(resultPath(root, "a1-build")) && out.stdout.includes('"type":"agent_settled"'), "Steered worker did not complete");
	await delay(150);

	assert.equal(calls.filter(c => !c.expected).length, 0, "Unexpected provider call");
	assert.equal(calls.length, 3, `Expected 3 provider requests (initial, mid-flight steer, complete_guard), got ${calls.length}`);

	const msgText = (content: unknown): string => {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) return content.map(part => typeof part === "string" ? part : (part as { text?: string })?.text ?? "").join("");
		return "";
	};
	const parseWire = (rawBody: string) => {
		const payload = JSON.parse(rawBody) as { messages?: Array<{ role: string; content: unknown }> };
		const messages = payload.messages ?? [];
		const sysMsg = messages.find(m => ["system", "developer"].includes(m.role));
		return {
			messages,
			systemPrompt: msgText(sysMsg?.content),
			allText: messages.filter(m => !["system", "developer"].includes(m.role)).map(m => msgText(m.content)).join("\n---\n"),
		};
	};

	const req1 = parseWire(calls[0]!.body);
	const req2 = parseWire(calls[1]!.body);
	const req3 = parseWire(calls[2]!.body);

	// ADR 0005: systemPrompt stays byte-identical across unsteered baseline, startup steering, mid-flight steer, and complete_guard!
	// Normalize temp root path in cwd header between baselineIso and iso before comparing against unsteered baseline.
	const normBase = baselineCapture.systemPrompt
		.replaceAll(realpathSync(baselineIso.root), "<root>")
		.replaceAll(baselineIso.root, "<root>");
	const normReq1 = req1.systemPrompt
		.replaceAll(realpathSync(root), "<root>")
		.replaceAll(root, "<root>");
	assert.equal(normReq1, normBase, "ADR 0005: startup steering note must keep wire systemPrompt byte-identical to unsteered baseline");
	assert.equal(req2.systemPrompt, req1.systemPrompt, "ADR 0005: mid-flight steer must keep wire systemPrompt byte-identical");
	assert.equal(req3.systemPrompt, req1.systemPrompt, "ADR 0005: complete_guard turn must keep wire systemPrompt byte-identical");
	assert.doesNotMatch(req1.systemPrompt, /Startup steering instruction|Mid-flight steer instruction|Late complete-guard instruction/);

	// Verify startup, mid-flight steer, and complete_guard notes arrived in turn messages on the active attempt.
	assert.match(req1.allText, /Startup steering instruction/);
	assert.match(req2.allText, /Mid-flight steer instruction/);
	assert.match(req2.allText, /Authority boundary:/);
	assert.match(req3.allText, /Late complete-guard instruction/);
	assert.equal(req3.allText.split("Late complete-guard instruction").length - 1, 1, "complete_guard note text must not be duplicated into turn context");

	const records = readSteeringRecords(root, { task_id: workerConfig.task_id, run_token: workerConfig.token });
	assert.equal(records.claims.get(nStartup.note_id)?.delivery_mode, "startup");
	assert.equal(records.claims.get(nMidFlight.note_id)?.delivery_mode, "steer");
	assert.equal(records.claims.get(nGuardId)?.delivery_mode, "complete_guard");
	assert.equal(records.claims.get(nMidFlight.note_id)?.attempt_id, "a1-build.1");

	worker.child.stdin.end();
	await worker.closed;
	assert.equal(worker.child.exitCode, 0, out.stderr);
	assert.deepEqual(iso.homeLeaks(), []);
});

test("real Pi worker blocks delayed bootstrap_complete when a poll-claimed steer note has not yet entered provider context", { timeout: 60_000 }, async t => {
	const iso = isolatedPiEnvironment();
	const root = iso.root;
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) { iso.cleanup(); return; }
	if (!gate(t, { ok: existsSync(coms), reason: `Coms extension not found at ${coms}` })) { iso.cleanup(); return; }
	if (!comsOverride && !gate(t, await probeComsSocket(iso.comsDir))) { iso.cleanup(); return; }

	const project = "bootstrap-wire-delayed-steer";
	const workerConfig: WorkerConfig = {
		version: 2, task_id: "wire-delayed-steer-1", token: "wire-delayed-token", session_dir: root, project_cwd: root,
		coms_dir: iso.comsDir, coms_project: project, instance_id: "a1-build", node_id: "build", persona_name: "builder", attempt_id: "a1-build.1",
		persona: "You are the builder persona.", tools: ["bash"], task: "Ship module cleanly", goal: "Ship module cleanly", sub_task: "Build the module",
		topology: "chain", collaboration_mode: "independent", startup_message: "bootstrap-start:wire-delayed-token:a1-build", ready_timeout_ms: 15_000,
	};

	let nDelayedId = "";
	const calls: Array<{ body: string; expected: boolean }> = [];
	const server = createHttpServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", chunk => chunks.push(chunk));
		req.on("end", () => {
			const callIndex = calls.length;
			const body = Buffer.concat(chunks).toString("utf8");
			const expected = callIndex < 3;
			calls.push({ body, expected });
			if (!expected) {
				res.writeHead(503, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: "unexpected model call", type: "unexpected_call" } }));
				return;
			}
			const chunk = (delta: object, finish: string | null) =>
				`data: ${JSON.stringify({ id: "chatcmpl-delayed-steer", object: "chat.completion.chunk", created: 0, model: "model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			const sendToolCall = (toolCall: { id: string; name: string; arguments: Record<string, unknown> }) => {
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				res.write(chunk({
					role: "assistant",
					tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) } }],
				}, null));
				res.write(chunk({}, "tool_calls"));
				res.write(`data: ${JSON.stringify({ id: "chatcmpl-delayed-steer", object: "chat.completion.chunk", created: 0, model: "model", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
				res.end("data: [DONE]\n\n");
			};
			if (callIndex === 0) {
				sendToolCall({ id: "call_work", name: "bash", arguments: { command: "echo working" } });
				return;
			}
			if (callIndex === 1) {
				// Simulate a steering note arriving & getting poll-claimed while the model response for bootstrap_complete is in flight.
				nDelayedId = createSteeringNoteRecord({
					sessionDir: root, taskId: workerConfig.task_id, runToken: workerConfig.token,
					nodeId: workerConfig.node_id, instanceId: workerConfig.instance_id, text: "Delayed poll steer during bootstrap_complete",
				}).note_id;
				const deadline = Date.now() + 10_000;
				const waitForPollClaim = () => {
					if (existsSync(steeringClaimPath(root, nDelayedId)) || Date.now() >= deadline) {
						setTimeout(() => {
							sendToolCall({
								id: "call_delayed_complete",
								name: "bootstrap_complete",
								arguments: { status: "success", summary: "Early finish", detail: "Before seeing poll steer" },
							});
						}, 300);
						return;
					}
					setTimeout(waitForPollClaim, 25);
				};
				setTimeout(waitForPollClaim, 100);
				return;
			}
			sendToolCall({
				id: "call_final_complete",
				name: "bootstrap_complete",
				arguments: { status: "success", summary: "Final finish", detail: "Addressed delayed steer" },
			});
		});
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const baseUrl = `http://127.0.0.1:${addr.port}`;

	const providerPath = join(root, "delayed-steer-provider.ts");
	writeFileSync(providerPath, fakeProviderExtensionSource(baseUrl));
	const configPath = join(root, "a1-build.config.json");
	atomicJson(configPath, workerConfig);
	atomicJson(taskInputPath(root, "a1-build"), buildTaskInputRecord({
		identity: { run_id: workerConfig.task_id, node_id: "build", persona_name: "builder", attempt_id: "a1-build.1", instance_id: "a1-build" },
		brief: { task: "Ship module cleanly", goal: "Ship module cleanly" },
		assignment: { sub_task: "Build the module" },
		roster: [{ instance_id: "a1-build", node_id: "build", persona_name: "builder", step: 1, sub_task: "Build the module" }],
	}));
	atomicJson(join(root, "upstream-index.json"), { version: 2, run_id: workerConfig.task_id, updated_at: new Date().toISOString(), entries: [] });

	const isolatedArgs = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "--mode", "rpc"];
	const worker = spawnGroup("pi", [
		...isolatedArgs, "-e", providerPath, "--model", "bootstrap-fake/model", "-e", coms, "-e", join(extensionDir, "bootstrap", "worker.ts"),
		"--cname", workerConfig.instance_id, "--project", workerConfig.coms_project, "--bootstrap-worker-config", configPath,
	], { cwd: root, env: iso.env });
	const out = { stdout: "", stderr: "" };
	worker.child.stdout.on("data", data => { out.stdout += data.toString(); });
	worker.child.stderr.on("data", data => { out.stderr += data.toString(); });
	t.after(async () => {
		await worker.stop();
		await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
		iso.cleanup();
	});

	const until = async (predicate: () => boolean, message: string) => {
		const deadline = Date.now() + 30_000;
		while (!predicate()) {
			assert.equal(worker.child.exitCode, null, `${message}: worker exited\n${out.stderr}\n${out.stdout}`);
			assert.ok(Date.now() < deadline, `${message}\nstderr: ${out.stderr}\nstdout: ${out.stdout}`);
			await delay(25);
		}
	};

	await until(() => existsSync(readyPath(root, "a1-build")), "Worker did not acknowledge readiness");
	atomicJson(join(root, "release.json"), { task_id: workerConfig.task_id, token: workerConfig.token });
	worker.child.stdin.write(JSON.stringify({ id: "activate-build", type: "prompt", message: workerConfig.startup_message }) + "\n");

	await until(() => existsSync(resultPath(root, "a1-build")) && out.stdout.includes('"type":"agent_settled"'), "Delayed-steer worker did not complete");
	await delay(150);

	assert.equal(calls.filter(c => !c.expected).length, 0, "Unexpected provider call");
	assert.equal(calls.length, 3, `Expected 3 provider requests (initial, early bootstrap_complete blocked, final complete), got ${calls.length}`);

	const msgText = (content: unknown): string => {
		if (typeof content === "string") return content;
		if (Array.isArray(content)) return content.map(part => typeof part === "string" ? part : (part as { text?: string })?.text ?? "").join("");
		return "";
	};
	const parseWire = (rawBody: string) => {
		const payload = JSON.parse(rawBody) as { messages?: Array<{ role: string; content: unknown }> };
		const messages = payload.messages ?? [];
		const sysMsg = messages.find(m => ["system", "developer"].includes(m.role));
		return {
			systemPrompt: msgText(sysMsg?.content),
			allText: messages.filter(m => !["system", "developer"].includes(m.role)).map(m => msgText(m.content)).join("\n---\n"),
		};
	};
	const req1 = parseWire(calls[0]!.body);
	const req2 = parseWire(calls[1]!.body);
	const req3 = parseWire(calls[2]!.body);

	assert.equal(req2.systemPrompt, req1.systemPrompt);
	assert.equal(req3.systemPrompt, req1.systemPrompt);
	assert.doesNotMatch(req2.allText, /Delayed poll steer during bootstrap_complete/, "callIndex=1 happened before poll claim");
	assert.match(req3.allText, /Delayed poll steer during bootstrap_complete/, "bootstrap_complete guard must ensure note enters subsequent provider context");

	const records = readSteeringRecords(root, { task_id: workerConfig.task_id, run_token: workerConfig.token });
	assert.equal(records.claims.get(nDelayedId)?.delivery_mode, "steer");

	const result = JSON.parse(readFileSync(resultPath(root, "a1-build"), "utf8"));
	assert.equal(result.result.status, "success");
	assert.equal(result.result.summary, "Final finish");

	worker.child.stdin.end();
	await worker.closed;
	assert.equal(worker.child.exitCode, 0, out.stderr);
	assert.deepEqual(iso.homeLeaks(), []);
});
