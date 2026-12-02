import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildTaskInputRecord, taskInputPath } from "./contracts.ts";
import { BootstrapService, executableOnPath, shellQuote, type GenerateRequest } from "./lifecycle.ts";
import { atomicJson, delay, readyPath, resultPath, type WorkerConfig } from "./session-store.ts";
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

test("real Pi 2-node review loop sends byte-identical wire systemPrompt on attempt 1 and attempt 2, shares static prefix across personas, and delivers revision findings once", { timeout: 45_000 }, async t => {
	const iso = isolatedPiEnvironment();
	const root = iso.root;
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) { iso.cleanup(); return; }
	if (!gate(t, { ok: existsSync(coms), reason: `Coms extension not found at ${coms}` })) { iso.cleanup(); return; }
	if (!comsOverride && !gate(t, await probeComsSocket(iso.comsDir))) { iso.cleanup(); return; }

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

	const project = "bootstrap-wire-2node-loop";
	const reviewPlan = {
		max_total_attempts: 6, max_total_attempts_source: "built-in" as const, node_count: 2,
		loops: [{ reviewer: "a2-review", target: "a1-build", members: ["a1-build", "a2-review"], field: "verdict", approve: "approve", reject: "revise", max_revisions: 2, on_exhausted: "needs_attention" as const }],
	};
	const roster = [
		{ instance_id: "a1-build", node_id: "build", persona_name: "builder", step: 1, sub_task: "Build the module" },
		{ instance_id: "a2-review", node_id: "review", persona_name: "reviewer", step: 2, sub_task: "Review the module" },
	];
	const buildConfig: WorkerConfig = {
		version: 5, task_id: "wire-2node-loop", token: "wire-2node-token", session_dir: root, project_cwd: root,
		coms_dir: iso.comsDir, coms_project: project, instance_id: "a1-build", node_id: "build", persona_name: "builder", attempt_id: "a1-build.1",
		persona: "You are the builder persona.", tools: [], task: "Ship module", goal: "Ship module", sub_task: "Build the module",
		topology: "chain", collaboration_mode: "independent", successor: "a2-review", outbound_edges: ["a2-review"], handoff_protocol: 1,
		startup_message: "bootstrap-start:wire-2node-token:a1-build", ready_timeout_ms: 15_000,
		roster, review_plan: reviewPlan,
	};
	const reviewConfig: WorkerConfig = {
		version: 5, task_id: "wire-2node-loop", token: "wire-2node-token", session_dir: root, project_cwd: root,
		coms_dir: iso.comsDir, coms_project: project, instance_id: "a2-review", node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1",
		persona: "You are the reviewer persona.", tools: [], task: "Ship module", goal: "Ship module", sub_task: "Review the module",
		topology: "chain", collaboration_mode: "independent", predecessor: "a1-build", handoff_protocol: 1,
		output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
		startup_message: "bootstrap-start:wire-2node-token:a2-review", ready_timeout_ms: 15_000,
		roster, review_plan: reviewPlan,
	};
	const buildConfigPath = join(root, "a1-build.config.json");
	const reviewConfigPath = join(root, "a2-review.config.json");
	atomicJson(buildConfigPath, buildConfig);
	atomicJson(reviewConfigPath, reviewConfig);
	atomicJson(taskInputPath(root, "a1-build.1"), buildTaskInputRecord({
		identity: { run_id: "wire-2node-loop", node_id: "build", persona_name: "builder", attempt_id: "a1-build.1", instance_id: "a1-build" },
		brief: { task: "Ship module", goal: "Ship module" }, assignment: { sub_task: "Build the module" }, roster,
	}));
	atomicJson(taskInputPath(root, "a2-review.1"), buildTaskInputRecord({
		identity: { run_id: "wire-2node-loop", node_id: "review", persona_name: "reviewer", attempt_id: "a2-review.1", instance_id: "a2-review" },
		brief: { task: "Ship module", goal: "Ship module" }, assignment: { sub_task: "Review the module" }, roster,
	}));
	atomicJson(join(root, "upstream-index.json"), { version: 2, run_id: "wire-2node-loop", updated_at: new Date().toISOString(), entries: [] });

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

	buildWorker.group.child.stdin.end();
	reviewWorker.group.child.stdin.end();
	await Promise.all([buildWorker.group.closed, reviewWorker.group.closed]);
	assert.equal(buildWorker.group.child.exitCode, 0, buildWorker.out.stderr);
	assert.equal(reviewWorker.group.child.exitCode, 0, reviewWorker.out.stderr);
	assert.deepEqual(iso.homeLeaks(), []);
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
