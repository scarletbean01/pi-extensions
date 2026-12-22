/** Durable file-backed steering notes: validation, scrubbing, atomic note/cancel storage, exclusive claims, and pure state projection. */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, opendirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveRunnerCapabilities } from "./node-runner-capabilities.ts";
import type { ExecutionState } from "./outcomes.ts";
import {
	assertNoSymlinkPath, assertSimpleIdentifier, assertTaskId, atomicJson, createDurableDirectoryPath,
	dispositionPath, errorMessage, isLexicallyContainedPath, isRecord, pathEntryExists, publishExclusive, readStartupJson, resultPath, withSyncRunLock,
	type AgentLaunch, type BootstrapManifest, type NodeKind,
} from "./session-store.ts";
import { cancelPath, outcomeClaimPath, runCancelPath } from "./cancellation.ts";

export const STEERING_VERSION = 1 as const;
export const STEERING_DIR_NAME = "steering";
export const STEERING_NOTE_MAX_CHARS = 2000;
export const STEERING_MAX_NOTES_PER_RUN = 200;
export const STEERING_DISPLAY_MAX_CHARS = 240;
export const STEERING_MAX_RECORD_BYTES = 64 * 1024;

export class SteeringDirectoryCapError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SteeringDirectoryCapError";
	}
}

export class MissingSteeringSessionError extends Error {
	readonly cleaned: boolean;
	constructor(taskId: string, cleaned = false) {
		super(`Run "${taskId}" session folder no longer exists; steering is unavailable`);
		this.name = "MissingSteeringSessionError";
		this.cleaned = cleaned;
	}
}

export const LAUNCH_PANE_STATES: ReadonlySet<AgentLaunch["status"]> = new Set([
	"planned",
	"creating",
	"tab_created",
	"launch_submitted",
]);

class UnsupportedSteeringSchemaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UnsupportedSteeringSchemaError";
	}
}

export const STEERING_DELIVERY_MODES = ["startup", "revision", "steer", "complete_guard"] as const;
export type SteeringDeliveryMode = typeof STEERING_DELIVERY_MODES[number];
/**
 * Projected lifecycle state of a steering note.
 * Note: `"consumed"` means a worker attempt has durably written an exclusive `.claim.json`
 * record for the note (just before returning the turn message), guaranteeing at-most-once delivery.
 */
export type SteeringEffectiveState = "pending" | "consumed" | "cancelled" | "unconsumed";

export interface SteeringNoteRecord {
	version: 1;
	note_id: string;
	seq: number;
	task_id: string;
	run_token: string;
	node_id: string;
	instance_id: string;
	created_at: string;
	author: "human";
	text: string;
}

export interface SteeringCancelRecord {
	version: 1;
	note_id: string;
	task_id: string;
	run_token: string;
	cancelled_at: string;
	cancelled_by: "human";
}

export interface SteeringClaimRecord {
	version: 1;
	note_id: string;
	task_id: string;
	run_token: string;
	node_id: string;
	instance_id: string;
	attempt_id: string;
	claimed_at: string;
	delivery_mode: SteeringDeliveryMode;
}

export interface ProjectedSteeringNote {
	note_id: string;
	seq: number;
	task_id: string;
	node_id: string;
	instance_id: string;
	created_at: string;
	author: "human";
	text: string;
	state: SteeringEffectiveState;
	attempt_id?: string;
	claimed_at?: string;
	delivery_mode?: SteeringDeliveryMode;
	cancelled_at?: string;
	durability_unconfirmed?: boolean;
}

export interface SteeringRunContext {
	status: BootstrapManifest["status"];
	phase: string;
	session_dir_removed?: boolean;
	run_cancelled: boolean;
	outcome_terminal: boolean;
	outcome_state?: string;
}

export interface SteeringNodeState {
	node_id: string;
	instance_id: string;
	kind?: NodeKind;
	execution: ExecutionState;
	parked?: boolean;
	finalized?: boolean;
	wait_reason?: "human" | "upstream_human" | "dependency";
	cancelling?: boolean;
	state?: "pending" | "waiting" | "working" | "done" | "error" | "closed";
	error?: string;
	process_state?: "alive" | "exited" | "unknown";
	resource_status?: AgentLaunch["status"];
	steering_capable?: boolean;
	runtime_steering_notes?: boolean;
	mid_flight_steering?: boolean;
}

export interface SteeringDisplayNote {
	note_id: string;
	node_id: string;
	state: ProjectedSteeringNote["state"];
	created_at: string;
	text: string;
	attempt_id?: string;
	claimed_at?: string;
	cancelled_at?: string;
	delivery_mode?: SteeringDeliveryMode;
}

export type SteeringProjection =
	| {
		available: true;
		total_notes: number;
		displayed_notes: number;
		truncated: boolean;
		pending_count: number;
		consumed_count: number;
		cancelled_count: number;
		unconsumed_count: number;
		nodes: Array<{ node_id: string; pending: number; consumed: number }>;
		notes: SteeringDisplayNote[];
	}
	| { available: false; unavailable_reason: "session_dir_removed" }
	| { available: false; unavailable_reason: "run_evidence_unavailable"; error: string };

const NOTE_KEYS = new Set(["version", "note_id", "seq", "task_id", "run_token", "node_id", "instance_id", "created_at", "author", "text"]);
const CANCEL_KEYS = new Set(["version", "note_id", "task_id", "run_token", "cancelled_at", "cancelled_by"]);
const CLAIM_KEYS = new Set(["version", "note_id", "task_id", "run_token", "node_id", "instance_id", "attempt_id", "claimed_at", "delivery_mode"]);

// Disallows NUL, C0 controls other than \n/\t, DEL, C1 controls, Unicode line/para separators, and bidi/disallowed format characters (allowing U+200D ZWJ for emoji sequences and U+00AD soft hyphen).
const UNSAFE_STEERING_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]|[\p{Cf}--[\u00AD\u200D]]/v;
// Scrubbing pattern matching factory viewer sanitization for display output, preserving U+200D ZWJ and U+00AD soft hyphen.
const SCRUB_CONTROL_AND_FORMAT_RE = /(?:[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u034F\u115F\u1160\u180B-\u180D\u2800\u3164\uFE00-\uFE0D\uFFA0\u2028\u2029\u{E0100}-\u{E01EF}]|[\p{Cf}--[\u00AD\u200D]])+/gv;
const VARIATION_SELECTORS_RE = /[\uFE0E\uFE0F]+/g;
const SPOOFED_TRUNCATION_MARKER_RE = /(?:…\s*)?\[truncated,\s*[0-9\uFF10-\uFF19]+(?:,[0-9\uFF10-\uFF19]+)*\s+characters?\s+omitted\]/gi;
const PATH_DELIM_LOOKAHEAD = String.raw`(?!$|[\s"'<>()\[\]{}\`*,;|\/~]|[A-Za-z]:[\\/]|file:\/\/)`;
const PATH_BODY_CHAR = `(?:[^\\s"'<>()\\[\\]{}\`*,;|]|[,;|]${PATH_DELIM_LOOKAHEAD})`;
const PATH_BODY_NO_SLASH_CHAR = `(?:[^\\s"'<>()\\[\\]{}\`*,;|/]|[,;|]${PATH_DELIM_LOOKAHEAD})`;
const GENERIC_PATH_RE = new RegExp(
	`(^|[^A-Za-z0-9._~/-])((?:file:\\/\\/${PATH_BODY_CHAR}+|\\/(?:${PATH_BODY_NO_SLASH_CHAR}+\\/)+${PATH_BODY_CHAR}*|~[A-Za-z0-9._-]*[\\\\/]${PATH_BODY_CHAR}+|[A-Za-z]:[\\\\/]${PATH_BODY_CHAR}+))`,
	"g",
);
const TRAILING_SENTENCE_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?"]);

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitTrailingSentencePunctuation(token: string): { core: string; trailing: string } {
	let splitAt = token.length;
	while (splitAt > 0 && TRAILING_SENTENCE_PUNCTUATION.has(token[splitAt - 1]!)) {
		splitAt -= 1;
	}
	if (splitAt === 0 || splitAt === token.length) return { core: token, trailing: "" };
	return { core: token.slice(0, splitAt), trailing: token.slice(splitAt) };
}

function scrubPaths(text: string, blockedPaths: readonly string[], redactGenericPaths: boolean): string {
	let cleaned = text;
	const uniquePaths = [...new Set(
		blockedPaths
			.filter(p => typeof p === "string" && p.length > 1)
			.flatMap(p => [p, resolve(p)])
			.filter(p => p !== "/" && p !== "/tmp" && p !== tmpdir()),
	)].sort((a, b) => b.length - a.length);
	for (const blocked of uniquePaths) {
		if (!cleaned.includes(blocked)) continue;
		const re = new RegExp(`${escapeRegExp(blocked)}${PATH_BODY_CHAR}*`, "g");
		cleaned = cleaned.replace(re, match => {
			const { trailing } = splitTrailingSentencePunctuation(match);
			return `[redacted-path]${trailing}`;
		});
	}
	if (redactGenericPaths) {
		cleaned = cleaned.replace(GENERIC_PATH_RE, (_full, lead: string, token: string) => {
			const { trailing } = splitTrailingSentencePunctuation(token);
			return `${lead}[redacted-path]${trailing}`;
		});
	}
	return cleaned;
}

/** Validate and normalize human-authored steering note text on creation. */
export function validateSteeringNoteText(rawText: unknown): string {
	if (typeof rawText !== "string") {
		throw new Error("Steering note text must be a string");
	}
	if (!rawText.isWellFormed()) {
		throw new Error("Steering note text must be well-formed UTF-8");
	}
	if (rawText.includes("\0")) {
		throw new Error("Steering note text cannot contain NUL bytes");
	}
	const normalized = rawText.replace(/\r\n?/g, "\n");
	if (UNSAFE_STEERING_CONTROL_RE.test(normalized)) {
		throw new Error("Steering note text cannot contain escape sequences, unsafe control characters, or bidi/disallowed format characters (newlines, tabs, U+200D ZWJ, and soft hyphens are allowed)");
	}
	const trimmed = normalized.trim();
	if (!trimmed) {
		throw new Error("Steering note text cannot be blank or whitespace-only");
	}
	const codePoints = Array.from(trimmed).length;
	if (codePoints > STEERING_NOTE_MAX_CHARS) {
		throw new Error(`Steering note text exceeds the 2,000-character limit (${codePoints} characters)`);
	}
	return trimmed;
}

/** Shared scrubbed, bounded display helper for /bootsteer list, status, reports, /factory inspect, and the web viewer. */
export function scrubSteeringNoteText(
	value: string,
	options: {
		maxChars?: number;
		blockedPaths?: readonly string[];
		singleLine?: boolean;
		redactGenericPaths?: boolean;
	} = {},
): string {
	const maxChars = options.maxChars ?? STEERING_DISPLAY_MAX_CHARS;
	if (maxChars <= 0) return "";
	const singleLine = options.singleLine ?? true;
	const stripped = String(value ?? "").toWellFormed().replace(VARIATION_SELECTORS_RE, "");
	const preBoundMax = maxChars * 4;
	const rawCps = Array.from(stripped);
	const preBounded = rawCps.length > preBoundMax ? rawCps.slice(0, preBoundMax).join("") : stripped;
	const overflowedPreBound = rawCps.length > preBoundMax;
	let normalized: string;
	if (singleLine) {
		normalized = preBounded
			.replace(/[\r\n\t]+/g, " ")
			.replace(SCRUB_CONTROL_AND_FORMAT_RE, " [ctrl] ")
			.replace(/\s+/g, " ")
			.trim();
	} else {
		normalized = preBounded
			.replace(/\r\n?/g, "\n")
			.replace(SCRUB_CONTROL_AND_FORMAT_RE, (match, offset: number, whole: string) => {
				const before = offset > 0 ? whole[offset - 1]! : "";
				const after = offset + match.length < whole.length ? whole[offset + match.length]! : "";
				const padLeft = before !== "" && !/\s/.test(before) ? " " : "";
				const padRight = after !== "" && !/\s/.test(after) ? " " : "";
				return `${padLeft}[ctrl]${padRight}`;
			})
			.trim();
	}
	const pathScrubbed = scrubPaths(normalized, options.blockedPaths ?? [], options.redactGenericPaths ?? false)
		.replace(SPOOFED_TRUNCATION_MARKER_RE, "[truncated-marker]");
	const codePoints = Array.from(pathScrubbed);
	if (codePoints.length > maxChars || overflowedPreBound) {
		return maxChars === 1 ? "…" : `${codePoints.slice(0, maxChars - 1).join("")}…`;
	}
	return pathScrubbed;
}

export function steeringDirPath(sessionDir: string): string {
	const dir = join(sessionDir, STEERING_DIR_NAME);
	if (!isLexicallyContainedPath(sessionDir, dir)) {
		throw new Error(`Steering directory escapes session directory: ${dir}`);
	}
	return dir;
}

function steeringRecordPath(sessionDir: string, noteId: string, suffix: ".note.json" | ".cancel.json" | ".claim.json"): string {
	const validId = assertSimpleIdentifier(noteId, "note_id");
	const dir = steeringDirPath(sessionDir);
	const path = join(dir, `${validId}${suffix}`);
	if (!isLexicallyContainedPath(dir, path)) {
		throw new Error(`Steering record path escapes steering directory: ${path}`);
	}
	return path;
}

export function steeringNotePath(sessionDir: string, noteId: string): string {
	return steeringRecordPath(sessionDir, noteId, ".note.json");
}

export function steeringCancelPath(sessionDir: string, noteId: string): string {
	return steeringRecordPath(sessionDir, noteId, ".cancel.json");
}

export function steeringClaimPath(sessionDir: string, noteId: string): string {
	return steeringRecordPath(sessionDir, noteId, ".claim.json");
}

function assertSessionDirectorySafe(sessionDir: string): void {
	assertNoSymlinkPath(sessionDir);
	const st = lstatSync(sessionDir);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error(`Refusing symlinked or non-directory session path: ${sessionDir}`);
	}
}

function ensureSteeringDir(sessionDir: string, durable = false): string {
	assertSessionDirectorySafe(sessionDir);
	const dir = steeringDirPath(sessionDir);
	if (pathEntryExists(dir)) {
		assertNoSymlinkPath(dir);
		const st = lstatSync(dir);
		if (st.isSymbolicLink() || !st.isDirectory()) {
			throw new Error(`Refusing symlinked or non-directory steering path: ${dir}`);
		}
		return dir;
	}
	if (durable) createDurableDirectoryPath(dir);
	else {
		assertNoSymlinkPath(dir);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	return dir;
}

function assertNoUnknownKeys(raw: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) {
			throw new UnsupportedSteeringSchemaError(`Malformed ${label}: unknown field ${JSON.stringify(key)}`);
		}
	}
}

function assertIsoTimestamp(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value))) {
		throw new Error(`Malformed steering record: ${field} must be a valid ISO timestamp`);
	}
	return value;
}

function assertRunMatch(
	recordTaskId: string,
	recordToken: string,
	expected?: { task_id?: string; run_token?: string },
): void {
	if (expected?.task_id !== undefined && recordTaskId !== expected.task_id) {
		throw new Error(`Steering record task_id mismatch (${JSON.stringify(recordTaskId)}, expected ${JSON.stringify(expected.task_id)})`);
	}
	if (expected?.run_token !== undefined && recordToken !== expected.run_token) {
		throw new Error("Steering record run_token mismatch");
	}
}

function parseNoteRecord(
	raw: unknown,
	expectedNoteId: string,
	expected?: { task_id?: string; run_token?: string },
): SteeringNoteRecord {
	if (!isRecord(raw)) throw new Error(`Malformed steering note (${expectedNoteId}): must be an object`);
	assertNoUnknownKeys(raw, NOTE_KEYS, `steering note (${expectedNoteId})`);
	if (raw.version !== STEERING_VERSION) {
		throw new UnsupportedSteeringSchemaError(`Unsupported steering note version ${JSON.stringify(raw.version)} in ${expectedNoteId}`);
	}
	const noteId = assertSimpleIdentifier(raw.note_id, "note_id");
	if (noteId !== expectedNoteId) {
		throw new Error(`Steering note identity mismatch: filename ${JSON.stringify(expectedNoteId)} != note_id ${JSON.stringify(noteId)}`);
	}
	if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq <= 0) {
		throw new Error(`Malformed steering note (${expectedNoteId}): seq must be a positive integer`);
	}
	const taskId = typeof raw.task_id === "string" ? (assertTaskId(raw.task_id), raw.task_id) : (() => { throw new Error(`Malformed steering note (${expectedNoteId}): missing task_id`); })();
	if (typeof raw.run_token !== "string" || !raw.run_token.trim()) {
		throw new Error(`Malformed steering note (${expectedNoteId}): run_token must be a non-empty string`);
	}
	assertRunMatch(taskId, raw.run_token, expected);
	const nodeId = assertSimpleIdentifier(raw.node_id, "node_id");
	const instanceId = assertSimpleIdentifier(raw.instance_id, "instance_id");
	const createdAt = assertIsoTimestamp(raw.created_at, "created_at");
	if (raw.author !== "human") {
		throw new Error(`Malformed steering note (${expectedNoteId}): author must be "human"`);
	}
	const text = validateSteeringNoteText(raw.text);
	return {
		version: 1,
		note_id: noteId,
		seq: raw.seq,
		task_id: taskId,
		run_token: raw.run_token,
		node_id: nodeId,
		instance_id: instanceId,
		created_at: createdAt,
		author: "human",
		text,
	};
}

function parseCancelRecord(
	raw: unknown,
	expectedNoteId: string,
	expected?: { task_id?: string; run_token?: string },
): SteeringCancelRecord {
	if (!isRecord(raw)) throw new Error(`Malformed steering cancellation (${expectedNoteId}): must be an object`);
	assertNoUnknownKeys(raw, CANCEL_KEYS, `steering cancellation (${expectedNoteId})`);
	if (raw.version !== STEERING_VERSION) {
		throw new UnsupportedSteeringSchemaError(`Unsupported steering cancellation version ${JSON.stringify(raw.version)} in ${expectedNoteId}`);
	}
	const noteId = assertSimpleIdentifier(raw.note_id, "note_id");
	if (noteId !== expectedNoteId) {
		throw new Error(`Steering cancellation identity mismatch: filename ${JSON.stringify(expectedNoteId)} != note_id ${JSON.stringify(noteId)}`);
	}
	const taskId = typeof raw.task_id === "string" ? (assertTaskId(raw.task_id), raw.task_id) : (() => { throw new Error(`Malformed steering cancellation (${expectedNoteId}): missing task_id`); })();
	if (typeof raw.run_token !== "string" || !raw.run_token.trim()) {
		throw new Error(`Malformed steering cancellation (${expectedNoteId}): run_token must be a non-empty string`);
	}
	assertRunMatch(taskId, raw.run_token, expected);
	const cancelledAt = assertIsoTimestamp(raw.cancelled_at, "cancelled_at");
	if (raw.cancelled_by !== "human") {
		throw new Error(`Malformed steering cancellation (${expectedNoteId}): cancelled_by must be "human"`);
	}
	return {
		version: 1,
		note_id: noteId,
		task_id: taskId,
		run_token: raw.run_token,
		cancelled_at: cancelledAt,
		cancelled_by: "human",
	};
}

function parseClaimRecord(
	raw: unknown,
	expectedNoteId: string,
	expected?: { task_id?: string; run_token?: string },
): SteeringClaimRecord {
	if (!isRecord(raw)) throw new Error(`Malformed steering claim (${expectedNoteId}): must be an object`);
	assertNoUnknownKeys(raw, CLAIM_KEYS, `steering claim (${expectedNoteId})`);
	if (raw.version !== STEERING_VERSION) {
		throw new UnsupportedSteeringSchemaError(`Unsupported steering claim version ${JSON.stringify(raw.version)} in ${expectedNoteId}`);
	}
	const noteId = assertSimpleIdentifier(raw.note_id, "note_id");
	if (noteId !== expectedNoteId) {
		throw new Error(`Steering claim identity mismatch: filename ${JSON.stringify(expectedNoteId)} != note_id ${JSON.stringify(noteId)}`);
	}
	const taskId = typeof raw.task_id === "string" ? (assertTaskId(raw.task_id), raw.task_id) : (() => { throw new Error(`Malformed steering claim (${expectedNoteId}): missing task_id`); })();
	if (typeof raw.run_token !== "string" || !raw.run_token.trim()) {
		throw new Error(`Malformed steering claim (${expectedNoteId}): run_token must be a non-empty string`);
	}
	assertRunMatch(taskId, raw.run_token, expected);
	const nodeId = assertSimpleIdentifier(raw.node_id, "node_id");
	const instanceId = assertSimpleIdentifier(raw.instance_id, "instance_id");
	const attemptId = assertSimpleIdentifier(raw.attempt_id, "attempt_id");
	const claimedAt = assertIsoTimestamp(raw.claimed_at, "claimed_at");
	if (typeof raw.delivery_mode !== "string" || !(STEERING_DELIVERY_MODES as readonly string[]).includes(raw.delivery_mode)) {
		throw new Error(`Malformed steering claim (${expectedNoteId}): invalid delivery_mode ${JSON.stringify(raw.delivery_mode)}`);
	}
	return {
		version: 1,
		note_id: noteId,
		task_id: taskId,
		run_token: raw.run_token,
		node_id: nodeId,
		instance_id: instanceId,
		attempt_id: attemptId,
		claimed_at: claimedAt,
		delivery_mode: raw.delivery_mode as SteeringDeliveryMode,
	};
}

export interface SteeringRecordSet {
	notes: SteeringNoteRecord[];
	cancels: Map<string, SteeringCancelRecord>;
	claims: Map<string, SteeringClaimRecord>;
}

function isSteeringRecordFilename(name: string): boolean {
	if (!name || name.startsWith(".") || name.startsWith("#")) return false;
	if (name.endsWith("~") || name.endsWith(".tmp") || name.endsWith(".bak") || name.endsWith(".swp") || name.endsWith(".swo")) {
		return false;
	}
	return name.endsWith(".note.json") || name.endsWith(".cancel.json") || name.endsWith(".claim.json");
}

function isForeignNodeRecord(raw: unknown, expected?: { node_id?: string; instance_id?: string }): boolean {
	if (!expected?.instance_id && !expected?.node_id) return false;
	if (!isRecord(raw)) return false;
	if (expected.instance_id !== undefined && typeof raw.instance_id === "string" && raw.instance_id !== expected.instance_id) return true;
	if (expected.node_id !== undefined && typeof raw.node_id === "string" && raw.node_id !== expected.node_id) return true;
	return false;
}

/**
 * Read and validate all durable steering records from `<sessionDir>/steering/`.
 * Missing `steering/` resolves cleanly to an empty record set; non-record files
 * (non-.json, swap/backup files) are ignored; symlinks, orphan claims/cancellations,
 * or malformed JSON fail with explicit validation errors. When `expected.node_id` or
 * `expected.instance_id` is supplied, unknown fields/versions in records belonging
 * to other nodes are ignored instead of aborting the reader's node.
 */
export function readSteeringRecords(
	sessionDir: string,
	expected?: { task_id?: string; run_token?: string; node_id?: string; instance_id?: string },
	options: { maxEntries?: number } = {},
): SteeringRecordSet {
	assertSessionDirectorySafe(sessionDir);
	const dir = steeringDirPath(sessionDir);
	if (!pathEntryExists(dir)) {
		return { notes: [], cancels: new Map(), claims: new Map() };
	}
	assertNoSymlinkPath(dir);
	const dirStat = lstatSync(dir);
	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new Error(`Refusing symlinked or non-directory steering directory: ${dir}`);
	}

	const maxEntries = options.maxEntries;
	if (maxEntries !== undefined && (!Number.isInteger(maxEntries) || maxEntries < 0)) {
		throw new Error("Steering directory maxEntries must be a non-negative integer");
	}
	const directory = opendirSync(dir);
	const entries: string[] = [];
	try {
		for (;;) {
			const entry = directory.readSync();
			if (!entry) break;
			if (maxEntries !== undefined && entries.length >= maxEntries) {
				throw new SteeringDirectoryCapError(`Steering directory entry cap exceeded (${maxEntries})`);
			}
			entries.push(entry.name);
		}
	} finally {
		directory.closeSync();
	}
	entries.sort();
	const noteFiles: string[] = [];
	const cancelFiles: string[] = [];
	const claimFiles: string[] = [];
	for (const name of entries) {
		if (!isSteeringRecordFilename(name)) continue;
		const fullPath = join(dir, name);
		if (!isLexicallyContainedPath(dir, fullPath)) {
			throw new Error(`Steering entry escapes steering directory: ${name}`);
		}
		if (name.endsWith(".note.json")) noteFiles.push(name);
		else if (name.endsWith(".cancel.json")) cancelFiles.push(name);
		else if (name.endsWith(".claim.json")) claimFiles.push(name);
	}

	const notes: SteeringNoteRecord[] = [];
	const notesById = new Map<string, SteeringNoteRecord>();
	const ignoredForeignNoteIds = new Set<string>();
	const seenSeq = new Set<number>();
	const cancels = new Map<string, SteeringCancelRecord>();
	const claims = new Map<string, SteeringClaimRecord>();

	const wrapFileError = (name: string, error: unknown): Error => {
		if (error instanceof SteeringDirectoryCapError || (error as NodeJS.ErrnoException)?.code === "ENOENT") {
			return error as Error;
		}
		const msg = errorMessage(error);
		return msg.includes(name) ? (error instanceof Error ? error : new Error(msg)) : new Error(`Invalid steering record ${name}: ${msg}`);
	};

	for (const name of noteFiles) {
		const fullPath = join(dir, name);
		let raw: unknown;
		try {
			const noteId = assertSimpleIdentifier(name.slice(0, -".note.json".length), "note_id");
			raw = readStartupJson<unknown>(fullPath, `steering note (${name})`, STEERING_MAX_RECORD_BYTES);
			try {
				const note = parseNoteRecord(raw, noteId, expected);
				if (seenSeq.has(note.seq)) {
					throw new Error(`Duplicate steering note sequence number ${note.seq}`);
				}
				seenSeq.add(note.seq);
				notes.push(note);
				notesById.set(note.note_id, note);
			} catch (error) {
				if (error instanceof UnsupportedSteeringSchemaError && isForeignNodeRecord(raw, expected)) {
					ignoredForeignNoteIds.add(noteId);
					continue;
				}
				throw error;
			}
		} catch (error) {
			throw wrapFileError(name, error);
		}
	}

	for (const name of cancelFiles) {
		const fullPath = join(dir, name);
		try {
			const noteId = assertSimpleIdentifier(name.slice(0, -".cancel.json".length), "note_id");
			if (ignoredForeignNoteIds.has(noteId)) continue;
			const raw = readStartupJson<unknown>(fullPath, `steering cancellation (${name})`, STEERING_MAX_RECORD_BYTES);
			try {
				cancels.set(noteId, parseCancelRecord(raw, noteId, expected));
			} catch (error) {
				const note = notesById.get(noteId);
				if (error instanceof UnsupportedSteeringSchemaError && note && isForeignNodeRecord(note, expected)) {
					continue;
				}
				throw error;
			}
		} catch (error) {
			throw wrapFileError(name, error);
		}
	}

	for (const name of claimFiles) {
		const fullPath = join(dir, name);
		try {
			const noteId = assertSimpleIdentifier(name.slice(0, -".claim.json".length), "note_id");
			if (ignoredForeignNoteIds.has(noteId)) continue;
			const raw = readStartupJson<unknown>(fullPath, `steering claim (${name})`, STEERING_MAX_RECORD_BYTES);
			try {
				claims.set(noteId, parseClaimRecord(raw, noteId, expected));
			} catch (error) {
				const note = notesById.get(noteId);
				if (
					error instanceof UnsupportedSteeringSchemaError
					&& (isForeignNodeRecord(raw, expected) || (note && isForeignNodeRecord(note, expected)))
				) {
					continue;
				}
				throw error;
			}
		} catch (error) {
			throw wrapFileError(name, error);
		}
	}

	for (const [noteId, cancel] of cancels) {
		const note = notesById.get(noteId);
		if (!note) {
			throw new Error(`Orphan steering cancellation (${noteId}) without matching note record`);
		}
		if (cancel.task_id !== note.task_id || cancel.run_token !== note.run_token) {
			throw new Error(`Steering cancellation (${noteId}) run identity mismatch`);
		}
	}
	for (const [noteId, claim] of claims) {
		const note = notesById.get(noteId);
		if (!note) {
			throw new Error(`Orphan steering claim (${noteId}) without matching note record`);
		}
		if (
			claim.task_id !== note.task_id
			|| claim.run_token !== note.run_token
			|| claim.node_id !== note.node_id
			|| claim.instance_id !== note.instance_id
		) {
			throw new Error(`Steering claim (${noteId}) identity mismatch with note record`);
		}
	}

	notes.sort((a, b) => (a.seq - b.seq) || a.note_id.localeCompare(b.note_id));
	return { notes, cancels, claims };
}

export type SteerableNodeMode = "waiting" | "running" | "parked" | "waiting_for_human";

/** Purely evaluate whether a node can accept or consume steering notes given run and node state. */
export function resolveNodeSteerability(
	run: SteeringRunContext,
	node: SteeringNodeState,
	options: { requireLiveWorker?: boolean; resolveCapabilities?: typeof resolveRunnerCapabilities } = {},
): { steerable: true; mode: SteerableNodeMode } | { steerable: false; stateLabel: string; reason: string } {
	if (run.session_dir_removed || run.status === "cleaned") {
		return { steerable: false, stateLabel: "cleaned", reason: "Run is cleaned or its session directory is unavailable" };
	}
	if (run.status === "error") {
		return { steerable: false, stateLabel: `error/${run.phase}`, reason: `Run is in error state (${run.phase}) and cannot accept steering notes` };
	}
	if (run.run_cancelled) {
		return { steerable: false, stateLabel: "cancelled", reason: "Run is cancelled and cannot accept steering notes" };
	}
	if (run.outcome_terminal) {
		const label = run.outcome_state ?? "settled";
		return { steerable: false, stateLabel: label, reason: `Run has already settled (${label}) and cannot accept steering notes` };
	}
	const caps = (options.resolveCapabilities ?? resolveRunnerCapabilities)(node);
	if (node.runtime_steering_notes === false) {
		return { steerable: false, stateLabel: "unsupported", reason: `Node "${node.node_id}" runtime does not support steering notes` };
	}
	if (!(node.runtime_steering_notes ?? caps?.steering_notes)) {
		const kind = node.kind ?? "agent";
		const label = kind[0].toUpperCase() + kind.slice(1);
		return { steerable: false, stateLabel: kind, reason: `Node "${node.node_id}" is a ${kind} node; ${label} nodes cannot receive steering notes` };
	}
	if (node.finalized) {
		return { steerable: false, stateLabel: "finalized", reason: `Node "${node.node_id}" is finalized and cannot receive steering notes` };
	}
	if (node.cancelling) {
		return { steerable: false, stateLabel: "cancelling", reason: `Node "${node.node_id}" is cancelling and cannot receive steering notes` };
	}
	if (node.error || node.execution === "needs_attention" || node.state === "error" || node.state === "closed") {
		const label = node.execution === "needs_attention" ? "needs_attention" : (node.state ?? "error");
		return { steerable: false, stateLabel: label, reason: `Node "${node.node_id}" is in ${label} state and cannot receive steering notes` };
	}
	const potentialMode: SteerableNodeMode | undefined = node.parked
		? "parked"
		: (node.execution === "pending" || node.execution === "waiting")
			? "waiting"
			: node.execution === "running"
				? (node.wait_reason === "human" ? "waiting_for_human" : "running")
				: undefined;
	if (!potentialMode) {
		return {
			steerable: false,
			stateLabel: node.execution,
			reason: `Node "${node.node_id}" is in ${node.execution} state and cannot receive steering notes`,
		};
	}
	const supportsMidFlight = node.mid_flight_steering ?? (caps ? caps.completion_channel === "host_ipc" : undefined);
	if ((potentialMode === "running" || potentialMode === "waiting_for_human") && supportsMidFlight === false) {
		return {
			steerable: false,
			stateLabel: "running_headless",
			reason: `Node "${node.node_id}" is running a headless attempt and cannot accept steering notes mid-attempt; submit steering between attempts`,
		};
	}
	if (options.requireLiveWorker) {
		const isLaunchingNode = node.resource_status !== undefined
			? LAUNCH_PANE_STATES.has(node.resource_status)
			: run.status === "launching";
		const allowedUnknownWhileLaunching = node.process_state === "unknown" && isLaunchingNode;
		if (node.process_state !== "alive" && !allowedUnknownWhileLaunching) {
			const label = node.process_state === "exited" ? "exited" : "no_live_worker";
			return {
				steerable: false,
				stateLabel: label,
				reason: `Node "${node.node_id}" has no live worker process (${node.process_state ?? "unknown"}) and cannot receive steering notes`,
			};
		}
		if (node.process_state === "alive" && node.steering_capable === false) {
			return {
				steerable: false,
				stateLabel: "unsupported",
				reason: `Node "${node.node_id}" does not advertise steering capability in its ready record; steering notes cannot be delivered to it`,
			};
		}
	}
	return { steerable: true, mode: potentialMode };
}

/**
 * Pure projection from durable records + observed run/node state. Never mutates historical records.
 * A note with a durable `.claim.json` projects as `"consumed"` (meaning claimed by a worker attempt).
 */
export function projectSteeringNotes(
	records: SteeringRecordSet,
	run: SteeringRunContext,
	nodesByInstance: ReadonlyMap<string, SteeringNodeState>,
): ProjectedSteeringNote[] {
	return records.notes.map(note => {
		const claim = records.claims.get(note.note_id);
		if (claim) {
			return {
				note_id: note.note_id,
				seq: note.seq,
				task_id: note.task_id,
				node_id: note.node_id,
				instance_id: note.instance_id,
				created_at: note.created_at,
				author: note.author,
				text: note.text,
				state: "consumed",
				attempt_id: claim.attempt_id,
				claimed_at: claim.claimed_at,
				delivery_mode: claim.delivery_mode,
			};
		}
		const cancel = records.cancels.get(note.note_id);
		if (cancel) {
			return {
				note_id: note.note_id,
				seq: note.seq,
				task_id: note.task_id,
				node_id: note.node_id,
				instance_id: note.instance_id,
				created_at: note.created_at,
				author: note.author,
				text: note.text,
				state: "cancelled",
				cancelled_at: cancel.cancelled_at,
			};
		}
		const node = nodesByInstance.get(note.instance_id);
		const steerable = node ? resolveNodeSteerability(run, node).steerable : false;
		return {
			note_id: note.note_id,
			seq: note.seq,
			task_id: note.task_id,
			node_id: note.node_id,
			instance_id: note.instance_id,
			created_at: note.created_at,
			author: note.author,
			text: note.text,
			state: steerable ? "pending" : "unconsumed",
		};
	});
}

/** Shared bounded, scrubbed steering summary projection for status, report, and /factory inspect. */
export function summarizeSteeringProjection(params: {
	projected: readonly ProjectedSteeringNote[];
	blockedPaths: readonly string[];
	nodeIds?: readonly string[];
	maxNotes?: number;
	maxChars?: number;
	redactGenericPaths?: boolean;
}): Extract<SteeringProjection, { available: true }> {
	const counts = { pending: 0, consumed: 0, cancelled: 0, unconsumed: 0 };
	const perNode = new Map<string, { node_id: string; pending: number; consumed: number }>(
		(params.nodeIds ?? []).map(nodeId => [nodeId, { node_id: nodeId, pending: 0, consumed: 0 }]),
	);
	for (const note of params.projected) {
		counts[note.state]++;
		let node = perNode.get(note.node_id);
		if (!node) {
			node = { node_id: note.node_id, pending: 0, consumed: 0 };
			perNode.set(note.node_id, node);
		}
		if (note.state === "pending") node.pending++;
		else if (note.state === "consumed") node.consumed++;
	}
	const maxNotes = params.maxNotes ?? 100;
	const maxChars = params.maxChars ?? STEERING_DISPLAY_MAX_CHARS;
	const redactGenericPaths = params.redactGenericPaths ?? true;
	const notes: SteeringDisplayNote[] = params.projected.slice(-maxNotes).map(note => ({
		note_id: note.note_id,
		node_id: note.node_id,
		state: note.state,
		created_at: note.created_at,
		text: scrubSteeringNoteText(note.text, {
			maxChars,
			blockedPaths: params.blockedPaths,
			redactGenericPaths,
		}),
		...(note.attempt_id ? { attempt_id: note.attempt_id } : {}),
		...(note.claimed_at ? { claimed_at: note.claimed_at } : {}),
		...(note.cancelled_at ? { cancelled_at: note.cancelled_at } : {}),
		...(note.delivery_mode ? { delivery_mode: note.delivery_mode } : {}),
	}));
	return {
		available: true,
		total_notes: params.projected.length,
		displayed_notes: notes.length,
		truncated: params.projected.length > notes.length,
		pending_count: counts.pending,
		consumed_count: counts.consumed,
		cancelled_count: counts.cancelled,
		unconsumed_count: counts.unconsumed,
		nodes: [...perNode.values()],
		notes,
	};
}

export function createSteeringNoteRecord(params: {
	sessionDir: string;
	taskId: string;
	runToken: string;
	nodeId: string;
	instanceId: string;
	text: string;
	durable?: boolean;
}): SteeringNoteRecord {
	assertTaskId(params.taskId);
	if (typeof params.runToken !== "string" || !params.runToken.trim()) {
		throw new Error("run_token must be a non-empty string");
	}
	const nodeId = assertSimpleIdentifier(params.nodeId, "node_id");
	const instanceId = assertSimpleIdentifier(params.instanceId, "instance_id");
	const validText = validateSteeringNoteText(params.text);
	const durable = Boolean(params.durable);
	ensureSteeringDir(params.sessionDir, durable);

	return withSyncRunLock(join(params.sessionDir, STEERING_DIR_NAME), () => {
		const existing = readSteeringRecords(params.sessionDir, { task_id: params.taskId, run_token: params.runToken });
		if (existing.notes.length >= STEERING_MAX_NOTES_PER_RUN) {
			throw new Error(`Steering note limit reached for run "${params.taskId}" (maximum ${STEERING_MAX_NOTES_PER_RUN} notes per run)`);
		}
		const maxSeq = existing.notes.reduce((max, item) => Math.max(max, item.seq), 0);
		const seq = maxSeq + 1;
		const noteId = `sn-${String(seq).padStart(4, "0")}-${randomUUID().slice(0, 6)}`;
		const record: SteeringNoteRecord = {
			version: 1,
			note_id: noteId,
			seq,
			task_id: params.taskId,
			run_token: params.runToken,
			node_id: nodeId,
			instance_id: instanceId,
			created_at: new Date().toISOString(),
			author: "human",
			text: validText,
		};
		const noteFile = steeringNotePath(params.sessionDir, noteId);
		atomicJson(noteFile, record, durable);
		return record;
	});
}

/**
 * Atomically create one ordinary SteeringNoteRecord per target under a single steering lock,
 * enforcing the 200-notes-per-run cap all-or-nothing.
 */
export function createSteeringNoteRecordsBatch(params: {
	sessionDir: string;
	taskId: string;
	runToken: string;
	targets: ReadonlyArray<{ nodeId: string; instanceId: string }>;
	text: string;
	durable?: boolean;
	writeJson?: typeof atomicJson;
	removeFile?: (filePath: string) => void;
}): SteeringNoteRecord[] {
	assertTaskId(params.taskId);
	if (typeof params.runToken !== "string" || !params.runToken.trim()) {
		throw new Error("run_token must be a non-empty string");
	}
	if (params.targets.length === 0) {
		throw new Error("Broadcast requires at least one target node");
	}
	const validTargets = params.targets.map(target => ({
		nodeId: assertSimpleIdentifier(target.nodeId, "node_id"),
		instanceId: assertSimpleIdentifier(target.instanceId, "instance_id"),
	}));
	const validText = validateSteeringNoteText(params.text);
	const durable = Boolean(params.durable);
	const writeJson = params.writeJson ?? atomicJson;
	const removeFile = params.removeFile ?? ((filePath: string) => rmSync(filePath, { force: true }));
	ensureSteeringDir(params.sessionDir, durable);

	return withSyncRunLock(join(params.sessionDir, STEERING_DIR_NAME), () => {
		const existing = readSteeringRecords(params.sessionDir, { task_id: params.taskId, run_token: params.runToken });
		if (existing.notes.length + validTargets.length > STEERING_MAX_NOTES_PER_RUN) {
			throw new Error(
				`Cannot broadcast ${validTargets.length} steering note(s) to run "${params.taskId}": `
				+ `${existing.notes.length} existing + ${validTargets.length} new would exceed the ${STEERING_MAX_NOTES_PER_RUN}-note limit per run; no notes were written`,
			);
		}
		let seq = existing.notes.reduce((max, item) => Math.max(max, item.seq), 0);
		const createdAt = new Date().toISOString();
		const created: SteeringNoteRecord[] = [];
		const written: Array<{ noteId: string; path: string }> = [];
		try {
			for (const target of validTargets) {
				seq += 1;
				const noteId = `sn-${String(seq).padStart(4, "0")}-${randomUUID().slice(0, 6)}`;
				const noteFile = steeringNotePath(params.sessionDir, noteId);
				const record: SteeringNoteRecord = {
					version: 1,
					note_id: noteId,
					seq,
					task_id: params.taskId,
					run_token: params.runToken,
					node_id: target.nodeId,
					instance_id: target.instanceId,
					created_at: createdAt,
					author: "human",
					text: validText,
				};
				written.push({ noteId, path: noteFile });
				writeJson(noteFile, record, durable);
				created.push(record);
			}
			return created;
		} catch (error) {
			const remaining: string[] = [];
			for (const item of written) {
				try {
					removeFile(item.path);
				} catch {
					if (pathEntryExists(item.path)) remaining.push(item.noteId);
				}
			}
			if (remaining.length > 0) {
				throw new Error(`${errorMessage(error)} (rollback left steering note(s) on disk: ${remaining.join(", ")})`);
			}
			throw error;
		}
	});
}

export function cancelSteeringNoteRecord(params: {
	sessionDir: string;
	taskId: string;
	runToken: string;
	noteId: string;
	runContext?: SteeringRunContext;
	nodesByInstance?: ReadonlyMap<string, SteeringNodeState>;
	durable?: boolean;
}): ProjectedSteeringNote {
	assertTaskId(params.taskId);
	const noteId = assertSimpleIdentifier(params.noteId, "note_id");
	assertSessionDirectorySafe(params.sessionDir);
	const durable = Boolean(params.durable);

	return withSyncRunLock(join(params.sessionDir, STEERING_DIR_NAME), () => {
		const records = readSteeringRecords(params.sessionDir, { task_id: params.taskId, run_token: params.runToken });
		const note = records.notes.find(item => item.note_id === noteId);
		if (!note) {
			throw new Error(`Unknown steering note "${noteId}" for run "${params.taskId}"`);
		}
		const claim = records.claims.get(noteId);
		if (claim) {
			throw new Error(`Cannot cancel steering note "${noteId}": note is already consumed (attempt ${claim.attempt_id})`);
		}
		const existingCancel = records.cancels.get(noteId);
		if (existingCancel) {
			throw new Error(`Cannot cancel steering note "${noteId}": note is already cancelled (at ${existingCancel.cancelled_at})`);
		}
		if (params.runContext && params.nodesByInstance) {
			const [projected] = projectSteeringNotes(
				{ notes: [note], cancels: records.cancels, claims: records.claims },
				params.runContext,
				params.nodesByInstance,
			);
			if (projected && projected.state !== "pending") {
				throw new Error(`Cannot cancel steering note "${noteId}": note is already ${projected.state}`);
			}
		}
		const cancelRecord: SteeringCancelRecord = {
			version: 1,
			note_id: noteId,
			task_id: params.taskId,
			run_token: params.runToken,
			cancelled_at: new Date().toISOString(),
			cancelled_by: "human",
		};
		atomicJson(steeringCancelPath(params.sessionDir, noteId), cancelRecord, durable);
		return {
			note_id: note.note_id,
			seq: note.seq,
			task_id: note.task_id,
			node_id: note.node_id,
			instance_id: note.instance_id,
			created_at: note.created_at,
			author: note.author,
			text: note.text,
			state: "cancelled",
			cancelled_at: cancelRecord.cancelled_at,
		};
	});
}

/**
 * Atomically cancel multiple pending steering notes under a single steering lock,
 * reporting any notes that were claimed or otherwise non-pending meanwhile.
 */
export function cancelSteeringNotesBatch(params: {
	sessionDir: string;
	taskId: string;
	runToken: string;
	noteIds: ReadonlyArray<string>;
	runContext?: SteeringRunContext;
	nodesByInstance?: ReadonlyMap<string, SteeringNodeState>;
	durable?: boolean;
	writeJson?: typeof atomicJson;
}): {
	cancelled: ProjectedSteeringNote[];
	not_cancelled: Array<{
		note_id: string;
		node_id?: string;
		state?: SteeringEffectiveState | "unknown";
		reason: string;
	}>;
} {
	assertTaskId(params.taskId);
	const validNoteIds = [...new Set(params.noteIds.map(id => assertSimpleIdentifier(id, "note_id")))];
	assertSessionDirectorySafe(params.sessionDir);
	if (validNoteIds.length === 0) {
		return { cancelled: [], not_cancelled: [] };
	}
	const durable = Boolean(params.durable);
	const writeJson = params.writeJson ?? atomicJson;
	if (!pathEntryExists(steeringDirPath(params.sessionDir))) {
		return {
			cancelled: [],
			not_cancelled: validNoteIds.map(noteId => ({
				note_id: noteId,
				state: "unknown" as const,
				reason: `Unknown steering note "${noteId}" for run "${params.taskId}"`,
			})),
		};
	}

	return withSyncRunLock(join(params.sessionDir, STEERING_DIR_NAME), () => {
		const records = readSteeringRecords(params.sessionDir, { task_id: params.taskId, run_token: params.runToken });
		const notesById = new Map(records.notes.map(item => [item.note_id, item]));
		const cancelled: ProjectedSteeringNote[] = [];
		const notCancelled: Array<{
			note_id: string;
			node_id?: string;
			state?: SteeringEffectiveState | "unknown";
			reason: string;
		}> = [];
		const cancelledAt = new Date().toISOString();

		for (const noteId of validNoteIds) {
			const note = notesById.get(noteId);
			if (!note) {
				notCancelled.push({
					note_id: noteId,
					state: "unknown",
					reason: `Unknown steering note "${noteId}" for run "${params.taskId}"`,
				});
				continue;
			}
			const claim = records.claims.get(noteId);
			if (claim) {
				notCancelled.push({
					note_id: noteId,
					node_id: note.node_id,
					state: "consumed",
					reason: `already consumed (attempt ${claim.attempt_id})`,
				});
				continue;
			}
			const existingCancel = records.cancels.get(noteId);
			if (existingCancel) {
				notCancelled.push({
					note_id: noteId,
					node_id: note.node_id,
					state: "cancelled",
					reason: `already cancelled (at ${existingCancel.cancelled_at})`,
				});
				continue;
			}
			if (params.runContext && params.nodesByInstance) {
				const [projected] = projectSteeringNotes(
					{ notes: [note], cancels: records.cancels, claims: records.claims },
					params.runContext,
					params.nodesByInstance,
				);
				if (projected && projected.state !== "pending") {
					notCancelled.push({
						note_id: noteId,
						node_id: note.node_id,
						state: projected.state,
						reason: `already ${projected.state}`,
					});
					continue;
				}
			}
			const cancelRecord: SteeringCancelRecord = {
				version: 1,
				note_id: noteId,
				task_id: params.taskId,
				run_token: params.runToken,
				cancelled_at: cancelledAt,
				cancelled_by: "human",
			};
			const cancelPath = steeringCancelPath(params.sessionDir, noteId);
			const cancelledProjection = (durabilityUnconfirmed = false): ProjectedSteeringNote => ({
				note_id: note.note_id,
				seq: note.seq,
				task_id: note.task_id,
				node_id: note.node_id,
				instance_id: note.instance_id,
				created_at: note.created_at,
				author: note.author,
				text: note.text,
				state: "cancelled",
				cancelled_at: cancelRecord.cancelled_at,
				...(durabilityUnconfirmed ? { durability_unconfirmed: true } : {}),
			});
			try {
				writeJson(cancelPath, cancelRecord, durable);
				cancelled.push(cancelledProjection());
			} catch (error) {
				if (pathEntryExists(cancelPath)) {
					// A durable atomicJson can throw at directory fsync after the rename, leaving the cancel record on disk.
					cancelled.push(cancelledProjection(true));
				} else {
					notCancelled.push({
						note_id: noteId,
						node_id: note.node_id,
						state: "pending",
						reason: errorMessage(error),
					});
				}
			}
		}

		return { cancelled, not_cancelled: notCancelled };
	});
}

function attemptTerminatedOrSettled(
	sessionDir: string,
	instanceId: string,
	attemptId: string,
	recordKey?: string,
): boolean {
	if (pathEntryExists(runCancelPath(sessionDir))) return true;
	const keys = new Set([instanceId, attemptId, ...(recordKey ? [recordKey] : [])]);
	for (const key of keys) {
		if (pathEntryExists(cancelPath(sessionDir, key))) return true;
		if (pathEntryExists(dispositionPath(sessionDir, key))) return true;
		if (pathEntryExists(outcomeClaimPath(sessionDir, key))) return true;
		if (pathEntryExists(resultPath(sessionDir, key))) return true;
	}
	return false;
}

/** Check whether any unclaimed, uncancelled pending steering notes exist for a node attempt without taking a lock. */
export function hasPendingSteeringNotesForAttempt(params: {
	sessionDir: string;
	taskId: string;
	runToken: string;
	nodeId: string;
	instanceId: string;
	attemptId: string;
	recordKey?: string;
}): boolean {
	assertTaskId(params.taskId);
	const nodeId = assertSimpleIdentifier(params.nodeId, "node_id");
	const instanceId = assertSimpleIdentifier(params.instanceId, "instance_id");
	const attemptId = assertSimpleIdentifier(params.attemptId, "attempt_id");
	const recordKey = params.recordKey !== undefined ? assertSimpleIdentifier(params.recordKey, "record_key") : undefined;
	assertSessionDirectorySafe(params.sessionDir);
	const dir = steeringDirPath(params.sessionDir);
	if (!pathEntryExists(dir)) return false;
	if (attemptTerminatedOrSettled(params.sessionDir, instanceId, attemptId, recordKey)) return false;
	const records = readSteeringRecords(params.sessionDir, {
		task_id: params.taskId,
		run_token: params.runToken,
		node_id: nodeId,
		instance_id: instanceId,
	});
	return records.notes.some(note =>
		note.instance_id === instanceId
		&& note.node_id === nodeId
		&& !records.claims.has(note.note_id)
		&& !records.cancels.has(note.note_id),
	);
}

/**
 * Atomically claim all currently pending, non-cancelled FIFO steering notes for a node attempt.
 * Uses both a short synchronous lock and `publishExclusive` so duplicate polls, concurrent
 * cancellations, or worker restarts never claim the same note twice.
 */
export function claimPendingSteeringNotes(params: {
	sessionDir: string;
	taskId: string;
	runToken: string;
	nodeId: string;
	instanceId: string;
	attemptId: string;
	recordKey?: string;
	deliveryMode: SteeringDeliveryMode;
	durable?: boolean;
	lockWaitMs?: number;
	isCancelled?: () => boolean;
}): SteeringNoteRecord[] {
	assertTaskId(params.taskId);
	const nodeId = assertSimpleIdentifier(params.nodeId, "node_id");
	const instanceId = assertSimpleIdentifier(params.instanceId, "instance_id");
	const attemptId = assertSimpleIdentifier(params.attemptId, "attempt_id");
	const recordKey = params.recordKey !== undefined ? assertSimpleIdentifier(params.recordKey, "record_key") : undefined;
	assertSessionDirectorySafe(params.sessionDir);
	const dir = steeringDirPath(params.sessionDir);
	if (!pathEntryExists(dir)) return [];

	const durable = Boolean(params.durable);
	return withSyncRunLock(join(params.sessionDir, STEERING_DIR_NAME), () => {
		if (params.isCancelled?.()) return [];
		if (attemptTerminatedOrSettled(params.sessionDir, instanceId, attemptId, recordKey)) return [];
		const records = readSteeringRecords(params.sessionDir, {
			task_id: params.taskId,
			run_token: params.runToken,
			node_id: nodeId,
			instance_id: instanceId,
		});
		const claimed: SteeringNoteRecord[] = [];
		const now = new Date().toISOString();
		for (const note of records.notes) {
			if (note.instance_id !== instanceId || note.node_id !== nodeId) continue;
			if (records.claims.has(note.note_id) || records.cancels.has(note.note_id)) continue;
			const claimRecord: SteeringClaimRecord = {
				version: 1,
				note_id: note.note_id,
				task_id: params.taskId,
				run_token: params.runToken,
				node_id: nodeId,
				instance_id: instanceId,
				attempt_id: attemptId,
				claimed_at: now,
				delivery_mode: params.deliveryMode,
			};
			const claimFile = steeringClaimPath(params.sessionDir, note.note_id);
			if (publishExclusive(claimFile, JSON.stringify(claimRecord, null, 2) + "\n", durable)) {
				claimed.push(note);
			}
		}
		return claimed;
	}, params.lockWaitMs);
}

export interface FormatSteeringNotesOptions {
	authorityGuidance?: string;
}

const DEFAULT_STEERING_AUTHORITY_GUIDANCE =
	"If a steering note conflicts irreconcilably with your assignment, write scope, or risk-lane rules, ask via `bootstrap_request_direction` (if enabled) or report the conflict via `bootstrap_complete` (`failure` if unable to proceed safely).";

/** Format claimed FIFO steering notes with explicit authority-boundary framing for turn messages (never systemPrompt). */
export function formatSteeringNotesBlock(
	notes: readonly SteeringNoteRecord[],
	options: FormatSteeringNotesOptions = {},
): string {
	if (notes.length === 0) return "";
	const guidance = options.authorityGuidance ?? DEFAULT_STEERING_AUTHORITY_GUIDANCE;
	const header = [
		"## Human steering notes (runtime guidance)",
		`Authority boundary: These human-authored steering notes guide execution strictly within your existing assignment, declared write scope (\`write_paths\`), risk lane, and decision verdict rules. They do not alter graph topology, expand \`write_paths\`, bypass \`closed\` risk-lane approvals, or directly bind a decision verdict. ${guidance}`,
	];
	const items = notes.map((note, idx) => `${idx + 1}. [note_id=${note.note_id}, created_at=${note.created_at}]\n${note.text}`);
	return `${header.join("\n")}\n\n${items.join("\n\n")}`;
}
