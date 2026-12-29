import { readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { globToRegExp } from "./ownership.ts";
import { atomicJson, parseWorkerReady, pathEntryExists, processAlive, processGroupAlive, publishExclusive, readRegularJsonNoSymlink } from "./session-store.ts";
import { captureSnapshot, diffSnapshots, type RepoSnapshot, type SnapshotOptions } from "./snapshot.ts";

export const WRITE_SCOPE_MODES = ["warning_only", "blocking"] as const;
export type WriteScopeMode = (typeof WRITE_SCOPE_MODES)[number];
export const DEFAULT_WRITE_SCOPE_MODE: WriteScopeMode = "warning_only";
export const WRITE_SCOPE_MODE_SOURCES = ["explicit", "project", "global", "built-in"] as const;
export type WriteScopeModeSource = (typeof WRITE_SCOPE_MODE_SOURCES)[number];
export type WriteScopeStatus = "clean" | "violation" | "unknown";

export interface WriteScopeConfig {
	mode?: WriteScopeMode;
}

export interface ResolvedWriteScopeMode {
	mode: WriteScopeMode;
	source: WriteScopeModeSource;
}

export interface WriteScopeBeforeRecord {
	version: 1;
	instance_id: string;
	attempt_id: string;
	key: string;
	captured_at: string;
	snapshot: RepoSnapshot;
	concurrent_at_start: string[];
	completed_at_start: string[];
}

export interface WriteScopeAssessment {
	version: 1;
	mode: WriteScopeMode;
	status: WriteScopeStatus;
	allowed_paths: string[];
	changed_paths: string[];
	violations: string[];
	attributable: boolean;
	reason?: string;
	concurrent_writers?: string[];
	error?: string;
}

export interface WriteScopeRecord {
	version: 1;
	node_id?: string;
	instance_id: string;
	attempt_id: string;
	key: string;
	captured_at: string;
	before_captured_at?: string;
	before_complete: boolean;
	after_complete: boolean;
	before_reason?: string;
	after_reason?: string;
	writer_may_survive?: boolean;
	assessment: WriteScopeAssessment;
}

export interface PreparedWriteScopeCompletion {
	path: string;
	record: WriteScopeRecord;
	/** Unpersisted endpoints, available only when the delta is attributable. */
	snapshots?: { before: RepoSnapshot; after: RepoSnapshot };
}

const BEFORE_SUFFIX = ".write-scope-before.json";
const OBSERVING_SUFFIX = ".write-scope-observing.json";
const AFTER_SUFFIX = ".write-scope.json";
const RESULT_SUFFIX = ".result.json";

export function writeScopeBeforePath(sessionDir: string, key: string): string {
	return path.join(sessionDir, `${key}${BEFORE_SUFFIX}`);
}

export function writeScopeObservingPath(sessionDir: string, key: string): string {
	return path.join(sessionDir, `${key}${OBSERVING_SUFFIX}`);
}

export function writeScopePath(sessionDir: string, key: string): string {
	return path.join(sessionDir, `${key}${AFTER_SUFFIX}`);
}

export function writeScopeModeOf(record: { write_scope_mode?: WriteScopeMode }): WriteScopeMode {
	return record.write_scope_mode ?? DEFAULT_WRITE_SCOPE_MODE;
}

export function validateWriteScopeConfig(filePath: string, raw: unknown): WriteScopeConfig | undefined {
	if (raw === undefined) return undefined;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`${filePath}: writeScope must be an object`);
	}
	const obj = raw as Record<string, unknown>;
	for (const key of Object.keys(obj)) {
		if (key !== "mode") {
			throw new Error(`${filePath}: unknown writeScope key "${key}"`);
		}
	}
	if (obj.mode !== undefined && !(WRITE_SCOPE_MODES as readonly unknown[]).includes(obj.mode)) {
		throw new Error(`${filePath}: writeScope.mode must be ${WRITE_SCOPE_MODES.join(" or ")}`);
	}
	return obj.mode !== undefined ? { mode: obj.mode as WriteScopeMode } : {};
}

export function resolveWriteScopeMode(options: {
	explicit?: WriteScopeMode;
	project?: WriteScopeConfig;
	global?: WriteScopeConfig;
}): ResolvedWriteScopeMode {
	if (options.explicit !== undefined) return { mode: options.explicit, source: "explicit" };
	if (options.project?.mode !== undefined) return { mode: options.project.mode, source: "project" };
	if (options.global?.mode !== undefined) return { mode: options.global.mode, source: "global" };
	return { mode: DEFAULT_WRITE_SCOPE_MODE, source: "built-in" };
}

function lexicalRelativePosix(projectCwd: string, rawPath: string, fieldLabel: string): string {
	if (typeof rawPath !== "string" || !rawPath.trim()) {
		throw new Error(`${fieldLabel} entries must be non-empty strings`);
	}
	if (rawPath.includes("\0")) {
		throw new Error(`${fieldLabel} entry "${rawPath}" contains a NUL byte`);
	}
	const trimmed = rawPath.trim().replaceAll("\\", "/");
	const projectRoot = path.resolve(projectCwd);
	let rel: string;
	if (path.isAbsolute(trimmed)) {
		const resolved = path.resolve(trimmed);
		rel = path.relative(projectRoot, resolved);
		if (rel.startsWith("..") || path.isAbsolute(rel)) {
			try {
				const realRoot = realpathSync(projectRoot);
				rel = path.relative(realRoot, resolved);
			} catch {
				// Keep original relative result so the escape check below rejects it.
			}
		}
	} else {
		const resolved = path.resolve(projectRoot, trimmed);
		rel = path.relative(projectRoot, resolved);
	}
	const posixRel = rel.replaceAll(path.sep, "/").replace(/\/+$/, "");
	if (posixRel === ".." || posixRel.startsWith("../") || path.isAbsolute(posixRel)) {
		throw new Error(`${fieldLabel} path "${rawPath}" escapes project_cwd`);
	}
	return posixRel === "" ? "." : posixRel;
}

/**
 * Normalizes declared write_paths lexically relative to project_cwd without following
 * symlinks inside project_cwd, so a symlink path never authorizes writes to its target.
 */
export function normalizeWriteScopePath(projectCwd: string, rawPath: string, fieldLabel = "write_paths"): string {
	return lexicalRelativePosix(projectCwd, rawPath, fieldLabel);
}

export function normalizeWriteScopePaths(
	projectCwd: string,
	rawPaths?: readonly string[],
	fieldLabel = "write_paths",
): string[] {
	if (!rawPaths || rawPaths.length === 0) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of rawPaths) {
		const normalized = normalizeWriteScopePath(projectCwd, raw, fieldLabel);
		if (!seen.has(normalized)) {
			seen.add(normalized);
			out.push(normalized);
		}
	}
	return out;
}

function expandBraces(pattern: string): string[] {
	const open = pattern.indexOf("{");
	if (open === -1) return [pattern];
	const close = pattern.indexOf("}", open);
	if (close === -1) return [pattern];
	const before = pattern.slice(0, open);
	const body = pattern.slice(open + 1, close);
	const after = pattern.slice(close + 1);
	const alts = body.split(",");
	const out: string[] = [];
	for (const alt of alts) {
		for (const rest of expandBraces(before + alt + after)) {
			out.push(rest);
		}
	}
	return out;
}

function hasGlobMeta(pattern: string): boolean {
	return /[*?[\]]/.test(pattern);
}

export function matchesWriteScopePattern(relPosix: string, pattern: string): boolean {
	const normalizedRel = relPosix.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
	const normalizedPat = pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
	if (!normalizedRel) return false;
	if (normalizedPat === "." || normalizedPat === "") return normalizedPat === ".";
	for (const expanded of expandBraces(normalizedPat)) {
		if (expanded === ".") return true;
		if (hasGlobMeta(expanded)) {
			if (globToRegExp(expanded).test(normalizedRel)) return true;
		} else if (normalizedRel === expanded || normalizedRel.startsWith(`${expanded}/`)) {
			return true;
		}
	}
	return false;
}

export function evaluateWriteScopePaths(
	changedPaths: readonly string[],
	allowedPatterns: readonly string[],
): string[] {
	if (changedPaths.length === 0) return [];
	if (allowedPatterns.length === 0) return [...changedPaths];
	return changedPaths.filter(
		(changed) => !allowedPatterns.some((pattern) => matchesWriteScopePattern(changed, pattern)),
	);
}

function successorWasLaunched(sessionDir: string, rec: Record<string, unknown>): boolean {
	if (rec.host_ref || rec.tab_id || rec.pane_id || rec.terminal_id) return true;
	const succInst = typeof rec.successor_instance_id === "string" ? rec.successor_instance_id : undefined;
	const succAtt = typeof rec.successor_attempt_id === "string" ? rec.successor_attempt_id : undefined;
	if (succInst && pathEntryExists(path.join(sessionDir, `${succInst}.ready.json`))) return true;
	for (const id of [succAtt, succInst]) {
		if (!id) continue;
		if (pathEntryExists(path.join(sessionDir, `${id}.result.json`))) return true;
		if (pathEntryExists(path.join(sessionDir, `${id}.disposition.json`))) return true;
	}
	return false;
}

const SUCCESSION_FILE_RE = /^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\.([1-9]\d*)\.succession\.json$/;

function checkPgidFileStopped(filePath: string): "absent" | "stopped" | "alive_or_unreadable" {
	if (!pathEntryExists(filePath)) return "absent";
	try {
		const raw = readRegularJsonNoSymlink<Record<string, unknown>>(filePath, "process group");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "alive_or_unreadable";
		if (typeof raw.pgid !== "number" || !Number.isInteger(raw.pgid) || raw.pgid <= 0) return "alive_or_unreadable";
		const startTime = typeof raw.start_time === "string" ? raw.start_time : undefined;
		return processGroupAlive(raw.pgid, startTime) ? "alive_or_unreadable" : "stopped";
	} catch {
		return "alive_or_unreadable";
	}
}

/**
 * Returns true only when a crashed attempt (with before/observing evidence and no after/result
 * record) has durable proof that its writer stopped and no surviving-writer or uncertain hold applies.
 */
function isProvenStoppedAttempt(sessionDir: string, key: string, entries: readonly string[]): boolean {
	if (pathEntryExists(writeScopePath(sessionDir, key))) return false;
	let instanceId: string | undefined;
	for (const candidatePath of [writeScopeBeforePath(sessionDir, key), writeScopeObservingPath(sessionDir, key)]) {
		if (!pathEntryExists(candidatePath)) continue;
		try {
			const raw = readRegularJsonNoSymlink<Record<string, unknown>>(candidatePath, "write-scope marker");
			if (raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.instance_id === "string" && raw.instance_id) {
				instanceId = raw.instance_id;
				break;
			}
		} catch {
			return false;
		}
	}
	if (!instanceId) return false;

	const detachedFile = path.join(sessionDir, `${instanceId}.detached.json`);
	if (pathEntryExists(detachedFile)) {
		try {
			const detached = readRegularJsonNoSymlink<Record<string, unknown>>(detachedFile, "detached marker");
			if (!detached || detached.outcome_recorded === false) return false;
		} catch {
			return false;
		}
	}

	const keyPg = checkPgidFileStopped(path.join(sessionDir, `${key}.pgid.json`));
	if (keyPg === "alive_or_unreadable") return false;
	const instPg = instanceId !== key ? checkPgidFileStopped(path.join(sessionDir, `${instanceId}.pgid.json`)) : "absent";
	if (instPg === "alive_or_unreadable") return false;

	const readyFile = path.join(sessionDir, `${instanceId}.ready.json`);
	if (pathEntryExists(readyFile)) {
		try {
			const ready = parseWorkerReady(readRegularJsonNoSymlink<unknown>(readyFile, "worker readiness"));
			if (processAlive(ready)) return false;
		} catch {
			return false;
		}
	}

	let hasReviewPlan = false;
	let entryClosed = false;
	let entryKind: string | undefined;
	const manifestFile = path.join(sessionDir, "manifest.json");
	if (pathEntryExists(manifestFile)) {
		try {
			const manifest = readRegularJsonNoSymlink<Record<string, unknown>>(manifestFile, "run manifest");
			if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
				hasReviewPlan = Boolean(manifest.review_plan);
				const paneManifest = Array.isArray(manifest.pane_manifest) ? manifest.pane_manifest : [];
				const entry = paneManifest.find(item => item && typeof item === "object" && (item as Record<string, unknown>).instance_id === instanceId) as Record<string, unknown> | undefined;
				if (entry) {
					entryClosed = entry.status === "closed";
					entryKind = typeof entry.kind === "string" ? entry.kind : undefined;
				}
			}
		} catch {
			return false;
		}
	}
	if ((entryKind === "command" || entryKind === "delegate") && keyPg === "absent" && instPg === "absent") {
		return false;
	}

	let provenFenced = false;
	for (const name of entries) {
		if (!SUCCESSION_FILE_RE.test(name)) continue;
		try {
			const rec = readRegularJsonNoSymlink<Record<string, unknown>>(path.join(sessionDir, name), "succession record");
			if (!rec || typeof rec !== "object" || Array.isArray(rec)) return false;
			const matches = rec.predecessor_attempt_id === key || (!hasReviewPlan && rec.predecessor_instance_id === instanceId);
			if (!matches) continue;
			const phase = rec.phase;
			if (phase === "uncertain" || phase === "committed" || phase === "fencing_original") return false;
			if (phase === "launching" || phase === "admitted" || phase === "completed" || (phase === "failed" && successorWasLaunched(sessionDir, rec))) {
				provenFenced = true;
			}
		} catch {
			return false;
		}
	}

	return provenFenced || entryClosed;
}

function scanSessionWriteScopeKeys(
	sessionDir: string,
	selfKey: string,
): { concurrentAtStart: string[]; completedAtStart: string[]; allBeforeKeys: string[] } {
	let entries: string[];
	try {
		entries = readdirSync(sessionDir);
	} catch {
		return { concurrentAtStart: [], completedAtStart: [], allBeforeKeys: [] };
	}
	const beforeSet = new Set<string>();
	const afterKeys = new Set<string>();
	for (const name of entries) {
		if (name.endsWith(BEFORE_SUFFIX)) {
			const key = name.slice(0, -BEFORE_SUFFIX.length);
			if (key && key !== selfKey) beforeSet.add(key);
		} else if (name.endsWith(OBSERVING_SUFFIX)) {
			const key = name.slice(0, -OBSERVING_SUFFIX.length);
			if (key && key !== selfKey) beforeSet.add(key);
		} else if (name.endsWith(AFTER_SUFFIX)) {
			const key = name.slice(0, -AFTER_SUFFIX.length);
			if (key && key !== selfKey) {
				const parsed = readWriteScopeRecordSafe(sessionDir, key);
				if (parsed.record && !parsed.record.writer_may_survive) {
					afterKeys.add(key);
				}
			}
		} else if (name.endsWith(RESULT_SUFFIX)) {
			const key = name.slice(0, -RESULT_SUFFIX.length);
			if (key && key !== selfKey) afterKeys.add(key);
		}
	}
	const beforeKeys = [...beforeSet].sort();
	const concurrentAtStart: string[] = [];
	const completedAtStart: string[] = [];
	for (const key of beforeKeys) {
		if (afterKeys.has(key) || isProvenStoppedAttempt(sessionDir, key, entries)) completedAtStart.push(key);
		else concurrentAtStart.push(key);
	}
	return { concurrentAtStart, completedAtStart, allBeforeKeys: beforeKeys };
}

export function captureWriteScopeBefore(options: {
	sessionDir: string;
	projectCwd: string;
	key: string;
	instanceId: string;
	attemptId: string;
	snapshotOptions?: SnapshotOptions;
	nowIso?: () => string;
}): { captured: boolean; alreadyExists?: boolean; error?: string } {
	const filePath = writeScopeBeforePath(options.sessionDir, options.key);
	const observingPath = writeScopeObservingPath(options.sessionDir, options.key);
	let publishedObserving = false;
	let beforePublishedOrExists = false;
	try {
		if (pathEntryExists(filePath)) {
			beforePublishedOrExists = true;
			return { captured: false, alreadyExists: true };
		}
		// Scan and publish an observing marker BEFORE captureSnapshot so any sibling attempt
		// that starts, writes, and finishes during the snapshot walk is detected as overlapping.
		const scan = scanSessionWriteScopeKeys(options.sessionDir, options.key);
		publishedObserving = publishExclusive(
			observingPath,
			`${JSON.stringify({ version: 1, key: options.key, instance_id: options.instanceId, attempt_id: options.attemptId })}\n`,
		);
		const snapshot = captureSnapshot(options.projectCwd, undefined, options.snapshotOptions);
		const record: WriteScopeBeforeRecord = {
			version: 1,
			instance_id: options.instanceId,
			attempt_id: options.attemptId,
			key: options.key,
			captured_at: options.nowIso ? options.nowIso() : new Date().toISOString(),
			snapshot,
			concurrent_at_start: scan.concurrentAtStart,
			completed_at_start: scan.completedAtStart,
		};
		const published = publishExclusive(filePath, `${JSON.stringify(record, null, 2)}\n`);
		beforePublishedOrExists = true;
		return published ? { captured: true } : { captured: false, alreadyExists: true };
	} catch (error) {
		return { captured: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		if (publishedObserving && beforePublishedOrExists) {
			try { rmSync(observingPath, { force: true }); } catch { /* best effort */ }
		}
	}
}

export function readWriteScopeBeforeSafe(
	sessionDir: string,
	key: string,
): { exists: boolean; record?: WriteScopeBeforeRecord; error?: string } {
	const filePath = writeScopeBeforePath(sessionDir, key);
	try {
		if (!pathEntryExists(filePath)) return { exists: false };
		const raw = readRegularJsonNoSymlink<unknown>(filePath, "write-scope-before");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return { exists: true, error: `${filePath} must be a JSON object` };
		}
		const obj = raw as Record<string, unknown>;
		if (obj.version !== 1 || typeof obj.key !== "string" || !obj.snapshot || typeof obj.snapshot !== "object") {
			return { exists: true, error: `${filePath} has invalid write-scope-before schema` };
		}
		return { exists: true, record: raw as WriteScopeBeforeRecord };
	} catch (error) {
		return { exists: true, error: `Invalid write-scope-before record (${filePath}): ${error instanceof Error ? error.message : String(error)}` };
	}
}

export function readWriteScopeRecordSafe(
	sessionDir: string,
	key: string,
): { exists: boolean; record?: WriteScopeRecord; error?: string } {
	const filePath = writeScopePath(sessionDir, key);
	try {
		if (!pathEntryExists(filePath)) return { exists: false };
		const raw = readRegularJsonNoSymlink<unknown>(filePath, "write-scope");
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			return { exists: true, error: `${filePath} must be a JSON object` };
		}
		const obj = raw as Record<string, unknown>;
		if (
			obj.version !== 1 ||
			typeof obj.key !== "string" ||
			!obj.assessment ||
			typeof obj.assessment !== "object" ||
			Array.isArray(obj.assessment)
		) {
			return { exists: true, error: `${filePath} has invalid write-scope schema` };
		}
		const assessment = obj.assessment as Record<string, unknown>;
		if (
			assessment.version !== 1 ||
			!(WRITE_SCOPE_MODES as readonly unknown[]).includes(assessment.mode) ||
			!["clean", "violation", "unknown"].includes(String(assessment.status)) ||
			!Array.isArray(assessment.allowed_paths) ||
			!Array.isArray(assessment.changed_paths) ||
			!Array.isArray(assessment.violations) ||
			typeof assessment.attributable !== "boolean"
		) {
			return { exists: true, error: `${filePath} has invalid write-scope assessment` };
		}
		return { exists: true, record: raw as WriteScopeRecord };
	} catch (error) {
		return { exists: true, error: `Invalid write-scope record (${filePath}): ${error instanceof Error ? error.message : String(error)}` };
	}
}

function detectConcurrentWriters(
	before: WriteScopeBeforeRecord,
	scan: { allBeforeKeys: string[] },
): string[] {
	const completedBeforeStart = new Set(before.completed_at_start ?? []);
	const overlapped = new Set<string>(before.concurrent_at_start ?? []);
	for (const otherKey of scan.allBeforeKeys) {
		if (!completedBeforeStart.has(otherKey)) {
			overlapped.add(otherKey);
		}
	}
	return [...overlapped].sort();
}

export function prepareWriteScopeCompletion(options: {
	sessionDir: string;
	projectCwd: string;
	key: string;
	instanceId: string;
	attemptId: string;
	mode: WriteScopeMode;
	allowedPaths: readonly string[];
	snapshotOptions?: SnapshotOptions;
	nowIso?: () => string;
	observationError?: string;
	checkObservation?: () => string | undefined;
}): PreparedWriteScopeCompletion {
	const nowIso = options.nowIso ? options.nowIso() : new Date().toISOString();
	const outPath = writeScopePath(options.sessionDir, options.key);
	const allowed = [...options.allowedPaths];
	const beforeRead = readWriteScopeBeforeSafe(options.sessionDir, options.key);

	let after: RepoSnapshot | undefined;
	let afterError: string | undefined;
	try {
		after = captureSnapshot(options.projectCwd, undefined, options.snapshotOptions);
	} catch (error) {
		afterError = error instanceof Error ? error.message : String(error);
	}

	if (!beforeRead.exists || !beforeRead.record) {
		const reason = beforeRead.error
			? `Before-attempt snapshot is unreadable: ${beforeRead.error}`
			: "Before-attempt snapshot was not captured";
		return {
			path: outPath,
			record: {
				version: 1,
				instance_id: options.instanceId,
				attempt_id: options.attemptId,
				key: options.key,
				captured_at: nowIso,
				before_complete: false,
				after_complete: Boolean(after?.complete),
				before_reason: reason,
				...(after && !after.complete && after.reason ? { after_reason: after.reason } : {}),
				...(afterError ? { after_reason: afterError } : {}),
				assessment: {
					version: 1,
					mode: options.mode,
					status: "unknown",
					allowed_paths: allowed,
					changed_paths: [],
					violations: [],
					attributable: false,
					reason,
					...(beforeRead.error ? { error: beforeRead.error } : {}),
				},
			},
		};
	}

	const before = beforeRead.record;
	if (!after || afterError) {
		const reason = `After-attempt snapshot failed: ${afterError ?? "unknown error"}`;
		return {
			path: outPath,
			record: {
				version: 1,
				instance_id: options.instanceId,
				attempt_id: options.attemptId,
				key: options.key,
				captured_at: nowIso,
				before_captured_at: before.captured_at,
				before_complete: before.snapshot.complete,
				after_complete: false,
				...(before.snapshot.reason ? { before_reason: before.snapshot.reason } : {}),
				after_reason: reason,
				assessment: {
					version: 1,
					mode: options.mode,
					status: "unknown",
					allowed_paths: allowed,
					changed_paths: [],
					violations: [],
					attributable: false,
					reason,
					...(afterError ? { error: afterError } : {}),
				},
			},
		};
	}

	const scan = scanSessionWriteScopeKeys(options.sessionDir, options.key);
	const concurrentWriters = detectConcurrentWriters(before, scan);

	if (!before.snapshot.complete || !after.complete) {
		const reasons: string[] = [];
		if (!before.snapshot.complete) {
			reasons.push(`before snapshot incomplete (${before.snapshot.reason ?? "unknown reason"})`);
		}
		if (!after.complete) {
			reasons.push(`after snapshot incomplete (${after.reason ?? "unknown reason"})`);
		}
		const reason = reasons.join("; ");
		return {
			path: outPath,
			record: {
				version: 1,
				instance_id: options.instanceId,
				attempt_id: options.attemptId,
				key: options.key,
				captured_at: nowIso,
				before_captured_at: before.captured_at,
				before_complete: before.snapshot.complete,
				after_complete: after.complete,
				...(before.snapshot.reason ? { before_reason: before.snapshot.reason } : {}),
				...(after.reason ? { after_reason: after.reason } : {}),
				assessment: {
					version: 1,
					mode: options.mode,
					status: "unknown",
					allowed_paths: allowed,
					changed_paths: [],
					violations: [],
					attributable: false,
					reason,
					...(concurrentWriters.length > 0 ? { concurrent_writers: concurrentWriters } : {}),
				},
			},
		};
	}

	const changedPaths = diffSnapshots(before.snapshot.files, after.files);
	const observationError = options.observationError ?? options.checkObservation?.();
	if (observationError) {
		return {
			path: outPath,
			record: {
				version: 1,
				instance_id: options.instanceId,
				attempt_id: options.attemptId,
				key: options.key,
				captured_at: nowIso,
				before_captured_at: before.captured_at,
				before_complete: true,
				after_complete: true,
				assessment: {
					version: 1,
					mode: options.mode,
					status: "unknown",
					allowed_paths: allowed,
					changed_paths: changedPaths,
					violations: [],
					attributable: false,
					reason: observationError,
					...(concurrentWriters.length > 0 ? { concurrent_writers: concurrentWriters } : {}),
				},
			},
		};
	}
	if (concurrentWriters.length > 0) {
		const reason = `Concurrent attempt(s) overlapped in shared workspace: ${concurrentWriters.join(", ")}`;
		return {
			path: outPath,
			record: {
				version: 1,
				instance_id: options.instanceId,
				attempt_id: options.attemptId,
				key: options.key,
				captured_at: nowIso,
				before_captured_at: before.captured_at,
				before_complete: true,
				after_complete: true,
				assessment: {
					version: 1,
					mode: options.mode,
					status: "unknown",
					allowed_paths: allowed,
					changed_paths: changedPaths,
					violations: [],
					attributable: false,
					reason,
					concurrent_writers: concurrentWriters,
				},
			},
		};
	}

	const violations = evaluateWriteScopePaths(changedPaths, allowed);
	return {
		path: outPath,
		snapshots: { before: before.snapshot, after },
		record: {
			version: 1,
			instance_id: options.instanceId,
			attempt_id: options.attemptId,
			key: options.key,
			captured_at: nowIso,
			before_captured_at: before.captured_at,
			before_complete: true,
			after_complete: true,
			assessment: {
				version: 1,
				mode: options.mode,
				status: violations.length > 0 ? "violation" : "clean",
				allowed_paths: allowed,
				changed_paths: changedPaths,
				violations,
				attributable: true,
			},
		},
	};
}

export function persistPreparedWriteScope(prepared: PreparedWriteScopeCompletion, nodeId?: string, durable = false): void {
	atomicJson(prepared.path, nodeId ? { ...prepared.record, node_id: nodeId } : prepared.record, durable);
}

export function recordWriteScopeOnAttemptEnd(options: {
	sessionDir: string;
	projectCwd: string;
	key: string;
	instanceId: string;
	attemptId: string;
	mode: WriteScopeMode;
	allowedPaths: readonly string[];
	snapshotOptions?: SnapshotOptions;
}): void {
	try {
		const outPath = writeScopePath(options.sessionDir, options.key);
		if (pathEntryExists(outPath)) return;
		const prepared = prepareWriteScopeCompletion(options);
		persistPreparedWriteScope(prepared);
	} catch { /* warning-only observation best-effort */ }
}

/**
 * Settles an attempt's write-scope record as `unknown` when the attempt ends abnormally
 * (cancel, failure, timeout, or lost claim) so its before-snapshot does not linger as an active writer.
 */
export function settleWriteScopeOnAbnormalEnd(options: {
	sessionDir: string;
	key: string;
	instanceId: string;
	attemptId: string;
	mode: WriteScopeMode;
	allowedPaths: readonly string[];
	reason: string;
	writerMaySurvive?: boolean;
}): void {
	try {
		const outPath = writeScopePath(options.sessionDir, options.key);
		if (pathEntryExists(outPath)) return;
		const beforeRead = readWriteScopeBeforeSafe(options.sessionDir, options.key);
		if (!beforeRead.exists) return;
		try { rmSync(writeScopeObservingPath(options.sessionDir, options.key), { force: true }); } catch { /* best effort */ }
		const before = beforeRead.record;
		const record: WriteScopeRecord = {
			version: 1,
			instance_id: options.instanceId,
			attempt_id: options.attemptId,
			key: options.key,
			captured_at: new Date().toISOString(),
			...(before ? { before_captured_at: before.captured_at } : {}),
			before_complete: Boolean(before?.snapshot.complete),
			after_complete: false,
			...(before && !before.snapshot.complete && before.snapshot.reason ? { before_reason: before.snapshot.reason } : {}),
			...(beforeRead.error ? { before_reason: beforeRead.error } : {}),
			after_reason: options.reason,
			...(options.writerMaySurvive ? { writer_may_survive: true } : {}),
			assessment: {
				version: 1,
				mode: options.mode,
				status: "unknown",
				allowed_paths: [...options.allowedPaths],
				changed_paths: [],
				violations: [],
				attributable: false,
				reason: options.reason,
			},
		};
		atomicJson(outPath, record);
	} catch { /* warning-only observation best-effort */ }
}

export function applyIntraRunConcurrencyAttribution(
	entries: Array<{ key: string; write_scope?: WriteScopeAssessment }>,
): void {
	const overlappedPairs = new Map<string, Set<string>>();
	for (const entry of entries) {
		const writers = entry.write_scope?.concurrent_writers;
		if (!writers || writers.length === 0) continue;
		for (const other of writers) {
			let a = overlappedPairs.get(entry.key);
			if (!a) {
				a = new Set<string>();
				overlappedPairs.set(entry.key, a);
			}
			a.add(other);
			let b = overlappedPairs.get(other);
			if (!b) {
				b = new Set<string>();
				overlappedPairs.set(other, b);
			}
			b.add(entry.key);
		}
	}
	for (const entry of entries) {
		const ws = entry.write_scope;
		if (!ws) continue;
		const writers = overlappedPairs.get(entry.key);
		if (!writers || writers.size === 0) continue;
		const sorted = [...writers].sort();
		entry.write_scope = {
			...ws,
			status: "unknown",
			violations: [],
			attributable: false,
			concurrent_writers: sorted,
			reason:
				ws.reason ??
				`Concurrent attempt(s) overlapped in shared workspace: ${sorted.join(", ")}`,
		};
	}
}

export function blockingWriteScopeFailure(assessment: WriteScopeAssessment | undefined): string | undefined {
	if (assessment?.status === "clean" && assessment.attributable) return undefined;
	if (assessment?.status === "violation" && assessment.attributable) {
		const violations = assessment.violations.join(", ");
		const allowed = assessment.allowed_paths.length ? assessment.allowed_paths.join(", ") : "(none)";
		return `Write scope violation: ${violations}; allowed paths: ${allowed}`;
	}
	return `Write scope unverified: ${assessment?.reason ?? "complete attributable evidence is unavailable"}`;
}

export function formatWriteScopeSummary(assessment: WriteScopeAssessment): string {
	if (assessment.status === "clean") {
		return `clean (${assessment.changed_paths.length} changed, mode=${assessment.mode})`;
	}
	if (assessment.status === "violation") {
		const preview = assessment.violations.slice(0, 5).join(", ");
		const extra = assessment.violations.length > 5 ? ` (+${assessment.violations.length - 5} more)` : "";
		return `violation (${assessment.violations.length} out-of-scope: ${preview}${extra}; mode=${assessment.mode})`;
	}
	return `unknown (${assessment.reason ?? "incomplete evidence"}; mode=${assessment.mode})`;
}
