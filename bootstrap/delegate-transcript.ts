import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { NodeRunnerEventStream } from "./node-runner-contract.ts";

export function openDelegateTranscript(sessionDir: string, key: string, events: NodeRunnerEventStream) {
	const transcript_path = join("attempts", key, "delegate.ndjson");
	const path = join(sessionDir, transcript_path);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const fd = openSync(path, "wx", 0o600);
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
			try { fsyncSync(fd); } finally { closeSync(fd); }
			const final = pending + decoder.end();
			if (final) events.onLine(final);
			return { transcript_path, transcript_sha256: digest.digest("hex") };
		},
	};
}
