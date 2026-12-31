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
		editor?: (title: string, initial?: string) => Promise<string | undefined>;
		confirm?: (title: string, message: string) => Promise<boolean>;
	} = {}) => {
		const notifications: Array<[string, string]> = [];
		const sid = overrides.sessionId ?? "rst-ui-sess";
		const sfile = overrides.sessionFile ?? join(root, `${sid}.jsonl`);
		const ctx: any = {
			cwd,
			model: { provider: "provider", id: "model" },
			thinkingLevel: "medium",
			hasUI: true,
			isProjectTrusted: () => true,
			sessionManager: { getSessionId: () => sid, getSessionFile: () => sfile },
			executeTool: async () => ({ isError: false, content: [{ type: "text", text: JSON.stringify({ status: "sent" }) }] }),
			ui: {
				notify: (message: string, level: string) => { notifications.push([message, level]); },
				editor: overrides.editor ?? (async () => undefined),
				confirm: overrides.confirm ?? (async () => true),
				select: async (_t: string, choices: string[]) => choices[0],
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

	return { root, cwd, commands, makeCtx, failRun, waitFor, setNextTabCreateError: (err: string | undefined) => { tabCreateError = err; } };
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
