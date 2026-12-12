import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSnapshot, diffSnapshots } from "./snapshot.ts";
import { createSnapshotBenchmarkExpectedSnapshot, createSnapshotBenchmarkFixture } from "./snapshot-benchmark.ts";

test("benchmark fixture includes ignored and untracked files over 64 MiB and captures repeatably", t => {
	const parent = mkdtempSync(join(tmpdir(), "snapshot-benchmark-test-"));
	const project = join(parent, "fixture");
	t.after(() => rmSync(parent, { recursive: true, force: true }));

	const fixture = createSnapshotBenchmarkFixture(project, {
		fileCount: 12,
		fileBytes: 6 * 1024 * 1024,
		ignoredFileCount: 3,
	});
	assert.equal(fixture.fileCount, 12);
	assert.equal(fixture.ignoredFileCount, 3);
	assert.equal(fixture.untrackedFileCount, 9);
	assert.ok(fixture.dataBytes > 64 * 1024 * 1024);
	assert.equal(execFileSync("git", ["check-ignore", "--quiet", fixture.ignoredPath], { cwd: project }).length, 0);
	assert.throws(() => execFileSync("git", ["ls-files", "--error-unmatch", "--", fixture.untrackedPath], { cwd: project, stdio: "ignore" }));

	const expected = createSnapshotBenchmarkExpectedSnapshot(fixture);
	const first = captureSnapshot(project);
	const second = captureSnapshot(project);
	assert.equal(first.complete, true, first.reason);
	assert.equal(second.complete, true, second.reason);
	assert.equal(Object.keys(first.files).length, fixture.fileCount + 1); // .gitignore is part of the captured checkout too.
	assert.ok(first.files[fixture.ignoredPath]);
	assert.ok(first.files[fixture.untrackedPath]);
	assert.deepEqual(diffSnapshots(expected.files, first.files), []);
	assert.deepEqual(diffSnapshots(first.files, second.files), []);
});
