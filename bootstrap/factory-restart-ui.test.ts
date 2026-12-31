import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pinFileHost } from "./test-support/host-pin.ts";
pinFileHost(test);
import { atomicJson, readJson, readyPath, type WorkerConfig } from "./session-store.ts";
import { workerFromConfig } from "./test-support/chain-fixture.ts";
import { observeSettlement } from "./factory-settlement.ts";
import { classifyHeldSettlement, listRemovableInputs } from "../factory/queue.ts";
import type { AttemptSummary, Inspection } from "../factory/operations.ts";

const typeboxUrl = `data:text/javascript,${encodeURIComponent('export const Type = new Proxy({}, {get: (_, name) => (...args) => ({kind: name, args})});')}`;
registerHooks({ resolve(specifier, _context, next) {
	return specifier === "@sinclair/typebox" ? { url: typeboxUrl, shortCircuit: true } : next(specifier, _context);
} });
const { default: registerBootstrap } = await import("../bootstrap.ts");

function setupUiHarness(t: test.TestContext) {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-factory-rst-ui-"));
	const cwd = join(root, "project");
	const home = join(root, "home");
	const bin = join(root, "bin");
	const agentDir = join(root, "agent");
	const stateDir = join(root, "state");
	for (const dir of [join(cwd, ".pi", "agents"), join(cwd, "extensions"), home, bin, agentDir, stateDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(cwd, ".pi", "agents", "implementer.md"), "---\nname: implementer\ntools: read\n---\nImplement carefully.\n");
	writeFileSync(join(cwd, "extensions", "coms.ts"), "export default function () {}\n");
	for (const name of ["pi", "herdr"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [cwd]: true }));

	const saved = {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		PI_BOOTSTRAP_STATE_DIR: process.env.PI_BOOTSTRAP_STATE_DIR,
		PI_FACTORY_STATE_DIR: process.env.PI_FACTORY_STATE_DIR,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		HERDR_ENV: process.env.HERDR_ENV,
		HERDR_PANE_ID: process.env.HERDR_PANE_ID,
	};
	process.env.HOME = home;
	process.env.PATH = bin;
	process.env.PI_BOOTSTRAP_STATE_DIR = stateDir;
	delete process.env.PI_FACTORY_STATE_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HERDR_ENV = "1";
	process.env.HERDR_PANE_ID = "dispatcher";

	const commands = new Map<string, any>();
	const hooks = new Map<string, Function>();
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string; cwd: string }> = [];
	let seq = 0;
	let tabCreateError: string | undefined;
	let paneRunError: string | undefined;
	registerBootstrap({
		sendMessage: () => {},
		registerTool: () => {},
		registerCommand: (name: string, command: any) => commands.set(name, command),
		on: (name: string, handler: Function) => hooks.set(name, handler),
		registerFlag: () => {},
		getFlag: () => undefined,
		exec: async (_command: string, args: string[]) => {
			const ok = (val: unknown = "") => ({ code: 0, stdout: typeof val === "string" ? val : JSON.stringify({ result: val }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") {
				return ok({ pane: { workspace_id: "ws-rst-ui" } });
			}
			if (args[0] === "tab" && args[1] === "create") {
				if (tabCreateError) {
					const err = tabCreateError;
					tabCreateError = undefined;
					return { code: 1, stdout: "", stderr: err };
				}
				seq++;
				const tab = {
					tab_id: `t${seq}`,
					pane_id: `p${seq}`,
					terminal_id: `term${seq}`,
					label: args[args.indexOf("--label") + 1]!,
					cwd: args[args.indexOf("--cwd") + 1]!,
				};
				tabs.push(tab);
				return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const tab = tabs.find(item => item.pane_id === args[2])!;
				const [task, instance] = tab.label.split(":");
				const sDir = join(tab.cwd, ".pi", "agent-sessions", task!);
				const cfg = readJson<WorkerConfig>(join(sDir, `${instance}.config.json`));
				const ready = { task_id: task, token: cfg.token, instance_id: instance, name: instance, pid: process.pid, session_id: `s-${instance}`, endpoint: "/tmp/c", model: cfg.expected_model };
				atomicJson(readyPath(sDir, instance!), ready);
				const regDir = join(cfg.coms_dir, "projects", cfg.coms_project, "agents");
				mkdirSync(regDir, { recursive: true });
				atomicJson(join(regDir, `${instance}.json`), ready);
				if (paneRunError) {
					const err = paneRunError;
					paneRunError = undefined;
					return { code: 1, stdout: "", stderr: err };
				}
				return ok();
			}
			return ok();
		},
	} as any);

	t.after(async () => {
		const shutdown = hooks.get("session_shutdown");
		if (shutdown) await shutdown();
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete (process.env as Record<string, string | undefined>)[k];
			else (process.env as Record<string, string | undefined>)[k] = v;
		}
		rmSync(root, { recursive: true, force: true });
	});

	const makeCtx = (overrides: {
		sessionId?: string;
		sessionFile?: string;
		hasUI?: boolean;
		editor?: (title: string, initial?: string) => Promise<string | undefined>;
		confirm?: (title: string, message: string) => Promise<boolean>;
		select?: (title: string, choices: string[]) => Promise<string | undefined>;
	} = {}) => {
		const notifications: Array<[string, string]> = [];
		const sid = overrides.sessionId ?? "rst-ui-sess";
		const sfile = overrides.sessionFile ?? join(root, `${sid}.jsonl`);
		const ctx: any = {
			cwd,
			model: { provider: "provider", id: "model" },
			thinkingLevel: "medium",
			hasUI: overrides.hasUI ?? true,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => sid, getSessionFile: () => sfile },
			executeTool: async () => ({ isError: false, content: [{ type: "text", text: JSON.stringify({ status: "sent" }) }] }),
			ui: {
				notify: (message: string, level: string) => { notifications.push([message, level]); },
				editor: overrides.editor ?? (async () => undefined),
				confirm: overrides.confirm ?? (async () => true),
				select: overrides.select ?? (async (_t: string, choices: string[]) => choices[0]),
				input: async () => "reason",
				setTheme: () => ({ success: true }),
				setStatus: () => {},
				setWidget: () => {},
			},
		};
		return { ctx, notifications };
	};

	const failRun = async (taskId: string, summary: string) => {
		const dir = join(cwd, ".pi", "agent-sessions", taskId);
		const configs = readdirSync(dir).filter(name => name.endsWith(".config.json"));
		for (const name of configs) {
			const worker = workerFromConfig(t, join(dir, name), { model: { provider: "provider", id: "model", thinkingLevel: "medium" as const } });
			await worker.start();
			await worker.beforeStart();
			await worker.complete({ status: "failure", summary, detail: summary });
		}
	};

	const waitFor = async (predicate: () => boolean, label: string) => {
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out waiting for ${label}`);
	};

	return {
		root,
		cwd,
		commands,
		makeCtx,
		failRun,
		waitFor,
		setNextTabCreateError: (err: string | undefined) => { tabCreateError = err; },
		setNextPaneRunError: (err: string | undefined) => { paneRunError = err; },
	};
}

test("fr-05 fix S4 & N3: bootstrap watcher emits single pending/exhausted alerts and discard confirms with restart title", async t => {
	const h = setupUiHarness(t);
	const factoryCmd = h.commands.get("factory");

	// Publish factory with restart: true (max_restarts: 1)
	const pub = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "rst-ui-fac",
			draft: {
				topology: "graph",
				task: "UI notification check",
				project_cwd: h.cwd,
				restart: true,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub.ctx);
	const fac = JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };

	// Verify /factory discard confirmation title for pending restart
	const res1 = h.makeCtx({ sessionId: "rst-ui-sess-1" });
	await factoryCmd.handler(`resume ${fac.factory_id}`, res1.ctx);
	const sub1 = h.makeCtx({ sessionId: "rst-ui-sess-1", editor: async () => "First brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} ui-1`, sub1.ctx);
	assert.equal(sub1.notifications.at(-1)?.[1], "info", sub1.notifications.at(-1)?.[0]);
	const launch1 = h.makeCtx({ sessionId: "rst-ui-sess-1" });
	await factoryCmd.handler(`launch ${fac.factory_id}`, launch1.ctx);
	assert.equal(launch1.notifications.at(-1)?.[1], "info", JSON.stringify(launch1.notifications));
	const rec1 = h.makeCtx({ sessionId: "rst-ui-sess-1" });
	await factoryCmd.handler(`receipt ${fac.factory_id} ui-1`, rec1.ctx);
	const task1 = JSON.parse(rec1.notifications.at(-1)![0]).attempt.task_id as string;
	const input1 = JSON.parse(rec1.notifications.at(-1)![0]).input_id as string;
	await h.failRun(task1, "Boom first run");

	const settle1 = h.makeCtx({ sessionId: "rst-ui-sess-1" });
	await factoryCmd.handler(`settle ${fac.factory_id}`, settle1.ctx);
	assert.ok(settle1.notifications.some(([msg]) => /Restart 1\/1 pending/.test(msg)));

	let discardTitle = "";
	let discardMessage = "";
	const discDecline = h.makeCtx({
		sessionId: "rst-ui-sess-1",
		confirm: async (title, message) => {
			discardTitle = title;
			discardMessage = message;
			return false;
		},
	});
	await factoryCmd.handler(`discard ${fac.factory_id} ${input1}`, discDecline.ctx);
	assert.equal(discardTitle, "Call off pending factory restart?");
	assert.match(discardMessage, /pending restart 1\/1 \(1 remaining/);
	assert.match(discardMessage, /impl failed: Boom first run/);

	// Now test watcher notifications end-to-end on a fresh factory (no duplicates for pending or exhausted!)
	await factoryCmd.handler(`discard ${fac.factory_id} ${input1}`, h.makeCtx({ sessionId: "rst-ui-sess-1", confirm: async () => true }).ctx);
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ sessionId: "rst-ui-sess-1", confirm: async () => true }).ctx);
	const pub2 = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "rst-watch-fac",
			draft: {
				topology: "graph",
				task: "Watcher notification check",
				project_cwd: h.cwd,
				restart: true,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub2.ctx);
	const fac2 = JSON.parse(pub2.notifications.at(-1)![0]) as { factory_id: string };

	const watchCtx = h.makeCtx({ sessionId: "rst-watch-sess" });
	await factoryCmd.handler(`resume ${fac2.factory_id}`, watchCtx.ctx);
	await factoryCmd.handler(`submit ${fac2.factory_id} w-1`, h.makeCtx({
		sessionId: "rst-watch-sess",
		editor: async () => "Watch brief",
	}).ctx);

	// Wait for initial launch via watcher
	await h.waitFor(() => watchCtx.notifications.some(([m]) => m.includes("launched FIFO input")), "initial launch");
	const recW1 = h.makeCtx();
	await factoryCmd.handler(`receipt ${fac2.factory_id} w-1`, recW1.ctx);
	const wTask1 = JSON.parse(recW1.notifications.at(-1)![0]).attempt.task_id as string;
	await h.failRun(wTask1, "First watch failure");

	// Wait for restart launch via watcher (triggered by settle -> pending_restart alert -> launch)
	await h.waitFor(() => watchCtx.notifications.some(([m]) => m.includes("launched restart 1/1")), "restart launch");

	const pendingAlerts = watchCtx.notifications.filter(([m]) => /pending restart|restart 1\/1 pending/i.test(m));
	assert.equal(pendingAlerts.length, 1, `expected exactly 1 pending-restart notification, got: ${JSON.stringify(pendingAlerts)}`);
	assert.match(pendingAlerts[0]![0], /Pending restart \(from/);
	assert.match(pendingAlerts[0]![0], /impl failed: First watch failure/);

	// Fail restarted run -> limit exhausted! Wait for exhaustion alert
	const recW2 = h.makeCtx();
	await factoryCmd.handler(`receipt ${fac2.factory_id} w-1`, recW2.ctx);
	const wTask2 = JSON.parse(recW2.notifications.at(-1)![0]).attempt.task_id as string;
	await h.failRun(wTask2, "Second watch failure");

	await h.waitFor(() => watchCtx.notifications.some(([m]) => /restart limit used up/i.test(m)), "exhaustion notification");
	// Give any subsequent microtask/poll a brief moment to fire duplicates if any existed
	await new Promise(resolve => setTimeout(resolve, 150));

	const exhaustedAlerts = watchCtx.notifications.filter(([m]) => /restart limit used up/i.test(m));
	assert.equal(exhaustedAlerts.length, 1, `expected exactly 1 exhaustion notification, got: ${JSON.stringify(exhaustedAlerts)}`);
	assert.match(exhaustedAlerts[0]![0], /Restart limit used up \(/);
	assert.match(exhaustedAlerts[0]![0], /impl failed: Second watch failure/);
	assert.equal(watchCtx.notifications.some(([m]) => /Restart notice:/i.test(m)), false, "must not use Restart notice label");

	// Verify watcher alert label and single prefix for restart_skipped
	const pub3 = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "rst-skip-watch-fac",
			draft: {
				topology: "graph",
				task: "Watcher skip alert check",
				project_cwd: h.cwd,
				restart: true,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub3.ctx);
	const fac3 = JSON.parse(pub3.notifications.at(-1)![0]) as { factory_id: string };
	await factoryCmd.handler(`resume ${fac3.factory_id}`, h.makeCtx({ sessionId: "rst-skip-prep" }).ctx);
	await factoryCmd.handler(`submit ${fac3.factory_id} ws-1`, h.makeCtx({
		sessionId: "rst-skip-prep",
		editor: async () => "Watch skip brief",
	}).ctx);
	await factoryCmd.handler(`launch ${fac3.factory_id}`, h.makeCtx({ sessionId: "rst-skip-prep" }).ctx);
	await factoryCmd.handler(`stop ${fac3.factory_id}`, h.makeCtx({ sessionId: "rst-skip-prep", confirm: async () => true }).ctx);
	const recS = h.makeCtx();
	await factoryCmd.handler(`receipt ${fac3.factory_id} ws-1`, recS.ctx);
	const sTask = JSON.parse(recS.notifications.at(-1)![0]).attempt.task_id as string;
	await h.failRun(sTask, "Skip watch failure");
	const sDir = join(h.cwd, ".pi", "agent-sessions", sTask);
	const resName = readdirSync(sDir).find(name => name.endsWith(".result.json"))!;
	const resCopy = join(h.root, "skip-watch-res.json");
	renameSync(join(sDir, resName), resCopy);
	symlinkSync(resCopy, join(sDir, resName));
	await factoryCmd.handler(`settle ${fac3.factory_id}`, h.makeCtx({ sessionId: "rst-skip-prep" }).ctx);

	const skipWatchCtx = h.makeCtx({ sessionId: "rst-skip-prep" });
	await factoryCmd.handler(`resume ${fac3.factory_id}`, skipWatchCtx.ctx);
	await h.waitFor(() => skipWatchCtx.notifications.some(([m]) => m.includes("Restart skipped (")), "restart_skipped alert");
	const skipAlerts = skipWatchCtx.notifications.filter(([m]) => m.includes("Restart skipped ("));
	assert.equal(skipAlerts.length, 1, `expected exactly 1 restart_skipped alert, got: ${JSON.stringify(skipAlerts)}`);
	assert.match(skipAlerts[0]![0], new RegExp(`Restart skipped \\(${sTask}\\): `));
	assert.doesNotMatch(skipAlerts[0]![0], /Restart skipped \([^)]+\): Restart skipped:/i);
	assert.equal(skipWatchCtx.notifications.some(([m]) => /Report notice/i.test(m)), false);
});

test("/factory discard confirms failed launch with which launch failed and that the input will not run", async t => {
	const h = setupUiHarness(t);
	const factoryCmd = h.commands.get("factory");
	assert.ok(factoryCmd);

	const pub = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "ui-discard-failed-launch",
			draft: {
				topology: "graph",
				task: "UI discard failed launch",
				project_cwd: h.cwd,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub.ctx);
	const fac = JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };

	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx({ sessionId: "dfl-ui-1" }).ctx);
	const sub1 = h.makeCtx({ sessionId: "dfl-ui-1", editor: async () => "Failing launch brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} dfl-ui-ref`, sub1.ctx);
	const inp1 = JSON.parse(sub1.notifications.at(-1)![0]) as { input_id: string };

	h.setNextTabCreateError("ui preflight boom");
	const launch1 = h.makeCtx({ sessionId: "dfl-ui-1" });
	await factoryCmd.handler(`launch ${fac.factory_id}`, launch1.ctx);
	assert.equal(launch1.notifications.at(-1)?.[1], "error", JSON.stringify(launch1.notifications));

	const recCtx = h.makeCtx({ sessionId: "dfl-ui-1" });
	await factoryCmd.handler(`receipt ${fac.factory_id} dfl-ui-ref`, recCtx.ctx);
	const rec = JSON.parse(recCtx.notifications.at(-1)![0]) as { attempt: { task_id: string; attempt_id: string } };
	const failedTaskId = rec.attempt.task_id;
	const failedAttemptId = rec.attempt.attempt_id;
	const sessionDir = join(h.cwd, ".pi", "agent-sessions", failedTaskId);
	for (const name of readdirSync(sessionDir)) {
		if (name.endsWith(".ready.json")) {
			const r = readJson<{ token: string; node_id: string; pid?: number }>(join(sessionDir, name));
			atomicJson(join(sessionDir, `${name.slice(0, -".ready.json".length)}.disposition.json`), { task_id: failedTaskId, token: r.token, node_id: r.node_id, disposition: "exited", at: new Date().toISOString() });
		}
	}
	const settle1 = h.makeCtx({ sessionId: "dfl-ui-1" });
	await factoryCmd.handler(`settle ${fac.factory_id}`, settle1.ctx);

	let seenTitle = "";
	let seenMessage = "";
	const decline = h.makeCtx({
		sessionId: "dfl-ui-1",
		confirm: async (title, message) => {
			seenTitle = title;
			seenMessage = message;
			return false;
		},
	});
	await factoryCmd.handler(`discard ${fac.factory_id} ${inp1.input_id}`, decline.ctx);
	assert.equal(seenTitle, "Discard failed factory launch?");
	assert.match(seenMessage, new RegExp(failedTaskId));
	assert.match(seenMessage, new RegExp(failedAttemptId));
	assert.match(seenMessage, /ui preflight boom/);
	assert.match(seenMessage, /will not run/i);

	const recAfterDecline = h.makeCtx({ sessionId: "dfl-ui-1" });
	await factoryCmd.handler(`receipt ${fac.factory_id} dfl-ui-ref`, recAfterDecline.ctx);
	assert.equal(JSON.parse(recAfterDecline.notifications.at(-1)![0]).disposition, "launching");

	const accept = h.makeCtx({ sessionId: "dfl-ui-1", confirm: async () => true });
	await factoryCmd.handler(`discard ${fac.factory_id} ${inp1.input_id}`, accept.ctx);
	const recAfterAccept = h.makeCtx({ sessionId: "dfl-ui-1" });
	await factoryCmd.handler(`receipt ${fac.factory_id} dfl-ui-ref`, recAfterAccept.ctx);
	assert.equal(JSON.parse(recAfterAccept.notifications.at(-1)![0]).disposition, "discarded");
});

test("/factory discard picker: factory selection, skip-when-one, Esc no-op, empty message, no-UI refusal, and usage text", async t => {
	const h = setupUiHarness(t);
	const factoryCmd = h.commands.get("factory");
	assert.ok(factoryCmd);

	const publishFactory = async (name: string) => {
		const pub = h.makeCtx({
			editor: async () => JSON.stringify({
				name,
				draft: {
					topology: "graph",
					task: `Discard picker test ${name}`,
					project_cwd: h.cwd,
					agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
				},
			}),
			confirm: async () => true,
		});
		await factoryCmd.handler("publish", pub.ctx);
		return JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };
	};

	const facA = await publishFactory("dp-alpha");
	const facB = await publishFactory("dp-beta");

	// Without UI, all forms refuse.
	for (const cmdArgs of ["discard", `discard ${facA.factory_id}`, `discard ${facA.factory_id} some-id`]) {
		const noUi = h.makeCtx({ sessionId: "dp-noui", hasUI: false });
		await factoryCmd.handler(cmdArgs, noUi.ctx);
		assert.equal(noUi.notifications.at(-1)?.[1], "error", cmdArgs);
		assert.match(noUi.notifications.at(-1)![0], /requires an interactive Pi session with a UI/i);
	}

	// Usage text reflects optional factory and input-id.
	const badSub = h.makeCtx({ sessionId: "dp-usage" });
	await factoryCmd.handler("not-a-subcommand", badSub.ctx);
	assert.match(badSub.notifications.at(-1)![0], /discard \[factory \[input-id\]\]/);
	const tooMany = h.makeCtx({ sessionId: "dp-usage" });
	await factoryCmd.handler(`discard ${facA.factory_id} inp-1 extra`, tooMany.ctx);
	assert.match(tooMany.notifications.at(-1)![0], /Usage: \/factory discard \[factory \[input-id\]\]/);

	// Nothing to remove says so for both /factory discard and /factory discard <factory>.
	const emptyAll = h.makeCtx({ sessionId: "dp-s" });
	await factoryCmd.handler("discard", emptyAll.ctx);
	assert.match(emptyAll.notifications.at(-1)![0], /Nothing to discard or cancel/i);
	const emptyOne = h.makeCtx({ sessionId: "dp-s" });
	await factoryCmd.handler(`discard ${facA.factory_id}`, emptyOne.ctx);
	assert.match(emptyOne.notifications.at(-1)![0], /Nothing to discard or cancel/i);

	// Resume, submit, and immediately stop both factories so the watcher never auto-launches queued inputs.
	await factoryCmd.handler(`resume ${facA.factory_id}`, h.makeCtx({ sessionId: "dp-s" }).ctx);
	const subA = h.makeCtx({ sessionId: "dp-s", editor: async () => "Alpha brief text" });
	await factoryCmd.handler(`submit ${facA.factory_id} alpha-ref`, subA.ctx);
	await factoryCmd.handler(`stop ${facA.factory_id}`, h.makeCtx({ sessionId: "dp-s", confirm: async () => true }).ctx);
	const inpA = JSON.parse(subA.notifications.at(-1)![0]) as { input_id: string };

	// Only one factory (facA) has something to remove -> factory picker is skipped.
	const promptsWhenOne: string[] = [];
	let seenChoicesWhenOne: string[] = [];
	const escEntry = h.makeCtx({
		sessionId: "dp-s",
		select: async (title, choices) => {
			promptsWhenOne.push(title);
			seenChoicesWhenOne = choices;
			return undefined;
		},
	});
	await factoryCmd.handler("discard", escEntry.ctx);
	assert.equal(promptsWhenOne.length, 1, "must skip factory picker when only one factory has removable work");
	assert.match(promptsWhenOne[0]!, /dp-alpha/);
	assert.ok(seenChoicesWhenOne.some(c => c.includes("alpha-ref") && c.includes("Alpha brief text") && c.includes("queued")));
	const recAAfterEsc = h.makeCtx({ sessionId: "dp-s" });
	await factoryCmd.handler(`receipt ${facA.factory_id} alpha-ref`, recAAfterEsc.ctx);
	assert.equal(JSON.parse(recAAfterEsc.notifications.at(-1)![0]).disposition, "queued", "Esc at entry list must change nothing");

	// Add removable work to facB -> now factory picker is shown first.
	await factoryCmd.handler(`resume ${facB.factory_id}`, h.makeCtx({ sessionId: "dp-s" }).ctx);
	const subB = h.makeCtx({ sessionId: "dp-s", editor: async () => "Beta brief text" });
	await factoryCmd.handler(`submit ${facB.factory_id} beta-ref`, subB.ctx);
	await factoryCmd.handler(`stop ${facB.factory_id}`, h.makeCtx({ sessionId: "dp-s", confirm: async () => true }).ctx);
	const inpB = JSON.parse(subB.notifications.at(-1)![0]) as { input_id: string };

	// Esc at factory list changes nothing.
	const promptsEscFac: string[] = [];
	const escFac = h.makeCtx({
		sessionId: "dp-s",
		select: async (title, choices) => {
			promptsEscFac.push(title);
			assert.ok(choices.some(c => c.includes("dp-alpha")));
			assert.ok(choices.some(c => c.includes("dp-beta")));
			return undefined;
		},
	});
	await factoryCmd.handler("discard", escFac.ctx);
	assert.equal(promptsEscFac.length, 1);
	assert.match(promptsEscFac[0]!, /Select a factory/i);
	for (const [facId, ref] of [[facA.factory_id, "alpha-ref"], [facB.factory_id, "beta-ref"]] as const) {
		const rec = h.makeCtx({ sessionId: "dp-s" });
		await factoryCmd.handler(`receipt ${facId} ${ref}`, rec.ctx);
		assert.equal(JSON.parse(rec.notifications.at(-1)![0]).disposition, "queued");
	}

	// Pick facB from factory picker, then pick its queued input and confirm -> discarded.
	const pickB = h.makeCtx({
		sessionId: "dp-s",
		select: async (_title, choices) => choices.find(c => c.includes("dp-beta") || c.includes("beta-ref")),
		confirm: async (title) => {
			assert.equal(title, "Discard unstarted factory input?");
			return true;
		},
	});
	await factoryCmd.handler("discard", pickB.ctx);
	const recBAfter = h.makeCtx({ sessionId: "dp-s" });
	await factoryCmd.handler(`receipt ${facB.factory_id} beta-ref`, recBAfter.ctx);
	assert.equal(JSON.parse(recBAfter.notifications.at(-1)![0]).disposition, "discarded");

	// Argument completions suggest discardable input IDs for facA (not facB's discarded input).
	const compsA = (factoryCmd.getArgumentCompletions(`discard ${facA.factory_id} `) ?? []) as Array<{ value: string; label: string; description?: string }>;
	assert.ok(compsA.some(c => c.value === `discard ${facA.factory_id} ${inpA.input_id}` && c.label === inpA.input_id), JSON.stringify(compsA));
	const compsAPrefix = (factoryCmd.getArgumentCompletions(`discard dp-alpha ${inpA.input_id.slice(0, 6)}`) ?? []) as Array<{ value: string; label: string }>;
	assert.ok(compsAPrefix.some(c => c.value === `discard dp-alpha ${inpA.input_id}`));
	assert.equal(factoryCmd.getArgumentCompletions(`discard ${facB.factory_id} `), null);
	assert.equal(factoryCmd.getArgumentCompletions(`discard ${facA.factory_id} ${inpA.input_id} `), null);
	assert.ok(inpB.input_id.length > 0);
});

test("/factory discard picker: pending restart, running input cancellation (no restart, not called discarded), and failed launch", async t => {
	const h = setupUiHarness(t);
	const factoryCmd = h.commands.get("factory");
	assert.ok(factoryCmd);

	const pub = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "dp-mixed",
			draft: {
				topology: "graph",
				task: "Discard picker mixed entries",
				project_cwd: h.cwd,
				restart: true,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub.ctx);
	const fac = JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };

	// Submit three inputs before stopping so mix-q2 and mix-q3 remain queued while mix-rst holds a pending restart.
	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix" }).ctx);
	const sub1 = h.makeCtx({ sessionId: "dp-mix", editor: async () => "First restartable brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} mix-rst`, sub1.ctx);
	const sub2 = h.makeCtx({ sessionId: "dp-mix", editor: async () => "Second queued brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} mix-q2`, sub2.ctx);
	const inp2 = JSON.parse(sub2.notifications.at(-1)![0]) as { input_id: string };
	const sub3 = h.makeCtx({ sessionId: "dp-mix", editor: async () => "Third queued brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} mix-q3`, sub3.ctx);
	const inp3 = JSON.parse(sub3.notifications.at(-1)![0]) as { input_id: string };
	await factoryCmd.handler(`launch ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix" }).ctx);
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix", confirm: async () => true }).ctx);
	const rec1 = h.makeCtx({ sessionId: "dp-mix" });
	await factoryCmd.handler(`receipt ${fac.factory_id} mix-rst`, rec1.ctx);
	const task1 = JSON.parse(rec1.notifications.at(-1)![0]).attempt.task_id as string;
	await h.failRun(task1, "Boom for restart");
	await factoryCmd.handler(`settle ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix" }).ctx);

	// Pick the pending restart and call it off with today's confirmation.
	let restartChoices: string[] = [];
	let restartConfirmTitle = "";
	await factoryCmd.handler(`discard ${fac.factory_id}`, h.makeCtx({
		sessionId: "dp-mix",
		select: async (_title, choices) => {
			restartChoices = choices;
			return choices.find(c => c.includes("mix-rst"));
		},
		confirm: async (title) => {
			restartConfirmTitle = title;
			return true;
		},
	}).ctx);
	assert.ok(restartChoices.some(c => c.includes("mix-rst") && c.includes("First restartable brief") && /pending restart 1\/1/i.test(c)), JSON.stringify(restartChoices));
	assert.ok(restartChoices.some(c => c.includes("mix-q2") && c.includes("Second queued brief") && /queued/i.test(c)), JSON.stringify(restartChoices));
	assert.equal(restartConfirmTitle, "Call off pending factory restart?");

	// Now resume, launch mix-q2 (if watcher hasn't already), and stop so we can inspect/cancel deterministically.
	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix" }).ctx);
	await factoryCmd.handler(`launch ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix" }).ctx);
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix", confirm: async () => true }).ctx);
	const r2Post = h.makeCtx({ sessionId: "dp-mix" });
	await factoryCmd.handler(`receipt ${fac.factory_id} mix-q2`, r2Post.ctx);
	const mix2Rec = JSON.parse(r2Post.notifications.at(-1)![0]);
	assert.ok(mix2Rec.attempt?.task_id, `expected mix-q2 to be launched, got ${JSON.stringify(mix2Rec)}`);
	const mix2Task = mix2Rec.attempt.task_id as string;

	// Completions for running factory include queued inp3 and exclude running inp2.
	const runComps = (factoryCmd.getArgumentCompletions(`discard ${fac.factory_id} `) ?? []) as Array<{ label: string }>;
	assert.ok(runComps.some(c => c.label === inp3.input_id), JSON.stringify(runComps));
	assert.equal(runComps.some(c => c.label === inp2.input_id), false, "running input must not be completed as directly discardable");

	// Start the worker before cancelling (just as a live worker does), then pick the running input in /factory discard.
	const mix2Dir = join(h.cwd, ".pi", "agent-sessions", mix2Task);
	const mix2Cfg = readdirSync(mix2Dir).find(name => name.endsWith(".config.json"))!;
	const mix2Worker = workerFromConfig(t, join(mix2Dir, mix2Cfg), { model: { provider: "provider", id: "model", thinkingLevel: "medium" as const } });
	await mix2Worker.start();
	await mix2Worker.beforeStart();

	// Pick the running input mix-q2 -> confirmation says cancellation, not instant, capacity stays held until settled.
	let cancelChoices: string[] = [];
	let cancelConfirmTitle = "";
	let cancelConfirmMsg = "";
	const cancelCtx = h.makeCtx({
		sessionId: "dp-mix",
		select: async (_title, choices) => {
			cancelChoices = choices;
			return choices.find(c => c.includes("mix-q2"));
		},
		confirm: async (title, message) => {
			cancelConfirmTitle = title;
			cancelConfirmMsg = message;
			return true;
		},
	});
	await factoryCmd.handler(`discard ${fac.factory_id}`, cancelCtx.ctx);
	assert.ok(cancelChoices.some(c => c.includes("mix-q2") && c.includes("Second queued brief") && /running/i.test(c)), JSON.stringify(cancelChoices));
	assert.equal(cancelConfirmTitle, "Cancel running factory input?");
	assert.match(cancelConfirmMsg, /cancellation/i);
	assert.match(cancelConfirmMsg, /mix-q2/);
	assert.match(cancelConfirmMsg, /Second queued brief/);
	assert.match(cancelConfirmMsg, /not instant/i);
	assert.match(cancelConfirmMsg, /capacity stays held until the run settles/i);
	assert.doesNotMatch(cancelConfirmMsg, /\bdiscarded\b/i);
	const [cancelNote, cancelLevel] = cancelCtx.notifications.at(-1)!;
	assert.equal(cancelLevel, "info", `normal cancel of a live idle worker must not emit warning: ${cancelNote}`);
	assert.match(cancelNote, /Cancellation requested/i);
	assert.match(cancelNote, /no restart will follow/i);
	assert.match(cancelNote, /If the run cannot settle, it needs operator clearance/i);
	assert.doesNotMatch(cancelNote, /This run cannot settle and needs operator clearance/i);
	assert.doesNotMatch(cancelNote, /\bdiscarded\b/i);

	// Settle the cancelled run after worker failure -> no restart follows, input is not called discarded.
	await mix2Worker.complete({ status: "failure", summary: "Cancelled worker stopped", detail: "cancelled" });
	await factoryCmd.handler(`settle ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-mix" }).ctx);
	const r2Final = h.makeCtx({ sessionId: "dp-mix" });
	await factoryCmd.handler(`receipt ${fac.factory_id} mix-q2`, r2Final.ctx);
	const mix2Final = JSON.parse(r2Final.notifications.at(-1)![0]);
	assert.equal(mix2Final.has_pending_restart, undefined, "no restart must follow a cancelled run");
	assert.notEqual(mix2Final.disposition, "discarded", "cancelled input must not have discarded disposition");
	assert.equal(mix2Final.disposition, "settled");
});

test("/factory discard picker: discardable failed launch shown while unproven is hidden, and cannot-settle run reports operator clearance", async t => {
	const h = setupUiHarness(t);
	const factoryCmd = h.commands.get("factory");
	assert.ok(factoryCmd);

	const pub = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "dp-fl-clr",
			draft: {
				topology: "graph",
				task: "Failed launch and clearance picker test",
				project_cwd: h.cwd,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub.ctx);
	const fac = JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };
	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-fc" }).ctx);
	const sub1 = h.makeCtx({ sessionId: "dp-fc", editor: async () => "Broken launch brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} fl-ref`, sub1.ctx);

	// Launch fails after a node wrote ready.json -> stays failed_before_release (not yet proven).
	h.setNextPaneRunError("picker pane boom");
	await factoryCmd.handler(`launch ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-fc" }).ctx);
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-fc", confirm: async () => true }).ctx);

	// Before non-release is proven (failed_before_release), picker must NOT list it.
	const beforeProven = h.makeCtx({
		sessionId: "dp-fc",
		select: async (_title, choices) => {
			assert.fail(`picker should not be shown for unproven failed_before_release launch, got choices: ${JSON.stringify(choices)}`);
		},
	});
	await factoryCmd.handler(`discard ${fac.factory_id}`, beforeProven.ctx);
	assert.match(beforeProven.notifications.at(-1)![0], /Nothing to discard or cancel/i);

	// Mark nodes exited (with a non-running PID) and settle -> proven_not_released.
	const recFl = h.makeCtx({ sessionId: "dp-fc" });
	await factoryCmd.handler(`receipt ${fac.factory_id} fl-ref`, recFl.ctx);
	const flTaskId = JSON.parse(recFl.notifications.at(-1)![0]).attempt.task_id as string;
	const flSessionDir = join(h.cwd, ".pi", "agent-sessions", flTaskId);
	for (const name of readdirSync(flSessionDir)) {
		if (name.endsWith(".ready.json")) {
			const file = join(flSessionDir, name);
			const r = readJson<{ token: string; node_id: string; pid: number }>(file);
			atomicJson(file, { ...r, pid: 999999999 });
			atomicJson(join(flSessionDir, `${name.slice(0, -".ready.json".length)}.disposition.json`), { task_id: flTaskId, token: r.token, node_id: r.node_id, disposition: "exited", at: new Date().toISOString() });
		}
	}
	const settleFl = h.makeCtx({ sessionId: "dp-fc" });
	await factoryCmd.handler(`settle ${fac.factory_id}`, settleFl.ctx);
	assert.equal(settleFl.notifications.at(-1)?.[1], "info", JSON.stringify(settleFl.notifications));
	const recAfterSettle = h.makeCtx({ sessionId: "dp-fc" });
	await factoryCmd.handler(`receipt ${fac.factory_id} fl-ref`, recAfterSettle.ctx);
	const settledFlRec = JSON.parse(recAfterSettle.notifications.at(-1)![0]);
	assert.equal(settledFlRec.attempt?.state, "proven_not_released", `settle=${JSON.stringify(settleFl.notifications)} rec=${JSON.stringify(settledFlRec)}`);

	// Now picker lists the failed launch with reference, brief start, and state; picking discards it.
	let flChoices: string[] = [];
	let flConfirmTitle = "";
	const flDiscard = h.makeCtx({
		sessionId: "dp-fc",
		select: async (_title, choices) => {
			flChoices = choices;
			return choices[0];
		},
		confirm: async (title) => {
			flConfirmTitle = title;
			return true;
		},
	});
	await factoryCmd.handler(`discard ${fac.factory_id}`, flDiscard.ctx);
	assert.ok(flChoices.some(c => c.includes("fl-ref") && c.includes("Broken launch brief") && /failed launch/i.test(c)), `flChoices=${JSON.stringify(flChoices)} notifications=${JSON.stringify(flDiscard.notifications)}`);
	assert.equal(flConfirmTitle, "Discard failed factory launch?");
	const recFlAfter = h.makeCtx({ sessionId: "dp-fc" });
	await factoryCmd.handler(`receipt ${fac.factory_id} fl-ref`, recFlAfter.ctx);
	assert.equal(JSON.parse(recFlAfter.notifications.at(-1)![0]).disposition, "discarded");

	// Launch a run whose evidence becomes unreadable so it cannot settle.
	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-fc" }).ctx);
	const sub2 = h.makeCtx({ sessionId: "dp-fc", editor: async () => "Unsettleable run brief" });
	await factoryCmd.handler(`submit ${fac.factory_id} clr-ref`, sub2.ctx);
	await factoryCmd.handler(`launch ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-fc" }).ctx);
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-fc", confirm: async () => true }).ctx);
	const recClr = h.makeCtx({ sessionId: "dp-fc" });
	await factoryCmd.handler(`receipt ${fac.factory_id} clr-ref`, recClr.ctx);
	const clrTaskId = JSON.parse(recClr.notifications.at(-1)![0]).attempt.task_id as string;
	const clrSessionDir = join(h.cwd, ".pi", "agent-sessions", clrTaskId);
	await h.failRun(clrTaskId, "Fail before evidence corruption");
	const resName = readdirSync(clrSessionDir).find(name => name.endsWith(".result.json"))!;
	// Mark the worker process exited while keeping malformed result/disposition evidence so settlement is impossible and clearance is genuinely eligible.
	for (const name of readdirSync(clrSessionDir)) {
		if (name.endsWith(".ready.json")) {
			const file = join(clrSessionDir, name);
			const r = readJson<{ pid: number }>(file);
			atomicJson(file, { ...r, pid: 999999999 });
		}
	}
	writeFileSync(join(clrSessionDir, resName), "{not-json");
	writeFileSync(join(clrSessionDir, resName.replace(/\.result\.json$/, ".disposition.json")), "{not-json");

	let clrChoices: string[] = [];
	let clrConfirmMsg = "";
	const clrDiscardCtx = h.makeCtx({
		sessionId: "dp-fc",
		select: async (_title, choices) => {
			clrChoices = choices;
			return choices.find(c => c.includes("clr-ref"));
		},
		confirm: async (_title, message) => {
			clrConfirmMsg = message;
			return true;
		},
	});
	await factoryCmd.handler(`discard ${fac.factory_id}`, clrDiscardCtx.ctx);
	assert.ok(clrChoices.some(c => c.includes("clr-ref") && c.includes("Unsettleable run brief") && /operator clearance/i.test(c)), JSON.stringify(clrChoices));
	assert.match(clrConfirmMsg, /operator clearance/i);
	assert.match(clrConfirmMsg, /never clears/i);
	assert.match(clrDiscardCtx.notifications.at(-1)![0], /operator clearance/i);
	assert.match(clrDiscardCtx.notifications.at(-1)![0], /never clears/i);

	// Capacity hold stays held; discard never cleared it.
	const inspectAfter = h.makeCtx({ sessionId: "dp-fc" });
	await factoryCmd.handler(`inspect ${fac.factory_id}`, inspectAfter.ctx);
	const inspected = JSON.parse(inspectAfter.notifications.at(-1)![0]);
	assert.equal(inspected.capacity.factory_slot, "held", "discard must never clear a capacity hold on its own");
});

test("/factory discard picker: picking a running input never cancels a different run launched while the picker is open", async t => {
	const h = setupUiHarness(t);
	const factoryCmd = h.commands.get("factory");
	assert.ok(factoryCmd);

	const pub = h.makeCtx({
		editor: async () => JSON.stringify({
			name: "dp-race-cancel",
			draft: {
				topology: "graph",
				task: "Race cancel target binding",
				project_cwd: h.cwd,
				agents: [{ node_id: "impl", persona: "implementer", sub_task: "Do work" }],
			},
		}),
		confirm: async () => true,
	});
	await factoryCmd.handler("publish", pub.ctx);
	const fac = JSON.parse(pub.notifications.at(-1)![0]) as { factory_id: string };

	await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-race" }).ctx);
	await factoryCmd.handler(`submit ${fac.factory_id} race-a`, h.makeCtx({ sessionId: "dp-race", editor: async () => "Brief A" }).ctx);
	await factoryCmd.handler(`submit ${fac.factory_id} race-b`, h.makeCtx({ sessionId: "dp-race", editor: async () => "Brief B" }).ctx);
	await factoryCmd.handler(`launch ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-race" }).ctx);
	await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-race", confirm: async () => true }).ctx);

	const recA = h.makeCtx({ sessionId: "dp-race" });
	await factoryCmd.handler(`receipt ${fac.factory_id} race-a`, recA.ctx);
	const taskA = JSON.parse(recA.notifications.at(-1)![0]).attempt.task_id as string;

	let confirmed = false;
	const raceCtx = h.makeCtx({
		sessionId: "dp-race",
		select: async (_title, choices) => {
			// While the picker is open, run A fails/settles and input B launches.
			await h.failRun(taskA, "A ended while picker open");
			await factoryCmd.handler(`settle ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-race" }).ctx);
			await factoryCmd.handler(`resume ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-race" }).ctx);
			await factoryCmd.handler(`launch ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-race" }).ctx);
			await factoryCmd.handler(`stop ${fac.factory_id}`, h.makeCtx({ sessionId: "dp-race", confirm: async () => true }).ctx);
			return choices.find(c => c.includes("race-a"));
		},
		confirm: async () => {
			confirmed = true;
			return true;
		},
	});
	await factoryCmd.handler(`discard ${fac.factory_id}`, raceCtx.ctx);
	assert.equal(confirmed, false, "must not prompt to cancel B after A was picked");
	assert.match(raceCtx.notifications.at(-1)![0], /race-a.*no longer running; nothing changed/i);

	// Input B must still be running with no cancellation intent recorded.
	const inspectB = h.makeCtx({ sessionId: "dp-race" });
	await factoryCmd.handler(`inspect ${fac.factory_id}`, inspectB.ctx);
	const viewB = JSON.parse(inspectB.notifications.at(-1)![0]) as Inspection;
	const heldB = viewB.attempts.find(a => !a.historical && a.state === "released");
	assert.ok(heldB, "B must still hold capacity as a released run");
	assert.equal(heldB!.settlement?.cancellation.intent, "none", "B must not be cancelled");
});

test("classifyHeldSettlement and listRemovableInputs do not mislabel live command processes or non-clearable uncertainty as needing operator clearance", () => {
	const baseAttempt = (overrides: Partial<AttemptSummary>): AttemptSummary => ({
		attempt_id: "att-1",
		factory_id: "fac-1",
		input_id: "inp-1",
		bound_version: "v1",
		request_id: "req-1",
		task_id: "task-1",
		canonical_checkout: "/tmp/checkout",
		state: "released",
		release_authorized: true,
		release_authorized_at: "2027-01-01T00:00:00.000Z",
		created_at: "2027-01-01T00:00:00.000Z",
		updated_at: "2027-01-01T00:00:00.000Z",
		historical: false,
		...overrides,
	});
	const makeView = (attempt: AttemptSummary): Inspection => ({
		factory: { factory_id: "fac-1", name: "cmd-fac", current_version: "v1", management: "managed" } as Inspection["factory"],
		inspected_version: "v1",
		versions: [],
		runtime_assumptions: { not_frozen: [], note: "" },
		queue: [{
			factory_id: "fac-1",
			input_id: "inp-1",
			reference: "cmd-ref",
			bound_version: "v1",
			disposition: "running",
			queue_position: 1,
			brief: "Run command node",
			brief_bytes: 16,
			accepted_at: "2027-01-01T00:00:00.000Z",
			attempt,
		}],
		capacity: { queue_used: 1, queue_limit: 32, factory_slot: "held", checkout_slot: "held", canonical_checkout: "/tmp/checkout" },
		attempts: [attempt],
		head_status: { eligible: false },
		uncertainty: [],
	});

	// 1. Live local command process produces execution_settlement.state === "unknown" with resume_risk, not clearance eligibility.
	const liveCmdObs = observeSettlement({
		localExecution: [{ label: "cmd", state: "live" }],
		manifestStatus: "applied",
		sessionDirRemoved: false,
		cancel: {},
		agents: [{ node_id: "cmd", resource: "open", execution: "running", state: "working", process_state: "alive" }],
		outcome: { state: "incomplete", terminal: false },
		pending: ["cmd"],
		workerErrors: [],
		deliveryErrors: [],
	});
	assert.equal(liveCmdObs.execution_settlement.state, "unknown");
	assert.ok(liveCmdObs.resume_risk.length > 0);
	const liveCmdAttempt = baseAttempt({
		settlement: { ...liveCmdObs, capacity_release: "held" },
		clearance_eligibility: {
			eligible: false,
			reason: "Conflicting work may still resume",
			holds: {},
			missing_or_contradictory: [],
			evidence_problems: [],
			evidence_unreadable: false,
			resume_risk: liveCmdObs.resume_risk,
			action: "",
			consequences: "",
		},
	});
	assert.deepEqual(classifyHeldSettlement(liveCmdAttempt), { kind: "normal" });
	assert.equal(listRemovableInputs(makeView(liveCmdAttempt))[0]?.state_label, "running — cancels run");

	// 2. Damaged evidence where clearance is ineligible reports the reason rather than recommending /factory clear.
	const damagedIneligible = baseAttempt({
		settlement: { ...liveCmdObs, evidence_unreadable: true, capacity_release: "held" },
		clearance_eligibility: {
			eligible: false,
			reason: "Conflicting work may still resume",
			holds: {},
			missing_or_contradictory: [],
			evidence_problems: [],
			evidence_unreadable: true,
			resume_risk: liveCmdObs.resume_risk,
			action: "",
			consequences: "",
		},
	});
	assert.deepEqual(classifyHeldSettlement(damagedIneligible), {
		kind: "uncertain_not_clearable",
		reason: "Conflicting work may still resume",
	});
	assert.equal(
		listRemovableInputs(makeView(damagedIneligible))[0]?.state_label,
		"running — evidence uncertain; clearance not eligible",
	);

	// 3. Actually clearance-eligible attempt still reports needs operator clearance.
	const clearable = baseAttempt({
		clearance_eligibility: {
			eligible: true,
			reason: "Evidence unreadable and no resume risk",
			holds: { factory_held_at: "2027-01-01T00:00:00.000Z", checkout_held_at: "2027-01-01T00:00:00.000Z" },
			missing_or_contradictory: ["unreadable"],
			evidence_problems: ["unreadable"],
			evidence_unreadable: true,
			resume_risk: [],
			action: "",
			consequences: "",
		},
	});
	assert.deepEqual(classifyHeldSettlement(clearable), { kind: "needs_clearance" });
	assert.equal(
		listRemovableInputs(makeView(clearable))[0]?.state_label,
		"running — cannot settle; needs operator clearance",
	);
});
