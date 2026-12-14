import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import readline from "node:readline";

const REAL_HOME = homedir();
const REAL_AGENT_DIR = join(REAL_HOME, ".pi", "agent");
const BEFORE_DIR = "/tmp/p2-bench-before";
const AFTER_DIR = process.cwd();
const SUB_REPO_SRC = process.env.P2_BENCH_REPO ?? "/home/deplague/.pi/agent/extensions";
const CAPTURE_EXT_SRC = process.env.P2_CAPTURE_EXT ?? null;
const EVIDENCE_ROOT = join(AFTER_DIR, "docs", "token-benchmark", "evidence", "token-efficiency-p2");

const ROOT = mkdtempSync(join(tmpdir(), "p2b-"));
const HC_DIR = join(ROOT, "hc");
const HC_SOCKET = join(HC_DIR, "hc.sock");
const HC_SESSION = `p2b-${Date.now()}`;
const REPO_DIR = join(ROOT, "repo");
mkdirSync(HC_DIR, { recursive: true });

// Clone substitute repo locally (clean tracked checkout).
execFileSync("git", ["clone", "--local", "--no-hardlinks", SUB_REPO_SRC, REPO_DIR], { stdio: "pipe" });
const subRepoSha = execFileSync("git", ["-C", REPO_DIR, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const beforeSha = execFileSync("git", ["-C", AFTER_DIR, "rev-parse", "d1c82db"], { encoding: "utf8" }).trim();
const afterSha = execFileSync("git", ["-C", AFTER_DIR, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const piVersion = execFileSync("pi", ["--version"], { encoding: "utf8" }).trim();
const hcVersion = execFileSync("hc", ["--version"], { encoding: "utf8" }).trim();

function makeCleanEnv(extra = {}, hcSocket = HC_SOCKET, hcSession = HC_SESSION) {
	const env = { ...process.env, ...extra };
	for (const k of ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_SOCKET_PATH", "PI_BOOTSTRAP_HOST"]) {
		delete env[k];
	}
	env.HC_SOCKET = hcSocket;
	env.HC_SESSION = hcSession;
	return env;
}

function startPrivateHc(env, label) {
	execFileSync("hc", ["server", "start", "--json"], { env, stdio: "pipe" });
	const status = JSON.parse(execFileSync("hc", ["server", "status", "--json"], { env, encoding: "utf8" }));
	return status;
}
function stopPrivateHc(env) {
	try {
		execFileSync("hc", ["server", "stop", "--json"], { env, stdio: "pipe", timeout: 15000 });
	} catch (err) {
		console.error("Failed stopping private hc core:", err.message);
	}
}

function setupIsolatedAgent(baseDir, withCaptureExt = false) {
	const homeDir = join(baseDir, "home");
	const agentDir = join(baseDir, "agent");
	const agentsDir = join(agentDir, "agents");
	const extDir = join(agentDir, "extensions");
	const stateDir = join(baseDir, "state");
	const comsDir = join(baseDir, "coms");
	const factoryDir = join(baseDir, "factory");
	const captureDir = join(baseDir, "captures");
	for (const d of [homeDir, agentDir, agentsDir, extDir, stateDir, comsDir, factoryDir, captureDir]) mkdirSync(d, { recursive: true });
	for (const f of ["auth.json", "models-store.json"]) {
		const src = join(REAL_AGENT_DIR, f);
		if (existsSync(src)) symlinkSync(src, join(agentDir, f));
	}
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));
	writeFileSync(join(agentDir, "bootstrap.json"), JSON.stringify({
		modelAliases: {
			terra: { model: "openai/gpt-6.1-terra", thinking: "low" },
		},
	}));
	writeFileSync(join(agentsDir, "scout.md"), `---
name: scout
description: Read-only benchmark scout
model: openai/gpt-6.1-terra
thinking: low
tools: read, grep, find, ls, bash
skills: 
---
You are Scout. Follow the assigned task strictly and concisely.
`);
	if (CAPTURE_EXT_SRC && existsSync(CAPTURE_EXT_SRC)) {
		cpSync(CAPTURE_EXT_SRC, join(extDir, "capture-sysprompt.ts"));
	}
	writeFileSync(join(agentsDir, "loop-scout.md"), `---
name: loop-scout
description: Read-only review-loop benchmark scout
model: openai/gpt-6.1-terra
thinking: low
tools: read, grep, find, ls, bash${CAPTURE_EXT_SRC && existsSync(CAPTURE_EXT_SRC) ? "\nextensions: capture-sysprompt.ts" : ""}
skills: 
---
You are Scout. Follow the assigned task strictly and concisely.
`);
	return { homeDir, agentDir, stateDir, comsDir, factoryDir, captureDir };
}

function cleanRepoSessions() {
	rmSync(join(REPO_DIR, ".pi"), { recursive: true, force: true });
}

function buildRequest(workload, trialNum, variant) {
	const trialId = `p2b-${variant}-${trialNum}-${workload}`;
	const base = {
		topology: "graph",
		task: "Read-only token benchmark",
		goal: "Return short exact answers for a matched token trial.",
		constraints: ["Do not edit project files."],
		project_cwd: REPO_DIR,
		cleanup: "manual",
		task_timeout_ms: 60000,
		request_id: trialId,
	};
	if (workload === "noop") {
		return {
			...base,
			agents: [{
				node_id: "noop",
				persona: "scout",
				sub_task: `Do not call any read, search, or bash tool. Call bootstrap_complete immediately with status success, summary "OK", and detail "noop". Trial ID: ${trialId}.`,
			}],
		};
	}
	if (workload === "parallel-reads") {
		return {
			...base,
			agents: [
				{
					node_id: "glossary",
					persona: "scout",
					read_paths: ["GLOSSARY.md"],
					sub_task: `Use the read tool once on GLOSSARY.md (offset 1, limit 10). Return the heading and first defined term as heading|term. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: ${trialId}.`,
				},
				{
					node_id: "orch",
					persona: "scout",
					read_paths: ["ORCHESTRATION.md"],
					sub_task: `Use the read tool once on ORCHESTRATION.md (offset 1, limit 10). Return the heading and first role sentence subject as heading|role. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: ${trialId}.`,
				},
			],
		};
	}
	if (workload === "reads-plus-join") {
		return {
			...base,
			agents: [
				{
					node_id: "glossary",
					persona: "scout",
					read_paths: ["GLOSSARY.md"],
					sub_task: `Use the read tool once on GLOSSARY.md (offset 1, limit 10). Return the heading and first defined term as heading|term. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: ${trialId}.`,
				},
				{
					node_id: "orch",
					persona: "scout",
					read_paths: ["ORCHESTRATION.md"],
					sub_task: `Use the read tool once on ORCHESTRATION.md (offset 1, limit 10). Return the heading and first role sentence subject as heading|role. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: ${trialId}.`,
				},
				{
					node_id: "join",
					persona: "scout",
					depends_on: ["glossary", "orch"],
					join_policy: "all_success",
					sub_task: `Do not read any files. Combine the summaries from glossary and orch as <glossary_summary>|<orch_summary>. Call bootstrap_complete with status success, that combined string as summary, and a short detail. Trial ID: ${trialId}.`,
				},
			],
		};
	}
	if (workload === "review-loop") {
		return {
			...base,
			agents: [
				{
					node_id: "build",
					persona: "loop-scout",
					sub_task: `This is a read-only review-loop benchmark. Do not read or write any files. On your initial attempt (attempt 1), call bootstrap_complete with status "success", summary "DRAFT_V1", and detail "Initial draft without token". On a revision attempt (attempt 2, or whenever reviewer feedback asks for CHECK_TOKEN_OK), call bootstrap_complete with status "success", summary "DRAFT_V2: CHECK_TOKEN_OK", and detail "Addressed review finding". Trial ID: ${trialId}.`,
				},
				{
					node_id: "review",
					persona: "loop-scout",
					depends_on: ["build"],
					sub_task: `This is a read-only review-loop benchmark. Do not read or write any files. Inspect the upstream build summary you received: if it does NOT contain the exact substring "CHECK_TOKEN_OK", reject it by calling bootstrap_complete with status "success", summary "Missing CHECK_TOKEN_OK", detail "Add CHECK_TOKEN_OK to the build summary.", and outputs {"verdict": "changes_requested"}. If it DOES contain "CHECK_TOKEN_OK", approve it by calling bootstrap_complete with status "success", summary "Approved CHECK_TOKEN_OK", detail "Verified CHECK_TOKEN_OK.", and outputs {"verdict": "approve"}. Trial ID: ${trialId}.`,
					output_contract: {
						required_fields: ["verdict"],
						properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } },
					},
					decision: {
						field: "verdict",
						approve: "approve",
						reject: "changes_requested",
						on_reject: "build",
						max_revisions: 2,
					},
				},
			],
		};
	}
	throw new Error(`Unknown scripted workload: ${workload}`);
}

function modelDispatchedPrompt(trialNum, variant) {
	const trialId = `p2b-${variant}-${trialNum}-md-graph`;
	return [
		`Run a read-only parallel-read graph in ${REPO_DIR} using bootstrap_generate:`,
		`- topology: "graph", task: "Read-only token benchmark", goal: "Return short exact answers for a matched token trial.", constraints: ["Do not edit project files."], task_timeout_ms: 60000, cleanup: "on_success".`,
		`- Two nodes, both with persona: "scout":`,
		`  1. node_id: "glossary", read_paths: ["GLOSSARY.md"], sub_task: "Use the read tool once on GLOSSARY.md (offset 1, limit 10). Return the heading and first defined term as heading|term. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: ${trialId}."`,
		`  2. node_id: "orch", read_paths: ["ORCHESTRATION.md"], sub_task: "Use the read tool once on ORCHESTRATION.md (offset 1, limit 10). Return the heading and first role sentence subject as heading|role. This is a read-only benchmark. Do not write any files or run unrelated tools. Call bootstrap_complete with status success, the exact answer as summary, and a short detail. Trial ID: ${trialId}."`,
		`First call bootstrap_generate with dry_run: true. Then launch it (using plan_id if returned, otherwise the same plan; pass wait_ms: 60000 if bootstrap_generate supports wait_ms, otherwise call bootstrap_status with wait_ms: 60000). If the report is not already saved, call bootstrap_report without results. Finally reply with ONLY <glossary_summary>|<orch_summary> (no markdown).`,
	].join("\n");
}

function copyWorkerTranscripts(agentDir, destDir, labelMap = {}) {
	mkdirSync(destDir, { recursive: true });
	const files = globSync("**/*.jsonl", { cwd: join(agentDir, "sessions") });
	for (const rel of files) {
		const src = join(agentDir, "sessions", rel);
		const name = labelMap[rel] ?? rel.split("/").pop();
		cpSync(src, join(destDir, name));
	}
	return files.length;
}

async function runScriptedTrial(variant, workload, trialNum) {
	const extDir = variant === "before" ? BEFORE_DIR : AFTER_DIR;
	const trialRoot = join(ROOT, "trials", `${variant}-${workload}-${trialNum}`);
	cleanRepoSessions();
	const iso = setupIsolatedAgent(trialRoot, workload === "review-loop");
	const destDir = join(EVIDENCE_ROOT, variant, workload, `trial-${trialNum}`);
	rmSync(destDir, { recursive: true, force: true });
	mkdirSync(destDir, { recursive: true });

	const hcSock = join(trialRoot, "hc.sock");
	const hcSess = `p2b-${variant}-${workload}-${trialNum}`;
	const env = makeCleanEnv({
		HOME: iso.homeDir,
		PI_CODING_AGENT_DIR: iso.agentDir,
		PI_BOOTSTRAP_STATE_DIR: iso.stateDir,
		PI_COMS_DIR: iso.comsDir,
		PI_FACTORY_STATE_DIR: iso.factoryDir,
		P2_CAPTURE_DIR: iso.captureDir,
	}, hcSock, hcSess);
	startPrivateHc(env, `${variant}/${workload}/t${trialNum}`);

	// Run inside a child node process so module caches for BEFORE vs AFTER never collide!
	const runnerCode = `
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
const execFileAsync = promisify(execFile);
const { BootstrapService } = await import(pathToFileURL(join(process.argv[1], "bootstrap", "lifecycle.ts")).href);
const req = JSON.parse(process.argv[2]);
const exec = async (cmd, args, opts = {}) => {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { env: process.env, cwd: opts.cwd, timeout: opts.timeout, maxBuffer: 10 * 1024 * 1024 });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (e) {
    return { code: typeof e.code === "number" ? e.code : 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message ?? "") };
  }
};
const service = new BootstrapService({
  extensionDir: process.argv[1],
  stateDir: process.env.PI_BOOTSTRAP_STATE_DIR,
  home: process.env.HOME,
  env: process.env,
  exec,
});
const start = new Date().toISOString();
const manifest = await service.generate(req, { provider: "openai", id: "gpt-6.1-terra" });
if (manifest.status === "error") {
  throw new Error("Launch failed: " + manifest.error);
}
const status = await service.waitForStatus(manifest.task_id, 90000, req.project_cwd);
await service.cleanup(manifest.task_id, req.project_cwd).catch(() => {});
const end = new Date().toISOString();
console.log(JSON.stringify({
  task_id: manifest.task_id,
  start,
  end,
  outcome: status.outcome,
  results: status.results.map(r => ({ node_id: r.node_id, status: r.status, summary: r.summary, outputs: r.outputs })),
  worker_errors: status.worker_errors,
  delivery_errors: status.delivery_errors,
}));
`;
	const req = buildRequest(workload, trialNum, variant);
	const t0 = Date.now();
	let stdout;
	try {
		stdout = await new Promise((resolve, reject) => {
			const p = spawn(process.execPath, ["--input-type=module", "-e", runnerCode, extDir, JSON.stringify(req)], { env, cwd: REPO_DIR, stdio: ["ignore", "pipe", "pipe"] });
			let out = "", err = "";
			p.stdout.on("data", (d) => (out += d.toString()));
			p.stderr.on("data", (d) => (err += d.toString()));
			const timer = setTimeout(() => { p.kill("SIGKILL"); reject(new Error(`Timeout in ${variant}/${workload}/t${trialNum}: ${err}`)); }, 150000);
			p.on("exit", (code) => {
				clearTimeout(timer);
				if (code !== 0) reject(new Error(`Exit ${code} in ${variant}/${workload}/t${trialNum}: ${err}\n${out}`));
				else resolve(out.trim().split("\n").pop());
			});
		});
	} finally {
		stopPrivateHc(env);
	}
	const summary = JSON.parse(stdout);
	summary.elapsed_ms = Date.now() - t0;

	// Copy worker transcripts (and capture-sysprompt logs for review-loop).
	const jsonlCount = copyWorkerTranscripts(iso.agentDir, destDir);
	let capCount = 0;
	if (existsSync(iso.captureDir)) {
		for (const f of globSync("*.provider-requests.jsonl", { cwd: iso.captureDir })) {
			cpSync(join(iso.captureDir, f), join(destDir, f));
			capCount++;
		}
	}
	console.log(`[${variant}/${workload}/t${trialNum}] ok ${summary.elapsed_ms}ms outcome=${summary.outcome?.state} jsonls=${jsonlCount} caps=${capCount}`);
	return { variant, workload, trialNum, ...summary };
}

async function runModelDispatchedTrial(variant, trialNum) {
	const extDir = variant === "before" ? BEFORE_DIR : AFTER_DIR;
	const trialRoot = join(ROOT, "trials", `${variant}-model-dispatched-${trialNum}`);
	cleanRepoSessions();
	const iso = setupIsolatedAgent(trialRoot, false);
	const destDir = join(EVIDENCE_ROOT, variant, "model-dispatched", `trial-${trialNum}`);
	rmSync(destDir, { recursive: true, force: true });
	mkdirSync(destDir, { recursive: true });

	const hcSock = join(trialRoot, "hc.sock");
	const hcSess = `p2b-${variant}-md-${trialNum}`;
	const env = makeCleanEnv({
		HOME: iso.homeDir,
		PI_CODING_AGENT_DIR: iso.agentDir,
		PI_BOOTSTRAP_STATE_DIR: iso.stateDir,
		PI_COMS_DIR: iso.comsDir,
		PI_FACTORY_STATE_DIR: iso.factoryDir,
	}, hcSock, hcSess);
	startPrivateHc(env, `${variant}/md/t${trialNum}`);
	const parentSessionDir = join(trialRoot, "parent-sessions");
	mkdirSync(parentSessionDir, { recursive: true });
	const prompt = modelDispatchedPrompt(trialNum, variant);
	const start = new Date().toISOString();
	const t0 = Date.now();

	const proc = spawn("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp",
		"--no-context-files", "--offline", "--model", "openai/gpt-6.1-terra", "--thinking", "low",
		"--session-dir", parentSessionDir,
		"--mode", "rpc",
		"-e", join(extDir, "bootstrap.ts"),
	], { cwd: REPO_DIR, env, stdio: ["pipe", "pipe", "pipe"] });

	let stderr = "";
	proc.stderr.on("data", (d) => (stderr += d.toString()));
	const rl = readline.createInterface({ input: proc.stdout });
	let lastText = "";
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error(`Parent timeout ${variant}/md/t${trialNum}: ${stderr}`)); }, 180000);
		rl.on("line", (line) => {
			try {
				const msg = JSON.parse(line);
				if (msg.type === "message_end" && msg.message?.role === "assistant") {
					const txt = (msg.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
					if (txt) lastText = txt;
				}
				if (msg.type === "agent_end") {
					clearTimeout(timer);
					resolve();
				}
			} catch {}
		});
		proc.on("exit", (code) => {
			clearTimeout(timer);
			if (code !== 0 && code !== null) reject(new Error(`Parent exited ${code}: ${stderr}`));
			else resolve();
		});
		proc.stdin.write(JSON.stringify({ id: "md-1", type: "prompt", message: prompt }) + "\n");
	});
	// Give automatic cleanup a brief moment to settle, then close parent and stop private hc core.
	await new Promise((r) => setTimeout(r, 1500));
	proc.kill("SIGTERM");
	rl.close();
	stopPrivateHc(env);
	const end = new Date().toISOString();

	const workerCount = copyWorkerTranscripts(iso.agentDir, destDir);
	const parentFiles = globSync("*.jsonl", { cwd: parentSessionDir });
	for (const f of parentFiles) {
		cpSync(join(parentSessionDir, f), join(destDir, `parent-${f}`));
	}
	const elapsed_ms = Date.now() - t0;
	console.log(`[${variant}/model-dispatched/t${trialNum}] ok ${elapsed_ms}ms workers=${workerCount} parents=${parentFiles.length} reply=${JSON.stringify(lastText.slice(0, 80))}`);
	return { variant, workload: "model-dispatched", trialNum, start, end, elapsed_ms, reply: lastText };
}

rmSync(EVIDENCE_ROOT, { recursive: true, force: true });
mkdirSync(EVIDENCE_ROOT, { recursive: true });
const runs = [];
try {
	const workloads = ["noop", "parallel-reads", "reads-plus-join", "model-dispatched", "review-loop"];
	// Interleaved AB / BA / AB schedule per workload.
	const schedule = [
		[1, ["before", "after"]],
		[2, ["after", "before"]],
		[3, ["before", "after"]],
	];
	for (const workload of workloads) {
		for (const [trialNum, variants] of schedule) {
			for (const variant of variants) {
				if (workload === "model-dispatched") {
					runs.push(await runModelDispatchedTrial(variant, trialNum));
				} else {
					runs.push(await runScriptedTrial(variant, workload, trialNum));
				}
			}
		}
	}
} finally {
	writeFileSync(join(EVIDENCE_ROOT, "metadata.json"), JSON.stringify({
		generated_at: new Date().toISOString(),
		substitute_repo: SUB_REPO_SRC,
		substitute_repo_sha: subRepoSha,
		before_sha: beforeSha,
		after_sha: afterSha,
		pi_version: piVersion,
		hc_version: hcVersion,
		node_version: process.version,
		model: "openai/gpt-6.1-terra",
		thinking: "low",
		schedule: "interleaved AB/BA/AB per workload (3 trials each)",
		runs,
	}, null, 2));
	rmSync(ROOT, { recursive: true, force: true });
}
