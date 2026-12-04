import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BootstrapService, executableOnPath, shellQuote } from "/home/deplague/.pi/agent/extensions/bootstrap/lifecycle.ts";
import { delay, readJson, resultPath, type WorkerCompletion } from "/home/deplague/.pi/agent/extensions/bootstrap/session-store.ts";
import { handoffClaimPath, handoffOfferPath, handoffRejectionsPath } from "/home/deplague/.pi/agent/extensions/bootstrap/handoff.ts";
import { fakeProviderExtensionSource, isolatedPiEnvironment, spawnGroup, startFakeProvider, type SpawnedGroup } from "/home/deplague/.pi/agent/extensions/bootstrap/test-harness.ts";

const extensionDir = "/home/deplague/.pi/agent/extensions";
const coms = join(extensionDir, "coms.ts");

async function runScenario(name: string, opts: {
	topology: "graph" | "chain";
	successorKind: "agent" | "command";
	piMode: "pty" | "rpc";
	cmdDelayMs: number;
	allowedSkills?: boolean;
}) {
	console.log(`\n=== SCENARIO: ${name} ===`);
	const iso = isolatedPiEnvironment();
	const provider = await startFakeProvider({
		replies: [
			{ toolCalls: [{ name: "bootstrap_complete", arguments: { status: "success", summary: "Successor finished", detail: "Got handoff from root command" } }] },
			"All done.",
		],
	});
	const project = join(iso.root, "proj");
	const bin = join(iso.root, "bin");
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	mkdirSync(bin, { recursive: true });

	const providerPath = join(iso.root, "fake-provider.ts");
	writeFileSync(providerPath, fakeProviderExtensionSource(provider.baseUrl));
	const skillsLine = opts.allowedSkills ? "\nskills:" : "";
	writeFileSync(
		join(project, ".pi", "agents", "worker.md"),
		`---\nname: worker\nmodel: bootstrap-fake/model\nextensions: ${providerPath}${skillsLine}\n---\nYou are a test worker. Call bootstrap_complete immediately.\n`,
	);

	const realPi = executableOnPath("pi", iso.env);
	if (opts.piMode === "rpc") {
		writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec ${shellQuote(realPi)} --mode rpc --no-session "$@"\n`, { mode: 0o700 });
	} else {
		writeFileSync(join(bin, "pi"), `#!/bin/sh\nexec ${shellQuote(realPi)} --no-session "$@"\n`, { mode: 0o700 });
	}
	writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	const env = { ...iso.env, PATH: `${bin}:${iso.env.PATH}`, HERDR_ENV: "1", HERDR_PANE_ID: "disp-pane" };

	const groups: SpawnedGroup[] = [];
	const logs = new Map<string, { stdout: string; stderr: string }>();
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
				const label = args[args.indexOf("--label") + 1]!;
				const paneId = `pane-${seq}`;
				paneLabels.set(paneId, label);
				return ok({ tab: { tab_id: `tab-${seq}` }, root_pane: { pane_id: paneId, terminal_id: `term-${seq}` } });
			}
			if (args[0] === "pane" && args[1] === "run") {
				const paneId = args[2]!;
				const cmdStr = args[3]!;
				const label = paneLabels.get(paneId) ?? paneId;
				const launcher = cmdStr.startsWith("/bin/sh ") ? cmdStr.slice("/bin/sh ".length) : cmdStr;
				const childEnv = { ...env, HERDR_PANE_ID: paneId };
				const isAgent = label.includes("a2-") && opts.successorKind === "agent";
				let g: SpawnedGroup;
				if (isAgent && opts.piMode === "pty") {
					g = spawnGroup("python3", [
						"-c",
						`import os, pty, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv("/bin/sh", ["/bin/sh", sys.argv[1]])
while True:
    try:
        r, _, _ = select.select([fd], [], [], 0.1)
        if fd in r:
            data = os.read(fd, 4096)
            if not data: break
            os.write(1, data)
    except OSError:
        break
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))`,
						launcher,
					], { cwd: project, env: childEnv });
				} else {
					g = spawnGroup("/bin/sh", [launcher], { cwd: project, env: childEnv });
				}
				const log = { stdout: "", stderr: "" };
				logs.set(label, log);
				g.child.stdout.on("data", d => { log.stdout += d.toString("utf8"); });
				g.child.stderr.on("data", d => { log.stderr += d.toString("utf8"); });
				groups.push(g);
				return ok();
			}
			throw new Error(`Unexpected herdr call: ${args.join(" ")}`);
		},
	});

	try {
		const cmdCode = opts.cmdDelayMs > 0
			? `setTimeout(() => console.log(JSON.stringify({ ok: true })), ${opts.cmdDelayMs})`
			: `console.log(JSON.stringify({ ok: true }))`;
		const agents: any[] = [
			{
				kind: "command",
				node_id: "first_cmd",
				command: process.execPath,
				args: ["-e", cmdCode],
			},
			opts.successorKind === "agent"
				? {
					node_id: "second_agent",
					persona: "worker",
					sub_task: "Finish after first_cmd",
					...(opts.topology === "graph" ? { depends_on: ["first_cmd"] } : {}),
				}
				: {
					kind: "command",
					node_id: "second_cmd",
					command: process.execPath,
					args: ["-e", "console.log(JSON.stringify({ done: true }))"],
					...(opts.topology === "graph" ? { depends_on: ["first_cmd"] } : {}),
				},
		];

		const t0 = Date.now();
		const run = await service.generate({
			topology: opts.topology,
			task: `Repro ${name}`,
			project_cwd: project,
			coms_extension: coms,
			ready_timeout_ms: 20_000,
			dependency_wait_timeout_ms: 4_000,
			agents,
		}, { provider: "bootstrap-fake", id: "model" });
		console.log(`Launched in ${Date.now() - t0}ms: status=${run.status} phase=${run.phase} error=${run.error ?? "none"}`);
		if (run.status !== "applied") {
			for (const [k, v] of logs) console.log(`  LOG ${k} stderr:`, v.stderr.slice(0, 500));
			return;
		}

		const firstInst = run.pane_manifest[0]!.instance_id;
		const secondInst = run.pane_manifest[1]!.instance_id;
		const deadline = Date.now() + 6_500;
		let secondDone = false;
		while (Date.now() < deadline) {
			if (existsSync(resultPath(run.session_dir, secondInst))) {
				secondDone = true;
				break;
			}
			const st = service.status(run.task_id, project);
			const s2 = st.agents[1]!;
			if (s2.execution !== "pending" && s2.execution !== "waiting" && s2.execution !== "running") {
				break;
			}
			await delay(100);
		}

		const st = service.status(run.task_id, project);
		const files = readdirSync(run.session_dir).sort();
		console.log(`Result: secondDone=${secondDone}, outcome=${st.outcome.state}, providerCalls=${provider.requests().length}`);
		for (const a of st.agents) {
			console.log(`  node=${a.node_id} (${a.instance_id}): exec=${a.execution} state=${a.state} delivery=${a.delivery ?? "-"} handoff=${JSON.stringify(a.handoff ?? a.handoff_out ?? a.handoffs_out ?? null)} err=${a.error ?? "-"} reason=${a.execution_reason ?? "-"}`);
		}
		if (existsSync(resultPath(run.session_dir, firstInst))) {
			const c1 = readJson<WorkerCompletion>(resultPath(run.session_dir, firstInst));
			console.log(`  first completion: delivery=${c1.delivery} delivery_error=${c1.delivery_error ?? "-"} edge_deliveries=${JSON.stringify(c1.edge_deliveries ?? null)}`);
		}
		const scope = opts.topology === "graph" ? firstInst : undefined;
		const offerFile = handoffOfferPath(run.session_dir, secondInst, scope);
		const claimFile = handoffClaimPath(run.session_dir, secondInst, scope);
		const rejFile = handoffRejectionsPath(run.session_dir, secondInst, scope);
		console.log(`  offer exists=${existsSync(offerFile)} claim exists=${existsSync(claimFile)} rej exists=${existsSync(rejFile)}`);
		if (existsSync(offerFile)) console.log(`  offer:`, readFileSync(offerFile, "utf8").trim());
		if (existsSync(rejFile)) console.log(`  rejections:`, readFileSync(rejFile, "utf8").trim());
		if (!secondDone) {
			console.log(`  session files: ${files.join(", ")}`);
			for (const [k, v] of logs) {
				console.log(`  LOG ${k} stdout (tail):`, JSON.stringify(v.stdout.slice(-400)));
				console.log(`  LOG ${k} stderr (tail):`, JSON.stringify(v.stderr.slice(-400)));
			}
		}
	} finally {
		for (const g of groups) await g.stop(500);
		await provider.close();
		iso.cleanup();
	}
}

await runScenario("1. graph: fast cmd (0ms) -> agent (PTY interactive)", { topology: "graph", successorKind: "agent", piMode: "pty", cmdDelayMs: 0 });
await runScenario("2. graph: slow cmd (500ms) -> agent (PTY interactive)", { topology: "graph", successorKind: "agent", piMode: "pty", cmdDelayMs: 500 });
await runScenario("3. chain: fast cmd (0ms) -> agent (PTY interactive)", { topology: "chain", successorKind: "agent", piMode: "pty", cmdDelayMs: 0 });
await runScenario("4. graph: fast cmd (0ms) -> cmd2", { topology: "graph", successorKind: "command", piMode: "pty", cmdDelayMs: 0 });
await runScenario("5. graph: fast cmd (0ms) -> agent (PTY + allowedSkills)", { topology: "graph", successorKind: "agent", piMode: "pty", cmdDelayMs: 0, allowedSkills: true });
