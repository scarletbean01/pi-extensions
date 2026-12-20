/** Project factory knowledge (.pi/factory-knowledge/): strict index & shard validation, canonical digest, symlink rejection, and session pinning. */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { canonicalJsonValue } from "./constraints.ts";

export const KNOWLEDGE_INDEX_VERSION = 1;
export const KNOWLEDGE_DIR_NAME = "factory-knowledge";
export const KNOWLEDGE_MAX_TOPICS = 32;
export const KNOWLEDGE_MAX_SHARD_BYTES = 64 * 1024;
export const KNOWLEDGE_MAX_TOTAL_BYTES = 1024 * 1024;
export const KNOWLEDGE_MAX_SUMMARY_BYTES = 256;
export const KNOWLEDGE_DIRECTORY_MAX_BYTES = 512;
export const KNOWLEDGE_TOPIC_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,79}$/;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const TOP_LEVEL_KEYS = new Set(["version", "topics"]);
const INDEX_TOPIC_KEYS = new Set(["id", "path", "summary"]);
const SNAPSHOT_KEYS = new Set(["version", "digest", "topic_ids", "topics"]);
const SNAPSHOT_TOPIC_KEYS = new Set(["id", "path", "summary", "sha256", "bytes"]);
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]|\p{Cf}/u;

export interface FactoryKnowledgeTopicSnapshot {
	id: string;
	path: string;
	summary?: string;
	sha256: string;
	bytes: number;
}

export interface FactoryKnowledgeSnapshot {
	version: 1;
	digest: string;
	topic_ids: string[];
	topics: FactoryKnowledgeTopicSnapshot[];
}

export interface FactoryKnowledgeSummary {
	digest: string;
	topic_ids: string[];
}

export interface LoadedFactoryKnowledge {
	snapshot: FactoryKnowledgeSnapshot;
	shards: ReadonlyMap<string, Buffer>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errMsg(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function sha256Buffer(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

function computeKnowledgeDigest(topics: ReadonlyArray<FactoryKnowledgeTopicSnapshot>): string {
	const canonical = {
		version: KNOWLEDGE_INDEX_VERSION,
		topics: topics.map(topic => ({
			id: topic.id,
			path: topic.path,
			...(topic.summary !== undefined ? { summary: topic.summary } : {}),
			sha256: topic.sha256,
			bytes: topic.bytes,
		})),
	};
	return createHash("sha256").update(canonicalJsonValue(canonical), "utf8").digest("hex");
}

function assertSafeSummary(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.isWellFormed() || !value.trim()) {
		throw new Error(`${label} must be a non-empty well-formed UTF-8 string`);
	}
	if (CONTROL_CHAR_PATTERN.test(value)) {
		throw new Error(`${label} cannot contain control characters, newlines, tabs, or format characters`);
	}
	const bytes = Buffer.byteLength(value, "utf8");
	if (bytes > KNOWLEDGE_MAX_SUMMARY_BYTES) {
		throw new Error(`${label} exceeds maximum ${KNOWLEDGE_MAX_SUMMARY_BYTES} UTF-8 bytes (${bytes} bytes)`);
	}
	return value;
}

function validateRelativeShardPath(rawPath: unknown, label: string): string {
	if (typeof rawPath !== "string" || !rawPath.isWellFormed() || !rawPath.trim()) {
		throw new Error(`${label} must be a non-empty relative path string`);
	}
	if (CONTROL_CHAR_PATTERN.test(rawPath)) {
		throw new Error(`${label} contains disallowed control characters`);
	}
	if (isAbsolute(rawPath) || rawPath.startsWith("/") || rawPath.includes("\\")) {
		throw new Error(`${label} must be a relative POSIX path within ${KNOWLEDGE_DIR_NAME}: ${JSON.stringify(rawPath)}`);
	}
	const segments = rawPath.split("/");
	if (segments.some(seg => seg === "" || seg === "." || seg === "..")) {
		throw new Error(`${label} cannot contain empty, '.', or '..' path segments: ${JSON.stringify(rawPath)}`);
	}
	if (rawPath === "index.json") {
		throw new Error(`${label} cannot point to index.json`);
	}
	return rawPath;
}

function assertNoSymlinkSegments(baseDir: string, relativePath: string, label: string): void {
	let current = baseDir;
	const segments = relativePath.split("/");
	for (let i = 0; i < segments.length; i++) {
		current = join(current, segments[i]!);
		let stat;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error(`${label}: missing file or directory ${current}`);
			}
			throw new Error(`${label}: cannot inspect ${current} (${errMsg(error)})`);
		}
		if (stat.isSymbolicLink()) {
			throw new Error(`${label}: refusing symlink ${current}`);
		}
		if (i < segments.length - 1) {
			if (!stat.isDirectory()) {
				throw new Error(`${label}: expected directory at ${current}`);
			}
		} else if (!stat.isFile()) {
			throw new Error(`${label}: refusing non-regular file ${current}`);
		}
	}
}

function readRegularUtf8File(filePath: string, maxBytes: number, label: string): Buffer {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile()) {
			throw new Error(`${label}: refusing non-regular file ${filePath}`);
		}
		if (fdStat.size > maxBytes) {
			throw new Error(`${label}: file exceeds maximum ${maxBytes} bytes (${fdStat.size} bytes)`);
		}
		const rawBytes = readFileSync(fd);
		if (rawBytes.byteLength > maxBytes) {
			throw new Error(`${label}: file exceeds maximum ${maxBytes} bytes (${rawBytes.byteLength} bytes)`);
		}
		try {
			new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
		} catch (error) {
			throw new Error(`${label}: file contains malformed UTF-8 (${errMsg(error)})`);
		}
		return rawBytes;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* ignore */ }
		}
	}
}

function validateIndexEntries(
	sourceLabel: string,
	rawIndex: unknown,
): Array<{ id: string; path: string; summary?: string }> {
	if (!isPlainRecord(rawIndex)) {
		throw new Error(`${sourceLabel}: knowledge index must be a JSON object`);
	}
	for (const key of Object.keys(rawIndex)) {
		if (!TOP_LEVEL_KEYS.has(key)) {
			throw new Error(`${sourceLabel}: unknown key ${JSON.stringify(key)}`);
		}
	}
	if (rawIndex.version !== KNOWLEDGE_INDEX_VERSION) {
		throw new Error(`${sourceLabel}: unsupported knowledge index version ${JSON.stringify(rawIndex.version)} (expected ${KNOWLEDGE_INDEX_VERSION})`);
	}
	if (!Array.isArray(rawIndex.topics)) {
		throw new Error(`${sourceLabel}: topics must be an array`);
	}
	if (rawIndex.topics.length > KNOWLEDGE_MAX_TOPICS) {
		throw new Error(`${sourceLabel}: topic count (${rawIndex.topics.length}) exceeds maximum ${KNOWLEDGE_MAX_TOPICS}`);
	}

	const seenIds = new Map<string, number>();
	const seenPaths = new Map<string, number>();
	const entries: Array<{ id: string; path: string; summary?: string }> = [];

	for (let i = 0; i < rawIndex.topics.length; i++) {
		const rawTopic = rawIndex.topics[i];
		if (!isPlainRecord(rawTopic)) {
			throw new Error(`${sourceLabel}: topic entry #${i + 1} must be an object`);
		}
		const topicLabel = typeof rawTopic.id === "string" && rawTopic.id.trim()
			? `topic ${JSON.stringify(rawTopic.id)} (entry #${i + 1})`
			: `topic entry #${i + 1}`;
		for (const key of Object.keys(rawTopic)) {
			if (!INDEX_TOPIC_KEYS.has(key)) {
				throw new Error(`${sourceLabel}: ${topicLabel} has unknown key ${JSON.stringify(key)}`);
			}
		}
		if (typeof rawTopic.id !== "string" || !KNOWLEDGE_TOPIC_ID_PATTERN.test(rawTopic.id)) {
			throw new Error(`${sourceLabel}: ${topicLabel} id must be 1–80 characters matching ${KNOWLEDGE_TOPIC_ID_PATTERN}`);
		}
		const normalizedId = rawTopic.id.toLowerCase();
		const priorId = seenIds.get(normalizedId);
		if (priorId !== undefined) {
			throw new Error(`${sourceLabel}: duplicate topic id ${JSON.stringify(rawTopic.id)} at entry #${i + 1} (conflicts with entry #${priorId + 1})`);
		}
		seenIds.set(normalizedId, i);

		const shardPath = validateRelativeShardPath(rawTopic.path, `${sourceLabel}: ${topicLabel} path`);
		const priorPath = seenPaths.get(shardPath);
		if (priorPath !== undefined) {
			throw new Error(`${sourceLabel}: duplicate topic path ${JSON.stringify(shardPath)} at entry #${i + 1} (conflicts with entry #${priorPath + 1})`);
		}
		seenPaths.set(shardPath, i);

		let summary: string | undefined;
		if (rawTopic.summary !== undefined) {
			summary = assertSafeSummary(rawTopic.summary, `${sourceLabel}: ${topicLabel} summary`);
		}

		entries.push({
			id: rawTopic.id,
			path: shardPath,
			...(summary !== undefined ? { summary } : {}),
		});
	}
	return entries;
}

/**
 * Read and validate `<projectCwd>/.pi/factory-knowledge/index.json` and all referenced shards once
 * without following symlinks. Returns `undefined` when `.pi` or `.pi/factory-knowledge` is absent;
 * fails closed on any symlink, missing index, cap overflow, malformed entry, or unreadable shard.
 */
export function readProjectKnowledge(projectCwd: string): LoadedFactoryKnowledge | undefined {
	let realCwd: string;
	try {
		realCwd = realpathSync(projectCwd);
	} catch (error) {
		throw new Error(`Cannot resolve project_cwd for factory knowledge: ${errMsg(error)}`);
	}

	const piDir = join(realCwd, ".pi");
	let piStat;
	try {
		piStat = lstatSync(piDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}

	const knowledgeDir = join(piDir, KNOWLEDGE_DIR_NAME);
	let kStat;
	try {
		kStat = lstatSync(knowledgeDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
			if (!piStat.isSymbolicLink() && !piStat.isDirectory()) {
				throw new Error(`.pi is not a directory: ${piDir}`);
			}
			return undefined;
		}
		throw error;
	}

	if (piStat.isSymbolicLink()) {
		throw new Error(`Refusing symlinked .pi directory for factory knowledge: ${piDir}`);
	}
	if (!piStat.isDirectory()) {
		throw new Error(`.pi is not a directory: ${piDir}`);
	}
	if (kStat.isSymbolicLink()) {
		throw new Error(`Refusing symlinked factory-knowledge directory: ${knowledgeDir}`);
	}
	if (!kStat.isDirectory()) {
		throw new Error(`${KNOWLEDGE_DIR_NAME} is not a directory: ${knowledgeDir}`);
	}

	const indexPath = join(knowledgeDir, "index.json");
	assertNoSymlinkSegments(knowledgeDir, "index.json", indexPath);
	const indexBytes = readRegularUtf8File(indexPath, KNOWLEDGE_MAX_TOTAL_BYTES, indexPath);
	let parsedIndex: unknown;
	try {
		parsedIndex = JSON.parse(indexBytes.toString("utf8"));
	} catch (error) {
		throw new Error(`${indexPath}: knowledge index contains invalid JSON (${errMsg(error)})`);
	}

	const entries = validateIndexEntries(indexPath, parsedIndex);
	const topics: FactoryKnowledgeTopicSnapshot[] = [];
	const shards = new Map<string, Buffer>();
	let totalBytes = 0;

	for (const entry of entries) {
		const shardLabel = `${indexPath} topic ${JSON.stringify(entry.id)}`;
		assertNoSymlinkSegments(knowledgeDir, entry.path, shardLabel);
		const shardFile = join(knowledgeDir, entry.path);
		const shardBytes = readRegularUtf8File(shardFile, KNOWLEDGE_MAX_SHARD_BYTES, shardLabel);
		totalBytes += shardBytes.byteLength;
		if (totalBytes > KNOWLEDGE_MAX_TOTAL_BYTES) {
			throw new Error(`${knowledgeDir}: total knowledge shard bytes (${totalBytes}) exceed maximum ${KNOWLEDGE_MAX_TOTAL_BYTES} bytes`);
		}
		shards.set(entry.path, shardBytes);
		topics.push({
			id: entry.id,
			path: entry.path,
			...(entry.summary !== undefined ? { summary: entry.summary } : {}),
			sha256: sha256Buffer(shardBytes),
			bytes: shardBytes.byteLength,
		});
	}

	const snapshot: FactoryKnowledgeSnapshot = {
		version: KNOWLEDGE_INDEX_VERSION,
		digest: computeKnowledgeDigest(topics),
		topic_ids: topics.map(t => t.id),
		topics,
	};
	return { snapshot, shards };
}

/** Validate a persisted `factory_knowledge` snapshot inside a manifest or worker config, verifying digest and `topic_ids`. */
export function parseFactoryKnowledgeSnapshot(raw: unknown, label = "factory_knowledge"): FactoryKnowledgeSnapshot {
	if (!isPlainRecord(raw)) {
		throw new Error(`${label} must be an object`);
	}
	for (const key of Object.keys(raw)) {
		if (!SNAPSHOT_KEYS.has(key)) {
			throw new Error(`${label} has unknown key ${JSON.stringify(key)}`);
		}
	}
	if (raw.version !== KNOWLEDGE_INDEX_VERSION) {
		throw new Error(`Unsupported ${label} version ${JSON.stringify(raw.version)}`);
	}
	if (typeof raw.digest !== "string" || !SHA256_HEX.test(raw.digest)) {
		throw new Error(`${label}.digest must be a 64-character lowercase hex SHA-256 digest`);
	}
	if (!Array.isArray(raw.topic_ids) || raw.topic_ids.some(id => typeof id !== "string" || !KNOWLEDGE_TOPIC_ID_PATTERN.test(id))) {
		throw new Error(`${label}.topic_ids must be an array of valid topic IDs`);
	}
	if (!Array.isArray(raw.topics)) {
		throw new Error(`${label}.topics must be an array`);
	}
	if (raw.topics.length > KNOWLEDGE_MAX_TOPICS) {
		throw new Error(`${label}.topics exceeds maximum ${KNOWLEDGE_MAX_TOPICS}`);
	}

	const seenIds = new Map<string, number>();
	const seenPaths = new Map<string, number>();
	const topics: FactoryKnowledgeTopicSnapshot[] = [];
	let totalBytes = 0;

	for (let i = 0; i < raw.topics.length; i++) {
		const item = raw.topics[i];
		if (!isPlainRecord(item)) {
			throw new Error(`${label}.topics[${i}] must be an object`);
		}
		for (const key of Object.keys(item)) {
			if (!SNAPSHOT_TOPIC_KEYS.has(key)) {
				throw new Error(`${label}.topics[${i}] has unknown key ${JSON.stringify(key)}`);
			}
		}
		if (typeof item.id !== "string" || !KNOWLEDGE_TOPIC_ID_PATTERN.test(item.id)) {
			throw new Error(`${label}.topics[${i}].id is invalid`);
		}
		const normId = item.id.toLowerCase();
		if (seenIds.has(normId)) {
			throw new Error(`${label}: duplicate topic id ${JSON.stringify(item.id)}`);
		}
		seenIds.set(normId, i);

		const shardPath = validateRelativeShardPath(item.path, `${label}.topics[${i}].path`);
		if (seenPaths.has(shardPath)) {
			throw new Error(`${label}: duplicate topic path ${JSON.stringify(shardPath)}`);
		}
		seenPaths.set(shardPath, i);

		const summary = item.summary !== undefined
			? assertSafeSummary(item.summary, `${label}.topics[${i}].summary`)
			: undefined;

		if (typeof item.sha256 !== "string" || !SHA256_HEX.test(item.sha256)) {
			throw new Error(`${label}.topics[${i}].sha256 must be a 64-character lowercase hex SHA-256 digest`);
		}
		if (typeof item.bytes !== "number" || !Number.isInteger(item.bytes) || item.bytes < 0 || item.bytes > KNOWLEDGE_MAX_SHARD_BYTES) {
			throw new Error(`${label}.topics[${i}].bytes must be an integer between 0 and ${KNOWLEDGE_MAX_SHARD_BYTES}`);
		}
		totalBytes += item.bytes;
		if (totalBytes > KNOWLEDGE_MAX_TOTAL_BYTES) {
			throw new Error(`${label}: total shard bytes (${totalBytes}) exceed maximum ${KNOWLEDGE_MAX_TOTAL_BYTES}`);
		}

		topics.push({
			id: item.id,
			path: shardPath,
			...(summary !== undefined ? { summary } : {}),
			sha256: item.sha256,
			bytes: item.bytes,
		});
	}

	const expectedDigest = computeKnowledgeDigest(topics);
	if (raw.digest !== expectedDigest) {
		throw new Error(`${label} digest mismatch (recorded ${raw.digest}, computed ${expectedDigest})`);
	}
	const expectedTopicIds = topics.map(t => t.id);
	if (raw.topic_ids.length !== expectedTopicIds.length || raw.topic_ids.some((id, idx) => id !== expectedTopicIds[idx])) {
		throw new Error(`${label} topic_ids mismatch (recorded ${JSON.stringify(raw.topic_ids)}, topics ${JSON.stringify(expectedTopicIds)})`);
	}

	return {
		version: KNOWLEDGE_INDEX_VERSION,
		digest: raw.digest,
		topic_ids: expectedTopicIds,
		topics,
	};
}

function writeAtomicBuffer(filePath: string, data: Buffer, durable: boolean): void {
	const dir = dirname(filePath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${randomUUID()}.tmp`;
	let fd: number | undefined;
	try {
		fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
		writeFileSync(fd, data);
		if (durable) fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, filePath);
	} catch (error) {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* ignore */ }
		}
		try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
		throw error;
	}
}

/**
 * Copy validated factory knowledge index and shards into `<sessionDir>/factory-knowledge/` before any Host starts.
 */
export function pinFactoryKnowledgeToSession(
	sessionDir: string,
	loaded: LoadedFactoryKnowledge,
	durable = false,
): void {
	const targetDir = join(sessionDir, KNOWLEDGE_DIR_NAME);
	mkdirSync(targetDir, { recursive: true, mode: 0o700 });
	const indexPayload = {
		version: KNOWLEDGE_INDEX_VERSION,
		topics: loaded.snapshot.topics.map(t => ({
			id: t.id,
			path: t.path,
			...(t.summary !== undefined ? { summary: t.summary } : {}),
		})),
	};
	writeAtomicBuffer(
		join(targetDir, "index.json"),
		Buffer.from(JSON.stringify(indexPayload, null, 2) + "\n", "utf8"),
		durable,
	);
	for (const topic of loaded.snapshot.topics) {
		const buf = loaded.shards.get(topic.path);
		if (!buf) {
			throw new Error(`Missing validated shard buffer for knowledge topic ${JSON.stringify(topic.id)} (${topic.path})`);
		}
		writeAtomicBuffer(join(targetDir, topic.path), buf, durable);
	}
}

/**
 * Verify that `<sessionDir>/factory-knowledge/` exists, has no symlinks, and matches `snapshot` byte-for-byte via SHA-256.
 */
export function verifyPinnedFactoryKnowledge(
	sessionDir: string,
	snapshot: FactoryKnowledgeSnapshot,
): void {
	const targetDir = join(sessionDir, KNOWLEDGE_DIR_NAME);
	let dirStat;
	try {
		dirStat = lstatSync(targetDir);
	} catch (error) {
		throw new Error(`Missing pinned factory-knowledge directory in session: ${targetDir} (${errMsg(error)})`);
	}
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Invalid pinned factory-knowledge directory in session: ${targetDir}`);
	}

	const indexFile = join(targetDir, "index.json");
	assertNoSymlinkSegments(targetDir, "index.json", "pinned factory-knowledge index");
	const indexBuf = readRegularUtf8File(indexFile, KNOWLEDGE_MAX_TOTAL_BYTES, "pinned factory-knowledge index");
	let parsedIndex: unknown;
	try {
		parsedIndex = JSON.parse(indexBuf.toString("utf8"));
	} catch (error) {
		throw new Error(`Pinned factory-knowledge index contains invalid JSON (${errMsg(error)})`);
	}
	const entries = validateIndexEntries(indexFile, parsedIndex);
	if (entries.length !== snapshot.topics.length) {
		throw new Error(`Pinned factory-knowledge topic count mismatch (expected ${snapshot.topics.length}, got ${entries.length})`);
	}

	const verifiedTopics: FactoryKnowledgeTopicSnapshot[] = [];
	let totalBytes = 0;
	for (let i = 0; i < snapshot.topics.length; i++) {
		const expected = snapshot.topics[i]!;
		const actualEntry = entries[i]!;
		if (actualEntry.id !== expected.id || actualEntry.path !== expected.path || actualEntry.summary !== expected.summary) {
			throw new Error(`Pinned factory-knowledge index entry #${i + 1} does not match manifest snapshot`);
		}
		assertNoSymlinkSegments(targetDir, expected.path, `pinned knowledge topic ${JSON.stringify(expected.id)}`);
		const shardBuf = readRegularUtf8File(join(targetDir, expected.path), KNOWLEDGE_MAX_SHARD_BYTES, `pinned knowledge topic ${JSON.stringify(expected.id)}`);
		totalBytes += shardBuf.byteLength;
		if (totalBytes > KNOWLEDGE_MAX_TOTAL_BYTES) {
			throw new Error(`Pinned factory-knowledge total bytes exceed maximum ${KNOWLEDGE_MAX_TOTAL_BYTES}`);
		}
		const actualSha = sha256Buffer(shardBuf);
		if (actualSha !== expected.sha256 || shardBuf.byteLength !== expected.bytes) {
			throw new Error(`Pinned factory-knowledge shard ${JSON.stringify(expected.id)} digest mismatch (expected ${expected.sha256}, got ${actualSha})`);
		}
		verifiedTopics.push({
			id: actualEntry.id,
			path: actualEntry.path,
			...(actualEntry.summary !== undefined ? { summary: actualEntry.summary } : {}),
			sha256: actualSha,
			bytes: shardBuf.byteLength,
		});
	}

	const actualDigest = computeKnowledgeDigest(verifiedTopics);
	if (actualDigest !== snapshot.digest) {
		throw new Error(`Pinned factory-knowledge digest mismatch (expected ${snapshot.digest}, got ${actualDigest})`);
	}
}

/**
 * Read one verified shard buffer from `<sessionDir>/factory-knowledge/` by topic ID.
 * Never reads from `project_cwd`; rejects missing knowledge, unknown topics, symlinks, and digest mismatches.
 */
export function readPinnedKnowledgeShard(
	sessionDir: string,
	snapshot: FactoryKnowledgeSnapshot | undefined,
	topic: string,
): { entry: FactoryKnowledgeTopicSnapshot; path: string; buffer: Buffer } {
	if (!snapshot || snapshot.topics.length === 0) {
		throw new Error("No factory knowledge is pinned for this run");
	}
	if (!topic || typeof topic !== "string" || !topic.trim()) {
		throw new Error("topic is required when kind is \"knowledge\"");
	}
	const entry = snapshot.topics.find(t => t.id === topic);
	if (!entry) {
		throw new Error(`Unknown knowledge topic: ${JSON.stringify(topic)} (available: ${snapshot.topic_ids.join(", ")})`);
	}
	const targetDir = join(sessionDir, KNOWLEDGE_DIR_NAME);
	let dirStat;
	try {
		dirStat = lstatSync(targetDir);
	} catch (error) {
		throw new Error(`Missing pinned factory-knowledge directory in session: ${targetDir} (${errMsg(error)})`);
	}
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Invalid pinned factory-knowledge directory in session: ${targetDir}`);
	}
	const label = `pinned knowledge topic ${JSON.stringify(entry.id)}`;
	assertNoSymlinkSegments(targetDir, entry.path, label);
	const shardPath = join(targetDir, entry.path);
	const buffer = readRegularUtf8File(shardPath, KNOWLEDGE_MAX_SHARD_BYTES, label);
	const actualSha = sha256Buffer(buffer);
	if (actualSha !== entry.sha256 || buffer.byteLength !== entry.bytes) {
		throw new Error(`Pinned factory-knowledge shard ${JSON.stringify(entry.id)} digest mismatch (expected ${entry.sha256}, got ${actualSha})`);
	}
	return { entry, path: shardPath, buffer };
}

/** True when either the task input or worker config pins at least one factory knowledge topic. */
export function hasPinnedKnowledge(
	config: { factory_knowledge?: { topic_ids: ReadonlyArray<string> } },
	taskInput?: { brief: { factory_knowledge?: { topic_ids: ReadonlyArray<string> } } },
): boolean {
	return (taskInput?.brief.factory_knowledge?.topic_ids.length ?? config.factory_knowledge?.topic_ids.length ?? 0) > 0;
}

/** Single-line summary of factory knowledge for status, dry-run, and report views. */
export function formatFactoryKnowledgeSummary(summary: Pick<FactoryKnowledgeSnapshot, "digest" | "topic_ids">): string {
	const topics = summary.topic_ids.length > 0 ? summary.topic_ids.join(", ") : "none";
	return `digest ${summary.digest}; topics (${summary.topic_ids.length}): ${topics}`;
}

/**
 * Format a single bounded topic-ID directory line (<= 512 UTF-8 bytes) for the shared run brief.
 * Returns `undefined` when `topicIds` is empty.
 * When `options.pinnedIndexPath` is set (delegate nodes without `bootstrap_read_input`), renders a
 * file-based retrieval instruction pointing at the pinned session copy instead of `bootstrap_read_input`.
 */
export function formatKnowledgeDirectoryLine(
	topicIds: ReadonlyArray<string>,
	options?: { pinnedIndexPath?: string },
): string | undefined {
	if (topicIds.length === 0) return undefined;
	let prefix = 'Factory knowledge topics (retrieve via bootstrap_read_input({ kind: "knowledge", topic: "<id>" })): ';
	if (options?.pinnedIndexPath) {
		const candidatePrefix = `Factory knowledge topics (read ${options.pinnedIndexPath} for shard paths): `;
		prefix = Buffer.byteLength(`${candidatePrefix}(${topicIds.length} topic(s))`, "utf8") <= KNOWLEDGE_DIRECTORY_MAX_BYTES
			? candidatePrefix
			: "Factory knowledge topics (read pinned factory-knowledge/index.json in session dir for shard paths): ";
	}
	const included: string[] = [];
	for (let i = 0; i < topicIds.length; i++) {
		const nextIncluded = [...included, topicIds[i]!];
		const remaining = topicIds.length - i - 1;
		const suffix = remaining > 0 ? ` (+${remaining} more)` : "";
		const candidate = `${prefix}${nextIncluded.join(", ")}${suffix}`;
		if (Buffer.byteLength(candidate, "utf8") <= KNOWLEDGE_DIRECTORY_MAX_BYTES) {
			included.push(topicIds[i]!);
		} else {
			break;
		}
	}
	if (included.length === 0) {
		return `${prefix}(${topicIds.length} topic(s))`;
	}
	return included.length === topicIds.length
		? `${prefix}${included.join(", ")}`
		: `${prefix}${included.join(", ")} (+${topicIds.length - included.length} more)`;
}
