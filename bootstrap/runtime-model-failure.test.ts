import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicJson, resultPath, type WorkerConfig } from "./session-store.ts";
import { classifyModelFailure, type ModelFailureCause } from "./model-failure.ts";
import { fakeProviderExtensionSource, gate, isolatedPiEnvironment, probeCommand, runSupervised, startFakeProvider, type FakeProviderReply } from "./test-harness.ts";

const rejected = { status: 401, error: { message: "Invalid credential: test-only-secret", type: "invalid_request_error", code: "invalid_api_key" } };
const quota = { status: 429, error: { message: "You exceeded your current quota: test-only-secret", type: "insufficient_quota", code: "insufficient_quota" } };
const throttled = { status: 429, error: { message: "Rate limit reached: test-only-secret", type: "rate_limit_error", code: "rate_limit_exceeded" } };
const overflow = { status: 400, error: { message: "Maximum context length exceeded: test-only-secret", type: "invalid_request_error", code: "context_length_exceeded" } };
const ambiguous = { status: 503, error: { message: "Unexpected server error: test-only-secret", type: "server_error" } };

const piArgs = ["--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-context-files", "--offline", "--no-session", "-p"];

const anthropicAuth = { status: 401, envelopeType: "error", error: { type: "authentication_error", message: "Rejected synthetic key" } } as const;
const anthropicLimit = { status: 429, envelopeType: "error", error: { type: "rate_limit_error", message: "Rate limit reached" } } as const;

type EvidenceCase = { label: string; replies: FakeProviderReply[]; requests: number; cause?: ModelFailureCause; localhost?: boolean; api?: "anthropic-messages" | "openai-responses" };
const evidenceCases: EvidenceCase[] = [
	{ label: "stopped IPv4 endpoint", replies: [], requests: 0, cause: "connection" },
	{ label: "stopped localhost endpoint", localhost: true, replies: [], requests: 0, cause: "connection" },
	{ label: "stopped Anthropic localhost endpoint", localhost: true, api: "anthropic-messages", replies: [], requests: 0, cause: "connection" },
	{ label: "rejected credential", replies: [rejected], requests: 1, cause: "authentication" },
	{ label: "exhausted quota", replies: [quota], requests: 1, cause: "quota" },
	{ label: "Anthropic rejected credential", api: "anthropic-messages", replies: [anthropicAuth], requests: 1, cause: "authentication" },
	{ label: "Anthropic exhausted rate limit", api: "anthropic-messages", replies: [anthropicLimit, anthropicLimit], requests: 2, cause: "quota" },
	{ label: "Responses rejected credential", api: "openai-responses", replies: [rejected], requests: 1, cause: "authentication" },
	{ label: "Responses exhausted quota", api: "openai-responses", replies: [quota], requests: 1, cause: "quota" },
	{ label: "recovered retry", replies: [throttled, "Recovered"], requests: 2 },
	{ label: "context overflow", replies: [overflow], requests: 1 },
	{ label: "unclassified server error", replies: [ambiguous, ambiguous], requests: 2 },
];

for (const { label, replies, requests, cause, localhost, api } of evidenceCases) {
	test(`isolated Pi extension evidence: ${label}`, { timeout: 30_000 }, async t => {
		const iso = isolatedPiEnvironment({ PATH: process.env.PATH });
		t.after(iso.cleanup);
		if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) return;
		const provider = await startFakeProvider({ replies });
		if (requests === 0) await provider.close();
		else t.after(() => provider.close());
		writeFileSync(join(iso.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "never", retry: { enabled: true, maxRetries: 1, baseDelayMs: 10 } }));
		const extension = join(iso.root, "probe.ts");
		const capture = join(iso.root, "events.json");
		const baseUrl = localhost ? provider.baseUrl.replace("127.0.0.1", "localhost") : provider.baseUrl;
		writeFileSync(extension, fakeProviderExtensionSource(baseUrl, { api }).replace("export default function (pi) {", `
import { writeFileSync } from "node:fs";
export default function (pi) {
	const events = [];
	const record = (event) => { events.push(event); writeFileSync(${JSON.stringify(capture)}, JSON.stringify(events)); };
	pi.on("before_provider_request", () => { record(["request"]); });
	pi.on("after_provider_response", event => { record(["response", event.status]); });
	pi.on("agent_end", event => { record(["end", ...event.messages.filter(m => m.role === "assistant").map(m => [m.stopReason, m.errorMessage])]); });
	pi.on("agent_before_settle", event => { record(["before_settle", event.outcome, ...event.context.messages.filter(m => m.role === "assistant").map(m => [m.stopReason, m.errorMessage])]); });
	pi.on("agent_settled", event => { record(["settled", event.aborted]); });
`));
		const result = await runSupervised("pi", [...piArgs, "-e", extension, "--model", "bootstrap-fake/model", "Say hello"], { cwd: iso.root, env: iso.env, timeoutMs: 20_000 });
		assert.equal(result.timedOut, false);
		provider.assertNoUnexpectedCalls();
		assert.equal(provider.requests().length, requests);
		const events = JSON.parse(readFileSync(capture, "utf8"));
		t.diagnostic(JSON.stringify(events)); // All endpoint addresses, credentials and payloads in this probe are synthetic.
		assert.deepEqual(events.at(-1), ["settled", false]);
		const endings = events.filter((event: unknown[]) => event[0] === "end");
		assert.equal(endings.length, requests === 0 ? 2 : requests);
		const [stopReason, errorMessage] = endings.at(-1)[1];
		assert.equal(stopReason, label === "recovered retry" ? "stop" : "error");
		assert.equal(classifyModelFailure([{ role: "assistant", stopReason, errorMessage }]), cause, errorMessage);
		assert.deepEqual(iso.homeLeaks(), []);
	});
}

test("isolated Pi evidence when authentication cannot be resolved at startup", { timeout: 30_000 }, async t => {
	const iso = isolatedPiEnvironment({ PATH: process.env.PATH });
	t.after(iso.cleanup);
	if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) return;
	const provider = await startFakeProvider();
	t.after(() => provider.close());
	const extension = join(iso.root, "missing-auth.ts");
	const capture = join(iso.root, "auth-events.txt");
	writeFileSync(extension, fakeProviderExtensionSource(provider.baseUrl).replace('apiKey: "test-only"', 'apiKey: "!exit 1"').replace("export default function (pi) {", `
import { appendFileSync } from "node:fs";
export default function (pi) {
	const record = (event) => appendFileSync(${JSON.stringify(capture)}, JSON.stringify(event) + "\\n");
	pi.on("input", () => { record(["input"]); });
	pi.on("agent_end", event => { record(["end", ...event.messages.filter(m => m.role === "assistant").map(m => [m.provider, m.stopReason, m.errorMessage])]); });
	pi.on("agent_settled", event => { record(["settled", event.aborted]); });
`));
	const result = await runSupervised("pi", [...piArgs, "-e", extension, "--model", "bootstrap-fake/model", "Say hello"], { cwd: iso.root, env: iso.env, timeoutMs: 10_000 });
	assert.equal(result.timedOut, false);
	const events = readFileSync(capture, "utf8").trim().split("\n").map(line => JSON.parse(line));
	t.diagnostic(JSON.stringify(events));
	assert.deepEqual(events, [
		["input"],
		["end", ["bootstrap-fake", "error", 'API key auth failed for provider bootstrap-fake: Failed to resolve API key for provider "bootstrap-fake" from shell command: exit 1']],
		["settled", false],
	]);
	assert.equal(provider.requests().length, 0);
	assert.deepEqual(iso.homeLeaks(), []);
});

for (const scenario of ["startup authentication", "terminal quota", "successful retry"] as const) {
	test(`real Bootstrap Agent records only final model failure evidence: ${scenario}`, { timeout: 30_000 }, async t => {
		const iso = isolatedPiEnvironment({ PATH: process.env.PATH });
		t.after(iso.cleanup);
		if (!gate(t, await probeCommand("pi", ["--no-extensions", "--version"], iso.env))) return;
		const success = scenario === "successful retry";
		const startup = scenario === "startup authentication";
		const provider = await startFakeProvider({ replies: success ? [throttled, { toolCalls: [{ name: "bootstrap_complete", arguments: { status: "success", summary: "Recovered" } }] }] : startup ? [] : [quota] });
		t.after(() => provider.close());
		writeFileSync(join(iso.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "never", retry: { enabled: true, maxRetries: 1, baseDelayMs: 10 } }));
		const providerPath = join(iso.root, "provider.ts");
		const providerSource = fakeProviderExtensionSource(provider.baseUrl);
		writeFileSync(providerPath, startup ? providerSource.replace('apiKey: "test-only"', 'apiKey: "!exit 1"') : providerSource);
		const config: WorkerConfig = {
			version: 2, task_id: "model-failure", token: "local-fixture", instance_id: "a1-test", attempt_id: "a1-test.1",
			node_id: "test", persona_name: "test", persona: "Complete the assignment.", tools: ["read"],
			sub_task: "Report success when done.", topology: "chain", expected_model: "bootstrap-fake/model",
			session_dir: iso.sessionDir, project_cwd: iso.root, coms_dir: iso.comsDir, coms_project: "model-failure",
			startup_message: "bootstrap-start:local-fixture:a1-test", ready_timeout_ms: 10_000,
		};
		const configPath = join(iso.root, "worker.json");
		atomicJson(configPath, config);
		atomicJson(join(iso.sessionDir, "release.json"), { task_id: config.task_id, token: config.token });
		atomicJson(join(iso.sessionDir, "upstream-index.json"), { version: 2, run_id: config.task_id, updated_at: new Date().toISOString(), entries: [] });
		const result = await runSupervised("pi", [...piArgs,
			"-e", fileURLToPath(new URL("../coms.ts", import.meta.url)),
			"-e", fileURLToPath(new URL("./worker.ts", import.meta.url)),
			"-e", providerPath, "--model", config.expected_model!, "--cname", config.instance_id,
			"--project", config.coms_project, "--bootstrap-worker-config", configPath, config.startup_message,
		], { cwd: iso.root, env: iso.env, timeoutMs: 20_000 });
		assert.equal(result.timedOut, false);
		provider.assertNoUnexpectedCalls();
		const errorPath = join(iso.sessionDir, `${config.instance_id}.error.json`);
		const workerError = existsSync(errorPath) ? readFileSync(errorPath, "utf8") : "";
		assert.equal(provider.requests().length, success ? 2 : startup ? 0 : 1, `${result.stderr}\n${workerError}`);
		if (success) {
			assert.equal(JSON.parse(readFileSync(resultPath(iso.sessionDir, config.instance_id), "utf8")).result.status, "success");
			assert.equal(existsSync(errorPath), false);
		} else {
			const { error, model_failure_cause, provider_error } = JSON.parse(workerError);
			assert.deepEqual({ error, model_failure_cause }, startup
				? { error: "Model provider authentication failed", model_failure_cause: "authentication" }
				: { error: "Model provider usage quota or rate limit reached", model_failure_cause: "quota" });
			if (!startup) assert.match(provider_error, /quota|rate limit/i);
			assert.equal(existsSync(resultPath(iso.sessionDir, config.instance_id)), false);
		}
		assert.deepEqual(iso.homeLeaks(), []);
	});
}
