import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureSnapshot, diffSnapshots } from "./snapshot.ts";
import { createSnapshotBenchmarkExpectedSnapshot, createSnapshotBenchmarkFixture, timedOversizedPrecheck } from "./snapshot-benchmark.ts";

test("benchmark fixture includes ignored and untracked files over 64 MiB and captures repeatably", t => {
	const parent = mkdtempSync(join(tmpdir(), "snapshot-benchmark-test-"));
	const project = join(parent, "fixture");
	t.after(() => rmSync(parent, { recursive: true, force: true }));

	const globalIgnore = join(parent, "global-ignore");
	const globalConfig = join(parent, "global.gitconfig");
	writeFileSync(globalIgnore, "*.bin\n");
	writeFileSync(globalConfig, `[core]\n\texcludesFile = ${globalIgnore}\n`);
	const previousGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
	process.env.GIT_CONFIG_GLOBAL = globalConfig;
	try {
		const fixture = createSnapshotBenchmarkFixture(project, {
			fileCount: 12,
			fileBytes: 6 * 1024 * 1024,
			ignoredFileCount: 3,
		});
		assert.equal(fixture.fileCount, 12);
		assert.equal(fixture.ignoredFileCount, 3);
		assert.equal(fixture.untrackedFileCount, 9);
		assert.ok(fixture.dataBytes > 64 * 1024 * 1024);
		execFileSync("git", ["check-ignore", "--quiet", "--no-index", fixture.ignoredPath], { cwd: project, stdio: "ignore" });
		assert.equal(execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", fixture.untrackedPath], { cwd: project, encoding: "utf8" }).trim(), fixture.untrackedPath);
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

		const oversized = timedOversizedPrecheck(fixture);
		assert.equal(oversized.fileReads, 0);
		assert.ok(oversized.captureMs >= 0);
		assert.equal(oversized.reason, `Snapshot exceeded ${fixture.dataBytes - 1} bytes`);
	} finally {
		if (previousGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
		else process.env.GIT_CONFIG_GLOBAL = previousGitConfigGlobal;
	}
});
