import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BootstrapService, executableOnPath, shellQuote } from "/home/deplague/.pi/agent/extensions/bootstrap/lifecycle.ts";
import { delay, readJson, resultPath, type WorkerCompletion } from "/home/deplague/.pi/agent/extensions/bootstrap/session-store.ts";
import { handoffOfferPath } from "/home/deplague/.pi/agent/extensions/bootstrap/handoff.ts";
import { fakeProviderExtensionSource, isolatedPiEnvironment, spawnGroup, startFakeProvider, type SpawnedGroup } from "/home/deplague/.pi/agent/extensions/bootstrap/test-harness.ts";

const extensionDir = "/home/deplague/.pi/agent/extensions";
const coms = join(extensionDir, "coms.ts");

function observerExtensionSource(logFile: string): string {
	return `
import { appendFileSync } from "node:fs";
const log = (ev: string, data?: unknown) => {
	appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ t: Date.now(), iso: new Date().toISOString(), ev, data }) + "\\n");
};
export default function (pi: any) {
	log("ext_load");
	pi.on("session_start", async (e: any) => { log("session_start_enter", e?.reason); });
	pi.on("input", async (e: any) => { log("input", { text: e?.text?.slice(0, 80) }); });
	pi.on("before_agent_start", async (e: any) => { log("before_agent_start", { messageType: e?.messageType, customType: e?.message?.customType, contentHead: typeof e?.message?.content === "string" ? e.message.content.slice(0, 80) : undefined }); });
	pi.on("agent_start", async () => { log("agent_start"); });
	pi.on("message_start", async (e: any) => { log("message_start", { role: e?.message?.role, customType: e?.message?.customType }); });
	pi.on("agent_end", async () => { log("agent_end"); });
	pi.on("agent_settled", async (e: any) => { log("agent_settled", e); });
	pi.on("session_shutdown", async (e: any) => { log("session_shutdown", e); });
}
`;
}

async function traceAgentSuccessor(label: string, cmdDelayMs: number, allowedSkills = false) {
	console.log(`\n=== TRACE: ${label} (cmdDelayMs=${cmdDelayMs}, allowedSkills=${allowedSkills}) ===`);
	const iso = isolatedPiEnvironment();
	const provider = await startFakeProvider({
		replies: [
			{ toolCalls: [{ name: "bootstrap_complete", arguments: { status: "success", summary: "ok", detail: "ok" } }] },
			"Done.",
		],
	});
	const project = join(iso.root, "proj");
	const bin = join(iso.root, "bin");
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	mkdirSync(bin, { recursive: true });

	const providerPath = join(iso.root, "fake-provider.ts");
	const obsPath = join(iso.root, "observer.ts");
	const obsLog = join(iso.root, "observer.jsonl");
	writeFileSync(providerPath, fakeProviderExtensionSource(provider.baseUrl));
	writeFileSync(obsPath, observerExtensionSource(obsLog));
	const skillsLine = allowedSkills ? "\nskills:" : "";
	writeFileSync(
		join(project, ".pi", "agents", "worker.md"),
		`---\nname: worker\nmodel: bootstrap-fake/model\nextensions: ${providerPath}, ${obsPath}${skillsLine}\n---\nCall bootstrap_complete.\n`,
	);

	const realPi = executableOnPath("pi", iso.env);
	writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec ${shellQuote(realPi)} --no-session "$@"\n`, { mode: 0o700 });
	writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	const env = { ...iso.env, PATH: `${bin}:${iso.env.PATH}`, HERDR_ENV: "1", HERDR_PANE_ID: "disp-pane" };

	const groups: SpawnedGroup[] = [];
	const paneLabels = new Map<string, string>();
	let seq = 0;

	const service = new BootstrapService({
		extensionDir,
		stateDir: iso.stateDir,
		home: iso.home,
		env,
		pollMs: 10,
		exec: async (_command, args) => {
			const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
			if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "ws-1" } });
			if (args[0] === "tab" && args[1] === "create") {
				seq++;
				const l = args[args.indexOf("--label") + 1]!;
				paneLabels.set(`pane-${seq}`, l);
				return ok({ tab: { tab_id: `tab-${seq}` }, root_pane: { pane_id: `pane-${seq}`, terminal_id: `term-${seq}` } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const paneId = args[2]!;
				const cmdStr = args[3]!;
				const l = paneLabels.get(paneId) ?? paneId;
				const launcher = cmdStr.startsWith("/bin/sh ") ? cmdStr.slice("/bin/sh ".length) : cmdStr;
				const childEnv = { ...env, HERDR_PANE_ID: paneId };
				const isAgent = l.includes("a2-");
				const g = isAgent
					? spawnGroup("python3", [
						"-c",
						`import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv("/bin/sh", ["/bin/sh", sys.argv[1]])
while True:
    try:
        r, _, _ = select.select([fd], [], [], 0.1)
        if fd in r:
            if not os.read(fd, 4096): break
    except OSError:
        break
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))`,
						launcher,
					], { cwd: project, env: childEnv })
					: spawnGroup("/bin/sh", [launcher], { cwd: project, env: childEnv });
				groups.push(g);
				return ok();
			}
			throw new Error(`Unexpected: ${args.join(" ")}`);
		},
	});

	try {
		const cmdCode = cmdDelayMs > 0
			? `setTimeout(() => console.log(JSON.stringify({ ok: true })), ${cmdDelayMs})`
			: `console.log(JSON.stringify({ ok: true }))`;
		const run = await service.generate({
			topology: "graph",
			task: `Trace ${label}`,
			project_cwd: project,
			coms_extension: coms,
			ready_timeout_ms: 20_000,
			dependency_wait_timeout_ms: 2_500,
			agents: [
				{ kind: "command", node_id: "first_cmd", command: process.execPath, args: ["-e", cmdCode] },
				{ node_id: "second_agent", persona: "worker", sub_task: "Finish", depends_on: ["first_cmd"] },
			],
		}, { provider: "bootstrap-fake", id: "model" });
		const releaseDoneAt = Date.now();
		console.log(`releaseDoneAt=${new Date(releaseDoneAt).toISOString()} (${releaseDoneAt})`);

		const firstInst = run.pane_manifest[0]!.instance_id;
		const secondInst = run.pane_manifest[1]!.instance_id;
		const deadline = Date.now() + 4_500;
		while (Date.now() < deadline) {
			if (existsSync(resultPath(run.session_dir, secondInst))) break;
			const st = service.status(run.task_id, project);
			if (!["pending", "waiting", "running"].includes(st.agents[1]!.execution)) break;
			await delay(50);
		}
		const st = service.status(run.task_id, project);
		const offerFile = handoffOfferPath(run.session_dir, secondInst, firstInst);
		const offer = existsSync(offerFile) ? readJson<any>(offerFile) : null;
		const c1 = existsSync(resultPath(run.session_dir, firstInst)) ? readJson<WorkerCompletion>(resultPath(run.session_dir, firstInst)) : null;
		const p2Path = join(run.session_dir, `${secondInst}.progress.json`);
		const p2 = existsSync(p2Path) ? readJson<any>(p2Path) : null;
		console.log(`outcome=${st.outcome.state} a2.exec=${st.agents[1]!.execution} providerCalls=${provider.requests().length}`);
		console.log(`c1.completed_at=${c1?.completed_at} offer.offered_at=${offer?.offered_at} offer.queued_at=${offer?.queued_at} (dt_from_release=${offer ? Date.parse(offer.queued_at) - releaseDoneAt : "?"}ms)`);
		console.log(`a2.progress=${JSON.stringify(p2)}`);
		console.log(`OBSERVER LOG:`);
		if (existsSync(obsLog)) {
			for (const line of readFileSync(obsLog, "utf8").trim().split("\n")) {
				const e = JSON.parse(line);
				console.log(`  +${String(e.t - releaseDoneAt).padStart(5)}ms  ${e.ev}  ${e.data !== undefined ? JSON.stringify(e.data) : ""}`);
			}
		}
	} finally {
		for (const g of groups) await g.stop(500);
		await provider.close();
		iso.cleanup();
	}
}

async function testCmdToCmdFast(trials: number) {
	console.log(`\n=== TRACE: cmd (/bin/true) -> cmd2 (${trials} trials) ===`);
	let passed = 0;
	let failed = 0;
	for (let i = 0; i < trials; i++) {
		const iso = isolatedPiEnvironment();
		const project = join(iso.root, "proj");
		const bin = join(iso.root, "bin");
		mkdirSync(project, { recursive: true });
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
		const env = { ...iso.env, PATH: `${bin}:${iso.env.PATH}`, HERDR_ENV: "1", HERDR_PANE_ID: "disp-pane" };
		const groups: SpawnedGroup[] = [];
		let seq = 0;
		const service = new BootstrapService({
			extensionDir,
			stateDir: iso.stateDir,
			home: iso.home,
			env,
			pollMs: 10,
			exec: async (_command, args) => {
				const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
				if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "ws-1" } });
				if (args[0] === "tab" && args[1] === "create") {
					seq++;
					return ok({ tab: { tab_id: `tab-${seq}` }, root_pane: { pane_id: `pane-${seq}`, terminal_id: `term-${seq}` } });
				}
				if (args[0] === "pane" && args[1] === "run") {
					const cmdStr = args[3]!;
					const launcher = cmdStr.startsWith("/bin/sh ") ? cmdStr.slice("/bin/sh ".length) : cmdStr;
					groups.push(spawnGroup("/bin/sh", [launcher], { cwd: project, env }));
					return ok();
				}
				throw new Error(`Unexpected: ${args.join(" ")}`);
			},
		});
		try {
			const run = await service.generate({
				topology: "graph",
				task: `Cmd2Cmd trial ${i}`,
				project_cwd: project,
				coms_extension: coms,
				ready_timeout_ms: 15_000,
				dependency_wait_timeout_ms: 1_500,
				agents: [
					{ kind: "command", node_id: "c1", command: "/bin/true" },
					{ kind: "command", node_id: "c2", command: "/bin/true", depends_on: ["c1"] },
				],
			});
			const c2Inst = run.pane_manifest[1]!.instance_id;
			const deadline = Date.now() + 2_500;
			while (Date.now() < deadline) {
				if (existsSync(resultPath(run.session_dir, c2Inst))) break;
				const st = service.status(run.task_id, project);
				if (!["pending", "waiting", "running"].includes(st.agents[1]!.execution)) break;
				await delay(30);
			}
			const st = service.status(run.task_id, project);
			if (st.outcome.state === "succeeded") passed++;
			else {
				failed++;
				console.log(`  trial ${i}: FAILED outcome=${st.outcome.state} c1.delivery=${st.agents[0]!.delivery} c2.exec=${st.agents[1]!.execution} c2.reason=${st.agents[1]!.execution_reason}`);
			}
		} finally {
			for (const g of groups) await g.stop(500);
			iso.cleanup();
		}
	}
	console.log(`cmd->cmd summary: passed=${passed}/${trials}, failed=${failed}/${trials}`);
}

await traceAgentSuccessor("fast-0ms", 0, false);
await traceAgentSuccessor("fast-0ms-skills", 0, true);
await traceAgentSuccessor("medium-150ms", 150, false);
await traceAgentSuccessor("slow-500ms", 500, false);
await testCmdToCmdFast(8);
