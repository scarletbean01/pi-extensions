import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { verifyEvidence } from "./evidence.ts";
import { BootstrapService, type ExecResult } from "./lifecycle.ts";
import { atomicJson, readJson, readyPath, type WorkerConfig } from "./session-store.ts";
import { pinHostEnv } from "./test-support/host-pin.ts";
import {
	captureSnapshot,
	DEFAULT_SNAPSHOT_MAX_BYTES,
	diffSnapshots,
	type SnapshotOptions,
} from "./snapshot.ts";
import {
	beginVerificationCheck,
	evaluateApplicability,
	evaluateNodeVerification,
	finishVerificationCheck,
	readVerificationRecords,
	runVerificationCommand,
	snapshotScope,
	VERIFICATION_RECORD_VERSION,
	verificationPath,
} from "./verification.ts";

const identity = {
	run_id: "run-v3",
	node_id: "impl",
	persona_name: "builder",
	attempt_id: "a1-impl.1",
	instance_id: "a1-impl",
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args], {
		cwd,
		encoding: "utf8",
	}).trim();
}

function makeSession(t: test.TestContext): { root: string; session: string } {
	const root = mkdtempSync(join(tmpdir(), "bootstrap-ver-v3-"));
	const session = join(root, "session");
	mkdirSync(session, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, session };
}

function runCheck(
	session: string,
	project: string,
	checkId: string,
	options: {
		scope?: string[];
		result?: "pass" | "fail" | "error";
		during?: () => void;
		snapshotOptions?: SnapshotOptions;
	} = {},
) {
	const started = beginVerificationCheck(project, checkId, options.scope, options.snapshotOptions);
	options.during?.();
	return finishVerificationCheck(
		session,
		identity,
		started,
		{ result: options.result ?? "pass" },
		identity.instance_id,
		options.snapshotOptions,
	);
}

test("shared snapshot serves Git, non-Git, linked worktree, and subdirectory checkouts identically without relying on Git state", t => {
	const { root, session } = makeSession(t);

	// 1. Non-Git project
	const nonGit = join(root, "non-git");
	mkdirSync(join(nonGit, "src"), { recursive: true });
	writeFileSync(join(nonGit, "src", "app.ts"), "export const v = 1;\n");

	// 2. Main Git repo + linked worktree + subdirectory project
	const repo = join(root, "git-repo");
	mkdirSync(join(repo, "packages", "sub", "src"), { recursive: true });
	writeFileSync(join(repo, "root.txt"), "root\n");
	writeFileSync(join(repo, "packages", "sub", "src", "app.ts"), "export const v = 1;\n");
	git(repo, "init");
	git(repo, "add", ".");
	git(repo, "commit", "-m", "initial");

	const wt = join(root, "linked-wt");
	git(repo, "worktree", "add", "-b", "feat", wt);
	writeFileSync(join(wt, "packages", "sub", "src", "untracked.ts"), "export const u = 1;\n");

	const subProj = join(repo, "packages", "sub");

	const snapNonGit = captureSnapshot(nonGit);
	const snapSub = captureSnapshot(subProj);
	const snapWt = captureSnapshot(wt);

	assert.equal(snapNonGit.complete, true);
	assert.equal(snapSub.complete, true);
	assert.equal(snapWt.complete, true);

	assert.deepEqual(Object.keys(snapNonGit.files), ["src/app.ts"]);
	assert.deepEqual(Object.keys(snapSub.files), ["src/app.ts"]);
	assert.equal(snapSub.files["src/app.ts"].sha256, snapNonGit.files["src/app.ts"].sha256);

	// Linked worktree has .git as a gitdir pointer file; it must be excluded while working tree files are captured.
	assert.ok(!(".git" in snapWt.files));
	assert.ok("root.txt" in snapWt.files);
	assert.ok("packages/sub/src/app.ts" in snapWt.files);
	assert.ok("packages/sub/src/untracked.ts" in snapWt.files);

	// Verification check on linked worktree passes, and even if HEAD stays identical, modifying a tracked/untracked file marks it stale.
	const wtCheck = runCheck(session, wt, "wt-tests");
	assert.equal(wtCheck.record.version, VERIFICATION_RECORD_VERSION);
	assert.equal(wtCheck.applicability, "current");
	assert.deepEqual(verifyEvidence(session, identity.instance_id, wt, ["wt-tests"], identity.run_id).map(e => e.status), ["passing"]);

	const headBefore = git(wt, "rev-parse", "HEAD");
	writeFileSync(join(wt, "packages", "sub", "src", "app.ts"), "export const v = 2;\n");
	assert.equal(git(wt, "rev-parse", "HEAD"), headBefore);
	assert.deepEqual(verifyEvidence(session, identity.instance_id, wt, ["wt-tests"], identity.run_id).map(e => e.status), ["stale"]);
});

test("identity covers path presence, kind, executable state, regular-file bytes, and symlink target without following outside links", t => {
	const { root, session } = makeSession(t);
	const outside = join(root, "outside");
	const project = join(root, "project");
	mkdirSync(outside, { recursive: true });
	mkdirSync(join(project, "bin"), { recursive: true });
	writeFileSync(join(outside, "secret.txt"), "top-secret-v1\n");
	writeFileSync(join(outside, "other.txt"), "other-secret\n");
	mkdirSync(join(outside, "dir"), { recursive: true });
	writeFileSync(join(outside, "dir", "inside.txt"), "must-not-walk\n");

	const scriptPath = join(project, "bin", "run.sh");
	writeFileSync(scriptPath, "#!/bin/sh\necho ok\n", { mode: 0o644 });
	const outLinkPath = join(project, "ext-link");
	const dirLinkPath = join(project, "ext-dir-link");
	const brokenLinkPath = join(project, "broken-link");
	const cycleLinkPath = join(project, "cycle-link");
	symlinkSync(join(outside, "secret.txt"), outLinkPath);
	symlinkSync(join(outside, "dir"), dirLinkPath);
	symlinkSync("./does-not-exist", brokenLinkPath);
	symlinkSync(".", cycleLinkPath);

	const checkRes = runCheck(session, project, "identity-check");
	assert.equal(checkRes.applicability, "current");
	const snap = checkRes.record.after_snapshot;
	assert.equal(snap.files["bin/run.sh"].kind, "file");
	if (process.platform !== "win32") {
		assert.equal(snap.files["bin/run.sh"].executable, false);
	}
	assert.equal(snap.files["ext-link"].kind, "symlink");
	assert.equal(snap.files["ext-link"].target, join(outside, "secret.txt"));
	assert.equal(snap.files["ext-dir-link"].kind, "symlink");
	assert.equal(snap.files["ext-dir-link"].target, join(outside, "dir"));
	assert.equal(snap.files["broken-link"].kind, "symlink");
	assert.equal(snap.files["broken-link"].target, "./does-not-exist");
	assert.equal(snap.files["cycle-link"].kind, "symlink");
	assert.equal(snap.files["cycle-link"].target, ".");
	assert.ok(!("ext-dir-link/inside.txt" in snap.files), "must not follow directory symlink outside project");

	// Editing the outside target file does NOT follow the symlink or alter the project snapshot.
	writeFileSync(join(outside, "secret.txt"), "top-secret-v2\n");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["identity-check"], identity.run_id)[0].status, "passing");

	// Changing executable state with identical file bytes invalidates applicability.
	if (process.platform !== "win32") {
		chmodSync(scriptPath, 0o755);
		const evMode = evaluateApplicability(checkRes.record, project);
		assert.equal(evMode.applicability, "stale");
		assert.deepEqual(evMode.changed_paths, ["bin/run.sh"]);
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["identity-check"], identity.run_id)[0].status, "stale");
		chmodSync(scriptPath, 0o644);
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["identity-check"], identity.run_id)[0].status, "passing");
	}

	// Retargeting a symlink invalidates applicability even when both targets are outside the project.
	unlinkSync(outLinkPath);
	symlinkSync(join(outside, "other.txt"), outLinkPath);
	const evSymlink = evaluateApplicability(checkRes.record, project);
	assert.equal(evSymlink.applicability, "stale");
	assert.deepEqual(evSymlink.changed_paths, ["ext-link"]);

	// Replacing a symlink with a regular file whose content equals "symlink:<target>" or "<target>" is detected by kind!
	const refreshed = runCheck(session, project, "identity-check");
	assert.equal(refreshed.applicability, "current");
	unlinkSync(brokenLinkPath);
	writeFileSync(brokenLinkPath, "./does-not-exist");
	const evKind = evaluateApplicability(refreshed.record, project);
	assert.equal(evKind.applicability, "stale");
	assert.deepEqual(evKind.changed_paths, ["broken-link"]);

	// Same-size regular file overwrite invalidates applicability.
	const refreshed2 = runCheck(session, project, "identity-check");
	writeFileSync(brokenLinkPath, "./does-not-exist".replace("does", "DOES"));
	assert.equal(evaluateApplicability(refreshed2.record, project).applicability, "stale");
});

test("inclusions and exclusions: includes ignored/untracked and nested node_modules/submodules, excludes root node_modules, root .pi/agent-sessions, and root/nested .git", t => {
	const { root, session } = makeSession(t);
	const project = join(root, "repo");
	mkdirSync(join(project, "src"), { recursive: true });
	mkdirSync(join(project, "node_modules", "pkg"), { recursive: true });
	mkdirSync(join(project, "packages", "web", "node_modules", "dep"), { recursive: true });
	mkdirSync(join(project, ".pi", "agent-sessions", "run-1"), { recursive: true });
	mkdirSync(join(project, "packages", "web", ".pi", "agent-sessions"), { recursive: true });
	mkdirSync(join(project, "vendor", "nested-repo"), { recursive: true });
	mkdirSync(join(project, "vendor", "submodule-like"), { recursive: true });

	writeFileSync(join(project, ".gitignore"), "*.log\ndist/\n");
	writeFileSync(join(project, "src", "main.ts"), "export const main = 1;\n");
	writeFileSync(join(project, "debug.log"), "ignored-file\n");
	mkdirSync(join(project, "dist"), { recursive: true });
	writeFileSync(join(project, "dist", "bundle.js"), "ignored-dir-file\n");
	writeFileSync(join(project, "untracked.txt"), "untracked-content\n");
	writeFileSync(join(project, ".pi", "bootstrap.json"), "{}\n");
	writeFileSync(join(project, ".pi", "agent-sessions", "run-1", "manifest.json"), "{}\n");
	writeFileSync(join(project, "packages", "web", ".pi", "agent-sessions", "note.txt"), "nested-ok\n");
	writeFileSync(join(project, "node_modules", "pkg", "index.js"), "excluded-root-nm\n");
	writeFileSync(join(project, "packages", "web", "node_modules", "dep", "index.js"), "included-nested-nm\n");

	git(project, "init");
	git(project, "add", ".gitignore", "src/main.ts", ".pi/bootstrap.json");
	git(project, "commit", "-m", "init");

	// Real nested Git repo inside vendor/nested-repo
	writeFileSync(join(project, "vendor", "nested-repo", "lib.ts"), "export const lib = 1;\n");
	git(project, "init", "vendor/nested-repo");
	git(join(project, "vendor", "nested-repo"), "add", "lib.ts");
	git(join(project, "vendor", "nested-repo"), "commit", "-m", "nested init");
	writeFileSync(join(project, "vendor", "nested-repo", "nested-untracked.ts"), "export const u = 2;\n");

	// Submodule-style .git file pointer inside vendor/submodule-like
	writeFileSync(join(project, "vendor", "submodule-like", ".git"), "gitdir: ../../.git/modules/vendor/submodule-like\n");
	writeFileSync(join(project, "vendor", "submodule-like", "mod.ts"), "export const m = 1;\n");

	const snap = captureSnapshot(project);
	assert.equal(snap.complete, true);
	assert.equal(snap.scope_kind, "conservative");

	// Exclusions
	const keys = Object.keys(snap.files);
	assert.ok(!keys.some(k => k === ".git" || k.startsWith(".git/")));
	assert.ok(!keys.some(k => k === "node_modules" || k.startsWith("node_modules/")));
	assert.ok(!keys.some(k => k === ".pi/agent-sessions" || k.startsWith(".pi/agent-sessions/")));
	assert.ok(!keys.some(k => k.includes("/.git/") || k.endsWith("/.git")));

	// Inclusions
	assert.ok("debug.log" in snap.files, "ignored file must be included");
	assert.ok("dist/bundle.js" in snap.files, "ignored directory file must be included");
	assert.ok("untracked.txt" in snap.files, "untracked file must be included");
	assert.ok(".pi/bootstrap.json" in snap.files, ".pi/bootstrap.json must be included");
	assert.ok("packages/web/.pi/agent-sessions/note.txt" in snap.files, "nested .pi/agent-sessions must be included");
	assert.ok("packages/web/node_modules/dep/index.js" in snap.files, "nested node_modules must be included");
	assert.ok("vendor/nested-repo/lib.ts" in snap.files, "nested repo checked-out file must be captured");
	assert.ok("vendor/nested-repo/nested-untracked.ts" in snap.files, "nested repo untracked file must be captured");
	assert.ok("vendor/submodule-like/mod.ts" in snap.files, "submodule checked-out file must be captured");

	// Editing a nested repo file or an ignored file marks a conservative verification check stale.
	const check = runCheck(session, project, "full-check");
	assert.equal(check.applicability, "current");
	writeFileSync(join(project, "vendor", "nested-repo", "lib.ts"), "export const lib = 2;\n");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["full-check"], identity.run_id)[0].status, "stale");

	const check2 = runCheck(session, project, "full-check");
	writeFileSync(join(project, "debug.log"), "ignored-file-v2\n");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["full-check"], identity.run_id)[0].status, "stale");
});

test("Git index.lock alone does not invalidate capture", t => {
	const { root, session } = makeSession(t);
	const project = join(root, "repo");
	mkdirSync(join(project, "src"), { recursive: true });
	writeFileSync(join(project, "src", "a.ts"), "export const a = 1;\n");
	git(project, "init");
	git(project, "add", ".");
	git(project, "commit", "-m", "init");

	// Create root .git/index.lock (even unreadable) and nested .git/index.lock
	const rootLock = join(project, ".git", "index.lock");
	writeFileSync(rootLock, "locked\n");
	if (process.platform !== "win32") chmodSync(rootLock, 0o000);
	try {
		mkdirSync(join(project, "sub", ".git"), { recursive: true });
		writeFileSync(join(project, "sub", ".git", "index.lock"), "nested-lock\n");
		writeFileSync(join(project, "sub", "b.ts"), "export const b = 1;\n");

		const res = runCheck(session, project, "lock-check");
		assert.equal(res.record.before_snapshot.complete, true);
		assert.equal(res.record.after_snapshot.complete, true);
		assert.equal(res.applicability, "current");
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["lock-check"], identity.run_id)[0].status, "passing");
	} finally {
		try { chmodSync(rootLock, 0o600); } catch { /* ignore */ }
	}
});

test("declared scope filters capture while omitted scope covers whole project outside exclusions", t => {
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(join(project, "src"), { recursive: true });
	mkdirSync(join(project, "docs"), { recursive: true });
	writeFileSync(join(project, "src", "index.ts"), "export const x = 1;\n");
	writeFileSync(join(project, "docs", "guide.md"), "guide v1\n");

	const scoped = runCheck(session, project, "scoped-check", { scope: ["src/**"] });
	assert.equal(scoped.record.scope_kind, "declared");
	assert.deepEqual(Object.keys(scoped.record.after_snapshot.files), ["src/index.ts"]);
	assert.equal(scoped.applicability, "current");

	// Outside-scope edit leaves scoped check passing, but invalidates conservative check
	const full = runCheck(session, project, "full-check");
	assert.equal(full.record.scope_kind, "conservative");
	writeFileSync(join(project, "docs", "guide.md"), "guide v2\n");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["scoped-check"], identity.run_id)[0].status, "passing");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["full-check"], identity.run_id)[0].status, "stale");

	// Empty or escaping scope produces incomplete snapshot and unverified check
	const empty = runCheck(session, project, "empty-scope", { scope: [] });
	assert.equal(empty.record.after_snapshot.complete, false);
	assert.equal(empty.applicability, "unknown");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["empty-scope"], identity.run_id)[0].status, "unverified");

	const escaping = runCheck(session, project, "escaping-scope", { scope: ["src/../../etc/passwd"] });
	assert.equal(escaping.record.after_snapshot.complete, false);
	assert.equal(escaping.applicability, "unknown");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["escaping-scope"], identity.run_id)[0].status, "unverified");
});

test("unreadable paths yield incomplete snapshots and unverified checks (unless outside declared scope)", t => {
	if (process.platform === "win32" || process.getuid?.() === 0) return;
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(join(project, "src"), { recursive: true });
	mkdirSync(join(project, "locked-dir"), { recursive: true });
	const secretFile = join(project, "src", "secret.txt");
	const lockedDirFile = join(project, "locked-dir", "hidden.txt");
	writeFileSync(join(project, "src", "ok.txt"), "ok\n");
	writeFileSync(secretFile, "no-read\n");
	writeFileSync(lockedDirFile, "hidden\n");

	chmodSync(secretFile, 0o000);
	try {
		const unreadableFileCheck = runCheck(session, project, "unreadable-file");
		assert.equal(unreadableFileCheck.record.before_snapshot.complete, false);
		assert.equal(unreadableFileCheck.record.scope_kind, "unknown");
		assert.equal(unreadableFileCheck.applicability, "unknown");
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["unreadable-file"], identity.run_id)[0].status, "unverified");
		const nodeEval = evaluateNodeVerification(session, identity.instance_id, project, ["unreadable-file"], identity.run_id);
		assert.ok(nodeEval.blockers.some(b => /unreadable-file.*unknown/i.test(b)));

		// Scoped check pruning secretFile stays passing even when locked-dir is chmod 000.
		chmodSync(secretFile, 0o600);
		chmodSync(join(project, "locked-dir"), 0o000);
		const scopedOk = runCheck(session, project, "scoped-ok", { scope: ["src/ok.txt"] });
		assert.equal(scopedOk.applicability, "current");
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["scoped-ok"], identity.run_id)[0].status, "passing");

		// Unreadable directory in scope marks check unverified
		const unreadableDirCheck = runCheck(session, project, "unreadable-dir");
		assert.equal(unreadableDirCheck.record.after_snapshot.complete, false);
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["unreadable-dir"], identity.run_id)[0].status, "unverified");
	} finally {
		try { chmodSync(secretFile, 0o600); } catch { /* ignore */ }
		try { chmodSync(join(project, "locked-dir"), 0o700); } catch { /* ignore */ }
	}
});

test("detected concurrent mutation during capture yields incomplete snapshot and unverified check", t => {
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	const target = join(project, "data.txt");
	const linkPath = join(project, "link.txt");
	writeFileSync(target, "initial-data\n");
	symlinkSync("a", linkPath);

	// 1. In-place length change right before open/read
	const mutContent = captureSnapshot(project, undefined, {
		onBeforeRead(rel) {
			if (rel === "data.txt") writeFileSync(target, "mutated-longer-data\n");
		},
	});
	assert.equal(mutContent.complete, false);
	assert.equal(mutContent.scope_kind, "unknown");
	assert.match(mutContent.reason ?? "", /Concurrent mutation/i);

	// 2. Atomic rename replacement right before open
	writeFileSync(target, "initial-data\n");
	const staging = join(root, "staging.txt");
	const mutRename = captureSnapshot(project, undefined, {
		onBeforeRead(rel) {
			if (rel === "data.txt") {
				writeFileSync(staging, "same-len-123\n");
				renameSync(staging, target);
			}
		},
	});
	assert.equal(mutRename.complete, false);
	assert.match(mutRename.reason ?? "", /Concurrent mutation/i);

	// 3. Regular file replaced with symlink right before open (O_NOFOLLOW -> ELOOP)
	const mutSymlinkSwap = captureSnapshot(project, undefined, {
		onBeforeRead(rel) {
			if (rel === "data.txt") {
				unlinkSync(target);
				symlinkSync("other", target);
			}
		},
	});
	assert.equal(mutSymlinkSwap.complete, false);
	assert.match(mutSymlinkSwap.reason ?? "", /Concurrent mutation/i);

	// Restore regular file and verify deletion race
	unlinkSync(target);
	writeFileSync(target, "initial-data\n");
	const mutDelete = captureSnapshot(project, undefined, {
		onBeforeRead(rel) {
			if (rel === "data.txt") unlinkSync(target);
		},
	});
	assert.equal(mutDelete.complete, false);
	assert.match(mutDelete.reason ?? "", /Concurrent mutation/i);

	// 4. Symlink target mutated during read
	writeFileSync(target, "initial-data\n");
	const mutLink = captureSnapshot(project, undefined, {
		onBeforeRead(rel) {
			if (rel === "link.txt") {
				unlinkSync(linkPath);
				symlinkSync("b", linkPath);
			}
		},
	});
	assert.equal(mutLink.complete, false);
	assert.match(mutLink.reason ?? "", /Concurrent mutation/i);

	// Passing verification check whose snapshot experienced concurrent mutation becomes unverified
	let mutatedOnce = false;
	const checkMut = runCheck(session, project, "mut-check", {
		snapshotOptions: {
			onBeforeRead(rel) {
				if (!mutatedOnce && rel === "data.txt") {
					mutatedOnce = true;
					writeFileSync(target, "changed-mid-snap\n");
				}
			},
		},
	});
	assert.equal(checkMut.record.before_snapshot.complete, false);
	assert.equal(checkMut.applicability, "unknown");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["mut-check"], identity.run_id)[0].status, "unverified");
});

test("file, byte (including single oversized untracked file), and time budget exhaustion yield incomplete snapshots and unverified checks", t => {
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	for (let i = 0; i < 6; i++) {
		writeFileSync(join(project, `f${i}.txt`), "0123456789");
	}

	// File budget exhaustion
	const fileBudget = runCheck(session, project, "file-budget", {
		snapshotOptions: { maxFiles: 3 },
	});
	assert.equal(fileBudget.record.before_snapshot.complete, false);
	assert.match(fileBudget.record.before_snapshot.reason ?? "", /exceeded 3 files/);
	assert.equal(fileBudget.applicability, "unknown");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["file-budget"], identity.run_id)[0].status, "unverified");

	// Byte budget exhaustion (custom small budget)
	const byteBudget = runCheck(session, project, "byte-budget", {
		snapshotOptions: { maxBytes: 25 },
	});
	assert.equal(byteBudget.record.before_snapshot.complete, false);
	assert.match(byteBudget.record.before_snapshot.reason ?? "", /exceeded 25 bytes/);
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["byte-budget"], identity.run_id)[0].status, "unverified");

	// Time budget exhaustion (deterministic clock)
	let tick = 0;
	const timeBudget = runCheck(session, project, "time-budget", {
		snapshotOptions: {
			maxTimeMs: 5,
			nowMs: () => {
				tick += 3;
				return tick;
			},
		},
	});
	assert.equal(timeBudget.record.before_snapshot.complete, false);
	assert.match(timeBudget.record.before_snapshot.reason ?? "", /time budget/);
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["time-budget"], identity.run_id)[0].status, "unverified");

	// Single oversized untracked file exceeding DEFAULT_SNAPSHOT_MAX_BYTES (sparse file -> 0 disk blocks, instant)
	const hugeUntracked = join(project, "oversized-untracked.bin");
	writeFileSync(hugeUntracked, "");
	truncateSync(hugeUntracked, DEFAULT_SNAPSHOT_MAX_BYTES + 4096);
	const oversizedRes = runCheck(session, project, "oversized-default");
	assert.equal(oversizedRes.record.before_snapshot.complete, false);
	assert.match(oversizedRes.record.before_snapshot.reason ?? "", /bytes/);
	assert.equal(oversizedRes.applicability, "unknown");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["oversized-default"], identity.run_id)[0].status, "unverified");
});

test("verification v3 scales past the old 5,000-file limit", t => {
	const { root, session } = makeSession(t);
	const project = join(root, "large");
	mkdirSync(project, { recursive: true });
	for (let i = 0; i < 5_100; i++) {
		writeFileSync(join(project, `file-${String(i).padStart(4, "0")}.txt`), "");
	}

	const res = runCheck(session, project, "large-check");
	assert.equal(res.record.version, VERIFICATION_RECORD_VERSION);
	assert.equal(res.record.before_snapshot.complete, true);
	assert.equal(res.record.after_snapshot.complete, true);
	assert.equal(Object.keys(res.record.after_snapshot.files).length, 5_100);
	assert.equal(res.applicability, "current");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["large-check"], identity.run_id)[0].status, "passing");
});

test("verification v3 reads legacy v2 records as history only, never compares them with v3 snapshots, and rerunning appends v3", async t => {
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	const filePath = join(project, "app.ts");
	writeFileSync(filePath, "export const x = 1;\n");

	// Capture real hash using current snapshot so the legacy v2 file has matching sha256/size (proving we refuse comparison by version, not hash mismatch!)
	const currentSnap = captureSnapshot(project);
	const legacyEntry = {
		sha256: currentSnap.files["app.ts"].sha256,
		size: currentSnap.files["app.ts"].size,
	};
	const legacySnapshot = {
		captured_at: "2026-11-01T00:00:00.000Z",
		project_cwd: currentSnap.project_cwd,
		scope_kind: "conservative",
		complete: true,
		files: { "app.ts": legacyEntry },
	};
	const legacyRecord = {
		version: 2,
		check_id: "tests",
		result: "pass",
		identity,
		started_at: "2026-11-01T00:00:00.000Z",
		completed_at: "2026-11-01T00:00:01.000Z",
		scope_kind: "conservative",
		before_snapshot: legacySnapshot,
		after_snapshot: legacySnapshot,
		changed_during_check: [],
	};
	const vPath = verificationPath(session, identity.instance_id);
	atomicJson(vPath, {
		version: 2,
		identity,
		records: [legacyRecord],
	});

	// 1. Legacy v2 records stay readable as history.
	const readRecords = readVerificationRecords(session, identity.instance_id, identity.run_id);
	assert.equal(readRecords.length, 1);
	assert.equal(readRecords[0].version, 2);

	// 2. Legacy v2 record is NEVER compared with v3 snapshots, even though sha256 & size match!
	const legacyEval = evaluateApplicability(readRecords[0], project);
	assert.equal(legacyEval.applicability, "unknown");
	assert.match(legacyEval.reason ?? "", /Legacy verification record.*version 2/i);

	const evidenceBeforeRerun = verifyEvidence(session, identity.instance_id, project, ["tests"], identity.run_id);
	assert.equal(evidenceBeforeRerun[0].status, "unverified");

	// A legacy v2 failed record still reports "failed" while remaining readable history.
	const v2FailPath = verificationPath(session, "a1-impl-v2fail");
	const v2FailId = { ...identity, instance_id: "a1-impl-v2fail", attempt_id: "a1-impl-v2fail.1" };
	atomicJson(v2FailPath, {
		version: 2,
		identity: v2FailId,
		records: [{ ...legacyRecord, result: "fail", detail: "old failure", identity: v2FailId }],
	});
	assert.equal(verifyEvidence(session, "a1-impl-v2fail", project, ["tests"], identity.run_id)[0].status, "failed");

	// Malformed v2 (version 3 record inside version 2 file) and malformed v3 (symlink missing target) fail closed on read.
	const badV2Path = verificationPath(session, "a1-impl-badv2");
	const badV2Id = { ...identity, instance_id: "a1-impl-badv2", attempt_id: "a1-impl-badv2.1" };
	atomicJson(badV2Path, {
		version: 2,
		identity: badV2Id,
		records: [{ ...legacyRecord, version: 3, identity: badV2Id }],
	});
	assert.throws(() => readVerificationRecords(session, "a1-impl-badv2", identity.run_id), /malformed verification record/i);

	const badV3Path = verificationPath(session, "a1-impl-badv3");
	const badV3Id = { ...identity, instance_id: "a1-impl-badv3", attempt_id: "a1-impl-badv3.1" };
	atomicJson(badV3Path, {
		version: 3,
		identity: badV3Id,
		records: [{
			...legacyRecord,
			version: 3,
			identity: badV3Id,
			before_snapshot: currentSnap,
			after_snapshot: {
				...currentSnap,
				files: { "bad-link": { kind: "symlink", sha256: "abc", size: 3 } },
			},
		}],
	});
	assert.throws(() => readVerificationRecords(session, "a1-impl-badv3", identity.run_id), /missing target/i);

	// Missing kind in a v3 snapshot entry also fails closed.
	atomicJson(badV3Path, {
		version: 3,
		identity: badV3Id,
		records: [{ ...legacyRecord, version: 3, identity: badV3Id }],
	});
	assert.throws(() => readVerificationRecords(session, "a1-impl-badv3", identity.run_id), /missing valid kind/i);

	const nodeEvalBefore = evaluateNodeVerification(session, identity.instance_id, project, ["tests"], identity.run_id);
	assert.equal(nodeEvalBefore.evaluations[0].history_count, 1);
	assert.equal(nodeEvalBefore.evaluations[0].applicability, "unknown");
	assert.ok(nodeEvalBefore.blockers.some(b => /tests.*unknown/i.test(b)));

	// 3. Rerunning the check appends a v3 record, preserves the v2 record as history, upgrades file to v3, and passes!
	const rerun = await runVerificationCommand({
		sessionDir: session,
		projectCwd: project,
		identity,
		checkId: "tests",
		command: "true",
	});
	assert.equal(rerun.record.version, 3);
	assert.equal(rerun.history_count, 2);
	assert.equal(rerun.applicability, "current");

	const persisted = readJson<any>(vPath);
	assert.equal(persisted.version, 3);
	assert.equal(persisted.records.length, 2);
	assert.equal(persisted.records[0].version, 2);
	assert.equal(persisted.records[1].version, 3);

	assert.equal(verifyEvidence(session, identity.instance_id, project, ["tests"], identity.run_id)[0].status, "passing");

	// 4. Unsupported versions (e.g. version 1 or 4) still fail closed without overwriting.
	const v4Json = JSON.stringify({ version: 4, identity, records: [] });
	writeFileSync(vPath, v4Json);
	assert.throws(() => readVerificationRecords(session, identity.instance_id, identity.run_id), /Unsupported verification file version 4/);
	const started = beginVerificationCheck(project, "tests");
	assert.throws(() => finishVerificationCheck(session, identity, started, { result: "pass" }), /Unsupported verification file version 4/);
	assert.equal(readFileSync(vPath, "utf8"), v4Json, "unsupported verification file must not be overwritten");
});

test("diffSnapshots detects presence, kind, executable, content, and symlink target changes", t => {
	const base = {
		"a.txt": { kind: "file" as const, sha256: "aaa", size: 3, executable: false },
		"l.txt": { kind: "symlink" as const, sha256: "bbb", size: 3, target: "foo" },
	};
	assert.deepEqual(diffSnapshots(base, {
		"a.txt": { kind: "file" as const, sha256: "aaa", size: 3, executable: false },
		"l.txt": { kind: "symlink" as const, sha256: "bbb", size: 3, target: "foo" },
	}), []);
	assert.deepEqual(diffSnapshots(base, {
		"a.txt": { kind: "file" as const, sha256: "aaa", size: 3, executable: true },
		"l.txt": { kind: "symlink" as const, sha256: "bbb", size: 3, target: "bar" },
		"new.txt": { kind: "file" as const, sha256: "ccc", size: 1, executable: false },
	}), ["a.txt", "l.txt", "new.txt"]);
});

test("FIFO swapped in mid-capture does not hang and yields incomplete snapshot", { timeout: 5_000 }, t => {
	if (process.platform === "win32") return;
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	const file = join(project, "x.txt");
	writeFileSync(file, "x");

	const snap = captureSnapshot(project, undefined, {
		maxTimeMs: 1000,
		onBeforeRead(rel) {
			if (rel === "x.txt") {
				unlinkSync(file);
				execFileSync("mkfifo", [file]);
			}
		},
	});
	assert.equal(snap.complete, false);
	assert.equal(snap.scope_kind, "unknown");
	assert.match(snap.reason ?? "", /Concurrent mutation/i);

	// Also verify through check evaluation -> unverified
	writeFileSync(join(project, "y.txt"), "y");
	unlinkSync(file);
	writeFileSync(file, "x");
	let swapped = false;
	const res = runCheck(session, project, "fifo-swap", {
		snapshotOptions: {
			maxTimeMs: 1000,
			onBeforeRead(rel) {
				if (!swapped && rel === "x.txt") {
					swapped = true;
					unlinkSync(file);
					execFileSync("mkfifo", [file]);
				}
			},
		},
	});
	assert.equal(res.applicability, "unknown");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["fifo-swap"], identity.run_id)[0].status, "unverified");
});

test("non-regular file kinds (socket, FIFO) record kind 'other' in v3 without opening and skip cleanly in lane-v1 snapshotScope", { timeout: 5_000 }, async t => {
	if (process.platform === "win32") return;
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(join(project, "src"), { recursive: true });
	mkdirSync(join(project, "dist"), { recursive: true });
	writeFileSync(join(project, "src", "app.ts"), "export const ok = 1;\n");

	// 1. Socket at dist/dev.sock stays complete in both captureSnapshot and snapshotScope
	const sockPath = join(project, "dist", "dev.sock");
	const srv = createServer();
	await new Promise<void>(resolveListen => srv.listen(sockPath, resolveListen));
	try {
		const snapSock = captureSnapshot(project);
		assert.equal(snapSock.complete, true);
		assert.deepEqual(snapSock.files["dist/dev.sock"], { kind: "other" });

		const laneSock = snapshotScope(project);
		assert.equal(laneSock.complete, true);
		assert.equal("dist/dev.sock" in laneSock.files, false, "lane-v1 snapshotScope must continue skipping non-regular entries");

		// Verification v3 check passes with socket present, then detects removal and kind change
		const checkSock = runCheck(session, project, "sock-check");
		assert.equal(checkSock.applicability, "current");
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["sock-check"], identity.run_id)[0].status, "passing");

		// Removing socket is detected as stale
		unlinkSync(sockPath);
		assert.equal(verifyEvidence(session, identity.instance_id, project, ["sock-check"], identity.run_id)[0].status, "stale");
	} finally {
		await new Promise<void>(resolveClose => srv.close(() => resolveClose()));
	}

	// 2. FIFO presence, appearance, and kind replacement (FIFO -> regular file) are tracked without opening/hanging
	const fifoPath = join(project, "dist", "pipe");
	const beforeFifoCheck = runCheck(session, project, "fifo-appear");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["fifo-appear"], identity.run_id)[0].status, "passing");

	execFileSync("mkfifo", [fifoPath]);
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["fifo-appear"], identity.run_id)[0].status, "stale");

	const withFifoCheck = runCheck(session, project, "fifo-kind");
	assert.deepEqual(withFifoCheck.record.after_snapshot.files["dist/pipe"], { kind: "other" });
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["fifo-kind"], identity.run_id)[0].status, "passing");

	// Replacing FIFO with a regular file changes kind ("other" -> "file") -> stale
	unlinkSync(fifoPath);
	writeFileSync(fifoPath, "regular-now");
	assert.equal(verifyEvidence(session, identity.instance_id, project, ["fifo-kind"], identity.run_id)[0].status, "stale");
	assert.equal(beforeFifoCheck.record.version, VERIFICATION_RECORD_VERSION);
});

test("directory mtime/ctime change ignores unrelated or excluded entries and marks relevant creates incomplete", t => {
	const { root } = makeSession(t);
	const pastSec = Math.floor((Date.now() - 10_000) / 1000);

	// 1. Scoped check ["src/**"] with unrelated top-level file created mid-capture stays complete
	const p1 = join(root, "p-unrelated");
	mkdirSync(join(p1, "src"), { recursive: true });
	writeFileSync(join(p1, "src", "a.ts"), "export const a = 1;\n");
	utimesSync(p1, pastSec, pastSec);
	let createdUnrelated = false;
	const sUnrelated = captureSnapshot(p1, ["src/**"], {
		onBeforeRead(rel) {
			if (!createdUnrelated && rel === "src/a.ts") {
				createdUnrelated = true;
				writeFileSync(join(p1, "unrelated.log"), "noise\n");
			}
		},
	});
	assert.equal(sUnrelated.complete, true, sUnrelated.reason);
	assert.deepEqual(Object.keys(sUnrelated.files), ["src/a.ts"]);

	// 2. Scoped check ["src/**"] and conservative check with excluded root node_modules created mid-capture stay complete
	const p2 = join(root, "p-nm");
	mkdirSync(join(p2, "src"), { recursive: true });
	writeFileSync(join(p2, "src", "a.ts"), "export const a = 1;\n");
	utimesSync(p2, pastSec, pastSec);
	let createdNm = false;
	const sNm = captureSnapshot(p2, ["src/**"], {
		onBeforeRead(rel) {
			if (!createdNm && rel === "src/a.ts") {
				createdNm = true;
				mkdirSync(join(p2, "node_modules"), { recursive: true });
			}
		},
	});
	assert.equal(sNm.complete, true, sNm.reason);

	const p3 = join(root, "p-nm-full");
	mkdirSync(join(p3, "src"), { recursive: true });
	writeFileSync(join(p3, "src", "a.ts"), "export const a = 1;\n");
	utimesSync(p3, pastSec, pastSec);
	let createdNmFull = false;
	const sNmFull = captureSnapshot(p3, undefined, {
		onBeforeRead(rel) {
			if (!createdNmFull && rel === "src/a.ts") {
				createdNmFull = true;
				mkdirSync(join(p3, "node_modules"), { recursive: true });
			}
		},
	});
	assert.equal(sNmFull.complete, true, sNmFull.reason);

	// 3. Relevant create inside scoped directory marks capture incomplete
	const p4 = join(root, "p-rel");
	mkdirSync(join(p4, "src"), { recursive: true });
	writeFileSync(join(p4, "src", "a.ts"), "export const a = 1;\n");
	writeFileSync(join(p4, "src", "b.ts"), "export const b = 2;\n");
	utimesSync(join(p4, "src"), pastSec, pastSec);
	let createdRel = false;
	const sRel = captureSnapshot(p4, ["src/**"], {
		onBeforeRead(rel) {
			if (!createdRel && rel === "src/a.ts") {
				createdRel = true;
				writeFileSync(join(p4, "src", "0new.ts"), "export const n = 0;\n");
			}
		},
	});
	assert.equal(sRel.complete, false);
	assert.match(sRel.reason ?? "", /Concurrent mutation/i);
});

test("snapshotCache key includes maxFiles, maxBytes, and maxTimeMs", t => {
	const { root } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "a.txt"), "aaaa");
	writeFileSync(join(project, "b.txt"), "bbbb");

	const cache = new Map();
	assert.equal(captureSnapshot(project, undefined, { maxFiles: 1, snapshotCache: cache }).complete, false);
	assert.equal(captureSnapshot(project, undefined, { maxFiles: 1000, snapshotCache: cache }).complete, true);

	assert.equal(captureSnapshot(project, undefined, { maxBytes: 1, snapshotCache: cache }).complete, false);
	assert.equal(captureSnapshot(project, undefined, { maxBytes: 1000, snapshotCache: cache }).complete, true);

	assert.equal(captureSnapshot(project, undefined, { maxTimeMs: 0, snapshotCache: cache }).complete, false);
	assert.equal(captureSnapshot(project, undefined, { maxTimeMs: 10_000, snapshotCache: cache }).complete, true);
});

test("ancestor directory swapped mid-walk (outside or inside project) and directory-level creation yield incomplete snapshots", t => {
	const { root } = makeSession(t);

	// 1. Based on probe/escape2.ts: rename directory outside project and replace with symlink mid-walk
	const proj1 = join(root, "p1");
	const outside = join(root, "outside");
	mkdirSync(join(proj1, "b", "c1"), { recursive: true });
	mkdirSync(join(proj1, "b", "c2"), { recursive: true });
	writeFileSync(join(proj1, "b", "c1", "f.txt"), "f\n");
	let done1 = false;
	const snapEsc = captureSnapshot(proj1, undefined, {
		onBeforeRead(rel) {
			if (!done1 && rel === "b/c1/f.txt") {
				done1 = true;
				renameSync(join(proj1, "b"), outside);
				writeFileSync(join(outside, "c2", "secret.txt"), "OUTSIDE\n");
				symlinkSync(outside, join(proj1, "b"));
			}
		},
	});
	assert.equal(snapEsc.complete, false);
	assert.equal(snapEsc.scope_kind, "unknown");
	assert.match(snapEsc.reason ?? "", /Concurrent mutation/i);
	assert.ok(!("b/c2/secret.txt" in snapEsc.files), "must never return complete snapshot containing outside symlink-walked files");

	// 2. Ancestor swapped to another directory inside project
	const projIn = join(root, "p-in");
	mkdirSync(join(projIn, "b", "c1"), { recursive: true });
	mkdirSync(join(projIn, "other"), { recursive: true });
	writeFileSync(join(projIn, "b", "c1", "f.txt"), "f\n");
	let doneIn = false;
	const snapIn = captureSnapshot(projIn, undefined, {
		onBeforeRead(rel) {
			if (!doneIn && rel === "b/c1/f.txt") {
				doneIn = true;
				renameSync(join(projIn, "b"), join(projIn, "other", "b"));
				symlinkSync("other/b", join(projIn, "b"));
			}
		},
	});
	assert.equal(snapIn.complete, false);
	assert.match(snapIn.reason ?? "", /Concurrent mutation/i);

	// 3. Directory-level creation (missed-create in already-listed dir)
	const proj2 = join(root, "p2");
	mkdirSync(join(proj2, "d"), { recursive: true });
	writeFileSync(join(proj2, "d", "a.txt"), "a");
	writeFileSync(join(proj2, "d", "b.txt"), "b");
	const pastSec = Math.floor((Date.now() - 10_000) / 1000);
	utimesSync(join(proj2, "d"), pastSec, pastSec);
	let done2 = false;
	const snapCreate = captureSnapshot(proj2, undefined, {
		onBeforeRead(rel) {
			if (!done2 && rel === "d/a.txt") {
				done2 = true;
				writeFileSync(join(proj2, "d", "0new.txt"), "x");
			}
		},
	});
	assert.equal(snapCreate.complete, false);
	assert.equal(snapCreate.scope_kind, "unknown");
	assert.match(snapCreate.reason ?? "", /Concurrent mutation/i);
});

test("real git submodule add and in-read growth/append guards work end to end", t => {
	const { root, session } = makeSession(t);

	// 1. Real git submodule add
	const subOrigin = join(root, "sub-origin");
	mkdirSync(subOrigin, { recursive: true });
	writeFileSync(join(subOrigin, "sub.ts"), "export const sub = 1;\n");
	git(subOrigin, "init");
	git(subOrigin, "add", "sub.ts");
	git(subOrigin, "commit", "-m", "sub init");

	const parent = join(root, "parent");
	mkdirSync(parent, { recursive: true });
	writeFileSync(join(parent, "main.ts"), "export const main = 1;\n");
	git(parent, "init");
	git(parent, "add", "main.ts");
	git(parent, "commit", "-m", "parent init");
	git(parent, "submodule", "add", subOrigin, "vendor/sub");
	git(parent, "commit", "-m", "add submodule");

	const snapSub = captureSnapshot(parent);
	assert.equal(snapSub.complete, true);
	assert.ok("vendor/sub/sub.ts" in snapSub.files);
	assert.ok(!("vendor/sub/.git" in snapSub.files));

	const subCheck = runCheck(session, parent, "sub-check");
	assert.equal(subCheck.applicability, "current");
	const headBefore = git(parent, "rev-parse", "HEAD");
	writeFileSync(join(parent, "vendor", "sub", "sub.ts"), "export const sub = 2;\n");
	assert.equal(git(parent, "rev-parse", "HEAD"), headBefore);
	assert.equal(verifyEvidence(session, identity.instance_id, parent, ["sub-check"], identity.run_id)[0].status, "stale");

	// 2. Growth-during-read exercising in-read byte budget guard on an untracked file
	const growBudgetFile = join(parent, "grow-budget.bin");
	writeFileSync(growBudgetFile, Buffer.alloc(300 * 1024, 0x61));
	const snapGrowBudget = captureSnapshot(parent, ["grow-budget.bin"], {
		maxBytes: 310 * 1024,
		onReadChunk(rel, full, chunkIdx) {
			if (rel === "grow-budget.bin" && chunkIdx === 0) {
				appendFileSync(full, Buffer.alloc(30 * 1024, 0x62));
			}
		},
	});
	assert.equal(snapGrowBudget.complete, false);
	assert.match(snapGrowBudget.reason ?? "", /exceeded .* bytes/i);

	// 3. Appended-to file stops immediately as soon as bytesRead > stat.size (even within byte budget)
	const growStatFile = join(parent, "grow-stat.bin");
	writeFileSync(growStatFile, Buffer.alloc(600 * 1024, 0x61)); // 3 chunks at 256 KiB
	let chunksHashed = 0;
	const snapGrowStat = captureSnapshot(parent, ["grow-stat.bin"], {
		maxBytes: 10 * 1024 * 1024,
		onReadChunk(rel, full, chunkIdx) {
			if (rel === "grow-stat.bin") {
				chunksHashed++;
				if (chunkIdx === 0) {
					appendFileSync(full, Buffer.alloc(500 * 1024, 0x62));
				}
			}
		},
	});
	assert.equal(snapGrowStat.complete, false);
	assert.match(snapGrowStat.reason ?? "", /grew during read/i);
	assert.equal(chunksHashed, 2, "must stop on the chunk exceeding stat.size without reading further chunks");
});

test("verification evaluation and status memoize snapshots per (realpath cwd, scope) per pass and preserve lane-v1 snapshotScope shape", async t => {
	const { root, session } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(join(project, "src"), { recursive: true });
	const fileA = join(project, "src", "a.ts");
	const linkPath = join(project, "src", "link");
	writeFileSync(fileA, "export const a = 1;\n", { mode: 0o755 });
	symlinkSync("a.ts", linkPath);

	// 1. Legacy lane-v1 wrapper keeps { sha256, size } entry shape and symlink: target hash
	const legacySnap = snapshotScope(project);
	assert.equal(legacySnap.complete, true);
	assert.deepEqual(Object.keys(legacySnap.files["src/a.ts"]).sort(), ["sha256", "size"]);
	assert.deepEqual(Object.keys(legacySnap.files["src/link"]).sort(), ["sha256", "size"]);
	assert.equal(
		legacySnap.files["src/link"].sha256,
		createHash("sha256").update("symlink:a.ts").digest("hex"),
	);

	// 2. Memoization: 2 conservative checks + 2 identical scoped checks perform only 1 capture per unique (cwd, scope)
	runCheck(session, project, "c1");
	runCheck(session, project, "c2");
	runCheck(session, project, "s1", { scope: ["src/a.ts"] });
	runCheck(session, project, "s2", { scope: ["src/a.ts"] });

	let evalReads = 0;
	const evalRes = evaluateNodeVerification(session, identity.instance_id, project, ["c1", "c2", "s1", "s2"], identity.run_id, identity.instance_id, {
		onBeforeRead(rel) {
			if (rel === "src/a.ts") evalReads++;
		},
	});
	assert.equal(evalRes.blockers.length, 0);
	assert.equal(evalReads, 2, "expected 1 capture for conservative scope + 1 capture for ['src/a.ts']");

	let verifyReads = 0;
	const verRes = verifyEvidence(session, identity.instance_id, project, ["c1", "c2", "s1", "s2"], identity.run_id, identity.instance_id, {
		onBeforeRead(rel) {
			if (rel === "src/a.ts") verifyReads++;
		},
	});
	assert.deepEqual(verRes.map(v => v.status), ["passing", "passing", "passing", "passing"]);
	assert.equal(verifyReads, 2, "expected 1 capture per unique scope in verifyEvidence");

	// 3. BootstrapService.status() evaluates verification + evidence accurately with shared snapshotFileHashCache and no duplicate evaluation
	const binDir = join(root, "bin");
	const stateDir = join(root, "state");
	const homeDir = join(root, "home");
	mkdirSync(join(project, ".pi", "agents"), { recursive: true });
	mkdirSync(join(project, "extensions"), { recursive: true });
	mkdirSync(binDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	writeFileSync(join(binDir, "pi"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(binDir, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	writeFileSync(join(project, "extensions", "coms.ts"), "export default function () {}\n");
	writeFileSync(join(project, ".pi", "agents", "builder.md"), "---\nname: builder\ntools: read\n---\nBuild.\n");
	const oldSec = Math.floor((Date.now() - 10_000) / 1000);
	utimesSync(fileA, oldSec, oldSec);
	const extensionDir = dirname(dirname(fileURLToPath(import.meta.url)));
	const env = pinHostEnv({ ...process.env, HOME: homeDir, PATH: `${binDir}:${process.env.PATH ?? ""}`, PI_BOOTSTRAP_STATE_DIR: stateDir, HERDR_ENV: "1", HERDR_PANE_ID: "caller" });
	const tabs: Array<{ tab_id: string; pane_id: string; terminal_id: string; label: string }> = [];
	let seq = 0;
	const exec = async (_cmd: string, args: string[]): Promise<ExecResult> => {
		const ok = (value: unknown = "") => ({ code: 0, stdout: typeof value === "string" ? value : JSON.stringify({ result: value }), stderr: "" });
		if (args[0] === "pane" && args[1] === "get") return ok({ pane: { workspace_id: "ws-1" } });
		if (args[0] === "tab" && args[1] === "create") {
			seq++;
			const tab = { tab_id: `t${seq}`, pane_id: `p${seq}`, terminal_id: `term${seq}`, label: args[args.indexOf("--label") + 1] };
			tabs.push(tab);
			return ok({ tab: { tab_id: tab.tab_id }, root_pane: { pane_id: tab.pane_id, terminal_id: tab.terminal_id } });
		}
		if (args[0] === "pane" && args[1] === "run") {
			const tab = tabs.find(item => item.pane_id === args[2])!;
			const [task, instance] = tab.label.split(":");
			const sDir = join(project, ".pi", "agent-sessions", task);
			const config = readJson<WorkerConfig>(join(sDir, `${instance}.config.json`));
			const ready = { task_id: task, token: config.token, instance_id: instance, name: instance, pid: process.pid, session_id: `session-${instance}`, endpoint: "/tmp/fake-coms", model: config.expected_model };
			atomicJson(readyPath(sDir, instance), ready);
			const registryDir = join(config.coms_dir, "projects", config.coms_project, "agents");
			mkdirSync(registryDir, { recursive: true });
			atomicJson(join(registryDir, `${instance}.json`), ready);
			return ok();
		}
		return ok();
	};
	const svc = new BootstrapService({ exec: exec as any, env, extensionDir, stateDir, home: homeDir, pollMs: 5 });
	const run = await svc.generate({
		topology: "team",
		task: "Status memo test",
		project_cwd: project,
		agents: [
			{ node_id: "n1", persona: "builder", sub_task: "First", required_checks: ["c1", "c2", "missing-check"] },
			{ node_id: "n2", persona: "builder", sub_task: "Second", required_checks: ["c1", "s1", "f1"] },
		],
	}, { provider: "provider", id: "model" });
	const n1Id = { run_id: run.task_id, node_id: "n1", persona_name: "builder", attempt_id: "a1-n1.1", instance_id: "a1-n1" };
	const n2Id = { run_id: run.task_id, node_id: "n2", persona_name: "builder", attempt_id: "a2-n2.1", instance_id: "a2-n2" };
	for (const [idObj, chk, scp, res] of [
		[n1Id, "c1", undefined, "pass"],
		[n1Id, "c2", undefined, "pass"],
		[n2Id, "c1", undefined, "pass"],
		[n2Id, "s1", ["src/a.ts"], "pass"],
		[n2Id, "f1", undefined, "fail"],
	] as const) {
		const started = beginVerificationCheck(project, chk, scp ? [...scp] : undefined);
		finishVerificationCheck(run.session_dir, idObj, started, { result: res });
	}

	const hashCache = (svc as any).snapshotFileHashCache as Map<string, unknown>;
	const realFileA = realpathSync(fileA);
	const origGet = hashCache.get.bind(hashCache);
	let statusFileReads = 0;
	hashCache.get = (key: string) => {
		if (key === realFileA) statusFileReads++;
		return origGet(key);
	};

	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10_000 });
	let status;
	try {
		status = svc.status(run.task_id, undefined, { assessCheckout: true });
	} finally {
		t.mock.timers.reset();
		hashCache.get = origGet;
	}
	assert.deepEqual(status.agents[0].evidence, [
		{ check: "c1", status: "passing" },
		{ check: "c2", status: "passing" },
		{ check: "missing-check", status: "missing" },
	]);
	assert.deepEqual(status.agents[1].evidence, [
		{ check: "c1", status: "passing" },
		{ check: "s1", status: "passing" },
		{ check: "f1", status: "failed" },
	]);
	assert.equal(status.agents[0].verification?.length, 2);
	assert.equal(status.agents[1].verification?.length, 3);
	assert.equal(statusFileReads, 2, "BootstrapService.status() must capture only once per unique (cwd, scope) across all nodes and checks");
	assert.ok(hashCache.has(realFileA), "BootstrapService.status() must pass snapshotFileHashCache through verification evaluation");
});

test("stat-only pre-check fails fast on oversized regular files without opening or hashing any file", t => {
	const { root } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	// Lexicographically earlier file fits within maxBytes; second file pushes total over maxBytes.
	writeFileSync(join(project, "a-small.txt"), "123456");
	writeFileSync(join(project, "b-large.bin"), Buffer.alloc(1024, 0x78));

	let beforeReads = 0;
	let readChunks = 0;
	const maxBytes = 100;
	const snap = captureSnapshot(project, undefined, {
		maxBytes,
		onBeforeRead() {
			beforeReads++;
		},
		onReadChunk() {
			readChunks++;
		},
	});

	assert.equal(snap.complete, false);
	assert.equal(snap.scope_kind, "unknown");
	assert.equal(snap.reason, `Snapshot exceeded ${maxBytes} bytes`);
	assert.equal(beforeReads, 0, "oversized pre-check must not open or read any file");
	assert.equal(readChunks, 0, "oversized pre-check must not hash any file chunk");
	assert.deepEqual(snap.files, {});
});

test("stat-only pre-check enforces symlink target byte length, maxFiles, and maxTimeMs before reading any file", t => {
	const { root } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "a.txt"), "12345");
	// Multi-byte UTF-8 symlink target (each "é" is 2 bytes in UTF-8).
	symlinkSync("target/éééééééééé", join(project, "b-link"));

	const byteSnap = (() => {
		let beforeReads = 0;
		let readChunks = 0;
		// a.txt is 5 bytes; target is 17 chars / 27 UTF-8 bytes.
		// 5 + 17 = 22 <= 25 (char count would pass), 5 + 27 = 32 > 25 (UTF-8 bytes must fail).
		const snap = captureSnapshot(project, undefined, {
			maxBytes: 25,
			onBeforeRead() { beforeReads++; },
			onReadChunk() { readChunks++; },
		});
		return { snap, beforeReads, readChunks };
	})();
	assert.equal(byteSnap.snap.complete, false);
	assert.equal(byteSnap.snap.scope_kind, "unknown");
	assert.equal(byteSnap.snap.reason, "Snapshot exceeded 25 bytes");
	assert.equal(byteSnap.beforeReads, 0);
	assert.equal(byteSnap.readChunks, 0);

	const fileSnap = (() => {
		let beforeReads = 0;
		let readChunks = 0;
		const snap = captureSnapshot(project, undefined, {
			maxFiles: 1,
			onBeforeRead() { beforeReads++; },
			onReadChunk() { readChunks++; },
		});
		return { snap, beforeReads, readChunks };
	})();
	assert.equal(fileSnap.snap.complete, false);
	assert.equal(fileSnap.snap.scope_kind, "unknown");
	assert.equal(fileSnap.snap.reason, "Snapshot exceeded 1 files");
	assert.equal(fileSnap.beforeReads, 0);
	assert.equal(fileSnap.readChunks, 0);

	const timeSnap = (() => {
		let beforeReads = 0;
		let readChunks = 0;
		let ticks = 0;
		// Stay within budget on start + root dir + first entry, then exceed budget mid-precheck.
		const snap = captureSnapshot(project, undefined, {
			maxTimeMs: 100,
			nowMs() {
				ticks++;
				return ticks <= 3 ? 0 : 150;
			},
			onBeforeRead() { beforeReads++; },
			onReadChunk() { readChunks++; },
		});
		return { snap, beforeReads, readChunks };
	})();
	assert.equal(timeSnap.snap.complete, false);
	assert.equal(timeSnap.snap.scope_kind, "unknown");
	assert.equal(timeSnap.snap.reason, "Snapshot exceeded time budget (100ms)");
	assert.equal(timeSnap.beforeReads, 0);
	assert.equal(timeSnap.readChunks, 0);
});

test("full pass enforces symlink target byte budget consistently with pre-check", t => {
	const { root } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(project, { recursive: true });
	writeFileSync(join(project, "a.txt"), "12345");
	const linkPath = join(project, "b-link");
	symlinkSync("short", linkPath);

	// Pre-check sees 5 + 5 = 10 <= 20 bytes. Before b-link is read in the full pass,
	// retarget b-link to a longer target so 5 + 25 = 30 > 20 bytes.
	const snap = captureSnapshot(project, undefined, {
		maxBytes: 20,
		onBeforeRead(rel) {
			if (rel === "a.txt") {
				rmSync(linkPath);
				symlinkSync("x".repeat(25), linkPath);
			}
		},
	});
	assert.equal(snap.complete, false);
	assert.equal(snap.scope_kind, "unknown");
	assert.equal(snap.reason, "Snapshot exceeded 20 bytes");
});

test("stat-only pre-check respects declared scope", t => {
	const { root } = makeSession(t);
	const project = join(root, "proj");
	mkdirSync(join(project, "src"), { recursive: true });
	mkdirSync(join(project, "ignored"), { recursive: true });
	writeFileSync(join(project, "src", "a.ts"), "export {};\n");
	writeFileSync(join(project, "ignored", "huge.bin"), Buffer.alloc(2048, 0x61));

	const inScopeOk = captureSnapshot(project, ["src/**"], { maxBytes: 512 });
	assert.equal(inScopeOk.complete, true, inScopeOk.reason);
	assert.deepEqual(Object.keys(inScopeOk.files), ["src/a.ts"]);

	let beforeReads = 0;
	let readChunks = 0;
	const inScopeTooBig = captureSnapshot(project, ["ignored/**"], {
		maxBytes: 512,
		onBeforeRead() { beforeReads++; },
		onReadChunk() { readChunks++; },
	});
	assert.equal(inScopeTooBig.complete, false);
	assert.equal(inScopeTooBig.scope_kind, "unknown");
	assert.equal(inScopeTooBig.reason, "Snapshot exceeded 512 bytes");
	assert.equal(beforeReads, 0);
	assert.equal(readChunks, 0);
});
