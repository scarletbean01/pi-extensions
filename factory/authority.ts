import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sha256Hex, type StoredManager } from "../bootstrap/factory-records.ts";
import { errorMessage } from "../bootstrap/session-store.ts";

export interface SessionBinding {
	pi_session_id?: string;
	pi_session_file?: string;
}

export interface ManagerAuthority {
	readonly incarnation_id: string;
}

export interface AuthorityRecord {
	incarnation_id: string;
	secret_digest: string;
	pi_session_id: string | null;
	pi_session_file: string | null;
	pid: number;
	revoked: boolean;
}

const authorities = new WeakMap<ManagerAuthority, AuthorityRecord>();
const revokedIncarnations = new Set<string>();

export function processIncarnation(pid: number): { boot: string; start: string; state: string } {
	try {
		const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const afterCommand = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
		const state = afterCommand[0] ?? ""; // proc stat field 3 (state)
		const start = afterCommand[19]; // proc stat field 22 (starttime)
		if (!/^[0-9a-f-]{36}$/i.test(boot) || !/^\d+$/.test(start ?? "") || !state) throw new Error("invalid process incarnation evidence");
		return { boot, start, state };
	} catch (error) {
		throw new Error(`Cannot establish durable process incarnation identity for PID ${pid}; refusing management without boot and process-start evidence (${errorMessage(error)})`);
	}
}

function managerIncarnationId(pid: number): string {
	const identity = processIncarnation(pid);
	return `${randomUUID()}|${identity.boot}|${pid}|${identity.start}`;
}

export function priorManagerCanStillRun(manager: StoredManager): boolean {
	// A live Pi process may have replaced /new or /resume'd its session. Its old authority was
	// explicitly revoked by the extension lifecycle, so PID identity alone must not strand takeover.
	if (manager.pid === process.pid && revokedIncarnations.has(manager.incarnation_id)) return false;
	const parts = manager.incarnation_id.split("|");
	if (parts.length !== 4 || !/^[0-9a-f-]{36}$/i.test(parts[0]) || !/^[0-9a-f-]{36}$/i.test(parts[1]) || !/^\d+$/.test(parts[2]) || !/^\d+$/.test(parts[3])) throw new Error("Recorded manager incarnation identity is unavailable or damaged; refusing takeover");
	if (Number(parts[2]) !== manager.pid) throw new Error("Recorded manager incarnation PID does not match manager record; refusing takeover");
	const currentBoot = processIncarnation(process.pid).boot;
	if (parts[1] !== currentBoot) return false;
	try {
		const identity = processIncarnation(manager.pid);
		if (identity.start !== parts[3]) return false;
		if (identity.state === "Z" || identity.state === "X" || identity.state === "x") return false;
		return true;
	}
	catch (error) {
		if (/ENOENT|ESRCH/.test(errorMessage(error))) return false;
		throw error;
	}
}

export function createManagerAuthority(binding?: SessionBinding): ManagerAuthority {
	const incarnation_id = managerIncarnationId(process.pid);
	const secret = randomBytes(32).toString("hex");
	const handle: ManagerAuthority = Object.freeze({ incarnation_id });
	authorities.set(handle, {
		incarnation_id,
		secret_digest: sha256Hex(secret),
		pi_session_id: typeof binding?.pi_session_id === "string" && binding.pi_session_id.length > 0 ? binding.pi_session_id : null,
		pi_session_file: typeof binding?.pi_session_file === "string" && binding.pi_session_file.length > 0 ? binding.pi_session_file : null,
		pid: process.pid,
		revoked: false,
	});
	return handle;
}

export function revokeManagerAuthority(authority: ManagerAuthority | undefined): void {
	if (!authority) return;
	const record = authorities.get(authority);
	if (record) { record.revoked = true; revokedIncarnations.add(record.incarnation_id); }
}

export function requireAuthority(authority: unknown): AuthorityRecord {
	if (!authority || typeof authority !== "object") {
		throw new Error("Untrusted or missing managing session authority; explicitly resume management in an interactive Pi session");
	}
	const record = authorities.get(authority as ManagerAuthority);
	if (!record) {
		throw new Error("Untrusted managing session authority; authority cannot be forged or inherited from saved state");
	}
	if (record.revoked) {
		throw new Error("Managing session authority has been closed or replaced; explicitly resume management in the active session");
	}
	return record;
}

export function authorityMatches(row: StoredManager, record: AuthorityRecord): boolean {
	return (
		!record.revoked
		&& row.incarnation_id === record.incarnation_id
		&& row.authority_digest === record.secret_digest
		&& row.pi_session_id === record.pi_session_id
		&& row.pi_session_file === record.pi_session_file
		&& row.pid === record.pid
	);
}
