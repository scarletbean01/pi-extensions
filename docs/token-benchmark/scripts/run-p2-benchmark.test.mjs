import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_BEFORE_REF,
	DEFAULT_SUB_REPO_SHA,
	VALID_WORKLOADS,
	assertSafeOutputDir,
	clonePinnedSubRepo,
	isInsidePath,
	resolveBeforeDir,
	resolveOutputDir,
	resolveSchedule,
	runRedaction,
} from "./run-p2-benchmark.mjs";

test("isInsidePath detects equal, child, and sibling paths", () => {
	assert.equal(isInsidePath("/a/b/c", "/a/b/c"), true);
	assert.equal(isInsidePath("/a/b/c/sub", "/a/b/c"), true);
	assert.equal(isInsidePath("/a/b/c-other", "/a/b/c"), false);
	assert.equal(isInsidePath("/a/b", "/a/b/c"), false);
});

test("assertSafeOutputDir refuses committed evidence directory and its descendants", () => {
	const committed = "/repo/docs/token-benchmark/evidence/token-efficiency-p2";
	assert.throws(() => assertSafeOutputDir(committed, committed), /committed evidence directory/i);
	assert.throws(() => assertSafeOutputDir(join(committed, "after", "noop"), committed), /committed evidence directory/i);
});

test("assertSafeOutputDir refuses non-empty directory and preserves existing files", () => {
	const temp = mkdtempSync(join(tmpdir(), "p2-safety-"));
	try {
		const sentinel = join(temp, "evidence.jsonl");
		writeFileSync(sentinel, '{"keep":true}\n');
		assert.throws(
			() => assertSafeOutputDir(temp, "/repo/docs/token-benchmark/evidence/token-efficiency-p2"),
			/non-empty output directory/i,
		);
		assert.equal(existsSync(sentinel), true);
		assert.equal(readFileSync(sentinel, "utf8"), '{"keep":true}\n');
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});

test("resolveOutputDir defaults to a fresh temp directory outside committed evidence", () => {
	const committed = "/repo/docs/token-benchmark/evidence/token-efficiency-p2";
	const fakeTemp = mkdtempSync(join(tmpdir(), "p2-safety-out-"));
	try {
		const out = resolveOutputDir({
			env: {},
			committedEvidenceRoot: committed,
			createTempDir: () => fakeTemp,
		});
		assert.equal(out, fakeTemp);
		assert.equal(isInsidePath(out, committed), false);
	} finally {
		rmSync(fakeTemp, { recursive: true, force: true });
	}
});

test("resolveBeforeDir extracts BEFORE ref via git archive when P2_BEFORE_DIR is unset", () => {
	const scratch = mkdtempSync(join(tmpdir(), "p2-safety-before-"));
	const calls = [];
	try {
		const fakeExec = (cmd, args) => {
			calls.push([cmd, args]);
			return Buffer.from("tar-bytes");
		};
		const res = resolveBeforeDir({
			env: {},
			afterDir: "/repo",
			scratchRoot: scratch,
			exec: fakeExec,
		});
		assert.equal(res.extracted, true);
		assert.equal(res.dir, join(scratch, "before-ext"));
		assert.deepEqual(calls[0], ["git", ["-C", "/repo", "archive", "--format=tar", DEFAULT_BEFORE_REF]]);
		assert.deepEqual(calls[1], ["tar", ["-xf", "-", "-C", join(scratch, "before-ext")]]);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("resolveBeforeDir fails clearly when P2_BEFORE_DIR does not exist", () => {
	assert.throws(
		() => resolveBeforeDir({
			env: { P2_BEFORE_DIR: "/definitely/missing/p2-before-dir" },
			afterDir: "/repo",
			scratchRoot: "/tmp",
		}),
		/does not exist/i,
	);
});

test("clonePinnedSubRepo checks out the pinned SHA and rejects mismatch", () => {
	const calls = [];
	const okExec = (cmd, args) => {
		calls.push([cmd, args]);
		if (args.includes("rev-parse")) return `${DEFAULT_SUB_REPO_SHA}\n`;
		return "";
	};
	const sha = clonePinnedSubRepo({ srcRepo: "/src", destDir: "/dest", exec: okExec });
	assert.equal(sha, DEFAULT_SUB_REPO_SHA);
	assert.deepEqual(calls[0], ["git", ["clone", "--local", "--no-hardlinks", "/src", "/dest"]]);
	assert.deepEqual(calls[1], ["git", ["-C", "/dest", "checkout", "--detach", DEFAULT_SUB_REPO_SHA]]);
	assert.deepEqual(calls[2], ["git", ["-C", "/dest", "rev-parse", "HEAD"]]);

	const badExec = (_cmd, args) => (args.includes("rev-parse") ? "deadbeef\n" : "");
	assert.throws(
		() => clonePinnedSubRepo({ srcRepo: "/src", destDir: "/dest", exec: badExec }),
		/mismatch/i,
	);
});

test("runRedaction invokes redact-evidence.py by default and supports explicit skip", () => {
	const calls = [];
	const fakeExec = (cmd, args) => {
		calls.push([cmd, args]);
	};
	const ran = runRedaction({ scriptPath: "/repo/docs/token-benchmark/redact-evidence.py", outputDir: "/out", exec: fakeExec });
	assert.deepEqual(ran, { ran: true, skipped: false });
	assert.deepEqual(calls, [["python3", ["/repo/docs/token-benchmark/redact-evidence.py", "/out"]]]);

	const skipped = runRedaction({ scriptPath: "/repo/docs/token-benchmark/redact-evidence.py", outputDir: "/out", skip: true, exec: fakeExec });
	assert.deepEqual(skipped, { ran: false, skipped: true });
	assert.equal(calls.length, 1);
});

test("run-p2-benchmark.mjs never deletes outputDir or committed evidence root unconditionally", () => {
	const src = readFileSync(new URL("./run-p2-benchmark.mjs", import.meta.url), "utf8");
	assert.doesNotMatch(src, /rmSync\s*\(\s*EVIDENCE_ROOT/);
	assert.doesNotMatch(src, /rmSync\s*\(\s*COMMITTED_EVIDENCE_ROOT/);
	assert.doesNotMatch(src, /rmSync\s*\(\s*outputDir/);
	assert.doesNotMatch(src, /rmSync\s*\(\s*destDir/);
});

test("resolveSchedule defaults to all 5 workloads with AB/BA/AB trials 1-3", () => {
	const s = resolveSchedule({});
	assert.deepEqual(s.workloads, VALID_WORKLOADS);
	assert.deepEqual(s.trials, [
		[1, ["before", "after"]],
		[2, ["after", "before"]],
		[3, ["before", "after"]],
	]);
	assert.equal(s.label, "interleaved t1:AB/t2:BA/t3:AB");
});

test("resolveSchedule supports scoped reads-plus-join trial 4 continuing BA alternation", () => {
	const s = resolveSchedule({
		P2_WORKLOADS: "reads-plus-join",
		P2_TRIAL_START: "4",
		P2_TRIAL_COUNT: "1",
	});
	assert.deepEqual(s.workloads, ["reads-plus-join"]);
	assert.deepEqual(s.trials, [[4, ["after", "before"]]]);
	assert.equal(s.label, "interleaved t4:BA");
});

test("resolveSchedule honors P2_FIRST_VARIANT and alternates subsequent trials", () => {
	const s = resolveSchedule({
		P2_WORKLOADS: "reads-plus-join",
		P2_TRIAL_START: "4",
		P2_TRIAL_COUNT: "2",
		P2_FIRST_VARIANT: "before",
	});
	assert.deepEqual(s.trials, [
		[4, ["before", "after"]],
		[5, ["after", "before"]],
	]);
});

test("resolveSchedule rejects invalid workloads, trial numbers, and variant overrides", () => {
	assert.throws(() => resolveSchedule({ P2_WORKLOADS: "bogus" }), /Unknown workload/i);
	assert.throws(() => resolveSchedule({ P2_WORKLOADS: " , " }), /at least one workload/i);
	assert.throws(() => resolveSchedule({ P2_TRIAL_START: "0" }), /Invalid P2_TRIAL_START/i);
	assert.throws(() => resolveSchedule({ P2_TRIAL_COUNT: "-1" }), /Invalid P2_TRIAL_COUNT/i);
	assert.throws(() => resolveSchedule({ P2_FIRST_VARIANT: "sideways" }), /Invalid P2_FIRST_VARIANT/i);
});
