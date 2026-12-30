#!/usr/bin/env node
/**
 * Executable fake `hc` (herdr-core) binary for end-to-end daemon/CLI tests.
 * Persists terminal registry state in FAKE_HC_STATE_DIR, launches node scripts
 * as detached background processes, and answers HcHost's JSON CLI contract:
 *   server status, run, get, ls, kill, rm, send
 */
import { spawn } from "node:child_process";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE_DIR = process.env.FAKE_HC_STATE_DIR || join(tmpdir(), "fake-hc-state");
const TERMINALS_DIR = join(STATE_DIR, "terminals");
const LOGS_DIR = join(STATE_DIR, "logs");
const META_PATH = join(STATE_DIR, "meta.json");
const LOCK_PATH = join(STATE_DIR, ".lock");
const CALLS_PATH = join(STATE_DIR, "calls.jsonl");
const SENT_PATH = join(STATE_DIR, "sent.jsonl");

const NAME_PATTERN = /^[a-z0-9_-]{1,32}$/;

function ensureDirs() {
	mkdirSync(TERMINALS_DIR, { recursive: true });
	mkdirSync(LOGS_DIR, { recursive: true });
}

function sleepMs(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(fn) {
	ensureDirs();
	const deadline = Date.now() + 10_000;
	let fd;
	while (fd === undefined) {
		try {
			fd = openSync(LOCK_PATH, "wx");
			writeFileSync(fd, String(process.pid), "utf8");
			closeSync(fd);
		} catch (err) {
			if (err && err.code === "EEXIST") {
				try {
					const st = statSync(LOCK_PATH);
					if (Date.now() - st.mtimeMs > 5_000) {
						unlinkSync(LOCK_PATH);
						continue;
					}
				} catch {
					continue;
				}
				if (Date.now() >= deadline) {
					throw new Error(`fake-hc lock timed out at ${LOCK_PATH}`);
				}
				sleepMs(10);
				continue;
			}
			throw err;
		}
	}
	try {
		return fn();
	} finally {
		try { unlinkSync(LOCK_PATH); } catch { /* already gone */ }
	}
}

function atomicWriteJson(path, value) {
	const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
	writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
	renameSync(tmp, path);
}

function terminalPath(address) {
	return join(TERMINALS_DIR, `${address}.json`);
}

function readJsonOrNull(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
	} catch (err) {
		if (err && err.code === "EPERM") return true;
		return false;
	}
	// Treat zombie processes as exited so finished launchers report promptly.
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeIdx = stat.lastIndexOf(")");
		if (closeIdx !== -1) {
			const state = stat.slice(closeIdx + 2).trimStart()[0];
			if (state === "Z" || state === "X" || state === "x") return false;
		}
	} catch { /* non-procfs or exited */ }
	return true;
}

function refreshTerminalState(term) {
	if (!term || term.state !== "live") return term;
	const checkPid = Number.isInteger(term.wrapper_pid) ? term.wrapper_pid : term.pid;
	if (Number.isInteger(checkPid) && !isPidAlive(checkPid)) {
		const updated = {
			...term,
			state: "finished",
			exit_code: term.exit_code ?? 0,
			finished_ms: term.finished_ms ?? Date.now(),
		};
		atomicWriteJson(terminalPath(term.address), updated);
		return updated;
	}
	return term;
}

function loadAllTerminals() {
	ensureDirs();
	const out = [];
	for (const entry of readdirSync(TERMINALS_DIR)) {
		if (!entry.endsWith(".json")) continue;
		const term = readJsonOrNull(join(TERMINALS_DIR, entry));
		if (term && typeof term.address === "string") {
			out.push(refreshTerminalState(term));
		}
	}
	return out;
}

function findTerminal(target) {
	const direct = readJsonOrNull(terminalPath(target));
	if (direct && direct.address === target) return refreshTerminalState(direct);
	const all = loadAllTerminals().filter(t => t.name === target);
	return all.find(t => t.state === "live") ?? all[0] ?? null;
}

function hcError(code, kind, message, hint) {
	process.stderr.write(`${JSON.stringify({ error: { kind, message, ...(hint ? { hint } : {}) } })}\n`);
	process.exit(code);
}

function nextSeq() {
	const meta = readJsonOrNull(META_PATH) || { seq: 0, started_ms: Date.now() };
	meta.seq = (meta.seq || 0) + 1;
	atomicWriteJson(META_PATH, meta);
	return meta.seq;
}

function recordCall(args) {
	try {
		ensureDirs();
		appendFileSync(CALLS_PATH, `${JSON.stringify({ ts: new Date().toISOString(), args })}\n`, "utf8");
	} catch { /* best effort diagnostic log */ }
}

function runWrapperMode(argv) {
	// Internal mode: --__wrapper <address> -- <cmd> [args...]
	const address = argv[1];
	const sepIdx = argv.indexOf("--");
	const cmd = argv.slice(sepIdx + 1);
	if (!address || cmd.length === 0) process.exit(2);
	const logPath = join(LOGS_DIR, `${address}.log`);
	const logFd = openSync(logPath, "a");
	const child = spawn(cmd[0], cmd.slice(1), {
		cwd: process.cwd(),
		env: process.env,
		stdio: ["ignore", logFd, logFd],
	});
	closeSync(logFd);

	withLock(() => {
		const path = terminalPath(address);
		const cur = readJsonOrNull(path);
		if (cur) {
			atomicWriteJson(path, { ...cur, pid: child.pid ?? null });
		}
	});

	const forward = sig => {
		try { child.kill(sig); } catch { /* already gone */ }
	};
	process.on("SIGTERM", () => forward("SIGTERM"));
	process.on("SIGINT", () => forward("SIGINT"));

	const finish = (exitCode) => {
		withLock(() => {
			const path = terminalPath(address);
			const cur = readJsonOrNull(path);
			if (cur) {
				atomicWriteJson(path, {
					...cur,
					state: "finished",
					exit_code: exitCode,
					finished_ms: cur.finished_ms ?? Date.now(),
				});
			}
		});
		process.exit(0);
	};
	child.once("error", () => finish(127));
	child.once("exit", (code, signal) => {
		if (typeof code === "number") finish(code);
		else finish(signal === "SIGTERM" ? 143 : signal === "SIGKILL" ? 137 : 1);
	});
}

function killPidBestEffort(pid, signal) {
	if (!Number.isInteger(pid) || pid <= 0) return;
	try {
		process.kill(-pid, signal);
	} catch {
		try { process.kill(pid, signal); } catch { /* already gone */ }
	}
}

function main() {
	const args = process.argv.slice(2);
	if (args[0] === "--__wrapper") {
		runWrapperMode(args);
		return;
	}

	recordCall(args);

	if (args[0] === "server" && args[1] === "status") {
		if (process.env.FAKE_HC_SERVER_DOWN === "1") {
			hcError(1, "unavailable", "herdr-core is not running", "run hc server start");
		}
		const all = loadAllTerminals();
		const meta = readJsonOrNull(META_PATH) || { seq: 0, started_ms: Date.now() };
		process.stdout.write(`${JSON.stringify({
			core: { id: "fake-hc-core", name: "fake-host" },
			version: "0.1.25",
			pid: process.pid,
			uptime_ms: Math.max(1, Date.now() - (meta.started_ms || Date.now())),
			holders: [],
			live: all.filter(t => t.state === "live").length,
			finished: all.filter(t => t.state === "finished").length,
		})}\n`);
		return;
	}

	if (args[0] === "get") {
		const target = args.find((arg, idx) => idx > 0 && !arg.startsWith("-"));
		if (!target) hcError(7, "needs_target", "missing terminal target");
		const found = withLock(() => findTerminal(target));
		if (!found) hcError(3, "not_found", `terminal ${target} not found`);
		process.stdout.write(`${JSON.stringify(found)}\n`);
		return;
	}

	if (args[0] === "ls") {
		const includeAll = args.includes("--all");
		const requiredLabels = [];
		for (let i = 1; i < args.length; i++) {
			if (args[i] === "--label" && args[i + 1] !== undefined) {
				const kv = args[++i];
				const eq = kv.indexOf("=");
				if (eq !== -1) requiredLabels.push([kv.slice(0, eq), kv.slice(eq + 1)]);
			}
		}
		const payload = withLock(() => {
			const all = loadAllTerminals();
			const hidden_finished = includeAll ? 0 : all.filter(t => t.state === "finished").length;
			const terminals = all.filter(t => {
				if (!includeAll && t.state !== "live") return false;
				return requiredLabels.every(([k, v]) => t.labels && t.labels[k] === v);
			});
			return { terminals, hidden_finished, machines: [] };
		});
		process.stdout.write(`${JSON.stringify(payload)}\n`);
		return;
	}

	if (args[0] === "run") {
		let name = null;
		let cwd = process.cwd();
		let noParent = false;
		let noNotify = false;
		const labels = {};
		const argv = [];
		let pastOptions = false;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i];
			if (pastOptions) {
				argv.push(arg);
				continue;
			}
			if (arg === "--") {
				pastOptions = true;
				continue;
			}
			if (arg === "--json" || arg === "--bg") continue;
			if (arg === "--no-parent") { noParent = true; continue; }
			if (arg === "--no-notify") { noNotify = true; continue; }
			if (arg === "--name" && args[i + 1] !== undefined) { name = args[++i]; continue; }
			if (arg === "--cwd" && args[i + 1] !== undefined) { cwd = args[++i]; continue; }
			if (arg === "--label" && args[i + 1] !== undefined) {
				const kv = args[++i];
				const eq = kv.indexOf("=");
				if (eq === -1) hcError(1, "invalid_params", `invalid label ${kv}`);
				labels[kv.slice(0, eq)] = kv.slice(eq + 1);
				continue;
			}
			if (arg.startsWith("-")) {
				hcError(1, "invalid_params", `unexpected option ${arg}`);
			}
			pastOptions = true;
			argv.push(arg);
		}
		if (argv.length === 0) hcError(1, "invalid_params", "missing command to run");
		if (name !== null && !NAME_PATTERN.test(name)) {
			hcError(1, "invalid_params", `invalid terminal name ${JSON.stringify(name)}`);
		}

		const created = withLock(() => {
			const all = loadAllTerminals();
			if (name !== null) {
				const liveDup = all.find(t => t.state === "live" && t.name === name);
				if (liveDup) {
					return { error: `live terminal name "${name}" is already taken (${liveDup.address})` };
				}
			}
			const seq = nextSeq();
			const address = `t${seq}`;
			const childEnv = {
				...process.env,
				FAKE_HC_STATE_DIR: STATE_DIR,
				HC_TERMINAL_ID: address,
			};
			const wrapper = spawn(
				process.execPath,
				[process.argv[1], "--__wrapper", address, "--", ...argv],
				{
					cwd,
					env: childEnv,
					detached: true,
					stdio: "ignore",
				},
			);
			wrapper.unref();

			const terminal = {
				address,
				name,
				cwd,
				argv,
				labels,
				state: "live",
				parent: noParent ? null : (process.env.HC_TERMINAL_ID || null),
				notify: !noNotify,
				pid: null,
				wrapper_pid: wrapper.pid ?? null,
				exit_code: null,
				created_ms: Date.now(),
				finished_ms: null,
				screen: "exact",
				cols: 200,
				rows: 120,
			};
			atomicWriteJson(terminalPath(address), terminal);
			return { terminal };
		});

		if (created.error) hcError(1, "name_taken", created.error);
		process.stdout.write(`${JSON.stringify(created.terminal)}\n`);
		return;
	}

	if (args[0] === "kill") {
		const target = args.find((arg, idx) => idx > 0 && !arg.startsWith("-"));
		if (!target) hcError(7, "needs_target", "missing terminal target");
		const result = withLock(() => {
			const found = findTerminal(target);
			if (!found) return null;
			if (found.state === "live") {
				killPidBestEffort(found.pid, "SIGTERM");
				killPidBestEffort(found.wrapper_pid, "SIGTERM");
			}
			const updated = {
				...found,
				state: "finished",
				exit_code: found.exit_code ?? 143,
				finished_ms: found.finished_ms ?? Date.now(),
			};
			atomicWriteJson(terminalPath(found.address), updated);
			return updated;
		});
		if (!result) hcError(3, "not_found", `terminal ${target} not found`);
		process.stdout.write(`${JSON.stringify(result)}\n`);
		return;
	}

	if (args[0] === "rm") {
		const target = args.find((arg, idx) => idx > 0 && !arg.startsWith("-"));
		if (!target) hcError(7, "needs_target", "missing terminal target");
		const outcome = withLock(() => {
			const found = findTerminal(target);
			if (!found) return { kind: "not_found" };
			if (found.state === "live") return { kind: "live", address: found.address };
			try { rmSync(terminalPath(found.address), { force: true }); } catch { /* ignore */ }
			return { kind: "removed", address: found.address };
		});
		if (outcome.kind === "not_found") hcError(3, "not_found", `terminal ${target} not found`);
		if (outcome.kind === "live") hcError(1, "live", `terminal ${outcome.address} is still live`);
		process.stdout.write(`${JSON.stringify({ removed: outcome.address })}\n`);
		return;
	}

	if (args[0] === "send") {
		let forced = false;
		let ifStatus;
		const positional = [];
		for (let i = 1; i < args.length; i++) {
			const arg = args[i];
			if (arg === "--json" || arg === "--wait") continue;
			if (arg === "--force") { forced = true; continue; }
			if (arg === "--if" && args[i + 1] !== undefined) { ifStatus = args[++i]; continue; }
			if (arg === "--timeout" && args[i + 1] !== undefined) { i++; continue; }
			if (arg.startsWith("-")) hcError(1, "invalid_params", `unexpected option ${arg}`);
			positional.push(arg);
		}
		const [target, text] = positional;
		if (!target) hcError(7, "needs_target", "missing terminal target");
		if (text === undefined) hcError(1, "invalid_params", "missing text");
		const outcome = withLock(() => {
			const found = findTerminal(target);
			if (!found) return { kind: "not_found" };
			if (found.state === "finished") return { kind: "finished", address: found.address };
			if (found.status === "blocked" && !forced) return { kind: "blocked", address: found.address };
			if (ifStatus !== undefined && found.status !== ifStatus) {
				return { kind: "status_mismatch", address: found.address, status: found.status ?? null };
			}
			const existing = existsSync(SENT_PATH)
				? readFileSync(SENT_PATH, "utf8").trim().split("\n").filter(Boolean).length
				: 0;
			const turn = existing + 1;
			appendFileSync(SENT_PATH, `${JSON.stringify({
				ts: new Date().toISOString(),
				address: found.address,
				text,
				forced,
				...(ifStatus !== undefined ? { ifStatus } : {}),
				turn,
			})}\n`, "utf8");
			return { kind: "ok", turn, status: found.status ?? null };
		});
		if (outcome.kind === "not_found") hcError(3, "not_found", `terminal ${target} not found`);
		if (outcome.kind === "finished") hcError(11, "finished", `terminal ${outcome.address} has finished`);
		if (outcome.kind === "blocked") hcError(9, "blocked", `terminal ${outcome.address} is blocked`);
		if (outcome.kind === "status_mismatch") {
			hcError(10, "status_mismatch", `terminal ${outcome.address} status is ${outcome.status}, expected ${ifStatus}`);
		}
		process.stdout.write(`${JSON.stringify({ turn: outcome.turn, started: true, status: outcome.status, wait: null })}\n`);
		return;
	}

	hcError(1, "invalid_params", `unexpected fake hc command: ${args.join(" ")}`);
}

main();
