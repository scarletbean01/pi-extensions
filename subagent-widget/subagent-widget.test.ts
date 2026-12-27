/**
 * Run with: timeout 300 node --test --experimental-strip-types --test-force-exit --test-timeout=60000 subagent-widget/subagent-widget.test.ts
 * These tests cross the extension entry point; Pi packages are stubbed, while the extension and fake executable are real.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir as mkdirAsync } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const helperPath = fileURLToPath(new URL("./strip-pi-docs.mjs", import.meta.url));
import { createFakeHost, createFakePi, getOption, getVisibleWidth, loadSubagentWidget, waitFor, withFakePiEnvironment } from "./subagent-widget.test-helpers.ts";

const textEvent = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
const toolEvent = { type: "tool_execution_start", toolName: "read" };
const assistantMessageEnd = (
	text: string,
	usage?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number; cost?: { total?: number } },
	extra?: { stopReason?: string; errorMessage?: string },
) => ({
	type: "message_end",
	message: {
		role: "assistant",
		content: [{ type: "text", text }],
		...(usage ? { usage } : {}),
		...(extra ?? {}),
	},
});

test("/sub launches the fake pi and delivers final assistant message after normal exit", async t => {
	const fake = createFakePi({ events: [textEvent("first "), toolEvent, textEvent("answer"), assistantMessageEnd("first answer")] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	assert.equal(host.ctx.cwd, fake.cwd);
	await withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "test" }));
	await withFakePiEnvironment(fake, async () => assert.doesNotReject(host.emit("session_shutdown", { reason: "test" })));
	await withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "test" }));
	host.setActiveTools(["probe-tool"]);
	assert.deepEqual(host.getActiveTools(), ["probe-tool"]);
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, 1);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("summarize the fixture", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "normal result message");
	const invocation = await waitFor(() => fake.invocations()[0], "fake pi invocation");
	assert.equal(invocation.cwd, fake.cwd);
	assert.equal(invocation.argv.includes("--no-skills"), true);
	assert.equal(invocation.argv.includes("--no-mcp"), true);
	assert.equal(invocation.argv.includes("--no-prompt-templates"), true);
	assert.equal(invocation.argv.includes("--no-themes"), true);
	assert.equal(invocation.argv.includes("--no-context-files"), false, "project AGENTS.md and CLAUDE.md files remain available");
	assert.equal(getOption(invocation.argv, "--extension"), helperPath, "load the shipped helper, not a new temporary extension");
	assert.match(invocation.childExtension ?? "", /<docs>/);
	assert.match(invocation.childExtension ?? "", /before_agent_start/);
	assert.equal(invocation.docsFilteredPrompt, "base instructions\n\nother context");
	assert.equal(invocation.argv.includes("--offline"), true);
	assert.equal(getOption(invocation.argv, "--tools"), "read,grep,find,ls");
	assert.ok(invocation.argv.indexOf("--") >= 0);
	assert.equal(invocation.argv.indexOf("--"), invocation.argv.length - 2);
	assert.equal(invocation.env.SUBAGENT_TEST_MARKER, "preserved-env-value");
	assert.equal(invocation.env.HOME, fake.home);
	assert.equal(invocation.env.HTTP_PROXY, "http://proxy-http.example:8080");
	assert.equal(invocation.env.HTTPS_PROXY, "http://proxy.example:8080");
	assert.equal(invocation.env.NO_PROXY, "localhost,.example.test");
	assert.equal(invocation.env.NODE_EXTRA_CA_CERTS, "/fixture/ca.pem");
	assert.equal(invocation.env.SSL_CERT_FILE, "/fixture/ssl-cert.pem");
	assert.equal(invocation.env.COPILOT_GITHUB_TOKEN, "fixture-copilot-token");
	assert.equal(invocation.env.CUSTOM_PROVIDER_KEY, "fixture-custom-provider-key");
	assert.equal(invocation.env.PI_CACHE_RETENTION, "long");
	assert.equal(invocation.env.LANG, "en_US.UTF-8");
	assert.equal(invocation.env.AI_AGENT, "pi");
	assert.equal(invocation.env.PI_CODING_AGENT, "true");
	for (const name of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL", "SUBAGENT_PI_BINARY", "PI_SUBAGENT_PERSONA_PROMPT"]) {
		assert.equal(invocation.env[name], undefined, `${name} must not enter the child environment`);
	}
	assert.equal(invocation.argv.at(-1), "summarize the fixture");
	const sessionFile = getOption(invocation.argv, "--session");
	assert.equal(sessionFile?.startsWith(`${fake.sessionsDir}/`), true, "the session path stays under the temporary session directory");
	assert.equal(sessionFile?.slice(0, sessionFile.lastIndexOf("/")), fake.sessionsDir);
	assert.ok(existsSync(fake.sessionsDir), "the session directory is redirected under the temporary HOME");
	assert.ok(host.thinkingLevelCalls > 0, "the fake API records thinking-level reads");
	const widgetFactory = host.getWidgetFactory("subagents");
	assert.equal(typeof widgetFactory, "function", "the fake UI exposes the single combined subagents widget factory");
	const widget = widgetFactory({}, { fg: (_color: string, text: string) => text });
	const renderedLines = widget.render(80);
	assert.ok(Array.isArray(renderedLines), "the widget factory returns rendered lines at the requested width");
	assert.ok(renderedLines.some(line => line.includes("#1") && line.includes("first answer")));
	assert.equal(sent.message.customType, "subagent-result");
	assert.match(sent.message.content, /Result:\nfirst answer/);
	assert.deepEqual(sent.options, { deliverAs: "followUp", triggerTurn: true });
});

test("subagent_create launches the fake pi, returns terminate: true, and includes stderr on non-zero exit", async t => {
	const fake = createFakePi({
		events: [textEvent("partial result"), assistantMessageEnd("partial result")],
		stderr: "fake failure detail\n",
		exitCode: 7,
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	assert.match(create.parameters.properties.skills.items.description, /launch only/);
	assert.match(create.parameters.properties.writeAccess.description, /launch only/);
	const launch = await withFakePiEnvironment(fake, () => create.execute("call-1", { task: "inspect failing task", thinking: "high" }, undefined, undefined, host.ctx));
	assert.match(launch.content[0].text, /Subagent #1 spawned/);
	assert.equal(launch.terminate, true);
	const sent = await waitFor(() => host.sentMessages[0], "error result message");
	const invocation = (await waitFor(() => fake.invocations()[0], "fake pi invocation"));
	assert.equal(invocation.argv.at(-1), "inspect failing task");
	assert.equal(sent.message.customType, "subagent-result");
	assert.match(sent.message.content, /partial result/);
	assert.match(sent.message.content, /fake failure detail/);
	assert.deepEqual(sent.options, { deliverAs: "followUp", triggerTurn: true });
});

test("subagent_create reports a synchronous spawn failure",  async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const result = await withFakePiEnvironment(fake, () => create.execute("nul-task", {
		task: "invalid\u0000task", thinking: "low",
	}, undefined, undefined, host.ctx));
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /Could not launch subagent.*(?:ERR_INVALID_ARG_VALUE|null bytes)/);
	const widgetFactory = host.getWidgetFactory("subagents");
	const widget = widgetFactory({}, { fg: (_color: string, text: string) => text });
	assert.ok(widget.render(80).some((line: string) => line.includes("✗")));
	assert.deepEqual(fake.invocations(), []);
});

test("a failed NUL continuation keeps prior done status/result, notes it in list, and stays recoverable", async t => {
	const fake = createFakePi({ events: [textEvent("initial answer"), assistantMessageEnd("initial answer")] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const list = host.tools.get("subagent_list");
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("initial task", host.ctx));
	await waitFor(() => host.sentMessages[0], "initial subagent completion");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 invalid\u0000prompt", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && /Could not launch subagent.*(?:ERR_INVALID_ARG_VALUE|null bytes)/.test(item.message)));
	const widgetFactory = host.getWidgetFactory("subagents");
	const widget = widgetFactory({}, { fg: (_color: string, text: string) => text });
	const lines = widget.render(120);
	assert.ok(lines.some((line: string) => line.includes("✓")));
	assert.ok(lines.some((line: string) => line.includes("initial answer")));
	assert.equal(lines.some((line: string) => line.includes("Could not launch subagent")), false);
	const listedAfterFail = await list.execute("l1", {}, undefined, undefined, host.ctx);
	assert.match(listedAfterFail.content[0].text, /#1 \[DONE\].*\[last continue failed: Could not launch subagent/);
	assert.equal(fake.invocations().length, 1, "the invalid continuation never starts a child");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 valid follow-up", host.ctx));
	await waitFor(() => host.sentMessages[1], "valid continuation after spawn failure");
	assert.equal(fake.invocations().length, 2);
	const listedAfterRetry = await list.execute("l2", {}, undefined, undefined, host.ctx);
	assert.match(listedAfterRetry.content[0].text, /#1 \[DONE\] \(Turn 2,/);
	assert.doesNotMatch(listedAfterRetry.content[0].text, /last continue failed/);
});

test("launches keep prompts literal and add only requested skills and write tools", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const subCommand = host.commands.get("sub");
	assert.match(subCommand.description, /--skills/);
	assert.match(subCommand.description, /--write/);
	assert.match(subCommand.description, /\[--\]/);
	assert.match(subCommand.description, /only to this launch/);
	assert.match(host.commands.get("subcont").description, /--skills/);
	assert.match(host.commands.get("subcont").description, /--write/);
	assert.match(host.commands.get("subcont").description, /only to this turn/);
	const create = host.tools.get("subagent_create");
	for (const name of ["alpha", "beta", "gamma"]) host.addPiCommand({
		name: `skill:${name}`, source: "skill", sourceInfo: { path: `/fixture/skills/${name}/SKILL.md` },
	});
	assert.ok(create.parameters.properties.skills);
	assert.ok(create.parameters.properties.writeAccess);
	await withFakePiEnvironment(fake, () => subCommand.handler("--skills alpha,beta --write -literal prompt", host.ctx));
	await withFakePiEnvironment(fake, () => create.execute("call-1", {
		task: "@literal-prompt", thinking: "low", skills: ["gamma"], writeAccess: false,
	}, undefined, undefined, host.ctx));
	await waitFor(() => fake.invocations().length >= 2 ? true : undefined, "both launches");
	const first = fake.invocations().find(invocation => invocation.argv.at(-1) === "-literal prompt")!;
	const second = fake.invocations().find(invocation => invocation.stdin === "@literal-prompt")!;
	assert.equal(first.argv.filter(arg => arg === "--skill").length, 2);
	assert.deepEqual(first.argv.filter(arg => arg.startsWith("/fixture/skills/")), ["/fixture/skills/alpha/SKILL.md", "/fixture/skills/beta/SKILL.md"]);
	assert.equal(getOption(first.argv, "--tools"), "read,grep,find,ls,bash,edit,write");
	assert.equal(first.argv.at(-1), "-literal prompt");
	assert.ok(first.argv.includes("--"));
	assert.equal(second.argv.filter(arg => arg === "--skill").length, 1);
	assert.ok(second.argv.includes("/fixture/skills/gamma/SKILL.md"));
	assert.equal(getOption(second.argv, "--tools"), "read,grep,find,ls");
	assert.equal(second.stdin, "@literal-prompt");
	assert.equal(second.argv.at(-1), "--");
	assert.ok(second.argv.includes("--"));
	await withFakePiEnvironment(fake, () => subCommand.handler("-- --literal prompt", host.ctx));
	const doubleDash = await waitFor(() => fake.invocations().find(invocation => invocation.argv.at(-1) === "--literal prompt"), "double-dash prompt launch");
	assert.equal(doubleDash.stdin, "");
	await waitFor(() => fake.exits().length >= 3 && host.sentMessages[0] ? true : undefined, "all literal-prompt children to exit cleanly");
});

test("notify-only is per command turn and never sends its answer to the model", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("private answer")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--notify-only private task", host.ctx));
	const entry = await waitFor(() => host.entries[0], "transcript-only entry");
	assert.match(host.entryRenderers.get(entry.customType)!({ data: entry.data }, { expanded: false }).render(80), /private answer/);
	assert.equal(host.sentMessages.length, 0);
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("continue", { id: 1, prompt: "follow up" }, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[0], "normal model-dispatched continuation");
	assert.equal(host.entries.length, 1);
});

test("unknown skills return errors before tool or command launches", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const result = await withFakePiEnvironment(fake, () => create.execute("unknown-skill", {
		task: "inspect something", thinking: "low", skills: ["missing-skill"],
	}, undefined, undefined, host.ctx));
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /Unknown skill.*missing-skill/);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--skills missing-skill inspect something", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && item.message.includes("Unknown skill") && item.message.includes("missing-skill")));
	assert.deepEqual(fake.invocations(), []);
	assert.equal(host.widgets.size, 0);
});

test("tool skill paths are absolute and missing paths are rejected before launch", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const skillDirectory = join(fake.cwd, "local-skills", "path-skill");
	mkdirSync(skillDirectory, { recursive: true });
	writeFileSync(join(skillDirectory, "SKILL.md"), "---\nname: path-skill\ndescription: fixture\n---\n");
	await withFakePiEnvironment(fake, () => create.execute("path-skill", {
		task: "inspect path skill", thinking: "low", skills: ["local-skills/path-skill"],
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[0], "path skill launch completion");
	const invocation = await waitFor(() => fake.invocations()[0], "path skill invocation");
	assert.ok(invocation.argv.includes(skillDirectory));
	const result = await withFakePiEnvironment(fake, () => create.execute("missing-path", {
		task: "inspect missing skill", thinking: "low", skills: ["missing-skill-path"],
	}, undefined, undefined, host.ctx));
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /Unknown skill.*missing-skill-path/);
	assert.equal(fake.invocations().length, 1);
});

test("tool rejects empty and whitespace-only skill names", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	for (const skill of ["", "   "]) {
		const result = await withFakePiEnvironment(fake, () => create.execute(`empty-${skill.length}`, {
			task: "inspect empty skill", thinking: "low", skills: [skill],
		}, undefined, undefined, host.ctx));
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /Skill name or path must not be empty/);
	}
	assert.deepEqual(fake.invocations(), []);
});

test("/sub rejects values attached to the --write flag", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--write=anything inspect something", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && item.message.includes("--write does not take a value")));
	assert.deepEqual(fake.invocations(), []);
});

test("child-extension preparation failures mark create and continuation launches as errors", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const createWidget = await loadSubagentWidget();
	let failSetup = true;
	const extension = (pi: any, options: any) => createWidget(pi, {
		...options,
		resolveChildDocsExtension: () => {
			if (failSetup) throw new Error("EISDIR fixture");
			return helperPath;
		},
	});
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const continuation = host.tools.get("subagent_continue");
	const result = await withFakePiEnvironment(fake, () => create.execute("temp-failure", {
		task: "inspect something", thinking: "low",
	}, undefined, undefined, host.ctx));
	assert.equal(result.isError, true);
	assert.match(result.content[0].text, /Could not prepare subagent launch.*EISDIR/);
	const widgetFactory = host.getWidgetFactory("subagents");
	assert.equal(typeof widgetFactory, "function");
	const widget = widgetFactory({}, { fg: (_color: string, text: string) => text });
	assert.ok(widget.render(80).some((line: string) => line.includes("✗")));
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("command failure", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && item.message.includes("Could not prepare subagent launch") && item.message.includes("EISDIR")));
	failSetup = false;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("finished subagent", host.ctx));
	await waitFor(() => host.sentMessages[0], "subagent for continuation setup failure");
	failSetup = true;
	const continuationResult = await withFakePiEnvironment(fake, () => continuation.execute("continue-failure", {
		id: 3, prompt: "tool continuation failure",
	}, undefined, undefined, host.ctx));
	assert.equal(continuationResult.isError, true);
	assert.match(continuationResult.content[0].text, /Could not prepare subagent launch.*EISDIR/);
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("3 command continuation failure", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && item.message.includes("Could not prepare subagent launch") && item.message.includes("EISDIR")));
	assert.deepEqual(fake.invocations().length, 1, "only the valid initial subagent was spawned");
	const continuationWidget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	assert.ok(continuationWidget.render(80).some((line: string) => line.includes("#3") && line.includes("✓")));
	const listed = await host.tools.get("subagent_list").execute("l1", {}, undefined, undefined, host.ctx);
	assert.match(listed.content[0].text, /#3 \[DONE\].*\[last continue failed: Could not prepare subagent launch/);
});

test("/subcont starts another turn with the original session file", async t => {
	const fake = createFakePi({ events: [textEvent("turn result"), assistantMessageEnd("turn result")] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--model vendor/first --thinking high initial task", host.ctx));
	await waitFor(() => host.sentMessages[0], "first turn completion");
	const first = await waitFor(() => fake.invocations()[0], "first invocation");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 follow-up task", host.ctx));
	await waitFor(() => host.sentMessages[1], "continued turn completion");
	const second = await waitFor(() => fake.invocations()[1], "second invocation");
	assert.equal(first.argv.at(-1), "initial task");
	assert.equal(second.argv.at(-1), "follow-up task");
	assert.equal(getOption(second.argv, "--session"), getOption(first.argv, "--session"));
	assert.equal(getOption(second.argv, "--model"), "vendor/first");
	assert.equal(getOption(second.argv, "--thinking"), "high");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --model vendor/second --thinking xhigh override task", host.ctx));
	await waitFor(() => host.sentMessages[2], "overridden continuation completion");
	const third = await waitFor(() => fake.invocations()[2], "overridden continuation invocation");
	assert.equal(getOption(third.argv, "--model"), "vendor/second");
	assert.equal(getOption(third.argv, "--thinking"), "xhigh");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 stored override task", host.ctx));
	await waitFor(() => host.sentMessages[3], "stored continuation completion");
	const fourth = await waitFor(() => fake.invocations()[3], "stored continuation invocation");
	assert.equal(getOption(fourth.argv, "--model"), "vendor/second");
	assert.equal(getOption(fourth.argv, "--thinking"), "xhigh");
	assert.match(host.sentMessages[1].message.content, /\(Turn 2\)/);
});

test("subagent_continue reuses its stored model and thinking level without overrides", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const continuation = host.tools.get("subagent_continue");
	host.addPiCommand({ name: "skill:follow-up", source: "skill", sourceInfo: { path: "/fixture/skills/follow-up/SKILL.md" } });
	assert.equal(continuation.parameters.properties.thinking.optional, true);
	assert.match(continuation.parameters.properties.model.description, /stored model/);
	assert.match(continuation.parameters.properties.thinking.description, /this and later turns/);
	assert.doesNotMatch(continuation.parameters.properties.model.description, /parent caller/);
	assert.match(continuation.parameters.properties.skills.items.description, /turn only/);
	assert.match(continuation.parameters.properties.writeAccess.description, /turn only/);
	assert.ok(continuation.parameters.properties.skills);
	assert.ok(continuation.parameters.properties.writeAccess);
	await withFakePiEnvironment(fake, () => create.execute("create", {
		task: "first task", model: "vendor/stored", thinking: "high",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[0], "created subagent completion");
	await withFakePiEnvironment(fake, () => continuation.execute("continue", {
		id: 1, prompt: "continued task", skills: ["follow-up"], writeAccess: true,
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[1], "continued subagent completion");
	const first = await waitFor(() => fake.invocations()[0], "created invocation");
	const second = await waitFor(() => fake.invocations()[1], "continued invocation");
	assert.equal(getOption(second.argv, "--model"), "vendor/stored");
	assert.equal(getOption(second.argv, "--thinking"), "high");
	assert.equal(getOption(second.argv, "--tools"), "read,grep,find,ls,bash,edit,write");
	assert.ok(second.argv.includes("/fixture/skills/follow-up/SKILL.md"));
	assert.equal(getOption(second.argv, "--session"), getOption(first.argv, "--session"));
	await withFakePiEnvironment(fake, () => continuation.execute("override", {
		id: 1, prompt: "override task", model: "vendor/override", thinking: "xhigh",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[2], "overridden tool continuation completion");
	const third = await waitFor(() => fake.invocations().find(invocation => invocation.argv.at(-1) === "override task"), "overridden tool continuation invocation");
	assert.equal(getOption(third.argv, "--model"), "vendor/override");
	assert.equal(getOption(third.argv, "--thinking"), "xhigh");
	await withFakePiEnvironment(fake, () => continuation.execute("stored", {
		id: 1, prompt: "stored tool task",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[3], "stored tool continuation completion");
	const fourth = await waitFor(() => fake.invocations().find(invocation => invocation.argv.at(-1) === "stored tool task"), "stored tool continuation invocation");
	assert.equal(getOption(fourth.argv, "--model"), "vendor/override");
	assert.equal(getOption(fourth.argv, "--thinking"), "xhigh");
});

test("CRLF, split lines and large ignored events preserve the same streamed and final result", async t => {
	const ignoredEvent = `{"type":"agent_start","label":"message_update","payload":"${"x".repeat(2 * 1024 * 1024)}"}\r\n`;
	const fake = createFakePi({ chunks: [
		'{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"split ',
		`line"}}\r\n${ignoredEvent}{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"clean"}}\r\n{"type":"message_end","message":{"role":`,
		'"assistant","content":[{"type":"text","text":"split lineclean"}]}}\r\n',
	] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("stream fixture", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "framed stream result");
	assert.match(sent.message.content, /Result:\nsplit lineclean/);
	assert.doesNotMatch(sent.message.content, /agent_start|x{100}/);
});

test("/subrm kills a running subagent process and never wakes the parent", async t => {
	const fake = createFakePi({ events: [], delayMs: 30000 });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("long running task", host.ctx));
	const invocation = await waitFor(() => fake.invocations()[0], "running fake pi invocation");
	await host.commands.get("subrm").handler("1", host.ctx);
	await waitFor(() => {
		try { process.kill(invocation.pid, 0); return undefined; } catch { return true; }
	}, "fake pi process to exit");
	const exit = await waitFor(() => fake.exits()[0], "fake pi exit record");
	assert.equal(exit.signal, "SIGTERM");
	assert.equal(exit.code, 143);
	assert.equal(host.widgets.has("subagents"), false);
	assert.ok(host.notifications.some(item => item.message.includes("killed and removed")));
	await new Promise(resolve => setTimeout(resolve, 40));
	assert.equal(host.sentMessages.length, 0);
	assert.equal(host.notifications.some(item => item.message.includes("Subagent #1 error") || item.message.includes("Subagent #1 done")), false);
});

test("multi-turn narration delivers only the last assistant message while keeping widget narration", async t => {
	const fake = createFakePi({
		events: [
			textEvent("Checking files first..."),
			toolEvent,
			assistantMessageEnd("Checking files first...", { input: 100, cacheRead: 20, output: 10, cost: { total: 0.001 } }),
			textEvent("\nFinal answer: 42"),
			assistantMessageEnd("Final answer: 42", { input: 150, cacheRead: 30, output: 15, cost: { total: 0.002 } }),
		],
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("multi turn task", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "multi-turn final message");
	assert.match(sent.message.content, /Final answer: 42/);
	assert.doesNotMatch(sent.message.content, /Checking files first\.\.\./);
	const widgetFactory = host.getWidgetFactory("subagents");
	const widget = widgetFactory({}, { fg: (_color: string, text: string) => text });
	const lines = widget.render(120);
	assert.ok(lines.some((line: string) => line.includes("Final answer: 42")));
});

test("over-limit final message keeps its tail and says it was cut", async t => {
	const longMessage = `HEAD_MARKER_${"a".repeat(9000)}_TAIL_MARKER`;
	const fake = createFakePi({
		events: [textEvent(longMessage), assistantMessageEnd(longMessage)],
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("long output task", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "truncated final message");
	assert.match(sent.message.content, /TAIL_MARKER/);
	assert.doesNotMatch(sent.message.content, /HEAD_MARKER/);
	assert.match(sent.message.content, /truncated/i);
});

test("usage totals are summed across messages and stderr is attached only on non-zero exit", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			"ok-task": {
				events: [
					assistantMessageEnd("step 1", { input: 100, cacheRead: 40, cacheWrite: 15, output: 20, cost: { total: 0.0012 } }),
					{ type: "message_end", message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, usage: { input: 10, cacheRead: 5, cacheWrite: 2, output: 5, cost: { total: 0.0003 } } } },
					assistantMessageEnd("all done", { input: 200, cacheRead: 60, cacheWrite: 25, output: 30, cost: { total: 0.0025 } }),
				],
				stderr: "harmless warning on stderr\n",
				exitCode: 0,
			},
			"fail-task": {
				events: [assistantMessageEnd("failed midway", { input: 50, cacheRead: 0, cacheWrite: 0, output: 12, cost: { total: 0.0005 } })],
				stderr: "fatal crash reason\n",
				exitCode: 5,
			},
		},
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");

	await withFakePiEnvironment(fake, () => create.execute("c1", { task: "ok-task", thinking: "low" }, undefined, undefined, host.ctx));
	const okSent = await waitFor(() => host.sentMessages[0], "ok result");
	assert.match(okSent.message.content, /all done/);
	assert.doesNotMatch(okSent.message.content, /Usage:|ok-task/);
	const details = (await host.tools.get("subagent_list").execute("details", { id: 1 })).content[0].text;
	assert.match(details, /input 310, cacheRead 105, cacheWrite 42, output 55, cost \$0\.0040/);
	assert.ok(details.includes(getOption(fake.invocations()[0].argv, "--session")!));
	assert.doesNotMatch(okSent.message.content, /harmless warning on stderr/);
	assert.doesNotMatch(okSent.message.content, /Stderr:/);

	await withFakePiEnvironment(fake, () => create.execute("c2", { task: "fail-task", thinking: "low" }, undefined, undefined, host.ctx));
	const failSent = await waitFor(() => host.sentMessages[1], "fail result");
	assert.match(failSent.message.content, /failed midway/);
	assert.match(failSent.message.content, /Stderr:\nfatal crash reason/);
});

test("FIFO cap holds queued siblings, skips removed launches, and separates parent turns", async t => {
	const fake = createFakePi({ scenariosByPrompt: { slow: { delayMs: 30000 } } });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, { maxConcurrent: 2 });
	const create = (task: string) => host.tools.get("subagent_create").execute(task, { task, thinking: "low" }, undefined, undefined, host.ctx);
	await withFakePiEnvironment(fake, async () => {
		await create("slow");
		await host.emit("turn_start", {});
		await create("fast");
		assert.match((await create("remove-me")).content[0].text, /queued/);
		assert.match((await create("next")).content[0].text, /queued/);
		await host.commands.get("subrm").handler("3", host.ctx);
	});
	const msg = await waitFor(() => host.sentMessages[0], "second turn without slow worker");
	assert.match(msg.message.content, /#2 finished/);
	assert.match(msg.message.content, /#4 finished/);
	assert.doesNotMatch(msg.message.content, /#1|#3/);
	assert.equal(fake.invocations().length, 3);
	assert.equal(fake.invocations().some(inv => inv.argv.at(-1) === "remove-me"), false);
	await host.commands.get("subclear").handler("", host.ctx);
});

test("a child that exits while a background process holds its pipes still settles and frees its slot", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			holder: { events: [assistantMessageEnd("held")], backgroundHoldMs: 3000 },
			next: { events: [assistantMessageEnd("after")] },
		},
	});
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, { maxConcurrent: 1, drainGraceMs: 80 });
	const create = (task: string) => host.tools.get("subagent_create").execute(task, { task, thinking: "low" }, undefined, undefined, host.ctx);
	await withFakePiEnvironment(fake, async () => {
		await create("holder");
		assert.match((await create("next")).content[0].text, /queued/);
	});
	const msg = await waitFor(() => host.sentMessages[0], "held child settles after exit grace", 2500);
	assert.match(msg.message.content, /#1 finished/);
	assert.match(msg.message.content, /#2 finished/);
	await host.commands.get("subclear").handler("", host.ctx);
});

test("queued launch reports its frozen model and turn in the list, and surfaces a dequeue failure", async t => {
	const fake = createFakePi({ scenariosByPrompt: { slow: { delayMs: 30000 } } });
	t.after(() => fake.cleanup());
	let failDocs = false;
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, {
		maxConcurrent: 1,
		resolveChildDocsExtension: () => { if (failDocs) throw new Error("docs helper missing"); return fileURLToPath(new URL("./strip-pi-docs.mjs", import.meta.url)); },
	});
	const create = (task: string) => host.tools.get("subagent_create").execute(task, { task, thinking: "low" }, undefined, undefined, host.ctx);
	await withFakePiEnvironment(fake, async () => {
		await create("slow");
		await create("queued-first");
	});
	const list = (await host.tools.get("subagent_list").execute("list", {}, undefined, undefined, host.ctx)).content[0].text;
	const queuedRow = list.split("\n").find((l: string) => l.startsWith("#2"))!;
	assert.match(queuedRow, /QUEUED\] \(Turn 1, \S+, low\)/);
	failDocs = true;
	await host.commands.get("subrm").handler("1", host.ctx);
	await waitFor(() => host.notifications.find(n => n.level === "error" && /docs helper missing/.test(n.message)), "queued launch failure notification");
	await host.commands.get("subclear").handler("", host.ctx);
});

test("queued launches are removed without a kill message and never report a previous turn's result", async t => {
	const fake = createFakePi({ scenariosByPrompt: { slow: { delayMs: 30000 }, again: { delayMs: 30000 } } });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, { maxConcurrent: 1 });
	const create = (task: string) => host.tools.get("subagent_create").execute(task, { task, thinking: "low" }, undefined, undefined, host.ctx);
	const list = async (id?: number) => (await host.tools.get("subagent_list").execute("list", id === undefined ? {} : { id }, undefined, undefined, host.ctx)).content[0].text as string;
	await withFakePiEnvironment(fake, async () => {
		await create("slow");
		await create("queued-one");
		const busy = await host.tools.get("subagent_continue").execute("c", { id: 2, prompt: "x" }, undefined, undefined, host.ctx);
		assert.match(busy.content[0].text, /queued/);
		assert.doesNotMatch(busy.content[0].text, /still running/);
	});
	assert.equal(await list(2), "#2: queued");
	await host.commands.get("subrm").handler("2", host.ctx);
	assert.equal(host.notifications.some(n => /#2 killed/.test(n.message)), false);
	assert.ok(host.notifications.some(n => /#2 removed/.test(n.message)));
	await host.commands.get("subclear").handler("", host.ctx);
});

test("subagent_list {id} hides the previous turn's result while a continuation runs", async t => {
	const fake = createFakePi({ scenariosByPrompt: { again: { delayMs: 30000 } } });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("first", host.ctx));
	await waitFor(() => host.sentMessages[0], "first result");
	const text = async () => (await host.tools.get("subagent_list").execute("list", { id: 1 }, undefined, undefined, host.ctx)).content[0].text as string;
	assert.match(await text(), /Transcript:/);
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 again", host.ctx));
	assert.equal(await text(), "#1: running");
	await host.commands.get("subclear").handler("", host.ctx);
});

test("truncated results point at subagent_list for the full transcript", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("x".repeat(6000))] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("long", host.ctx));
	const msg = await waitFor(() => host.sentMessages[0], "long result");
	assert.match(msg.message.content, /\[truncated; subagent_list \{id:1\}/);
});

test("list keeps one line per agent and details bound stderr", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("bad")], exitCode: 1, stderr: "e".repeat(12000) });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("line one\nline two", host.ctx));
	await waitFor(() => host.sentMessages[0], "failed result");
	const list = async (args: object) => (await host.tools.get("subagent_list").execute("list", args, undefined, undefined, host.ctx)).content[0].text as string;
	assert.equal((await list({})).split("\n").filter((l: string) => l.startsWith("#1")).length, 1);
	assert.doesNotMatch(await list({}), /line one\nline two/);
	assert.ok(Buffer.byteLength(await list({ id: 1 })) < 4500);
});

test("a failed queued continuation leaves an error row, not a green one", async t => {
	const fake = createFakePi({ scenariosByPrompt: { slow: { delayMs: 30000 } } });
	t.after(() => fake.cleanup());
	let failDocs = false;
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, {
		maxConcurrent: 1,
		resolveChildDocsExtension: () => { if (failDocs) throw new Error("docs helper missing"); return fileURLToPath(new URL("./strip-pi-docs.mjs", import.meta.url)); },
	});
	const create = (task: string) => host.tools.get("subagent_create").execute(task, { task, thinking: "low" }, undefined, undefined, host.ctx);
	await withFakePiEnvironment(fake, () => create("first"));
	await waitFor(() => host.sentMessages[0], "first result");
	await withFakePiEnvironment(fake, async () => {
		await create("slow");
		await host.tools.get("subagent_continue").execute("c", { id: 1, prompt: "again" }, undefined, undefined, host.ctx);
	});
	failDocs = true;
	await host.commands.get("subrm").handler("2", host.ctx);
	await waitFor(() => host.sentMessages[1], "queued continuation failure result");
	assert.match(host.sentMessages[1].message.content, /Launch failed/);
	assert.match((await host.tools.get("subagent_list").execute("list", {}, undefined, undefined, host.ctx)).content[0].text, /#1 \[ERROR\]/);
	await host.commands.get("subclear").handler("", host.ctx);
});

test("simultaneous continuations cannot spawn twice against the same session", async t => {
	const fake = createFakePi();
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("initial", host.ctx));
	await waitFor(() => host.sentMessages[0], "first result");
	const { results } = await withFakePiEnvironment(fake, () => host.runToolBatch([1, 2].map(n => ({ name: "subagent_continue", callId: `cont-${n}`, args: { id: 1, prompt: `next-${n}` } }))));
	assert.equal(results.filter(r => r.terminate).length, 1);
	await waitFor(() => host.sentMessages[1], "continuation result");
	assert.equal(fake.invocations().length, 2);
});

test("three parallel subagents produce one coalesced wake-up after the last settles", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			"job-1": { events: [assistantMessageEnd("result one")], delayMs: 15 },
			"job-2": { events: [assistantMessageEnd("result two")], delayMs: 80 },
			"job-3": { events: [assistantMessageEnd("result three")], delayMs: 180 },
		},
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");

	await withFakePiEnvironment(fake, async () => {
		await create.execute("c1", { task: "job-1", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("c2", { task: "job-2", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("c3", { task: "job-3", thinking: "low" }, undefined, undefined, host.ctx);
	});

	// Wait until the first two have exited, while job-3 is still running.
	await waitFor(() => fake.exits().length >= 2 ? true : undefined, "first two subagents to exit");
	assert.equal(host.sentMessages.length, 0);

	const sent = await waitFor(() => host.sentMessages[0], "single coalesced wake-up");
	assert.equal(fake.exits().length, 3);
	assert.equal(host.sentMessages.length, 1);
	assert.match(sent.message.content, /result one/);
	assert.match(sent.message.content, /result two/);
	assert.match(sent.message.content, /result three/);
	assert.deepEqual(sent.options, { deliverAs: "followUp", triggerTurn: true });
});

test("subagent continued while siblings run rejoins the running set", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			"branch-a": { events: [assistantMessageEnd("a-turn-1")], delayMs: 15 },
			"branch-b": { events: [assistantMessageEnd("b-done")], delayMs: 140 },
			"branch-a-cont": { events: [assistantMessageEnd("a-turn-2")], delayMs: 260 },
		},
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const continuation = host.tools.get("subagent_continue");
	const list = host.tools.get("subagent_list");

	await withFakePiEnvironment(fake, async () => {
		await create.execute("c1", { task: "branch-a", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("c2", { task: "branch-b", thinking: "low" }, undefined, undefined, host.ctx);
	});

	// Wait for #1 to finish while #2 is still running.
	await waitFor(async () => {
		const listed = await list.execute("l1", {}, undefined, undefined, host.ctx);
		return listed.content[0].text.includes("#1 [DONE]") ? true : undefined;
	}, "subagent #1 to settle");
	assert.equal(host.sentMessages.length, 0);

	// Continue #1 before #2 finishes, with a longer delay so #2 finishes first.
	const contResult = await withFakePiEnvironment(fake, () =>
		continuation.execute("c3", { id: 1, prompt: "branch-a-cont" }, undefined, undefined, host.ctx),
	);
	assert.equal(contResult.terminate, true);

	// Wait for #2 to finish; #1 is running again so no wake-up yet.
	await waitFor(async () => {
		const listed = await list.execute("l2", {}, undefined, undefined, host.ctx);
		return listed.content[0].text.includes("#2 [DONE]") ? true : undefined;
	}, "subagent #2 to settle");
	assert.equal(host.sentMessages.length, 0);

	const sent = await waitFor(() => host.sentMessages[0], "coalesced wake-up after continued subagent settles");
	assert.equal(host.sentMessages.length, 1);
	assert.match(sent.message.content, /a-turn-1/);
	assert.match(sent.message.content, /b-done/);
	assert.match(sent.message.content, /a-turn-2/);
});

test("subagent_remove and /subclear never wake the parent, and removal handles open batches safely", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			"quick-done": { events: [assistantMessageEnd("quick result")], delayMs: 15 },
			"hang-1": { events: [], delayMs: 30000 },
			"hang-2": { events: [], delayMs: 30000 },
			"surviving": { events: [assistantMessageEnd("survivor result")], delayMs: 140 },
		},
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const remove = host.tools.get("subagent_remove");
	const list = host.tools.get("subagent_list");

	// Case 1: removing a sibling while another runs leaves the survivor to wake once.
	await withFakePiEnvironment(fake, async () => {
		await create.execute("c1", { task: "hang-1", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("c2", { task: "surviving", thinking: "low" }, undefined, undefined, host.ctx);
	});
	await waitFor(() => fake.invocations().length >= 2 ? true : undefined, "two running processes");
	const removed = await remove.execute("r1", { id: 1 }, undefined, undefined, host.ctx);
	assert.match(removed.content[0].text, /removed/);
	assert.equal(removed.terminate, undefined);

	const survivorSent = await waitFor(() => host.sentMessages[0], "survivor result");
	assert.equal(host.sentMessages.length, 1);
	assert.match(survivorSent.message.content, /survivor result/);
	assert.doesNotMatch(survivorSent.message.content, /#1 /);

	// Case 2: removing the LAST running subagent flushes already-queued results of others and sends nothing for the removed one.
	await withFakePiEnvironment(fake, async () => {
		await create.execute("c3", { task: "quick-done", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("c4", { task: "hang-2", thinking: "low" }, undefined, undefined, host.ctx);
	});
	await waitFor(async () => {
		const listed = await list.execute("l1", {}, undefined, undefined, host.ctx);
		return listed.content[0].text.includes("#3 [DONE]") ? true : undefined;
	}, "subagent #3 to finish while #4 runs");
	assert.equal(host.sentMessages.length, 1);
	await remove.execute("r2", { id: 4 }, undefined, undefined, host.ctx);
	const flushed = await waitFor(() => host.sentMessages[1], "flushed queued result after last running sibling removed");
	assert.match(flushed.message.content, /quick result/);
	assert.doesNotMatch(flushed.message.content, /#4 /);

	// Wait for #4's process to exit and confirm no extra wake-up arrives.
	const hang2Pid = fake.invocations().find(inv => inv.argv.at(-1) === "hang-2")!.pid;
	await waitFor(() => {
		try { process.kill(hang2Pid, 0); return undefined; } catch { return true; }
	}, "hang-2 exit");
	await new Promise(resolve => setTimeout(resolve, 40));
	assert.equal(host.sentMessages.length, 2);

	// Case 3: /subclear kills all running subagents (and drops queued ones) with zero wake-ups.
	await withFakePiEnvironment(fake, async () => {
		await host.commands.get("sub").handler("quick-done", host.ctx);
		await host.commands.get("sub").handler("hang-1", host.ctx);
	});
	await waitFor(() => fake.invocations().length >= 6 ? true : undefined, "subclear targets launched");
	await waitFor(async () => {
		const listed = await list.execute("l2", {}, undefined, undefined, host.ctx);
		return listed.content[0].text.includes("#5 [DONE]") ? true : undefined;
	}, "quick-done #5 to settle and queue before /subclear");
	await host.commands.get("subclear").handler("", host.ctx);
	const hang1ClearPid = fake.invocations().at(-1)!.pid;
	await waitFor(() => {
		try { process.kill(hang1ClearPid, 0); return undefined; } catch { return true; }
	}, "subclear child exit");
	await new Promise(resolve => setTimeout(resolve, 40));
	assert.equal(host.sentMessages.length, 2);
});

test("SIGTERM-ignoring child is force-killed after the grace period without waking the parent", async t => {
	const fake = createFakePi({ events: [], delayMs: 30000, ignoreSigterm: true });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	// Uses the documented killGraceMs test seam so the 5s default SIGTERM->SIGKILL grace period runs fast in tests.
	const host = createFakeHost(extension, fake.cwd, { killGraceMs: 60 });
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("stubborn task", host.ctx));
	const invocation = await waitFor(() => fake.invocations()[0], "stubborn fake pi invocation");
	await host.commands.get("subrm").handler("1", host.ctx);
	const sig = await waitFor(() => fake.signals()[0], "SIGTERM delivered to stubborn child");
	assert.equal(sig.signal, "SIGTERM");
	// Still alive immediately after SIGTERM because it ignored it.
	assert.doesNotThrow(() => process.kill(invocation.pid, 0));
	// Force-killed by SIGKILL once the grace period elapses.
	await waitFor(() => {
		try { process.kill(invocation.pid, 0); return undefined; } catch { return true; }
	}, "SIGKILL to terminate stubborn child");
	assert.equal(fake.exits().length, 0);
	await new Promise(resolve => setTimeout(resolve, 40));
	assert.equal(host.sentMessages.length, 0);
});

test("session_shutdown cancels children, clears the widget and timer, and is idempotent", async t => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const origSetInterval = globalThis.setInterval;
	const origClearInterval = globalThis.clearInterval;
	const activeTimers = new Set<unknown>();
	globalThis.setInterval = ((fn: any, ms?: number, ...args: any[]) => {
		const handle = origSetInterval(fn, ms, ...args);
		activeTimers.add(handle);
		return handle;
	}) as typeof setInterval;
	globalThis.clearInterval = ((handle?: any) => {
		activeTimers.delete(handle);
		return origClearInterval(handle);
	}) as typeof clearInterval;
	t.after(() => {
		globalThis.setInterval = origSetInterval;
		globalThis.clearInterval = origClearInterval;
		t.mock.timers.reset();
	});
	const fake = createFakePi({ events: [], delayMs: 30000, ignoreSigterm: true });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd, { killGraceMs: 40 });
	assert.equal(existsSync(fake.sessionsDir), false, "first launch starts without an existing sessions directory");
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("shutdown task", host.ctx));
	const invocation = await waitFor(() => fake.invocations()[0], "shutdown child invocation");
	assert.ok(host.widgets.has("subagents"));
	assert.equal(activeTimers.size, 1);
	await withFakePiEnvironment(fake, () => host.emit("session_shutdown", { reason: "quit" }));
	await withFakePiEnvironment(fake, () => host.emit("session_shutdown", { reason: "quit" }));
	await waitFor(() => {
		try { process.kill(invocation.pid, 0); return undefined; } catch { return true; }
	}, "shutdown child exit");
	assert.equal(host.widgets.has("subagents"), false);
	assert.equal(activeTimers.size, 0, "shutdown stops the shared timer");
	assert.equal(host.sentMessages.length, 0, "shutdown does not wake the parent");
	assert.equal(host.notifications.some(item => /Subagent #1 (done|error)/.test(item.message)), false);
});

test("session_shutdown disables only management tools and avoids redundant tool-set writes", async t => {
	const fake = createFakePi({ events: [], delayMs: 30000 });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const managementTools = ["subagent_continue", "subagent_remove", "subagent_list"];
	host.registerTool({ name: "other-active", description: "Active extension tool", parameters: {} });
	host.registerTool({ name: "other-inactive", description: "Inactive extension tool", parameters: {}, defaultActive: false });
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("shutdown active tools", host.ctx));
	const invocation = await waitFor(() => fake.invocations()[0], "shutdown active-tools child");
	assert.ok(managementTools.every(name => host.getActiveTools().includes(name)));
	assert.ok(host.getActiveTools().includes("other-active"));
	assert.equal(host.getActiveTools().includes("other-inactive"), false);
	const setCallsBeforeShutdown = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await withFakePiEnvironment(fake, () => host.emit("session_shutdown", { reason: "quit" }));
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "other-active"]);
	assert.ok(host.tools.has("other-inactive"), "inactive tools from other extensions remain registered");
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, setCallsBeforeShutdown + 1);
	await withFakePiEnvironment(fake, () => host.emit("session_shutdown", { reason: "quit" }));
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, setCallsBeforeShutdown + 1);
	await waitFor(() => { try { process.kill(invocation.pid, 0); return undefined; } catch { return true; } }, "shutdown active-tools child exit");

	const emptyFake = createFakePi({ events: [] });
	t.after(() => emptyFake.cleanup());
	const emptyExtension = await loadSubagentWidget();
	const emptyHost = createFakeHost(emptyExtension, emptyFake.cwd);
	emptyHost.registerTool({ name: "other-active", description: "Active extension tool", parameters: {} });
	emptyHost.registerTool({ name: "other-inactive", description: "Inactive extension tool", parameters: {}, defaultActive: false });
	emptyHost.setActiveTools(["subagent_create", "other-active", ...managementTools]);
	const setCallsBeforeEmptyShutdown = emptyHost.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await withFakePiEnvironment(emptyFake, () => emptyHost.emit("session_shutdown", { reason: "quit" }));
	await withFakePiEnvironment(emptyFake, () => emptyHost.emit("session_shutdown", { reason: "quit" }));
	assert.deepEqual(emptyHost.getActiveTools(), ["subagent_create", "other-active", ...managementTools]);
	assert.equal(emptyHost.activeToolCalls.filter(call => call.method === "setActiveTools").length, setCallsBeforeEmptyShutdown);
});

test("remove paths delete only removed session files and clear does not reuse a session path", async t => {
	const fake = createFakePi({ events: [], delayMs: 30000 });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const remove = host.tools.get("subagent_remove");
	await withFakePiEnvironment(fake, async () => {
		await create.execute("c1", { task: "remove-tool", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("c2", { task: "remove-command", thinking: "low" }, undefined, undefined, host.ctx);
	});
	await waitFor(() => fake.invocations().length === 2 ? true : undefined, "remove test children");
	const [firstFile, secondFile] = fake.invocations().map(inv => getOption(inv.argv, "--session")!);
	const toolFile = [firstFile, secondFile].find(file => file.includes("/subagent-1-"))!;
	const commandFile = [firstFile, secondFile].find(file => file.includes("/subagent-2-"))!;
	const toolPid = fake.invocations().find(inv => getOption(inv.argv, "--session") === toolFile)!.pid;
	const commandPid = fake.invocations().find(inv => getOption(inv.argv, "--session") === commandFile)!.pid;
	writeFileSync(toolFile, "tool subagent session");
	writeFileSync(commandFile, "command subagent session");
	assert.ok(existsSync(toolFile));
	assert.ok(existsSync(commandFile));
	await remove.execute("r1", { id: 1 }, undefined, undefined, host.ctx);
	await waitFor(() => !existsSync(toolFile) ? true : undefined, "remove-tool session file deletion");
	assert.equal(existsSync(commandFile), true);
	await waitFor(() => { try { process.kill(toolPid, 0); return undefined; } catch { return true; } }, "remove-tool child exit");
	await host.commands.get("subrm").handler("2", host.ctx);
	await waitFor(() => !existsSync(commandFile) ? true : undefined, "remove-command session file deletion");
	await waitFor(() => { try { process.kill(commandPid, 0); return undefined; } catch { return true; } }, "remove-command child exit");

	await withFakePiEnvironment(fake, async () => {
		await create.execute("c3", { task: "clear-one", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("c4", { task: "clear-two", thinking: "low" }, undefined, undefined, host.ctx);
	});
	await waitFor(() => fake.invocations().length === 4 ? true : undefined, "clear test children");
	const clearFiles = fake.invocations().slice(2).map(inv => getOption(inv.argv, "--session")!);
	const firstClearedSession = clearFiles.find(file => file.includes("/subagent-1-"))!;
	const clearedPids = fake.invocations().slice(2).map(inv => inv.pid);
	for (const file of clearFiles) writeFileSync(file, "clear subagent session");
	await host.commands.get("subclear").handler("", host.ctx);
	assert.deepEqual(clearFiles.map(existsSync), [false, false]);
	for (const pid of clearedPids) {
		await waitFor(() => { try { process.kill(pid, 0); return undefined; } catch { return true; } }, "cleared child exit");
	}
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("after clear", host.ctx));
	const reusedIdFile = getOption((await waitFor(() => fake.invocations()[4], "post-clear child")).argv, "--session")!;
	assert.notEqual(reusedIdFile, firstClearedSession, "resetting the visible id must not reuse a session filename");
	await host.commands.get("subrm").handler("1", host.ctx);
	const reusedIdPid = fake.invocations()[4].pid;
	await waitFor(() => { try { process.kill(reusedIdPid, 0); return undefined; } catch { return true; } }, "post-clear child exit");
	assert.ok(fake.invocations().every(inv => getOption(inv.argv, "--extension") === helperPath));
});

test("session_start prunes only old subagent session files", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	mkdirSync(fake.sessionsDir, { recursive: true });
	const oldFile = join(fake.sessionsDir, "subagent-old.jsonl");
	const recentFile = join(fake.sessionsDir, "subagent-recent.jsonl");
	const unrelatedFile = join(fake.sessionsDir, "other-session.jsonl");
	for (const file of [oldFile, recentFile, unrelatedFile]) writeFileSync(file, "fixture");
	const now = Date.now();
	utimesSync(oldFile, (now - 8 * 24 * 60 * 60 * 1000) / 1000, (now - 8 * 24 * 60 * 60 * 1000) / 1000);
	utimesSync(recentFile, (now - 2 * 24 * 60 * 60 * 1000) / 1000, (now - 2 * 24 * 60 * 60 * 1000) / 1000);
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd, { sessionFileMaxAgeMs: 7 * 24 * 60 * 60 * 1000 });
	await withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "startup" }));
	assert.equal(existsSync(oldFile), false);
	assert.equal(existsSync(recentFile), true);
	assert.equal(existsSync(unrelatedFile), true);
});

test("session_start prunes dangling subagent symlinks without following or deleting targets", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	mkdirSync(fake.sessionsDir, { recursive: true });
	const target = join(fake.sessionsDir, "retained-target.jsonl");
	const targetLink = join(fake.sessionsDir, "subagent-target-link.jsonl");
	const danglingLink = join(fake.sessionsDir, "subagent-dangling.jsonl");
	writeFileSync(target, "target stays");
	symlinkSync("retained-target.jsonl", targetLink);
	symlinkSync("missing-target.jsonl", danglingLink);
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd, { sessionFileMaxAgeMs: 0 });
	await withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "startup" }));
	assert.equal(existsSync(danglingLink), false);
	assert.equal(existsSync(targetLink), false);
	assert.equal(existsSync(target), true, "pruning removes the symlink itself, never its target");
});

test("a create racing removal of another subagent still launches", async t => {
	const fake = createFakePi({
		events: [],
		scenariosByPrompt: {
			first: { events: [], delayMs: 30000 },
			second: { events: [assistantMessageEnd("second survived")], delayMs: 20 },
		},
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const remove = host.tools.get("subagent_remove");
	await withFakePiEnvironment(fake, () => create.execute("first", { task: "first", thinking: "low" }, undefined, undefined, host.ctx));
	await waitFor(() => fake.invocations().length === 1 ? true : undefined, "first subagent process");
	const [created] = await withFakePiEnvironment(fake, () => Promise.all([
		create.execute("second", { task: "second", thinking: "low" }, undefined, undefined, host.ctx),
		remove.execute("remove-first", { id: 1 }, undefined, undefined, host.ctx),
	]));
	assert.equal(created.terminate, true);
	const secondInvocation = await waitFor(() => fake.invocations().find(invocation => invocation.argv.at(-1) === "second"), "second subagent process");
	const sent = await waitFor(() => host.sentMessages[0], "second subagent result");
	assert.match(sent.message.content, /second survived/);
	await waitFor(() => { try { process.kill(secondInvocation.pid, 0); return undefined; } catch { return true; } }, "second subagent exit");
});

test("a continuation whose own state is removed during directory setup is dropped", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("first turn")] });
	t.after(() => fake.cleanup());
	let selectedDir = join(fake.home, ".pi", "agent", "sessions", "subagents", "first");
	const slowDir = join(fake.home, ".pi", "agent", "sessions", "subagents", "slow");
	let markStarted!: () => void;
	let releaseCreation!: () => void;
	const started = new Promise<void>(resolve => { markStarted = resolve; });
	const gate = new Promise<void>(resolve => { releaseCreation = resolve; });
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd, {
		sessionsDirectory: () => selectedDir,
		createSessionsDirectory: async dir => {
			if (dir === slowDir) { markStarted(); await gate; }
			await mkdirAsync(dir, { recursive: true });
		},
	});
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_create").execute("create", { task: "first turn", thinking: "low" }, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[0], "first turn result");
	selectedDir = slowDir;
	const continuation = withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("continue", { id: 1, prompt: "dropped continuation" }, undefined, undefined, host.ctx));
	await started;
	await host.tools.get("subagent_remove").execute("remove", { id: 1 }, undefined, undefined, host.ctx);
	releaseCreation();
	const result = await continuation;
	assert.equal(result.terminate, undefined);
	assert.equal(fake.invocations().length, 1);
	assert.equal(host.sentMessages.length, 1);
});

test("session_start cancels old subagents before waiting for pruning", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("old session completion")], delayMs: 120 });
	t.after(() => fake.cleanup());
	let markPruneStarted!: () => void;
	let releasePrune!: () => void;
	const pruneStarted = new Promise<void>(resolve => { markPruneStarted = resolve; });
	const pruneGate = new Promise<void>(resolve => { releasePrune = resolve; });
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd, {
		pruneSessionFiles: async () => { markPruneStarted(); await pruneGate; },
	});
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("old session task", host.ctx));
	const invocation = await waitFor(() => fake.invocations()[0], "old-session subagent");
	const starting = withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "new" }));
	await pruneStarted;
	await new Promise(resolve => setTimeout(resolve, 180));
	assert.equal(host.sentMessages.length, 0, "the cancelled child cannot deliver into the new session during pruning");
	releasePrune();
	await starting;
	await waitFor(() => { try { process.kill(invocation.pid, 0); return undefined; } catch { return true; } }, "old-session subagent exit");
	assert.equal(host.sentMessages.length, 0);
});

test("the harness keeps session pruning inside its isolated home", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const probeHome = join(fake.root, "probe-home");
	const probeSessions = join(probeHome, ".pi", "agent", "sessions", "subagents");
	mkdirSync(probeSessions, { recursive: true });
	const sentinel = join(probeSessions, "subagent-9-1.jsonl");
	writeFileSync(sentinel, "keep");
	const old = (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000;
	utimesSync(sentinel, old, old);
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	mkdirSync(fake.sessionsDir, { recursive: true });
	const fakeStaleFile = join(fake.sessionsDir, "subagent-8-1.jsonl");
	writeFileSync(fakeStaleFile, "prune only this fake home");
	utimesSync(fakeStaleFile, old, old);
	await withFakePiEnvironment(fake, async () => {
		const isolatedHome = process.env.HOME;
		process.env.HOME = probeHome;
		try { await host.emit("session_start", { reason: "startup" }); }
		finally { if (isolatedHome === undefined) delete process.env.HOME; else process.env.HOME = isolatedHome; }
	});
	assert.equal(existsSync(sentinel), true, "the injected fake sessions directory prevents access to HOME");
	assert.equal(existsSync(fakeStaleFile), false, "the harness prunes within its injected fake sessions directory");
});

test("failed session-directory creation is retried on the next launch", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("retry worked")] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	let attempts = 0;
	const host = createFakeHost(extension, fake.cwd, {
		createSessionsDirectory: async dir => {
			attempts++;
			if (attempts === 1) throw new Error("EACCES: probe failure");
			await mkdirAsync(dir, { recursive: true });
		},
	});
	const create = host.tools.get("subagent_create");
	const first = await withFakePiEnvironment(fake, () => create.execute("first", { task: "first attempt", thinking: "low" }, undefined, undefined, host.ctx));
	assert.equal(first.isError, true);
	assert.equal(first.terminate, undefined);
	assert.equal(host.sentMessages.length, 0);
	assert.equal(fake.invocations().length, 0);
	const second = await withFakePiEnvironment(fake, () => create.execute("second", { task: "second attempt", thinking: "low" }, undefined, undefined, host.ctx));
	assert.equal(second.terminate, true);
	assert.equal(attempts, 2);
	await waitFor(() => host.sentMessages[0], "retry launch result");
});

test("removal deletes a session file after the child flushes during SIGTERM", async t => {
	const fake = createFakePi({ events: [], delayMs: 30000, writeSessionOnSigterm: true });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	await withFakePiEnvironment(fake, () => create.execute("create", { task: "flush on stop", thinking: "low" }, undefined, undefined, host.ctx));
	const invocation = await waitFor(() => fake.invocations()[0], "flush-on-stop child");
	const sessionFile = getOption(invocation.argv, "--session")!;
	writeFileSync(sessionFile, "current session");
	await host.tools.get("subagent_remove").execute("remove", { id: 1 }, undefined, undefined, host.ctx);
	await waitFor(() => !existsSync(sessionFile) ? true : undefined, "session file deletion after child exit");
	await waitFor(() => { try { process.kill(invocation.pid, 0); return undefined; } catch { return true; } }, "flush-on-stop child exit");
});

test("shutdown is bounded when a killed child has a background process holding stdout", async t => {
	const fake = createFakePi({ events: [], delayMs: 30000, ignoreSigterm: true, backgroundHoldMs: 1800 });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const killGraceMs = 80;
	const host = createFakeHost(extension, fake.cwd, { killGraceMs });
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("background holder", host.ctx));
	const invocation = await waitFor(() => fake.invocations()[0], "background-holder child");
	const holderPid = await waitFor(() => fake.holderPids()[0], "background process holding stdout");
	const startedAt = Date.now();
	await withFakePiEnvironment(fake, () => host.emit("session_shutdown", { reason: "quit" }));
	const elapsed = Date.now() - startedAt;
	assert.ok(elapsed < killGraceMs + 1000, `shutdown took ${elapsed}ms`);
	await waitFor(() => { try { process.kill(invocation.pid, 0); return undefined; } catch { return true; } }, "killed parent process exit");
	await waitFor(() => { try { process.kill(holderPid, 0); return undefined; } catch { return true; } }, "background holder exit", 4000);
});

test("launch waiting on directory creation is cancelled by clear or shutdown", async t => {
	for (const cancelWith of ["subclear", "session_shutdown"] as const) {
		const fake = createFakePi({ events: [] });
		t.after(() => fake.cleanup());
		const extension = await loadSubagentWidget();
		let markStarted!: () => void;
		let releaseCreation!: () => void;
		const started = new Promise<void>(resolve => { markStarted = resolve; });
		const gate = new Promise<void>(resolve => { releaseCreation = resolve; });
		const host = createFakeHost(extension, fake.cwd, {
			createSessionsDirectory: async dir => { markStarted(); await gate; await mkdirAsync(dir, { recursive: true }); },
		});
		const launch = withFakePiEnvironment(fake, () => host.tools.get("subagent_create").execute("race", { task: "cancel race", thinking: "low" }, undefined, undefined, host.ctx));
		await started;
		if (cancelWith === "subclear") await host.commands.get("subclear").handler("", host.ctx);
		else await withFakePiEnvironment(fake, () => host.emit("session_shutdown", { reason: "quit" }));
		releaseCreation();
		const result = await launch;
		assert.equal(result.terminate, undefined);
		assert.equal(fake.invocations().length, 0);
		assert.equal(host.sentMessages.length, 0);
	}
});

test("launch tools mark results terminating and mixed batches stay non-terminating", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("done")] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const continuation = host.tools.get("subagent_continue");

	// Missing / running continuation errors must not terminate the parent turn.
	const missingCont = await continuation.execute("e1", { id: 99, prompt: "nope" }, undefined, undefined, host.ctx);
	assert.equal(missingCont.terminate, undefined);

	// Mixed batch [subagent_create, subagent_list] does not terminate the parent turn.
	const mixedCreateBatch = await withFakePiEnvironment(fake, () => host.runToolBatch([
		{ name: "subagent_create", callId: "c1", args: { task: "task-1", thinking: "low" } },
		{ name: "subagent_list", callId: "l1", args: {} },
	]));
	assert.equal(mixedCreateBatch.results[0].terminate, true);
	assert.equal(mixedCreateBatch.results[1].terminate, undefined);
	assert.equal(mixedCreateBatch.terminatesTurn, false);

	const runningCont = await continuation.execute("e2", { id: 1, prompt: "too early" }, undefined, undefined, host.ctx);
	assert.equal(runningCont.terminate, undefined);

	await waitFor(() => host.sentMessages[0], "first turn finished");

	// Launch-only batch [subagent_create, subagent_continue] terminates the parent turn.
	const launchOnlyBatch = await withFakePiEnvironment(fake, () => host.runToolBatch([
		{ name: "subagent_create", callId: "c2", args: { task: "task-2", thinking: "low" } },
		{ name: "subagent_continue", callId: "c3", args: { id: 1, prompt: "task-1-cont" } },
	]));
	assert.equal(launchOnlyBatch.results[0].terminate, true);
	assert.equal(launchOnlyBatch.results[1].terminate, true);
	assert.equal(launchOnlyBatch.terminatesTurn, true);

	await waitFor(() => host.sentMessages[1], "second batch finished");

	// Mixed batch [subagent_continue, subagent_list] does not terminate the parent turn.
	const mixedContinueBatch = await withFakePiEnvironment(fake, () => host.runToolBatch([
		{ name: "subagent_continue", callId: "c4", args: { id: 1, prompt: "task-1-cont-2" } },
		{ name: "subagent_list", callId: "l2", args: {} },
	]));
	assert.equal(mixedContinueBatch.results[0].terminate, true);
	assert.equal(mixedContinueBatch.results[1].terminate, undefined);
	assert.equal(mixedContinueBatch.terminatesTurn, false);

	await waitFor(() => host.sentMessages[2], "third turn finished");
	await waitFor(() => fake.exits().length >= 4 ? true : undefined, "all launch-tool test processes to exit");
});

test("two text blocks separated by a toolCall block are joined with a newline", async t => {
	const fake = createFakePi({
		events: [
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "First block" },
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
						{ type: "text", text: "Second block" },
					],
				},
			},
		],
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("split blocks task", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "joined blocks message");
	assert.match(sent.message.content, /Result:\nFirst block\nSecond block/);
});

test("final assistant errorMessage marks subagent errored and includes the error text even on exit 0", async t => {
	const fake = createFakePi({
		events: [
			assistantMessageEnd("partial output", { input: 10, output: 2 }, { stopReason: "error", errorMessage: "provider rate limit exceeded" }),
		],
		exitCode: 0,
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("provider error task", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "assistant error result");
	assert.match(sent.message.content, /Subagent #1 failed \(exit 0\)/);
	assert.match(sent.message.content, /Error:\nprovider rate limit exceeded/);
	const listed = await host.tools.get("subagent_list").execute("l1", {}, undefined, undefined, host.ctx);
	assert.match(listed.content[0].text, /#1 \[ERROR\]/);
});

test("chatty stderr is capped and preserves the tail on failure", async t => {
	const chattyStderr = `OLD_STDERR_${"s".repeat(25000)}_TAIL_STDERR\n`;
	const fake = createFakePi({
		events: [assistantMessageEnd("crashed")],
		stderr: chattyStderr,
		exitCode: 2,
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("chatty stderr task", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "capped stderr result");
	assert.match(sent.message.content, /TAIL_STDERR/);
	assert.doesNotMatch(sent.message.content, /OLD_STDERR_/);
});

test("synchronous launch/setup failures do not wake parent, mark terminate, or hold a coalescing batch open", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			"healthy-sibling": { events: [assistantMessageEnd("sibling finished")], delayMs: 120 },
		},
	});
	t.after(() => fake.cleanup());
	const createWidget = await loadSubagentWidget();
	let failSetup = false;
	const extension = (pi: any, options: any) => createWidget(pi, {
		...options,
		resolveChildDocsExtension: () => {
			if (failSetup) throw new Error("helper unavailable");
			return helperPath;
		},
	});
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const list = host.tools.get("subagent_list");

	await withFakePiEnvironment(fake, () => create.execute("s1", { task: "healthy-sibling", thinking: "low" }, undefined, undefined, host.ctx));

	const nulFail = await withFakePiEnvironment(fake, () => create.execute("s2", { task: "bad\u0000task", thinking: "low" }, undefined, undefined, host.ctx));
	assert.equal(nulFail.isError, true);
	assert.equal(nulFail.terminate, undefined);

	failSetup = true;
	const setupFail = await withFakePiEnvironment(fake, () => create.execute("s3", { task: "blocked-setup", thinking: "low" }, undefined, undefined, host.ctx));
	assert.equal(setupFail.isError, true);
	assert.equal(setupFail.terminate, undefined);
	failSetup = false;

	const listed = await list.execute("l1", {}, undefined, undefined, host.ctx);
	assert.match(listed.content[0].text, /#2 \[ERROR\]/);
	assert.match(listed.content[0].text, /#3 \[ERROR\]/);
	assert.equal(host.sentMessages.length, 0);

	const sent = await waitFor(() => host.sentMessages[0], "healthy sibling settles without blocked batch");
	assert.equal(host.sentMessages.length, 1);
	assert.match(sent.message.content, /sibling finished/);
	assert.doesNotMatch(sent.message.content, /#2 |#3 /);
	await waitFor(() => fake.exits().length >= 1 ? true : undefined, "healthy sibling exit");
});

test("failed continuation during an open batch preserves earlier queued result and stays retryable", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			"first-fast": { events: [assistantMessageEnd("first turn answer")], delayMs: 15 },
			"second-slow": { events: [assistantMessageEnd("second sibling answer")], delayMs: 140 },
			"valid-retry": { events: [assistantMessageEnd("retried turn answer")], delayMs: 20 },
		},
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const continuation = host.tools.get("subagent_continue");
	const list = host.tools.get("subagent_list");

	await withFakePiEnvironment(fake, async () => {
		await create.execute("c1", { task: "first-fast", model: "vendor/orig", thinking: "high" }, undefined, undefined, host.ctx);
		await create.execute("c2", { task: "second-slow", thinking: "low" }, undefined, undefined, host.ctx);
	});

	await waitFor(async () => {
		const listed = await list.execute("l1", {}, undefined, undefined, host.ctx);
		return listed.content[0].text.includes("#1 [DONE]") ? true : undefined;
	}, "subagent #1 to settle while #2 runs");
	assert.equal(host.sentMessages.length, 0);

	const badCont = await withFakePiEnvironment(fake, () => continuation.execute("bad-cont", {
		id: 1, prompt: "bad\u0000retry", model: "vendor/ignored", thinking: "low",
	}, undefined, undefined, host.ctx));
	assert.equal(badCont.isError, true);
	assert.equal(badCont.terminate, undefined);
	assert.equal(host.sentMessages.length, 0);

	const listedAfterFail = await list.execute("l2", {}, undefined, undefined, host.ctx);
	assert.match(listedAfterFail.content[0].text, /#1 \[DONE\] \(Turn 1, vendor\/orig, high\).*\[last continue failed:/);

	const batchSent = await waitFor(() => host.sentMessages[0], "coalesced batch with preserved Turn 1 result");
	assert.equal(host.sentMessages.length, 1);
	assert.match(batchSent.message.content, /first turn answer/);
	assert.match(batchSent.message.content, /second sibling answer/);

	const retryCont = await withFakePiEnvironment(fake, () => continuation.execute("good-cont", {
		id: 1, prompt: "valid-retry",
	}, undefined, undefined, host.ctx));
	assert.equal(retryCont.terminate, true);

	const retrySent = await waitFor(() => host.sentMessages[1], "retried continuation result");
	assert.match(retrySent.message.content, /\(Turn 2\)/);
	assert.match(retrySent.message.content, /retried turn answer/);
	const retryInvocation = fake.invocations().at(-1)!;
	assert.equal(getOption(retryInvocation.argv, "--model"), "vendor/orig");
	assert.equal(getOption(retryInvocation.argv, "--thinking"), "high");
	await waitFor(() => fake.exits().length >= 3 ? true : undefined, "all continuation interplay processes to exit");
});

test("tool-call-only final assistant message delivers explicit notice instead of earlier narration", async t => {
	const fake = createFakePi({
		events: [
			textEvent("Earlier narration"),
			assistantMessageEnd("Earlier narration"),
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } }],
				},
			},
		],
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("tool-only end", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "tool-only final message");
	assert.match(sent.message.content, /Result:\n\(the subagent produced no final message\)/);
	assert.doesNotMatch(sent.message.content, /Earlier narration/);
});

test("empty error final assistant message on exit 0 is reported as errored", async t => {
	const fake = createFakePi({
		events: [
			assistantMessageEnd("Earlier output"),
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "upstream returned empty error",
				},
			},
		],
		exitCode: 0,
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("empty error end", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "empty error final message");
	assert.match(sent.message.content, /Subagent #1 failed \(exit 0\)/);
	assert.match(sent.message.content, /Result:\n\(the subagent produced no final message\)/);
	assert.match(sent.message.content, /Error:\nupstream returned empty error/);
	assert.doesNotMatch(sent.message.content, /Earlier output/);
	const listed = await host.tools.get("subagent_list").execute("l1", {}, undefined, undefined, host.ctx);
	assert.match(listed.content[0].text, /#1 \[ERROR\]/);
});

test("failed first launch keeps turnCount at 0 so the next successful launch is Turn 1", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("recovered answer")] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");
	const continuation = host.tools.get("subagent_continue");
	const list = host.tools.get("subagent_list");

	const failed = await withFakePiEnvironment(fake, () => create.execute("c1", {
		task: "bad\u0000first", thinking: "low",
	}, undefined, undefined, host.ctx));
	assert.equal(failed.isError, true);

	const listedFailed = await list.execute("l1", {}, undefined, undefined, host.ctx);
	assert.match(listedFailed.content[0].text, /#1 \[ERROR\] \(Turn 0,/);

	const retried = await withFakePiEnvironment(fake, () => continuation.execute("c2", {
		id: 1, prompt: "valid first turn",
	}, undefined, undefined, host.ctx));
	assert.equal(retried.terminate, true);

	const sent = await waitFor(() => host.sentMessages[0], "recovered first turn result");
	assert.match(sent.message.content, /recovered answer/);
	assert.doesNotMatch(sent.message.content, /\(Turn 2\)/);
	const listedDone = await list.execute("l2", {}, undefined, undefined, host.ctx);
	assert.match(listedDone.content[0].text, /#1 \[DONE\] \(Turn 1,/);
	await waitFor(() => fake.exits().length >= 1 ? true : undefined, "recovered child exit");
});

test("combined widget registers once for N subagents, caches unchanged renders, and shows all row fields", async t => {
	const fake = createFakePi({
		events: [
			{ type: "tool_execution_start", toolName: "grep" },
			textEvent("scanning files"),
		],
		delayMs: 30000,
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const create = host.tools.get("subagent_create");

	await withFakePiEnvironment(fake, () => create.execute("call-1", { task: "first task with a very long task description", thinking: "low" }, undefined, undefined, host.ctx));
	const factory = host.getWidgetFactory("subagents");
	assert.equal(typeof factory, "function");

	let renderRequests = 0;
	let invalidations = 0;
	const widget = factory({ requestRender() { renderRequests++; } }, { fg: (_color: string, text: string) => text });
	const origInvalidate = widget.invalidate.bind(widget);
	widget.invalidate = () => { invalidations++; origInvalidate(); };

	await withFakePiEnvironment(fake, () => create.execute("call-2", { task: "second task", thinking: "medium" }, undefined, undefined, host.ctx));
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("third task", host.ctx));

	await waitFor(() => {
		const lines = widget.render(120);
		return ["#1", "#2", "#3"].every(id =>
			lines.some((l: string) => l.includes(id) && l.includes("grep") && l.includes("scanning files"))
		) ? lines : undefined;
	}, "all three subagent rows to render streamed tool and last line");

	const registrations = host.widgetCalls.filter(c => c.key === "subagents" && typeof c.widget === "function");
	assert.equal(registrations.length, 1, "setWidget must only register once across N subagents and streamed tokens");
	assert.equal(host.widgets.size, 1);
	assert.ok(renderRequests > 0, "updates trigger tui.requestRender()");
	assert.ok(invalidations > 0, "updates invalidate the mounted component");

	const firstRender = widget.render(120);
	const cachedRender = widget.render(120);
	assert.equal(cachedRender, firstRender, "repeated render at same width with no changes returns cached lines");
	const resizedRender = widget.render(70);
	assert.notEqual(resizedRender, firstRender, "changing width recomputes rendered lines");
	widget.invalidate();
	assert.notEqual(widget.render(70), resizedRender, "invalidate clears cached lines");

	const text = firstRender.join("\n");
	const expectedTasks = [
		["#1", "first task with a ve"],
		["#2", "second task"],
		["#3", "third task"],
	];
	for (const [id, taskPreview] of expectedTasks) {
		assert.ok(
			firstRender.some((l: string) =>
				l.includes(id) &&
				l.includes("running") &&
				/\ds/.test(l) &&
				l.includes(taskPreview) &&
				l.includes("Tools: 1 [grep]") &&
				l.includes("scanning files")
			),
			`row for ${id} shows id, status, elapsed, task label, tool count, tool, and last line:\n${text}`,
		);
	}

	await host.commands.get("subclear").handler("", host.ctx);
	assert.equal(host.widgets.has("subagents"), false, "clearing all subagents removes the combined widget");
	assert.equal(host.sentMessages.length, 0, "clearing running subagents never wakes the parent");
	assert.equal(fake.exits().length, 3);
});

test("finished and errored subagent rows persist until removed and widget removes on last removal", async t => {
	const okFake = createFakePi({ events: [{ type: "tool_execution_start", toolName: "read" }, { type: "tool_execution_end", toolName: "read" }, textEvent("ok line\n")], exitCode: 0 });
	const errFake = createFakePi({ events: [textEvent("boom line\n")], exitCode: 1 });
	t.after(() => { okFake.cleanup(); errFake.cleanup(); });
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, okFake.cwd);
	const create = host.tools.get("subagent_create");
	const remove = host.tools.get("subagent_remove");

	await withFakePiEnvironment(okFake, () => create.execute("call-1", { task: "succeeds", thinking: "low" }, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[0], "first subagent completion");
	await withFakePiEnvironment(errFake, () => create.execute("call-2", { task: "fails", thinking: "low" }, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[1], "second subagent completion");

	const widget = host.getWidgetFactory("subagents")({ requestRender() {} }, { fg: (_color: string, text: string) => text });
	const bothLines = widget.render(100);
	assert.ok(bothLines.some((l: string) => l.includes("#1") && l.includes("done") && l.includes("succeeds") && l.includes("Tools: 1 [-]") && l.includes("ok line")));
	assert.ok(bothLines.some((l: string) => l.includes("#2") && l.includes("error") && l.includes("fails") && l.includes("Tools: 0 [-]") && l.includes("boom line")));

	await remove.execute("rm-1", { id: 1 }, undefined, undefined, host.ctx);
	assert.equal(host.widgets.has("subagents"), true, "widget stays while #2 remains");
	const remainingLines = widget.render(100);
	assert.equal(remainingLines.some((l: string) => l.includes("#1")), false);
	assert.ok(remainingLines.some((l: string) => l.includes("#2") && l.includes("error")));

	await remove.execute("rm-2", { id: 2 }, undefined, undefined, host.ctx);
	assert.equal(host.widgets.has("subagents"), false, "removing last subagent removes the widget");
});

test("streaming large text updates last line incrementally without re-registering widget", async t => {
	const chunkLines = Array.from({ length: 200 }, (_, i) => JSON.stringify(textEvent(`narration line ${i}\n`)) + "\n").join("");
	const chunks = [
		...Array.from({ length: 15 }, () => chunkLines),
		JSON.stringify(textEvent("x".repeat(2000) + "\nfinal incremental line\n   \n")) + "\n",
	];
	const fake = createFakePi({ chunks });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("stream large output", host.ctx));
	await waitFor(() => host.sentMessages[0], "large stream completion");

	const registrations = host.widgetCalls.filter(c => c.key === "subagents" && typeof c.widget === "function");
	assert.equal(registrations.length, 1);
	const widget = host.getWidgetFactory("subagents")({ requestRender() {} }, { fg: (_color: string, text: string) => text });
	const lines = widget.render(100);
	assert.ok(lines.some((l: string) => l.includes("final incremental line")));
	assert.equal(lines.some((l: string) => l.includes("narration line")), false);
});

test("one shared 1-second timer runs only while at least one subagent is running", async t => {
	// Spy on mocked setInterval/clearInterval so active timer count is deterministic while child processes run normally.
	t.mock.timers.enable({ apis: ["setInterval", "Date"] });
	const origSetInterval = globalThis.setInterval;
	const origClearInterval = globalThis.clearInterval;
	const activeTimers = new Set<unknown>();
	let createdTimers = 0;
	globalThis.setInterval = ((fn: any, ms?: number, ...args: any[]) => {
		createdTimers++;
		const handle = origSetInterval(fn, ms, ...args);
		activeTimers.add(handle);
		return handle;
	}) as typeof setInterval;
	globalThis.clearInterval = ((handle?: any) => {
		activeTimers.delete(handle);
		return origClearInterval(handle);
	}) as typeof clearInterval;
	t.after(() => {
		globalThis.setInterval = origSetInterval;
		globalThis.clearInterval = origClearInterval;
		t.mock.timers.reset();
	});

	const slowFake = createFakePi({ events: [textEvent("still working")], delayMs: 30000 });
	t.after(() => slowFake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, slowFake.cwd);

	assert.equal(activeTimers.size, 0);
	await withFakePiEnvironment(slowFake, () => host.commands.get("sub").handler("first slow", host.ctx));
	let renderRequests = 0;
	const widget = host.getWidgetFactory("subagents")({ requestRender() { renderRequests++; } }, { fg: (_c: string, s: string) => s });
	assert.equal(activeTimers.size, 1, "one timer starts when first subagent runs");

	await withFakePiEnvironment(slowFake, () => host.commands.get("sub").handler("second slow", host.ctx));
	assert.equal(activeTimers.size, 1, "second running subagent reuses the single shared timer");
	assert.equal(createdTimers, 1);

	await waitFor(() => slowFake.invocations().length >= 2 ? true : undefined, "first two slow children to boot");

	const beforeTickRequests = renderRequests;
	t.mock.timers.tick(1000);
	assert.ok(renderRequests > beforeTickRequests, "1s timer tick triggers tui.requestRender()");
	assert.equal(widget.render(100).some((l: string) => l.includes("1s")), true);

	await host.commands.get("subrm").handler("1", host.ctx);
	assert.equal(activeTimers.size, 1, "timer stays active while #2 is still running");

	await host.commands.get("subrm").handler("2", host.ctx);
	assert.equal(activeTimers.size, 0, "timer stops when all subagents are removed");
	assert.equal(host.widgets.has("subagents"), false);

	// Also verify settling naturally stops the timer while keeping the widget visible.
	const fastFake = createFakePi({ events: [textEvent("quick done")] });
	t.after(() => fastFake.cleanup());
	await withFakePiEnvironment(fastFake, () => host.commands.get("sub").handler("fast task", host.ctx));
	assert.equal(activeTimers.size, 1);
	const settledWidget = host.getWidgetFactory("subagents")({ requestRender() {} }, { fg: (_c: string, s: string) => s });
	await waitFor(() => fastFake.exits()[0] && settledWidget.render(100).some((l: string) => l.includes("✓ #3") && l.includes("done") && l.includes("quick done")) ? true : undefined, "fast subagent to settle");
	assert.equal(activeTimers.size, 0, "timer stops when all subagents have settled");
	assert.equal(host.widgets.has("subagents"), true, "settled row keeps widget visible until removed");

	// Also verify session_start resets a running timer and clears the widget.
	await withFakePiEnvironment(slowFake, () => host.commands.get("sub").handler("third slow", host.ctx));
	assert.equal(activeTimers.size, 1);
	await waitFor(() => slowFake.invocations().length >= 3 ? true : undefined, "third slow child to boot");
	await withFakePiEnvironment(slowFake, () => host.emit("session_start", { reason: "new" }));
	assert.equal(activeTimers.size, 0, "session_start clears shared timer");
	assert.equal(host.widgets.has("subagents"), false);

	t.mock.timers.reset();
	await waitFor(() => slowFake.exits().length >= 3 || undefined, "old workers to exit");
});

test("paragraph breaks and whitespace-only deltas do not hang and keep the last non-empty line", async t => {
	const paraFake = createFakePi({
		events: [textEvent("first para."), textEvent("\n\n"), textEvent("second"), assistantMessageEnd("first para.\n\nsecond")],
	});
	t.after(() => paraFake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, paraFake.cwd);

	await withFakePiEnvironment(paraFake, () => host.commands.get("sub").handler("paragraph break", host.ctx));
	const sent = await waitFor(() => host.sentMessages[0], "paragraph break completion");
	assert.match(sent.message.content, /first para\.\n\nsecond/);
	const paraWidget = host.getWidgetFactory("subagents")({ requestRender() {} }, { fg: (_c: string, s: string) => s });
	assert.ok(paraWidget.render(100).some((l: string) => l.includes("#1") && l.includes("second")));

	// Step-by-step deltas driven deterministically via requestRender snapshots on a fresh host.
	const stepEvents = [
		textEvent("alpha "),
		textEvent("part"),
		{ type: "tool_execution_start", toolName: "t1" },
		textEvent("\n"),
		{ type: "tool_execution_start", toolName: "t2" },
		textEvent("\n\n"),
		{ type: "tool_execution_start", toolName: "t3" },
		textEvent("\r\n"),
		{ type: "tool_execution_start", toolName: "t4" },
		textEvent(" \n "),
		{ type: "tool_execution_start", toolName: "t5" },
		textEvent("omega"),
	];
	// Paints are coalesced to ~10 Hz, so space events beyond the paint window to observe each frame.
	const stepFake = createFakePi({ events: stepEvents, chunkGapMs: 130 });
	t.after(() => stepFake.cleanup());
	const stepHost = createFakeHost(extension, stepFake.cwd);
	const snapshots: string[] = [];
	let stepWidget: any;
	await withFakePiEnvironment(stepFake, () => stepHost.commands.get("sub").handler("step deltas", stepHost.ctx));
	stepWidget = stepHost.getWidgetFactory("subagents")(
		{
			requestRender() {
				const row = stepWidget.render(120).find((l: string) => l.includes("#1")) ?? "";
				snapshots.push(row);
			},
		},
		{ fg: (_c: string, s: string) => s },
	);
	await waitFor(() => stepHost.sentMessages[0], "step deltas completion");
	assert.ok(snapshots.some(row => row.includes("alpha") && !row.includes("part")), "captures initial split delta");
	for (const toolTag of ["[t1]", "[t2]", "[t3]", "[t4]", "[t5]"]) {
		assert.ok(
			snapshots.some(row => row.includes(toolTag) && row.includes("alpha part")),
			`preserves last line "alpha part" across whitespace/newline delta before ${toolTag}`,
		);
	}
	const finalRow = stepWidget.render(120).find((l: string) => l.includes("#1")) ?? "";
	assert.ok(finalRow.includes("omega"), `final row must show omega: ${finalRow}`);
	assert.equal(finalRow.includes("alpha part"), false);
});

function oracleVisibleWidth(str: string): number {
	// Independent plain-text oracle: strips CSI/OSC escapes and sums grapheme column widths.
	const stripped = str
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
	const segs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
	let cols = 0;
	for (const { segment } of segs.segment(stripped)) {
		if (/[\p{Emoji_Presentation}\uFE0F\u20E3]/u.test(segment)) {
			cols += 2;
			continue;
		}
		const nonMark = [...segment].find(ch => !/[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Control}]/u.test(ch));
		if (!nonMark) continue;
		const cp = nonMark.codePointAt(0)!;
		const isWide =
			(cp >= 0x1100 && cp <= 0x115f) ||
			(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
			(cp >= 0xac00 && cp <= 0xd7a3) ||
			(cp >= 0xf900 && cp <= 0xfaff) ||
			(cp >= 0xfe10 && cp <= 0xfe6f) ||
			(cp >= 0xff01 && cp <= 0xff60) ||
			(cp >= 0xffe0 && cp <= 0xffe6) ||
			(cp >= 0x20000 && cp <= 0x3fffd);
		cols += isWide ? 2 : 1;
	}
	return cols;
}

test("rendering at narrow and wide widths with wide chars and ANSI colors never exceeds width", async t => {
	// Note: @mariozechner/pi-tui / @earendil-works/pi-tui is bundled in the compiled /usr/lib/pi/pi binary
	// and cannot be imported directly from Node (ERR_MODULE_NOT_FOUND), so we check both the harness stub
	// (getVisibleWidth) and the independent oracleVisibleWidth function above.
	const longLine = "Z".repeat(600);
	const fake = createFakePi({
		events: [
			{ type: "tool_execution_start", toolName: "bash" },
			textEvent(`\x1b[2J\x1b[31m中文測試👨‍👩‍👧‍👦Cafe\u0301 a\u0300\u0323日本語\x1b[0m ${longLine}`),
		],
		delayMs: 30000,
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("寬字元👨‍👩‍👧‍👦任務", host.ctx));
	const widget = host.getWidgetFactory("subagents")(
		{ requestRender() {} },
		{ fg: (color: string, text: string) => `\x1b[3${color === "error" ? 1 : color === "success" ? 2 : 6}m${text}\x1b[39m` },
	);

	await waitFor(() => {
		const lines = widget.render(120);
		return lines.some((l: string) => l.includes("日本語")) ? lines : undefined;
	}, "wide-character last line to arrive");

	const fullLines = widget.render(200);
	assert.equal(fullLines.some(l => l.includes("\x1b[2J")), false, "non-SGR terminal control sequences are stripped");

	for (const width of [1, 2, 5, 10, 20, 40, 80]) {
		const lines = widget.render(width);
		assert.ok(lines.length >= 3, `expected frame + row at width ${width}`);
		for (const line of lines) {
			const stubWidth = await getVisibleWidth(line);
			const oracleWidth = oracleVisibleWidth(line);
			assert.ok(stubWidth <= width, `stub width ${stubWidth} exceeded max width ${width}: ${JSON.stringify(line)}`);
			assert.ok(oracleWidth <= width, `oracle width ${oracleWidth} exceeded max width ${width}: ${JSON.stringify(line)}`);
		}
	}

	await host.commands.get("subclear").handler("", host.ctx);
	await waitFor(() => fake.exits()[0], "child exit");
});

test("narrow widths shrink task label so tool and last line remain visible without dim reset leaks", async t => {
	const fake = createFakePi({
		events: [
			{ type: "tool_execution_start", toolName: "grep" },
			textEvent("scanning files for matches"),
		],
		delayMs: 30000,
	});
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);

	await withFakePiEnvironment(fake, () =>
		host.commands.get("sub").handler("long task description that would crowd out tool and output", host.ctx),
	);
	const widget = host.getWidgetFactory("subagents")(
		{ requestRender() {} },
		{
			fg: (color: string, text: string) =>
				color === "dim" ? `\x1b[2m${text}\x1b[22m` : `\x1b[36m${text}\x1b[39m`,
		},
	);

	await waitFor(() => {
		const lines = widget.render(80);
		return lines.some((l: string) => l.includes("grep") && l.includes("scanning files")) ? lines : undefined;
	}, "running row with tool and last line");

	for (const width of [20, 30, 40, 60]) {
		const lines = widget.render(width);
		const row = lines.find((l: string) => l.includes("#1")) ?? "";
		const plain = row.replace(/\x1b\[[0-9;]*m/g, "");
		assert.ok(plain.includes("grep"), `width ${width} row keeps current tool visible: ${plain}`);
		assert.ok(plain.includes("scan") || plain.includes("s..."), `width ${width} row keeps last line visible: ${plain}`);
		assert.ok(oracleVisibleWidth(row) <= width, `width ${width} fits within terminal columns`);
	}

	// Verify the truncated task label keeps its dim wrap unbroken (no stub-injected \x1b[0m inside \x1b[2m...\x1b[22m).
	const wideRow = widget.render(80).find((l: string) => l.includes("#1")) ?? "";
	const dimTaskMatch = wideRow.match(/\x1b\[2mlong task[^\x1b]*\x1b\[22m/);
	assert.ok(dimTaskMatch, `expected unbroken dim span for truncated task label in: ${JSON.stringify(wideRow)}`);

	await host.commands.get("subclear").handler("", host.ctx);
	await waitFor(() => fake.exits()[0], "narrow-width child exit");
});

test("512-character last-line cap never splits surrogate pairs, ZWJ sequences, or escape sequences", async t => {
	const zwjBoundaryFake = createFakePi({
		events: [textEvent("a".repeat(505) + "👨‍👩‍👧‍👦tail")],
	});
	const surrogateBoundaryFake = createFakePi({
		events: [textEvent("b".repeat(511) + "🚀tail")],
	});
	const escapeBoundaryFake = createFakePi({
		events: [textEvent("c".repeat(508) + "\x1b[38;2;1;2;3mhi")],
	});
	t.after(() => {
		zwjBoundaryFake.cleanup();
		surrogateBoundaryFake.cleanup();
		escapeBoundaryFake.cleanup();
	});

	const extension = await loadSubagentWidget();

	for (const [label, fake, expectedPrefix] of [
		["zwj", zwjBoundaryFake, "a".repeat(505)],
		["surrogate", surrogateBoundaryFake, "b".repeat(511)],
		["escape", escapeBoundaryFake, "c".repeat(508)],
	] as const) {
		const host = createFakeHost(extension, fake.cwd);
		await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`cap ${label}`, host.ctx));
		await waitFor(() => host.sentMessages[0], `${label} boundary completion`);
		const widget = host.getWidgetFactory("subagents")({ requestRender() {} }, { fg: (_c: string, s: string) => s });
		const row = widget.render(1000).find((l: string) => l.includes("#1")) ?? "";
		assert.ok(row.includes(expectedPrefix), `${label} kept safe prefix`);
		assert.equal(/\p{Surrogate}/u.test(row), false, `${label} produced no lone UTF-16 surrogate`);
		assert.equal(row.includes("\u200D"), false, `${label} did not split ZWJ sequence`);
		assert.equal(/\x1b\[[0-9;]*$/.test(row), false, `${label} left no incomplete ANSI escape sequence`);
	}
});

test("management tools are active only while subagents exist and preserve the host active set", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const managementTools = ["subagent_continue", "subagent_remove", "subagent_list"];
	const create = host.tools.get("subagent_create");
	host.registerTool({ name: "other-extension-lazy", description: "Fixture tool", parameters: { properties: {} }, defaultActive: false });
	assert.deepEqual(host.getActiveTools(), ["subagent_create"]);
	for (const name of managementTools) assert.equal(host.tools.get(name).defaultActive, false);
	for (const tool of host.tools.values()) {
		assert.ok(tool.description.length < 200, `${tool.name} description should be concise`);
		const schemas = [...Object.values(tool.parameters.properties) as any[]];
		while (schemas.length > 0) {
			const schema = schemas.pop();
			if (typeof schema.description === "string") {
				assert.ok(schema.description.length < 120, `${tool.name} parameter descriptions should be concise`);
			}
			if (schema.items) schemas.push(schema.items);
		}
	}
	assert.match(create.parameters.properties.skills.items.description, /launch only/i);
	assert.match(create.parameters.properties.writeAccess.description, /launch only/i);
	assert.match(create.parameters.properties.model.description, /only if the user requests a specific model/i);
	assert.match(create.description, /model override only by user request/i);
	assert.match(host.tools.get("subagent_continue").parameters.properties.skills.items.description, /turn only/i);
	assert.match(host.tools.get("subagent_continue").parameters.properties.writeAccess.description, /turn only/i);

	host.setActiveTools(["subagent_create", "other-active"]);
	await withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "startup" }));
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "other-active"]);
	const callsBeforeNoopStart = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "reload" }));
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, callsBeforeNoopStart);

	// A synchronous launch failure still leaves an error subagent, so it activates management tools.
	const failed = await create.execute("invalid", { task: "bad\u0000task", thinking: "low" }, undefined, undefined, host.ctx);
	assert.equal(failed.isError, true);
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "other-active", ...managementTools]);
	assert.equal(host.getActiveTools().includes("other-extension-lazy"), false);
	let setCalls = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await host.emit("before_agent_start", {});
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, setCalls);
	// Simulate another extension changing the active set while subagent tools are available.
	host.setActiveTools(["subagent_create", "external-new"]);
	setCalls = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await host.emit("session_tree", {});
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "external-new", ...managementTools]);
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, setCalls + 1);
	setCalls = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	const removed = await host.tools.get("subagent_remove").execute("remove", { id: 1 }, undefined, undefined, host.ctx);
	assert.match(removed.content[0].text, /removed/);
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "external-new"]);
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, setCalls + 1);
	assert.equal(host.getActiveTools().includes("other-extension-lazy"), false);

	await withFakePiEnvironment(fake, () => create.execute("recreate", {
		task: "recreated subagent", thinking: "low",
	}, undefined, undefined, host.ctx));
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "external-new", ...managementTools]);
	assert.equal(host.getActiveTools().includes("other-extension-lazy"), false);
	await waitFor(() => host.sentMessages[0], "recreated subagent to settle");
	await host.commands.get("subclear").handler("", host.ctx);
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "external-new"]);
	assert.equal(host.getActiveTools().includes("other-extension-lazy"), false);
	const callsAfterClear = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await host.commands.get("subclear").handler("", host.ctx);
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, callsAfterClear);
});

test("a new session resets management tools even when a subagent existed", async t => {
	const fake = createFakePi({ events: [], delayMs: 30000 });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const managementTools = ["subagent_continue", "subagent_remove", "subagent_list"];
	host.setActiveTools(["subagent_create", "extension-tool", ...managementTools]);
	host.addHandler("session_start", async () => {
		host.registerTool({ name: "late-session-tool", description: "Fixture tool", parameters: {} });
	});
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("long running", host.ctx));
	await waitFor(() => fake.invocations()[0], "subagent process start");
	assert.equal(host.widgets.has("subagents"), true);
	assert.ok(managementTools.every(name => host.getActiveTools().includes(name)));
	const callsBeforeReset = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await withFakePiEnvironment(fake, () => host.emit("session_start", { reason: "new" }));
	assert.equal(host.widgets.has("subagents"), false, "session_start clears the combined widget");
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "extension-tool", ...managementTools, "late-session-tool"]);
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, callsBeforeReset);
	await host.emit("before_agent_start", {});
	assert.deepEqual(host.getActiveTools(), ["subagent_create", "extension-tool", "late-session-tool"]);
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, callsBeforeReset + 1);
	const callsAfterReset = host.activeToolCalls.filter(call => call.method === "setActiveTools").length;
	await host.emit("before_agent_start", {});
	assert.equal(host.activeToolCalls.filter(call => call.method === "setActiveTools").length, callsAfterReset);
});

test("management tools excluded from the host allowlist stay inactive", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("done")] });
	t.after(() => fake.cleanup());
	const extension = await loadSubagentWidget();
	const host = createFakeHost(extension, fake.cwd);
	const managementTools = ["subagent_continue", "subagent_remove", "subagent_list"];
	host.excludeTools(managementTools);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("allowlist fixture", host.ctx));
	assert.deepEqual(host.getActiveTools(), ["subagent_create"]);
	await waitFor(() => host.sentMessages[0], "allowlisted subagent to settle");
	await host.commands.get("subclear").handler("", host.ctx);
	assert.deepEqual(host.getActiveTools(), ["subagent_create"]);
});

function writePersonaFile(dir: string, filename: string, content: string): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, filename);
	writeFileSync(file, content);
	return file;
}

test("launch without a persona produces byte-for-byte the exact same child arguments", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--model vendor/m --thinking high -- write report", host.ctx));
	await waitFor(() => host.sentMessages[0], "command launch");
	const cmdInv = await waitFor(() => fake.invocations()[0], "command invocation");
	assert.deepEqual(cmdInv.argv, [
		"--mode", "json", "-p", "--session", getOption(cmdInv.argv, "--session"), "--no-extensions",
		"--no-skills", "--no-mcp", "--no-prompt-templates", "--no-themes", "--offline",
		"--extension", helperPath,
		"--model", "vendor/m", "--tools", "read,grep,find,ls", "--thinking", "high",
		"--", "write report",
	]);
	assert.equal(cmdInv.env.PI_SUBAGENT_PERSONA_PROMPT, undefined);
	assert.equal(cmdInv.docsFilteredPrompt, "base instructions\n\nother context");

	await withFakePiEnvironment(fake, () => host.tools.get("subagent_create").execute("c1", {
		task: "tool task", thinking: "low",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[1], "tool launch");
	const toolInv = await waitFor(() => fake.invocations()[1], "tool invocation");
	assert.deepEqual(toolInv.argv, [
		"--mode", "json", "-p", "--session", getOption(toolInv.argv, "--session"), "--no-extensions",
		"--no-skills", "--no-mcp", "--no-prompt-templates", "--no-themes", "--offline",
		"--extension", helperPath,
		"--model", "test-provider/test-model", "--tools", "read,grep,find,ls", "--thinking", "low",
		"--", "tool task",
	]);
	assert.equal(toolInv.env.PI_SUBAGENT_PERSONA_PROMPT, undefined);
	assert.equal(toolInv.docsFilteredPrompt, "base instructions\n\nother context");
});

test("persona tool lists pass through exactly, default to read-only, and reject write overrides", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "tools.md",
		"---\ntools: read,custom_tool,bash\n---\nUse the declared tools.");
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "default-tools.md",
		"---\nmodel: vendor/default\n---\nUse the default tools.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const create = host.tools.get("subagent_create");

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona tools inspect", host.ctx));
	await waitFor(() => host.sentMessages[0], "tools persona completion");
	assert.equal(getOption(fake.invocations()[0].argv, "--tools"), "read,custom_tool,bash");

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona default-tools inspect", host.ctx));
	await waitFor(() => host.sentMessages[1], "default-tools persona completion");
	assert.equal(getOption(fake.invocations()[1].argv, "--tools"), "read,grep,find,ls");

	const beforeRejectedLaunch = fake.invocations().length;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona tools --write inspect", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && /--write.*--persona|--persona.*--write/i.test(item.message)));
	const rejectedTool = await withFakePiEnvironment(fake, () => create.execute("write-persona", {
		task: "inspect", persona: "tools", thinking: "low", writeAccess: true,
	}, undefined, undefined, host.ctx));
	assert.equal(rejectedTool.isError, true);
	assert.match(rejectedTool.content[0].text, /--write.*--persona|--persona.*--write/i);
	assert.equal(fake.invocations().length, beforeRejectedLaunch, "rejected launches do not start child processes");

	// Persona write access is also incompatible with write overrides on continuation.
	await withFakePiEnvironment(fake, () => create.execute("persona-for-continuation", {
		task: "initial task", persona: "tools",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[2], "persona launch for continuation");
	const beforeRejectedContinuation = fake.invocations().length;
	const rejectedToolContinue = await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("continue-write", {
		id: 3, prompt: "continue", writeAccess: true,
	}, undefined, undefined, host.ctx));
	assert.equal(rejectedToolContinue.isError, true);
	assert.match(rejectedToolContinue.content[0].text, /--write.*persona|persona.*--write/i);
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("3 --write continue", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && /--write.*persona|persona.*--write/i.test(item.message)));
	assert.equal(fake.invocations().length, beforeRejectedContinuation, "rejected continuations do not start child processes");
});

test("persona skills load through the widget resolver, add launch skills, and reject unknown names", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const agents = join(fake.cwd, ".pi", "agents");
	const withSkillsFile = writePersonaFile(agents, "with-skills.md", "---\ntools: read,custom_tool\nskills: code-search, review\nextensions: custom-helper\ncolor: '#ff0000'\ndescription: ignored description\n---\nFocused review.");
	writePersonaFile(agents, "without-skills.md", "---\ndescription: no skills field\n---\nNo skills.");
	writePersonaFile(agents, "empty-skills.md", "---\nskills:\n---\nEmpty skills.");
	const brokenFile = writePersonaFile(agents, "broken-skills.md", "---\nskills: missing-persona-skill\n---\nBroken skills.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	host.addPiCommand({ name: "skill:code-search", source: "skill", sourceInfo: { path: "/fixture/skills/code-search/SKILL.md" } });
	host.addPiCommand({ name: "skill:review", source: "skill", sourceInfo: { path: "/fixture/skills/review/SKILL.md" } });
	host.addPiCommand({ name: "skill:extra", source: "skill", sourceInfo: { path: "/fixture/skills/extra/SKILL.md" } });

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona with-skills --skills extra inspect", host.ctx));
	await waitFor(() => host.sentMessages[0], "persona with added skill completion");
	let inv = fake.invocations()[0];
	assert.deepEqual(inv.argv.flatMap((arg, index, argv) => arg === "--skill" ? [argv[index + 1]] : []), [
		"/fixture/skills/code-search/SKILL.md",
		"/fixture/skills/review/SKILL.md",
		"/fixture/skills/extra/SKILL.md",
	]);
	assert.equal(getOption(inv.argv, "--tools"), "read,custom_tool");
	assert.equal(inv.argv.filter(arg => arg === "--extension").length, 1, "only the widget helper extension is loaded");
	assert.equal(getOption(inv.argv, "--extension"), helperPath);
	assert.equal(inv.argv.includes("custom-helper"), false);

	// A continuation uses the persona snapshot in state even if its source file changes.
	writeFileSync(withSkillsFile, "---\ntools: bash\nskills: changed-skill\n---\nChanged after launch.");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --skills extra continue", host.ctx));
	await waitFor(() => host.sentMessages[1], "persona continuation completion");
	inv = fake.invocations()[1];
	assert.equal(getOption(inv.argv, "--tools"), "read,custom_tool");
	assert.deepEqual(inv.argv.flatMap((arg, index, argv) => arg === "--skill" ? [argv[index + 1]] : []), [
		"/fixture/skills/code-search/SKILL.md",
		"/fixture/skills/review/SKILL.md",
		"/fixture/skills/extra/SKILL.md",
	]);
	writeFileSync(withSkillsFile, "---\ntools: read,custom_tool\nskills: code-search, review\nextensions: custom-helper\ncolor: '#ff0000'\ndescription: ignored description\n---\nFocused review.");

	const toolLaunch = await withFakePiEnvironment(fake, () => host.tools.get("subagent_create").execute("tool-add-skill", {
		task: "inspect", persona: "with-skills", skills: ["extra"],
	}, undefined, undefined, host.ctx));
	assert.equal(toolLaunch.isError, undefined);
	await waitFor(() => host.sentMessages[2], "tool persona with added skill completion");
	inv = fake.invocations()[2];
	assert.deepEqual(inv.argv.flatMap((arg, index, argv) => arg === "--skill" ? [argv[index + 1]] : []), [
		"/fixture/skills/code-search/SKILL.md",
		"/fixture/skills/review/SKILL.md",
		"/fixture/skills/extra/SKILL.md",
	]);

	for (const [persona, index] of [["without-skills", 3], ["empty-skills", 4]] as const) {
		await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${persona} inspect`, host.ctx));
		await waitFor(() => host.sentMessages[index], `${persona} completion`);
		assert.equal(fake.invocations()[index].argv.includes("--skill"), false, `${persona} loads no skills`);
	}

	const beforeUnknown = fake.invocations().length;
	const unknown = await withFakePiEnvironment(fake, () => host.tools.get("subagent_create").execute("unknown-persona-skill", {
		task: "inspect", persona: "broken-skills",
	}, undefined, undefined, host.ctx));
	assert.equal(unknown.isError, true);
	assert.match(unknown.content[0].text, /broken-skills/);
	assert.match(unknown.content[0].text, /missing-persona-skill/);
	assert.ok(unknown.content[0].text.includes(brokenFile), "the error names the persona file");
	assert.equal(fake.invocations().length, beforeUnknown, "unknown persona skills fail before a child starts");
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona broken-skills inspect", host.ctx));
	assert.ok(host.notifications.some(item => item.level === "error" && item.message.includes("broken-skills") && item.message.includes("missing-persona-skill")));
	assert.equal(fake.invocations().length, beforeUnknown, "command launches reject unknown persona skills too");
});

test("/sub --persona and subagent_create with persona resolve model, thinking, and discovery precedence", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("reviewed")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const projectAgents = join(fake.cwd, ".pi", "agents");
	const globalAgents = join(fake.home, ".pi", "agent", "agents");

	// Global bootstrap.json + project bootstrap.json (project alias overrides global alias as a whole)
	mkdirSync(join(fake.home, ".pi", "agent"), { recursive: true });
	writeFileSync(join(fake.home, ".pi", "agent", "bootstrap.json"), JSON.stringify({
		modelAliases: {
			review: { model: "global/review-model", thinking: "high" },
			scout: { model: "global/scout-model", thinking: "low" },
		},
	}));
	mkdirSync(join(fake.cwd, ".pi"), { recursive: true });
	writeFileSync(join(fake.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		modelAliases: {
			review: { model: "project/review-model", thinking: "xhigh" },
		},
	}));

	// Project persona overrides global persona of the same name, case-insensitively
	writePersonaFile(globalAgents, "Reviewer.md", "---\nmodel: scout\nthinking: low\n---\nGlobal reviewer.");
	writePersonaFile(projectAgents, "reviewer.md", "---\nname: Reviewer\nmodel: review\n---\nProject reviewer.");
	writePersonaFile(globalAgents, "scout.md", "---\nmodel: scout:MAX\nthinking: low\n---\nGlobal scout.");
	writePersonaFile(projectAgents, "colon-tag.md", "---\nmodel: ollama/llama3:8b\nthinking: minimal\n---\nColon tag.");
	writePersonaFile(projectAgents, "full-suffix.md", "---\nmodel: example/Vendor/Model:off\nthinking: high\n---\nFull suffix.");
	writePersonaFile(projectAgents, "no-model.md", "---\nthinking: high\n---\nNo model.");
	writePersonaFile(projectAgents, "bare.md", "---\ndescription: bare persona\n---\nBare.");

	const create = host.tools.get("subagent_create");

	// 1. /sub --persona reviewer (case-insensitive, project overrides global, alias model + alias thinking)
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona reviewer check PR", host.ctx));
	await waitFor(() => host.sentMessages[0], "reviewer completion");
	let inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "project/review-model");
	assert.equal(getOption(inv.argv, "--thinking"), "xhigh");
	assert.equal(inv.argv.at(-1), "check PR");

	// 2. subagent_create with persona and no thinking (suffix :MAX wins over thinking: low and alias thinking; max passes through)
	const scoutRes = await withFakePiEnvironment(fake, () => create.execute("c-scout", {
		task: "scout repo", persona: "SCOUT",
	}, undefined, undefined, host.ctx));
	assert.equal(scoutRes.isError, undefined);
	assert.equal(scoutRes.terminate, true);
	await waitFor(() => host.sentMessages[1], "scout completion");
	inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "global/scout-model");
	assert.equal(getOption(inv.argv, "--thinking"), "max");

	// 3. Full ID with colon tag + minimal thinking pass-through
	await withFakePiEnvironment(fake, () => create.execute("c-colon", {
		task: "tag task", persona: "colon-tag",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[2], "colon-tag completion");
	inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "ollama/llama3:8b");
	assert.equal(getOption(inv.argv, "--thinking"), "minimal");

	// 4. Full ID with :off suffix overriding persona thinking: high
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona full-suffix off task", host.ctx));
	await waitFor(() => host.sentMessages[3], "full-suffix completion");
	inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "example/Vendor/Model");
	assert.equal(getOption(inv.argv, "--thinking"), "off");

	// 5. Persona with no model: uses parent's model; persona thinking: wins over parent's thinking
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona no-model inspect", host.ctx));
	await waitFor(() => host.sentMessages[4], "no-model completion");
	inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "test-provider/test-model");
	assert.equal(getOption(inv.argv, "--thinking"), "high");

	// 6. Bare persona (no model:, no thinking:) inherits parent's model and parent's thinking level
	await withFakePiEnvironment(fake, () => create.execute("c-bare", {
		task: "bare task", persona: "bare",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[5], "bare completion");
	inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "test-provider/test-model");
	assert.equal(getOption(inv.argv, "--thinking"), "medium");

	// 7. Explicit --model and --thinking (and tool args) win over persona
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona reviewer --model override/m --thinking low override cmd", host.ctx));
	await waitFor(() => host.sentMessages[6], "cmd override completion");
	inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "override/m");
	assert.equal(getOption(inv.argv, "--thinking"), "low");

	await withFakePiEnvironment(fake, () => create.execute("c-override", {
		task: "override tool", persona: "scout", model: "override/tool-m", thinking: "medium",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[7], "tool override completion");
	inv = fake.invocations().at(-1)!;
	assert.equal(getOption(inv.argv, "--model"), "override/tool-m");
	assert.equal(getOption(inv.argv, "--thinking"), "medium");

	// 8. --thinking flag still rejects levels outside low/medium/high/xhigh even with a persona
	for (const badLevel of ["off", "minimal", "max"]) {
		await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona bare --thinking ${badLevel} bad flag`, host.ctx));
		assert.ok(host.notifications.some(n => n.level === "error" && /low, medium, high, xhigh/.test(n.message)));
	}
	assert.equal(fake.invocations().length, 8);
});

test("PI_CODING_AGENT_DIR selects global persona directory and ignores ~/.pi/agent/agents", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const customAgentDir = join(fake.root, "custom-agent-dir");
	writePersonaFile(join(fake.home, ".pi", "agent", "agents"), "home-only.md", "---\nmodel: home/m\n---\nHome.");
	writePersonaFile(join(customAgentDir, "agents"), "custom-only.md", "---\nmodel: custom/m\nthinking: low\n---\nCustom.");

	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, async () => {
		process.env.PI_CODING_AGENT_DIR = customAgentDir;
		await host.commands.get("sub").handler("--persona custom-only run custom", host.ctx);
		await waitFor(() => host.sentMessages[0], "custom persona launch");
		assert.equal(getOption(fake.invocations()[0].argv, "--model"), "custom/m");

		await host.commands.get("sub").handler("--persona home-only should fail", host.ctx);
		assert.ok(host.notifications.some(n => n.level === "error" && n.message.includes("home-only")));
		assert.equal(fake.invocations().length, 1);
	});
});

test("subagent_create schema keeps persona optional, thinking optional only with persona, and lists no personas", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "secret-reviewer.md", "---\nmodel: vendor/m\nthinking: low\n---\nReview.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const create = host.tools.get("subagent_create");
	const cont = host.tools.get("subagent_continue");

	assert.equal(create.parameters.properties.persona.optional, true);
	assert.match(create.parameters.properties.persona.description, /only if the user names a persona/i);
	assert.equal(create.parameters.properties.thinking.optional, true);
	assert.equal(cont.parameters.properties.persona, undefined);
	assert.doesNotMatch(JSON.stringify(create), /secret-reviewer/);

	const missingThinking = await withFakePiEnvironment(fake, () => create.execute("no-thinking", {
		task: "missing thinking without persona",
	}, undefined, undefined, host.ctx));
	assert.equal(missingThinking.isError, true);
	assert.match(missingThinking.content[0].text, /thinking/i);

	const emptyPersona = await withFakePiEnvironment(fake, () => create.execute("empty-persona", {
		task: "empty persona", persona: "   ", thinking: "low",
	}, undefined, undefined, host.ctx));
	assert.equal(emptyPersona.isError, true);
	assert.match(emptyPersona.content[0].text, /Persona name must not be empty/);

	const badToolThinking = await withFakePiEnvironment(fake, () => create.execute("bad-thinking", {
		task: "max override", persona: "secret-reviewer", thinking: "max",
	}, undefined, undefined, host.ctx));
	assert.equal(badToolThinking.isError, true);
	assert.match(badToolThinking.content[0].text, /low, medium, high, xhigh/);

	assert.deepEqual(fake.invocations(), []);
	assert.equal(host.widgets.size, 0);
});

test("persona errors fail before any child starts, naming file, field, and search locations without fallback", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const projectAgents = join(fake.cwd, ".pi", "agents");
	const globalAgents = join(fake.home, ".pi", "agent", "agents");
	const claudeAgents = join(fake.cwd, ".claude", "agents");

	writePersonaFile(claudeAgents, "ignored-claude.md", "---\nmodel: vendor/m\n---\nIgnored.");
	const unknownAliasFile = writePersonaFile(projectAgents, "bad-alias.md", "---\nmodel: missing-alias\n---\nBad alias.");
	const badSuffixFile = writePersonaFile(projectAgents, "bad-suffix.md", "---\nmodel: review:bogus\n---\nBad suffix.");
	const badThinkingFile = writePersonaFile(projectAgents, "bad-thinking.md", "---\nmodel: vendor/m\nthinking: extreme\n---\nBad thinking.");
	const upperThinkingFile = writePersonaFile(projectAgents, "upper-thinking.md", "---\nmodel: vendor/m\nthinking: HIGH\n---\nUpper thinking.");

	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const create = host.tools.get("subagent_create");

	// Unknown persona (including one in ignored .claude/agents) names both search directories
	for (const name of ["missing-persona", "ignored-claude"]) {
		const toolRes = await withFakePiEnvironment(fake, () => create.execute(`u-${name}`, {
			task: "check", persona: name,
		}, undefined, undefined, host.ctx));
		assert.equal(toolRes.isError, true);
		assert.ok(toolRes.content[0].text.includes(projectAgents), toolRes.content[0].text);
		assert.ok(toolRes.content[0].text.includes(globalAgents), toolRes.content[0].text);
		assert.ok(toolRes.content[0].text.includes(name), toolRes.content[0].text);

		host.notifications.length = 0;
		await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${name} check`, host.ctx));
		const note = host.notifications.find(n => n.level === "error")?.message ?? "";
		assert.ok(note.includes(projectAgents) && note.includes(globalAgents) && note.includes(name), note);
	}

	// Unknown alias, invalid suffix, invalid thinking each name persona file and field, even with --model override
	const errorCases: Array<[string, string, RegExp, string?]> = [
		["bad-alias", unknownAliasFile, /"model"/, "override/m"],
		["bad-suffix", badSuffixFile, /"model"/, undefined],
		["bad-thinking", badThinkingFile, /"thinking"/, undefined],
		["upper-thinking", upperThinkingFile, /"thinking"/, undefined],
	];
	for (const [persona, file, fieldRe, modelOverride] of errorCases) {
		const toolRes = await withFakePiEnvironment(fake, () => create.execute(`err-${persona}`, {
			task: "check", persona, ...(modelOverride ? { model: modelOverride } : {}),
		}, undefined, undefined, host.ctx));
		assert.equal(toolRes.isError, true);
		assert.ok(toolRes.content[0].text.includes(file), toolRes.content[0].text);
		assert.match(toolRes.content[0].text, fieldRe);

		host.notifications.length = 0;
		await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(
			`--persona ${persona}${modelOverride ? ` --model ${modelOverride}` : ""} check`, host.ctx,
		));
		const note = host.notifications.find(n => n.level === "error")?.message ?? "";
		assert.ok(note.includes(file), note);
		assert.match(note, fieldRe);
	}

	// Invalid bootstrap.json fails naming the config file and key
	const projectConfig = join(fake.cwd, ".pi", "bootstrap.json");
	writeFileSync(projectConfig, '{"modelAliases":{"review":{"model":"short"}}}');
	const badConfigRes = await withFakePiEnvironment(fake, () => create.execute("bad-cfg", {
		task: "check", persona: "bad-alias",
	}, undefined, undefined, host.ctx));
	assert.equal(badConfigRes.isError, true);
	assert.ok(badConfigRes.content[0].text.includes(projectConfig));
	assert.ok(badConfigRes.content[0].text.includes("modelAliases.review.model"));

	assert.deepEqual(fake.invocations(), []);
	assert.equal(host.widgets.size, 0);
	assert.equal(host.sentMessages.length, 0);
});

test("queued persona launch freezes resolved model and thinking, and surfaces dequeue failures", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			slow: { delayMs: 30000 },
			"queued-persona": { events: [assistantMessageEnd("persona done")] },
		},
	});
	t.after(() => fake.cleanup());
	mkdirSync(join(fake.cwd, ".pi"), { recursive: true });
	writeFileSync(join(fake.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		modelAliases: { review: { model: "vendor/queued-review", thinking: "max" } },
	}));
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "reviewer.md", "---\nmodel: review\n---\nReview.");

	let failDocs = false;
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, {
		maxConcurrent: 1,
		resolveChildDocsExtension: () => { if (failDocs) throw new Error("docs helper missing"); return helperPath; },
	});
	const create = host.tools.get("subagent_create");
	const list = host.tools.get("subagent_list");

	await withFakePiEnvironment(fake, async () => {
		await create.execute("s1", { task: "slow", thinking: "low" }, undefined, undefined, host.ctx);
		const queued = await create.execute("s2", { task: "queued-persona", persona: "reviewer" }, undefined, undefined, host.ctx);
		assert.match(queued.content[0].text, /queued/);

		// Invalid persona while pool is full fails immediately without entering queue
		const invalidQueued = await create.execute("s3", { task: "bad", persona: "nonexistent" }, undefined, undefined, host.ctx);
		assert.equal(invalidQueued.isError, true);
		assert.match(invalidQueued.content[0].text, /Unknown persona/);
	});

	const listed = (await list.execute("l1", {}, undefined, undefined, host.ctx)).content[0].text;
	const queuedRow = listed.split("\n").find((l: string) => l.startsWith("#2"))!;
	assert.match(queuedRow, /QUEUED\] \(Turn 1, vendor\/queued-review, max\)/);

	// Dequeue failure reports the failure the way queued failures are reported today
	failDocs = true;
	await host.commands.get("subrm").handler("1", host.ctx);
	await waitFor(() => host.notifications.find(n => n.level === "error" && /docs helper missing/.test(n.message)), "queued persona failure notification");
	const failMsg = await waitFor(() => host.sentMessages[0], "queued persona failure result");
	assert.match(failMsg.message.content, /Launch failed/);
	assert.match((await list.execute("l2", {}, undefined, undefined, host.ctx)).content[0].text, /#2 \[ERROR\]/);
	await host.commands.get("subclear").handler("", host.ctx);

	// Normal queued completion uses frozen persona model & thinking even if /subcont rejects --persona
	failDocs = false;
	await withFakePiEnvironment(fake, async () => {
		await create.execute("s4", { task: "slow", thinking: "low" }, undefined, undefined, host.ctx);
		await create.execute("s5", { task: "queued-persona", persona: "reviewer" }, undefined, undefined, host.ctx);
	});
	await host.commands.get("subrm").handler("1", host.ctx);
	await waitFor(() => host.sentMessages[1], "queued persona completion");
	const inv = fake.invocations().find(i => i.argv.at(-1) === "queued-persona")!;
	assert.equal(getOption(inv.argv, "--model"), "vendor/queued-review");
	assert.equal(getOption(inv.argv, "--thinking"), "max");

	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("2 --persona reviewer follow up", host.ctx));
	assert.ok(host.notifications.some(n => n.level === "error" && /--persona cannot be used/.test(n.message)));
	await host.commands.get("subclear").handler("", host.ctx);
});

test("persona with no model inherits FALLBACK_MODEL when ctx.model is absent", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "minimal.md", "---\nthinking: off\n---\nMinimal.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	(host.ctx as any).model = undefined;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona minimal fallback check", host.ctx));
	await waitFor(() => host.sentMessages[0], "fallback model completion");
	const inv = fake.invocations()[0];
	assert.equal(getOption(inv.argv, "--model"), "openrouter/google/gemini-3.5-flash");
	assert.equal(getOption(inv.argv, "--thinking"), "off");
});

test("strip-pi-docs helper captures and deletes PI_SUBAGENT_PERSONA_PROMPT, strips only Pi's <docs>, and leaves persona-less prompts without Pi's <docs>", async t => {
	const previous = process.env.PI_SUBAGENT_PERSONA_PROMPT;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_SUBAGENT_PERSONA_PROMPT;
		else process.env.PI_SUBAGENT_PERSONA_PROMPT = previous;
	});

	let importCounter = 0;
	const registerWithEnv = async (personaEnv?: string) => {
		if (personaEnv === undefined) delete process.env.PI_SUBAGENT_PERSONA_PROMPT;
		else process.env.PI_SUBAGENT_PERSONA_PROMPT = personaEnv;
		const registerHelper = (await import(`${pathToFileURL(helperPath).href}?unit=${Date.now()}-${++importCounter}`)).default;
		let beforeAgentStart!: (event: { systemPrompt: string }) => { systemPrompt: string } | undefined;
		registerHelper({
			on(event: string, handler: typeof beforeAgentStart) {
				if (event === "before_agent_start") beforeAgentStart = handler;
			},
		});
		assert.equal("PI_SUBAGENT_PERSONA_PROMPT" in process.env, false, "helper must delete PI_SUBAGENT_PERSONA_PROMPT at registration");
		return beforeAgentStart;
	};

	const piDocs = [
		"<docs>",
		"Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):",
		"- Main documentation: <pi-package>/README.md",
		"- Additional docs: <pi-package>/docs",
		"- Examples: <pi-package>/examples (extensions, custom tools, SDK)",
		"- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory",
		"- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)",
		"- Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.",
		"</docs>",
	].join("\n");
	const nonPiDocs = "<docs>\nProject runbook for deployments.\n</docs>";
	const promptWithDocs = `base instructions\n\n${piDocs}\n\nother context`;
	const promptWithUserAndPiDocs = `base instructions\n\n${nonPiDocs}\n\n${piDocs}\n\nother context`;
	const promptWithoutDocs = "base instructions\n\nother context";

	// Persona-less: unset or empty strips only Pi's <docs> and preserves non-Pi <docs>
	for (const envValue of [undefined, ""]) {
		const beforeAgentStart = await registerWithEnv(envValue);
		assert.equal(beforeAgentStart({ systemPrompt: promptWithDocs })?.systemPrompt, "base instructions\n\nother context");
		assert.equal(beforeAgentStart({ systemPrompt: promptWithUserAndPiDocs })?.systemPrompt, `base instructions\n\n${nonPiDocs}\n\nother context`);
		assert.equal(beforeAgentStart({ systemPrompt: promptWithoutDocs }), undefined);
	}

	// With persona (including leading '-' / '@'): persona captured before deletion, prepended before base prompt with only Pi's <docs> stripped
	const personaBody = "- Be strict.\n@reviewer: inspect every edge case.";
	const beforeAgentStartWithPersona = await registerWithEnv(personaBody);
	assert.equal(
		beforeAgentStartWithPersona({ systemPrompt: promptWithDocs })?.systemPrompt,
		`${personaBody}\n\nbase instructions\n\nother context`,
	);
	assert.equal(
		beforeAgentStartWithPersona({ systemPrompt: promptWithUserAndPiDocs })?.systemPrompt,
		`${personaBody}\n\nbase instructions\n\n${nonPiDocs}\n\nother context`,
	);
	assert.equal(
		beforeAgentStartWithPersona({ systemPrompt: promptWithoutDocs })?.systemPrompt,
		`${personaBody}\n\nbase instructions\n\nother context`,
	);
});

test("persona instructions reach the child via launch environment without entering task prompt, leaking to child subprocesses, or leaking to persona-less launches", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("reviewed")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const projectAgents = join(fake.cwd, ".pi", "agents");
	const personaBody = "- Never modify files.\n@reviewer: cite file paths and line numbers.";
	writePersonaFile(projectAgents, "dash-at.md", `---\nmodel: vendor/m\nthinking: low\n---\n${personaBody}\n`);
	writePersonaFile(projectAgents, "empty-body.md", "---\nmodel: vendor/m\nthinking: low\n---\n");

	const create = host.tools.get("subagent_create");

	// 1. /sub --persona delivers persona body in env and helper output, never in argv or stdin, and removes it from child process.env
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona dash-at review patch", host.ctx));
	await waitFor(() => host.sentMessages[0], "dash-at command completion");
	const cmdInv = fake.invocations()[0];
	assert.equal(cmdInv.env.PI_SUBAGENT_PERSONA_PROMPT, personaBody);
	assert.equal("PI_SUBAGENT_PERSONA_PROMPT" in (cmdInv.envAfterHelper ?? {}), false);
	assert.equal(cmdInv.envAfterHelper?.PI_SUBAGENT_PERSONA_PROMPT, undefined);
	assert.equal(cmdInv.docsFilteredPrompt, `${personaBody}\n\nbase instructions\n\nother context`);
	assert.equal(cmdInv.argv.at(-1), "review patch");
	assert.equal(cmdInv.stdin, "");
	for (const arg of cmdInv.argv) {
		assert.equal(arg.includes("Never modify files"), false);
		assert.equal(arg.includes("@reviewer"), false);
	}
	assert.deepEqual(readdirSync(fake.sessionsDir), []);

	// 2. subagent_create with @-prefixed task keeps task in stdin and persona in env, and removes it from child process.env
	await withFakePiEnvironment(fake, () => create.execute("c-at", {
		task: "@attached-brief", persona: "dash-at",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[1], "dash-at tool completion");
	const toolInv = fake.invocations()[1];
	assert.equal(toolInv.env.PI_SUBAGENT_PERSONA_PROMPT, personaBody);
	assert.equal("PI_SUBAGENT_PERSONA_PROMPT" in (toolInv.envAfterHelper ?? {}), false);
	assert.equal(toolInv.docsFilteredPrompt, `${personaBody}\n\nbase instructions\n\nother context`);
	assert.equal(toolInv.argv.at(-1), "--");
	assert.equal(toolInv.stdin, "@attached-brief");

	// 3. Persona with empty body strips <docs> without injecting leading blank lines
	await withFakePiEnvironment(fake, () => create.execute("c-empty", {
		task: "empty body task", persona: "empty-body",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[2], "empty-body completion");
	const emptyInv = fake.invocations()[2];
	assert.equal(emptyInv.env.PI_SUBAGENT_PERSONA_PROMPT, undefined);
	assert.equal(emptyInv.docsFilteredPrompt, "base instructions\n\nother context");

	// 4. Subsequent persona-less launch receives neither persona env nor persona text
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("plain task", host.ctx));
	await waitFor(() => host.sentMessages[3], "plain completion");
	const plainInv = fake.invocations()[3];
	assert.equal(plainInv.env.PI_SUBAGENT_PERSONA_PROMPT, undefined);
	assert.equal(plainInv.docsFilteredPrompt, "base instructions\n\nother context");
	assert.equal(plainInv.argv.at(-1), "plain task");
});

test("persona body validation rejects NUL bytes and bodies over 100 KiB before any child starts", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const projectAgents = join(fake.cwd, ".pi", "agents");
	const nulFile = writePersonaFile(projectAgents, "nul-body.md", "---\nmodel: vendor/m\nthinking: low\n---\nline1\u0000line2");
	const oversizedBody = "a".repeat(100 * 1024 + 1);
	const oversizedFile = writePersonaFile(projectAgents, "oversized.md", `---\nmodel: vendor/m\nthinking: low\n---\n${oversizedBody}`);
	const exactBody = "é".repeat(50 * 1024); // 102,400 UTF-8 bytes == exact 100 KiB limit
	writePersonaFile(projectAgents, "exact-limit.md", `---\nmodel: vendor/m\nthinking: low\n---\n${exactBody}`);

	const create = host.tools.get("subagent_create");

	for (const [persona, file] of [["nul-body", nulFile], ["oversized", oversizedFile]] as const) {
		const toolRes = await withFakePiEnvironment(fake, () => create.execute(`err-${persona}`, {
			task: "check", persona,
		}, undefined, undefined, host.ctx));
		assert.equal(toolRes.isError, true);
		assert.ok(toolRes.content[0].text.includes(file), toolRes.content[0].text);
		assert.match(toolRes.content[0].text, /"body"/);

		host.notifications.length = 0;
		await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${persona} check`, host.ctx));
		const note = host.notifications.find(n => n.level === "error")?.message ?? "";
		assert.ok(note.includes(file), note);
		assert.match(note, /"body"/);
	}

	assert.deepEqual(fake.invocations(), []);
	assert.equal(existsSync(fake.sessionsDir), false);
	assert.equal(host.widgets.size, 0);

	// Exact 100 KiB (measured in UTF-8 bytes) succeeds and delivers the persona intact
	await withFakePiEnvironment(fake, () => create.execute("exact-ok", {
		task: "exact check", persona: "exact-limit",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[0], "exact-limit completion");
	const inv = fake.invocations()[0];
	assert.equal(inv.env.PI_SUBAGENT_PERSONA_PROMPT, exactBody);
	assert.equal(inv.docsFilteredPrompt, `${exactBody}\n\nbase instructions\n\nother context`);
});

test("/subcont re-sends the persona env var and docs-filtered prompt on continuation", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("turn ok")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const personaBody = "- Continue with the same strict rules.";
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "cont-persona.md", `---\nmodel: vendor/m\nthinking: low\n---\n${personaBody}`);

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona cont-persona first turn", host.ctx));
	await waitFor(() => host.sentMessages[0], "first turn completion");

	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 second turn", host.ctx));
	await waitFor(() => host.sentMessages[1], "second turn completion");

	assert.equal(fake.invocations().length, 2);
	const secondInv = fake.invocations()[1];
	assert.equal(secondInv.env.PI_SUBAGENT_PERSONA_PROMPT, personaBody);
	assert.equal("PI_SUBAGENT_PERSONA_PROMPT" in (secondInv.envAfterHelper ?? {}), false);
	assert.equal(secondInv.docsFilteredPrompt, `${personaBody}\n\nbase instructions\n\nother context`);
	assert.equal(secondInv.argv.at(-1), "second turn");
});

test("queued persona launch delivers snapshotted persona instructions even if the persona file changes before dequeue", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			slow: { delayMs: 30000 },
			"queued-instructions": { events: [assistantMessageEnd("snapshot ok")] },
		},
	});
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, { maxConcurrent: 1 });
	const personaFile = writePersonaFile(
		join(fake.cwd, ".pi", "agents"),
		"snap.md",
		"---\nmodel: vendor/m\nthinking: low\n---\n- Original snapshotted instruction.",
	);

	await withFakePiEnvironment(fake, async () => {
		await host.tools.get("subagent_create").execute("s1", { task: "slow", thinking: "low" }, undefined, undefined, host.ctx);
		const queued = await host.tools.get("subagent_create").execute("s2", {
			task: "queued-instructions", persona: "snap",
		}, undefined, undefined, host.ctx);
		assert.match(queued.content[0].text, /queued/);
	});

	// Mutate and remove the persona file while #2 is still queued
	writeFileSync(personaFile, "---\nmodel: vendor/m\nthinking: low\n---\nMutated instruction.");
	rmSync(personaFile);

	await host.commands.get("subrm").handler("1", host.ctx);
	await waitFor(() => host.sentMessages[0], "queued snapshot completion");
	const inv = fake.invocations().find(i => i.argv.at(-1) === "queued-instructions")!;
	assert.equal(inv.env.PI_SUBAGENT_PERSONA_PROMPT, "- Original snapshotted instruction.");
	assert.equal(inv.docsFilteredPrompt, "- Original snapshotted instruction.\n\nbase instructions\n\nother context");
	await host.commands.get("subclear").handler("", host.ctx);
});

test("persona widget rows show the persona, model, and thinking level while persona-less rows stay unchanged", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("same result")] });
	t.after(() => fake.cleanup());
	const reviewerFile = writePersonaFile(join(fake.cwd, ".pi", "agents"), "reviewer.md", "---\nmodel: openai/gpt-5\nthinking: high\n---\nReview carefully.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona reviewer inspect the change", host.ctx));
	await waitFor(() => host.sentMessages[0], "persona subagent result");
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const personaRow = widget.render(120).find((line: string) => line.includes("#1"))!;
	assert.ok(personaRow.includes("#1 reviewer · openai/gpt-5 (high)"), personaRow);
	assert.ok(host.notifications.some(item => item.message === "Subagent #1 reviewer · openai/gpt-5 (high)"));

	writeFileSync(reviewerFile, "---\nname: changed-reviewer\nmodel: vendor/changed\nthinking: low\n---\nChanged after launch.");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 follow-up task", host.ctx));
	await waitFor(() => host.sentMessages[1], "persona continuation result");
	assert.ok(host.notifications.some(item => item.message === "Subagent #1 reviewer · openai/gpt-5 (high)"));
	const continuedRow = widget.render(120).find((line: string) => line.includes("#1"))!;
	assert.ok(continuedRow.includes("reviewer · openai/gpt-5 (high)"), continuedRow);
	assert.doesNotMatch(continuedRow, /changed-reviewer|vendor\/changed/);

	const plainHost = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => plainHost.commands.get("sub").handler("--model openai/gpt-5 --thinking high inspect the change", plainHost.ctx));
	await waitFor(() => plainHost.sentMessages[0], "persona-less subagent result");
	assert.ok(plainHost.notifications.some(item => item.message === "Subagent #1: openai/gpt-5 (high thinking)"));
	const plainWidget = plainHost.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const plainRow = plainWidget.render(120).find((line: string) => line.includes("#1"))!;
	assert.equal(plainRow, "✓ #1 done 0s inspect the change Tools: 0 [-]");
	await withFakePiEnvironment(fake, () => plainHost.commands.get("subcont").handler("1 follow-up task", plainHost.ctx));
	await waitFor(() => plainHost.sentMessages[1], "persona-less continuation result");
	assert.ok(plainHost.notifications.some(item => item.message === "Subagent #1: openai/gpt-5 (high thinking)"));
});

test("persona widget rows truncate long wide persona names within the terminal width", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("done")] });
	t.after(() => fake.cleanup());
	const personaName = "界レビュー担当".repeat(8);
	writePersonaFile(join(fake.cwd, ".pi", "agents"), `${personaName}.md`, "---\nmodel: vendor/m\nthinking: max\n---\nLong persona.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${personaName} long-name task`, host.ctx));
	await waitFor(() => host.sentMessages[0], "long persona subagent result");
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const mediumRow = widget.render(60).find((line: string) => line.includes("#1"))!;
	assert.ok(mediumRow.includes("#1 界"), mediumRow);
	for (const width of [12, 24, 40, 60, 120]) {
		for (const line of widget.render(width)) {
			assert.ok(await getVisibleWidth(line) <= width, `row exceeded ${width} columns: ${line}`);
		}
	}
});

test("persona names do not change result text or notify-only notice content", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("shared answer")] });
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "reviewer.md", "---\nmodel: vendor/m\nthinking: high\n---\nReview carefully.");
	const personaHost = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const plainHost = createFakeHost(await loadSubagentWidget(), fake.cwd);

	await withFakePiEnvironment(fake, () => personaHost.commands.get("sub").handler("--persona reviewer same task", personaHost.ctx));
	await withFakePiEnvironment(fake, () => plainHost.commands.get("sub").handler("--model vendor/m --thinking high same task", plainHost.ctx));
	const personaResult = await waitFor(() => personaHost.sentMessages[0], "persona result delivered to parent");
	const plainResult = await waitFor(() => plainHost.sentMessages[0], "persona-less result delivered to parent");
	assert.equal(personaResult.message.content, plainResult.message.content);
	assert.doesNotMatch(personaResult.message.content, /reviewer/);

	await withFakePiEnvironment(fake, () => personaHost.commands.get("sub").handler("--persona reviewer --notify-only same private task", personaHost.ctx));
	await withFakePiEnvironment(fake, () => plainHost.commands.get("sub").handler("--model vendor/m --thinking high --notify-only same private task", plainHost.ctx));
	const personaNotice = await waitFor(() => personaHost.entries[0], "persona notify-only notice");
	const plainNotice = await waitFor(() => plainHost.entries[0], "persona-less notify-only notice");
	assert.equal(personaNotice.data.text, plainNotice.data.text);
	assert.doesNotMatch(personaNotice.data.text, /reviewer/);
	assert.equal(personaHost.sentMessages.length, 1);
	assert.equal(plainHost.sentMessages.length, 1);
});

test("queued persona rows show the queued model and thinking level", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			blocking: { delayMs: 30000 },
			queued: { events: [assistantMessageEnd("queued done")] },
		},
	});
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "reviewer.md", "---\nmodel: vendor/reviewer\nthinking: high\n---\nReview carefully.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, { maxConcurrent: 1 });

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--model vendor/block --thinking high blocking", host.ctx));
	await waitFor(() => fake.invocations()[0], "blocking subagent launch");
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona reviewer --thinking low queued", host.ctx));
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const row = widget.render(120).find((line: string) => line.includes("○ #2"))!;
	assert.ok(row.includes("reviewer · vendor/reviewer (low)"), row);
	assert.ok(row.includes("queued"), row);
});

test("queued persona continuations show their queued model and thinking level", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			"first turn": { events: [assistantMessageEnd("first done")] },
			blocking: { delayMs: 30000 },
			"queued follow-up": { events: [assistantMessageEnd("follow-up done")] },
		},
	});
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "reviewer.md", "---\nmodel: vendor/reviewer\nthinking: high\n---\nReview carefully.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, { maxConcurrent: 1 });

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona reviewer first turn", host.ctx));
	await waitFor(() => host.sentMessages[0], "first persona turn");
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--model vendor/block --thinking low blocking", host.ctx));
	await waitFor(() => fake.invocations()[1], "blocking subagent launch");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --model vendor/override queued follow-up", host.ctx));
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const row = widget.render(120).find((line: string) => line.includes("○ #1"))!;
	assert.ok(row.includes("reviewer · vendor/override (high)"), row);
	assert.ok(row.includes("queued"), row);
});

test("a persona launch that fails before spawn keeps a non-empty display model", async t => {
	const fake = createFakePi({ events: [] });
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "reviewer.md", "---\nmodel: vendor/reviewer\nthinking: high\n---\nReview carefully.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona reviewer bad\u0000task", host.ctx));
	assert.equal(fake.invocations().length, 0);
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const row = widget.render(120).find((line: string) => line.includes("#1"))!;
	assert.ok(row.includes("reviewer · vendor/reviewer (high)"), row);
	assert.doesNotMatch(row, /reviewer ·\s+\(/);
});

test("persona names and models containing controls fail resolution before either launch path", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("should not launch")] });
	t.after(() => fake.cleanup());
	const agents = join(fake.cwd, ".pi", "agents");
	const escapedModel = `openai/gpt-5\u001b]0;pwned\u0007\u001b[2J`;
	const escapedName = `reviewer\u001b[2J`;
	const filenameName = "line1\nline2\tend";
	const modelFile = writePersonaFile(agents, "bad-model.md", `---\nmodel: ${escapedModel}\n---\nBad model.`);
	const tabModelFile = writePersonaFile(agents, "tab-model.md", "---\nmodel: vendor/\tmodel\n---\nTab model.");
	const nameFile = writePersonaFile(agents, "bad-name.md", `---\nname: ${escapedName}\nmodel: vendor/m\n---\nBad name.`);
	const filenameFile = writePersonaFile(agents, `${filenameName}.md`, "---\nmodel: vendor/m\n---\nFilename-derived name.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const create = host.tools.get("subagent_create");

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona bad-model model task", host.ctx));
	const modelError = host.notifications.find(item => item.level === "error")?.message ?? "";
	assert.ok(modelError.includes(modelFile), modelError);
	assert.match(modelError, /"model".*control/i);
	const modelToolError = await withFakePiEnvironment(fake, () => create.execute("escaped-model-tool", {
		task: "model task", persona: "bad-model",
	}, undefined, undefined, host.ctx));
	assert.equal(modelToolError.isError, true);
	assert.ok(modelToolError.content[0].text.includes(modelFile), modelToolError.content[0].text);
	assert.match(modelToolError.content[0].text, /"model".*control/i);
	const tabModelError = await withFakePiEnvironment(fake, () => create.execute("tab-model", {
		task: "tab model task", persona: "tab-model",
	}, undefined, undefined, host.ctx));
	assert.equal(tabModelError.isError, true);
	assert.ok(tabModelError.content[0].text.includes(tabModelFile), tabModelError.content[0].text);
	assert.match(tabModelError.content[0].text, /"model".*control/i);

	const nameError = await withFakePiEnvironment(fake, () => create.execute("escaped-name", {
		task: "name task", persona: escapedName,
	}, undefined, undefined, host.ctx));
	assert.equal(nameError.isError, true);
	assert.ok(nameError.content[0].text.includes(nameFile), nameError.content[0].text);
	assert.match(nameError.content[0].text, /"name".*control/i);
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${escapedName} name task`, host.ctx));
	const escapedNameError = host.notifications.find(item => item.level === "error")?.message ?? "";
	assert.ok(escapedNameError.includes(nameFile), escapedNameError);
	assert.match(escapedNameError, /"name".*control/i);

	const filenameError = await withFakePiEnvironment(fake, () => create.execute("filename-name", {
		task: "filename task", persona: filenameName,
	}, undefined, undefined, host.ctx));
	assert.equal(filenameError.isError, true);
	assert.ok(filenameError.content[0].text.includes(filenameFile.replace(/[\r\n\t]+/g, " ")), filenameError.content[0].text);
	assert.match(filenameError.content[0].text, /"name".*control/i);

	assert.equal(fake.invocations().length, 0);
	assert.equal(host.widgets.size, 0);
});

test("widget rows strip C1 and bidi controls from task and streamed text", async t => {
	const unsafe = "\u009b31m\u202e";
	const fake = createFakePi({ events: [textEvent(`stream ${unsafe} text`), assistantMessageEnd("finished")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`inspect ${unsafe} files`, host.ctx));
	await waitFor(() => host.sentMessages[0], "control-bearing task result");
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const row = widget.render(120).find((line: string) => line.includes("#1"))!;
	assert.doesNotMatch(row, /[\u0080-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
	assert.ok(row.includes("inspect 31m files"), row);
	assert.ok(row.includes("stream 31m text"), row);
});

test("persona row and info lines use the same sanitized metadata on launch and continue", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("done")] });
	t.after(() => fake.cleanup());
	const agents = join(fake.cwd, ".pi", "agents");
	const unsafeName = "reviewer\u202e";
	const aliasModel = "vendor/m";
	writePersonaFile(agents, "reviewer.md", `---\nname: ${unsafeName}\nmodel: poison\nthinking: high\n---\nReview carefully.`);
	mkdirSync(join(fake.cwd, ".pi"), { recursive: true });
	writeFileSync(join(fake.cwd, ".pi", "bootstrap.json"), JSON.stringify({ modelAliases: { poison: { model: aliasModel } } }));
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${unsafeName} first turn`, host.ctx));
	await waitFor(() => host.sentMessages[0], "persona launch result");
	const info = host.notifications.find(item => item.message.startsWith("Subagent #1 "))?.message ?? "";
	assert.equal(info, "Subagent #1 reviewer · vendor/m (high)");
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const row = widget.render(120).find((line: string) => line.includes("#1"))!;
	assert.ok(row.includes("reviewer · vendor/m (high)"), row);

	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 follow-up", host.ctx));
	await waitFor(() => host.sentMessages[1], "persona continuation result");
	assert.ok(host.notifications.some(item => item.message === "Subagent #1 reviewer · vendor/m (high)"));
});

test("bidi-only persona names and alias-resolved control characters fail before either launch path", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("should not launch")] });
	t.after(() => fake.cleanup());
	const agents = join(fake.cwd, ".pi", "agents");
	const personaName = "\u202e";
	const personaFile = writePersonaFile(agents, "bidi-only.md", `---\nname: ${personaName}\nmodel: poison\n---\nUnsafe alias.`);
	const emptyName = "\u200f";
	const emptyNameFile = writePersonaFile(agents, "empty-visible-name.md", `---\nname: ${emptyName}\nmodel: vendor/safe\n---\nSafe model.`);
	const escapedModel = "vendor/\u001b]0;pwned\u0007model";
	mkdirSync(join(fake.cwd, ".pi"), { recursive: true });
	writeFileSync(join(fake.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		modelAliases: { poison: { model: escapedModel } },
	}));
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const create = host.tools.get("subagent_create");

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${personaName} first turn`, host.ctx));
	const commandError = host.notifications.find(item => item.level === "error")?.message ?? "";
	assert.ok(commandError.includes(personaFile), commandError);
	assert.match(commandError, /"model".*control/i);

	const toolError = await withFakePiEnvironment(fake, () => create.execute("bidi-alias", {
		task: "first turn", persona: personaName,
	}, undefined, undefined, host.ctx));
	assert.equal(toolError.isError, true);
	assert.ok(toolError.content[0].text.includes(personaFile), toolError.content[0].text);
	assert.match(toolError.content[0].text, /"model".*control/i);

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${emptyName} empty visible name`, host.ctx));
	const emptyNameCommandError = host.notifications.at(-1)?.message ?? "";
	assert.ok(emptyNameCommandError.includes(emptyNameFile), emptyNameCommandError);
	assert.match(emptyNameCommandError, /"name".*visible/i);
	const emptyNameToolError = await withFakePiEnvironment(fake, () => create.execute("empty-visible-name", {
		task: "check", persona: emptyName,
	}, undefined, undefined, host.ctx));
	assert.equal(emptyNameToolError.isError, true);
	assert.match(emptyNameToolError.content[0].text, /"name".*visible/i);
	assert.deepEqual(fake.invocations(), []);
	assert.equal(host.widgets.size, 0);
});

test("persona errors sanitize hostile names and file paths before notifying the parent", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("should not launch")] });
	t.after(() => fake.cleanup());
	const hostileName = "ev\u001b]0;pwned\u0007il";
	const personaFile = writePersonaFile(
		join(fake.cwd, ".pi", "agents"),
		`${hostileName}.md`,
		`---\nname: ${hostileName}\nmodel: vendor/m\n---\nHostile metadata.`,
	);
	const safePersonaFile = personaFile.replace(/\u001b\]0;pwned\u0007/g, "");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const create = host.tools.get("subagent_create");

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona missing check", host.ctx));
	const unknownError = host.notifications.find(item => item.level === "error")?.message ?? "";
	assert.match(unknownError, /Available:.*evil/);
	assert.doesNotMatch(unknownError, /[\u0000-\u001f\u007f-\u009f]/);

	const fileError = await withFakePiEnvironment(fake, () => create.execute("hostile-name", {
		task: "check", persona: hostileName,
	}, undefined, undefined, host.ctx));
	assert.equal(fileError.isError, true);
	assert.ok(fileError.content[0].text.includes(safePersonaFile), fileError.content[0].text);
	assert.match(fileError.content[0].text, /"name".*control/i);
	assert.doesNotMatch(fileError.content[0].text, /[\u0000-\u001f\u007f-\u009f]/);
	assert.deepEqual(fake.invocations(), []);
});

test("persona rows retain task and compact row details at narrow and medium widths", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("done")] });
	t.after(() => fake.cleanup());
	const personaName = "界レビュー担当".repeat(8);
	writePersonaFile(join(fake.cwd, ".pi", "agents"), `${personaName}.md`, "---\nmodel: openrouter/anthropic/claude-sonnet-4.5-20250929-preview\nthinking: high\n---\nLong persona.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler(`--persona ${personaName} inspect the changed files`, host.ctx));
	await waitFor(() => host.sentMessages[0], "long persona result");
	const widget = host.getWidgetFactory("subagents")({}, { fg: (_color: string, text: string) => text });
	const narrow = widget.render(24).find((line: string) => line.includes("#1"))!;
	const medium = widget.render(35).find((line: string) => line.includes("#1"))!;
	const wide = widget.render(60).find((line: string) => line.includes("#1"))!;
	const roomy = widget.render(90).find((line: string) => line.includes("#1"))!;
	assert.ok(narrow.includes("ins"), narrow);
	assert.ok(medium.includes("0s"), medium);
	assert.ok(medium.includes("inspect"), medium);
	assert.ok(medium.includes("[-]"), medium);
	assert.ok(wide.includes("done"), wide);
	assert.ok(wide.includes("0s"), wide);
	assert.ok(wide.includes("inspect"), wide);
	assert.ok(roomy.includes("done"), roomy);
	assert.ok(roomy.includes("0s"), roomy);
	assert.ok(roomy.includes("inspect"), roomy);
});

test("continuation reuses snapshotted persona skill paths even if skills are uninstalled or cwd changes", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const localSkillDir = join(fake.cwd, "local-skills", "repo-skill");
	mkdirSync(localSkillDir, { recursive: true });
	const localSkillFile = join(localSkillDir, "SKILL.md");
	writeFileSync(localSkillFile, "---\nname: repo-skill\ndescription: local\n---\nBody.");
	const personaFile = writePersonaFile(
		join(fake.cwd, ".pi", "agents"),
		"skilled.md",
		"---\nmodel: vendor/m\nthinking: low\nskills: code-search, ./local-skills/repo-skill/SKILL.md\n---\nUse snapshotted skills.",
	);

	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	host.addPiCommand({ name: "skill:code-search", source: "skill", sourceInfo: { path: "/fixture/skills/code-search/SKILL.md" } });

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona skilled turn one", host.ctx));
	await waitFor(() => host.sentMessages[0], "skilled turn 1 completion");

	// Uninstall the loaded skill, switch cwd, and delete the persona file before continuing.
	host.removePiCommand("skill:code-search");
	const otherCwd = join(fake.root, "other-cwd");
	mkdirSync(otherCwd, { recursive: true });
	(host.ctx as any).cwd = otherCwd;
	rmSync(personaFile);

	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 turn two", host.ctx));
	await waitFor(() => host.sentMessages[1], "skilled /subcont turn 2 completion");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("cont-snap-skill", {
		id: 1, prompt: "turn three",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[2], "skilled subagent_continue turn 3 completion");

	for (const index of [0, 1, 2]) {
		const inv = fake.invocations()[index];
		assert.deepEqual(inv.argv.flatMap((arg, idx, argv) => arg === "--skill" ? [argv[idx + 1]] : []), [
			"/fixture/skills/code-search/SKILL.md",
			localSkillFile,
		]);
	}
});

test("--skills on persona launch or continue applies to that turn only", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const agents = join(fake.cwd, ".pi", "agents");
	writePersonaFile(agents, "with-skills.md", "---\nmodel: vendor/m\nthinking: low\nskills: code-search, review\n---\nReview.");
	writePersonaFile(agents, "no-skills.md", "---\nmodel: vendor/m\nthinking: low\n---\nPlain.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	host.addPiCommand({ name: "skill:code-search", source: "skill", sourceInfo: { path: "/fixture/skills/code-search/SKILL.md" } });
	host.addPiCommand({ name: "skill:review", source: "skill", sourceInfo: { path: "/fixture/skills/review/SKILL.md" } });
	host.addPiCommand({ name: "skill:extra", source: "skill", sourceInfo: { path: "/fixture/skills/extra/SKILL.md" } });

	const skillsOf = (invIndex: number) =>
		fake.invocations()[invIndex].argv.flatMap((arg, i, argv) => arg === "--skill" ? [argv[i + 1]] : []);

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona with-skills --skills extra turn 1", host.ctx));
	await waitFor(() => host.sentMessages[0], "turn 1 completion");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 turn 2", host.ctx));
	await waitFor(() => host.sentMessages[1], "turn 2 completion");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --skills extra turn 3", host.ctx));
	await waitFor(() => host.sentMessages[2], "turn 3 completion");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 turn 4", host.ctx));
	await waitFor(() => host.sentMessages[3], "turn 4 completion");

	assert.deepEqual(skillsOf(0), ["/fixture/skills/code-search/SKILL.md", "/fixture/skills/review/SKILL.md", "/fixture/skills/extra/SKILL.md"]);
	assert.deepEqual(skillsOf(1), ["/fixture/skills/code-search/SKILL.md", "/fixture/skills/review/SKILL.md"]);
	assert.deepEqual(skillsOf(2), ["/fixture/skills/code-search/SKILL.md", "/fixture/skills/review/SKILL.md", "/fixture/skills/extra/SKILL.md"]);
	assert.deepEqual(skillsOf(3), ["/fixture/skills/code-search/SKILL.md", "/fixture/skills/review/SKILL.md"]);

	// Persona with no skills: --skills on subagent_continue lasts for that turn only.
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_create").execute("c-none", {
		task: "t1", persona: "no-skills",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[4], "no-skills turn 1");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("c-none-2", {
		id: 2, prompt: "t2", skills: ["extra"],
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[5], "no-skills turn 2");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("c-none-3", {
		id: 2, prompt: "t3",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[6], "no-skills turn 3");

	assert.deepEqual(skillsOf(4), []);
	assert.deepEqual(skillsOf(5), ["/fixture/skills/extra/SKILL.md"]);
	assert.deepEqual(skillsOf(6), []);
});

test("continuing a persona subagent preserves snapshotted prompt, tools, skills, model and thinking after persona edits or deletion", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	mkdirSync(join(fake.cwd, ".pi"), { recursive: true });
	const configFile = join(fake.cwd, ".pi", "bootstrap.json");
	writeFileSync(configFile, JSON.stringify({
		modelAliases: { review: { model: "vendor/snap-model", thinking: "max" } },
	}));
	const agents = join(fake.cwd, ".pi", "agents");
	const fullBody = "- Original persona rule.\n@reviewer: stay strict.";
	const fullFile = writePersonaFile(
		agents,
		"snap-full.md",
		`---\nmodel: review\ntools: read,custom_tool\nskills: code-search\nextensions: ignored-ext\ncolor: '#112233'\ndescription: ignored\n---\n${fullBody}`,
	);
	const minimalBody = "Minimal inherited persona.";
	const minimalFile = writePersonaFile(agents, "snap-minimal.md", `---\nthinking: off\n---\n${minimalBody}`);

	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	host.addPiCommand({ name: "skill:code-search", source: "skill", sourceInfo: { path: "/fixture/skills/code-search/SKILL.md" } });
	host.addPiCommand({ name: "skill:other", source: "skill", sourceInfo: { path: "/fixture/skills/other/SKILL.md" } });

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona snap-full first full", host.ctx));
	await waitFor(() => host.sentMessages[0], "full turn 1");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_create").execute("c-min", {
		task: "first minimal", persona: "snap-minimal",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[1], "minimal turn 1");

	// Mutate config, edit both persona files, delete them, and change parent model before continuing.
	writeFileSync(configFile, JSON.stringify({
		modelAliases: { review: { model: "vendor/mutated-model", thinking: "low" } },
	}));
	writeFileSync(fullFile, "---\nmodel: vendor/mutated\nthinking: low\ntools: bash,write\nskills: other\n---\nMutated body.");
	writeFileSync(minimalFile, "---\nmodel: vendor/mutated\nthinking: high\ntools: write\n---\nMutated minimal.");
	rmSync(fullFile);
	rmSync(minimalFile);
	(host.ctx as any).model = { provider: "changed-provider", id: "changed-model" };

	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 second full", host.ctx));
	await waitFor(() => host.sentMessages[2], "full /subcont");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("cont-full", {
		id: 1, prompt: "third full",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[3], "full subagent_continue");

	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("cont-min", {
		id: 2, prompt: "second minimal",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[4], "minimal subagent_continue");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("2 third minimal", host.ctx));
	await waitFor(() => host.sentMessages[5], "minimal /subcont");

	const fullSession = getOption(fake.invocations()[0].argv, "--session");
	for (const idx of [0, 2, 3]) {
		const inv = fake.invocations()[idx];
		assert.equal(getOption(inv.argv, "--session"), fullSession);
		assert.equal(getOption(inv.argv, "--model"), "vendor/snap-model");
		assert.equal(getOption(inv.argv, "--thinking"), "max");
		assert.equal(getOption(inv.argv, "--tools"), "read,custom_tool");
		assert.deepEqual(inv.argv.flatMap((a, i, argv) => a === "--skill" ? [argv[i + 1]] : []), ["/fixture/skills/code-search/SKILL.md"]);
		assert.deepEqual(inv.argv.flatMap((a, i, argv) => a === "--extension" ? [argv[i + 1]] : []), [helperPath]);
		assert.equal(inv.env.PI_SUBAGENT_PERSONA_PROMPT, fullBody);
		assert.equal("PI_SUBAGENT_PERSONA_PROMPT" in (inv.envAfterHelper ?? {}), false);
		assert.equal(inv.docsFilteredPrompt, `${fullBody}\n\nbase instructions\n\nother context`);
	}

	const minimalSession = getOption(fake.invocations()[1].argv, "--session");
	for (const idx of [1, 4, 5]) {
		const inv = fake.invocations()[idx];
		assert.equal(getOption(inv.argv, "--session"), minimalSession);
		assert.equal(getOption(inv.argv, "--model"), "test-provider/test-model");
		assert.equal(getOption(inv.argv, "--thinking"), "off");
		assert.equal(getOption(inv.argv, "--tools"), "read,grep,find,ls");
		assert.equal(inv.argv.includes("--skill"), false);
		assert.deepEqual(inv.argv.flatMap((a, i, argv) => a === "--extension" ? [argv[i + 1]] : []), [helperPath]);
		assert.equal(inv.env.PI_SUBAGENT_PERSONA_PROMPT, minimalBody);
		assert.equal(inv.docsFilteredPrompt, `${minimalBody}\n\nbase instructions\n\nother context`);
	}
});

test("sticky model and thinking overrides work on persona continue, and persona-less continue keeps exact argv", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	writePersonaFile(
		join(fake.cwd, ".pi", "agents"),
		"sticky.md",
		"---\nmodel: vendor/base\nthinking: minimal\ntools: read,grep\nskills: code-search\n---\nBase persona.",
	);
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	host.addPiCommand({ name: "skill:code-search", source: "skill", sourceInfo: { path: "/fixture/skills/code-search/SKILL.md" } });
	host.addPiCommand({ name: "skill:extra", source: "skill", sourceInfo: { path: "/fixture/skills/extra/SKILL.md" } });

	// 1. Persona subagent: base -> /subcont override -> sticky -> subagent_continue override -> sticky
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona sticky turn 1", host.ctx));
	await waitFor(() => host.sentMessages[0], "sticky turn 1");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --model vendor/override1 --thinking xhigh turn 2", host.ctx));
	await waitFor(() => host.sentMessages[1], "sticky turn 2");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 turn 3", host.ctx));
	await waitFor(() => host.sentMessages[2], "sticky turn 3");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("c-over", {
		id: 1, prompt: "turn 4", model: "vendor/override2", thinking: "low",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[3], "sticky turn 4");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("c-kept", {
		id: 1, prompt: "turn 5",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[4], "sticky turn 5");

	const expectedModels = [
		["vendor/base", "minimal"],
		["vendor/override1", "xhigh"],
		["vendor/override1", "xhigh"],
		["vendor/override2", "low"],
		["vendor/override2", "low"],
	];
	expectedModels.forEach(([model, thinking], idx) => {
		const inv = fake.invocations()[idx];
		assert.equal(getOption(inv.argv, "--model"), model);
		assert.equal(getOption(inv.argv, "--thinking"), thinking);
		assert.equal(getOption(inv.argv, "--tools"), "read,grep");
		assert.equal(inv.env.PI_SUBAGENT_PERSONA_PROMPT, "Base persona.");
	});

	// 2. Launch-time overrides stay sticky on continue too
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona sticky --model vendor/launch-override --thinking high launch override", host.ctx));
	await waitFor(() => host.sentMessages[5], "launch override turn 1");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("2 follow up", host.ctx));
	await waitFor(() => host.sentMessages[6], "launch override turn 2");
	assert.equal(getOption(fake.invocations()[6].argv, "--model"), "vendor/launch-override");
	assert.equal(getOption(fake.invocations()[6].argv, "--thinking"), "high");

	// 3. Persona-less subagent continue produces byte-for-byte identical child argv
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--model vendor/plain --thinking high plain start", host.ctx));
	await waitFor(() => host.sentMessages[7], "plain launch");
	const plainSession = getOption(fake.invocations()[7].argv, "--session")!;

	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("3 plain cont 1", host.ctx));
	await waitFor(() => host.sentMessages[8], "plain cont 1");
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("3 --model vendor/plain2 --thinking low --write --skills extra plain cont 2", host.ctx));
	await waitFor(() => host.sentMessages[9], "plain cont 2");
	await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("plain-c3", {
		id: 3, prompt: "plain cont 3",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[10], "plain cont 3");

	assert.deepEqual(fake.invocations()[8].argv, [
		"--mode", "json", "-p", "--session", plainSession, "--no-extensions",
		"--no-skills", "--no-mcp", "--no-prompt-templates", "--no-themes", "--offline",
		"--extension", helperPath,
		"--model", "vendor/plain", "--tools", "read,grep,find,ls", "--thinking", "high",
		"--", "plain cont 1",
	]);
	assert.deepEqual(fake.invocations()[9].argv, [
		"--mode", "json", "-p", "--session", plainSession, "--no-extensions",
		"--no-skills", "--no-mcp", "--no-prompt-templates", "--no-themes", "--offline",
		"--extension", helperPath,
		"--model", "vendor/plain2", "--tools", "read,grep,find,ls,bash,edit,write", "--thinking", "low",
		"--skill", "/fixture/skills/extra/SKILL.md",
		"--", "plain cont 2",
	]);
	assert.deepEqual(fake.invocations()[10].argv, [
		"--mode", "json", "-p", "--session", plainSession, "--no-extensions",
		"--no-skills", "--no-mcp", "--no-prompt-templates", "--no-themes", "--offline",
		"--extension", helperPath,
		"--model", "vendor/plain2", "--tools", "read,grep,find,ls", "--thinking", "low",
		"--", "plain cont 3",
	]);
	for (const idx of [8, 9, 10]) {
		assert.equal(fake.invocations()[idx].env.PI_SUBAGENT_PERSONA_PROMPT, undefined);
		assert.equal(fake.invocations()[idx].docsFilteredPrompt, "base instructions\n\nother context");
	}
});

test("--persona and --write are rejected on continue for persona subagents with and without tools", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const agents = join(fake.cwd, ".pi", "agents");
	writePersonaFile(agents, "with-tools.md", "---\nmodel: vendor/m\nthinking: low\ntools: read,grep\n---\nWith tools.");
	writePersonaFile(agents, "default-tools.md", "---\nmodel: vendor/m\nthinking: low\n---\nDefault tools.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const cont = host.tools.get("subagent_continue");
	assert.equal(cont.parameters.properties.persona, undefined);

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona with-tools first", host.ctx));
	await waitFor(() => host.sentMessages[0], "with-tools launch");
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona default-tools second", host.ctx));
	await waitFor(() => host.sentMessages[1], "default-tools launch");

	const beforeRejected = fake.invocations().length;
	for (const id of [1, 2]) {
		host.notifications.length = 0;
		await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler(`${id} --persona default-tools nope`, host.ctx));
		assert.ok(host.notifications.some(n => n.level === "error" && /--persona cannot be used/.test(n.message)));

		host.notifications.length = 0;
		await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler(`${id} --persona=with-tools nope`, host.ctx));
		assert.ok(host.notifications.some(n => n.level === "error" && /--persona cannot be used/.test(n.message)));

		host.notifications.length = 0;
		await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler(`${id} --write nope`, host.ctx));
		assert.ok(host.notifications.some(n => n.level === "error" && /--write.*persona|persona.*--write/i.test(n.message)));

		const toolWrite = await withFakePiEnvironment(fake, () => cont.execute(`w-${id}`, {
			id, prompt: "nope", writeAccess: true,
		}, undefined, undefined, host.ctx));
		assert.equal(toolWrite.isError, true);
		assert.match(toolWrite.content[0].text, /--write.*persona|persona.*--write/i);
	}
	assert.equal(fake.invocations().length, beforeRejected, "rejected continuations never spawn a child");

	// Valid continue still succeeds afterwards.
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("2 valid follow up", host.ctx));
	await waitFor(() => host.sentMessages[2], "valid follow up after rejections");
	assert.equal(fake.invocations().length, beforeRejected + 1);
});

test("subagent_continue rejects a stray persona argument and /subcont rejects --persona on persona-less subagents", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	writePersonaFile(join(fake.cwd, ".pi", "agents"), "reviewer.md", "---\nmodel: vendor/m\nthinking: low\n---\nReview.");
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const cont = host.tools.get("subagent_continue");

	// Empty-prompt /subcont usage message matches description on persona --write restriction.
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1", host.ctx));
	const emptyPromptUsage = host.notifications.find(n => n.level === "error")?.message ?? "";
	assert.match(emptyPromptUsage, /persona subagents cannot use --write/);

	// Launch a persona-less subagent and a persona subagent.
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--model vendor/plain --thinking low plain task", host.ctx));
	await waitFor(() => host.sentMessages[0], "plain launch");
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona reviewer persona task", host.ctx));
	await waitFor(() => host.sentMessages[1], "persona launch");

	const beforeRejected = fake.invocations().length;

	// /subcont --persona on a persona-less subagent fails with no child.
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --persona reviewer switch", host.ctx));
	assert.ok(host.notifications.some(n => n.level === "error" && /--persona cannot be used/.test(n.message)));

	// subagent_continue rejects a runtime persona argument on both persona-less and persona subagents with no child.
	for (const id of [1, 2]) {
		const res = await withFakePiEnvironment(fake, () => cont.execute(`stray-persona-${id}`, {
			id, prompt: "switch", persona: "reviewer",
		}, undefined, undefined, host.ctx));
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /persona/i);
	}
	assert.equal(fake.invocations().length, beforeRejected, "rejected continues start no child");
});

test("continuing a persona subagent fails before spawning if a snapshotted skill file vanishes", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const cmdSkillDir = join(fake.root, "cmd-skills", "alpha");
	mkdirSync(cmdSkillDir, { recursive: true });
	const cmdSkillFile = join(cmdSkillDir, "SKILL.md");
	writeFileSync(cmdSkillFile, "---\nname: alpha\ndescription: alpha\n---\nAlpha.");

	const localSkillDir = join(fake.cwd, "local-skills", "beta");
	mkdirSync(localSkillDir, { recursive: true });
	const localSkillFile = join(localSkillDir, "SKILL.md");
	writeFileSync(localSkillFile, "---\nname: beta\ndescription: beta\n---\nBeta.");

	const personaFile = writePersonaFile(
		join(fake.cwd, ".pi", "agents"),
		"vanish-skills.md",
		"---\nmodel: vendor/m\nthinking: low\nskills: alpha, ./local-skills/beta/SKILL.md\n---\nCheck skills.",
	);
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	host.addPiCommand({ name: "skill:alpha", source: "skill", sourceInfo: { path: cmdSkillFile } });

	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona vanish-skills turn 1", host.ctx));
	await waitFor(() => host.sentMessages[0], "turn 1 completion");

	// Turn 2 succeeds while both skill files still exist on disk.
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 turn 2", host.ctx));
	await waitFor(() => host.sentMessages[1], "turn 2 completion");
	assert.equal(fake.invocations().length, 2);

	// Delete the command-resolved skill file and verify both /subcont and subagent_continue fail with no child.
	rmSync(cmdSkillFile);
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 turn 3", host.ctx));
	const cmdErr = host.notifications.find(n => n.level === "error")?.message ?? "";
	assert.ok(cmdErr.includes("vanish-skills"), cmdErr);
	assert.ok(cmdErr.includes(personaFile), cmdErr);
	assert.ok(cmdErr.includes(cmdSkillFile), cmdErr);

	const toolErr = await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("missing-skill", {
		id: 1, prompt: "turn 3",
	}, undefined, undefined, host.ctx));
	assert.equal(toolErr.isError, true);
	assert.ok(toolErr.content[0].text.includes("vanish-skills"), toolErr.content[0].text);
	assert.ok(toolErr.content[0].text.includes(localSkillFile) || toolErr.content[0].text.includes(cmdSkillFile));
	assert.equal(fake.invocations().length, 2, "missing skill path fails before spawning any child");

	// Also verify deleting a path-resolved skill file fails cleanly with its path named.
	writeFileSync(cmdSkillFile, "---\nname: alpha\ndescription: alpha\n---\nAlpha.");
	rmSync(localSkillFile);
	const localErr = await withFakePiEnvironment(fake, () => host.tools.get("subagent_continue").execute("missing-local", {
		id: 1, prompt: "turn 4",
	}, undefined, undefined, host.ctx));
	assert.equal(localErr.isError, true);
	assert.ok(localErr.content[0].text.includes("vanish-skills"), localErr.content[0].text);
	assert.ok(localErr.content[0].text.includes(localSkillFile), localErr.content[0].text);
	assert.equal(fake.invocations().length, 2);
});

test("queued, retried-after-failure, and removed persona continuations preserve snapshot and lifecycle cleanup", async t => {
	const fake = createFakePi({
		scenariosByPrompt: {
			slow: { delayMs: 30000 },
			"slow-two": { delayMs: 30000 },
		},
	});
	t.after(() => fake.cleanup());
	const agents = join(fake.cwd, ".pi", "agents");
	const personaBody = "- Keep queued snapshot intact.";
	const personaFile = writePersonaFile(
		agents,
		"queued-cont.md",
		`---\nmodel: vendor/snap\nthinking: max\ntools: read,custom_tool\nskills: code-search\n---\n${personaBody}`,
	);
	let failDocs = false;
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd, {
		maxConcurrent: 1,
		resolveChildDocsExtension: () => { if (failDocs) throw new Error("docs helper missing"); return helperPath; },
	});
	host.addPiCommand({ name: "skill:code-search", source: "skill", sourceInfo: { path: "/fixture/skills/code-search/SKILL.md" } });
	host.addPiCommand({ name: "skill:extra", source: "skill", sourceInfo: { path: "/fixture/skills/extra/SKILL.md" } });

	const create = host.tools.get("subagent_create");
	const cont = host.tools.get("subagent_continue");

	// 1. Launch persona #1 and wait for completion, then occupy pool with #2 and queue a continuation on #1.
	await withFakePiEnvironment(fake, () => create.execute("p1", { task: "first", persona: "queued-cont" }, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[0], "persona #1 turn 1");
	const session1 = getOption(fake.invocations()[0].argv, "--session");

	await withFakePiEnvironment(fake, () => create.execute("s2", { task: "slow", thinking: "low" }, undefined, undefined, host.ctx));
	const queuedCont = await withFakePiEnvironment(fake, () => cont.execute("q-cont", {
		id: 1, prompt: "queued follow-up", skills: ["extra"],
	}, undefined, undefined, host.ctx));
	assert.match(queuedCont.content[0].text, /queued/);

	// Mutate & delete persona file and uninstall skill while continuation is queued.
	writeFileSync(personaFile, "---\nmodel: vendor/other\nthinking: low\ntools: bash\n---\nMutated.");
	rmSync(personaFile);
	host.removePiCommand("skill:code-search");

	await host.commands.get("subrm").handler("2", host.ctx);
	await waitFor(() => host.sentMessages[1], "queued persona continuation completion");
	const queuedInv = fake.invocations().find(i => i.argv.at(-1) === "queued follow-up")!;
	assert.equal(getOption(queuedInv.argv, "--session"), session1);
	assert.equal(getOption(queuedInv.argv, "--model"), "vendor/snap");
	assert.equal(getOption(queuedInv.argv, "--thinking"), "max");
	assert.equal(getOption(queuedInv.argv, "--tools"), "read,custom_tool");
	assert.deepEqual(queuedInv.argv.flatMap((a, i, argv) => a === "--skill" ? [argv[i + 1]] : []), [
		"/fixture/skills/code-search/SKILL.md",
		"/fixture/skills/extra/SKILL.md",
	]);
	assert.equal(queuedInv.env.PI_SUBAGENT_PERSONA_PROMPT, personaBody);
	assert.equal(queuedInv.docsFilteredPrompt, `${personaBody}\n\nbase instructions\n\nother context`);

	// 2. Failed queued continuation (with overrides/extra skill) does not stick and can be retried.
	await withFakePiEnvironment(fake, () => create.execute("s3", { task: "slow-two", thinking: "low" }, undefined, undefined, host.ctx));
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --model vendor/bad --thinking low --skills extra failed queued", host.ctx));
	failDocs = true;
	await host.commands.get("subrm").handler("3", host.ctx);
	await waitFor(() => host.sentMessages[2], "failed queued continuation message");
	assert.match(host.sentMessages[2].message.content, /Launch failed/);

	failDocs = false;
	await withFakePiEnvironment(fake, () => cont.execute("retry-q", { id: 1, prompt: "retried after queue failure" }, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[3], "retried queued continuation completion");
	const retryInv = fake.invocations().find(i => i.argv.at(-1) === "retried after queue failure")!;
	assert.equal(getOption(retryInv.argv, "--model"), "vendor/snap");
	assert.equal(getOption(retryInv.argv, "--thinking"), "max");
	assert.equal(getOption(retryInv.argv, "--tools"), "read,custom_tool");
	assert.deepEqual(retryInv.argv.flatMap((a, i, argv) => a === "--skill" ? [argv[i + 1]] : []), [
		"/fixture/skills/code-search/SKILL.md",
	]);
	assert.equal(retryInv.env.PI_SUBAGENT_PERSONA_PROMPT, personaBody);

	// 3. Immediate NUL continuation fails cleanly (even with model/thinking overrides, which must not stick) and retries with snapshot intact.
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 --model vendor/immediate-bad --thinking low bad\u0000nul", host.ctx));
	assert.ok(host.notifications.some(n => n.level === "error" && /Could not launch subagent/.test(n.message)));
	await withFakePiEnvironment(fake, () => host.commands.get("subcont").handler("1 recovered after nul", host.ctx));
	await waitFor(() => host.sentMessages[4], "recovered after nul completion");
	const afterNulInv = fake.invocations().find(i => i.argv.at(-1) === "recovered after nul")!;
	assert.equal(afterNulInv.env.PI_SUBAGENT_PERSONA_PROMPT, personaBody);
	assert.equal(getOption(afterNulInv.argv, "--model"), "vendor/snap");
	assert.equal(getOption(afterNulInv.argv, "--thinking"), "max");
	assert.equal(getOption(afterNulInv.argv, "--tools"), "read,custom_tool");

	// Immediate prepare failure via subagent_continue with overrides also leaves stored model/thinking unchanged.
	failDocs = true;
	const immediateToolFail = await withFakePiEnvironment(fake, () => cont.execute("imm-fail", {
		id: 1, prompt: "blocked prepare", model: "vendor/immediate-bad2", thinking: "low",
	}, undefined, undefined, host.ctx));
	assert.equal(immediateToolFail.isError, true);
	failDocs = false;
	await withFakePiEnvironment(fake, () => cont.execute("imm-ok", {
		id: 1, prompt: "after immediate prepare fail",
	}, undefined, undefined, host.ctx));
	await waitFor(() => host.sentMessages[5], "after immediate prepare fail completion");
	const afterPrepareFailInv = fake.invocations().find(i => i.argv.at(-1) === "after immediate prepare fail")!;
	assert.equal(getOption(afterPrepareFailInv.argv, "--model"), "vendor/snap");
	assert.equal(getOption(afterPrepareFailInv.argv, "--thinking"), "max");

	// 4. Removing a persona subagent while its continuation is queued removes without killing, deletes its session, and never spawns the queued turn.
	await withFakePiEnvironment(fake, () => create.execute("s4", { task: "slow", thinking: "low" }, undefined, undefined, host.ctx));
	const queuedBeforeRemove = await withFakePiEnvironment(fake, () => cont.execute("q-rm", {
		id: 1, prompt: "never dequeued",
	}, undefined, undefined, host.ctx));
	assert.match(queuedBeforeRemove.content[0].text, /queued/);
	const invBeforeQueuedRemove = fake.invocations().length;
	writeFileSync(session1!, "session data");
	host.notifications.length = 0;
	await host.commands.get("subrm").handler("1", host.ctx);
	assert.equal(host.notifications.some(n => /#1 killed/.test(n.message)), false);
	assert.ok(host.notifications.some(n => /#1 removed/.test(n.message)));
	await host.commands.get("subrm").handler("4", host.ctx);
	await new Promise(resolve => setTimeout(resolve, 40));
	assert.equal(fake.invocations().length, invBeforeQueuedRemove, "removed queued continuation never spawns");
	assert.equal(existsSync(session1!), false, "removed persona subagent session file is deleted");

	// 5. Subsequent persona-less launch inherits nothing.
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("fresh plain task", host.ctx));
	await waitFor(() => host.sentMessages[6], "fresh plain completion");
	const plainInv = fake.invocations().find(i => i.argv.at(-1) === "fresh plain task")!;
	assert.equal(plainInv.env.PI_SUBAGENT_PERSONA_PROMPT, undefined);
	assert.equal(getOption(plainInv.argv, "--tools"), "read,grep,find,ls");
	assert.equal(plainInv.argv.includes("--skill"), false);
});

test("/sub --persona with a model ladder uses the first rung, notes the rest is ignored, and honors --model", async t => {
	const fake = createFakePi({ events: [assistantMessageEnd("ok")] });
	t.after(() => fake.cleanup());
	const host = createFakeHost(await loadSubagentWidget(), fake.cwd);
	const projectAgents = join(fake.cwd, ".pi", "agents");
	mkdirSync(join(fake.cwd, ".pi"), { recursive: true });
	writeFileSync(join(fake.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		modelAliases: {
			cheap: { model: "vendor/cheap-rung", thinking: "low" },
			strong: { model: "vendor/strong-rung", thinking: "high" },
		},
	}));
	writePersonaFile(projectAgents, "climber.md", "---\nmodels: cheap x3, strong:high x2\n---\nClimb.");
	writePersonaFile(projectAgents, "retry-one.md", "---\nmodels: cheap x3\n---\nRetry.");
	writePersonaFile(projectAgents, "single-rung.md", "---\nmodels: cheap\n---\nSingle.");
	const badFile = writePersonaFile(projectAgents, "conflict.md", "---\nmodel: cheap\nmodels: strong x2\n---\nConflict.");

	// 1. Multi-rung ladder uses first rung and says rest of the ladder is ignored.
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona climber climb task", host.ctx));
	await waitFor(() => host.sentMessages[0], "climber completion");
	const climberInv = fake.invocations().at(-1)!;
	assert.equal(getOption(climberInv.argv, "--model"), "vendor/cheap-rung");
	assert.equal(getOption(climberInv.argv, "--thinking"), "low");
	assert.ok(host.notifications.some(n => n.level === "info" && n.message.includes("vendor/cheap-rung") && n.message.includes("rest of the ladder ignored")));

	// 2. --model overrides first rung while still noting rest of the ladder is ignored.
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona climber --model override/model override task", host.ctx));
	await waitFor(() => host.sentMessages[1], "override completion");
	const overrideInv = fake.invocations().at(-1)!;
	assert.equal(getOption(overrideInv.argv, "--model"), "override/model");
	assert.ok(host.notifications.some(n => n.level === "info" && n.message.includes("override/model") && n.message.includes("rest of the ladder ignored")));

	// 3. Single rung with x3 ignores extra tries and says so.
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona retry-one retry task", host.ctx));
	await waitFor(() => host.sentMessages[2], "retry-one completion");
	assert.ok(host.notifications.some(n => n.level === "info" && n.message.includes("rest of the ladder ignored")));

	// 4. Single rung with 1 try has nothing ignored.
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona single-rung single task", host.ctx));
	await waitFor(() => host.sentMessages[3], "single-rung completion");
	assert.equal(host.notifications.some(n => n.message.includes("rest of the ladder ignored")), false);

	// 5. Conflicting model: and models: fails before spawn, naming file and fields.
	const invCount = fake.invocations().length;
	host.notifications.length = 0;
	await withFakePiEnvironment(fake, () => host.commands.get("sub").handler("--persona conflict bad task", host.ctx));
	assert.equal(fake.invocations().length, invCount);
	assert.ok(host.notifications.some(n => n.level === "error" && n.message.includes(badFile) && n.message.includes("model") && n.message.includes("models")));

	// 6. subagent_create tool result and queued /sub info notice both note the ignored ladder.
	const create = host.tools.get("subagent_create");
	const createRes = await withFakePiEnvironment(fake, () => create.execute("c-ladder", {
		task: "tool ladder task", persona: "climber",
	}, undefined, undefined, host.ctx));
	assert.equal(createRes.isError, undefined);
	assert.match(createRes.content[0].text, /rest of the ladder ignored/);
	await waitFor(() => host.sentMessages[4], "tool ladder completion");

	const slowFake = createFakePi({
		scenariosByPrompt: {
			"first slow": { delayMs: 30000 },
			"queued ladder": { events: [assistantMessageEnd("done")] },
		},
	});
	t.after(() => slowFake.cleanup());
	const qAgents = join(slowFake.cwd, ".pi", "agents");
	mkdirSync(join(slowFake.cwd, ".pi"), { recursive: true });
	writeFileSync(join(slowFake.cwd, ".pi", "bootstrap.json"), JSON.stringify({
		modelAliases: {
			cheap: { model: "vendor/cheap-rung", thinking: "low" },
			strong: { model: "vendor/strong-rung", thinking: "high" },
		},
	}));
	writePersonaFile(qAgents, "climber.md", "---\nmodels: cheap x3, strong:high x2\n---\nClimb.");
	const qHost = createFakeHost(await loadSubagentWidget(), slowFake.cwd, { maxConcurrent: 1 });
	await withFakePiEnvironment(slowFake, () => qHost.commands.get("sub").handler("--persona climber first slow", qHost.ctx));
	qHost.notifications.length = 0;
	await withFakePiEnvironment(slowFake, () => qHost.commands.get("sub").handler("--persona climber queued ladder", qHost.ctx));
	assert.ok(qHost.notifications.some(n => n.level === "info" && n.message.includes("queued") && n.message.includes("rest of the ladder ignored")));
	await qHost.commands.get("subrm").handler("2", qHost.ctx);
	await qHost.commands.get("subrm").handler("1", qHost.ctx);
});
