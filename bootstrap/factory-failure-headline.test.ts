/**
 * The one-line cause of a failed Node is the recorded one: not a Command node's stderr noise, not a Delegate node's answer
 * posing as a provider error, and not an Agent's last response. Real node runners produce the results.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { buildPreviousRunReport } from "../factory/restart-report.ts";
import { buildMarkdownReport, formatAgentStates, formatReportDigest } from "./reporting.ts";
import { atomicJson, dispositionPath, dispositionRecord, expectationFor, parseCompletion, parseWorkerReady, processAlive, readJson, readyPath, resultPath, type BootstrapManifest, type WorkerConfig } from "./session-store.ts";
import { commandFromConfig, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

const PI_FACTORY_BIN = join(resolve(import.meta.dirname, ".."), "pi-factory");
const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };
const ANSWER = "All done! Everything passes.";
const NOISE = "npm warn deprecated glob@7";

const skip = !existsSync("/proc/self/fd") && "delegate transcripts require /proc/self/fd";

function setup(t: test.TestContext, terminal: object = { subtype: "success", is_error: false, result: ANSWER }) {
	// The Delegate node's runner needs the system tools and user bus that confirm its process group has stopped.
	const bus = Object.fromEntries(["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
	const f = serviceFixture(t, ["builder"], { env: bin => ({ ...bus, PATH: `${bin}:${process.env.PATH ?? ""}`, ANTHROPIC_API_KEY: "fake-claude-key" }) });
	// A Delegate node whose harness succeeds, with an answer that sounds like success.
	writeFileSync(join(f.root, "bin", "claude"), `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-headline", claude_code_version: "2.1.346" }));
console.log(JSON.stringify({ type: "result", session_id: "s-headline", ...${JSON.stringify(terminal)} }));
`, { mode: 0o755 });
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const authority = createManagerAuthority({ pi_session_id: "headline-session" });
	t.after(() => revokeManagerAuthority(authority));
	const env = {
		PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: f.home, XDG_DATA_HOME: join(f.root, "xdg"),
		PI_CODING_AGENT_DIR: join(f.root, "agent"), PI_FACTORY_STATE_DIR: f.root, PI_BOOTSTRAP_STATE_DIR: f.stateDir,
		PI_FACTORY_COORDINATION_DIR: f.root, PI_FACTORY_DAEMON_SOCKET: join(f.root, "absent.sock"),
	};
	const cli = (...args: string[]) => {
		const result = spawnSync(PI_FACTORY_BIN, args, { encoding: "utf8", env, timeout: 30_000 });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	const launch = async (name: string, agents: any[]) => {
		const published = ops({ action: "publish", name, draft: { project_cwd: f.cwd, topology: "graph", task: "Report failures", agents }, sessionModel });
		ops({ action: "resume", factory_id: published.factory_id, authority });
		const input = ops({ action: "submit", factory_id: published.factory_id, authority, reference: `${name}-1`, brief: "Work" });
		const run = await ops({ action: "launch", factory_id: published.factory_id, authority });
		return { factoryId: published.factory_id, input, run };
	};
	const viewer = (body: (get: (path: string) => Promise<any>) => Promise<void>) => verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin"), PI_BOOTSTRAP_STATE_DIR: f.stateDir }, home: f.home } },
		server => body(async path => (await fetch(`${server.url}${path}`)).json()),
	);
	return { ...f, statePath, coordinationPath, ops, authority, cli, launch, viewer };
}

/** Command nodes run in this process (their Host tab is fake); the Delegate node's headless runner runs on its own. */
async function runNodes(t: test.TestContext, manifest: BootstrapManifest) {
	for (const entry of manifest.pane_manifest.filter(entry => entry.kind === "command")) {
		const command = commandFromConfig(t, join(manifest.session_dir, `${entry.instance_id}.config.json`));
		await command.start();
		await command.beforeStart();
	}
	const done = () => manifest.pane_manifest.every(entry => existsSync(resultPath(manifest.session_dir, entry.instance_id))
		&& (entry.kind !== "delegate" || !processAlive(parseWorkerReady(readJson(readyPath(manifest.session_dir, entry.instance_id))))));
	const deadline = Date.now() + 20_000;
	while (!done() && Date.now() < deadline) await delay(25);
	assert.ok(done(), "node runners did not finish");
}

test("a failed settled Command node and Delegate node headline their own cause everywhere", { skip }, async t => {
	const f = setup(t);
	const noisy = (script: string) => ({ kind: "command", command: process.execPath, args: ["-e", `process.stderr.write(${JSON.stringify(NOISE)}); ${script}`] });
	const { factoryId, input, run } = await f.launch("noisy", [
		{ node_id: "check", ...noisy(`console.log("FAIL: 2 assertions failed"); process.exitCode = 1;`), sub_task: "Check" },
		{ node_id: "contract", ...noisy(""), sub_task: "Contract", output_contract: { required_artifact_paths: ["missing.txt"] } },
		{ node_id: "review", kind: "delegate", sub_task: "Review", delegate: { harness: "claude", auth: "api_key" }, output_contract: { required_artifact_paths: ["missing.md"] } },
	]);
	await runNodes(t, run.manifest);
	assert.match(f.cli("status", factoryId).replace(/\s+/g, " "), /Command exited with code 1.*FAIL: 2 assertions failed/, "an unsettled run shows the same cause");
	const settled = await f.ops({ action: "settle_run", factory_id: factoryId, authority: f.authority });
	assert.equal(settled.settled, true, settled.reason);
	const completions = new Map(run.manifest.pane_manifest.map(entry => [entry.node_id,
		parseCompletion(readJson(resultPath(run.manifest.session_dir, entry.instance_id)), expectationFor(run.manifest, entry))]));
	const review = completions.get("review")!;
	assert.equal(review.result.summary, "Delegate result failed validation");
	assert.equal(review.delegate_evidence?.last_response, ANSWER, "the final answer is the last response even when only the terminal result carries it");
	assert.equal(review.delegate_evidence?.provider_error, undefined, "the provider reported no error");

	const causes: Record<string, RegExp> = {
		check: /^Command exited with code 1$/,
		contract: /^Command exited 0 but failed contract\/verification: /,
		review: /^Delegate result failed validation$/,
	};
	const receipt = JSON.parse(f.cli("receipt", factoryId, input.reference, "--json"));
	const failures = new Map<string, any>(receipt.runs[0].nodes.map((node: any) => [node.node_id, node.failure]));
	for (const [node, cause] of Object.entries(causes)) assert.match(failures.get(node).summary, cause);
	assert.match(failures.get("check").detail, /npm warn.*FAIL: 2 assertions failed/, "stderr and stdout stay available as detail");
	assert.equal(failures.get("check").detail.split(NOISE).length, 2, "stderr is not repeated");
	assert.match(failures.get("contract").detail, /npm warn/);

	for (const args of [["status", factoryId], ["status", factoryId, "--verbose"]]) {
		const text = f.cli(...args).replace(/\s+/g, " ");
		assert.match(text, /check(?: \([^)]*\))?[^↳]*?Command exited with code 1; Detail: .*FAIL: 2 assertions failed/);
		assert.match(text, /Command exited 0 but failed contract\/verification/);
		assert.match(text, new RegExp(`Delegate result failed validation.*Last response: ${ANSWER.replace("!", "\\!")}`));
		assert.doesNotMatch(text, /Provider error/);
	}
	const json = JSON.parse(f.cli("status", factoryId, "--json"));
	assert.match(json.node_diagnostics.check.failure.summary, causes.check!);
	assert.equal(json.node_diagnostics.review.failure.last_response, ANSWER);
	const list = f.cli("status");
	assert.match(list, /(check: Command exited with code 1|contract: Command exited 0 but failed|review: Delegate result failed validation)/);
	assert.doesNotMatch(list, /npm warn|All done/);
	const text = f.cli("receipt", factoryId, input.reference);
	assert.match(text, new RegExp(`Last response: ${ANSWER.replace("!", "\\!")}`));
	assert.equal(text.split(ANSWER).length, 2, "the last response is printed once");
	assert.equal(text.split("Command exited with code 1").length, 2, "the cause is printed once");

	await f.viewer(async get => {
		const base = `/api/factories/${factoryId}`;
		const live = await get(`${base}/live`);
		assert.match(live.graph.failure_cause, /^(check: Command exited with code 1|contract: Command exited 0 but failed|review: Delegate result failed validation)/);
		const queue = await get(`${base}/queue?filter=all`);
		assert.doesNotMatch(queue.entries[0].failure_cause, /npm warn|All done/);
		const output = await get(`${base}/output?node=review`);
		assert.equal(output.attempts[0].summary, "Delegate result failed validation");
		assert.equal(output.attempts[0].last_response, ANSWER);
		assert.equal(output.attempts[0].provider_error, undefined);
		const receipts = await get(`${base}/receipts?reference=${input.reference}`);
		assert.match(receipts.runs[0].nodes.find((node: any) => node.node_id === "check").failure.summary, causes.check!);
	});

	const states = formatAgentStates((await f.service.status(run.task_id, f.cwd)).agents);
	assert.match(states, /\(check \(command\)\):.*Command exited with code 1.*Stderr: npm warn/);
	assert.match(states, new RegExp(`\\(review\\):.*Last response: ${ANSWER.replace("!", "\\!")}`));

	// Direct reports and the next Restart's report take the same cause, with stderr labelled as stderr.
	const results = [...completions.values()].map(completion => ({ ...completion.result, ...(completion.delegate_evidence ? { delegate_evidence: completion.delegate_evidence } : {}) }));
	for (const report of [formatReportDigest(results), buildMarkdownReport(results)]) {
		assert.match(report, /Command exited with code 1/);
		assert.doesNotMatch(report, /Command failure/);
	}
	assert.match(formatReportDigest(results), /Command exited with code 1 — Stderr: npm warn/);
	const restart = buildPreviousRunReport({
		factoryId, inputId: input.input_id, fromAttemptId: run.attempt_id, fromTaskId: run.task_id, boundVersion: input.bound_version,
		canonicalCheckout: f.cwd, factoryDbPath: f.statePath, coordDbPath: f.coordinationPath,
		definition: f.ops({ action: "inspect", factory_id: factoryId }).definition!,
		restartId: "rst-headline", restartSeq: 1, maxRestarts: 1, outcome: "failed", observedReason: "Nodes failed",
	});
	assert.equal(restart.ok, true, restart.ok ? undefined : restart.reason);
	if (!restart.ok) return;
	assert.match(restart.report.report_text, /reported failure\): Command exited with code 1/);
	assert.match(restart.report.report_text, /Stderr: npm warn/);
	assert.match(restart.report.report_text, /Stdout: FAIL: 2 assertions failed/);
	assert.equal(restart.report.report_text.split("FAIL: 2 assertions failed").length, 2, "stdout is carried once");
	assert.doesNotMatch(restart.report.report_text, /Command failure/);

	// A Deleted factory's retained run stays readable from the command, still presented as deleted.
	await f.ops({ action: "delete", factory_id: factoryId, authority: f.authority, confirm: async () => true });
	const deleted = f.cli("status", factoryId).replace(/\s+/g, " ");
	assert.match(deleted, /deleted at /);
	assert.match(deleted, /Factory was permanently deleted/);
	assert.match(deleted, /Command exited with code 1/);
	assert.doesNotMatch(deleted, /NEEDS YOU/);
	const deletedJson = JSON.parse(f.cli("status", factoryId, "--json"));
	assert.equal(deletedJson.factory.deleted, true);
	assert.equal(deletedJson.needs_you, false);
	assert.equal(deletedJson.graph.evidence, "available");
	assert.deepEqual(deletedJson.nodes.map((node: any) => node.id).sort(), ["check", "contract", "review"]);
});

test("status keeps a succeeded settled run compact unless --verbose", { skip }, async t => {
	const f = setup(t);
	const { factoryId, run } = await f.launch("clean", [
		{ node_id: "compile-step", kind: "command", command: process.execPath, args: ["-e", "console.log('built')"], sub_task: "Compile" },
	]);
	await runNodes(t, run.manifest);
	const settled = await f.ops({ action: "settle_run", factory_id: factoryId, authority: f.authority });
	assert.equal(settled.settled, true, settled.reason);
	assert.doesNotMatch(f.cli("status", factoryId), /compile-step|Run graph/);
	assert.match(f.cli("status", factoryId, "--verbose"), /compile-step/);
});

test("status prints a Delegate node's API error once", { skip }, async t => {
	const apiError = "API Error: 401 invalid x-api-key";
	const f = setup(t, { subtype: "success", is_error: true, api_error_status: 401, result: apiError });
	const { factoryId, input, run } = await f.launch("rejected", [
		{ node_id: "review", kind: "delegate", sub_task: "Review", delegate: { harness: "claude", auth: "api_key" } },
	]);
	await runNodes(t, run.manifest);
	for (const args of [["status", factoryId], ["status", factoryId, "--verbose"]]) {
		const text = f.cli(...args).replace(/\s+/g, " ");
		assert.equal(text.split(apiError).length, 2, text);
		assert.match(text, new RegExp(`Provider error: ${apiError}`));
		assert.match(text, /Delegate error: /);
	}
	const settled = await f.ops({ action: "settle_run", factory_id: factoryId, authority: f.authority });
	assert.equal(settled.settled, true, settled.reason);
	const receipt = f.cli("receipt", factoryId, input.reference);
	assert.equal(receipt.split(apiError).length, 2, receipt);
	assert.match(receipt, /Delegate error: /);
});

test("node output gives a failed Command node the cause status gives, when none was recorded as text", { skip }, async t => {
	const f = setup(t);
	const failing = { kind: "command", command: process.execPath, args: ["-e", "process.exitCode = 1"] };
	const { factoryId, run } = await f.launch("unworded", [
		{ node_id: "disposed", ...failing, sub_task: "Disposed" },
		{ node_id: "unsummarized", ...failing, sub_task: "Unsummarized" },
	]);
	const { session_dir: dir, pane_manifest: [disposed, unsummarized] } = run.manifest;
	// Only the second node runs. The first has a disposition with no reason, the second a result with an empty summary.
	const command = commandFromConfig(t, join(dir, `${unsummarized!.instance_id}.config.json`));
	await command.start();
	await command.beforeStart();
	const spawnError = "spawn missing-tool ENOENT";
	const record = readJson<any>(resultPath(dir, unsummarized!.instance_id));
	record.result.command_evidence.spawn_error = spawnError;
	record.result.summary = "";
	atomicJson(resultPath(dir, unsummarized!.instance_id), record);
	atomicJson(dispositionPath(dir, disposed!.instance_id), dispositionRecord(readJson<WorkerConfig>(join(dir, `${disposed!.instance_id}.config.json`)), "needs_attention", "", [], new Date().toISOString(), record.result.command_evidence));
	const json = JSON.parse(f.cli("status", factoryId, "--json"));
	assert.equal(json.node_diagnostics.unsummarized.failure.summary, spawnError);
	await f.viewer(async get => {
		for (const [node, field] of [["disposed", "disposition_reason"], ["unsummarized", "summary"]] as const) {
			const output = await get(`/api/factories/${factoryId}/output?node=${node}`);
			assert.equal(output.attempts[0][field], spawnError, JSON.stringify(output.attempts[0]));
		}
	});
});

test("an Agent that stopped without an Attempt output, and a cancelled Node, headline the recorded reason", async t => {
	const f = setup(t);
	const { factoryId, run } = await f.launch("crashed", [
		{ node_id: "build", persona: "builder", sub_task: "Build" },
		{ node_id: "ship", persona: "builder", sub_task: "Ship" },
	]);
	const { session_dir: dir, pane_manifest: [build, ship] } = run.manifest;
	const worker = workerFromConfig(t, join(dir, `${build!.instance_id}.config.json`), { model: { provider: sessionModel.provider, id: sessionModel.id } });
	await worker.start();
	await worker.beforeStart();
	await worker.hooks.get("message_end")!({ message: { role: "assistant", content: [{ type: "text", text: ANSWER }] } });
	await worker.hooks.get("agent_settled")!({ aborted: false });
	const cancelReason = "Cancelled by the operator";
	writeFileSync(join(dir, `${ship!.instance_id}.error.json`), JSON.stringify({ error: "Worker was aborted", supplemental_cancellation: true, last_response: ANSWER }));
	atomicJson(dispositionPath(dir, ship!.instance_id), dispositionRecord(readJson<WorkerConfig>(join(dir, `${ship!.instance_id}.config.json`)), "cancelled", cancelReason, [], new Date().toISOString()));

	const crash = "Worker settled without calling bootstrap_complete";
	for (const args of [["status", factoryId], ["status", factoryId, "--verbose"]]) {
		const text = f.cli(...args).replace(/\s+/g, " ");
		assert.match(text, new RegExp(`${crash} \\(recorded error, unconfirmed\\); Last response: All done`));
		assert.match(text, new RegExp(`${cancelReason}[^↳]*Last response: All done`));
	}
	const json = JSON.parse(f.cli("status", factoryId, "--json"));
	assert.equal(json.node_diagnostics.build.failure.summary, crash);
	assert.equal(json.node_diagnostics.build.failure.last_response, ANSWER);
	assert.equal(json.node_diagnostics.ship.failure.summary, cancelReason);
	const list = f.cli("status");
	assert.match(list, new RegExp(`build: ${crash}`));
	assert.doesNotMatch(list, /All done/);
	await f.viewer(async get => {
		const live = await get(`/api/factories/${factoryId}/live`);
		assert.equal(live.graph.failure_cause, `build: ${crash}`);
		const output = await get(`/api/factories/${factoryId}/output?node=build`);
		assert.equal(output.attempts[0].last_response, ANSWER);
		assert.equal(output.attempts[0].error_message, crash);
		const cancelled = await get(`/api/factories/${factoryId}/output?node=ship`);
		assert.equal(cancelled.attempts[0].disposition_reason, cancelReason);
		assert.equal(cancelled.attempts[0].error_message, "Worker was aborted");
		assert.equal(cancelled.attempts[0].last_response, ANSWER);
	});
	const long = `${"long trace ".repeat(30)}END-OF-TRACE`;
	writeFileSync(join(dir, `${build!.instance_id}.error.json`), JSON.stringify({ ...readJson<object>(join(dir, `${build!.instance_id}.error.json`)), provider_error: long }));
	assert.doesNotMatch(f.cli("status", factoryId), /END-OF-TRACE/, "the default view excerpts");
	assert.match(f.cli("status", factoryId, "--verbose").replace(/\s+/g, " "), /END-OF-TRACE/);
});

test("bootstrap_status redacts a result's artifact paths from its runner errors", { skip }, async t => {
	const f = setup(t);
	const { run } = await f.launch("private", [
		{ node_id: "check", kind: "command", command: process.execPath, args: ["-e", "process.exitCode = 1"], sub_task: "Check" },
	]);
	await runNodes(t, run.manifest);
	const { session_dir: dir, pane_manifest: [check] } = run.manifest;
	const artifact = "reports/private-findings.txt";
	const record = readJson<any>(resultPath(dir, check!.instance_id));
	record.result.artifacts = [{ type: "file", path: artifact }];
	record.result.command_evidence.spawn_error = `cannot open ${artifact}`;
	atomicJson(resultPath(dir, check!.instance_id), record);
	const states = formatAgentStates((await f.service.status(run.task_id, f.cwd)).agents);
	assert.match(states, /Command error: cannot open \[redacted-path\]/);
	for (const text of [states, formatReportDigest([record.result]), buildMarkdownReport([record.result])]) {
		assert.match(text, /spawn_error=cannot open \[redacted-path\]/, "the command evidence line is redacted too");
		assert.doesNotMatch(text, /cannot open reports/);
	}
});
