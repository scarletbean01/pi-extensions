/** Verification evidence (v3) with bounded byte-exact before/after working-tree snapshots and applicability evaluation. */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { VerificationSummary } from "./contracts.ts";
import { savedRecordError, type RecordCache } from "./record-cache.ts";
import { assertIdentityMatches, atomicJson, errorMessage, isRecord, readJson, type CompletionExpectation, type CompletionIdentity } from "./session-store.ts";
import {
	captureSnapshot,
	diffSnapshots,
	MAX_SNAPSHOT_HASH_CACHE_ENTRIES,
	type LegacySnapshotFileEntry,
	type RepoSnapshot,
	type SnapshotEntryKind,
	type SnapshotFileCacheEntry,
	type SnapshotFileEntry,
	type SnapshotOptions,
} from "./snapshot.ts";

const execFileAsync = promisify(execFile);

export const VERIFICATION_RECORD_VERSION = 3;
export const LEGACY_VERIFICATION_RECORD_VERSION = 2;
/** Legacy lane-v1 snapshot bounds retained for `snapshotScope` (legacy compatibility/tests only); lane snapshots v2 call `captureSnapshot` directly. */
export const MAX_SNAPSHOT_FILES = 5000;
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

export {
	diffSnapshots,
	MAX_SNAPSHOT_HASH_CACHE_ENTRIES,
	type LegacySnapshotFileEntry,
	type RepoSnapshot,
	type SnapshotEntryKind,
	type SnapshotFileCacheEntry,
	type SnapshotFileEntry,
	type SnapshotOptions,
};

export interface VerificationRecord {
	version: 2 | 3;
	check_id: string;
	name?: string;
	command?: string;
	result: "pass" | "fail" | "error";
	detail?: string;
	identity: CompletionIdentity;
	started_at: string;
	completed_at: string;
	scope_kind: "declared" | "conservative" | "unknown";
	scope?: string[];
	before_snapshot: RepoSnapshot;
	after_snapshot: RepoSnapshot;
	changed_during_check: string[];
}

export interface VerificationFile {
	version: 2 | 3;
	identity: CompletionIdentity;
	records: VerificationRecord[];
}

export type VerificationApplicability = "current" | "stale" | "unknown";

export interface VerificationEvaluation {
	check_id: string;
	result: "pass" | "fail" | "error";
	applicability: VerificationApplicability;
	attempt_id: string;
	completed_at: string;
	scope_kind: "declared" | "conservative" | "unknown";
	reason?: string;
	changed_paths?: string[];
	history_count: number;
}

export interface StartedVerificationCheck {
	check_id: string;
	started_at: string;
	scope_kind: "declared" | "conservative" | "unknown";
	scope?: string[];
	before_snapshot: RepoSnapshot;
}

export function verificationPath(sessionDir: string, instanceId: string): string {
	return join(sessionDir, `${instanceId}.verification.json`);
}

/**
 * Legacy-bounded `snapshotScope` wrapper (5,000 files / 64 MiB, legacy entry shape) kept for legacy-record
 * compatibility and tests. Verification v3 and lane snapshot v2 call `captureSnapshot` directly with scalable bounds.
 */
export function snapshotScope(
	projectCwd: string,
	scope?: string[],
	options?: SnapshotOptions,
): RepoSnapshot {
	const snap = captureSnapshot(projectCwd, scope, {
		maxFiles: MAX_SNAPSHOT_FILES,
		maxBytes: MAX_SNAPSHOT_BYTES,
		...options,
	});
	const legacyFiles: Record<string, LegacySnapshotFileEntry> = {};
	for (const [relPosix, entry] of Object.entries(snap.files)) {
		if (entry.kind === "other") continue;
		if (entry.kind === "symlink") {
			const target = entry.target ?? "";
			legacyFiles[relPosix] = {
				sha256: createHash("sha256").update(`symlink:${target}`).digest("hex"),
				size: target.length,
			};
		} else {
			legacyFiles[relPosix] = {
				sha256: entry.sha256!,
				size: entry.size!,
			};
		}
	}
	return {
		...snap,
		files: legacyFiles as unknown as Record<string, SnapshotFileEntry>,
	};
}

export function beginVerificationCheck(
	projectCwd: string,
	checkId: string,
	scope?: string[],
	snapshotOptions?: SnapshotOptions,
): StartedVerificationCheck {
	const before_snapshot = captureSnapshot(projectCwd, scope, snapshotOptions);
	return {
		check_id: checkId,
		started_at: new Date().toISOString(),
		scope_kind: before_snapshot.scope_kind,
		...(scope !== undefined ? { scope } : {}),
		before_snapshot,
	};
}

export function appendVerificationRecord(
	sessionDir: string,
	record: VerificationRecord,
	recordKey = record.identity.instance_id,
): VerificationFile {
	const path = verificationPath(sessionDir, recordKey);
	let current: VerificationFile = { version: VERIFICATION_RECORD_VERSION, identity: record.identity, records: [] };
	if (existsSync(path)) {
		current = parseVerificationFile(readJson<unknown>(path), {
			run_id: record.identity.run_id,
			instance_id: record.identity.instance_id,
			node_id: record.identity.node_id,
			persona_name: record.identity.persona_name,
			attempt_id: record.identity.attempt_id,
		});
	}
	const next: VerificationFile = {
		version: VERIFICATION_RECORD_VERSION,
		identity: current.identity,
		records: [...current.records, record],
	};
	atomicJson(path, next);
	return next;
}

export function finishVerificationCheck(
	sessionDir: string,
	identity: CompletionIdentity,
	started: StartedVerificationCheck,
	outcome: { result: "pass" | "fail" | "error"; detail?: string; name?: string; command?: string },
	recordKey = identity.instance_id,
	snapshotOptions?: SnapshotOptions,
): {
	record: VerificationRecord;
	applicability: VerificationApplicability;
	reason?: string;
	changed_paths?: string[];
	history_count: number;
} {
	const after_snapshot = captureSnapshot(started.before_snapshot.project_cwd, started.scope, snapshotOptions);
	const changed_during_check = started.before_snapshot.complete && after_snapshot.complete
		? diffSnapshots(started.before_snapshot.files, after_snapshot.files)
		: [];
	const scope_kind = !started.before_snapshot.complete || !after_snapshot.complete ? "unknown" : started.scope_kind;
	const record: VerificationRecord = {
		version: VERIFICATION_RECORD_VERSION,
		check_id: started.check_id,
		...(outcome.name ? { name: outcome.name } : {}),
		...(outcome.command ? { command: outcome.command } : {}),
		result: outcome.result,
		...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
		identity,
		started_at: started.started_at,
		completed_at: new Date().toISOString(),
		scope_kind,
		...(started.scope !== undefined ? { scope: started.scope } : {}),
		before_snapshot: started.before_snapshot,
		after_snapshot,
		changed_during_check,
	};
	const file = appendVerificationRecord(sessionDir, record, recordKey);
	const evalResult = evaluateApplicability(record, started.before_snapshot.project_cwd, snapshotOptions);
	const history_count = file.records.filter(r => r.check_id === started.check_id).length;
	return { record, ...evalResult, history_count };
}

export async function runVerificationCommand(params: {
	sessionDir: string;
	projectCwd: string;
	identity: CompletionIdentity;
	recordKey?: string;
	checkId: string;
	command: string;
	scope?: string[];
	name?: string;
	timeoutMs?: number;
	snapshotOptions?: SnapshotOptions;
}) {
	const started = beginVerificationCheck(params.projectCwd, params.checkId, params.scope, params.snapshotOptions);
	let result: "pass" | "fail" | "error" = "pass";
	let detail = "";
	try {
		const { stdout, stderr } = await execFileAsync("/bin/sh", ["-c", params.command], {
			cwd: params.projectCwd,
			timeout: params.timeoutMs ?? 60_000,
			maxBuffer: 1024 * 1024,
		});
		detail = (stdout || stderr || "exit 0").slice(0, 2000);
	} catch (error: any) {
		result = typeof error?.code === "number" ? "fail" : "error";
		detail = `${error?.stderr || error?.stdout || errorMessage(error)}`.slice(0, 2000);
	}
	return finishVerificationCheck(params.sessionDir, params.identity, started, {
		result,
		detail,
		name: params.name,
		command: params.command,
	}, params.recordKey, params.snapshotOptions);
}

function parseVerificationIdentity(raw: unknown, expected: Partial<CompletionExpectation>, label: string): CompletionIdentity {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${label} identity mismatch (no identity recorded)`);
	const id = raw as Record<string, unknown>;
	for (const field of ["run_id", "node_id", "persona_name", "attempt_id", "instance_id"] as const) {
		if (typeof id[field] !== "string" || !id[field]) {
			throw new Error(`malformed ${label} identity (${field} must be a non-empty string)`);
		}
	}
	return assertIdentityMatches(raw, expected as CompletionExpectation, label);
}

function validateSnapshotObject(raw: unknown, recordVersion: 2 | 3, label: string): void {
	if (!isRecord(raw)) throw new Error(`malformed verification record (${label} must be an object)`);
	if (typeof raw.captured_at !== "string" || typeof raw.project_cwd !== "string" || typeof raw.complete !== "boolean") {
		throw new Error(`malformed verification record (${label} missing metadata)`);
	}
	if (raw.scope_kind !== "declared" && raw.scope_kind !== "conservative" && raw.scope_kind !== "unknown") {
		throw new Error(`malformed verification record (${label} has invalid scope_kind)`);
	}
	if (!isRecord(raw.files)) {
		throw new Error(`malformed verification record (${label}.files must be an object)`);
	}
	for (const [key, entry] of Object.entries(raw.files)) {
		if (!key || !isRecord(entry)) {
			throw new Error(`malformed verification record (${label} has invalid file entry ${JSON.stringify(key)})`);
		}
		if (recordVersion === VERIFICATION_RECORD_VERSION) {
			if (entry.kind !== "file" && entry.kind !== "symlink" && entry.kind !== "other") {
				throw new Error(`malformed verification record (${label} entry ${JSON.stringify(key)} missing valid kind)`);
			}
			if (entry.kind === "other") {
				if ((entry.sha256 !== undefined && typeof entry.sha256 !== "string") || (entry.size !== undefined && typeof entry.size !== "number")) {
					throw new Error(`malformed verification record (${label} entry ${JSON.stringify(key)} has invalid metadata)`);
				}
				if (entry.executable !== undefined || entry.target !== undefined) {
					throw new Error(`malformed verification record (${label} entry ${JSON.stringify(key)} has unexpected fields for kind "other")`);
				}
				continue;
			}
			if (typeof entry.sha256 !== "string" || typeof entry.size !== "number") {
				throw new Error(`malformed verification record (${label} has invalid file entry ${JSON.stringify(key)})`);
			}
			if (entry.kind === "symlink" && typeof entry.target !== "string") {
				throw new Error(`malformed verification record (${label} symlink ${JSON.stringify(key)} missing target)`);
			}
			if (entry.executable !== undefined && typeof entry.executable !== "boolean") {
				throw new Error(`malformed verification record (${label} entry ${JSON.stringify(key)} has invalid executable flag)`);
			}
		} else if (typeof entry.sha256 !== "string" || typeof entry.size !== "number") {
			throw new Error(`malformed verification record (${label} has invalid file entry ${JSON.stringify(key)})`);
		}
	}
}

function parseVerificationFile(raw: unknown, expected: Partial<CompletionExpectation>): VerificationFile {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("malformed verification record file");
	const file = raw as Record<string, unknown>;
	if (file.version !== LEGACY_VERIFICATION_RECORD_VERSION && file.version !== VERIFICATION_RECORD_VERSION) {
		throw new Error(`Unsupported verification file version ${JSON.stringify(file.version)}`);
	}
	if (!Array.isArray(file.records)) {
		throw new Error("malformed verification record file (records must be an array)");
	}
	const fileIdentity = parseVerificationIdentity(file.identity, expected, "verification");
	for (const entry of file.records) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("malformed verification record entry");
		const rec = entry as Record<string, unknown>;
		if (rec.version !== LEGACY_VERIFICATION_RECORD_VERSION && rec.version !== VERIFICATION_RECORD_VERSION) {
			throw new Error(`Unsupported verification record version ${JSON.stringify(rec.version)}`);
		}
		if (file.version === LEGACY_VERIFICATION_RECORD_VERSION && rec.version !== LEGACY_VERIFICATION_RECORD_VERSION) {
			throw new Error(`malformed verification record (version ${String(rec.version)} inside version 2 file)`);
		}
		if (typeof rec.check_id !== "string" || !rec.check_id) throw new Error("malformed verification record (missing check_id)");
		if (rec.result !== "pass" && rec.result !== "fail" && rec.result !== "error") throw new Error("malformed verification record (invalid result)");
		if (typeof rec.started_at !== "string" || typeof rec.completed_at !== "string") throw new Error("malformed verification record (missing timestamps)");
		if (rec.scope_kind !== "declared" && rec.scope_kind !== "conservative" && rec.scope_kind !== "unknown") throw new Error("malformed verification record (invalid scope_kind)");
		validateSnapshotObject(rec.before_snapshot, rec.version, "before_snapshot");
		validateSnapshotObject(rec.after_snapshot, rec.version, "after_snapshot");
		if (rec.changed_during_check !== undefined && (!Array.isArray(rec.changed_during_check) || rec.changed_during_check.some(item => typeof item !== "string"))) {
			throw new Error("malformed verification record (invalid changed_during_check)");
		}
		parseVerificationIdentity(rec.identity, fileIdentity, "verification record");
	}
	return file as unknown as VerificationFile;
}

export function readVerificationRecords(sessionDir: string, instanceId: string, expectedRunId?: string, recordKey = instanceId): VerificationRecord[] {
	const path = verificationPath(sessionDir, recordKey);
	if (!existsSync(path)) return [];
	return parseVerificationFile(readJson<unknown>(path), { instance_id: instanceId, ...(recordKey === instanceId ? {} : { attempt_id: recordKey }), ...(expectedRunId ? { run_id: expectedRunId } : {}) }).records;
}

/** Why a node's saved check record cannot be used, without comparing it with the checkout. */
export function verificationRecordError(
	cache: RecordCache | undefined,
	sessionDir: string,
	instanceId: string,
	runId: string,
	recordKey = instanceId,
): string | undefined {
	return savedRecordError(cache, verificationPath(sessionDir, recordKey), `${runId}:${instanceId}`, () => {
		try {
			readVerificationRecords(sessionDir, instanceId, runId, recordKey);
			return undefined;
		} catch (error) {
			return errorMessage(error);
		}
	});
}

export function evaluateApplicability(
	record: VerificationRecord,
	projectCwd: string,
	snapshotOptions?: SnapshotOptions,
): { applicability: VerificationApplicability; reason?: string; changed_paths?: string[] } {
	if (record.version !== VERIFICATION_RECORD_VERSION) {
		return {
			applicability: "unknown",
			reason: `Legacy verification record (version ${record.version}) is history only and cannot be compared with v3 snapshots; rerun check for current verification`,
		};
	}
	if (record.scope_kind === "unknown" || !record.before_snapshot?.complete || !record.after_snapshot?.complete) {
		return {
			applicability: "unknown",
			reason: record.after_snapshot?.reason ?? record.before_snapshot?.reason ?? "Verification scope or snapshots could not be established",
		};
	}
	const during = record.changed_during_check?.length
		? record.changed_during_check
		: diffSnapshots(record.before_snapshot.files, record.after_snapshot.files);
	if (during.length > 0) {
		return {
			applicability: "unknown",
			reason: `Relevant repository content changed during check execution (${during.slice(0, 5).join(", ")})`,
			changed_paths: during,
		};
	}
	const current = captureSnapshot(projectCwd, record.scope, snapshotOptions);
	if (!current.complete || current.scope_kind === "unknown") {
		return {
			applicability: "unknown",
			reason: current.reason ?? "Current repository state could not be snapshotted",
		};
	}
	const afterChanges = diffSnapshots(record.after_snapshot.files, current.files);
	if (afterChanges.length > 0) {
		return {
			applicability: "stale",
			reason: `Relevant repository content changed after check execution (${afterChanges.slice(0, 5).join(", ")})`,
			changed_paths: afterChanges,
		};
	}
	return { applicability: "current" };
}

export function evaluateNodeVerification(
	sessionDir: string,
	instanceId: string,
	projectCwd: string,
	requiredChecks?: string[],
	expectedRunId?: string,
	recordKey = instanceId,
	snapshotOptions?: SnapshotOptions,
): {
	evaluations: VerificationEvaluation[];
	summaries: VerificationSummary[];
	blockers: string[];
} {
	const records = readVerificationRecords(sessionDir, instanceId, expectedRunId, recordKey);
	const byCheck = new Map<string, VerificationRecord[]>();
	for (const rec of records) {
		const list = byCheck.get(rec.check_id) ?? [];
		list.push(rec);
		byCheck.set(rec.check_id, list);
	}
	const evaluations: VerificationEvaluation[] = [];
	const summaries: VerificationSummary[] = [];
	const evalMap = new Map<string, VerificationEvaluation>();
	const passOptions: SnapshotOptions = snapshotOptions?.snapshotCache
		? snapshotOptions
		: { ...snapshotOptions, snapshotCache: new Map() };
	for (const [checkId, list] of byCheck.entries()) {
		const latest = list[list.length - 1];
		const app = evaluateApplicability(latest, projectCwd, passOptions);
		const evaluation: VerificationEvaluation = {
			check_id: checkId,
			result: latest.result,
			applicability: app.applicability,
			attempt_id: latest.identity.attempt_id,
			completed_at: latest.completed_at,
			scope_kind: latest.scope_kind,
			...(app.reason ? { reason: app.reason } : {}),
			...(app.changed_paths?.length ? { changed_paths: app.changed_paths } : {}),
			history_count: list.length,
		};
		evaluations.push(evaluation);
		evalMap.set(checkId, evaluation);
		summaries.push({
			check_id: checkId,
			result: latest.result,
			attempt_id: latest.identity.attempt_id,
			completed_at: latest.completed_at,
			scope_kind: latest.scope_kind,
			applicability: app.applicability,
			...(app.reason ? { reason: app.reason } : {}),
		});
	}
	const blockers: string[] = [];
	for (const checkId of requiredChecks ?? []) {
		const ev = evalMap.get(checkId);
		if (!ev) {
			blockers.push(`Missing required verification check "${checkId}"`);
			continue;
		}
		if (ev.result !== "pass") {
			blockers.push(`Required verification check "${checkId}" did not pass (${ev.result})`);
			continue;
		}
		if (ev.applicability === "stale") {
			blockers.push(`Required verification check "${checkId}" is stale (${ev.reason ?? "relevant files changed"}); refresh required before admission`);
		} else if (ev.applicability === "unknown") {
			blockers.push(`Required verification check "${checkId}" has unknown applicability (${ev.reason ?? "scope unestablished"}); refresh with reliable scope required before admission`);
		}
	}
	return { evaluations, summaries, blockers };
}
