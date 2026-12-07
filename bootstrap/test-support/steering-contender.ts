/**
 * Child process contender for cross-process steering concurrency tests.
 * argv:
 *   create <sessionDir> <taskId> <runToken> <nodeId> <instanceId> <text> <startAtEpochMs>
 *   claim  <sessionDir> <taskId> <runToken> <nodeId> <instanceId> <attemptId> <startAtEpochMs>
 *   cancel <sessionDir> <taskId> <runToken> <noteId> <startAtEpochMs>
 */
import { cancelSteeringNoteRecord, claimPendingSteeringNotes, createSteeringNoteRecord } from "../steering.ts";

const [mode, ...rest] = process.argv.slice(2);

function waitUntil(startAt: string | undefined): void {
	const targetMs = Number(startAt ?? "0");
	while (Date.now() < targetMs) { /* align contenders to maximize race window */ }
}

if (mode === "create") {
	const [sessionDir, taskId, runToken, nodeId, instanceId, text, startAt] = rest;
	waitUntil(startAt);
	const created = createSteeringNoteRecord({ sessionDir, taskId, runToken, nodeId, instanceId, text });
	console.log(JSON.stringify({ ok: true, note_id: created.note_id, seq: created.seq }));
} else if (mode === "claim") {
	const [sessionDir, taskId, runToken, nodeId, instanceId, attemptId, startAt] = rest;
	waitUntil(startAt);
	const claimed = claimPendingSteeringNotes({
		sessionDir,
		taskId,
		runToken,
		nodeId,
		instanceId,
		attemptId,
		deliveryMode: "startup",
	});
	console.log(JSON.stringify({ ok: true, claimed: claimed.map(n => n.note_id) }));
} else if (mode === "cancel") {
	const [sessionDir, taskId, runToken, noteId, startAt] = rest;
	waitUntil(startAt);
	try {
		const cancelled = cancelSteeringNoteRecord({ sessionDir, taskId, runToken, noteId });
		console.log(JSON.stringify({ ok: true, note_id: cancelled.note_id }));
	} catch (error) {
		console.log(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
	}
} else {
	throw new Error(`Unknown steering contender mode: ${String(mode)}`);
}
