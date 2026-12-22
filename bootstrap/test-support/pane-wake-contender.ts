/**
 * Child process for cross-process pane wake-up contention tests.
 * argv: <sessionDir> <destinationAttempt> <handoffId> <startAtEpochMs> [readyFile] [goFile]
 */
import { existsSync, writeFileSync } from "node:fs";
import { tryPaneWake } from "../pane-wake.ts";

const [sessionDir, destinationAttempt, handoffId, startAt, readyFile, goFile] = process.argv.slice(2);
if (readyFile && goFile) {
	writeFileSync(readyFile, "1");
	const deadline = Date.now() + 30_000;
	while (!existsSync(goFile) && Date.now() < deadline) {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
	}
	if (!existsSync(goFile)) {
		console.error(`pane-wake-contender timed out waiting for goFile: ${goFile}`);
		process.exit(1);
	}
} else {
	const targetMs = Number(startAt ?? "0");
	while (Date.now() < targetMs) { /* align contenders to maximize race window */ }
}

const result = await tryPaneWake({
	sessionDir,
	destinationAttempt,
	handoffId,
});
console.log(JSON.stringify(result));
