/** Bounded, byte-exact filesystem snapshot capture shared across verification, lanes, and write-scope checks. */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { canGlobMatchDescendant, globToRegExp } from "./ownership.ts";
import { errorMessage } from "./session-store.ts";

export const DEFAULT_SNAPSHOT_MAX_FILES = 250_000;
export const DEFAULT_SNAPSHOT_MAX_BYTES = 512 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_MAX_TIME_MS = 30_000;
// As many as a snapshot may hold: a smaller LRU evicts every entry of a larger tree just before it is needed again.
export const MAX_SNAPSHOT_HASH_CACHE_ENTRIES = DEFAULT_SNAPSHOT_MAX_FILES;

const READ_CHUNK_BYTES = 256 * 1024;
const SUPPORTS_EXECUTABLE_MODE = process.platform !== "win32";

export type SnapshotEntryKind = "file" | "symlink" | "other";

export interface SnapshotFileEntry {
	kind: SnapshotEntryKind;
	sha256?: string;
	size?: number;
	/** POSIX executable bit state where supported; omitted for symlinks, non-regular entries, and platforms without POSIX mode bits. */
	executable?: boolean;
	/** Exact symlink target string when `kind === "symlink"`. */
	target?: string;
}

/** Legacy snapshot entry shape from verification v2 and lane v1 records (lacking `kind`, `executable`, and `target`). */
export interface LegacySnapshotFileEntry {
	kind?: SnapshotEntryKind;
	sha256: string;
	size: number;
	executable?: boolean;
	target?: string;
}

export interface RepoSnapshot {
	captured_at: string;
	project_cwd: string;
	scope_kind: "declared" | "conservative" | "unknown";
	scope?: string[];
	complete: boolean;
	reason?: string;
	/** Informational only — never relied upon alone for identity or applicability. */
	git_head?: string;
	files: Record<string, SnapshotFileEntry>;
}

export interface SnapshotFileCacheEntry {
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	mode?: number;
	sha256: string;
}

export interface SnapshotOptions {
	maxFiles?: number;
	maxBytes?: number;
	maxTimeMs?: number;
	fileHashCache?: Map<string, SnapshotFileCacheEntry>;
	maxFileHashCacheEntries?: number;
	/** Per-pass memoization cache keyed by resolved project root and scope. */
	snapshotCache?: Map<string, RepoSnapshot>;
	nowMs?: () => number;
	/** Test-only fault-injection hook invoked immediately before reading a file or symlink. */
	onBeforeRead?: (relPosix: string, fullPath: string, kind: SnapshotEntryKind) => void;
	/** Test-only fault-injection hook invoked after hashing each chunk during a regular-file read. */
	onReadChunk?: (relPosix: string, fullPath: string, chunkIndex: number) => void;
}

interface ScopeMatcher {
	pattern: string;
	isDirPrefix: boolean;
	regex?: RegExp;
}

function normalizeScopePattern(projectCwd: string, raw: string): ScopeMatcher {
	const trimmed = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
	const segments = trimmed.split("/");
	if (!trimmed || trimmed.includes("\0") || isAbsolute(trimmed) || /^[A-Za-z]:\//.test(trimmed) || segments.some(seg => seg === "..")) {
		throw new Error(`Invalid verification scope entry "${raw}": must stay relative to project_cwd`);
	}
	const isDirPrefix = trimmed.endsWith("/");
	const clean = isDirPrefix ? trimmed.slice(0, -1) : trimmed;
	if (!clean || clean === ".") {
		return { pattern: ".", isDirPrefix: true };
	}
	if (/[*?]/.test(clean)) {
		const globPattern = isDirPrefix && clean !== "**" && !clean.endsWith("/**") ? `${clean}/**` : clean;
		return { pattern: globPattern, isDirPrefix: false, regex: globToRegExp(globPattern) };
	}
	const target = resolve(projectCwd, clean);
	const rel = relative(projectCwd, target);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Verification scope entry escapes project_cwd: ${raw}`);
	}
	return { pattern: clean, isDirPrefix };
}

function matchesScope(relPosix: string, matchers: ScopeMatcher[]): boolean {
	for (const m of matchers) {
		if (m.pattern === ".") return true;
		if (m.regex) {
			if (m.regex.test(relPosix)) return true;
			continue;
		}
		if (m.isDirPrefix) {
			if (relPosix.startsWith(m.pattern + "/")) return true;
		} else if (relPosix === m.pattern || relPosix.startsWith(m.pattern + "/")) {
			return true;
		}
	}
	return false;
}

function shouldDescendDir(relPosix: string, matchers: ScopeMatcher[]): boolean {
	const dirSegs = relPosix.split("/");
	for (const m of matchers) {
		if (m.pattern === ".") return true;
		if (m.regex) {
			if (m.pattern === "**" || canGlobMatchDescendant(m.pattern.split("/"), dirSegs)) return true;
			continue;
		}
		if (relPosix === m.pattern || relPosix.startsWith(m.pattern + "/") || m.pattern.startsWith(relPosix + "/")) {
			return true;
		}
	}
	return false;
}

export function isExcludedEntry(relPosix: string, name: string): boolean {
	return name === ".git" || relPosix === "node_modules" || relPosix === ".pi/agent-sessions";
}

function readGitHeadInfo(projectCwd: string): string | undefined {
	try {
		const headPath = join(projectCwd, ".git", "HEAD");
		if (!existsSync(headPath)) return undefined;
		const head = readFileSync(headPath, "utf8").trim();
		if (head.startsWith("ref: ")) {
			const refPath = join(projectCwd, ".git", head.slice(5).trim());
			if (existsSync(refPath)) return readFileSync(refPath, "utf8").trim();
		}
		return head;
	} catch {
		return undefined;
	}
}

function statsMatch(a: Stats, b: Stats): boolean {
	return a.dev === b.dev
		&& a.ino === b.ino
		&& a.size === b.size
		&& a.mode === b.mode
		&& a.mtimeMs === b.mtimeMs
		&& a.ctimeMs === b.ctimeMs;
}

function isEnoent(error: unknown): boolean {
	return (error as { code?: unknown } | undefined)?.code === "ENOENT";
}

function isConcurrentOpenError(error: unknown): boolean {
	const code = (error as { code?: unknown } | undefined)?.code;
	return code === "ENOENT" || code === "ELOOP";
}

/**
 * Capture a bounded, byte-exact filesystem snapshot rooted at the real `projectCwd`.
 * Covers regular files and symlinks (without following links out of the project),
 * includes ignored/untracked files and checked-out files inside nested repos/submodules,
 * and excludes root `node_modules`, root `.pi/agent-sessions`, and all `.git` entries.
 */
export function captureSnapshot(
	projectCwd: string,
	scope?: string[],
	options?: SnapshotOptions,
): RepoSnapshot {
	const captured_at = new Date().toISOString();
	const nowMs = options?.nowMs ?? (() => performance.now());
	const startedAtMs = nowMs();
	const maxFiles = options?.maxFiles ?? DEFAULT_SNAPSHOT_MAX_FILES;
	const maxBytes = options?.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;
	const maxTimeMs = options?.maxTimeMs ?? DEFAULT_SNAPSHOT_MAX_TIME_MS;

	let root: string;
	try {
		root = existsSync(projectCwd) ? realpathSync(projectCwd) : resolve(projectCwd);
	} catch (error) {
		return {
			captured_at,
			project_cwd: resolve(projectCwd),
			scope_kind: "unknown",
			...(scope !== undefined ? { scope } : {}),
			complete: false,
			reason: `Failed to resolve project root: ${errorMessage(error)}`,
			files: {},
		};
	}

	const memoKey = options?.snapshotCache
		? `${root}\0${maxFiles}\0${maxBytes}\0${maxTimeMs}\0${scope === undefined ? "*" : JSON.stringify(scope)}`
		: undefined;
	if (memoKey) {
		const cachedSnapshot = options!.snapshotCache!.get(memoKey);
		if (cachedSnapshot) return cachedSnapshot;
	}

	const finish = (snapshot: RepoSnapshot): RepoSnapshot => {
		if (memoKey) options!.snapshotCache!.set(memoKey, snapshot);
		return snapshot;
	};

	const git_head = readGitHeadInfo(root);

	if (scope !== undefined && scope.length === 0) {
		return finish({
			captured_at,
			project_cwd: root,
			scope_kind: "unknown",
			scope,
			complete: false,
			reason: "Empty declared scope; relevance cannot be established",
			...(git_head ? { git_head } : {}),
			files: {},
		});
	}

	let matchers: ScopeMatcher[] | undefined;
	if (scope !== undefined) {
		try {
			matchers = scope.map(entry => normalizeScopePattern(root, entry));
		} catch (error) {
			return finish({
				captured_at,
				project_cwd: root,
				scope_kind: "unknown",
				scope,
				complete: false,
				reason: errorMessage(error),
				...(git_head ? { git_head } : {}),
				files: {},
			});
		}
	}

	const timeExceeded = (): string | undefined => {
		const elapsed = nowMs() - startedAtMs;
		if (maxTimeMs <= 0 || elapsed > maxTimeMs) {
			return `Snapshot exceeded time budget (${maxTimeMs}ms)`;
		}
		return undefined;
	};

	const scope_kind: RepoSnapshot["scope_kind"] = matchers ? "declared" : "conservative";
	const files: Record<string, SnapshotFileEntry> = {};
	const cache = options?.fileHashCache;
	const maxCacheEntries = Math.max(1, options?.maxFileHashCacheEntries ?? MAX_SNAPSHOT_HASH_CACHE_ENTRIES);
	const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
	let totalBytes = 0;
	let fileCount = 0;
	let totalStatBytes = 0;
	let statFileCount = 0;
	const precheckVisitedDirs = new Set<string>();

	const statPrecheck = (dir: string, relDir: string, expectedDirStat: Stats): string | undefined => {
		const budgetErr = timeExceeded();
		if (budgetErr) return budgetErr;

		const dirKey = `${expectedDirStat.dev}:${expectedDirStat.ino}`;
		if (precheckVisitedDirs.has(dirKey)) {
			return `Snapshot directory cycle detected at ${relDir || "."}`;
		}
		precheckVisitedDirs.add(dirKey);

		let curStat: Stats;
		try {
			curStat = lstatSync(dir);
		} catch (error) {
			if (isEnoent(error)) {
				return `Concurrent mutation detected: directory ${relDir || "."} disappeared (pre-check)`;
			}
			return `Failed to stat directory ${relDir || "."} (pre-check): ${errorMessage(error)}`;
		}
		if (
			!curStat.isDirectory()
			|| curStat.dev !== expectedDirStat.dev
			|| curStat.ino !== expectedDirStat.ino
		) {
			return `Concurrent mutation detected on directory ${relDir || "."} (pre-check)`;
		}
		let realDir: string;
		try {
			realDir = realpathSync(dir);
		} catch (error) {
			return `Concurrent mutation detected resolving directory ${relDir || "."} (pre-check): ${errorMessage(error)}`;
		}
		if (realDir !== dir || (realDir !== root && !realDir.startsWith(rootPrefix))) {
			return `Concurrent mutation detected: directory ${relDir || "."} escaped project root (pre-check)`;
		}

		let entries: string[];
		try {
			entries = readdirSync(dir).sort();
		} catch (error) {
			return `Failed to read directory ${relDir || "."}: ${errorMessage(error)}`;
		}

		for (const name of entries) {
			const timeErr = timeExceeded();
			if (timeErr) return timeErr;

			const relPosix = relDir ? posix.join(relDir, name) : name;
			if (isExcludedEntry(relPosix, name)) continue;

			const full = join(dir, name);
			let stat: Stats;
			try {
				stat = lstatSync(full);
			} catch (error) {
				if (isEnoent(error)) {
					return `Concurrent mutation detected: ${relPosix} disappeared during snapshot`;
				}
				return `Failed to stat ${relPosix}: ${errorMessage(error)}`;
			}

			if (stat.isDirectory()) {
				if (matchers && !shouldDescendDir(relPosix, matchers)) continue;
				const err = statPrecheck(full, relPosix, stat);
				if (err) return err;
				continue;
			}

			if (matchers && !matchesScope(relPosix, matchers)) continue;

			statFileCount++;
			if (statFileCount > maxFiles) {
				return `Snapshot exceeded ${maxFiles} files`;
			}

			if (stat.isSymbolicLink()) {
				const targetBytes = stat.size;
				if (targetBytes > maxBytes || totalStatBytes + targetBytes > maxBytes) {
					return `Snapshot exceeded ${maxBytes} bytes`;
				}
				totalStatBytes += targetBytes;
				continue;
			}

			if (!stat.isFile()) {
				continue;
			}

			if (stat.size > maxBytes || totalStatBytes + stat.size > maxBytes) {
				return `Snapshot exceeded ${maxBytes} bytes`;
			}
			totalStatBytes += stat.size;
		}

		return undefined;
	};

	const walk = (dir: string, relDir: string, expectedDirStat: Stats, readBuffer: Buffer): string | undefined => {
		const budgetErr = timeExceeded();
		if (budgetErr) return budgetErr;

		const isRelevantName = (name: string): boolean => {
			const relPosix = relDir ? posix.join(relDir, name) : name;
			if (isExcludedEntry(relPosix, name)) return false;
			if (!matchers) return true;
			return matchesScope(relPosix, matchers) || shouldDescendDir(relPosix, matchers);
		};

		const relevantNamesEqual = (a: string[], b: string[]): boolean => {
			const fa = a.filter(isRelevantName);
			const fb = b.filter(isRelevantName);
			if (fa.length !== fb.length) return false;
			for (let i = 0; i < fa.length; i++) {
				if (fa[i] !== fb[i]) return false;
			}
			return true;
		};

		const verifyDirectory = (phase: string, baselineEntries: string[]): string | undefined => {
			let curStat: Stats;
			try {
				curStat = lstatSync(dir);
			} catch (error) {
				if (isEnoent(error)) {
					return `Concurrent mutation detected: directory ${relDir || "."} disappeared (${phase})`;
				}
				return `Failed to stat directory ${relDir || "."} (${phase}): ${errorMessage(error)}`;
			}
			if (
				!curStat.isDirectory()
				|| curStat.dev !== expectedDirStat.dev
				|| curStat.ino !== expectedDirStat.ino
			) {
				return `Concurrent mutation detected on directory ${relDir || "."} (${phase})`;
			}
			let realDir: string;
			try {
				realDir = realpathSync(dir);
			} catch (error) {
				return `Concurrent mutation detected resolving directory ${relDir || "."} (${phase}): ${errorMessage(error)}`;
			}
			if (realDir !== dir || (realDir !== root && !realDir.startsWith(rootPrefix))) {
				return `Concurrent mutation detected: directory ${relDir || "."} escaped project root (${phase})`;
			}
			if (curStat.mtimeMs !== expectedDirStat.mtimeMs || curStat.ctimeMs !== expectedDirStat.ctimeMs) {
				let currentEntries: string[];
				try {
					currentEntries = readdirSync(dir).sort();
				} catch (error) {
					return `Failed to re-read directory ${relDir || "."} (${phase}): ${errorMessage(error)}`;
				}
				if (!relevantNamesEqual(baselineEntries, currentEntries)) {
					return `Concurrent mutation detected in directory ${relDir || "."} (${phase})`;
				}
			}
			return undefined;
		};

		let entries: string[];
		try {
			entries = readdirSync(dir).sort();
		} catch (error) {
			return `Failed to read directory ${relDir || "."}: ${errorMessage(error)}`;
		}

		const postReaddirErr = verifyDirectory("after readdir", entries);
		if (postReaddirErr) return postReaddirErr;

		for (const name of entries) {
			const timeErr = timeExceeded();
			if (timeErr) return timeErr;

			const relPosix = relDir ? posix.join(relDir, name) : name;
			if (isExcludedEntry(relPosix, name)) continue;

			const full = join(dir, name);
			let stat: Stats;
			try {
				stat = lstatSync(full);
			} catch (error) {
				if (isEnoent(error)) {
					return `Concurrent mutation detected: ${relPosix} disappeared during snapshot`;
				}
				return `Failed to stat ${relPosix}: ${errorMessage(error)}`;
			}

			if (stat.isDirectory()) {
				if (matchers && !shouldDescendDir(relPosix, matchers)) continue;
				const err = walk(full, relPosix, stat, readBuffer);
				if (err) return err;
				continue;
			}

			if (matchers && !matchesScope(relPosix, matchers)) continue;

			fileCount++;
			if (fileCount > maxFiles) {
				return `Snapshot exceeded ${maxFiles} files`;
			}

			if (stat.isSymbolicLink()) {
				options?.onBeforeRead?.(relPosix, full, "symlink");
				let target: string;
				try {
					target = readlinkSync(full);
				} catch (error) {
					if (isEnoent(error) || (error as { code?: unknown } | undefined)?.code === "EINVAL") {
						return `Concurrent mutation detected on symlink ${relPosix}: ${errorMessage(error)}`;
					}
					return `Failed to read symlink ${relPosix}: ${errorMessage(error)}`;
				}
				let afterStat: Stats;
				try {
					afterStat = lstatSync(full);
				} catch (error) {
					return `Concurrent mutation detected on symlink ${relPosix}: ${errorMessage(error)}`;
				}
				if (!afterStat.isSymbolicLink() || !statsMatch(stat, afterStat)) {
					return `Concurrent mutation detected on symlink ${relPosix}`;
				}
				const targetBytes = Buffer.byteLength(target, "utf8");
				if (targetBytes > maxBytes || totalBytes + targetBytes > maxBytes) {
					return `Snapshot exceeded ${maxBytes} bytes`;
				}
				totalBytes += targetBytes;
				const sha256 = createHash("sha256").update(target, "utf8").digest("hex");
				files[relPosix] = {
					kind: "symlink",
					target,
					sha256,
					size: targetBytes,
				};
				continue;
			}

			if (!stat.isFile()) {
				files[relPosix] = { kind: "other" };
				continue;
			}

			if (stat.size > maxBytes || totalBytes + stat.size > maxBytes) {
				return `Snapshot exceeded ${maxBytes} bytes`;
			}

			const executable = SUPPORTS_EXECUTABLE_MODE ? (stat.mode & 0o111) !== 0 : undefined;
			const nowWallMs = Date.now();
			const cacheSafe = Boolean(cache && nowWallMs - stat.mtimeMs >= 2000 && nowWallMs - stat.ctimeMs >= 2000);
			const cached = cacheSafe ? cache!.get(full) : undefined;
			if (
				cached
				&& cached.dev === stat.dev
				&& cached.ino === stat.ino
				&& cached.size === stat.size
				&& cached.mtimeMs === stat.mtimeMs
				&& cached.ctimeMs === stat.ctimeMs
				&& (cached.mode === undefined || cached.mode === stat.mode)
			) {
				cache!.delete(full);
				cache!.set(full, cached);
				totalBytes += cached.size;
				files[relPosix] = {
					kind: "file",
					sha256: cached.sha256,
					size: cached.size,
					...(executable !== undefined ? { executable } : {}),
				};
				continue;
			}

			options?.onBeforeRead?.(relPosix, full, "file");

			let fd: number;
			try {
				fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			} catch (error) {
				if (isConcurrentOpenError(error)) {
					return `Concurrent mutation detected on ${relPosix}: ${errorMessage(error)}`;
				}
				return `Failed to read ${relPosix}: ${errorMessage(error)}`;
			}

			const hash = createHash("sha256");
			let bytesRead = 0;
			let afterFdStat: Stats;
			try {
				const openFdStat = fstatSync(fd);
				if (!openFdStat.isFile() || !statsMatch(stat, openFdStat)) {
					return `Concurrent mutation detected on ${relPosix}`;
				}
				let chunkIndex = 0;
				while (true) {
					const chunkTimeErr = timeExceeded();
					if (chunkTimeErr) return chunkTimeErr;
					const n = readSync(fd, readBuffer, 0, readBuffer.length, null);
					if (n === 0) break;
					bytesRead += n;
					if (totalBytes + bytesRead > maxBytes) {
						return `Snapshot exceeded ${maxBytes} bytes`;
					}
					if (bytesRead > stat.size) {
						return `Concurrent mutation detected on ${relPosix}: file grew during read`;
					}
					hash.update(readBuffer.subarray(0, n));
					options?.onReadChunk?.(relPosix, full, chunkIndex++);
				}
				afterFdStat = fstatSync(fd);
			} catch (error) {
				return `Failed to read ${relPosix}: ${errorMessage(error)}`;
			} finally {
				try { closeSync(fd); } catch { /* ignore close error */ }
			}

			let afterPathStat: Stats;
			try {
				afterPathStat = lstatSync(full);
			} catch (error) {
				if (isEnoent(error)) {
					return `Concurrent mutation detected: ${relPosix} disappeared during read`;
				}
				return `Failed to stat ${relPosix} after read: ${errorMessage(error)}`;
			}

			if (
				!afterFdStat.isFile()
				|| !afterPathStat.isFile()
				|| bytesRead !== stat.size
				|| !statsMatch(stat, afterFdStat)
				|| !statsMatch(stat, afterPathStat)
			) {
				return `Concurrent mutation detected on ${relPosix}`;
			}

			totalBytes += bytesRead;
			const sha256 = hash.digest("hex");
			files[relPosix] = {
				kind: "file",
				sha256,
				size: bytesRead,
				...(executable !== undefined ? { executable } : {}),
			};

			if (cacheSafe) {
				if (cache!.has(full)) cache!.delete(full);
				cache!.set(full, {
					dev: stat.dev,
					ino: stat.ino,
					size: bytesRead,
					mtimeMs: stat.mtimeMs,
					ctimeMs: stat.ctimeMs,
					mode: stat.mode,
					sha256,
				});
				while (cache!.size > maxCacheEntries) {
					const oldest = cache!.keys().next().value;
					if (oldest === undefined) break;
					cache!.delete(oldest);
				}
			}
		}

		return verifyDirectory("after walk", entries);
	};

	let rootStat: Stats | undefined;
	let rootWalkErr: string | undefined;
	try {
		rootStat = lstatSync(root);
		if (!rootStat.isDirectory()) {
			rootWalkErr = `Failed to read directory .: project root is not a directory`;
		}
	} catch (error) {
		rootWalkErr = `Failed to read directory .: ${errorMessage(error)}`;
	}

	let walkError = rootWalkErr ?? statPrecheck(root, "", rootStat!);
	if (!walkError) {
		const readBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
		walkError = walk(root, "", rootStat!, readBuffer);
	}
	if (walkError) {
		return finish({
			captured_at,
			project_cwd: root,
			scope_kind: "unknown",
			...(scope !== undefined ? { scope } : {}),
			complete: false,
			reason: walkError,
			...(git_head ? { git_head } : {}),
			files,
		});
	}

	return finish({
		captured_at,
		project_cwd: root,
		scope_kind,
		...(scope !== undefined ? { scope } : {}),
		complete: true,
		...(git_head ? { git_head } : {}),
		files,
	});
}

export function snapshotEntriesEqual(
	a: SnapshotFileEntry | LegacySnapshotFileEntry,
	b: SnapshotFileEntry | LegacySnapshotFileEntry,
): boolean {
	return a.kind === b.kind
		&& a.sha256 === b.sha256
		&& a.size === b.size
		&& a.executable === b.executable
		&& a.target === b.target;
}

export function diffSnapshots(
	a: Record<string, SnapshotFileEntry | LegacySnapshotFileEntry>,
	b: Record<string, SnapshotFileEntry | LegacySnapshotFileEntry>,
): string[] {
	const changed = new Set<string>();
	for (const path of Object.keys(a)) {
		if (!b[path] || !snapshotEntriesEqual(a[path], b[path])) changed.add(path);
	}
	for (const path of Object.keys(b)) {
		if (!a[path]) changed.add(path);
	}
	return [...changed].sort();
}
