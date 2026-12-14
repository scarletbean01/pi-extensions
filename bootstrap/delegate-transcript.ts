import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { NodeRunnerEventStream } from "./node-runner-contract.ts";
import { assertNoSymlinkPath, assertSimpleIdentifier, errorMessage } from "./session-store.ts";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const procFdDirectory = "/proc/self/fd";
const fdPath = (fd: number) => join(procFdDirectory, String(fd));

export function supportsDelegateTranscripts(): boolean {
	try { return statSync(procFdDirectory).isDirectory(); }
	catch { return false; }
}

export function requireDelegateTranscripts(): void {
	if (!supportsDelegateTranscripts()) throw new Error("Stub delegate transcripts require Linux procfs at /proc/self/fd");
}

function verifyTranscriptPath(fd: number, path: string): void {
	assertNoSymlinkPath(path);
	const recorded = lstatSync(path, { bigint: true });
	const opened = fstatSync(fd, { bigint: true });
	if (!recorded.isFile() || recorded.dev !== opened.dev || recorded.ino !== opened.ino || realpathSync(fdPath(fd)) !== path) {
		throw new Error("Recorded path does not identify the opened attempt transcript");
	}
}

function openChildDirectory(parent: number, name: string): number {
	const path = join(fdPath(parent), name);
	try { mkdirSync(path, { mode: 0o700 }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	return openSync(path, directoryFlags);
}

function createTranscript(sessionDir: string, key: string, transcriptPath: string): number {
	assertSimpleIdentifier(key, "delegate attempt key");
	assertNoSymlinkPath(sessionDir);
	const session = openSync(sessionDir, directoryFlags);
	try {
		// Anchor each lookup to its open parent; never follow a substituted symlink.
		const attempts = openChildDirectory(session, "attempts");
		try {
			const attempt = openChildDirectory(attempts, key);
			try {
				const fd = openSync(join(fdPath(attempt), "delegate.ndjson"), "wx", 0o600);
				try {
					verifyTranscriptPath(fd, resolve(sessionDir, transcriptPath));
					return fd;
				} catch (error) {
					closeSync(fd);
					throw error;
				}
			} finally { closeSync(attempt); }
		} finally { closeSync(attempts); }
	} finally { closeSync(session); }
}

/** Default upper bound for a single NDJSON line buffered in memory during parsing (the transcript file itself stays uncapped). */
export const MAX_DELEGATE_EVENT_LINE_BYTES = 16 * 1024 * 1024;

const OVERSIZED_LINE_SENTINEL = "__bootstrap_oversized_event_line__";

export interface DelegateTranscriptOptions {
	maxLineBytes?: number;
}

export function openDelegateTranscript(sessionDir: string, key: string, events: NodeRunnerEventStream, options: DelegateTranscriptOptions = {}) {
	const transcript_path = join("attempts", key, "delegate.ndjson");
	const maxLineBytes = options.maxLineBytes ?? MAX_DELEGATE_EVENT_LINE_BYTES;
	requireDelegateTranscripts();
	const recordedPath = resolve(sessionDir, transcript_path);
	let fd: number;
	try { fd = createTranscript(sessionDir, key, transcript_path); }
	catch (error) { throw new Error(`Cannot open delegate transcript: ${errorMessage(error)}`, { cause: error }); }
	const digest = createHash("sha256");
	const decoder = new StringDecoder("utf8");
	let pending = "";
	let pendingBytes = 0;
	let discardingOversizedLine = false;

	const emitSegment = (segment: string, endsLine: boolean): boolean => {
		let activity = false;
		if (discardingOversizedLine) {
			if (endsLine) discardingOversizedLine = false;
			return false;
		}
		if (!segment && !endsLine) return false;
		const segmentBytes = Buffer.byteLength(segment, "utf8");
		if (pendingBytes + segmentBytes > maxLineBytes) {
			pending = "";
			pendingBytes = 0;
			discardingOversizedLine = !endsLine;
			events.onLine(OVERSIZED_LINE_SENTINEL);
			return false;
		}
		if (endsLine) {
			const line = pending + segment;
			pending = "";
			pendingBytes = 0;
			if (events.onLine(line)) activity = true;
			return activity;
		}
		pending += segment;
		pendingBytes += segmentBytes;
		return false;
	};

	return {
		append(chunk: Buffer) {
			for (let offset = 0; offset < chunk.length;) offset += writeSync(fd, chunk, offset, chunk.length - offset);
			digest.update(chunk);
			const text = decoder.write(chunk);
			let activity = false;
			let start = 0;
			for (;;) {
				const nl = text.indexOf("\n", start);
				if (nl === -1) {
					if (emitSegment(text.slice(start), false)) activity = true;
					break;
				}
				if (emitSegment(text.slice(start, nl), true)) activity = true;
				start = nl + 1;
			}
			return activity;
		},
		finish() {
			try {
				fsyncSync(fd);
				const tail = decoder.end();
				if (discardingOversizedLine) {
					discardingOversizedLine = false;
				} else if (tail || pending) {
					emitSegment(tail, true);
				}
				try { verifyTranscriptPath(fd, recordedPath); }
				catch (error) { throw new Error(`Delegate transcript path changed: ${errorMessage(error)}`, { cause: error }); }
				return { transcript_path, transcript_sha256: digest.digest("hex") };
			} finally { closeSync(fd); }
		},
	};
}
