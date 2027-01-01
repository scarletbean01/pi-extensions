import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildMarkdownReport, formatAgentStates, formatReportDigest } from "./reporting.ts";
import { writeCancelRecord } from "./cancellation.ts";
import { atomicJson, readJson, resultPath, type WorkerCompletion } from "./session-store.ts";
import { chain, notification, runFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const plan = { topology: "chain", task: "Do work", agents: [{ node_id: "n1", persona: "first", sub_task: "Work" }] } as const;
const rawSecret = "test-only-secret";
const rejectedCredential = `401: {"message":"Invalid credential: ${rawSecret}","code":"invalid_api_key"}`;
const assistant = (stopReason: string, errorMessage?: string) => ({ role: "assistant", stopReason, errorMessage });

async function begin(t: test.TestContext) {
	const f = await runFixture(t, { ...plan, agents: [...plan.agents] });
	const worker = f.nodes.get("n1") as ReturnType<typeof workerFromConfig>;
	return { ...f, worker, failurePath: join(f.run.session_dir, `${worker.config.instance_id}.error.json`) };
}

for (const [error, cause, phrase] of [
	[`Connection error.: connect ECONNREFUSED 127.0.0.1:1234`, "connection", "Could not connect to the model provider"],
	[rejectedCredential, "authentication", "Model provider authentication failed"],
	[`429: {"message":"You exceeded your current quota: API_KEY=${rawSecret}","code":"insufficient_quota"}`, "quota", "Model provider usage quota or rate limit reached"],
] as const) {
	test(`terminal ${cause} failure is recorded without changing settlement`, async t => {
		const f = await begin(t);
		await f.worker.hooks.get("agent_end")!({ messages: [assistant("error", error)] });
		await f.worker.hooks.get("agent_settled")!({ aborted: false });
		const record = JSON.parse(readFileSync(f.failurePath, "utf8"));
		assert.equal(record.error, phrase);
		assert.equal(record.model_failure_cause, cause);
		assert.ok(record.provider_error);
		assert.doesNotMatch(record.provider_error, /test-only-secret/);
		const status = f.service.status(f.run.task_id, f.cwd);
		assert.equal(status.outcome.state, "needs_attention", "a missing result must retain its existing outcome");
		assert.equal(status.agents[0].result_status, undefined);
		assert.equal(status.agents[0].model_failure_cause, cause);
		assert.ok(formatAgentStates(status.agents).includes(phrase));
		assert.equal(status.agents[0].provider_error, record.provider_error);
		assert.doesNotMatch(JSON.stringify(status), /test-only-secret/);
		const report = await f.service.report(f.run.task_id, undefined, true, buildMarkdownReport, f.cwd);
		assert.equal(report.results[0].status, "needs_attention", "the report must not pretend the Agent submitted a result");
		assert.equal(report.results[0].execution_state, "needs_attention");
		assert.equal(report.results[0].model_failure_cause, cause);
		assert.ok(formatReportDigest(report.results).includes(phrase));
		assert.ok(readFileSync(report.report_md!, "utf8").includes(phrase));
		assert.ok(readFileSync(report.report_json, "utf8").includes(phrase));
		assert.equal(report.results[0].provider_error, record.provider_error);
		assert.doesNotMatch(JSON.stringify(report.results), /test-only-secret/);
	});
}

for (const [label, evidence, aborted] of [
	["context overflow", assistant("error", '400: {"code":"context_length_exceeded","message":"quota exceeded"}'), false],
	["bare HTTP 429", assistant("error", "429 Too Many Requests"), false],
	["HTTP 429 with an overflow code and a rate-limit type", assistant("error", '429 {"type":"error","error":{"type":"rate_limit_error","code":"context_length_exceeded"}}'), false],
	["HTTP 429 with overflow wording and a rate-limit type", assistant("error", '429 {"type":"error","error":{"type":"rate_limit_error","message":"prompt is too long: 213462 tokens > 200000 maximum"}}'), false],
	["HTTP 429 with an outer overflow code and a nested rate-limit type", assistant("error", '429 {"code":"context_length_exceeded","error":{"type":"rate_limit_error"}}'), false],
	["HTTP 429 with overflow wording and a recognized rate-limit code", assistant("error", '429: {"code":"rate_limit_exceeded","message":"Your input exceeds the context window of this model"}'), false],
	["HTTP 403 with a model-not-found code and an authentication type", assistant("error", '403 {"error":{"type":"authentication_error","code":"model_not_found"}}'), false],
	["HTTP 401 with unknown JSON code", assistant("error", '401 {"type":"error","error":{"code":"unknown","message":"invalid_api_key"}}'), false],
	["HTTP 429 with unknown JSON code", assistant("error", 'Fixture API error (429): {"code":"unknown","message":"insufficient_quota"}'), false],
	["HTTP 403 with unknown JSON code", assistant("error", '403: {"code":"unknown","message":"authentication_error"}'), false],
	["a connection prefix with an unknown socket code", assistant("error", 'Connection error.: AggregateError (EUNKNOWN)'), false],
	["connection-looking provider payload", assistant("error", '503: {"message":"Connection error.: connect ECONNREFUSED 127.0.0.1:1234"}'), false],
	["missing assistant", { role: "user", stopReason: "error", errorMessage: '401: {"code":"invalid_api_key"}' }, false],
	["abort", assistant("error", '401: {"code":"invalid_api_key"}'), true],
] as const) {
	test(`${label} does not classify an Agent attempt as model-unreachable`, async t => {
		const f = await begin(t);
		await f.worker.hooks.get("agent_end")!({ messages: [evidence] });
		await f.worker.hooks.get("agent_settled")!({ aborted });
		const record = JSON.parse(readFileSync(f.failurePath, "utf8"));
		assert.equal(record.error, aborted ? "Worker was aborted before recording a result" : "Worker settled without calling bootstrap_complete");
		assert.equal(record.model_failure_cause, undefined);
		if (evidence.role === "assistant") {
			assert.ok(record.provider_error);
			assert.equal((await f.report()).results[0].provider_error, record.provider_error);
		} else {
			assert.equal(record.provider_error, undefined);
			await assert.rejects(f.report(), /Run is not complete/);
		}
	});
}

test("cancelling after an assistant message keeps the trace without reporting a worker failure", async t => {
	const f = await begin(t);
	const cfg = f.worker.config;
	await f.worker.hooks.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: "Work so far" }] } });
	writeCancelRecord(f.run.session_dir, {
		identity: { run_id: cfg.task_id, node_id: cfg.node_id, persona_name: cfg.persona_name, attempt_id: cfg.attempt_id, instance_id: cfg.instance_id },
		scope: "node", reason: "Cancelled", requestedAt: new Date().toISOString(), graceMs: 0,
	});
	await f.worker.hooks.get("agent_settled")!({ aborted: true });
	const record = readJson<{ last_response: string }>(f.failurePath);
	assert.equal(record.last_response, "Work so far");
	const status = f.status();
	assert.equal(status.agents[0].execution, "cancelled");
	assert.equal(status.agents[0].last_response, "Work so far");
	assert.deepEqual(status.worker_errors, []);
});

test("an explicit report keeps the operator's success result after a model failure", async t => {
	const f = await begin(t);
	await f.worker.hooks.get("agent_end")!({ messages: [assistant("error", rejectedCredential)] });
	await f.worker.hooks.get("agent_settled")!({ aborted: false });
	const report = await f.service.report(f.run.task_id, [{ node_id: "n1", status: "success", summary: "Operator finished the work", detail: "Done manually" }], true, buildMarkdownReport, f.cwd);
	assert.equal(report.results[0].execution_state, "succeeded");
	assert.equal(report.results[0].execution_reason, undefined);
	assert.equal(report.results[0].model_failure_cause, "authentication");
	const markdown = readFileSync(report.report_md!, "utf8");
	assert.match(markdown, /Status: success/);
	assert.match(markdown, /Run outcome: succeeded/i);
	assert.doesNotMatch(markdown, /Execution reason:|test-only-secret/);
	assert.equal(f.status().outcome.state, "needs_attention", "the explicit report does not change the durable run outcome");
});

test("a model failure remains reportable once the worker exits", async t => {
	const f = await begin(t);
	await f.worker.hooks.get("agent_end")!({ messages: [assistant("error", rejectedCredential)] });
	await f.worker.hooks.get("agent_settled")!({ aborted: false });
	await f.worker.shutdown("quit");
	assert.equal(f.status().agents[0].process_state, "exited");
	assert.deepEqual(f.status().worker_errors, ["n1 (persona first): Model provider authentication failed"]);
	assert.equal((await f.report()).results[0].model_failure_cause, "authentication");
});

for (const issue of ["pending dependent", "worker error", "delivery error"] as const) {
	test(`a model failure does not bypass a separate ${issue} in manual reporting`, async t => {
		const f = await runFixture(t, { ...chain, topology: issue === "pending dependent" ? "chain" : "team" });
		const first = f.nodes.get("n1")!;
		const second = f.nodes.get("n2")!;
		if (issue !== "pending dependent") {
			await second.complete({ status: "success", summary: "Finished", detail: "Done" });
			if (issue === "worker error") {
				atomicJson(join(f.run.session_dir, `${second.config.instance_id}.error.json`), { error: "unrelated worker error" });
			} else {
				const result = resultPath(f.run.session_dir, second.config.instance_id);
				atomicJson(result, { ...readJson<WorkerCompletion>(result), delivery: "failed", delivery_error: "unrelated delivery error" });
			}
		}
		await first.hooks.get("agent_end")!({ messages: [assistant("error", rejectedCredential)] });
		await first.hooks.get("agent_settled")!({ aborted: false });
		const expectedRefusal = issue === "pending dependent" ? /Pending: [^.]*\bn2\b/ : new RegExp(`unrelated ${issue}`);
		await assert.rejects(f.report(), (error: Error) => {
			assert.match(error.message, /^Run is not complete/);
			assert.match(error.message, expectedRefusal);
			assert.match(error.message, /Model provider authentication failed/);
			return true;
		});
	});
}

test("a newly admitted revision cannot inherit model evidence from the prior attempt", async t => {
	const f = await runFixture(t, { ...chain, agents: [chain.agents[0], { ...chain.agents[1], decision: { on_reject: "n1" } }] });
	const build = f.nodes.get("n1")!;
	const review = f.nodes.get("n2")!;
	await build.hooks.get("agent_end")!({ messages: [assistant("error", rejectedCredential)] });
	// Simulate the revision admission hook running before any new low-level agent_start clears the old evidence.
	await build.complete({ status: "success", summary: "Built", detail: "Done" });
	await review.beforeStart(notification(build, review));
	await review.complete({ status: "success", summary: "Revise", detail: "Fix this", outputs: { verdict: "changes_requested" } });
	await build.beforeStart(notification(review, build));
	await build.hooks.get("agent_settled")!({ aborted: false });
	const revisionError = join(f.run.session_dir, `${build.config.instance_id}.2.error.json`);
	assert.deepEqual(readJson(revisionError), { error: "Worker settled without calling bootstrap_complete" });
});

test("a later low-level run without terminal model evidence cannot inherit a transient failure", async t => {
	const f = await begin(t);
	await f.worker.hooks.get("agent_end")!({ messages: [assistant("error", '429: {"code":"rate_limit_exceeded"}')] });
	await f.worker.hooks.get("agent_start")!({});
	await f.worker.hooks.get("agent_end")!({ messages: [assistant("stop")] });
	await f.worker.hooks.get("agent_settled")!({ aborted: false });
	assert.deepEqual(JSON.parse(readFileSync(f.failurePath, "utf8")), { error: "Worker settled without calling bootstrap_complete" });
});

for (const [label, errorMessage] of [
	["captured WebSocket Codex usage limit", "Codex error: The usage limit has been reached"],
	["code-only WebSocket Codex usage limit", "Codex error: usage_limit_reached"],
	["plain Codex usage limit", "You have hit your ChatGPT usage limit."],
	["Codex usage limit with plan", "You have hit your ChatGPT usage limit (plus plan)."],
	["Codex usage limit with retry hint", "You have hit your ChatGPT usage limit. Try again in ~42 min."],
	["Codex usage limit with plan and retry hint", "You have hit your ChatGPT usage limit (pro plan). Try again in ~0 min."],
] as const) {
	test(`${label} from openai-codex-responses classifies as quota (BUG-08)`, async t => {
		const f = await begin(t);
		await f.worker.hooks.get("agent_end")!({
			messages: [{ role: "assistant", api: "openai-codex-responses", stopReason: "error", errorMessage }],
		});
		await f.worker.hooks.get("agent_settled")!({ aborted: false });
		assert.deepEqual(JSON.parse(readFileSync(f.failurePath, "utf8")), {
			error: "Model provider usage quota or rate limit reached",
			model_failure_cause: "quota",
			provider_error: errorMessage,
		});
		assert.equal(f.status().agents[0].model_failure_cause, "quota");
	});
}

for (const [label, api, errorMessage] of [
	["SSE wording outside openai-codex-responses", "openai-completions", "You have hit your ChatGPT usage limit (plus plan)."],
	["WebSocket text outside openai-codex-responses", "openai-completions", "Codex error: The usage limit has been reached"],
	["WebSocket code outside openai-codex-responses", "openai-completions", "Codex error: usage_limit_reached"],
	["other Codex error: server error", "openai-codex-responses", "Codex error: Internal server error"],
	["other Codex error: overloaded", "openai-codex-responses", "Codex error: The model is currently overloaded"],
	["other Codex error: context overflow", "openai-codex-responses", "Codex error: Your input exceeds the context window"],
] as const) {
	test(`${label} is not classified as quota (BUG-08)`, async t => {
		const f = await begin(t);
		await f.worker.hooks.get("agent_end")!({
			messages: [{ role: "assistant", api, stopReason: "error", errorMessage }],
		});
		await f.worker.hooks.get("agent_settled")!({ aborted: false });
		assert.deepEqual(JSON.parse(readFileSync(f.failurePath, "utf8")), {
			error: "Worker settled without calling bootstrap_complete", provider_error: errorMessage,
		});
	});
}

for (const [label, errorMessage, cause] of [
	["HTTP 429 echoing numeric status code", '429 {"type":"rate_limit_error","code":429}', "quota"],
	["HTTP 429 echoing string status code", '429 {"type":"rate_limit_error","code":"429"}', "quota"],
	["HTTP 429 echoing status code on outer and nested error", '429 {"code":429,"error":{"type":"rate_limit_error","code":429}}', "quota"],
	["HTTP 401 echoing numeric status code", '401 {"type":"authentication_error","code":401}', "authentication"],
] as const) {
	test(`${label} does not block classification (BUG-09)`, async t => {
		const f = await begin(t);
		await f.worker.hooks.get("agent_end")!({ messages: [assistant("error", errorMessage)] });
		await f.worker.hooks.get("agent_settled")!({ aborted: false });
		assert.equal(JSON.parse(readFileSync(f.failurePath, "utf8")).model_failure_cause, cause);
		assert.equal(f.status().agents[0].model_failure_cause, cause);
	});
}

for (const [label, errorMessage] of [
	["HTTP 429 echoing status code without recognized type", '429 {"code":429,"message":"too many requests"}'],
	["HTTP 429 with different numeric code", '429 {"type":"rate_limit_error","code":400}'],
	["HTTP 429 echoing status code with overflow wording", '429 {"type":"rate_limit_error","code":429,"message":"prompt is too long"}'],
] as const) {
	test(`${label} remains unclassified (BUG-09)`, async t => {
		const f = await begin(t);
		await f.worker.hooks.get("agent_end")!({ messages: [assistant("error", errorMessage)] });
		await f.worker.hooks.get("agent_settled")!({ aborted: false });
		assert.deepEqual(JSON.parse(readFileSync(f.failurePath, "utf8")), {
			error: "Worker settled without calling bootstrap_complete", provider_error: errorMessage,
		});
	});
}
