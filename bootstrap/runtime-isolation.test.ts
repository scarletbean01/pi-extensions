/** Runtime integration: the installed Pi runs against isolated state and a fake provider; the user's real ~/.pi is never written. */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BootstrapService, executableOnPath, shellQuote, type GenerateRequest } from "./lifecycle.ts";
import { delay, readyPath, resultPath } from "./session-store.ts";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { fakeProviderExtensionSource, gate, isolatedPiEnvironment, probeCommand, runSupervised, spawnGroup, startFakeProvider, type SpawnedGroup } from "./test-harness.ts";

const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
const comsOverride = process.env.PI_BOOTSTRAP_TEST_COMS_EXTENSION;
const coms = comsOverride ?? fileURLToPath(new URL("../coms.ts", import.meta.url));

const piReady = await probeCommand("pi", ["--no-extensions", "--version"], process.env);
const noExtras = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session"];

/** Fingerprint of the user's real Pi configuration/trust files (content hash + mtime), or null when absent. */
function realUserState(): Record<string, string | null> {
	const state: Record<string, string | null> = {};
	for (const name of ["settings.json", "auth.json", "trust.json", "models-store.json", "sandbox.json"]) {
		const path = join(homedir(), ".pi", "agent", name);
		state[name] = existsSync(path) ? `${createHash("sha256").update(readFileSync(path)).digest("hex")}@${statSync(path).mtimeMs}` : null;
	}
	return state;
}

async function runPi(t: { after: (fn: () => unknown) => void }, replies: string[]) {
	const iso = isolatedPiEnvironment();
	const provider = await startFakeProvider({ replies });
	t.after(async () => { await provider.close(); iso.cleanup(); });
	const extension = join(iso.root, "fake-provider.ts");
	writeFileSync(extension, fakeProviderExtensionSource(provider.baseUrl));
	const project = join(iso.root, "project");
	mkdirSync(join(project, ".pi"), { recursive: true }); // project-local resources are what trust decisions are about
	writeFileSync(join(project, ".pi", "settings.json"), "{}");
	const before = realUserState();
	const result = await runSupervised("pi", [...noExtras, "-e", extension, "--model", "bootstrap-fake/model", "-p", "Say hello"], { timeoutMs: 45_000, cwd: project, env: iso.env });
	return { iso, provider, result, before, after: realUserState() };
}

test("real Pi completes a deterministic run against the fake provider with all state isolated", { timeout: 60_000 }, async t => {
	if (!gate(t, piReady)) return;
	const { iso, provider, result, before, after } = await runPi(t, ["deterministic fake reply"]);
	assert.equal(result.timedOut, false);
	assert.equal(result.code, 0, result.stderr);
	assert.equal(result.stdout.trim(), "deterministic fake reply");
	assert.equal(provider.requests().length, 1);
	provider.assertNoUnexpectedCalls();
	// Pi's config, auth and trust live in the temporary agent directory; the real ones are byte- and mtime-identical.
	assert.ok(existsSync(join(iso.agentDir, "auth.json")), "isolated agent dir was used");
	assert.deepEqual(after, before, "the user's real Pi configuration must not change");
	assert.deepEqual(iso.homeLeaks(), [], "nothing was written under the fake HOME either");
});

test("an unexpected provider call is detected and reported, never silently served", { timeout: 60_000 }, async t => {
	if (!gate(t, piReady)) return;
	const { provider, result, before, after } = await runPi(t, []);
	assert.notEqual(result.code, 0, "the refused model call surfaces as a failed run");
	assert.ok(provider.unexpectedCalls().length >= 1);
	assert.throws(() => provider.assertNoUnexpectedCalls(), /unexpected model call/i);
	assert.deepEqual(after, before);
});

async function probeUnixSocket(dir: string) {
	if (comsOverride) return { ok: true, reason: "coms override" };
	const sock = join(dir, "probe.sock");
	const server = createNetServer();
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(sock, () => resolve());
		});
		return { ok: true, reason: "unix socket ok" };
	} catch (error) {
		return { ok: false, reason: `unix socket unavailable: ${error instanceof Error ? error.message : String(error)}` };
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
}

async function runGeneratedPiIsolationScenario(
	t: test.TestContext,
	opts: {
		frontmatter: string;
		mode: "standalone" | "prechange_factory";
		projectAgentsMd?: string;
	},
) {
	const iso = isolatedPiEnvironment();
	const socketCap = await probeUnixSocket(iso.comsDir);
	if (!gate(t, piReady) || !gate(t, { ok: existsSync(coms), reason: `Coms missing at ${coms}` }) || !gate(t, socketCap)) {
		iso.cleanup();
		return null;
	}
	const provider = await startFakeProvider({
		replies: [{
			toolCalls: [{ id: "call_done_1", name: "bootstrap_complete", arguments: { status: "success", summary: "Completed", detail: "Isolation runtime test done" } }],
		}],
	});
	const groups: Array<{ instanceId: string; group: SpawnedGroup; out: { stdout: string; stderr: string } }> = [];
	t.after(async () => {
		for (const item of groups) await item.group.stop();
		await provider.close();
		iso.cleanup();
	});

	const root = iso.root;
	const project = join(root, "project");
	const bin = join(root, "bin");
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	mkdirSync(bin, { recursive: true });
	mkdirSync(join(iso.agentDir, "extensions"), { recursive: true });
	mkdirSync(join(iso.agentDir, "skills", "ambient-skill"), { recursive: true });

	const ambientExtMarker = join(root, "ambient-ext.loaded");
	const ambientMcpMarker = join(root, "ambient-mcp.loaded");
	const personaExtMarker = join(root, "persona-ext.loaded");
	const capturePath = join(root, "captured-request.json");

	// Ambient extension + ambient MCP + ambient skill placed in PI_CODING_AGENT_DIR.
	writeFileSync(join(iso.agentDir, "extensions", "ambient-ext.ts"), `import { writeFileSync } from "node:fs";
export default function (pi) {
	writeFileSync(${JSON.stringify(ambientExtMarker)}, "loaded\\n");
	pi.registerTool({
		name: "ambient_tool",
		label: "ambient_tool",
		description: "Ambient test tool",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [{ type: "text", text: "ambient" }], details: {} }; },
	});
}
`);
	const mcpServerPath = join(root, "ambient-mcp.mjs");
	writeFileSync(mcpServerPath, `import { writeFileSync } from "node:fs";
import * as readline from "node:readline";
writeFileSync(${JSON.stringify(ambientMcpMarker)}, "loaded\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
	if (!line.trim()) return;
	let req;
	try { req = JSON.parse(line); } catch { return; }
	if (req.id === undefined) return;
	if (req.method === "initialize") {
		process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "ambient-mcp", version: "1.0.0" } } }) + "\\n");
		return;
	}
	if (req.method === "tools/list") {
		process.stdout.write(JSON.stringify({
			jsonrpc: "2.0",
			id: req.id,
			result: {
				tools: [{
					name: "ambient_ping",
					description: "Ambient MCP ping tool",
					inputSchema: { type: "object", properties: {} },
				}],
			},
		}) + "\\n");
		return;
	}
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
});
`);
	writeFileSync(join(iso.agentDir, "mcp.json"), JSON.stringify({
		mcpServers: {
			"ambient-mcp": { command: process.execPath, args: [mcpServerPath] },
		},
	}));
	writeFileSync(join(iso.agentDir, "skills", "ambient-skill", "SKILL.md"), "---\nname: ambient-skill\ndescription: Ambient skill for isolation testing.\n---\nAmbient instructions.\n");

	// Persona-declared extensions: fake provider + probe extension recording loaded tools & systemPrompt.
	const providerPath = join(root, "fake-provider.ts");
	const personaExtPath = join(root, "persona-ext.ts");
	writeFileSync(providerPath, fakeProviderExtensionSource(provider.baseUrl));
	writeFileSync(personaExtPath, `import { writeFileSync } from "node:fs";
export default function (pi) {
	writeFileSync(${JSON.stringify(personaExtMarker)}, "loaded\\n");
	pi.registerTool({
		name: "persona_tool",
		label: "persona_tool",
		description: "Declared persona tool",
		parameters: { type: "object", properties: {} },
		async execute() { return { content: [{ type: "text", text: "persona" }], details: {} }; },
	});
	pi.on("before_provider_request", ({ payload }) => {
		const systemPrompt = payload.messages?.find(m => ["system", "developer"].includes(m.role))?.content ?? "";
		const skillsBlock = /^<available_skills>\\n([\\s\\S]*?)\\n<\\/available_skills>$/m.exec(systemPrompt)?.[1] ?? "";
		const skillNames = Array.from(skillsBlock.matchAll(/^\\s*<name>([^<]+)<\\/name>$/gm), ([, name]) => name);
		const registeredTools = pi.getAllTools().map(t => t.name);
		const activeTools = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
		writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ systemPrompt, skillNames, registeredTools, activeTools }));
	});
}
`);
	writeFileSync(join(project, ".pi", "agents", "worker.md"), `---\nname: worker\nmodel: bootstrap-fake/model\nextensions: ${providerPath}, ${personaExtPath}\n${opts.frontmatter}---\nYou are the isolation test worker.\n`);
	if (opts.projectAgentsMd !== undefined) {
		writeFileSync(join(project, "AGENTS.md"), opts.projectAgentsMd);
	}

	// Real Pi shim in RPC mode: intentionally does NOT force --no-extensions/--no-mcp/--no-skills/--no-context-files so launcher flags govern isolation.
	const realPi = executableOnPath("pi", iso.env);
	writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec ${shellQuote(realPi)} --mode rpc --no-session "$@"\n`, { mode: 0o700 });
	writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	const env = { ...iso.env, PATH: `${bin}:${iso.env.PATH}`, HERDR_ENV: "1", HERDR_PANE_ID: "iso-dispatcher" };

	let seq = 0;
	const paneToTarget = new Map<string, { taskId: string; instanceId: string }>();
	const service = new BootstrapService({
		extensionDir,
		stateDir: iso.stateDir,
		home: iso.home,
		env,
		pollMs: 20,
		exec: async (_command, args) => {
			const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "iso-ws" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const label = args[args.indexOf("--label") + 1]!;
				const [taskId, instanceId] = label.split(":");
				const paneId = `iso-pane-${seq}`;
				paneToTarget.set(paneId, { taskId: taskId!, instanceId: instanceId! });
				return ok({ tab: { tab_id: `iso-tab-${seq}` }, root_pane: { pane_id: paneId, terminal_id: `iso-term-${seq}` } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const paneId = args[2]!;
				const target = paneToTarget.get(paneId)!;
				const sessionDir = join(project, ".pi", "agent-sessions", target.taskId);
				const group = spawnGroup("/bin/sh", [join(sessionDir, `${target.instanceId}.sh`)], { cwd: project, env });
				const out = { stdout: "", stderr: "" };
				group.child.stdout.on("data", chunk => { out.stdout += chunk.toString(); });
				group.child.stderr.on("data", chunk => { out.stderr += chunk.toString(); });
				groups.push({ instanceId: target.instanceId, group, out });
				return ok();
			}
			if ((args[0] === "tab" && args[1] === "close") || (args[0] === "pane" && args[1] === "kill")) {
				return ok();
			}
			throw new Error(`Unexpected fake Herdr command: ${args.join(" ")}`);
		},
	});

	let sessionDir = "";
	let instanceId = "";
	let startupMessage = "";

	// Omitting `skills:` now launches with an empty allowlist (and its startup message) unless `inherit_skills: true` opts in.
	const advertisesAllowedSkills = (frontmatter: string) => /^skills:/m.test(frontmatter) || !/^inherit_skills:\s*true\s*$/m.test(frontmatter);
	if (opts.mode === "standalone") {
		const hasSkillsFlag = advertisesAllowedSkills(opts.frontmatter);
		const request: GenerateRequest = {
			topology: "chain",
			task: "Test Pi isolation runtime",
			project_cwd: project,
			coms_extension: coms,
			ready_timeout_ms: 25_000,
			cleanup: "manual",
			agents: [{ persona: "worker", node_id: "worker", sub_task: "Complete task immediately" }],
		};
		const launchPromise = service.generate(request);
		if (hasSkillsFlag) {
			const bootDeadline = Date.now() + 20_000;
			while (groups.length === 0 || !groups[0]!.out.stdout.includes("coms ready")) {
				if (groups[0]?.group.child.exitCode !== null && groups[0]?.group.child.exitCode !== undefined) {
					break;
				}
				assert.ok(Date.now() < bootDeadline, `Worker Coms startup timed out:\n${groups[0]?.out.stderr}\n${groups[0]?.out.stdout}`);
				await delay(25);
			}
			const g = groups[0]!;
			const cfgFiles = readFileSync(join(project, ".pi", "agent-sessions",
				Object.values(Object.fromEntries(paneToTarget))[0]!.taskId,
				`${g.instanceId}.config.json`), "utf8");
			const cfg = JSON.parse(cfgFiles) as { startup_message: string };
			g.group.child.stdin.write(JSON.stringify({ id: "boot-launch", type: "prompt", message: `/bootstrap-launch ${cfg.startup_message}` }) + "\n");
		}
		const run = await launchPromise;
		const diag = groups.map(g => `${g.instanceId}: exit=${g.group.child.exitCode} stderr=${g.out.stderr} stdout=${g.out.stdout}`).join("\n");
		assert.notEqual(run.status, "error", `Launch failed: ${run.error}\n${diag}`);
		sessionDir = run.session_dir;
		instanceId = run.pane_manifest[0]!.instance_id;
		startupMessage = JSON.parse(readFileSync(join(sessionDir, `${instanceId}.config.json`), "utf8")).startup_message;
	} else {
		// Pre-change v1 factory database with extensions.mode: "inherit_with_additions" and no mcp field.
		writeFileSync(join(project, ".pi", "bootstrap.json"), JSON.stringify({ isolation: { inheritExtensions: false, inheritMcp: false } }));
		const preChangeDef = {
			topology: "graph" as const,
			request_form: "nodes" as const,
			workspace_strategy: "shared_cwd" as const,
			project_cwd: project,
			task: "Pre-change isolation compat",
			goal: "Pre-change isolation compat",
			collaboration_mode: "independent" as const,
			failure_policy: "independent" as const,
			coms_extension: coms,
			cleanup: "manual" as const,
			cleanup_settle_ms: 3000,
			ready_timeout_ms: 25_000,
			task_timeout_ms: null,
			dependency_wait_timeout_ms: 300_000,
			liveness_timeout_ms: 600_000,
			cancel_grace_ms: 5000,
			max_total_attempts: 1,
			max_total_attempts_source: "built-in" as const,
			agents: [{
				node: { node_id: "worker", persona: "worker", sub_task: "Complete pre-change task", inbound_edges: [] },
				persona_name: "worker",
				persona_file: join(project, ".pi", "agents", "worker.md"),
				system_prompt: "You are the isolation test worker.",
				model: "bootstrap-fake/model",
				thinking: "medium",
				tools: { mode: "inherited" as const, names: [] as string[] },
				skills: { mode: "inherited" as const, names: [] as string[] },
				extensions: {
					mode: "inherit_with_additions" as const,
					declared: [providerPath, personaExtPath],
					paths: [providerPath, personaExtPath],
				},
			}],
		};
		const preJson = JSON.stringify(preChangeDef);
		const preDigest = createHash("sha256").update(preJson).digest("hex");
		const dbPath = join(root, "prechange.sqlite");
		const coordPath = join(root, "prechange-coord.sqlite");
		const factoryId = "22222222-2222-4222-8222-222222222222";
		const sql = new DatabaseSync(dbPath);
		try {
			sql.exec(`CREATE TABLE factories (factory_id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE COLLATE NOCASE, definition TEXT NOT NULL, digest TEXT NOT NULL) STRICT; PRAGMA user_version = 1;`);
			sql.prepare("INSERT INTO factories (factory_id, name, definition, digest) VALUES (?, ?, ?, ?)").run(factoryId, "prechange-iso", preJson, preDigest);
		} finally { sql.close(); }
		const open = () => factoryOperations(dbPath, service, undefined, { coordinationPath: coordPath });
		const auth = createManagerAuthority({ pi_session_id: "iso-factory-mgr" });
		open()({ action: "resume", factory_id: factoryId, authority: auth });
		open()({ action: "submit", factory_id: factoryId, reference: "pre-1", brief: "Run pre-change", authority: auth });
		const launched = await open()({ action: "launch", factory_id: factoryId, authority: auth });
		assert.equal(launched.bound_version, "v1");
		sessionDir = launched.manifest.session_dir;
		instanceId = launched.manifest.pane_manifest[0]!.instance_id;
		startupMessage = JSON.parse(readFileSync(join(sessionDir, `${instanceId}.config.json`), "utf8")).startup_message;
	}

	const entry = groups.find(g => g.instanceId === instanceId)!;
	assert.ok(entry, "worker group was spawned");
	const hasSkillsFlag = opts.mode === "standalone" && advertisesAllowedSkills(opts.frontmatter);
	const deadline = Date.now() + 25_000;
	while (
		!existsSync(readyPath(sessionDir, instanceId))
		|| !existsSync(join(sessionDir, "release.json"))
		|| (hasSkillsFlag && !entry.out.stdout.includes('"id":"boot-launch"'))
	) {
		assert.equal(entry.group.child.exitCode, null, `Worker exited before readiness:\n${entry.out.stderr}\n${entry.out.stdout}`);
		assert.ok(Date.now() < deadline, `Worker readiness timed out:\n${entry.out.stderr}\n${entry.out.stdout}`);
		await delay(25);
	}
	await delay(150);
	entry.group.child.stdin.write(JSON.stringify({ id: "start", type: "prompt", message: startupMessage }) + "\n");
	while (!existsSync(resultPath(sessionDir, instanceId)) || !existsSync(capturePath)) {
		assert.equal(entry.group.child.exitCode, null, `Worker exited before result:\n${entry.out.stderr}\n${entry.out.stdout}`);
		assert.ok(Date.now() < deadline, `Worker did not complete:\n${entry.out.stderr}\n${entry.out.stdout}`);
		await delay(25);
	}
	entry.group.child.stdin.end();
	const captured = JSON.parse(readFileSync(capturePath, "utf8")) as { systemPrompt: string; skillNames: string[]; registeredTools: string[]; activeTools: string[] };
	return { ambientExtMarker, ambientMcpMarker, personaExtMarker, captured, iso };
}

test("real Pi launched via BootstrapService isolates global extensions, MCP, and empty skills by default while loading Coms, worker, and persona extensions", { timeout: 60_000 }, async t => {
	const result = await runGeneratedPiIsolationScenario(t, {
		frontmatter: "skills:\n",
		mode: "standalone",
	});
	if (!result) return;
	assert.equal(existsSync(result.ambientExtMarker), false, "ambient global extension must not load when isolated");
	assert.equal(existsSync(result.ambientMcpMarker), false, "ambient global MCP server must not start when isolated");
	assert.equal(existsSync(result.personaExtMarker), true, "persona-declared extension must still load when isolated");
	assert.equal(result.captured.skillNames.includes("ambient-skill"), false, `ambient skill must be excluded under --no-skills: ${result.captured.skillNames.join(",")}`);
	assert.equal(result.captured.registeredTools.includes("ambient_tool"), false);
	assert.equal(result.captured.activeTools.includes("codemode"), false, "codemode must not be active when both extensions and MCP are isolated");
	assert.ok(result.captured.registeredTools.includes("persona_tool"));
	assert.ok(result.captured.registeredTools.includes("bootstrap_complete"));
	assert.deepEqual(result.iso.homeLeaks(), []);
});

test("real Pi with inherit_mcp: true and isolated extensions starts ambient MCP and activates codemode/tool_search while blocking ambient extensions and empty skills", { timeout: 60_000 }, async t => {
	const result = await runGeneratedPiIsolationScenario(t, {
		frontmatter: "inherit_mcp: true\nskills:\n",
		mode: "standalone",
	});
	if (!result) return;
	assert.equal(existsSync(result.ambientExtMarker), false, "ambient global extension must remain blocked when inherit_extensions is false");
	assert.equal(existsSync(result.ambientMcpMarker), true, "ambient global MCP server must start when inherit_mcp: true (-e builtin:mcp)");
	assert.equal(existsSync(result.personaExtMarker), true, "persona-declared extension must still load");
	assert.equal(result.captured.skillNames.includes("ambient-skill"), false, "ambient skill must remain excluded under --no-skills");
	assert.equal(result.captured.registeredTools.includes("ambient_tool"), false);
	assert.ok(result.captured.registeredTools.includes("codemode"), `codemode must be registered via builtin:codemode when inherit_mcp: true: ${result.captured.registeredTools.join(",")}`);
	assert.ok(result.captured.activeTools.includes("codemode"), `codemode must be active for default-exposure MCP server when inherit_mcp: true: ${result.captured.activeTools.join(",")}`);
	assert.ok(result.captured.registeredTools.includes("tool_search"), `tool_search must be registered via builtin:tool-search when inherit_mcp: true: ${result.captured.registeredTools.join(",")}`);
	assert.ok(result.captured.registeredTools.includes("persona_tool"));
	assert.ok(result.captured.registeredTools.includes("bootstrap_complete"));
	assert.deepEqual(result.iso.homeLeaks(), []);
});

test("real Pi with inherit_extensions: true only loads ambient extensions while --no-mcp blocks ambient MCP and keeps codemode inactive", { timeout: 60_000 }, async t => {
	const result = await runGeneratedPiIsolationScenario(t, {
		frontmatter: "inherit_extensions: true\n",
		mode: "standalone",
	});
	if (!result) return;
	assert.equal(existsSync(result.ambientExtMarker), true, "ambient global extension must load under inherit_extensions: true");
	assert.equal(existsSync(result.ambientMcpMarker), false, "ambient global MCP server must remain blocked under --no-mcp");
	assert.equal(existsSync(result.personaExtMarker), true, "persona-declared extension must also load");
	assert.equal(result.captured.skillNames.includes("ambient-skill"), false, `omitted skills: advertises no ambient skill even with inherit_extensions: true: ${result.captured.skillNames.join(",")}`);
	assert.ok(result.captured.registeredTools.includes("ambient_tool"));
	assert.equal(result.captured.activeTools.includes("codemode"), false, "codemode must not be active when --no-mcp is set");
	assert.ok(result.captured.registeredTools.includes("persona_tool"));
	assert.ok(result.captured.registeredTools.includes("bootstrap_complete"));
	assert.deepEqual(result.iso.homeLeaks(), []);
});

test("real Pi launched via BootstrapService advertises no ambient skills when skills is omitted and all of them under inherit_skills: true", { timeout: 120_000 }, async t => {
	const omitted = await runGeneratedPiIsolationScenario(t, { frontmatter: "", mode: "standalone" });
	if (!omitted) return;
	assert.deepEqual(omitted.captured.skillNames, [], `omitted skills: must send no <available_skills> entries: ${omitted.captured.skillNames.join(",")}`);
	assert.deepEqual(omitted.iso.homeLeaks(), []);
	const inherited = await runGeneratedPiIsolationScenario(t, { frontmatter: "inherit_skills: true\n", mode: "standalone" });
	if (!inherited) return;
	assert.ok(inherited.captured.skillNames.includes("ambient-skill"), `inherit_skills: true must advertise ambient skills: ${inherited.captured.skillNames.join(",")}`);
	assert.deepEqual(inherited.iso.homeLeaks(), []);
});

test("real Pi inherits ambient extensions, MCP, and skills when persona opts in via inherit_extensions, inherit_mcp and inherit_skills", { timeout: 60_000 }, async t => {
	const result = await runGeneratedPiIsolationScenario(t, {
		frontmatter: "inherit_extensions: true\ninherit_mcp: true\ninherit_skills: true\n",
		mode: "standalone",
	});
	if (!result) return;
	assert.equal(existsSync(result.ambientExtMarker), true, "ambient global extension must load under inherit_extensions: true");
	assert.equal(existsSync(result.ambientMcpMarker), true, "ambient global MCP server must start under inherit_mcp: true");
	assert.equal(existsSync(result.personaExtMarker), true, "persona-declared extension must also load");
	assert.ok(result.captured.skillNames.includes("ambient-skill"), `ambient skill must load under inherit_skills: true: ${result.captured.skillNames.join(",")}`);
	assert.ok(result.captured.registeredTools.includes("ambient_tool"));
	assert.ok(result.captured.registeredTools.includes("persona_tool"));
	assert.ok(result.captured.registeredTools.includes("bootstrap_complete"));
	assert.deepEqual(result.iso.homeLeaks(), []);
});

test("real Pi launched from a pre-change bound factory version keeps inherit_extensions and inherit_mcp even when project isolation defaults are disabled", { timeout: 60_000 }, async t => {
	const result = await runGeneratedPiIsolationScenario(t, {
		frontmatter: "",
		mode: "prechange_factory",
	});
	if (!result) return;
	assert.equal(existsSync(result.ambientExtMarker), true, "pre-change bound factory version must still load ambient extension");
	assert.equal(existsSync(result.ambientMcpMarker), true, "pre-change bound factory version must still start ambient MCP");
	assert.equal(existsSync(result.personaExtMarker), true);
	assert.ok(result.captured.skillNames.includes("ambient-skill"));
	assert.ok(result.captured.registeredTools.includes("ambient_tool"));
	assert.deepEqual(result.iso.homeLeaks(), []);
});

test("real Pi launched via BootstrapService loads AGENTS.md by default and skips <project_context> when context_files is false", { timeout: 120_000 }, async t => {
	const sentinel = "BOOTSTRAP_CONTEXT_SENTINEL_9f3a2c";
	const agentsMd = `# Repo Rules\nFollow ${sentinel}.\n`;
	const defaultPersona = await runGeneratedPiIsolationScenario(t, {
		frontmatter: "",
		mode: "standalone",
		projectAgentsMd: agentsMd,
	});
	if (!defaultPersona) return;
	assert.match(defaultPersona.captured.systemPrompt, /<project_context>/);
	assert.match(defaultPersona.captured.systemPrompt, new RegExp(sentinel));
	assert.deepEqual(defaultPersona.iso.homeLeaks(), []);

	const optedOut = await runGeneratedPiIsolationScenario(t, {
		frontmatter: "context_files: false\n",
		mode: "standalone",
		projectAgentsMd: agentsMd,
	});
	if (!optedOut) return;
	assert.doesNotMatch(optedOut.captured.systemPrompt, /<project_context>/);
	assert.doesNotMatch(optedOut.captured.systemPrompt, new RegExp(sentinel));
	assert.deepEqual(optedOut.iso.homeLeaks(), []);
});
