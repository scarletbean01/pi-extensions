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

export function openDelegateTranscript(sessionDir: string, key: string, events: NodeRunnerEventStream) {
	const transcript_path = join("attempts", key, "delegate.ndjson");
	requireDelegateTranscripts();
	const recordedPath = resolve(sessionDir, transcript_path);
	let fd: number;
	try { fd = createTranscript(sessionDir, key, transcript_path); }
	catch (error) { throw new Error(`Cannot open delegate transcript: ${errorMessage(error)}`, { cause: error }); }
	const digest = createHash("sha256");
	const decoder = new StringDecoder("utf8");
	let pending = "";
	return {
		append(chunk: Buffer) {
			for (let offset = 0; offset < chunk.length;) offset += writeSync(fd, chunk, offset, chunk.length - offset);
			digest.update(chunk);
			const lines = (pending + decoder.write(chunk)).split("\n");
			pending = lines.pop() ?? "";
			let activity = false;
			for (const line of lines) if (events.onLine(line)) activity = true;
			return activity;
		},
		finish() {
			try {
				fsyncSync(fd);
				const final = pending + decoder.end();
				if (final) events.onLine(final);
				try { verifyTranscriptPath(fd, recordedPath); }
				catch (error) { throw new Error(`Delegate transcript path changed: ${errorMessage(error)}`, { cause: error }); }
				return { transcript_path, transcript_sha256: digest.digest("hex") };
			} finally { closeSync(fd); }
		},
	};
}
