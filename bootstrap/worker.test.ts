import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicJson, completionRecord, delay, dispositionPath, KNOWLEDGE_VERSION, parseWorkerReady, readJson, readyPath, resultPath, type Disposition, type WorkerCompletion, type WorkerConfig } from "./session-store.ts";
import { buildTaskInputRecord, parseTaskInput, taskInputPath } from "./contracts.ts";
import { formatPaneWakeLine, handoffClaimPath, handoffOfferPath, handoffRejectionsPath, inputDigest, markHandoffQueued, offerHandoff } from "./handoff.ts";
import { HEARTBEAT_STALE_MS, writeCancelRecord, claimOutcome, type ProgressSnapshot } from "./cancellation.ts";
import { hasLiveUnbrokenCheckoutWait, liveCheckoutAdmissionWait, readUpstreamProgress } from "./node-admission.ts";
import { publishFailFast } from "./ownership.ts";
import { beginVerificationCheck, finishVerificationCheck, verificationPath } from "./verification.ts";
import { pinFactoryKnowledgeToSession, readProjectKnowledge } from "./knowledge.ts";

// Pi supplies TypeBox at runtime. The test host only needs its schema constructors;
// a separate real-Pi smoke test validates extension loading with the real package.
const typeboxUrl = `data:text/javascript,${encodeURIComponent('export const Type = new Proxy({}, {get: (_, name) => (...args) => ({kind: name, args})});')}`;
registerHooks({ resolve(specifier, context, next) {
	return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, context);
} });
const { default: registerWorker } = await import("./worker.ts");

/** `sameRoot` starts another runtime (a /reload, or the next process) on the durable state of an earlier fixture. */
function fixture(t: test.TestContext, overrides: Partial<WorkerConfig> = {}, sameRoot?: string, allowedSkills?: string) {
	const root = sameRoot ?? mkdtempSync(join(tmpdir(), "bootstrap-worker-test-"));
	t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, context); if (!sameRoot) rmSync(root, { recursive: true, force: true }); });
	const config: WorkerConfig = {
		version: 2, task_id: "test-123", token: "token", session_dir: root, project_cwd: root,
		coms_dir: join(root, "coms"), coms_project: "boot-test-123", instance_id: "a1-first", node_id: "first", persona_name: "first", attempt_id: "a1-first.1",
		persona: "EXACT PERSONA SNAPSHOT", tools: ["read"], sub_task: "Do assigned work", topology: "team",
		startup_message: "bootstrap-start:token:a1-first", ready_timeout_ms: 1000, ...overrides,
	};
	const configPath = join(root, "config.json");
	atomicJson(configPath, config);
	const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	atomicJson(join(registryDir, `${config.instance_id}.json`), { pid: process.pid, name: config.instance_id, session_id: "own-session", endpoint: "/fake/socket", model: "model" });
	atomicJson(join(root, "release.json"), { task_id: config.task_id, token: config.token });
	const hooks = new Map<string, Function>();
	const tools = new Map<string, any>();
	const commands = new Map<string, Function>();
	let active = ["read", "bash", "coms_send", "coms_get", "coms_await", "bootstrap_generate"];
	let shutdowns = 0;
	let aborts = 0;
	const sent: Array<{ name: string; params: any }> = [];
	const behavior = { sendError: false };
	const context = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} }, shutdown: () => { shutdowns++; }, abort: () => { aborts++; },
		executeTool: async (name: string, params: unknown) => {
			sent.push({ name, params });
			return behavior.sendError ? { isError: true, content: [{ type: "text", text: "receiver unreachable" }] } : { content: [], details: { msg_id: "msg1" } };
		},
	};
	registerWorker({
		registerFlag: () => {}, getFlag: (name: string) => name === "bootstrap-worker-config" ? configPath : allowedSkills,
		registerCommand: (name: string, command: { handler: Function }) => commands.set(name, command.handler),
		on: (name: string, handler: Function) => hooks.set(name, (event: unknown, ctx = context) => handler(event, ctx)),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		getActiveTools: () => active,
		getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
		setActiveTools: (names: string[]) => { active = names; },
	} as any);
	return {
		root, config, configPath, registryDir, hooks, tools, context, sent, behavior,
		get active() { return active; }, get shutdowns() { return shutdowns; }, get aborts() { return aborts; },
		start: () => hooks.get("session_start")!({}, context),
		checkSkills: (names: string[]) => commands.get("bootstrap-launch")!(config.startup_message, {
			...context, getSystemPromptOptions: () => ({ skills: names.map(name => ({ name })) }),
		}),
		complete: (params = { status: "success", summary: "Done", detail: "Work complete" }) => tools.get("bootstrap_complete").execute("id", params, undefined, undefined, context),
	};
}

test("worker acknowledges its exact Coms identity and retains only persona plus coordination tools", async t => {
	const f = fixture(t);
	await f.start();
	const ready = readJson<any>(readyPath(f.root, f.config.instance_id));
	assert.equal(ready.session_id, "own-session");
	assert.equal(ready.model, "provider/model");
	assert.ok(f.active.includes("bootstrap_complete"));
	assert.ok(f.active.includes("coms_send"));
	assert.ok(!f.active.includes("bash"));
	assert.ok(!f.active.includes("bootstrap_generate"));
	const input = await f.hooks.get("input")!({ text: f.config.startup_message });
	assert.equal(input.action, "transform");
	assert.match(input.text, /Run: test-123\./);
	assert.doesNotMatch(input.text, /Do assigned work/);
	const prompt = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.ok(prompt.systemPrompt.startsWith("BASE\n\n## Bootstrap execution contract"));
	assert.ok(prompt.systemPrompt.indexOf("## Bootstrap execution contract") < prompt.systemPrompt.indexOf("EXACT PERSONA SNAPSHOT"));
	assert.match(prompt.systemPrompt, /Your task: Do assigned work/);
});

test("a worker with matching allowed skills reports the skills it kept and admits startup", async t => {
	const f = fixture(t, {}, undefined, "search,review");
	await f.start();
	assert.equal(existsSync(readyPath(f.root, f.config.instance_id)), false);
	await f.checkSkills(["review", "other", "search"]);
	const ready = readJson<any>(readyPath(f.root, f.config.instance_id));
	assert.deepEqual(ready.kept_skills, ["review", "search"]);
	assert.deepEqual(ready.unmatched_skills, []);
	assert.equal(f.shutdowns, 0);
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "transform");
});

test("a worker with an unknown allowed skill reports it and never admits startup", async t => {
	const f = fixture(t, { persona_name: "reviewer" }, undefined, "search,Review");
	await f.start();
	await f.checkSkills(["search", "review"]);
	const ready = readJson<any>(readyPath(f.root, f.config.instance_id));
	assert.deepEqual(ready.kept_skills, ["search"]);
	assert.deepEqual(ready.unmatched_skills, ["Review"]);
	assert.equal(readJson<{ error: string }>(join(f.root, `${f.config.instance_id}.error.json`)).error,
		'Persona "reviewer" names skills Pi did not discover: "Review"');
	assert.equal(f.shutdowns, 1);
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "handled");
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.equal(f.aborts, 1);
	assert.equal(existsSync(resultPath(f.root, f.config.instance_id)), false);
});

test("a worker reports every unknown allowed skill", async t => {
	const f = fixture(t, {}, undefined, "typo,search,missing");
	await f.start();
	await f.checkSkills(["search"]);
	const ready = parseWorkerReady(readJson<unknown>(readyPath(f.root, f.config.instance_id)));
	assert.deepEqual(ready.kept_skills, ["search"]);
	assert.deepEqual(ready.unmatched_skills, ["typo", "missing"]);
	assert.match(readJson<{ error: string }>(join(f.root, `${f.config.instance_id}.error.json`)).error, /"typo", "missing"/);
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "handled");
});

test("the separate startup prompt is blocked if initialization fails after reading release", async t => {
	const f = fixture(t, {}, undefined, "review");
	atomicJson(resultPath(f.root, f.config.instance_id), { version: 999 });
	await f.start();
	await f.checkSkills(["review"]);
	assert.equal(f.shutdowns, 1);
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "handled");
});

test("an explicit empty list reports no kept or unmatched skills and admits startup", async t => {
	const f = fixture(t, {}, undefined, "none");
	await f.start();
	await f.checkSkills(["none", "search"]);
	const ready = parseWorkerReady(readJson<unknown>(readyPath(f.root, f.config.instance_id)));
	assert.deepEqual(ready.kept_skills, []);
	assert.deepEqual(ready.unmatched_skills, []);
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "transform");
});

test("the readiness reader accepts a legacy record and rejects unsupported versions or malformed skill reports", () => {
	const legacy = {
		task_id: "legacy", token: "tok", instance_id: "a1-reviewer", pid: 123,
		session_id: "s1", name: "a1-reviewer", endpoint: "/tmp/coms", model: "provider/model",
	};
	assert.deepEqual(parseWorkerReady(legacy), legacy);
	assert.deepEqual(parseWorkerReady({ ...legacy, pane_id: "pane-42" }), { ...legacy, pane_id: "pane-42" });
	assert.deepEqual(parseWorkerReady({ ...legacy, host_ref: { backend: "hc", address: "t7" } }), { ...legacy, host_ref: { backend: "hc", address: "t7" } });
	assert.throws(() => parseWorkerReady({ ...legacy, version: 999 }), /Unsupported .*readiness record version/);
	assert.throws(() => parseWorkerReady({ ...legacy, kept_skills: "review" }), /kept_skills/);
	assert.throws(() => parseWorkerReady({ ...legacy, unmatched_skills: ["review", 7] }), /unmatched_skills/);
	assert.throws(() => parseWorkerReady({ ...legacy, unmatched_skills: [""] }), /unmatched_skills/);
	assert.throws(() => parseWorkerReady({ ...legacy, pane_id: "" }), /pane_id/);
	assert.throws(() => parseWorkerReady({ ...legacy, pane_id: 42 }), /pane_id/);
	assert.throws(() => parseWorkerReady({ ...legacy, host_ref: "bad" }), /host_ref/);
	assert.throws(() => parseWorkerReady({ ...legacy, host_ref: [] }), /host_ref/);
});

test("worker readiness records backend-neutral host_ref for Herdr and hc and omits it otherwise", async t => {
	const prevEnv = process.env.HERDR_ENV;
	const prevPane = process.env.HERDR_PANE_ID;
	const prevHc = process.env.HC_TERMINAL_ID;
	t.after(() => {
		if (prevEnv === undefined) delete process.env.HERDR_ENV; else process.env.HERDR_ENV = prevEnv;
		if (prevPane === undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID = prevPane;
		if (prevHc === undefined) delete process.env.HC_TERMINAL_ID; else process.env.HC_TERMINAL_ID = prevHc;
	});

	delete process.env.HC_TERMINAL_ID;
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "pane-worker-7";
	const insideHerdr = fixture(t);
	await insideHerdr.start();
	const withPane = parseWorkerReady(readJson<unknown>(readyPath(insideHerdr.root, insideHerdr.config.instance_id)));
	assert.equal(withPane.pane_id, "pane-worker-7");
	assert.deepEqual(withPane.host_ref, { backend: "herdr", pane_id: "pane-worker-7" });

	process.env.HERDR_ENV = "0";
	process.env.HERDR_PANE_ID = "stale-pane";
	const outsideHerdr = fixture(t);
	await outsideHerdr.start();
	const withoutPane = parseWorkerReady(readJson<unknown>(readyPath(outsideHerdr.root, outsideHerdr.config.instance_id)));
	assert.equal("pane_id" in withoutPane, false);
	assert.equal("host_ref" in withoutPane, false);

	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	const unsetHerdr = fixture(t);
	await unsetHerdr.start();
	const omittedPane = parseWorkerReady(readJson<unknown>(readyPath(unsetHerdr.root, unsetHerdr.config.instance_id)));
	assert.equal("pane_id" in omittedPane, false);
	assert.equal("host_ref" in omittedPane, false);

	process.env.HC_TERMINAL_ID = "t-hc-9";
	const insideHc = fixture(t);
	await insideHc.start();
	const withHc = parseWorkerReady(readJson<unknown>(readyPath(insideHc.root, insideHc.config.instance_id)));
	assert.equal("pane_id" in withHc, false);
	assert.deepEqual(withHc.host_ref, { backend: "hc", address: "t-hc-9" });
});

const stockPrompt = readFileSync(new URL("./test-support/fixtures/default-provider-prompt.txt", import.meta.url), "utf8").trimEnd();
const extensionGuidelines = "\n\n<docs>Use the project runbook for deployments.</docs>\n\nTool guideline: cite the runbook.";

test("worker drops Pi's documentation and preserves the surrounding prompt", async t => {
	const f = fixture(t);
	await f.start();
	const { systemPrompt } = await f.hooks.get("before_agent_start")!({ systemPrompt: stockPrompt + extensionGuidelines });
	const [beforeDocs, rest] = stockPrompt.split("\n\n<docs>\n");
	const [, afterDocs] = rest.split("</docs>\n\n");
	assert.ok(systemPrompt.startsWith(
		`${beforeDocs}\n\n${afterDocs}${extensionGuidelines}\n\n## Bootstrap execution contract`,
	), systemPrompt);
	assert.match(systemPrompt, /\n\nEXACT PERSONA SNAPSHOT\n\n## Authoritative assignment instructions/);
});

for (const [shape, fixturePrompt] of [
	["absent", stockPrompt.replace("<docs>\nPi documentation", "<harness-docs>\nPi documentation").replace("</docs>", "</harness-docs>")],
	["malformed", stockPrompt.replace("</docs>\n", "")],
]) {
	test(`worker preserves the prompt when Pi's documentation block is ${shape}`, async t => {
		const f = fixture(t);
		await f.start();
		const basePrompt = fixturePrompt + extensionGuidelines;
		const { systemPrompt } = await f.hooks.get("before_agent_start")!({ systemPrompt: basePrompt });
		assert.ok(systemPrompt.startsWith(
			`${basePrompt}\n\n## Bootstrap execution contract`,
		), systemPrompt);
		assert.match(systemPrompt, /\n\nEXACT PERSONA SNAPSHOT\n\n## Authoritative assignment instructions/);
	});
}

test("worker cannot acknowledge readiness with the wrong registry identity", async t => {
	const f = fixture(t);
	atomicJson(join(f.registryDir, `${f.config.instance_id}.json`), { pid: process.pid + 1, name: f.config.instance_id });
	await f.start();
	assert.equal(existsSync(readyPath(f.root, f.config.instance_id)), false);
	assert.match(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, /identity mismatch/);
	assert.equal(f.shutdowns, 1);
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "handled");
});

test("worker reports initialization failure for unavailable persona tools", async t => {
	const f = fixture(t, { tools: ["missing_tool"] });
	await f.start();
	assert.match(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, /missing_tool/);
	assert.equal(existsSync(readyPath(f.root, f.config.instance_id)), false);
});

test("worker holds the readiness barrier until the dispatcher releases it", async t => {
	const f = fixture(t);
	rmSync(join(f.root, "release.json"));
	let started = false;
	const startup = f.start().then(() => { started = true; });
	assert.ok(existsSync(readyPath(f.root, f.config.instance_id)));
	assert.equal(started, false);
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "handled");
	atomicJson(join(f.root, "release.json"), { task_id: f.config.task_id, token: f.config.token });
	await startup;
	assert.equal(started, true);
});

test("chain followers consume startup without a model turn and await an inbound Coms prompt", async t => {
	const f = fixture(t, { topology: "chain", instance_id: "a2-second", node_id: "second", persona_name: "second", attempt_id: "a2-second.1", predecessor: "a1-first" });
	await f.start();
	assert.equal((await f.hooks.get("input")!({ text: f.config.startup_message })).action, "handled");
	assert.equal(f.sent.length, 0);
	atomicJson(readyPath(f.root, "a1-first"), { session_id: "predecessor-session" });
	atomicJson(resultPath(f.root, "a1-first"), { result: { agent_name: "first", status: "success", summary: "Input", detail: "Predecessor data" }, delivery: "sent", completed_at: new Date().toISOString() });
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: "predecessor-session" }, content: "bootstrap-handoff:token:a1-first" } });
	await f.complete();
	assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).result.agent_name, "second");
});

test("worker completion persists a result without requiring dispatcher Coms registration", async t => {
	const f = fixture(t);
	await f.start();
	const response = await f.complete();
	assert.equal(response.details.status, "saved");
	const completion = readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id));
	assert.equal(completion.result.summary, "Done");
	assert.equal(completion.delivery, "not_required");
	assert.equal(f.sent.length, 0);
	assert.equal(f.shutdowns, 1);
});

test("chain completion routes to the successor session using the actual Coms API exactly once", async t => {
	const f = fixture(t, { topology: "chain", successor: "a2-second" });
	atomicJson(readyPath(f.root, "a2-second"), { task_id: f.config.task_id, token: f.config.token, instance_id: "a2-second", session_id: "successor-session" });
	await f.start();
	await f.complete();
	await f.complete();
	assert.equal(f.sent.length, 1);
	assert.equal(f.sent[0].name, "coms_send");
	assert.equal(f.sent[0].params.target, "successor-session");
	assert.match(f.sent[0].params.prompt, /Predecessor result/);
	assert.equal(f.sent[0].params.recipient, undefined);
	assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).delivery, "sent");
});

test("failed handoff preserves the original result and can be retried without replacing it", async t => {
	const f = fixture(t, { topology: "chain", successor: "a2-second" });
	atomicJson(readyPath(f.root, "a2-second"), { task_id: f.config.task_id, token: f.config.token, instance_id: "a2-second", session_id: "successor-session" });
	await f.start();
	f.behavior.sendError = true;
	assert.equal((await f.complete()).isError, true);
	assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).delivery, "failed");
	assert.equal(f.shutdowns, 0);
	f.behavior.sendError = false;
	await f.complete({ status: "success", summary: "Changed", detail: "Changed" });
	const completion = readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id));
	assert.equal(completion.result.summary, "Done");
	assert.equal(completion.delivery, "sent");
});

test("upstream failures propagate an abort rather than authorizing downstream work", async t => {
	const f = fixture(t, { topology: "chain", successor: "a2-second" });
	atomicJson(readyPath(f.root, "a2-second"), { task_id: f.config.task_id, token: f.config.token, instance_id: "a2-second", session_id: "successor-session" });
	await f.start();
	await f.complete({ status: "failure", summary: "Failed", detail: "No input" });
	assert.match(f.sent[0].params.prompt, /chain is aborted/);
});

test("worker refuses readiness when the actual model differs from the launch plan", async t => {
	const f = fixture(t, { expected_model: "different/model" });
	await f.start();
	assert.equal(existsSync(readyPath(f.root, f.config.instance_id)), false);
	assert.match(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, /model does not match/);
});

test("a worker that settles without completing records a recoverable failure", async t => {
	const f = fixture(t);
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	await f.hooks.get("agent_settled")!({ aborted: false }, f.context);
	assert.match(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, /without calling bootstrap_complete/);
	assert.equal(f.shutdowns, 1);
});

test("settlement keeps the latest assistant text through a tool-only turn and scrubs the provider error", async t => {
	const f = fixture(t);
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	await f.hooks.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "Checked /private/work/secret.ts" }] } });
	await f.hooks.get("agent_end")!({ messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "Context overflow; Authorization: Bearer synthetic-secret-value" }] });
	await f.hooks.get("agent_settled")!({ aborted: false }, f.context);
	const error = readJson<any>(join(f.root, `${f.config.instance_id}.error.json`));
	assert.match(error.last_response, /^Checked /);
	assert.match(error.provider_error, /Context overflow/);
	assert.doesNotMatch(JSON.stringify(error), /secret\.ts|synthetic-secret-value/);
});

test("a worker shut down before completing keeps its Failure trace", async t => {
	const f = fixture(t);
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	await f.hooks.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "Running the migration" }] } });
	await f.hooks.get("session_shutdown")!({ reason: "quit" }, f.context);
	const error = readJson<any>(join(f.root, `${f.config.instance_id}.error.json`));
	assert.equal(error.error, "Worker exited before recording a result");
	assert.equal(error.last_response, "Running the migration");
});

test("a Coms wake that arrives after the attempt was recorded as failed does not restart it", async t => {
	// Coms hands over a held prompt once an aborted run settles, which is where the worker records the failure.
	const f = fixture(t);
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	await f.hooks.get("agent_settled")!({ aborted: false }, f.context);
	const failure = readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error;
	assert.match(failure, /settled without calling bootstrap_complete/);
	assert.equal(f.aborts, 0);

	const result = await f.hooks.get("before_agent_start")!({
		systemPrompt: "BASE", messageType: "custom",
		message: { customType: "coms-inbound", content: "[from peer @ /tmp]\n\nOne more question.", details: { msg_id: "late", sender_session: "peer-session" } },
	});
	assert.equal(f.aborts, 1);
	assert.equal(result, undefined);
	// The refused run settles as aborted; that must not replace why the attempt actually failed.
	await f.hooks.get("agent_settled")!({ aborted: true }, f.context);
	assert.equal(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, failure);
});

test("a Coms wake that arrives after the attempt was cancelled does not start a turn", async t => {
	const f = fixture(t);
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	writeCancelRecord(f.root, {
		identity: { run_id: f.config.task_id, node_id: f.config.node_id, persona_name: f.config.persona_name, attempt_id: f.config.attempt_id, instance_id: f.config.instance_id },
		scope: "node", reason: "Cancelled", requestedAt: new Date().toISOString(), graceMs: 0,
	});
	await f.hooks.get("agent_settled")!({ aborted: true }, f.context);
	const abortsAtCancel = f.aborts;

	const result = await f.hooks.get("before_agent_start")!({
		systemPrompt: "BASE", messageType: "custom",
		message: { customType: "coms-inbound", content: "[from peer @ /tmp]\n\nOne more question.", details: { msg_id: "late", sender_session: "peer-session" } },
	});
	assert.equal(f.aborts, abortsAtCancel + 1);
	assert.equal(result, undefined);
});

test("already delivered durable results are not forwarded again after worker reload", async t => {
	const f = fixture(t, { topology: "chain", successor: "a2-second" });
	atomicJson(resultPath(f.root, f.config.instance_id), {
		result: { agent_name: "first", status: "success", summary: "Previously done", detail: "" }, delivery: "sent", completed_at: new Date().toISOString(),
	});
	await f.start();
	await f.complete();
	assert.equal(f.sent.length, 0);
	assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).result.summary, "Previously done");
});

test("followers reject wrong senders and durably consume a logical handoff only once", async t => {
	const f = fixture(t, { topology: "chain", instance_id: "a2-second", predecessor: "a1-first" });
	atomicJson(readyPath(f.root, "a1-first"), { session_id: "expected-session" });
	atomicJson(resultPath(f.root, "a1-first"), { result: { agent_name: "first", status: "success", summary: "Input", detail: "Data" }, delivery: "sent", completed_at: new Date().toISOString() });
	await f.start();
	const event = { systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: "wrong-session" }, content: "bootstrap-handoff:token:a1-first" } };
	await f.hooks.get("before_agent_start")!(event);
	assert.equal(f.aborts, 1);
	assert.equal((await f.hooks.get("tool_call")!({ toolName: "read" })).block, true);
	event.message.details.sender_session = "expected-session";
	const accepted = await f.hooks.get("before_agent_start")!(event);
	assert.match(accepted.message?.content ?? "", /Predecessor result/);
	assert.doesNotMatch(accepted.systemPrompt, /Predecessor result/);
	assert.equal(await f.hooks.get("tool_call")!({ toolName: "read" }), undefined);
	await f.hooks.get("before_agent_start")!(event);
	assert.equal(f.aborts, 2);
	// A replay of an accepted handoff starts nothing and does not take away the tools of the work already accepted.
	assert.equal(await f.hooks.get("tool_call")!({ toolName: "read" }), undefined);
	assert.equal(readJson<any>(join(f.root, "a2-second.handoff.json")).predecessor, "a1-first", "a worker without the durable protocol keeps the original receipt");
});

test("completion is sequential and blocks later tools in the same batch and queued work", async t => {
	const f = fixture(t);
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.equal(f.tools.get("bootstrap_complete").executionMode, "sequential");
	// A malformed completion is rejected by validation and must not lock the worker out of its tools.
	await f.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "done" } });
	assert.equal(await f.hooks.get("tool_call")!({ toolName: "bash" }), undefined);
	await f.hooks.get("tool_call")!({ toolName: "bootstrap_complete", input: { status: "success", summary: "Done", detail: "" } });
	assert.equal((await f.hooks.get("tool_call")!({ toolName: "bash" })).block, true);
	await f.complete();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.equal(f.aborts, 1);
	assert.equal((await f.hooks.get("tool_call")!({ toolName: "read" })).block, true);
});

test("large results use a bounded handoff reference instead of exceeding Coms envelope limits", async t => {
	const f = fixture(t, { topology: "chain", successor: "a2-second" });
	atomicJson(readyPath(f.root, "a2-second"), { task_id: f.config.task_id, token: f.config.token, instance_id: "a2-second", session_id: "successor-session" });
	await f.start();
	await f.complete({ status: "success", summary: "Large result", detail: "x".repeat(100_000) });
	assert.ok(Buffer.byteLength(f.sent[0].params.prompt) < 4096);
	assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).result.detail.length, 100_000);
});

test("long chains wait for live predecessor progress rather than expiring from fleet release", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
	const f = fixture(t, { topology: "chain", instance_id: "a3-third", predecessor: "a2-second" });
	await f.start();
	for (let minute = 0; minute < 12; minute++) {
		atomicJson(join(f.root, "a2-second.progress.json"), { token: f.config.token, updated_at: Date.now(), state: "working" });
		t.mock.timers.tick(60_000);
	}
	assert.equal(existsSync(resultPath(f.root, f.config.instance_id)), false);
	t.mock.timers.tick(300_001);
	// Silence from the predecessor is an attention condition for this node, not a failure it executed.
	assert.equal(existsSync(resultPath(f.root, f.config.instance_id)), false);
	const record = readJson<Disposition>(dispositionPath(f.root, f.config.instance_id));
	assert.equal(record.state, "needs_attention");
	assert.equal(f.shutdowns, 1);
});

test("a specific failure is not overwritten by the generic shutdown message", async t => {
	const f = fixture(t);
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	await f.hooks.get("agent_settled")!({ aborted: false }, f.context);
	await f.hooks.get("session_shutdown")!({ reason: "quit" });
	assert.match(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, /without calling bootstrap_complete/);
});

test("a replacement session (/new) detaches from bootstrap instead of blocking the user", async t => {
	const f = fixture(t);
	await f.hooks.get("session_start")!({ reason: "new" }, f.context);
	assert.equal(existsSync(readyPath(f.root, f.config.instance_id)), false);
	assert.equal(await f.hooks.get("tool_call")!({ toolName: "read" }), undefined);
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.equal(f.aborts, 0);
});

test("readiness records the process start time so PID reuse is detectable", async t => {
	const f = fixture(t);
	await f.start();
	const ready = readJson<any>(readyPath(f.root, f.config.instance_id));
	if (process.platform === "linux") assert.match(ready.start_time, /^\d+$/);
});

test("predecessor input is truncated on a UTF-8 character boundary", async t => {
	const f = fixture(t, { topology: "chain", instance_id: "a2-second", predecessor: "a1-first" });
	atomicJson(readyPath(f.root, "a1-first"), { session_id: "expected-session" });
	atomicJson(resultPath(f.root, "a1-first"), { result: { agent_name: "first", status: "success", summary: "x", detail: "é".repeat(30_000) }, delivery: "sent", completed_at: new Date().toISOString() });
	await f.start();
	const accepted = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: "expected-session" }, content: "bootstrap-handoff:token:a1-first" } });
	assert.match(accepted.message?.content ?? "", /Truncated/);
	assert.ok(!(accepted.message?.content ?? "").includes("�"));
});

test("a reused runtime fully detaches after /new: no old persona, task or tool restriction survives", async t => {
	const f = fixture(t);
	await f.start();
	assert.ok(!f.active.includes("bash"), "bootstrap restricted the toolset");
	await f.hooks.get("session_start")!({ reason: "new" }, f.context);
	assert.ok(f.active.includes("bash"), "the original toolset is restored");
	assert.equal(await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" }), undefined, "no persona or task injection");
	assert.equal(await f.hooks.get("input")!({ text: f.config.startup_message }), undefined);
	assert.equal(await f.hooks.get("tool_call")!({ toolName: "bash" }), undefined);
	assert.equal(f.aborts, 0);
});

test("workers see the overall task and roster, and record real activity separately from heartbeats", async t => {
	const f = fixture(t, { task: "Ship the parser", roster: [{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Do assigned work" }, { instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Review it" }] });
	await f.start();
	const before = readJson<any>(join(f.root, "a1-first.progress.json"));
	assert.equal(before.activity_at, undefined, "no activity before admission");
	const prompt = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.match(prompt.systemPrompt, /Overall run task: Ship the parser/);
	assert.match(prompt.systemPrompt, /a1-first \(first\) ← you: Do assigned work/);
	assert.match(prompt.systemPrompt, /a2-second \(second\): Review it/);
	await f.hooks.get("tool_execution_start")!({});
	await new Promise(resolve => setTimeout(resolve, 5100));
	const after = readJson<any>(join(f.root, "a1-first.progress.json"));
	assert.ok(Number.isFinite(after.activity_at), "the next heartbeat carries the activity time");
});

for (const reason of ["new", "resume", "fork"]) {
	test(`replacing an initialized worker with /${reason} records why, restores the toolset and leaves an ordinary session`, async t => {
		const f = fixture(t);
		await f.start();
		assert.ok(!f.active.includes("bash"), "bootstrap restricted the toolset");
		await f.hooks.get("session_shutdown")!({ reason });
		assert.match(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, new RegExp(`replaced \\(/${reason}\\) before recording a result`));
		await f.hooks.get("session_start")!({ reason }, f.context);
		assert.ok(f.active.includes("bash"), "the original toolset is restored");
		assert.equal(await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" }), undefined);
		assert.equal(await f.hooks.get("tool_call")!({ toolName: "bash" }), undefined);
		assert.equal(await f.hooks.get("input")!({ text: f.config.startup_message }), undefined);
		assert.equal(f.aborts, 0);
		assert.equal(f.shutdowns, 0, "the user's new session is never shut down");
	});
}

test("replacing a worker that already completed keeps its result and records no failure", async t => {
	const f = fixture(t);
	await f.start();
	await f.complete();
	await f.hooks.get("session_shutdown")!({ reason: "new" });
	assert.equal(existsSync(join(f.root, `${f.config.instance_id}.error.json`)), false);
	assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).result.summary, "Done");
});

test("a /reload after the session was replaced does not turn the user's session back into the worker", async t => {
	const first = fixture(t);
	await first.start();
	await first.hooks.get("session_shutdown")!({ reason: "new" });
	await first.hooks.get("session_start")!({ reason: "new" }, first.context);
	// The host's flags still carry the worker configuration when the replaced session is reloaded.
	const reloaded = fixture(t, {}, first.root);
	await reloaded.hooks.get("session_start")!({ reason: "reload" }, reloaded.context);
	assert.ok(reloaded.active.includes("bash"), "the user's toolset is untouched");
	assert.equal(await reloaded.hooks.get("before_agent_start")!({ systemPrompt: "BASE" }), undefined, "no persona or task injection");
	assert.equal(await reloaded.hooks.get("tool_call")!({ toolName: "bash" }), undefined);
	assert.equal(await reloaded.hooks.get("input")!({ text: reloaded.config.startup_message }), undefined);
	assert.equal(reloaded.aborts, 0);
	assert.equal(reloaded.shutdowns, 0);
});

test("after a reload a worker with a saved result retries only the delivery and never redoes the work", async t => {
	const first = fixture(t, { topology: "chain", successor: "a2-second", sub_task: "Do assigned work" });
	atomicJson(readyPath(first.root, "a2-second"), { task_id: first.config.task_id, token: first.config.token, instance_id: "a2-second", session_id: "successor-session" });
	await first.start();
	first.behavior.sendError = true;
	assert.equal((await first.complete()).isError, true);
	await first.hooks.get("session_shutdown")!({ reason: "reload" });
	const reloaded = fixture(t, { topology: "chain", successor: "a2-second", sub_task: "Do assigned work" }, first.root);
	await reloaded.hooks.get("session_start")!({ reason: "reload" }, reloaded.context);
	const prompt = await reloaded.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.doesNotMatch(prompt.systemPrompt, /Your task: Do assigned work/);
	assert.match(prompt.systemPrompt, /already finished and its result is saved/);
	assert.equal(await reloaded.hooks.get("tool_call")!({ toolName: "bash" }).then((r: any) => r?.block), true, "no further task tools");
	await reloaded.complete({ status: "failure", summary: "Changed", detail: "Changed" });
	const completion = readJson<WorkerCompletion>(resultPath(first.root, first.config.instance_id));
	assert.equal(completion.result.summary, "Done", "the original result is kept");
	assert.equal(completion.delivery, "sent");
	assert.equal(reloaded.sent.length, 1);
});

// ---- ticket 03: node identity in the worker ----

test("two workers of one persona keep separate assignments, identities and durable results", async t => {
	const api = fixture(t, { instance_id: "a1-review-api", node_id: "review-api", attempt_id: "a1-review-api.1", sub_task: "Review the API" });
	await api.start();
	const ui = fixture(t, { instance_id: "a2-review-ui", node_id: "review-ui", attempt_id: "a2-review-ui.1", sub_task: "Review the UI" }, api.root);
	await ui.start();
	const [apiInput, uiInput] = [await api.hooks.get("input")!({ text: api.config.startup_message }), await ui.hooks.get("input")!({ text: ui.config.startup_message })];
	assert.match(apiInput.text, /Node: review-api\. Persona: first\. Attempt: a1-review-api\.1\. Instance: a1-review-api\./);
	assert.match(uiInput.text, /Node: review-ui\./);
	const [apiPrompt, uiPrompt] = [await api.hooks.get("before_agent_start")!({ systemPrompt: "BASE" }), await ui.hooks.get("before_agent_start")!({ systemPrompt: "BASE" })];
	assert.match(apiPrompt.systemPrompt, /Node: review-api/);
	assert.match(apiPrompt.systemPrompt, /Your task: Review the API/);
	assert.doesNotMatch(apiPrompt.systemPrompt, /Your task: Review the UI/);
	assert.match(uiPrompt.systemPrompt, /Node: review-ui/);
	await api.complete({ status: "success", summary: "API fine", detail: "No findings" });
	await ui.complete({ status: "partial", summary: "UI issues", detail: "Two findings" });
	const [apiResult, uiResult] = [readJson<WorkerCompletion>(resultPath(api.root, "a1-review-api")), readJson<WorkerCompletion>(resultPath(api.root, "a2-review-ui"))];
	assert.deepEqual(apiResult.identity, { run_id: "test-123", node_id: "review-api", persona_name: "first", attempt_id: "a1-review-api.1", instance_id: "a1-review-api" });
	assert.equal(apiResult.version, 2);
	assert.deepEqual([apiResult.result.node_id, apiResult.result.agent_name, apiResult.result.summary], ["review-api", "first", "API fine"]);
	assert.deepEqual([uiResult.result.node_id, uiResult.result.agent_name, uiResult.result.summary], ["review-ui", "first", "UI issues"]);
});

test("a worker started from a version 1 (persona-keyed) configuration still works and writes a version 1 result", async t => {
	const f = fixture(t);
	// The exact shape the previous release wrote: no version, the persona as agent_name, no node or attempt.
	const { version: _v, node_id: _n, persona_name: _p, attempt_id: _a, ...rest } = f.config;
	atomicJson(f.configPath, { ...rest, agent_name: "first" });
	await f.start();
	assert.ok(existsSync(readyPath(f.root, f.config.instance_id)));
	const input = await f.hooks.get("input")!({ text: f.config.startup_message });
	assert.match(input.text, /Persona: first\./);
	assert.doesNotMatch(input.text, /Attempt:/);
	const prompt = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.doesNotMatch(prompt.systemPrompt, /Attempt:|Node:/);
	await f.complete();
	const record = readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id));
	assert.equal(record.version, undefined, "a live version 1 run is not migrated in place");
	assert.equal(record.identity, undefined);
	assert.equal(record.result.agent_name, "first");
});

test("a worker refuses an unsupported or malformed identity in its configuration before acknowledging readiness", async t => {
	for (const [bad, pattern] of [
		[{ version: 3 }, /Unsupported bootstrap worker configuration version 3/],
		[{ node_id: undefined }, /node_id must be a non-empty string/],
		[{ node_id: "has space" }, /not a valid node ID/],
		[{ attempt_id: undefined }, /attempt_id must be a non-empty string/],
	] as const) {
		const f = fixture(t);
		atomicJson(f.configPath, { ...f.config, ...bad });
		await f.start();
		assert.match(readJson<any>(join(f.root, `${f.config.instance_id}.error.json`)).error, pattern);
		assert.equal(existsSync(readyPath(f.root, f.config.instance_id)), false);
		assert.equal(f.shutdowns, 1);
	}
});

test("a predecessor result recorded for another node is rejected at admission", async t => {
	const f = fixture(t, { topology: "chain", instance_id: "a2-second", node_id: "second", persona_name: "second", attempt_id: "a2-second.1", predecessor: "a1-first" });
	await f.start();
	atomicJson(readyPath(f.root, "a1-first"), { session_id: "predecessor-session" });
	atomicJson(resultPath(f.root, "a1-first"), {
		version: 2, identity: { run_id: "test-123", node_id: "somebody-else", persona_name: "first", attempt_id: "a9-somebody-else.1", instance_id: "a9-somebody-else" },
		result: { agent_name: "first", node_id: "somebody-else", status: "success", summary: "Input", detail: "Not mine" }, delivery: "sent", completed_at: new Date().toISOString(),
	});
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: "predecessor-session" }, content: "bootstrap-handoff:token:a1-first" } });
	assert.match(readJson<any>(join(f.root, "a2-second.error.json")).error, /Chain admission failed: .*identity mismatch/);
	assert.equal(f.aborts, 1);
});

// ---- ticket 04: dependency policies, execution outcomes and verification evidence in the worker ----

/** The second node of a chain, whose predecessor wrote `completion` (or nothing) before the handoff. The project is a directory apart from the session files. */
function follower(t: test.TestContext, overrides: Partial<WorkerConfig> = {}, predecessor?: { status: "success" | "partial" | "failure"; delivery?: string }) {
	const f = fixture(t, {
		topology: "chain", instance_id: "a2-second", node_id: "second", persona_name: "second", attempt_id: "a2-second.1", predecessor: "a1-first", dependency_policy: "require_success", ...overrides,
	});
	const project = join(f.root, "project");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "code.txt"), "v1");
	atomicJson(f.configPath, { ...f.config, project_cwd: project });
	atomicJson(readyPath(f.root, "a1-first"), { session_id: "predecessor-session" });
	if (predecessor) atomicJson(resultPath(f.root, "a1-first"), { result: { agent_name: "first", status: predecessor.status, summary: `Predecessor ${predecessor.status}`, detail: "Data" }, delivery: predecessor.delivery ?? "sent", completed_at: new Date().toISOString() });
	const handoff = () => f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: "predecessor-session" }, content: "bootstrap-handoff:token:a1-first" } });
	const disposition = () => readJson<Disposition>(dispositionPath(f.root, "a2-second"));
	return Object.assign(f, { project, handoff, disposition });
}
const predecessorIdentity = { run_id: "test-123", node_id: "first", persona_name: "first", attempt_id: "a1-first.1", instance_id: "a1-first" };
/** The predecessor's required check, as its worker records it over `project` (optionally with an edit while the check runs). */
const recordCheck = (f: { root: string; project: string }, result: "pass" | "fail" | "error", options: { scope?: string[]; during?: () => void } = {}) => {
	const started = beginVerificationCheck(f.project, "tests", options.scope);
	options.during?.();
	return finishVerificationCheck(f.root, predecessorIdentity, started, { result });
};
/** A follower whose predecessor's plan requires the `tests` check (carried in the worker's upstream contracts). */
const requiringTests = { upstream_contracts: { "a1-first": { required_checks: ["tests"] } } } as Partial<WorkerConfig>;

test("only an explicit, fresh checkout wait from a live owner excuses dependency inactivity", t => {
	const f = follower(t);
	const ready = {
		task_id: f.config.task_id, token: f.config.token, instance_id: "a1-first", pid: process.pid,
		session_id: "predecessor-session", name: "a1-first", endpoint: "/fake/socket", model: "model",
	};
	atomicJson(readyPath(f.root, "a1-first"), ready);
	const now = Date.now();
	const waiting: ProgressSnapshot = { token: f.config.token, updated_at: now, state: "waiting", checkout_wait_since: now };
	assert.equal(liveCheckoutAdmissionWait(f.config, "a1-first", waiting), true);
	assert.equal(liveCheckoutAdmissionWait(f.config, "a1-first", { ...waiting, checkout_wait_since: undefined }), false, "ordinary heartbeats do not identify checkout waits");
	assert.equal(liveCheckoutAdmissionWait(f.config, "a1-first", { ...waiting, state: "working" }), false, "a completed admission marker is not a live wait");
	assert.equal(liveCheckoutAdmissionWait(f.config, "a1-first", { ...waiting, updated_at: now - HEARTBEAT_STALE_MS - 1 }), false, "stale heartbeats do not prove progress");
	atomicJson(readyPath(f.root, "a1-first"), { ...ready, pid: Number.MAX_SAFE_INTEGER });
	assert.equal(liveCheckoutAdmissionWait(f.config, "a1-first", waiting), false, "a dead or unverifiable owner does not prove progress");
});

test("an Agent follower waits past its dependency budget while its live predecessor is queued for checkout admission", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = follower(t, { dependency_wait_timeout_ms: 500 });
	const predecessorReady = {
		task_id: f.config.task_id, token: f.config.token, instance_id: "a1-first", pid: process.pid,
		session_id: "predecessor-session", name: "a1-first", endpoint: "/fake/socket", model: "model",
	};
	atomicJson(readyPath(f.root, "a1-first"), predecessorReady);
	const now = Date.now();
	atomicJson(join(f.root, "a1-first.progress.json"), {
		token: f.config.token, updated_at: now, state: "waiting", checkout_wait_since: now,
	});
	await f.start();
	t.mock.timers.tick(1100);
	assert.equal(existsSync(dispositionPath(f.root, "a2-second")), false, "the dependent must not time out on an explicit live checkout wait");
	const predecessor: WorkerConfig = {
		...f.config, instance_id: "a1-first", node_id: "first", persona_name: "first", attempt_id: "a1-first.1",
		predecessor: undefined, successor: "a2-second",
	};
	atomicJson(resultPath(f.root, "a1-first"), completionRecord(predecessor, {
		agent_name: "first", node_id: "first", status: "success", summary: "done", detail: "",
	}, "sent", new Date().toISOString()));
	const handoff = await f.handoff();
	assert.match(handoff.message?.content ?? "", /Predecessor result/);
	assert.equal(existsSync(dispositionPath(f.root, "a2-second")), false);
});

test("an Agent leaf follows a live checkout wait through an unresolved chain predecessor", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const roster = [
		{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Root" },
		{ instance_id: "a2-middle", node_id: "middle", persona_name: "middle", sub_task: "Middle" },
		{ instance_id: "a3-third", node_id: "third", persona_name: "third", sub_task: "Leaf" },
	];
	const f = fixture(t, {
		topology: "chain", instance_id: "a3-third", node_id: "third", persona_name: "third", attempt_id: "a3-third.1",
		predecessor: "a2-middle", dependency_policy: "require_success", dependency_wait_timeout_ms: 500, roster,
	});
	const readyFor = (instance_id: string) => ({
		task_id: f.config.task_id, token: f.config.token, instance_id, pid: process.pid,
		session_id: `${instance_id}-session`, name: instance_id, endpoint: "/fake/socket", model: "model",
	});
	atomicJson(readyPath(f.root, "a1-first"), readyFor("a1-first"));
	atomicJson(readyPath(f.root, "a2-middle"), readyFor("a2-middle"));
	const now = Date.now();
	const rootProgress = join(f.root, "a1-first.progress.json");
	const middleProgress = join(f.root, "a2-middle.progress.json");
	const waiting = { token: f.config.token, updated_at: now, state: "waiting" };
	atomicJson(rootProgress, { ...waiting, checkout_wait_since: now });
	atomicJson(middleProgress, { ...waiting, state: "working" });
	const chainPreds = new Map([["a2-middle", ["a1-first"]]]);
	const readNodes = () => readUpstreamProgress(f.config, ["a1-first", "a2-middle"], chainPreds);
	assert.equal(hasLiveUnbrokenCheckoutWait(f.config, readNodes(), "a2-middle", chainPreds), false, "a working middle node is no longer waiting on the root");
	atomicJson(middleProgress, waiting);
	atomicJson(readyPath(f.root, "a2-middle"), { ...readyFor("a2-middle"), pid: Number.MAX_SAFE_INTEGER });
	assert.equal(hasLiveUnbrokenCheckoutWait(f.config, readNodes(), "a2-middle", chainPreds), false, "a live root cannot excuse a dead middle node");
	atomicJson(readyPath(f.root, "a2-middle"), readyFor("a2-middle"));
	await f.start();
	t.mock.timers.tick(1100);
	assert.equal(existsSync(dispositionPath(f.root, "a3-third")), false, "the live root checkout wait must protect the transitive Agent dependent");
	atomicJson(join(f.root, "a1-first.progress.json"), { token: f.config.token, updated_at: Date.now(), state: "completed" });
	const middle: WorkerConfig = {
		...f.config, instance_id: "a2-middle", node_id: "middle", persona_name: "middle", attempt_id: "a2-middle.1",
		predecessor: "a1-first", successor: "a3-third",
	};
	atomicJson(resultPath(f.root, "a2-middle"), completionRecord(middle, {
		agent_name: "middle", node_id: "middle", status: "success", summary: "done", detail: "",
	}, "sent", new Date().toISOString()));
	const handoff = await f.hooks.get("before_agent_start")!({
		systemPrompt: "BASE", messageType: "custom",
		message: { customType: "coms-inbound", details: { sender_session: "a2-middle-session" }, content: "bootstrap-handoff:token:a2-middle" },
	});
	assert.match(handoff.message?.content ?? "", /Predecessor result/);
	assert.equal(existsSync(dispositionPath(f.root, "a3-third")), false);
});

test("a successor that requires success is blocked, not failed, by a partial predecessor; allow_partial continues", async t => {
	const strict = follower(t, {}, { status: "partial" });
	await strict.start();
	const admitted = await strict.handoff();
	assert.equal(admitted, undefined, "no task prompt: the node does not execute");
	assert.equal(strict.aborts, 1);
	assert.equal(strict.shutdowns, 1);
	assert.equal(existsSync(resultPath(strict.root, "a2-second")), false, "a node that never ran has no worker result");
	assert.equal(existsSync(join(strict.root, "a2-second.error.json")), false);
	const record = strict.disposition();
	assert.equal(record.state, "blocked");
	assert.deepEqual(record.identity, { run_id: "test-123", node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" });
	assert.deepEqual(record.causes.map(cause => [cause.node_id, cause.state]), [["a1-first", "partial"]]);
	assert.match(record.reason, /requires success/);
	assert.equal((await strict.hooks.get("tool_call")!({ toolName: "read" })).block, true, "no task tools are authorized");

	const lenient = follower(t, { dependency_policy: "allow_partial" }, { status: "partial" });
	await lenient.start();
	const prompt = await lenient.handoff();
	assert.match(prompt.message?.content ?? "", /Predecessor result \([^)]+\): partial/);
	assert.equal(existsSync(dispositionPath(lenient.root, "a2-second")), false);
});

test("a predecessor's own failure blocks its successor under either policy and the failure stays the root cause", async t => {
	for (const policy of ["require_success", "allow_partial"] as const) {
		const f = follower(t, { dependency_policy: policy }, { status: "failure" });
		await f.start();
		await f.handoff();
		const record = f.disposition();
		assert.equal(record.state, "blocked");
		assert.deepEqual(record.causes.map(cause => [cause.node_id, cause.state, cause.reason]), [["a1-first", "failed", "Predecessor failure"]]);
		assert.equal(existsSync(resultPath(f.root, "a2-second")), false, "the successor is not reported as a failed execution");
	}
});

test("a reported success does not admit work whose required checks are missing, unverified, stale or failed", async t => {
	const cases: Array<[string, string, (f: { root: string; project: string }) => void]> = [
		["missing", "missing", () => {}],
		["failed", "failed", f => { recordCheck(f, "fail"); }],
		["unverified (tree changed during the check)", "unverified", f => { recordCheck(f, "pass", { during: () => writeFileSync(join(f.project, "code.txt"), "edited while the check ran") }); }],
		["unverified (applicability unknown)", "unverified", f => { recordCheck(f, "pass", { scope: [] }); }],
		["stale", "stale", f => { recordCheck(f, "pass"); writeFileSync(join(f.project, "code.txt"), "v2 edited after the check"); }],
	];
	for (const [label, evidence, arrange] of cases) {
		const f = follower(t, requiringTests, { status: "success" });
		arrange(f);
		await f.start();
		assert.equal(await f.handoff(), undefined, label);
		const record = f.disposition();
		assert.equal(record.state, "blocked", label);
		assert.match(record.reason, new RegExp(`check "tests" has ${evidence} evidence`), label);
		assert.deepEqual(record.causes.map(cause => [cause.node_id, cause.state, cause.check?.evidence]), [["a1-first", "succeeded", evidence]], "the predecessor did succeed; its evidence is what is unacceptable");
		assert.equal(existsSync(resultPath(f.root, "a2-second")), false);
		assert.equal(existsSync(join(f.root, "a2-second.error.json")), false, "an evidence problem is a blocked dependency, not an admission failure");
	}
});

test("a reported success with passing, current evidence admits the dependent; an unreadable evidence file does not", async t => {
	const ok = follower(t, requiringTests, { status: "success" });
	recordCheck(ok, "pass");
	await ok.start();
	assert.match((await ok.handoff()).message?.content ?? "", /Predecessor result/);
	assert.equal(existsSync(dispositionPath(ok.root, "a2-second")), false);
	const torn = follower(t, requiringTests, { status: "success" });
	writeFileSync(verificationPath(torn.root, "a1-first"), "{torn");
	await torn.start();
	await torn.handoff();
	assert.equal(torn.disposition().causes[0].check?.evidence, "unverified");
	// Required evidence also gates a partial predecessor that the policy would otherwise allow.
	const partial = follower(t, { ...requiringTests, dependency_policy: "allow_partial" }, { status: "partial" });
	await partial.start();
	await partial.handoff();
	assert.equal(partial.disposition().causes[0].check?.evidence, "missing");
});

test("a node blocked upstream blocks its successor with the whole chain of causes, without a handoff", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = follower(t, { instance_id: "a3-third", node_id: "third", persona_name: "third", attempt_id: "a3-third.1", predecessor: "a2-second" });
	atomicJson(dispositionPath(f.root, "a2-second"), {
		version: 1, identity: { run_id: "test-123", node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" }, state: "blocked", reason: "a1-first failed: no input",
		causes: [{ node_id: "a1-first", state: "failed", reason: "no input" }], recorded_at: new Date().toISOString(),
	});
	await f.start();
	t.mock.timers.tick(1000);
	const record = readJson<Disposition>(dispositionPath(f.root, "a3-third"));
	assert.equal(record.state, "blocked");
	assert.deepEqual(record.causes.map(cause => [cause.node_id, cause.state]), [["a2-second", "blocked"], ["a1-first", "failed"]]);
	assert.equal(existsSync(resultPath(f.root, "a3-third")), false);
	assert.equal(f.shutdowns, 1);
});

test("a failed predecessor whose handoff could not be delivered still blocks the successor", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = follower(t, {}, { status: "failure", delivery: "failed" });
	await f.start();
	t.mock.timers.tick(1000);
	assert.equal(f.disposition().state, "blocked");
	// A partial predecessor under allow_partial keeps waiting for its handoff instead.
	const lenient = follower(t, { dependency_policy: "allow_partial" }, { status: "partial", delivery: "failed" });
	await lenient.start();
	t.mock.timers.tick(1000);
	assert.equal(existsSync(dispositionPath(lenient.root, "a2-second")), false);
});

test("an unresolved predecessor is waited on, never replayed past: no handoff means needs_attention, not failure", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
	const f = follower(t);
	atomicJson(dispositionPath(f.root, "a1-first"), {
		version: 1, identity: { run_id: "test-123", node_id: "first", persona_name: "first", attempt_id: "a1-first.1", instance_id: "a1-first" }, state: "needs_attention", reason: "worker exited during handoff",
		causes: [], recorded_at: new Date(0).toISOString(),
	});
	await f.start();
	t.mock.timers.tick(60_000);
	assert.equal(existsSync(dispositionPath(f.root, "a2-second")), false, "it keeps waiting while the predecessor is unresolved");
	t.mock.timers.tick(300_001);
	const record = f.disposition();
	assert.equal(record.state, "needs_attention");
	assert.match(record.reason, /No predecessor progress or handoff from a1-first for 300000ms/);
	assert.deepEqual(record.causes.map(cause => [cause.node_id, cause.state]), [["a1-first", "needs_attention"]]);
	assert.equal(existsSync(resultPath(f.root, "a2-second")), false);
});

test("execution contract states one Attempt status rule and reports blockers only while the Agent can still act", async t => {
	const f = fixture(t);
	await f.start();
	const { systemPrompt } = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.match(systemPrompt, /Attempt status: success: all required assignment criteria are met; partial: usable work was delivered, non-mandatory criteria are unmet, and a dependent requiring success will not start; failure: no usable result was produced or a mandatory criterion failed/);
	assert.doesNotMatch(systemPrompt, /\bdependant\b|If you cannot finish, call bootstrap_complete with status failure/);
	assert.match(systemPrompt, /If a tool error or blocker prevents completion and you can still act, call bootstrap_complete with partial or failure as defined above/);
	assert.match(systemPrompt, /Unexpected Agent termination is recorded externally/);
});

test("a version 1 follower keeps the original behavior: an upstream failure is recorded as its own failure result", async t => {
	const f = follower(t, { version: 1 }, { status: "failure" });
	const { version: _v, node_id: _n, persona_name: _p, attempt_id: _a, dependency_policy: _d, ...rest } = readJson<any>(f.configPath);
	atomicJson(f.configPath, { ...rest, agent_name: "second" });
	await f.start();
	await f.handoff();
	assert.equal(readJson<WorkerCompletion>(resultPath(f.root, "a2-second")).result.status, "failure");
	assert.equal(existsSync(dispositionPath(f.root, "a2-second")), false);
});

const roster = [
	{ instance_id: "a1-n1", node_id: "n1", persona_name: "first", sub_task: "one" }, { instance_id: "a2-n2", node_id: "n2", persona_name: "second", sub_task: "two" }, { instance_id: "a3-n3", node_id: "n3", persona_name: "third", sub_task: "three" },
];
const chainNode = (n: 1 | 2 | 3, more: Partial<WorkerConfig> = {}): Partial<WorkerConfig> => ({
	topology: "chain", instance_id: `a${n}-n${n}`, node_id: `n${n}`, persona_name: roster[n - 1].persona_name, attempt_id: `a${n}-n${n}.1`, roster,
	...(n > 1 ? { predecessor: `a${n - 1}-n${n - 1}`, dependency_policy: "require_success" as const } : {}), ...(n < 3 ? { successor: `a${n + 1}-n${n + 1}` } : {}), ...more,
});
const handoffFrom = (predecessor: string) => ({ systemPrompt: "BASE", messageType: "custom", message: { customType: "coms-inbound", details: { sender_session: "own-session" }, content: `bootstrap-handoff:token:${predecessor}` } });

test("through real workers, a partial result blocks the next node and the node after it, each carrying the original cause", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const a = fixture(t, chainNode(1));
	atomicJson(readyPath(a.root, "a2-n2"), { task_id: a.config.task_id, token: a.config.token, instance_id: "a2-n2", session_id: "b-session" });
	await a.start();
	await a.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	await a.complete({ status: "partial", summary: "Only half done", detail: "Gaps remain" });
	assert.equal(readJson<WorkerCompletion>(resultPath(a.root, "a1-n1")).delivery, "sent");
	const b = fixture(t, chainNode(2), a.root);
	await b.start();
	assert.equal(await b.hooks.get("before_agent_start")!(handoffFrom("a1-n1")), undefined);
	const second = readJson<Disposition>(dispositionPath(a.root, "a2-n2"));
	assert.deepEqual([second.state, second.causes.map(cause => `${cause.node_id}:${cause.state}`)], ["blocked", ["n1:partial"]]);
	const c = fixture(t, chainNode(3), a.root);
	await c.start();
	t.mock.timers.tick(1000);
	const third = readJson<Disposition>(dispositionPath(a.root, "a3-n3"));
	assert.deepEqual([third.state, third.causes.map(cause => `${cause.node_id}:${cause.state}`)], ["blocked", ["n2:blocked", "n1:partial"]]);
	for (const instance of ["a2-n2", "a3-n3"]) assert.equal(existsSync(resultPath(a.root, instance)), false, `${instance} executed nothing and has no result`);
	assert.equal(c.shutdowns, 1);
});

test("through real workers, a check recorded with bootstrap_verify admits the next node only while its evidence is current", async t => {
	for (const edit of [false, true]) {
		const a = fixture(t, chainNode(1, { required_checks: ["tests"] }));
		const project = join(a.root, "project");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "code.txt"), "v1");
		atomicJson(a.configPath, { ...a.config, project_cwd: project });
		atomicJson(readyPath(a.root, "a2-n2"), { task_id: a.config.task_id, token: a.config.token, instance_id: "a2-n2", session_id: "b-session" });
		await a.start();
		await a.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
		const verify = (params: object) => a.tools.get("bootstrap_verify").execute("id", params, undefined, undefined, a.context);
		await verify({ action: "start", check_id: "tests" });
		await verify({ action: "finish", check_id: "tests", result: "pass" });
		assert.equal((await a.complete({ status: "success", summary: "Built", detail: "" })).isError, undefined, "its own required check is passing, so it may complete");
		if (edit) writeFileSync(join(project, "code.txt"), "v2 edited after the check");
		const b = fixture(t, chainNode(2, { upstream_contracts: { "a1-n1": { required_checks: ["tests"] } } }), a.root);
		atomicJson(b.configPath, { ...b.config, project_cwd: project });
		await b.start();
		const admitted = await b.hooks.get("before_agent_start")!(handoffFrom("a1-n1"));
		if (edit) {
			assert.equal(admitted, undefined);
			assert.match(readJson<Disposition>(dispositionPath(a.root, "a2-n2")).reason, /check "tests" has stale evidence/);
		} else {
			assert.match(admitted.message?.content ?? "", /Predecessor result/);
			assert.equal(existsSync(dispositionPath(a.root, "a2-n2")), false);
		}
	}
});

test("bootstrap_complete returns terminate: true on saved team/chain completions and keeps turns open on refusals and failures", async t => {
	// Team worker (no successor): success, partial, and failure all terminate and shut down in order.
	for (const status of ["success", "partial", "failure"] as const) {
		let shutdownsAtComplete = 0;
		const f = fixture(t, { topology: "team" });
		const origShutdown = f.context.shutdown;
		f.context.shutdown = () => {
			assert.equal(existsSync(resultPath(f.root, f.config.instance_id)), true, "result must be persisted before shutdown");
			shutdownsAtComplete++;
			origShutdown();
		};
		await f.start();
		const res = await f.complete({ status, summary: `Team ${status}`, detail: `Detail ${status}` });
		assert.equal(res.terminate, true, `team ${status} must terminate`);
		assert.equal(res.details.status, "saved");
		assert.equal(res.content[0].text, "Result persisted; chain handoff complete.");
		assert.equal(f.shutdowns, 1);
		assert.equal(shutdownsAtComplete, 1);
		// Repeating bootstrap_complete in the same session when already delivered also terminates.
		const repeat = await f.complete({ status, summary: "Ignored", detail: "Ignored" });
		assert.equal(repeat.terminate, true);
		assert.equal(repeat.details.status, "saved");
		assert.equal(repeat.content[0].text, "Result already persisted and delivered.");
	}

	// Chain worker without successor and chain worker with successor both terminate.
	{
		const noSucc = fixture(t, { topology: "chain" });
		await noSucc.start();
		const res = await noSucc.complete({ status: "success", summary: "Chain terminal", detail: "" });
		assert.equal(res.terminate, true);
		assert.equal(res.details.status, "saved");
		assert.equal(res.content[0].text, "Result persisted; chain handoff complete.");
		assert.equal(noSucc.shutdowns, 1);
	}
	{
		const withSucc = fixture(t, { topology: "chain", successor: "a2-second" });
		atomicJson(readyPath(withSucc.root, "a2-second"), { task_id: withSucc.config.task_id, token: withSucc.config.token, instance_id: "a2-second", session_id: "successor-session" });
		await withSucc.start();
		const res = await withSucc.complete({ status: "partial", summary: "Chain partial", detail: "Gaps" });
		assert.equal(res.terminate, true);
		assert.equal(res.details.status, "saved");
		assert.equal(withSucc.shutdowns, 1);
	}

	// Already persisted and delivered on reload returns terminate: true without re-sending.
	{
		const f = fixture(t, { topology: "chain", successor: "a2-second" });
		atomicJson(resultPath(f.root, f.config.instance_id), {
			result: { agent_name: "first", status: "success", summary: "Previously done", detail: "" }, delivery: "sent", completed_at: new Date().toISOString(),
		});
		await f.start();
		const res = await f.complete();
		assert.equal(res.terminate, true);
		assert.equal(res.details.status, "saved");
		assert.equal(res.content[0].text, "Result already persisted and delivered.");
		assert.equal(f.sent.length, 0);
	}

	// Already persisted and settled on disk while in-memory delivered was still false terminates and shuts down.
	{
		const f = fixture(t, { topology: "chain", successor: "a2-second" });
		await f.start();
		atomicJson(resultPath(f.root, f.config.instance_id), {
			result: { agent_name: "first", status: "success", summary: "Settled externally", detail: "" }, delivery: "sent", completed_at: new Date().toISOString(),
		});
		const res = await f.complete();
		assert.equal(res.terminate, true);
		assert.equal(res.details.status, "saved");
		assert.equal(res.content[0].text, "Result already persisted and delivered.");
		assert.equal(f.sent.length, 0);
		assert.equal(f.shutdowns, 1);
	}

	// Chain delivery failure keeps turn open (no terminate), then successful retry terminates.
	{
		const f = fixture(t, { topology: "chain", successor: "a2-second" });
		atomicJson(readyPath(f.root, "a2-second"), { task_id: f.config.task_id, token: f.config.token, instance_id: "a2-second", session_id: "successor-session" });
		await f.start();
		f.behavior.sendError = true;
		const failed = await f.complete({ status: "success", summary: "Original", detail: "Kept" });
		assert.equal(failed.isError, true);
		assert.equal("terminate" in failed, false, "failed chain delivery must keep turn open");
		assert.equal(f.shutdowns, 0);

		f.behavior.sendError = false;
		const retried = await f.complete({ status: "success", summary: "Changed", detail: "Ignored" });
		assert.equal(retried.terminate, true);
		assert.equal(retried.details.status, "saved");
		assert.equal(f.shutdowns, 1);
	}

	// Output/verification validation failure keeps turn open.
	{
		const f = fixture(t, { output_contract: { required_fields: ["answer"], properties: { answer: { type: "string" } } } });
		await f.start();
		const invalid = await f.complete({ status: "success", summary: "Missing field", detail: "" });
		assert.equal(invalid.isError, true);
		assert.equal("terminate" in invalid, false, "validation failure must keep turn open");
		assert.equal(f.shutdowns, 0);
	}

	// Cancellation refusal and fail-fast refusal keep turn open.
	{
		const f = fixture(t);
		await f.start();
		writeCancelRecord(f.root, {
			identity: { run_id: f.config.task_id, node_id: f.config.node_id, persona_name: f.config.persona_name, attempt_id: f.config.attempt_id, instance_id: f.config.instance_id },
			scope: "node", reason: "Cancelled", requestedAt: new Date().toISOString(), graceMs: 0,
		});
		const cancelled = await f.complete();
		assert.equal(cancelled.isError, true);
		assert.equal(cancelled.details.status, "cancelled");
		assert.equal("terminate" in cancelled, false);
	}
	{
		const f = fixture(t, { failure_policy: "fail_fast" });
		await f.start();
		publishFailFast({
			sessionDir: f.root, taskId: f.config.task_id, token: f.config.token,
			cause: { node_id: "other", instance_id: "a2-other", state: "failed", reason: "Boom" },
		});
		const ff = await f.complete();
		assert.equal(ff.isError, true);
		assert.equal("terminate" in ff, false);
	}
	// Concurrent cancellation race (!claim.won) keeps turn open.
	{
		const f = fixture(t);
		await f.start();
		claimOutcome(f.root, { run_id: f.config.task_id, node_id: f.config.node_id, persona_name: f.config.persona_name, instance_id: f.config.instance_id, attempt_id: f.config.attempt_id }, "cancelled", new Date().toISOString(), f.config.instance_id);
		const lostRace = await f.complete();
		assert.equal(lostRace.isError, true);
		assert.equal(lostRace.details.status, "cancelled");
		assert.equal("terminate" in lostRace, false);
	}

	// Catch-block "already persisted and delivered" path when shutdown throws after writing delivery: "sent".
	{
		const f = fixture(t, { topology: "chain", successor: "a2-second" });
		atomicJson(readyPath(f.root, "a2-second"), { task_id: f.config.task_id, token: f.config.token, instance_id: "a2-second", session_id: "successor-session" });
		await f.start();
		f.context.shutdown = () => {
			assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).delivery, "sent");
			throw new Error("shutdown failed after save");
		};
		const res = await f.complete({ status: "success", summary: "Saved before shutdown error", detail: "OK" });
		assert.equal(res.terminate, true);
		assert.equal(res.details.status, "saved");
		assert.equal(res.content[0].text, "Result already persisted and delivered.");
		assert.equal(readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id)).delivery, "sent");
	}
});

test("runtime-composed system prompt tells worker to call bootstrap_complete on its own as a separate step without altering task input hash", async t => {
	const f = fixture(t);
	const inputRecord = buildTaskInputRecord({
		identity: { run_id: f.config.task_id, node_id: f.config.node_id, persona_name: f.config.persona_name, attempt_id: f.config.attempt_id!, instance_id: f.config.instance_id },
		brief: { task: "Test task" },
		assignment: { sub_task: f.config.sub_task },
		roster: [{ instance_id: f.config.instance_id, node_id: f.config.node_id, persona_name: f.config.persona_name, sub_task: f.config.sub_task }],
		created_at: "2026-01-01T00:00:00.000Z",
	});
	// Fixed SHA-256 computed on parent commit dae5ccc for these exact inputs; catches any accidental inclusion of the prompt sentence in TaskInputRecord.
	assert.equal(inputRecord.input_hash, "fbcc17e2e3473c7724ea7c9e3f3887f9920dfd299f017a5f47254dc00446753f");
	atomicJson(taskInputPath(f.root, f.config.instance_id), inputRecord);
	await f.start();
	const { systemPrompt } = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.match(systemPrompt, /Call bootstrap_complete on its own as a separate step/i);
	const persisted = parseTaskInput(readJson<unknown>(taskInputPath(f.root, f.config.instance_id)), { run_id: f.config.task_id, instance_id: f.config.instance_id });
	assert.equal(persisted.input_hash, "fbcc17e2e3473c7724ea7c9e3f3887f9920dfd299f017a5f47254dc00446753f");
	assert.doesNotMatch(JSON.stringify(persisted), /separate step/i);
});

test("systemPrompt orders basePrompt -> static contract -> persona -> brief -> assignment and omits Coms API prose in independent mode", async t => {
	const f = fixture(t, {
		collaboration_mode: "independent",
		task: "Ship feature",
		goal: "Ship feature",
		sub_task: "Build the core module",
	});
	await f.start();
	const input = await f.hooks.get("input")!({ text: f.config.startup_message });
	assert.equal(input.action, "transform");
	assert.match(input.text, /Run: test-123\./);
	assert.match(input.text, /Attempt: a1-first\.1\./);
	assert.match(input.text, /Instance: a1-first\./);
	assert.doesNotMatch(input.text, /Build the core module/);

	const { systemPrompt, message } = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE_DEFAULT_PROMPT" });
	assert.equal(message, undefined);
	const contractIdx = systemPrompt.indexOf("## Bootstrap execution contract");
	const personaIdx = systemPrompt.indexOf("EXACT PERSONA SNAPSHOT");
	const authIdx = systemPrompt.indexOf("## Authoritative assignment instructions");
	const taskIdx = systemPrompt.indexOf("Overall run task: Ship feature");
	const nodeIdx = systemPrompt.indexOf("Your task: Build the core module");
	assert.ok(systemPrompt.startsWith("BASE_DEFAULT_PROMPT\n\n## Bootstrap execution contract"));
	assert.ok(contractIdx > 0 && personaIdx > contractIdx && authIdx > personaIdx && taskIdx > authIdx && nodeIdx > taskIdx);

	const staticContract = systemPrompt.slice(contractIdx, personaIdx);
	assert.doesNotMatch(staticContract, /test-123|a1-first|\bfirst\b|a1-first\.1/);
	assert.doesNotMatch(staticContract, /coms_send|coms_await/);
	assert.doesNotMatch(systemPrompt, /^Run:|Attempt:|Instance:/m);
	assert.doesNotMatch(systemPrompt, /^Goal:/m);

	// Collaborative mode retains Coms API prose in the static contract while keeping it free of IDs.
	const fCollab = fixture(t, { collaboration_mode: "collaborative", task: "Ship feature", sub_task: "Build" });
	await fCollab.start();
	const collabPrompt = await fCollab.hooks.get("before_agent_start")!({ systemPrompt: "BASE_DEFAULT_PROMPT" });
	const collabContract = collabPrompt.systemPrompt.slice(
		collabPrompt.systemPrompt.indexOf("## Bootstrap execution contract"),
		collabPrompt.systemPrompt.indexOf("EXACT PERSONA SNAPSHOT"),
	);
	assert.match(collabContract, /coms_send\(\{target,prompt\}\)/);
	assert.doesNotMatch(collabContract, /test-123|a1-first|\bfirst\b|a1-first\.1/);
});

test("worker gates coms_*, bootstrap_verify, bootstrap_read_input, and direction_conflict by mode and node configuration", async t => {
	// 1. Isolated root in independent mode with no required_checks and no truncated brief omits coms_*, bootstrap_verify, and bootstrap_read_input.
	const isoRoot = fixture(t, {
		collaboration_mode: "independent",
		tools: ["read", "coms_send"],
		task: "Short task",
		sub_task: "Short sub_task",
	});
	atomicJson(taskInputPath(isoRoot.root, isoRoot.config.instance_id), buildTaskInputRecord({
		identity: { run_id: isoRoot.config.task_id, node_id: isoRoot.config.node_id, persona_name: isoRoot.config.persona_name, attempt_id: isoRoot.config.attempt_id!, instance_id: isoRoot.config.instance_id },
		brief: { task: "Short task" },
		assignment: { sub_task: "Short sub_task" },
		roster: [{ instance_id: isoRoot.config.instance_id, node_id: isoRoot.config.node_id, persona_name: isoRoot.config.persona_name, sub_task: "Short sub_task" }],
	}));
	await isoRoot.start();
	for (const omitted of ["coms_list", "coms_send", "coms_get", "coms_await", "bootstrap_verify", "bootstrap_read_input", "bootstrap_request_direction"]) {
		assert.equal(isoRoot.active.includes(omitted), false, `${omitted} must be inactive on isolated root`);
	}
	assert.deepEqual(isoRoot.active, ["read", "bootstrap_complete"]);
	const isoPrompt = await isoRoot.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.doesNotMatch(isoPrompt.systemPrompt, /bootstrap_read_input/);

	// 2. Collaborative and legacy modes keep coms_* and bootstrap_read_input active; bootstrap_verify stays gated on required_checks.
	for (const mode of ["collaborative", "legacy"] as const) {
		const fMode = fixture(t, { collaboration_mode: mode });
		await fMode.start();
		for (const expected of ["coms_send", "coms_get", "coms_await", "bootstrap_read_input", "bootstrap_complete"]) {
			assert.ok(fMode.active.includes(expected), `${mode} mode must include ${expected}`);
		}
		assert.equal(fMode.active.includes("bootstrap_verify"), false, `${mode} without required_checks omits bootstrap_verify`);
	}

	// 3. bootstrap_verify activates when required_checks is non-empty directly or on output_contract.
	const withNodeChecks = fixture(t, { collaboration_mode: "independent", required_checks: ["tests"] });
	await withNodeChecks.start();
	assert.ok(withNodeChecks.active.includes("bootstrap_verify"));
	const withContractChecks = fixture(t, { collaboration_mode: "independent", output_contract: { required_checks: ["lint"] } });
	await withContractChecks.start();
	assert.ok(withContractChecks.active.includes("bootstrap_verify"));

	// 4. bootstrap_read_input activates in independent mode for inbound edges, loop membership, or truncated brief fields.
	const withInbound = fixture(t, { collaboration_mode: "independent", inbound_edges: ["a0-prev"], predecessor: "a0-prev" });
	await withInbound.start();
	assert.ok(withInbound.active.includes("bootstrap_read_input"));
	assert.equal(withInbound.active.includes("coms_send"), false);

	const withLoop = fixture(t, {
		version: 5,
		collaboration_mode: "independent",
		review_plan: {
			max_total_attempts: 4, max_total_attempts_source: "built-in", node_count: 2,
			loops: [{ reviewer: "a2-rev", target: "a1-first", members: ["a1-first", "a2-rev"], field: "verdict", approve: "approve", reject: "changes_requested", max_revisions: 1, on_exhausted: "needs_attention" }],
		},
	});
	await withLoop.start();
	assert.ok(withLoop.active.includes("bootstrap_read_input"));

	const withTruncated = fixture(t, { collaboration_mode: "independent", task: "x".repeat(3000) });
	await withTruncated.start();
	assert.ok(withTruncated.active.includes("bootstrap_read_input"));

	// 5. direction_conflict schema is gated on factory_managed + intervention.
	const nonInterventionProps = isoRoot.tools.get("bootstrap_complete").parameters.args[0];
	assert.equal("direction_conflict" in nonInterventionProps, false);
	const withIntervention = fixture(t, {
		collaboration_mode: "independent",
		factory_managed: {
			version: 1,
			factory_id: "fac-1",
			factory_name: "demo",
			input_id: "in-1",
			attempt_id: "att-1",
			request_id: "req-1",
			bound_version: "v1",
			canonical_checkout: isoRoot.root,
			checkout_key: "dev:1:ino:1",
			state_db_path: join(isoRoot.root, "state.db"),
			coord_db_path: join(isoRoot.root, "coord.db"),
		},
		intervention: { choices: [{ choice_id: "ok", label: "OK" }] },
	});
	await withIntervention.start();
	const interventionProps = withIntervention.tools.get("bootstrap_complete").parameters.args[0];
	assert.equal("direction_conflict" in interventionProps, true);
	assert.ok(withIntervention.active.includes("bootstrap_request_direction"));
});

test("bootstrap_complete accepts omitted detail, normalizes it to empty string, trims description, and delivers independent handoffs via Unix Coms when coms_send is inactive", async t => {
	// 1. Omitted detail passes tool_call guard and persists as "".
	const f = fixture(t, { collaboration_mode: "independent" });
	await f.start();
	await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	const completeDef = f.tools.get("bootstrap_complete");
	assert.equal(completeDef.parameters.args[0].detail.kind, "Optional");
	assert.match(completeDef.description, /queued.*not accepted.*successor/i);
	assert.ok(completeDef.description.length <= 240, `description too long: ${completeDef.description.length}`);

	const guard = await f.hooks.get("tool_call")!({
		toolName: "bootstrap_complete",
		input: { status: "success", summary: "No detail needed" },
	});
	assert.equal(guard, undefined);
	const done = await f.tools.get("bootstrap_complete").execute("id", { status: "success", summary: "No detail needed" }, undefined, undefined, f.context);
	assert.equal(done.isError, undefined, done.content?.[0]?.text);
	const saved = readJson<WorkerCompletion>(resultPath(f.root, f.config.instance_id));
	assert.equal(saved.result.detail, "");
	assert.equal(saved.result.summary, "No detail needed");

	// 2. When ctx.tools excludes coms_send (simulating real Pi in independent mode), internal handoff uses direct Unix-socket Coms delivery.
	const fChain = fixture(t, {
		collaboration_mode: "independent",
		topology: "chain",
		successor: "a2-second",
		handoff_protocol: 1,
	});
	const destSock = join(fChain.root, "dest.sock");
	const received: any[] = [];
	const server = createServer(sock => {
		let buf = "";
		sock.on("data", chunk => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				const env = JSON.parse(buf.slice(0, nl));
				received.push(env);
				sock.end(JSON.stringify({ type: "ack", msg_id: env.msg_id }) + "\n");
			}
		});
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(destSock, () => resolve()); });
	t.after(() => server.close());
	atomicJson(taskInputPath(fChain.root, "a2-second"), buildTaskInputRecord({
		identity: { run_id: fChain.config.task_id, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
		brief: { task: "Do assigned work" },
		assignment: { sub_task: "Second task" },
		roster: [{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Do assigned work" }, { instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Second task" }],
	}));
	atomicJson(readyPath(fChain.root, "a2-second"), {
		task_id: fChain.config.task_id, token: fChain.config.token, instance_id: "a2-second",
		session_id: "sess-second", endpoint: destSock,
	});
	await fChain.start();
	const inactiveToolsCtx = {
		...fChain.context,
		tools: [{ name: "read" }, { name: "bootstrap_complete" }],
		executeTool: async () => { throw new Error("inactive coms_send must not be called through executeTool"); },
	};
	const handoffRes = await fChain.tools.get("bootstrap_complete").execute("id", { status: "success", summary: "Unix handoff" }, undefined, undefined, inactiveToolsCtx);
	assert.equal(handoffRes.isError, undefined, handoffRes.content?.[0]?.text);
	assert.equal(received.length, 1);
	assert.equal(received[0].type, "prompt");
	assert.equal(received[0].sender_session, "own-session");
	assert.match(received[0].prompt, /Predecessor result/);
	assert.equal(readJson<WorkerCompletion>(resultPath(fChain.root, fChain.config.instance_id)).delivery, "sent");

	// 3. When Unix-socket delivery hits coms: unreachable:, independent mode still invokes pane fallback cleanly.
	let paneWakeCalls = 0;
	const fFallbackRoot = mkdtempSync(join(tmpdir(), "bootstrap-worker-fallback-"));
	t.after(() => rmSync(fFallbackRoot, { recursive: true, force: true }));
	const fbConfig: WorkerConfig = {
		version: 2, task_id: "fb-1", token: "fb-tok", session_dir: fFallbackRoot, project_cwd: fFallbackRoot,
		coms_dir: join(fFallbackRoot, "coms"), coms_project: "boot-fb-1", instance_id: "a1-first", node_id: "first",
		persona_name: "first", attempt_id: "a1-first.1", persona: "P", tools: ["read"], sub_task: "Work",
		topology: "chain", collaboration_mode: "independent", successor: "a2-second", handoff_protocol: 1,
		startup_message: "bootstrap-start:fb-tok:a1-first", ready_timeout_ms: 1000,
	};
	const fbCfgPath = join(fFallbackRoot, "a1-first.config.json");
	atomicJson(fbCfgPath, fbConfig);
	mkdirSync(join(fbConfig.coms_dir, "projects", fbConfig.coms_project, "agents"), { recursive: true });
	atomicJson(join(fbConfig.coms_dir, "projects", fbConfig.coms_project, "agents", "a1-first.json"), {
		pid: process.pid, name: "a1-first", session_id: "fb-own", endpoint: "/fake/sock", model: "model",
	});
	atomicJson(join(fFallbackRoot, "release.json"), { task_id: fbConfig.task_id, token: fbConfig.token });
	atomicJson(taskInputPath(fFallbackRoot, "a2-second"), buildTaskInputRecord({
		identity: { run_id: fbConfig.task_id, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
		brief: { task: "Work" }, assignment: { sub_task: "Next" },
		roster: [{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Work" }, { instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Next" }],
	}));
	atomicJson(readyPath(fFallbackRoot, "a2-second"), {
		task_id: fbConfig.task_id, token: fbConfig.token, instance_id: "a2-second",
		session_id: "sess-second", endpoint: join(fFallbackRoot, "missing.sock"),
	});
	const fbHooks = new Map<string, Function>();
	const fbTools = new Map<string, any>();
	const fbCtx = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} }, shutdown: () => {}, abort: () => {},
		tools: [{ name: "read" }, { name: "bootstrap_complete" }],
		executeTool: async () => { throw new Error("inactive coms_send must not be called"); },
	};
	registerWorker({
		registerFlag: () => {}, getFlag: (name: string) => name === "bootstrap-worker-config" ? fbCfgPath : undefined,
		registerCommand: () => {},
		on: (name: string, fn: Function) => fbHooks.set(name, (event: unknown, ctx = fbCtx) => fn(event, ctx)),
		registerTool: (tool: any) => fbTools.set(tool.name, tool),
		getActiveTools: () => ["read", "coms_send"],
		getAllTools: () => [{ name: "read" }, { name: "coms_send" }, { name: "bootstrap_complete" }, { name: "bootstrap_read_input" }, { name: "bootstrap_verify" }],
		setActiveTools: () => {},
	} as any, {
		tryPaneWake: async req => {
			paneWakeCalls++;
			return { outcome: "sent", handoff_id: req.handoffId, line: `[BOOTSTRAP_WAKE handoff=${req.handoffId}]` };
		},
	});
	await fbHooks.get("session_start")!({}, fbCtx);
	await fbHooks.get("before_agent_start")!({ systemPrompt: "BASE" }, fbCtx);
	const fbRes = await fbTools.get("bootstrap_complete").execute("id", { status: "success", summary: "Fallback ok" }, undefined, undefined, fbCtx);
	assert.equal(fbRes.isError, undefined, fbRes.content?.[0]?.text);
	assert.equal(paneWakeCalls, 1);
	assert.equal(fbRes.details.transport, "pane_fallback");
});

test("worker falls through to sendViaUnixComs without ctx.tools when executeTool reports unknown/inactive tool, trims direction_conflict without detail, and notes saved result kept on retry", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-compat-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const destSock = join(root, "dest.sock");
	const received: any[] = [];
	const server = createServer(sock => {
		let buf = "";
		sock.on("data", chunk => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl >= 0) {
				const env = JSON.parse(buf.slice(0, nl));
				received.push(env);
				sock.end(JSON.stringify({ type: "ack", msg_id: env.msg_id }) + "\n");
			}
		});
	});
	await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(destSock, () => resolve()); });
	t.after(() => server.close());

	const cfg: WorkerConfig = {
		version: 2, task_id: "compat-1", token: "tok", session_dir: root, project_cwd: root,
		coms_dir: join(root, "coms"), coms_project: "boot-compat-1", instance_id: "a1-first", node_id: "first",
		persona_name: "first", attempt_id: "a1-first.1", persona: "P", tools: ["read"], sub_task: "Work",
		topology: "chain", collaboration_mode: "independent", successor: "a2-second", handoff_protocol: 1,
		startup_message: "bootstrap-start:tok:a1-first", ready_timeout_ms: 1000,
	};
	const cfgPath = join(root, "a1-first.config.json");
	atomicJson(cfgPath, cfg);
	mkdirSync(join(cfg.coms_dir, "projects", cfg.coms_project, "agents"), { recursive: true });
	atomicJson(join(cfg.coms_dir, "projects", cfg.coms_project, "agents", "a1-first.json"), {
		pid: process.pid, name: "a1-first", session_id: "own-sess", endpoint: "/fake/sock", model: "model",
	});
	atomicJson(join(root, "release.json"), { task_id: cfg.task_id, token: cfg.token });
	atomicJson(taskInputPath(root, "a2-second"), buildTaskInputRecord({
		identity: { run_id: cfg.task_id, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
		brief: { task: "Work" }, assignment: { sub_task: "Next" },
		roster: [{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Work" }, { instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Next" }],
	}));
	atomicJson(readyPath(root, "a2-second"), {
		task_id: cfg.task_id, token: cfg.token, instance_id: "a2-second",
		session_id: "sess-second", endpoint: destSock,
	});
	const hooks = new Map<string, Function>();
	const tools = new Map<string, any>();
	const legacyCtx = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} }, shutdown: () => {}, abort: () => {},
		// No ctx.tools property (older Pi), and executeTool rejects inactive coms_send.
		executeTool: async () => ({ isError: true, content: [{ type: "text", text: "Unknown tool: coms_send" }] }),
	};
	registerWorker({
		registerFlag: () => {}, getFlag: (name: string) => name === "bootstrap-worker-config" ? cfgPath : undefined,
		registerCommand: () => {},
		on: (name: string, fn: Function) => hooks.set(name, (event: unknown, ctx = legacyCtx) => fn(event, ctx)),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		getActiveTools: () => ["read", "coms_send"],
		getAllTools: () => [{ name: "read" }, { name: "coms_send" }, { name: "bootstrap_complete" }, { name: "bootstrap_read_input" }, { name: "bootstrap_verify" }],
		setActiveTools: () => {},
	} as any);
	const completeDesc = tools.get("bootstrap_complete").description as string;
	assert.match(completeDesc, /saved result is kept/i);

	await hooks.get("session_start")!({}, legacyCtx);
	await hooks.get("before_agent_start")!({ systemPrompt: "BASE" }, legacyCtx);
	const res = await tools.get("bootstrap_complete").execute("id", { status: "success", summary: "Compat handoff" }, undefined, undefined, legacyCtx);
	assert.equal(res.isError, undefined, res.content?.[0]?.text);
	assert.equal(received.length, 1);

	// Pi's exact unknown/not-found strings fall through, whereas a wrapped delivery error must NOT fall through to direct sendViaUnixComs.
	for (const exactNotFound of ['Tool coms_send not found', 'Tool "coms_send" not found', "Error: Tool 'coms_send' not found"]) {
		const subRoot = mkdtempSync(join(tmpdir(), "bootstrap-worker-exact-"));
		t.after(() => rmSync(subRoot, { recursive: true, force: true }));
		let directCalls = 0;
		const subSock = join(subRoot, "dest.sock");
		const subSrv = createServer(sock => {
			let b = "";
			sock.on("data", chunk => {
				b += chunk.toString("utf8");
				const n = b.indexOf("\n");
				if (n >= 0) { directCalls++; sock.end(JSON.stringify({ type: "ack", msg_id: JSON.parse(b.slice(0, n)).msg_id }) + "\n"); }
			});
		});
		await new Promise<void>((resolve, reject) => { subSrv.once("error", reject); subSrv.listen(subSock, () => resolve()); });
		t.after(() => subSrv.close());
		const scfg: WorkerConfig = { ...cfg, task_id: "compat-2", session_dir: subRoot };
		const scfgPath = join(subRoot, "a1-first.config.json");
		atomicJson(scfgPath, scfg);
		atomicJson(join(subRoot, "release.json"), { task_id: scfg.task_id, token: scfg.token });
		atomicJson(taskInputPath(subRoot, "a2-second"), buildTaskInputRecord({
			identity: { run_id: scfg.task_id, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
			brief: { task: "Work" }, assignment: { sub_task: "Next" },
			roster: [{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Work" }, { instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Next" }],
		}));
		atomicJson(readyPath(subRoot, "a2-second"), { task_id: scfg.task_id, token: scfg.token, instance_id: "a2-second", session_id: "sess-second", endpoint: subSock });
		const sh = new Map<string, Function>();
		const st = new Map<string, any>();
		const sctx = { ...legacyCtx, executeTool: async () => ({ isError: true, content: [{ type: "text", text: exactNotFound }] }) };
		registerWorker({
			registerFlag: () => {}, getFlag: (name: string) => name === "bootstrap-worker-config" ? scfgPath : undefined,
			registerCommand: () => {}, on: (name: string, fn: Function) => sh.set(name, (ev: unknown, ctx = sctx) => fn(ev, ctx)),
			registerTool: (tool: any) => st.set(tool.name, tool), getActiveTools: () => ["read", "coms_send"],
			getAllTools: () => [{ name: "read" }, { name: "coms_send" }, { name: "bootstrap_complete" }, { name: "bootstrap_read_input" }, { name: "bootstrap_verify" }], setActiveTools: () => {},
		} as any);
		await sh.get("session_start")!({}, sctx);
		await sh.get("before_agent_start")!({ systemPrompt: "BASE" }, sctx);
		const sres = await st.get("bootstrap_complete").execute("id", { status: "success", summary: "Fallback ok" }, undefined, undefined, sctx);
		assert.equal(sres.isError, undefined, sres.content?.[0]?.text);
		assert.equal(directCalls, 1, `exact string ${exactNotFound} must fall through to sendViaUnixComs`);
	}

	// Negative test: wrapped "Tool coms_send failed: coms: delivery unknown: ..." must NOT trigger direct sendViaUnixComs.
	{
		const negRoot = mkdtempSync(join(tmpdir(), "bootstrap-worker-neg-"));
		t.after(() => rmSync(negRoot, { recursive: true, force: true }));
		let directCalls = 0;
		const negSock = join(negRoot, "dest.sock");
		const negSrv = createServer(sock => {
			sock.on("data", () => { directCalls++; sock.end(JSON.stringify({ type: "ack" }) + "\n"); });
		});
		await new Promise<void>((resolve, reject) => { negSrv.once("error", reject); negSrv.listen(negSock, () => resolve()); });
		t.after(() => negSrv.close());
		const ncfg: WorkerConfig = { ...cfg, task_id: "compat-neg", session_dir: negRoot };
		const ncfgPath = join(negRoot, "a1-first.config.json");
		atomicJson(ncfgPath, ncfg);
		atomicJson(join(negRoot, "release.json"), { task_id: ncfg.task_id, token: ncfg.token });
		atomicJson(taskInputPath(negRoot, "a2-second"), buildTaskInputRecord({
			identity: { run_id: ncfg.task_id, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
			brief: { task: "Work" }, assignment: { sub_task: "Next" },
			roster: [{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "Work" }, { instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Next" }],
		}));
		atomicJson(readyPath(negRoot, "a2-second"), { task_id: ncfg.task_id, token: ncfg.token, instance_id: "a2-second", session_id: "sess-second", endpoint: negSock });
		const nh = new Map<string, Function>();
		const nt = new Map<string, any>();
		const nctx = { ...legacyCtx, executeTool: async () => ({ isError: true, content: [{ type: "text", text: "Tool coms_send failed: coms: delivery unknown: connection reset" }] }) };
		registerWorker({
			registerFlag: () => {}, getFlag: (name: string) => name === "bootstrap-worker-config" ? ncfgPath : undefined,
			registerCommand: () => {}, on: (name: string, fn: Function) => nh.set(name, (ev: unknown, ctx = nctx) => fn(ev, ctx)),
			registerTool: (tool: any) => nt.set(tool.name, tool), getActiveTools: () => ["read", "coms_send"],
			getAllTools: () => [{ name: "read" }, { name: "coms_send" }, { name: "bootstrap_complete" }, { name: "bootstrap_read_input" }, { name: "bootstrap_verify" }], setActiveTools: () => {},
		} as any);
		await nh.get("session_start")!({}, nctx);
		await nh.get("before_agent_start")!({ systemPrompt: "BASE" }, nctx);
		await nt.get("bootstrap_complete").execute("id", { status: "success", summary: "Delivery unknown must not fall through" }, undefined, undefined, nctx);
		assert.equal(directCalls, 0, '"Tool coms_send failed: coms: delivery unknown: ..." must NOT fall through to sendViaUnixComs');
	}
});

test("pre-release offer admission handles both agent_settled orderings, pane wakes, exactly-once claims, invalid offers, and abort/cancel", async t => {
	const setupFollowerWithOffer = (opts: {
		taskId?: string;
		offerTaskId?: string;
		offerAttemptId?: string;
		tamperOfferDigest?: boolean;
		writeReleaseInitially?: boolean;
		holdRelease?: Promise<void>;
	} = {}) => {
		const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-prerelease-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const taskId = opts.taskId ?? "pre-rel-run";
		const roster = [
			{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "First" },
			{ instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Second" },
		];
		const firstCfg: WorkerConfig = {
			version: 3, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
			coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`, instance_id: "a1-first", node_id: "first", persona_name: "first", attempt_id: "a1-first.1",
			persona: "First", tools: [], sub_task: "First", topology: "graph", outbound_edges: ["a2-second"], handoff_protocol: 1, roster,
			startup_message: `bootstrap-start:token:a1-first`, ready_timeout_ms: 2000,
		};
		const secondCfg: WorkerConfig = {
			version: 3, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
			coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`, instance_id: "a2-second", node_id: "second", persona_name: "second", attempt_id: "a2-second.1",
			persona: "Second", tools: ["read"], sub_task: "Second", topology: "graph", inbound_edges: ["a1-first"], predecessor: "a1-first", dependency_policy: "require_success", handoff_protocol: 1, roster,
			startup_message: `bootstrap-start:token:a2-second`, ready_timeout_ms: 2000,
		};
		const secondCfgPath = join(root, "a2-second.config.json");
		atomicJson(secondCfgPath, secondCfg);
		const regDir = join(secondCfg.coms_dir, "projects", secondCfg.coms_project, "agents");
		mkdirSync(regDir, { recursive: true });
		atomicJson(join(regDir, "a2-second.json"), { pid: process.pid, name: "a2-second", session_id: "own-second", endpoint: "/fake/second", model: "provider/model" });
		atomicJson(readyPath(root, "a1-first"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-first", pid: process.pid, name: "a1-first", session_id: "sess-first", endpoint: "/fake/first", model: "(none)" });
		atomicJson(taskInputPath(root, "a2-second"), buildTaskInputRecord({
			identity: { run_id: taskId, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
			brief: { task: "Pre-release test" }, assignment: { sub_task: "Second" }, roster,
		}));
		const firstResPath = resultPath(root, "a1-first");
		const firstComp = completionRecord(firstCfg, { status: "success", summary: "First ok", detail: "Output" }, "sent", new Date().toISOString());
		atomicJson(firstResPath, firstComp);
		let offer = offerHandoff(firstCfg, firstComp, firstResPath, undefined, undefined, "a2-second", "a1-first");
		offer = markHandoffQueued(firstCfg, offer, undefined, "a1-first");
		if (opts.offerTaskId || opts.offerAttemptId || opts.tamperOfferDigest) {
			atomicJson(handoffOfferPath(root, "a2-second", "a1-first"), {
				...offer,
				...(opts.offerTaskId ? { run_id: opts.offerTaskId } : {}),
				...(opts.offerAttemptId ? { destination: { ...offer.destination, attempt_id: opts.offerAttemptId } } : {}),
				...(opts.tamperOfferDigest ? { input_digest: "0".repeat(64) } : {}),
			});
		}
		if (opts.writeReleaseInitially) atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });

		const hooks = new Map<string, Function>();
		const tools = new Map<string, any>();
		let active = ["read", "coms_send", "bootstrap_generate"];
		let aborts = 0;
		let shutdowns = 0;
		const followUps: any[] = [];
		const ctx = {
			model: { provider: "provider", id: "model" },
			ui: { notify: () => {} },
			shutdown: () => { shutdowns++; },
			abort: () => { aborts++; },
			executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
		};
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? secondCfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			sendMessage: (msg: unknown) => followUps.push(msg),
			getActiveTools: () => active,
			getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any, { holdRelease: opts.holdRelease });
		t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });
		const waitReady = async () => {
			const deadline = Date.now() + 2000;
			while (!existsSync(readyPath(root, "a2-second"))) {
				assert.equal(shutdowns, 0, "worker shut down before ready.json");
				assert.ok(Date.now() < deadline, "timed out waiting for ready.json");
				await delay(10);
			}
		};
		return { root, secondCfg, offer, hooks, tools, ctx, followUps, waitReady, get aborts() { return aborts; }, get shutdowns() { return shutdowns; } };
	};

	// 1a. Ordering A: pre-release coms-inbound aborts & agent_settled fires BEFORE released = true
	{
		let rel!: () => void;
		const gate = new Promise<void>(r => { rel = r; });
		const f = setupFollowerWithOffer({ holdRelease: gate });
		const startP = f.hooks.get("session_start")!({}, f.ctx);
		await f.waitReady();

		await f.hooks.get("before_agent_start")!({
			systemPrompt: "BASE", messageType: "custom",
			message: { customType: "coms-inbound", details: { sender_session: "sess-first", msg_id: "m1" }, content: `bootstrap-handoff:token:a1-first\nhandoff-id: ${f.offer.handoff_id}` },
		});
		assert.equal(f.aborts, 1);
		assert.equal(existsSync(handoffClaimPath(f.root, "a2-second", "a1-first")), false);
		await f.hooks.get("agent_settled")!({ aborted: true }, f.ctx);
		assert.equal(f.followUps.length, 0);

		atomicJson(join(f.root, "release.json"), { task_id: f.secondCfg.task_id, token: "token" });
		rel();
		await startP;
		assert.equal(f.followUps.length, 1, "release scan must dispatch offer after pre-release abort settled");
		const admitted = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: f.followUps.shift() });
		assert.ok(admitted?.systemPrompt, "worker must admit turn");
		assert.equal(existsSync(handoffClaimPath(f.root, "a2-second", "a1-first")), true);
		const firstAcceptedAt = readJson<{ accepted_at: string }>(handoffClaimPath(f.root, "a2-second", "a1-first")).accepted_at;

		// Duplicate notification after release does not double-claim or re-admit
		await f.hooks.get("before_agent_start")!({
			systemPrompt: "BASE", messageType: "custom",
			message: { customType: "coms-inbound", details: { sender_session: "sess-first", msg_id: "m-dup" }, content: `bootstrap-handoff:token:a1-first\nhandoff-id: ${f.offer.handoff_id}` },
		});
		assert.equal(readJson<{ accepted_at: string }>(handoffClaimPath(f.root, "a2-second", "a1-first")).accepted_at, firstAcceptedAt);
	}

	// 1b. Ordering B: released = true flips BETWEEN before_agent_start (ctx.abort) and agent_settled
	{
		let rel!: () => void;
		const gate = new Promise<void>(r => { rel = r; });
		const f = setupFollowerWithOffer({ holdRelease: gate });
		const startP = f.hooks.get("session_start")!({}, f.ctx);
		await f.waitReady();

		await f.hooks.get("before_agent_start")!({
			systemPrompt: "BASE", messageType: "custom",
			message: { customType: "coms-inbound", details: { sender_session: "sess-first", msg_id: "m1" }, content: `bootstrap-handoff:token:a1-first\nhandoff-id: ${f.offer.handoff_id}` },
		});
		assert.equal(f.aborts, 1);

		atomicJson(join(f.root, "release.json"), { task_id: f.secondCfg.task_id, token: "token" });
		rel();
		await startP;
		assert.equal(f.followUps.length, 0, "must wait for agent_settled before dispatching while pre-release abort is in flight");
		await f.hooks.get("agent_settled")!({ aborted: true }, f.ctx);
		assert.equal(f.followUps.length, 1, "agent_settled must dispatch once abort teardown completes");
		const admitted = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: f.followUps.shift() });
		assert.ok(admitted?.systemPrompt);
		assert.equal(existsSync(handoffClaimPath(f.root, "a2-second", "a1-first")), true);
	}

	// 2. Pre-release pane wake-ups (bare and <hc>-wrapped) dropped in input before release are recovered from durable offer
	for (const wrapped of [false, true]) {
		let rel!: () => void;
		const gate = new Promise<void>(r => { rel = r; });
		const f = setupFollowerWithOffer({ holdRelease: gate });
		const startP = f.hooks.get("session_start")!({}, f.ctx);
		await f.waitReady();
		const wakeLine = formatPaneWakeLine(f.offer.handoff_id);
		const inputText = wrapped ? `<hc from="t1">${wakeLine}</hc>` : wakeLine;
		const res = await f.hooks.get("input")!({ text: inputText });
		assert.deepEqual(res, { action: "handled" });
		assert.equal(f.followUps.length, 0);

		atomicJson(join(f.root, "release.json"), { task_id: f.secondCfg.task_id, token: "token" });
		rel();
		await startP;
		assert.equal(f.followUps.length, 1);
		const admitted = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: f.followUps.shift() });
		assert.ok(admitted?.systemPrompt);
		assert.equal(existsSync(handoffClaimPath(f.root, "a2-second", "a1-first")), true);
	}

	// 3. Invalid pre-release offers (wrong run, wrong attempt, tampered digest) are still refused without claim
	for (const badCase of [
		{ label: "wrong run", opts: { offerTaskId: "other-run" }, expectedKind: "run", expectsDispatch: false },
		{ label: "wrong attempt", opts: { offerAttemptId: "a2-second.2" }, expectedKind: "attempt", expectsDispatch: false },
		{ label: "tampered digest", opts: { tamperOfferDigest: true }, expectedKind: "input", expectsDispatch: true },
	] as const) {
		let rel!: () => void;
		const gate = new Promise<void>(r => { rel = r; });
		const f = setupFollowerWithOffer({ ...badCase.opts, holdRelease: gate });
		const startP = f.hooks.get("session_start")!({}, f.ctx);
		await f.waitReady();
		atomicJson(join(f.root, "release.json"), { task_id: f.secondCfg.task_id, token: "token" });
		rel();
		await startP;
		if (badCase.expectsDispatch) {
			assert.equal(f.followUps.length, 1, badCase.label);
			await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: f.followUps.shift() });
		} else {
			assert.equal(f.followUps.length, 0, badCase.label);
		}
		assert.equal(existsSync(handoffClaimPath(f.root, "a2-second", "a1-first")), false, badCase.label);
		const rejections = readJson<{ rejections: Array<{ kind: string }> }>(handoffRejectionsPath(f.root, "a2-second", "a1-first"));
		assert.equal(rejections.rejections[0]?.kind, badCase.expectedKind, badCase.label);
	}

	// 4. Pre-release abort.json / pre-release cancel never admits pre-release offer
	for (const mode of ["abort", "cancel"] as const) {
		let rel!: () => void;
		const gate = new Promise<void>(r => { rel = r; });
		const f = setupFollowerWithOffer({ holdRelease: gate });
		const startP = f.hooks.get("session_start")!({}, f.ctx);
		await f.waitReady();
		if (mode === "abort") {
			atomicJson(join(f.root, "abort.json"), { task_id: f.secondCfg.task_id, token: "token" });
			rel();
			await startP;
			assert.equal(f.shutdowns, 1);
			assert.match(readJson<{ error: string }>(join(f.root, "a2-second.error.json")).error, /Dispatcher aborted/);
		} else {
			writeCancelRecord(f.root, {
				identity: { run_id: f.secondCfg.task_id, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
				scope: "node", reason: "Cancelled pre-release", requestedAt: new Date().toISOString(), graceMs: 1000,
			});
			rel();
			await startP;
		}
		assert.equal(f.followUps.length, 0);
		assert.equal(existsSync(handoffClaimPath(f.root, "a2-second", "a1-first")), false);
	}
});

test("predecessorTimer settles blocked promptly on a failed predecessor with delivery='sent' and no claim", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = follower(t, { dependency_wait_timeout_ms: 60_000 }, { status: "failure", delivery: "sent" });
	await f.start();
	t.mock.timers.tick(1000);
	const record = f.disposition();
	assert.equal(record.state, "blocked");
	assert.deepEqual(record.causes.map(c => [c.node_id, c.state]), [["a1-first", "failed"]]);
	assert.equal(f.shutdowns, 1);
});

test("worker claims pre-existing unclaimed offer when release.json is already present on first check and fails closed on corrupt join offer", async t => {
	// 1. release.json already present on first check + offer already on disk (no holdRelease) -> worker starts, scans, claims, and runs
	for (const mode of ["fresh", "restart"] as const) {
		const root = mkdtempSync(join(tmpdir(), `bootstrap-worker-already-rel-${mode}-`));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const taskId = `already-rel-${mode}`;
		const roster = [
			{ instance_id: "a1-first", node_id: "first", persona_name: "first", sub_task: "First" },
			{ instance_id: "a2-second", node_id: "second", persona_name: "second", sub_task: "Second" },
		];
		const firstCfg: WorkerConfig = {
			version: 3, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
			coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`, instance_id: "a1-first", node_id: "first", persona_name: "first", attempt_id: "a1-first.1",
			persona: "First", tools: [], sub_task: "First", topology: "graph", outbound_edges: ["a2-second"], handoff_protocol: 1, roster,
			startup_message: "bootstrap-start:token:a1-first", ready_timeout_ms: 2000,
		};
		const secondCfg: WorkerConfig = {
			version: 3, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
			coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`, instance_id: "a2-second", node_id: "second", persona_name: "second", attempt_id: "a2-second.1",
			persona: "Second", tools: ["read"], sub_task: "Second", topology: "graph", inbound_edges: ["a1-first"], predecessor: "a1-first", dependency_policy: "require_success", handoff_protocol: 1, roster,
			startup_message: "bootstrap-start:token:a2-second", ready_timeout_ms: 2000,
		};
		const secondCfgPath = join(root, "a2-second.config.json");
		atomicJson(secondCfgPath, secondCfg);
		const regDir = join(secondCfg.coms_dir, "projects", secondCfg.coms_project, "agents");
		mkdirSync(regDir, { recursive: true });
		atomicJson(join(regDir, "a2-second.json"), { pid: process.pid, name: "a2-second", session_id: "own-second", endpoint: "/fake/second", model: "provider/model" });
		atomicJson(readyPath(root, "a1-first"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-first", pid: process.pid, name: "a1-first", session_id: "sess-first", endpoint: "/fake/first", model: "(none)" });
		if (mode === "restart") {
			atomicJson(readyPath(root, "a2-second"), { version: 1, task_id: taskId, token: "token", instance_id: "a2-second", pid: 999999, name: "a2-second", session_id: "old-second", endpoint: "/fake/second", model: "provider/model" });
		}
		atomicJson(taskInputPath(root, "a2-second"), buildTaskInputRecord({
			identity: { run_id: taskId, node_id: "second", persona_name: "second", attempt_id: "a2-second.1", instance_id: "a2-second" },
			brief: { task: "Already released" }, assignment: { sub_task: "Second" }, roster,
		}));
		const firstResPath = resultPath(root, "a1-first");
		const firstComp = completionRecord(firstCfg, { status: "success", summary: "First ok", detail: "Output" }, "sent", new Date().toISOString());
		atomicJson(firstResPath, firstComp);
		const offer = offerHandoff(firstCfg, firstComp, firstResPath, undefined, undefined, "a2-second", "a1-first");
		markHandoffQueued(firstCfg, offer, undefined, "a1-first");
		atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });

		const hooks = new Map<string, Function>();
		const followUps: any[] = [];
		const notifications: Array<{ msg: string; level?: string }> = [];
		let active = ["read", "coms_send", "bootstrap_generate"];
		const ctx = {
			model: { provider: "provider", id: "model" },
			ui: { notify: (msg: string, level?: string) => notifications.push({ msg, level }) },
			shutdown: () => {},
			abort: () => {},
			executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
		};
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? secondCfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
			registerTool: () => {},
			sendMessage: (msg: unknown) => followUps.push(msg),
			getActiveTools: () => active,
			getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any);
		t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });

		await hooks.get("session_start")!({}, ctx);
		assert.equal(followUps.length, 1, `${mode}: pre-existing offer must be dispatched when release.json is already present`);
		const admitted = await hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: followUps.shift() });
		assert.ok(admitted?.systemPrompt, `${mode}: worker must admit turn`);
		assert.equal(existsSync(handoffClaimPath(root, "a2-second", "a1-first")), true);
		assert.equal(notifications.some(n => n.msg.includes("Pane wake-up refused")), false);
	}

	// 2. Join with holdRelease and a corrupt second offer fails closed without a join claim
	{
		const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-join-corrupt-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const taskId = "join-corrupt-run";
		const roster = [
			{ instance_id: "a1-left", node_id: "left", persona_name: "first", sub_task: "Left" },
			{ instance_id: "a2-right", node_id: "right", persona_name: "first", sub_task: "Right" },
			{ instance_id: "a3-join", node_id: "join", persona_name: "second", sub_task: "Join" },
		];
		const leftCfg: WorkerConfig = {
			version: 4, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
			coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`, instance_id: "a1-left", node_id: "left", persona_name: "first", attempt_id: "a1-left.1",
			persona: "L", tools: [], sub_task: "Left", topology: "graph", outbound_edges: ["a3-join"], handoff_protocol: 1, roster,
			startup_message: "bootstrap-start:token:a1-left", ready_timeout_ms: 2000,
		};
		const rightCfg: WorkerConfig = { ...leftCfg, instance_id: "a2-right", node_id: "right", attempt_id: "a2-right.1", sub_task: "Right" };
		const joinCfg: WorkerConfig = {
			version: 4, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
			coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`, instance_id: "a3-join", node_id: "join", persona_name: "second", attempt_id: "a3-join.1",
			persona: "J", tools: ["read"], sub_task: "Join", topology: "graph", inbound_edges: ["a1-left", "a2-right"], dependency_policy: "require_success", handoff_protocol: 1, roster,
			startup_message: "bootstrap-start:token:a3-join", ready_timeout_ms: 2000,
		};
		const joinCfgPath = join(root, "a3-join.config.json");
		atomicJson(joinCfgPath, joinCfg);
		const regDir = join(joinCfg.coms_dir, "projects", joinCfg.coms_project, "agents");
		mkdirSync(regDir, { recursive: true });
		atomicJson(join(regDir, "a3-join.json"), { pid: process.pid, name: "a3-join", session_id: "own-join", endpoint: "/fake/join", model: "provider/model" });
		atomicJson(readyPath(root, "a1-left"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-left", pid: process.pid, name: "a1-left", session_id: "sess-left", endpoint: "/fake/left", model: "(none)" });
		atomicJson(readyPath(root, "a2-right"), { version: 1, task_id: taskId, token: "token", instance_id: "a2-right", pid: process.pid, name: "a2-right", session_id: "sess-right", endpoint: "/fake/right", model: "(none)" });
		atomicJson(taskInputPath(root, "a3-join"), buildTaskInputRecord({
			identity: { run_id: taskId, node_id: "join", persona_name: "second", attempt_id: "a3-join.1", instance_id: "a3-join" },
			brief: { task: "Join corrupt" }, assignment: { sub_task: "Join" }, roster,
		}));
		const leftComp = completionRecord(leftCfg, { status: "success", summary: "L ok", detail: "L" }, "sent", new Date().toISOString());
		const rightComp = completionRecord(rightCfg, { status: "success", summary: "R ok", detail: "R" }, "sent", new Date().toISOString());
		atomicJson(resultPath(root, "a1-left"), leftComp);
		atomicJson(resultPath(root, "a2-right"), rightComp);
		offerHandoff(leftCfg, leftComp, resultPath(root, "a1-left"), undefined, undefined, "a3-join", "a1-left");
		writeFileSync(handoffOfferPath(root, "a3-join", "a2-right"), "{corrupt-json");

		let rel!: () => void;
		const gate = new Promise<void>(r => { rel = r; });
		const hooks = new Map<string, Function>();
		const followUps: any[] = [];
		let shutdowns = 0;
		let active = ["read", "coms_send", "bootstrap_generate"];
		const ctx = {
			model: { provider: "provider", id: "model" },
			ui: { notify: () => {} },
			shutdown: () => { shutdowns++; },
			abort: () => {},
			executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
		};
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? joinCfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
			registerTool: () => {},
			sendMessage: (msg: unknown) => followUps.push(msg),
			getActiveTools: () => active,
			getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any, { holdRelease: gate });
		t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });

		const startP = hooks.get("session_start")!({}, ctx);
		const deadline = Date.now() + 2000;
		while (!existsSync(readyPath(root, "a3-join")) && Date.now() < deadline) await delay(10);
		atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });
		rel();
		await startP;
		assert.equal(followUps.length, 1);
		await hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: followUps.shift() });
		assert.equal(existsSync(handoffClaimPath(root, "a3-join")), false);
		assert.equal(shutdowns, 1);
		assert.equal(readJson<{ rejections: Array<{ kind: string; severity: string }> }>(handoffRejectionsPath(root, "a3-join", "a2-right")).rejections[0]?.severity, "integrity");
	}
});

test("registered Bootstrap tool definitions shrink without changing parameter schemas", async t => {
	const direct = fixture(t);
	const managed = fixture(t, {
		factory_managed: {
			version: 1, factory_id: "fac-1", factory_name: "demo", input_id: "in-1", attempt_id: "att-1",
			request_id: "req-1", bound_version: "v1", canonical_checkout: direct.root, checkout_key: "dev:1:ino:1",
			state_db_path: join(direct.root, "state.db"), coord_db_path: join(direct.root, "coord.db"),
		},
		intervention: { choices: [{ choice_id: "ok", label: "OK" }] },
	});
	await direct.start();
	await managed.start();

	// Pre-trim baselines: tool name, hash of description-free parameters, serialized tool length.
	const baselines = [
		[direct, "bootstrap_complete", "d89920dafbacb709ff71696ecff1a698faacb781505d69d0e09142286f284758", 1954],
		[managed, "bootstrap_complete", "cbb2f2ff42e5be9b2d2e2e448d2ee9acdeb7ad9db844feef714f6f7bece118d7", 2196], // With direction_conflict.
		[direct, "bootstrap_read_input", "cd9e277e675d7ca37e308a7c6761f079e4f93d6f45dba87dd52067fff82707e8", 1370],
		[direct, "bootstrap_verify", "68e13813bee1671acf693d1f8098510c578e13fde767bcd8bab2fe5ea6d6ba0d", 1391],
		[managed, "bootstrap_request_direction", "0c0a72339e4f322cf1dff183447f55456e5b2f34059bff731a57f83713f621b1", 1179],
	] as const;
	for (const [fixture, name, schemaHash, baselineLength] of baselines) {
		const tool = fixture.tools.get(name);
		assert.ok(tool, `${name} must be registered`);
		const { description, parameters } = tool;
		const schema = JSON.stringify(parameters, (key, value) => key === "description" && typeof value === "string" ? undefined : value);
		assert.equal(createHash("sha256").update(schema).digest("hex"), schemaHash, `${name} parameter schema changed`);
		const length = JSON.stringify({ name, description, parameters }).length;
		assert.ok(length < baselineLength, `${name} serialized length ${length} should be below ${baselineLength}`);
	}
});

test("join context hook filters claimed coms-inbound bootstrap-handoff envelopes while keeping unclaimed and non-handoff messages", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-join-ctx-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const taskId = "join-ctx-task";
	const roster = [
		{ instance_id: "a1-left", node_id: "left", persona_name: "scout", sub_task: "left" },
		{ instance_id: "a2-right", node_id: "right", persona_name: "scout", sub_task: "right" },
		{ instance_id: "a3-join", node_id: "join", persona_name: "joiner", sub_task: "join" },
	];
	const leftCfg: WorkerConfig = {
		version: 4, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
		coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`,
		instance_id: "a1-left", node_id: "left", persona_name: "scout", attempt_id: "a1-left.1",
		persona: "LEFT", tools: ["read"], sub_task: "left", topology: "graph",
		outbound_edges: ["a3-join"], handoff_protocol: 1, roster,
		startup_message: "bootstrap-start:token:a1-left", ready_timeout_ms: 1000,
	};
	const rightCfg: WorkerConfig = { ...leftCfg, instance_id: "a2-right", node_id: "right", attempt_id: "a2-right.1", sub_task: "right", startup_message: "bootstrap-start:token:a2-right" };
	const joinCfg: WorkerConfig = {
		...leftCfg,
		instance_id: "a3-join", node_id: "join", persona_name: "joiner", attempt_id: "a3-join.1",
		persona: "JOIN", sub_task: "join", predecessor: "a1-left", inbound_edges: ["a1-left", "a2-right"], outbound_edges: undefined,
		dependency_policy: "require_success", collaboration_mode: "independent",
		startup_message: "bootstrap-start:token:a3-join",
	};
	const joinCfgPath = join(root, "join-config.json");
	atomicJson(joinCfgPath, joinCfg);
	const registryDir = join(joinCfg.coms_dir, "projects", joinCfg.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	atomicJson(join(registryDir, "a3-join.json"), { pid: process.pid, name: "a3-join", session_id: "join-session", endpoint: "/fake/join", model: "model" });
	atomicJson(readyPath(root, "a1-left"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-left", pid: process.pid, name: "a1-left", session_id: "left-session", endpoint: "/fake/left", model: "(none)" });
	atomicJson(readyPath(root, "a2-right"), { version: 1, task_id: taskId, token: "token", instance_id: "a2-right", pid: process.pid, name: "a2-right", session_id: "right-session", endpoint: "/fake/right", model: "(none)" });
	atomicJson(taskInputPath(root, "a3-join"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "join", persona_name: "joiner", attempt_id: "a3-join.1", instance_id: "a3-join" },
		brief: { task: "Join ctx" }, assignment: { sub_task: "Join" },
		roster,
	}));
	atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });

	const leftComp = completionRecord(leftCfg, { status: "success", summary: "L ok", detail: "L" }, "sent", new Date().toISOString());
	const rightComp = completionRecord(rightCfg, { status: "success", summary: "R ok", detail: "R" }, "sent", new Date().toISOString());
	atomicJson(resultPath(root, "a1-left"), leftComp);
	atomicJson(resultPath(root, "a2-right"), rightComp);
	const leftOffer = offerHandoff(leftCfg, leftComp, resultPath(root, "a1-left"), undefined, undefined, "a3-join", "a1-left");
	const rightOffer = offerHandoff(rightCfg, rightComp, resultPath(root, "a2-right"), undefined, undefined, "a3-join", "a2-right");

	const hooks = new Map<string, Function>();
	let active = ["read", "coms_send", "bootstrap_generate"];
	let aborts = 0;
	let shutdowns = 0;
	const ctx = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} },
		shutdown: () => { shutdowns++; },
		abort: () => { aborts++; },
		executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
	};
	registerWorker({
		registerFlag: () => {},
		getFlag: (name: string) => name === "bootstrap-worker-config" ? joinCfgPath : undefined,
		registerCommand: () => {},
		on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
		registerTool: () => {},
		sendMessage: () => {},
		getActiveTools: () => active,
		getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
		setActiveTools: (names: string[]) => { active = names; },
	} as any, { env: { ...process.env, HOME: root } });
	t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });

	await hooks.get("session_start")!({}, ctx);
	const leftWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a1-left\nhandoff-id: ${leftOffer.handoff_id}\ninput-digest: ${leftOffer.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-left", sender_session: "left-session" },
	};
	const rightWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a2-right\nhandoff-id: ${rightOffer.handoff_id}\ninput-digest: ${rightOffer.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-right", sender_session: "right-session" },
	};
	const unclaimedWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a4-loop\nhandoff-id: unclaimed-handoff-id\ninput-digest: deadbeef\nRun: ${taskId}.`,
		details: { msg_id: "msg-unclaimed", sender_session: "loop-session" },
	};
	const nonHandoffComs = {
		role: "custom",
		customType: "coms-inbound",
		content: "Regular peer note without handoff marker",
		details: { msg_id: "msg-note", sender_session: "peer-session" },
	};
	const steeringMsg = {
		role: "custom",
		customType: "bootstrap-steering-note",
		content: "Operator steering directive",
		details: { note_ids: ["note-1"] },
	};
	const attemptContextMsg = {
		role: "custom",
		customType: "bootstrap-attempt-context",
		content: "Accepted join handoffs...",
	};

	const started = await hooks.get("before_agent_start")!({
		systemPrompt: "BASE",
		messageType: "custom",
		message: rightWake,
	});
	assert.ok(started?.systemPrompt, "join should be admitted");
	assert.ok(active.includes("bootstrap_read_input"), "bootstrap_read_input must stay active when inbound.length > 0");

	const systemHead = { role: "system", content: "LEAD SYSTEM" };
	const systemMid = { role: "system", content: "MID SYSTEM PATCH" };
	const result = await hooks.get("context_with_system")!({
		messages: [systemHead, leftWake, systemMid, rightWake, unclaimedWake, nonHandoffComs, steeringMsg, attemptContextMsg],
	});
	assert.ok(Array.isArray(result?.messages), "context_with_system hook should return filtered messages");
	assert.deepEqual(result.messages, [systemHead, systemMid, unclaimedWake, nonHandoffComs, steeringMsg, attemptContextMsg]);
	assert.equal(await hooks.get("context")!({ messages: [leftWake, rightWake] }), undefined, "context hook must leave messages untouched so Pi does not collapse system messages");
});

test("reloaded loop join rehydrates all claimed handoff ids from durable join claim", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-join-reload-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const taskId = "join-reload-task";
	const roster = [
		{ instance_id: "a1-left", node_id: "left", persona_name: "scout", sub_task: "left" },
		{ instance_id: "a2-right", node_id: "right", persona_name: "scout", sub_task: "right" },
		{ instance_id: "a3-join", node_id: "join", persona_name: "joiner", sub_task: "join" },
	];
	const reviewPlan = {
		max_total_attempts: 6,
		max_total_attempts_source: "built-in" as const,
		node_count: 3,
		loops: [{
			reviewer: "a3-join",
			target: "a1-left",
			members: ["a1-left", "a3-join"],
			field: "verdict",
			approve: "approve",
			reject: "revise",
			max_revisions: 2,
			on_exhausted: "needs_attention" as const,
		}],
	};
	const leftCfg: WorkerConfig = {
		version: 6, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
		coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`,
		instance_id: "a1-left", node_id: "left", persona_name: "scout", attempt_id: "a1-left.1",
		persona: "LEFT", tools: ["read"], sub_task: "left", topology: "graph",
		outbound_edges: ["a3-join"], handoff_protocol: 1, roster, review_plan: reviewPlan,
		startup_message: "bootstrap-start:token:a1-left", ready_timeout_ms: 1000,
	};
	const rightCfg: WorkerConfig = {
		...leftCfg,
		instance_id: "a2-right", node_id: "right", attempt_id: "a2-right.1", sub_task: "right",
		startup_message: "bootstrap-start:token:a2-right",
	};
	const joinCfg: WorkerConfig = {
		...leftCfg,
		instance_id: "a3-join", node_id: "join", persona_name: "joiner", attempt_id: "a3-join.1",
		persona: "JOIN", sub_task: "join", predecessor: "a1-left", predecessor_attempt: 1,
		inbound_edges: ["a1-left", "a2-right"], outbound_edges: ["a1-left"],
		dependency_policy: "require_success", collaboration_mode: "independent",
		output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
		startup_message: "bootstrap-start:token:a3-join",
	};
	const joinCfgPath = join(root, "join-config.json");
	atomicJson(joinCfgPath, joinCfg);
	const registryDir = join(joinCfg.coms_dir, "projects", joinCfg.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	atomicJson(join(registryDir, "a3-join.json"), { pid: process.pid, name: "a3-join", session_id: "join-session", endpoint: "/fake/join", model: "model" });
	atomicJson(readyPath(root, "a1-left"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-left", pid: process.pid, name: "a1-left", session_id: "left-session", endpoint: "/fake/left", model: "(none)" });
	atomicJson(readyPath(root, "a2-right"), { version: 1, task_id: taskId, token: "token", instance_id: "a2-right", pid: process.pid, name: "a2-right", session_id: "right-session", endpoint: "/fake/right", model: "(none)" });
	atomicJson(taskInputPath(root, "a3-join.1"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "join", persona_name: "joiner", attempt_id: "a3-join.1", instance_id: "a3-join" },
		brief: { task: "Join reload" }, assignment: { sub_task: "Join" },
		roster,
	}));
	atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });

	const leftComp = completionRecord(leftCfg, { status: "success", summary: "L ok", detail: "L" }, "sent", new Date().toISOString());
	const rightComp = completionRecord(rightCfg, { status: "success", summary: "R ok", detail: "R" }, "sent", new Date().toISOString());
	atomicJson(resultPath(root, "a1-left.1"), leftComp);
	atomicJson(resultPath(root, "a2-right.1"), rightComp);
	const leftOffer = offerHandoff(leftCfg, leftComp, resultPath(root, "a1-left.1"), undefined, undefined, "a3-join", "a1-left");
	const rightOffer = offerHandoff(rightCfg, rightComp, resultPath(root, "a2-right.1"), undefined, undefined, "a3-join", "a2-right");

	const ctx = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} },
		shutdown: () => {},
		abort: () => {},
		executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
	};
	const boot = async () => {
		const hooks = new Map<string, Function>();
		const tools = new Map<string, any>();
		let active = ["read", "coms_send", "bootstrap_generate"];
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? joinCfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			sendMessage: () => {},
			getActiveTools: () => active,
			getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any, { env: { ...process.env, HOME: root } });
		t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });
		await hooks.get("session_start")!({}, ctx);
		return { hooks, tools };
	};

	const { hooks, tools } = await boot();
	const leftWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a1-left\nhandoff-id: ${leftOffer.handoff_id}\ninput-digest: ${leftOffer.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-left", sender_session: "left-session" },
	};
	const rightWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a2-right\nhandoff-id: ${rightOffer.handoff_id}\ninput-digest: ${rightOffer.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-right", sender_session: "right-session" },
	};
	const unclaimedWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a4-other\nhandoff-id: unclaimed-handoff-id\ninput-digest: deadbeef\nRun: ${taskId}.`,
		details: { msg_id: "msg-unclaimed", sender_session: "other-session" },
	};

	const started = await hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: rightWake });
	const errPath = join(root, "a3-join.1.error.json");
	const rejPath = handoffRejectionsPath(root, "a3-join.1");
	const diag = [
		existsSync(errPath) ? `err=${readFileSync(errPath, "utf8")}` : "",
		existsSync(rejPath) ? `rej=${readFileSync(rejPath, "utf8")}` : "",
		existsSync(join(root, "a3-join.error.json")) ? `ierr=${readFileSync(join(root, "a3-join.error.json"), "utf8")}` : "",
	].filter(Boolean).join(" | ");
	assert.ok(started?.systemPrompt, `loop join should be admitted; ${diag}`);
	// Complete attempt 1 with an undelivered revise so reload re-admits the loop join from durable state.
	const done = await tools.get("bootstrap_complete").execute("call-1", { status: "success", summary: "Needs fix", outputs: { verdict: "revise" } }, undefined, undefined, ctx);
	assert.equal(done?.isError, true, "revise fan-out should fail without predecessor task input");
	await hooks.get("session_shutdown")!({ reason: "reload" }, ctx);

	const reloaded = await boot();
	const reloadedResult = await reloaded.hooks.get("context_with_system")!({ messages: [leftWake, rightWake, unclaimedWake] });
	assert.deepEqual(reloadedResult?.messages, [unclaimedWake], "reloaded loop join must rehydrate and filter both claimed join handoff ids while preserving unclaimed messages");
});

test("context hook filters empty zero-usage aborted assistant placeholders while preserving normal turns", async t => {
	const f = fixture(t);
	await f.start();
	const started = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.ok(started?.systemPrompt, "worker should be admitted");

	const emptyAborted = {
		role: "assistant",
		content: [],
		stopReason: "aborted",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
	};
	const emptyTextAborted = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		stopReason: "aborted",
	};
	const nonEmptyAborted = {
		role: "assistant",
		content: [{ type: "text", text: "partial response" }],
		stopReason: "aborted",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
	};
	const billedAborted = {
		role: "assistant",
		content: [],
		stopReason: "aborted",
		usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
	};
	const normalAssistant = {
		role: "assistant",
		content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "README.md" } }],
		stopReason: "toolUse",
		usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
	};
	const emptyStopped = {
		role: "assistant",
		content: [],
		stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
	};

	const preAdmissionAborted = {
		role: "assistant",
		content: [],
		stopReason: "aborted",
		timestamp: Date.now() - 10_000,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
	};
	const postAdmissionAborted = {
		role: "assistant",
		content: [],
		stopReason: "aborted",
		timestamp: Date.now() + 10_000,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
	};

	const result = await f.hooks.get("context_with_system")!({
		messages: [emptyAborted, emptyTextAborted, preAdmissionAborted, postAdmissionAborted, nonEmptyAborted, billedAborted, normalAssistant, emptyStopped],
	});
	assert.ok(Array.isArray(result?.messages), "context_with_system hook should return filtered messages");
	assert.deepEqual(result.messages, [postAdmissionAborted, nonEmptyAborted, billedAborted, normalAssistant, emptyStopped]);
});

test("firstAdmittedAt stays immutable across human waits, revisions, and reloads so post-admission aborts stay preserved", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-first-admit-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const taskId = "first-admit-task";
	const roster = [
		{ instance_id: "a1-pred", node_id: "pred", persona_name: "scout", sub_task: "pred" },
		{ instance_id: "a2-next", node_id: "next", persona_name: "builder", sub_task: "next" },
	];
	const reviewPlan = {
		max_total_attempts: 6,
		max_total_attempts_source: "built-in" as const,
		node_count: 2,
		loops: [{
			reviewer: "a2-next", target: "a1-pred", members: ["a1-pred", "a2-next"],
			field: "verdict", approve: "approve", reject: "revise", max_revisions: 2, on_exhausted: "needs_attention" as const,
		}],
	};
	const predCfg: WorkerConfig = {
		version: 5, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
		coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`,
		instance_id: "a1-pred", node_id: "pred", persona_name: "scout", attempt_id: "a1-pred.1",
		persona: "PRED", tools: ["read"], sub_task: "pred", topology: "chain",
		outbound_edges: ["a2-next"], handoff_protocol: 1, roster, review_plan: reviewPlan,
		startup_message: "bootstrap-start:token:a1-pred", ready_timeout_ms: 1000,
	};
	const nextCfg: WorkerConfig = {
		...predCfg,
		instance_id: "a2-next", node_id: "next", persona_name: "builder", attempt_id: "a2-next.1",
		persona: "NEXT", sub_task: "next", predecessor: "a1-pred", predecessor_attempt: 1,
		outbound_edges: ["a1-pred"],
		output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
		dependency_policy: "require_success", collaboration_mode: "independent",
		startup_message: "bootstrap-start:token:a2-next",
	};
	const nextCfgPath = join(root, "next-config.json");
	atomicJson(nextCfgPath, nextCfg);
	const registryDir = join(nextCfg.coms_dir, "projects", nextCfg.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	atomicJson(join(registryDir, "a2-next.json"), { pid: process.pid, name: "a2-next", session_id: "next-session", endpoint: "/fake/next", model: "model" });
	atomicJson(readyPath(root, "a1-pred"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-pred", pid: process.pid, name: "a1-pred", session_id: "pred-session", endpoint: "/fake/pred", model: "(none)" });
	atomicJson(taskInputPath(root, "a2-next.1"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "next", persona_name: "builder", attempt_id: "a2-next.1", instance_id: "a2-next" },
		brief: { task: "First admit" }, assignment: { sub_task: "next" }, roster,
	}));
	atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });

	const predComp1 = completionRecord({ ...predCfg, attempt_id: "a1-pred.1" }, { status: "success", summary: "P1 ok", detail: "P1" }, "sent", new Date().toISOString());
	atomicJson(resultPath(root, "a1-pred.1"), predComp1);
	const offer1 = offerHandoff({ ...predCfg, attempt_id: "a1-pred.1" }, predComp1, resultPath(root, "a1-pred.1"), undefined, undefined, "a2-next", "a1-pred");

	const ctx = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} },
		shutdown: () => {},
		abort: () => {},
		executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
	};
	const boot = async () => {
		const hooks = new Map<string, Function>();
		const tools = new Map<string, any>();
		let active = ["read", "coms_send", "bootstrap_generate"];
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? nextCfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			sendMessage: () => {},
			getActiveTools: () => active,
			getAllTools: () => [...active, "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any, { env: { ...process.env, HOME: root } });
		t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });
		await hooks.get("session_start")!({}, ctx);
		return { hooks, tools };
	};

	const first = await boot();
	const wake1 = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a1-pred\nhandoff-id: ${offer1.handoff_id}\ninput-digest: ${offer1.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-fa-1", sender_session: "pred-session" },
	};
	const beforeAdmit = Date.now() - 5_000;
	const started1 = await first.hooks.get("before_agent_start")!({ systemPrompt: "BASE", messageType: "custom", message: wake1 });
	assert.ok(started1?.systemPrompt, "attempt 1 should be admitted");
	const progress1 = readJson<{ first_admitted_at?: number; started_at?: number }>(join(root, "a2-next.progress.json"));
	assert.equal(typeof progress1.first_admitted_at, "number", "progress must persist first_admitted_at on admission");
	const postAdmitTs = progress1.first_admitted_at! + 1;

	const preAbort = { role: "assistant", content: [], stopReason: "aborted", timestamp: beforeAdmit, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } };
	const postAbort = { role: "assistant", content: [], stopReason: "aborted", timestamp: postAdmitTs, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } };

	// Complete attempt 1 with undelivered revise so reload re-admits immediately without overwriting first_admitted_at.
	await first.tools.get("bootstrap_complete").execute("call-fa-1", { status: "success", summary: "Needs fix", outputs: { verdict: "revise" } }, undefined, undefined, ctx);
	await first.hooks.get("session_shutdown")!({ reason: "reload" }, ctx);

	// Reload: even though startedAt is unset/recomputed after reload, first_admitted_at must be restored from disk.
	const reloaded = await boot();
	const progressAfterReload = readJson<{ first_admitted_at?: number }>(join(root, "a2-next.progress.json"));
	assert.equal(progressAfterReload.first_admitted_at, progress1.first_admitted_at, "reload must preserve original first_admitted_at");
	const afterReloadCtx = await reloaded.hooks.get("context_with_system")!({ messages: [preAbort, postAbort] });
	assert.deepEqual(afterReloadCtx?.messages, [postAbort], "reloaded worker must filter pre-admission abort and keep post-admission abort");

	// Simulate a human-request wait shifting started_at far past postAbort.timestamp: first_admitted_at must remain pinned.
	const shiftedProgress = readJson<Record<string, unknown>>(join(root, "a2-next.progress.json"));
	atomicJson(join(root, "a2-next.progress.json"), { ...shiftedProgress, started_at: postAdmitTs + 60_000 });
	await reloaded.hooks.get("session_shutdown")!({ reason: "reload" }, ctx);
	const afterWaitReload = await boot();
	const afterWaitProgress = readJson<{ first_admitted_at?: number }>(join(root, "a2-next.progress.json"));
	assert.equal(afterWaitProgress.first_admitted_at, progress1.first_admitted_at, "human wait shifting started_at must not alter first_admitted_at");
	const afterWaitCtx = await afterWaitReload.hooks.get("context_with_system")!({ messages: [preAbort, postAbort] });
	assert.deepEqual(afterWaitCtx?.messages, [postAbort], "post-admission abort must remain preserved after human wait shifts started_at");
});

test("context_with_system leaves pre-admission and deferred loop handoffs intact and filters single-predecessor claimed envelopes", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-chain-ctx-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const taskId = "chain-ctx-task";
	const roster = [
		{ instance_id: "a1-pred", node_id: "pred", persona_name: "scout", sub_task: "pred" },
		{ instance_id: "a2-next", node_id: "next", persona_name: "builder", sub_task: "next" },
	];
	const predCfg: WorkerConfig = {
		version: 5, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
		coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`,
		instance_id: "a1-pred", node_id: "pred", persona_name: "scout", attempt_id: "a1-pred.1",
		persona: "PRED", tools: ["read"], sub_task: "pred", topology: "chain",
		outbound_edges: ["a2-next"], handoff_protocol: 1, roster,
		review_plan: {
			max_total_attempts: 6, max_total_attempts_source: "built-in" as const, node_count: 2,
			loops: [{ reviewer: "a2-next", target: "a1-pred", members: ["a1-pred", "a2-next"], field: "verdict", approve: "approve", reject: "revise", max_revisions: 2, on_exhausted: "needs_attention" as const }],
		},
		startup_message: "bootstrap-start:token:a1-pred", ready_timeout_ms: 1000,
	};
	const nextCfg: WorkerConfig = {
		...predCfg,
		instance_id: "a2-next", node_id: "next", persona_name: "builder", attempt_id: "a2-next.1",
		persona: "NEXT", sub_task: "next", predecessor: "a1-pred", predecessor_attempt: 1,
		topology: "chain", outbound_edges: ["a1-pred"],
		output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
		dependency_policy: "require_success", collaboration_mode: "independent",
		startup_message: "bootstrap-start:token:a2-next",
	};
	const nextCfgPath = join(root, "next-config.json");
	atomicJson(nextCfgPath, nextCfg);
	const registryDir = join(nextCfg.coms_dir, "projects", nextCfg.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	atomicJson(join(registryDir, "a2-next.json"), { pid: process.pid, name: "a2-next", session_id: "next-session", endpoint: "/fake/next", model: "model" });
	atomicJson(readyPath(root, "a1-pred"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-pred", pid: process.pid, name: "a1-pred", session_id: "pred-session", endpoint: "/fake/pred", model: "(none)" });
	atomicJson(taskInputPath(root, "a2-next.1"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "next", persona_name: "builder", attempt_id: "a2-next.1", instance_id: "a2-next" },
		brief: { task: "Chain ctx" }, assignment: { sub_task: "next" }, roster,
	}));
	atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });

	const predComp = completionRecord({ ...predCfg, attempt_id: "a1-pred.1" }, { status: "success", summary: "P ok", detail: "P" }, "sent", new Date().toISOString());
	atomicJson(resultPath(root, "a1-pred.1"), predComp);
	const offer = offerHandoff({ ...predCfg, attempt_id: "a1-pred.1" }, predComp, resultPath(root, "a1-pred.1"), undefined, undefined, "a2-next", "a1-pred");

	let active = ["read", "coms_send", "bootstrap_generate"];
	const ctx = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} },
		shutdown: () => {},
		abort: () => {},
		executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
	};
	const boot = async () => {
		const hooks = new Map<string, Function>();
		const tools = new Map<string, any>();
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? nextCfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			sendMessage: () => {},
			getActiveTools: () => active,
			getAllTools: () => ["read", "coms_send", "bootstrap_generate", "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any);
		t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });
		await hooks.get("session_start")!({}, ctx);
		return { hooks, tools };
	};
	const { hooks, tools } = await boot();

	const claimedWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a1-pred\nhandoff-id: ${offer.handoff_id}\ninput-digest: ${offer.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-pred-1", sender_session: "pred-session" },
	};
	const emptyAborted = { role: "assistant", content: [], stopReason: "aborted", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } };
	// Pre-admission: must leave transcript untouched.
	assert.equal(await hooks.get("context_with_system")!({ messages: [claimedWake, emptyAborted] }), undefined, "pre-admission context must stay unchanged");

	const started = await hooks.get("before_agent_start")!({
		systemPrompt: "BASE",
		messageType: "custom",
		message: claimedWake,
	});
	assert.ok(started?.systemPrompt, "single-predecessor worker should be admitted");

	// Single-predecessor claimed envelope is filtered once admitted.
	const afterAdmit = await hooks.get("context_with_system")!({ messages: [claimedWake, emptyAborted] });
	assert.deepEqual(afterAdmit?.messages, []);

	// Complete attempt 1. The revise handoff back to a1-pred cannot be delivered (no task input),
	// so the attempt is completed but not parked: still admitted, and busy follow-ups are deferred.
	const done = await tools.get("bootstrap_complete").execute("call-1", { status: "success", summary: "Needs fix", outputs: { verdict: "revise" } }, undefined, undefined, ctx);
	assert.equal(done?.isError, true, "revise fan-out should fail without a predecessor task input");
	assert.match(done.content[0].text, /Result retained/);

	const deferredWake = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a1-pred\nhandoff-id: ${offer.handoff_id}\ninput-digest: ${offer.input_digest}\nRun: ${taskId}.`,
		display: false,
		details: { msg_id: "msg-deferred-2", sender_session: "pred-session" },
	};
	// Not yet deferred: a redelivery of the claimed handoff_id is filtered like the original envelope.
	assert.deepEqual((await hooks.get("context_with_system")!({ messages: [claimedWake, deferredWake] }))?.messages, []);
	await hooks.get("message_start")!({ message: deferredWake });
	const withDeferred = await hooks.get("context_with_system")!({ messages: [claimedWake, deferredWake] });
	assert.deepEqual(withDeferred?.messages, [deferredWake], "deferred loop handoff must stay intact while deferred even when sharing a handoff_id");

	// After /reload the completed-but-undelivered loop worker is re-admitted from durable state;
	// claims must be rehydrated from the durable claim record so the envelope stays filtered.
	await hooks.get("session_shutdown")!({ reason: "reload" }, ctx);
	const reloaded = await boot();
	const afterReload = await reloaded.hooks.get("context_with_system")!({ messages: [claimedWake, emptyAborted] });
	assert.deepEqual(afterReload?.messages, [], "claimed envelope must stay filtered after reload");
});

test("reloaded parked loop member rehydrates attempt-1 claims before attempt-2 admission", async t => {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-worker-parked-rehydrate-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const taskId = "parked-rehydrate-task";
	const roster = [
		{ instance_id: "a1-pred", node_id: "pred", persona_name: "scout", sub_task: "pred" },
		{ instance_id: "a2-next", node_id: "next", persona_name: "builder", sub_task: "next" },
	];
	const predCfg: WorkerConfig = {
		version: 5, task_id: taskId, token: "token", session_dir: root, project_cwd: root,
		coms_dir: join(root, "coms"), coms_project: `boot-${taskId}`,
		instance_id: "a1-pred", node_id: "pred", persona_name: "scout", attempt_id: "a1-pred.1",
		persona: "PRED", tools: ["read"], sub_task: "pred", topology: "chain",
		outbound_edges: ["a2-next"], handoff_protocol: 1, roster,
		review_plan: {
			max_total_attempts: 6, max_total_attempts_source: "built-in" as const, node_count: 2,
			loops: [{ reviewer: "a2-next", target: "a1-pred", members: ["a1-pred", "a2-next"], field: "verdict", approve: "approve", reject: "revise", max_revisions: 2, on_exhausted: "needs_attention" as const }],
		},
		startup_message: "bootstrap-start:token:a1-pred", ready_timeout_ms: 1000,
	};
	const nextCfg: WorkerConfig = {
		...predCfg,
		instance_id: "a2-next", node_id: "next", persona_name: "builder", attempt_id: "a2-next.1",
		persona: "NEXT", sub_task: "next", predecessor: "a1-pred", predecessor_attempt: 1,
		topology: "chain", outbound_edges: ["a1-pred"],
		output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "revise"] } } },
		dependency_policy: "require_success", collaboration_mode: "independent",
		startup_message: "bootstrap-start:token:a2-next",
	};
	const nextCfgPath = join(root, "next-config.json");
	atomicJson(nextCfgPath, nextCfg);
	const registryDir = join(nextCfg.coms_dir, "projects", nextCfg.coms_project, "agents");
	mkdirSync(registryDir, { recursive: true });
	atomicJson(join(registryDir, "a2-next.json"), { pid: process.pid, name: "a2-next", session_id: "next-session", endpoint: "/fake/next", model: "model" });
	atomicJson(readyPath(root, "a1-pred"), { version: 1, task_id: taskId, token: "token", instance_id: "a1-pred", pid: process.pid, name: "a1-pred", session_id: "pred-session", endpoint: "/fake/pred", model: "(none)" });
	atomicJson(taskInputPath(root, "a1-pred.1"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "pred", persona_name: "scout", attempt_id: "a1-pred.1", instance_id: "a1-pred" },
		brief: { task: "Parked rehydrate" }, assignment: { sub_task: "pred" }, roster,
	}));
	atomicJson(taskInputPath(root, "a2-next.1"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "next", persona_name: "builder", attempt_id: "a2-next.1", instance_id: "a2-next" },
		brief: { task: "Parked rehydrate" }, assignment: { sub_task: "next" }, roster,
	}));
	atomicJson(join(root, "release.json"), { task_id: taskId, token: "token" });

	const predComp1 = completionRecord({ ...predCfg, attempt_id: "a1-pred.1" }, { status: "success", summary: "P1 ok", detail: "P1" }, "sent", new Date().toISOString());
	atomicJson(resultPath(root, "a1-pred.1"), predComp1);
	const offer1 = offerHandoff({ ...predCfg, attempt_id: "a1-pred.1" }, predComp1, resultPath(root, "a1-pred.1"), undefined, undefined, "a2-next", "a1-pred");

	let active = ["read", "coms_send", "bootstrap_generate"];
	const ctx = {
		model: { provider: "provider", id: "model" },
		ui: { notify: () => {} },
		shutdown: () => {},
		abort: () => {},
		executeTool: async () => ({ content: [], details: { msg_id: "m" } }),
	};
	const boot = async () => {
		const hooks = new Map<string, Function>();
		const tools = new Map<string, any>();
		registerWorker({
			registerFlag: () => {},
			getFlag: (name: string) => name === "bootstrap-worker-config" ? nextCfgPath : undefined,
			registerCommand: () => {},
			on: (name: string, fn: Function) => hooks.set(name, (ev: unknown, c = ctx) => fn(ev, c)),
			registerTool: (tool: any) => tools.set(tool.name, tool),
			sendMessage: () => {},
			getActiveTools: () => active,
			getAllTools: () => ["read", "coms_send", "bootstrap_generate", "bootstrap_complete", "bootstrap_read_input", "bootstrap_verify"].map(name => ({ name })),
			setActiveTools: (names: string[]) => { active = names; },
		} as any);
		t.after(async () => { await hooks.get("session_shutdown")?.({ reason: "reload" }, ctx); });
		await hooks.get("session_start")!({}, ctx);
		return { hooks, tools };
	};
	const { hooks, tools } = await boot();

	const wake1 = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a1-pred\nhandoff-id: ${offer1.handoff_id}\ninput-digest: ${offer1.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-pred-1", sender_session: "pred-session" },
	};
	const started1 = await hooks.get("before_agent_start")!({
		systemPrompt: "BASE",
		messageType: "custom",
		message: wake1,
	});
	assert.ok(started1?.systemPrompt, "attempt 1 should be admitted");

	// Complete attempt 1 so delivery succeeds and the loop member parks.
	const done = await tools.get("bootstrap_complete").execute("call-1", { status: "success", summary: "Needs fix", outputs: { verdict: "revise" } }, undefined, undefined, ctx);
	assert.equal(done?.isError, undefined, "revise handoff back to a1-pred should deliver and park");
	await hooks.get("session_shutdown")!({ reason: "reload" }, ctx);

	// Reload while parked (delivered === true), then offer and admit attempt 2.
	const reloaded = await boot();
	const predComp2 = completionRecord({ ...predCfg, attempt_id: "a1-pred.2" }, { status: "success", summary: "P2 ok", detail: "P2" }, "sent", new Date().toISOString());
	atomicJson(resultPath(root, "a1-pred.2"), predComp2);
	atomicJson(taskInputPath(root, "a2-next.2"), buildTaskInputRecord({
		identity: { run_id: taskId, node_id: "next", persona_name: "builder", attempt_id: "a2-next.2", instance_id: "a2-next" },
		brief: { task: "Parked rehydrate" }, assignment: { sub_task: "next" }, roster,
	}));
	const offer2 = offerHandoff({ ...predCfg, attempt_id: "a1-pred.2" }, predComp2, resultPath(root, "a1-pred.2"), undefined, undefined, "a2-next", "a1-pred", 2);
	const wake2 = {
		role: "custom",
		customType: "coms-inbound",
		content: `bootstrap-handoff:token:a1-pred\nhandoff-id: ${offer2.handoff_id}\ninput-digest: ${offer2.input_digest}\nRun: ${taskId}.`,
		details: { msg_id: "msg-pred-2", sender_session: "pred-session" },
	};
	const started2 = await reloaded.hooks.get("before_agent_start")!({
		systemPrompt: "BASE",
		messageType: "custom",
		message: wake2,
	});
	assert.ok(started2?.systemPrompt, "attempt 2 should be admitted after reload while parked");

	const ctx2 = await reloaded.hooks.get("context_with_system")!({ messages: [wake1, wake2] });
	assert.deepEqual(ctx2?.messages, [], "attempt-1 and attempt-2 claimed envelopes must both be filtered after reload while parked");
});

test("isolated independent root activates bootstrap_read_input for non-empty pinned knowledge and serves only pinned session bytes", async t => {
	const projectDir = mkdtempSync(join(tmpdir(), "bootstrap-worker-knowledge-proj-"));
	t.after(() => rmSync(projectDir, { recursive: true, force: true }));
	mkdirSync(join(projectDir, ".pi", "factory-knowledge"), { recursive: true });
	const shardBody = "Pinned shard line 1\nPinned shard line 2\n";
	writeFileSync(join(projectDir, ".pi", "factory-knowledge", "arch.md"), shardBody, "utf8");
	writeFileSync(join(projectDir, ".pi", "factory-knowledge", "index.json"), JSON.stringify({
		version: 1,
		topics: [{ id: "arch", path: "arch.md", summary: "Architecture" }],
	}));
	const loaded = readProjectKnowledge(projectDir)!;

	const f = fixture(t, {
		version: KNOWLEDGE_VERSION,
		collaboration_mode: "independent",
		tools: ["read"],
		task: "Short task",
		sub_task: "Scout repo",
		project_cwd: projectDir,
		factory_knowledge: loaded.snapshot,
	});
	pinFactoryKnowledgeToSession(f.root, loaded, false);
	atomicJson(taskInputPath(f.root, f.config.instance_id), buildTaskInputRecord({
		identity: { run_id: f.config.task_id, node_id: f.config.node_id, persona_name: f.config.persona_name, attempt_id: f.config.attempt_id!, instance_id: f.config.instance_id },
		brief: {
			task: "Short task",
			factory_knowledge: { digest: loaded.snapshot.digest, topic_ids: loaded.snapshot.topic_ids },
		},
		assignment: { sub_task: "Scout repo" },
		roster: [{ instance_id: f.config.instance_id, node_id: f.config.node_id, persona_name: f.config.persona_name, sub_task: "Scout repo" }],
	}));
	await f.start();
	assert.ok(f.active.includes("bootstrap_read_input"), "isolated root with non-empty pinned knowledge must activate bootstrap_read_input");
	const started = await f.hooks.get("before_agent_start")!({ systemPrompt: "BASE" });
	assert.match(started.systemPrompt, /Factory knowledge topics/);
	assert.doesNotMatch(started.systemPrompt, /Pinned shard line 1/, "knowledge shard text must never enter systemPrompt");

	// Edit live checkout after launch; tool must still serve pinned session copy.
	writeFileSync(join(projectDir, ".pi", "factory-knowledge", "arch.md"), "LIVE CHECKOUT MUTATION\n", "utf8");
	const readTool = f.tools.get("bootstrap_read_input");
	const slice = await readTool.execute("call-k1", { kind: "knowledge", topic: "arch", offset: 0, max_bytes: 19 }, undefined, undefined, f.context);
	assert.equal(slice.isError, undefined, JSON.stringify(slice));
	assert.match(slice.content[0].text, /Pinned shard line 1/);
	assert.doesNotMatch(slice.content[0].text, /LIVE CHECKOUT MUTATION/);

	const unknown = await readTool.execute("call-k2", { kind: "knowledge", topic: "missing-topic" }, undefined, undefined, f.context);
	assert.equal(unknown.isError, true);
	assert.match(unknown.content[0].text, /Unknown knowledge topic/i);
});
