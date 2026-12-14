import { spawn, execFileSync } from "node:child_process";
import { cpSync, existsSync, globSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import readline from "node:readline";

export const DEFAULT_BEFORE_REF = "d1c82db";
export const DEFAULT_SUB_REPO_SHA = "87c42bd86b5a4f9e42a5097f318e0a56efc2c379";
export const VALID_WORKLOADS = ["noop", "parallel-reads", "reads-plus-join", "model-dispatched", "review-loop"];

export function resolveSchedule(env = process.env) {
	const rawWorkloads = env.P2_WORKLOADS?.trim();
	const workloads = rawWorkloads
		? rawWorkloads.split(",").map((w) => w.trim()).filter(Boolean)
		: [...VALID_WORKLOADS];
	if (workloads.length === 0) {
		throw new Error("P2_WORKLOADS must specify at least one workload.");
	}
	for (const w of workloads) {
		if (!VALID_WORKLOADS.includes(w)) {
			throw new Error(`Unknown workload in P2_WORKLOADS: "${w}". Valid: ${VALID_WORKLOADS.join(", ")}`);
		}
	}

	const rawStart = env.P2_TRIAL_START?.trim();
	const trialStart = rawStart ? Number(rawStart) : 1;
	if (!Number.isInteger(trialStart) || trialStart < 1) {
		throw new Error(`Invalid P2_TRIAL_START: "${rawStart}". Must be a positive integer.`);
	}

	const rawCount = env.P2_TRIAL_COUNT?.trim();
	const trialCount = rawCount ? Number(rawCount) : 3;
	if (!Number.isInteger(trialCount) || trialCount < 1) {
		throw new Error(`Invalid P2_TRIAL_COUNT: "${rawCount}". Must be a positive integer.`);
	}

	const rawFirst = env.P2_FIRST_VARIANT?.trim();
	if (rawFirst && rawFirst !== "before" && rawFirst !== "after") {
		throw new Error(`Invalid P2_FIRST_VARIANT: "${rawFirst}". Must be "before" or "after".`);
	}

	const trials = [];
	for (let i = 0; i < trialCount; i++) {
		const trialNum = trialStart + i;
		const startWithBefore = rawFirst
			? (i % 2 === 0 ? rawFirst === "before" : rawFirst === "after")
			: (trialNum % 2 === 1);
		const variants = startWithBefore ? ["before", "after"] : ["after", "before"];
		trials.push([trialNum, variants]);
	}

	const label = `interleaved ${trials.map(([n, vs]) => `t${n}:${vs.map((v) => (v === "before" ? "A" : "B")).join("")}`).join("/")}`;
	return { workloads, trials, label };
}

export function isInsidePath(candidate, parent) {
	const rel = relative(resolve(parent), resolve(candidate));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function canonicalizePath(targetPath) {
	let current = resolve(targetPath);
	const trailing = [];
	const seenSymlinks = new Set();

	while (true) {
		try {
			const stat = lstatSync(current);
			if (stat.isSymbolicLink()) {
				if (seenSymlinks.has(current)) {
					throw new Error(`Symlink loop detected while resolving output directory: ${targetPath}`);
				}
				seenSymlinks.add(current);
				const linkTarget = readlinkSync(current);
				current = resolve(dirname(current), linkTarget);
				continue;
			}
			const realCurrent = realpathSync(current);
			return trailing.length > 0 ? resolve(realCurrent, ...trailing) : realCurrent;
		} catch (err) {
			if (err && err.code === "ENOENT") {
				const parent = dirname(current);
				if (parent === current) {
					return trailing.length > 0 ? resolve(current, ...trailing) : current;
				}
				trailing.unshift(basename(current));
				current = parent;
				continue;
			}
			throw err;
		}
	}
}

export function assertSafeOutputDir(outputDir, committedEvidenceRoot, repoRoot = null) {
	const resolvedOut = resolve(outputDir);
	const canonicalOut = canonicalizePath(resolvedOut);
	const checks = [{ root: committedEvidenceRoot, label: "committed evidence directory" }];
	if (repoRoot) {
		checks.push({ root: repoRoot, label: "repository" });
	}
	for (const { root, label } of checks) {
		if (!root) continue;
		const canonicalRoot = canonicalizePath(root);
		if (isInsidePath(canonicalOut, canonicalRoot)) {
			throw new Error(
				`Refusing to write benchmark output inside ${label}: ${resolvedOut} (resolved: ${canonicalOut}, protected: ${canonicalRoot}). Set P2_OUTPUT_DIR to a fresh directory outside ${canonicalRoot}.`,
			);
		}
	}
	if (existsSync(resolvedOut)) {
		const entries = readdirSync(resolvedOut);
		if (entries.length > 0) {
			throw new Error(
				`Refusing to overwrite non-empty output directory: ${resolvedOut}. Choose a new P2_OUTPUT_DIR or leave it unset to create a fresh temp directory.`,
			);
		}
	}
	return resolvedOut;
}

export function resolveOutputDir({
	env = process.env,
	committedEvidenceRoot,
	repoRoot = null,
	createTempDir = () => mkdtempSync(join(tmpdir(), "p2-bench-out-")),
}) {
	const configured = env.P2_OUTPUT_DIR?.trim();
	const outputDir = configured ? resolve(configured) : createTempDir();
	return assertSafeOutputDir(outputDir, committedEvidenceRoot, repoRoot);
}

export function detectGitDirty(repoDir, exec = execFileSync) {
	return String(exec("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" })).trim().length > 0;
}

export async function runWithPrivateHc({ env, startHc = startPrivateHc, stopHc = stopPrivateHc }, fn) {
	startHc(env);
	try {
		return await fn();
	} finally {
		stopHc(env);
	}
}

export function hasJsonlFiles(dir) {
	return existsSync(dir) && globSync("**/*.jsonl", { cwd: dir }).length > 0;
}

export function finalizeBenchmarkOutput({
	outputDir,
	metadata,
	redactScriptPath,
	skipRedact = false,
	scratchRoot = null,
	hasJsonl = hasJsonlFiles,
	runRedact = runRedaction,
	writeFile = writeFileSync,
	rm = rmSync,
}) {
	let redacted = false;
	let redactionError = null;
	let redactionSkippedReason = null;
	if (!skipRedact) {
		if (!hasJsonl(outputDir)) {
			redactionSkippedReason = "no JSONL evidence files found";
		} else {
			try {
				const res = runRedact({ scriptPath: redactScriptPath, outputDir, skip: false });
				redacted = Boolean(res?.ran);
			} catch (err) {
				redactionError = err instanceof Error ? err.message : String(err);
				console.error(`Redaction failed for ${outputDir}: ${redactionError}`);
			}
		}
	}
	const finalMetadata = {
		...metadata,
		redacted,
		...(redactionSkippedReason ? { redaction_skipped_reason: redactionSkippedReason } : {}),
		...(redactionError ? { redaction_error: redactionError } : {}),
	};
	writeFile(join(outputDir, "metadata.json"), JSON.stringify(finalMetadata, null, 2));
	if (scratchRoot) {
		rm(scratchRoot, { recursive: true, force: true });
	}
	return { finalMetadata, redactionError };
}

export function resolveBeforeDir({ env = process.env, afterDir, scratchRoot, beforeRef = DEFAULT_BEFORE_REF, exec = execFileSync }) {
	const configured = env.P2_BEFORE_DIR?.trim();
	if (configured) {
		const resolved = resolve(configured);
		if (!existsSync(resolved)) {
			throw new Error(`P2_BEFORE_DIR does not exist: ${resolved}`);
		}
		return { dir: resolved, extracted: false };
	}
	const archiveDir = join(scratchRoot, "before-ext");
	mkdirSync(archiveDir, { recursive: true });
	const tarBuf = exec("git", ["-C", afterDir, "archive", "--format=tar", beforeRef], { maxBuffer: 64 * 1024 * 1024 });
	exec("tar", ["-xf", "-", "-C", archiveDir], { input: tarBuf, stdio: ["pipe", "pipe", "pipe"] });
	return { dir: archiveDir, extracted: true };
}

export function clonePinnedSubRepo({ srcRepo, destDir, expectedSha = DEFAULT_SUB_REPO_SHA, exec = execFileSync }) {
	exec("git", ["clone", "--local", "--no-hardlinks", srcRepo, destDir], { stdio: "pipe" });
	exec("git", ["-C", destDir, "checkout", "--detach", expectedSha], { stdio: "pipe" });
	const actualSha = String(exec("git", ["-C", destDir, "rev-parse", "HEAD"], { encoding: "utf8" })).trim();
	if (actualSha !== expectedSha) {
		throw new Error(`Substitute repo checkout mismatch: expected ${expectedSha}, got ${actualSha}`);
	}
	return actualSha;
}

export function runRedaction({ scriptPath, outputDir, skip = false, exec = execFileSync }) {
	if (skip) return { ran: false, skipped: true };
	exec("python3", [scriptPath, outputDir], { stdio: "inherit" });
	return { ran: true, skipped: false };
}

function makeCleanEnv(extra = {}, hcSocket, hcSession) {
	const env = { ...process.env, ...extra };
	for (const k of ["HC_TERMINAL_ID", "HC_TERMINAL_SOCKET", "HC_SCOPE", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_SOCKET_PATH", "PI_BOOTSTRAP_HOST"]) {
		delete env[k];
	}
	env.HC_SOCKET = hcSocket;
	env.HC_SESSION = hcSession;
	return env;
}

export async function withScratchDir({
	create = () => mkdtempSync(join(tmpdir(), "p2b-")),
	remove = (dir) => rmSync(dir, { recursive: true, force: true }),
} = {}, fn) {
	const root = create();
	try {
		return await fn(root);
	} finally {
		remove(root);
	}
}

export function terminateChild(proc, { initialSignal = "SIGTERM", graceMs = 1500 } = {}) {
	const isAlive = () => proc && proc.exitCode === null && proc.signalCode === null;
	if (!isAlive()) return Promise.resolve();
	return new Promise((resolveDone) => {
		let done = false;
		let graceTimer = null;
		const finish = () => {
			if (done) return;
			done = true;
			if (graceTimer) clearTimeout(graceTimer);
			proc.off("exit", finish);
			resolveDone();
		};
		proc.once("exit", finish);
		try {
			proc.kill(initialSignal);
		} catch {
			finish();
			return;
		}
		graceTimer = setTimeout(() => {
			if (isAlive()) {
				try {
					proc.kill("SIGKILL");
				} catch {
					finish();
				}
			}
		}, graceMs);
	});
}

export function superviseChild(proc, {
	timeoutMs = 0,
	signal = null,
	killGraceMs = 1500,
	timeoutMessage = () => "Child process timed out",
	formatExitError = (code, exitSignal) => `Child exited ${code}${exitSignal ? ` (signal ${exitSignal})` : ""}`,
	getResult = () => undefined,
	onStart = null,
} = {}) {
	return new Promise((resolvePromise, rejectPromise) => {
		let settled = false;
		let terminating = false;
		let terminationReason = null;
		let timeoutTimer = null;

		const isAlive = () => proc.exitCode === null && proc.signalCode === null;

		const cleanup = () => {
			if (timeoutTimer) clearTimeout(timeoutTimer);
			timeoutTimer = null;
			signal?.removeEventListener("abort", onAbort);
			proc.off("exit", onExit);
			proc.off("error", onError);
		};

		const settle = (fn, value) => {
			if (settled) return;
			settled = true;
			cleanup();
			fn(value);
		};

		const beginTermination = (reason, initialSignal = "SIGTERM") => {
			if (terminating) return;
			terminating = true;
			terminationReason = reason;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			timeoutTimer = null;
			if (!isAlive()) {
				settle(rejectPromise, reason);
				return;
			}
			terminateChild(proc, { initialSignal, graceMs: killGraceMs }).then(() => {
				settle(rejectPromise, terminationReason);
			});
		};

		const onAbort = () => {
			beginTermination(signal?.reason ?? new Error("Aborted"), "SIGTERM");
		};

		const onExit = (code, exitSignal) => {
			if (terminating) {
				settle(rejectPromise, terminationReason);
				return;
			}
			if (code !== 0 && code !== null) {
				settle(rejectPromise, new Error(formatExitError(code, exitSignal)));
				return;
			}
			settle(resolvePromise, getResult());
		};

		const onError = (err) => {
			settle(rejectPromise, err);
		};

		proc.once("exit", onExit);
		proc.once("error", onError);

		if (signal?.aborted) {
			beginTermination(signal.reason ?? new Error("Aborted"), "SIGTERM");
			return;
		}
		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}
		if (timeoutMs > 0) {
			timeoutTimer = setTimeout(() => {
				beginTermination(new Error(timeoutMessage()), "SIGKILL");
			}, timeoutMs);
		}

		try {
			onStart?.({
				resolve: () => settle(resolvePromise, getResult()),
				reject: (err) => beginTermination(err, "SIGTERM"),
			});
		} catch (err) {
			beginTermination(err, "SIGTERM");
		}
	});
}

export function startPrivateHc(env, { exec = execFileSync, stopHc = stopPrivateHc } = {}) {
	exec("hc", ["server", "start", "--json"], { env, stdio: "pipe" });
	try {
		return JSON.parse(exec("hc", ["server", "status", "--json"], { env, encoding: "utf8" }));
	} catch (err) {
		stopHc(env);
		throw err;
	}
}

function stopPrivateHc(env) {
	try {
		execFileSync("hc", ["server", "stop", "--json"], { env, stdio: "pipe", timeout: 15000 });
	} catch (err) {
		console.error("Failed stopping private hc core:", err.message);
	}
}

function setupIsolatedAgent(baseDir, realAgentDir, captureExtSrc, withCaptureExt = false) {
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
		const src = join(realAgentDir, f);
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
	const useCapture = Boolean(withCaptureExt && captureExtSrc && existsSync(captureExtSrc));
	if (useCapture) {
		cpSync(captureExtSrc, join(extDir, "capture-sysprompt.ts"));
	}
	writeFileSync(join(agentsDir, "loop-scout.md"), `---
name: loop-scout
description: Read-only review-loop benchmark scout
model: openai/gpt-6.1-terra
thinking: low
tools: read, grep, find, ls, bash${useCapture ? "\nextensions: capture-sysprompt.ts" : ""}
skills: 
---
You are Scout. Follow the assigned task strictly and concisely.
`);
	return { homeDir, agentDir, stateDir, comsDir, factoryDir, captureDir };
}

function buildRequest(workload, trialNum, variant, repoDir) {
	const trialId = `p2b-${variant}-${trialNum}-${workload}`;
	const base = {
		topology: "graph",
		task: "Read-only token benchmark",
		goal: "Return short exact answers for a matched token trial.",
		constraints: ["Do not edit project files."],
		project_cwd: repoDir,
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

function modelDispatchedPrompt(trialNum, variant, repoDir) {
	const trialId = `p2b-${variant}-${trialNum}-md-graph`;
	return [
		`Run a read-only parallel-read graph in ${repoDir} using bootstrap_generate:`,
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

async function main() {
	const REAL_HOME = homedir();
	const REAL_AGENT_DIR = join(REAL_HOME, ".pi", "agent");
	const AFTER_DIR = process.cwd();
	const SUB_REPO_SRC = process.env.P2_BENCH_REPO ?? "/home/deplague/.pi/agent/extensions";
	const SUB_REPO_SHA = process.env.P2_BENCH_REPO_SHA ?? DEFAULT_SUB_REPO_SHA;
	const BEFORE_REF = process.env.P2_BEFORE_REF ?? DEFAULT_BEFORE_REF;
	const CAPTURE_EXT_SRC = process.env.P2_CAPTURE_EXT ?? null;
	const SKIP_REDACT = process.env.P2_SKIP_REDACT === "1";
	const rawGrace = Number(process.env.P2_KILL_GRACE_MS);
	const KILL_GRACE_MS = Number.isFinite(rawGrace) && rawGrace > 0 ? rawGrace : 1500;
	const COMMITTED_EVIDENCE_ROOT = join(AFTER_DIR, "docs", "token-benchmark", "evidence", "token-efficiency-p2");
	const REDACT_SCRIPT = join(AFTER_DIR, "docs", "token-benchmark", "redact-evidence.py");

	const { workloads, trials: schedule, label: scheduleLabel } = resolveSchedule(process.env);
	const outputDir = resolveOutputDir({ env: process.env, committedEvidenceRoot: COMMITTED_EVIDENCE_ROOT, repoRoot: AFTER_DIR });
	mkdirSync(outputDir, { recursive: true });

	const shutdownController = new AbortController();
	let interruptedSignal = null;
	const onSignal = (sig) => {
		if (interruptedSignal) return;
		interruptedSignal = sig;
		console.error(`Received ${sig}; stopping active child/hc servers, redacting copied evidence, and cleaning scratch directory...`);
		shutdownController.abort(new Error(`Interrupted by ${sig}`));
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
	await withScratchDir({}, async (ROOT) => {
	const REPO_DIR = join(ROOT, "repo");
	const { dir: BEFORE_DIR, extracted: extractedBefore } = resolveBeforeDir({
		env: process.env,
		afterDir: AFTER_DIR,
		scratchRoot: ROOT,
		beforeRef: BEFORE_REF,
	});

	const subRepoSha = clonePinnedSubRepo({ srcRepo: SUB_REPO_SRC, destDir: REPO_DIR, expectedSha: SUB_REPO_SHA });
	const beforeSha = execFileSync("git", ["-C", AFTER_DIR, "rev-parse", BEFORE_REF], { encoding: "utf8" }).trim();
	const afterSha = execFileSync("git", ["-C", AFTER_DIR, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	const afterDirty = detectGitDirty(AFTER_DIR);
	const piVersion = execFileSync("pi", ["--version"], { encoding: "utf8" }).trim();
	const hcVersion = execFileSync("hc", ["--version"], { encoding: "utf8" }).trim();

	console.log(`Output directory (non-destructive): ${outputDir}`);
	console.log(`Schedule: ${scheduleLabel} | workloads: ${workloads.join(", ")}`);
	console.log(`BEFORE dir: ${BEFORE_DIR} (${extractedBefore ? `extracted ${BEFORE_REF}` : "P2_BEFORE_DIR"})`);
	console.log(`Substitute repo pinned at: ${subRepoSha}`);
	if (SKIP_REDACT) {
		console.warn("WARNING: P2_SKIP_REDACT=1 set; output transcripts will NOT be redacted.");
	}

	const cleanRepoSessions = () => rmSync(join(REPO_DIR, ".pi"), { recursive: true, force: true });

	async function runScriptedTrial(variant, workload, trialNum) {
		const extDir = variant === "before" ? BEFORE_DIR : AFTER_DIR;
		const trialRoot = join(ROOT, "trials", `${variant}-${workload}-${trialNum}`);
		cleanRepoSessions();
		const iso = setupIsolatedAgent(trialRoot, REAL_AGENT_DIR, CAPTURE_EXT_SRC, workload === "review-loop");
		const destDir = join(outputDir, variant, workload, `trial-${trialNum}`);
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
		const req = buildRequest(workload, trialNum, variant, REPO_DIR);
		const t0 = Date.now();
		const stdout = await runWithPrivateHc({ env }, async () => {
			if (shutdownController.signal.aborted) {
				throw shutdownController.signal.reason;
			}
			const p = spawn(process.execPath, ["--input-type=module", "-e", runnerCode, extDir, JSON.stringify(req)], { env, cwd: REPO_DIR, stdio: ["ignore", "pipe", "pipe"] });
			let out = "", err = "";
			p.stdout.on("data", (d) => (out += d.toString()));
			p.stderr.on("data", (d) => (err += d.toString()));
			return await superviseChild(p, {
				timeoutMs: 150000,
				signal: shutdownController.signal,
				killGraceMs: KILL_GRACE_MS,
				timeoutMessage: () => `Timeout in ${variant}/${workload}/t${trialNum}: ${err}`,
				formatExitError: (code) => `Exit ${code} in ${variant}/${workload}/t${trialNum}: ${err}\n${out}`,
				getResult: () => out.trim().split("\n").pop(),
			});
		});
		const summary = JSON.parse(stdout);
		summary.elapsed_ms = Date.now() - t0;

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
		const iso = setupIsolatedAgent(trialRoot, REAL_AGENT_DIR, CAPTURE_EXT_SRC, false);
		const destDir = join(outputDir, variant, "model-dispatched", `trial-${trialNum}`);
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
		const parentSessionDir = join(trialRoot, "parent-sessions");
		mkdirSync(parentSessionDir, { recursive: true });
		const prompt = modelDispatchedPrompt(trialNum, variant, REPO_DIR);
		const start = new Date().toISOString();
		const t0 = Date.now();
		let lastText = "";

		await runWithPrivateHc({ env }, async () => {
			if (shutdownController.signal.aborted) {
				throw shutdownController.signal.reason;
			}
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
			try {
				await superviseChild(proc, {
					timeoutMs: 180000,
					signal: shutdownController.signal,
					killGraceMs: KILL_GRACE_MS,
					timeoutMessage: () => `Parent timeout ${variant}/md/t${trialNum}: ${stderr}`,
					formatExitError: (code) => `Parent exited ${code}: ${stderr}`,
					onStart: ({ resolve: done }) => {
						rl.on("line", (line) => {
							try {
								const msg = JSON.parse(line);
								if (msg.type === "message_end" && msg.message?.role === "assistant") {
									const txt = (msg.message.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
									if (txt) lastText = txt;
								}
								if (msg.type === "agent_end") {
									done();
								}
							} catch {}
						});
						proc.stdin.write(JSON.stringify({ id: "md-1", type: "prompt", message: prompt }) + "\n");
					},
				});
				if (!shutdownController.signal.aborted) {
					await new Promise((r) => setTimeout(r, 1500));
				}
			} finally {
				rl.close();
				await terminateChild(proc, { initialSignal: "SIGTERM", graceMs: KILL_GRACE_MS });
			}
		});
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

	let primaryError = null;
	let finalized = null;
	const runs = [];
	try {
		for (const workload of workloads) {
			for (const [trialNum, variants] of schedule) {
				for (const variant of variants) {
					if (shutdownController.signal.aborted) {
						throw shutdownController.signal.reason;
					}
					if (workload === "model-dispatched") {
						runs.push(await runModelDispatchedTrial(variant, trialNum));
					} else {
						runs.push(await runScriptedTrial(variant, workload, trialNum));
					}
				}
			}
		}
	} catch (err) {
		primaryError = err;
		if (!interruptedSignal) {
			throw err;
		}
	} finally {
		finalized = finalizeBenchmarkOutput({
			outputDir,
			metadata: {
				generated_at: new Date().toISOString(),
				substitute_repo: SUB_REPO_SRC,
				substitute_repo_sha: subRepoSha,
				before_ref: BEFORE_REF,
				before_sha: beforeSha,
				after_sha: afterSha,
				after_dirty: afterDirty,
				pi_version: piVersion,
				hc_version: hcVersion,
				node_version: process.version,
				model: "openai/gpt-6.1-terra",
				thinking: "low",
				workloads,
				schedule: scheduleLabel,
				...(interruptedSignal ? { interrupted_by: interruptedSignal } : {}),
				runs,
			},
			redactScriptPath: REDACT_SCRIPT,
			skipRedact: SKIP_REDACT,
			scratchRoot: null,
		});
		if (!primaryError && finalized.redactionError) {
			throw new Error(`Redaction failed: ${finalized.redactionError}`);
		}
	}

	if (interruptedSignal) {
		process.exitCode = interruptedSignal === "SIGINT" ? 130 : 143;
		return;
	}
	console.log(`Done. Redacted=${finalized.finalMetadata.redacted}. Evidence saved to: ${outputDir}`);
	});
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	await main();
}
