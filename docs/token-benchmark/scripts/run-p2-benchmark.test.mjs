import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_BEFORE_REF,
	DEFAULT_SUB_REPO_SHA,
	VALID_WORKLOADS,
	assertSafeOutputDir,
	canonicalizePath,
	clonePinnedSubRepo,
	detectGitDirty,
	finalizeBenchmarkOutput,
	isInsidePath,
	resolveBeforeDir,
	resolveOutputDir,
	resolveSchedule,
	runRedaction,
	runWithPrivateHc,
	startPrivateHc,
	withScratchDir,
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

test("assertSafeOutputDir refuses any path inside repoRoot and symlinks into protected roots", () => {
	const sandbox = mkdtempSync(join(tmpdir(), "p2-safety-sym-"));
	try {
		const repoRoot = join(sandbox, "repo");
		const committed = join(repoRoot, "docs", "token-benchmark", "evidence", "token-efficiency-p2");
		const otherEvidence = join(repoRoot, "docs", "token-benchmark", "evidence", "rerun");
		mkdirSync(committed, { recursive: true });
		mkdirSync(otherEvidence, { recursive: true });

		// Directly inside repoRoot (outside token-efficiency-p2)
		assert.throws(
			() => assertSafeOutputDir(join(otherEvidence, "new-run"), committed, repoRoot),
			/inside repository/i,
		);

		// Symlink pointing to committed evidence dir (and non-existent descendant under it)
		const linkToCommitted = join(sandbox, "link-committed");
		symlinkSync(committed, linkToCommitted);
		assert.throws(
			() => assertSafeOutputDir(linkToCommitted, committed, repoRoot),
			/committed evidence directory/i,
		);
		assert.throws(
			() => assertSafeOutputDir(join(linkToCommitted, "fresh", "sub"), committed, repoRoot),
			/committed evidence directory/i,
		);

		// Dangling symlink pointing to a non-existent dir inside repoRoot
		const danglingToRepo = join(sandbox, "dangling-repo");
		symlinkSync(join(repoRoot, "does-not-exist-yet"), danglingToRepo);
		assert.throws(
			() => assertSafeOutputDir(danglingToRepo, committed, repoRoot),
			/inside repository/i,
		);

		// Symlink loop
		const loopA = join(sandbox, "loop-a");
		const loopB = join(sandbox, "loop-b");
		symlinkSync(loopB, loopA);
		symlinkSync(loopA, loopB);
		assert.throws(() => canonicalizePath(loopA), /symlink loop/i);

		// Safe empty directory outside repoRoot succeeds
		const safeOut = join(sandbox, "safe-out");
		mkdirSync(safeOut);
		assert.equal(assertSafeOutputDir(safeOut, committed, repoRoot), safeOut);
	} finally {
		rmSync(sandbox, { recursive: true, force: true });
	}
});

test("finalizeBenchmarkOutput runs redaction before writing metadata, keeps outputDir, and records truthful redacted status", () => {
	const sandbox = mkdtempSync(join(tmpdir(), "p2-finalize-"));
	try {
		// Case 1: redaction succeeds
		const outOk = join(sandbox, "out-ok");
		const scratchOk = join(sandbox, "scratch-ok");
		mkdirSync(outOk, { recursive: true });
		mkdirSync(scratchOk, { recursive: true });
		const transcriptOk = join(outOk, "trial.jsonl");
		writeFileSync(transcriptOk, '{"ok":true}\n');
		const events = [];
		const okRes = finalizeBenchmarkOutput({
			outputDir: outOk,
			metadata: { after_sha: "abc", after_dirty: false, runs: [] },
			redactScriptPath: "/redact.py",
			skipRedact: false,
			scratchRoot: scratchOk,
			runRedact: () => {
				events.push("redact");
				return { ran: true, skipped: false };
			},
			writeFile: (path, data) => {
				events.push("write-metadata");
				writeFileSync(path, data);
			},
		});
		assert.deepEqual(events, ["redact", "write-metadata"]);
		assert.equal(okRes.redactionError, null);
		assert.equal(okRes.finalMetadata.redacted, true);
		assert.equal(existsSync(scratchOk), false);
		assert.equal(existsSync(transcriptOk), true);
		assert.equal(JSON.parse(readFileSync(join(outOk, "metadata.json"), "utf8")).redacted, true);

		// Case 2: redaction throws -> metadata records redacted: false and redaction_error, scratch cleaned, outputDir preserved
		const outFail = join(sandbox, "out-fail");
		const scratchFail = join(sandbox, "scratch-fail");
		mkdirSync(outFail, { recursive: true });
		mkdirSync(scratchFail, { recursive: true });
		const transcriptFail = join(outFail, "trial.jsonl");
		writeFileSync(transcriptFail, '{"raw":true}\n');
		const failRes = finalizeBenchmarkOutput({
			outputDir: outFail,
			metadata: { after_sha: "abc", after_dirty: true, runs: [] },
			redactScriptPath: "/redact.py",
			skipRedact: false,
			scratchRoot: scratchFail,
			runRedact: () => {
				throw new Error("python3 exit 1");
			},
		});
		assert.equal(failRes.redactionError, "python3 exit 1");
		const metaFail = JSON.parse(readFileSync(join(outFail, "metadata.json"), "utf8"));
		assert.equal(metaFail.redacted, false);
		assert.equal(metaFail.redaction_error, "python3 exit 1");
		assert.equal(metaFail.after_dirty, true);
		assert.equal(existsSync(scratchFail), false);
		assert.equal(existsSync(transcriptFail), true);

		// Case 3: explicit skip -> runRedact never called, metadata records redacted: false
		const outSkip = join(sandbox, "out-skip");
		mkdirSync(outSkip, { recursive: true });
		let called = false;
		const skipRes = finalizeBenchmarkOutput({
			outputDir: outSkip,
			metadata: { runs: [] },
			redactScriptPath: "/redact.py",
			skipRedact: true,
			runRedact: () => {
				called = true;
				return { ran: true, skipped: false };
			},
		});
		assert.equal(called, false);
		assert.equal(skipRes.finalMetadata.redacted, false);
		assert.equal(JSON.parse(readFileSync(join(outSkip, "metadata.json"), "utf8")).redacted, false);
	} finally {
		rmSync(sandbox, { recursive: true, force: true });
	}
});

test("runWithPrivateHc stops private hc on both success and failure, but not if start fails", async () => {
	const events = [];
	const ok = await runWithPrivateHc(
		{
			env: { HC_SESSION: "s1" },
			startHc: (e) => events.push(`start:${e.HC_SESSION}`),
			stopHc: (e) => events.push(`stop:${e.HC_SESSION}`),
		},
		async () => {
			events.push("run");
			return 42;
		},
	);
	assert.equal(ok, 42);
	assert.deepEqual(events, ["start:s1", "run", "stop:s1"]);

	events.length = 0;
	await assert.rejects(
		() => runWithPrivateHc(
			{
				env: { HC_SESSION: "s2" },
				startHc: (e) => events.push(`start:${e.HC_SESSION}`),
				stopHc: (e) => events.push(`stop:${e.HC_SESSION}`),
			},
			async () => {
				events.push("boom");
				throw new Error("parent timeout");
			},
		),
		/parent timeout/,
	);
	assert.deepEqual(events, ["start:s2", "boom", "stop:s2"]);

	events.length = 0;
	await assert.rejects(
		() => runWithPrivateHc(
			{
				env: { HC_SESSION: "s3" },
				startHc: () => {
					events.push("start-fail");
					throw new Error("hc start failed");
				},
				stopHc: () => events.push("should-not-stop"),
			},
			async () => {
				events.push("should-not-run");
			},
		),
		/hc start failed/,
	);
	assert.deepEqual(events, ["start-fail"]);
});

test("detectGitDirty reports clean vs modified git status output", () => {
	assert.equal(detectGitDirty("/repo", () => ""), false);
	assert.equal(detectGitDirty("/repo", () => "  \n"), false);
	assert.equal(detectGitDirty("/repo", () => " M docs/token-benchmark/scripts/run-p2-benchmark.mjs\n"), true);
});

test("startPrivateHc stops half-started hc server when status fails after start succeeds", () => {
	const env = { HC_SESSION: "half-start" };

	// Start succeeds, status succeeds -> stopHc is not called
	const okCalls = [];
	const okStatus = startPrivateHc(env, {
		exec: (_cmd, args) => {
			okCalls.push(args.join(" "));
			return args.includes("status") ? '{"running":true}' : "";
		},
		stopHc: () => okCalls.push("stop"),
	});
	assert.deepEqual(okStatus, { running: true });
	assert.deepEqual(okCalls, ["server start --json", "server status --json"]);

	// Start succeeds, status fails -> stopHc IS called and error rethrown
	const statusFailCalls = [];
	assert.throws(
		() => startPrivateHc(env, {
			exec: (_cmd, args) => {
				statusFailCalls.push(args.join(" "));
				if (args.includes("status")) throw new Error("status timeout");
				return "";
			},
			stopHc: (e) => statusFailCalls.push(`stop:${e.HC_SESSION}`),
		}),
		/status timeout/,
	);
	assert.deepEqual(statusFailCalls, ["server start --json", "server status --json", "stop:half-start"]);

	// Start fails -> status and stopHc are NOT called
	const startFailCalls = [];
	assert.throws(
		() => startPrivateHc(env, {
			exec: (_cmd, args) => {
				startFailCalls.push(args.join(" "));
				throw new Error("start failed");
			},
			stopHc: () => startFailCalls.push("stop"),
		}),
		/start failed/,
	);
	assert.deepEqual(startFailCalls, ["server start --json"]);
});

test("withScratchDir removes scratch directory on success and setup failure", async () => {
	const sandbox = mkdtempSync(join(tmpdir(), "p2-scratch-helper-"));
	try {
		const okDir = join(sandbox, "ok");
		const result = await withScratchDir(
			{ create: () => { mkdirSync(okDir); return okDir; } },
			async (root) => {
				assert.equal(existsSync(root), true);
				return "done";
			},
		);
		assert.equal(result, "done");
		assert.equal(existsSync(okDir), false);

		const failDir = join(sandbox, "fail");
		await assert.rejects(
			() => withScratchDir(
				{ create: () => { mkdirSync(failDir); return failDir; } },
				async (root) => {
					writeFileSync(join(root, "partial.txt"), "data");
					throw new Error("clone failed");
				},
			),
			/clone failed/,
		);
		assert.equal(existsSync(failDir), false);
	} finally {
		rmSync(sandbox, { recursive: true, force: true });
	}
});

test("main cleans up scratch directory when setup fails (missing P2_BENCH_REPO)", () => {
	const sandbox = mkdtempSync(join(tmpdir(), "p2-main-setup-fail-"));
	const isolatedTmp = join(sandbox, "tmp");
	const outDir = join(sandbox, "out");
	mkdirSync(isolatedTmp, { recursive: true });
	mkdirSync(outDir, { recursive: true });
	const scriptPath = fileURLToPath(new URL("./run-p2-benchmark.mjs", import.meta.url));
	try {
		assert.throws(
			() => execFileSync(process.execPath, [scriptPath], {
				env: {
					...process.env,
					TMPDIR: isolatedTmp,
					P2_OUTPUT_DIR: outDir,
					P2_BENCH_REPO: join(sandbox, "missing-repo"),
					P2_WORKLOADS: "noop",
				},
				stdio: "pipe",
			}),
		);
		const leftovers = readdirSync(isolatedTmp).filter((name) => name.startsWith("p2b-"));
		assert.deepEqual(leftovers, []);
	} finally {
		rmSync(sandbox, { recursive: true, force: true });
	}
});
