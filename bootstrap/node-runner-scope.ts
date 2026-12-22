import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import { delay, killProcessGroup, processGroupAlive, type CommandProcessGroupRecord } from "./session-store.ts";

const exec = promisify(execFile);
const cgroupRoot = "/sys/fs/cgroup";
export const delegateExecutionMarker = "BOOTSTRAP_EXECUTION_MARKER";

/** Attach the blocked exec gate, not the runner, before the harness can fork. */
export async function attachExecutionScope(pid: number): Promise<string | undefined> {
	if (process.platform !== "linux") return;
	const unit = `bootstrap-${randomUUID()}.scope`;
	try {
		await exec("busctl", ["--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
			"org.freedesktop.systemd1.Manager", "StartTransientUnit", "ssa(sv)a(sa(sv))", unit, "fail",
			"1", "PIDs", "au", "1", String(pid), "0"], { timeout: 1000 });
		const deadline = Date.now() + 1000;
		do {
			const scope = readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find(line => line.startsWith("0::"))?.slice(3);
			if (scope && basename(scope) === unit) return scope;
			await delay(15);
		} while (Date.now() < deadline);
	} catch { /* system scope unavailable; the gate has not run the harness yet */ }
}

export interface ScopeFs {
	readFileSync: (path: string, encoding?: BufferEncoding) => string | Buffer;
	statSync: (path: string) => unknown;
}

const defaultScopeFs: ScopeFs = { readFileSync, statSync };

/** populated covers nested groups, not just the original process group. */
function scopeState(scope: string, fs: ScopeFs = defaultScopeFs): "empty" | "live" | "unknown" {
	try {
		fs.readFileSync(`${cgroupRoot}/cgroup.controllers`);
	} catch { return "unknown"; }
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const events = String(fs.readFileSync(`${cgroupRoot}${scope}/cgroup.events`, "utf8"));
			if (/^populated 0$/m.test(events)) return "empty";
			if (/^populated 1$/m.test(events)) return "live";
			return "unknown";
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// A cgroup that was positively attached cannot be removed while populated;
			// cgroupfs may report ENODEV instead of ENOENT when teardown races with open/read.
			if (code !== "ENOENT" && code !== "ENODEV") return "unknown";
			try {
				fs.statSync(`${cgroupRoot}${scope}`);
			} catch (statError) {
				return (statError as NodeJS.ErrnoException).code === "ENOENT" ? "empty" : "unknown";
			}
			// Scope directory still exists right as cgroup.events failed; re-read briefly.
		}
	}
	return "unknown";
}

function scanDelegateDescendants(marker: string): "empty" | "live" | "unknown" {
	const uid = process.getuid?.();
	if (process.platform !== "linux" || uid === undefined) return "unknown";
	const needle = Buffer.from(`\0${delegateExecutionMarker}=${marker}\0`);
	let unreadable = false;
	try {
		for (const pid of readdirSync("/proc")) {
			if (!/^\d+$/.test(pid)) continue;
			try {
				if (statSync(`/proc/${pid}`).uid !== uid) continue;
				const env = readFileSync(`/proc/${pid}/environ`);
				if (Buffer.concat([Buffer.from([0]), env]).includes(needle)) return "live";
			} catch (error) {
				if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) unreadable = true;
			}
		}
	} catch { return "unknown"; }
	return unreadable ? "unknown" : "empty";
}

export function executionState(handle: CommandProcessGroupRecord, scopeFs?: ScopeFs): "empty" | "live" | "unknown" {
	if (handle.scope) return scopeState(handle.scope, scopeFs);
	if (processGroupAlive(handle.pgid, handle.start_time)) return "live";
	if (handle.launch_mode !== "headless_process") return "empty";
	return handle.descendant_marker ? scanDelegateDescendants(handle.descendant_marker) : "unknown";
}

export async function stopExecution(handle: CommandProcessGroupRecord, graceMs: number, killGroup = killProcessGroup): Promise<boolean> {
	if (!handle.scope) {
		const killed = !processGroupAlive(handle.pgid, handle.start_time) || await killGroup(handle.pgid, graceMs, handle.start_time);
		return killed && executionState(handle) === "empty";
	}
	const scope = handle.scope;
	const signal = async (name: string) => {
		try { await exec("systemctl", ["--user", "kill", "--kill-whom=all", `--signal=${name}`, basename(scope)], { timeout: 1000 }); }
		catch { /* only the cgroup proves that the signal took effect */ }
	};
	const wait = async (ms: number) => {
		const deadline = Date.now() + ms;
		while (scopeState(scope) === "live" && Date.now() < deadline) await delay(25);
		return scopeState(scope) === "empty";
	};
	if (scopeState(scope) === "empty") return true;
	if (graceMs > 0) {
		await signal("SIGTERM");
		if (await wait(graceMs)) return true;
	}
	await signal("SIGKILL");
	return wait(1000);
}
