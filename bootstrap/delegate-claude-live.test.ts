import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkClaudePreflight, claudeDelegateAdapter } from "./delegate-claude.ts";
import { atomicJson, parseCompletion, parseWorkerConfig } from "./session-store.ts";

const LIVE_FLAG = "PI_BOOTSTRAP_LIVE_CLAUDE_TEST";

function detectLiveClaude(): { ok: true } | { ok: false; reason: string } {
	if (process.env[LIVE_FLAG] !== "1") {
		return { ok: false, reason: `Opt-in live smoke test skipped; set ${LIVE_FLAG}=1 to run` };
	}
	const which = spawnSync("/bin/sh", ["-c", "command -v claude"], { encoding: "utf8" });
	const binaryPath = which.status === 0 ? which.stdout.trim() || undefined : undefined;
	if (!binaryPath) return { ok: false, reason: "claude executable not found on PATH" };
	let versionOutput: string | undefined;
	try {
		versionOutput = execFileSync(binaryPath, ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
	} catch {
		versionOutput = undefined;
	}
	const preflight = checkClaudePreflight({ env: process.env, binaryPath, versionOutput });
	if (!preflight.ok) return { ok: false, reason: preflight.reason };
	return { ok: true };
}

test("opt-in live Claude Code smoke test: minimal success, resume, and observed usage", t => {
	const check = detectLiveClaude();
	if (!check.ok) {
		t.skip(check.reason);
		return;
	}

	const dir = mkdtempSync(join(tmpdir(), "claude-live-smoke-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sessionDir = join(dir, "session");
	const reviewPlan = {
		version: 1 as const,
		loops: [{
			id: "live-loop",
			target: "a1-smoke",
			reviewer: "a2-review",
			field: "verdict",
			approve: "approve",
			reject: "reject",
			on_reject: "a1-smoke",
			max_revisions: 1,
			members: ["a1-smoke", "a2-review"],
			resume_mode: "resumable_session" as const,
		}],
	};
	const makeAttemptConfig = (attemptId: string, subTask: string) => parseWorkerConfig({
		version: 12,
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
		task_id: "live-smoke",
		node_id: "smoke",
		instance_id: "a1-smoke",
		attempt_id: attemptId,
		persona_name: "delegate",
		kind: "delegate",
		review_plan: reviewPlan,
		delegate: {
			harness: "claude",
			permission_posture: "scoped",
			revision: "resume",
			inactivity_s: 60,
		},
		token: "live-token",
		topology: "graph",
		session_dir: sessionDir,
		project_cwd: dir,
		coms_dir: join(dir, "coms"),
		coms_project: "live",
		ready_timeout_ms: 5000,
		task_timeout_ms: 60_000,
		sub_task: subTask,
	});

	atomicJson(join(sessionDir, "release.json"), { task_id: "live-smoke", token: "live-token" });

	const firstAttemptId = "a1-smoke-1";
	const firstConfigPath = join(sessionDir, `${firstAttemptId}.config.json`);
	atomicJson(firstConfigPath, makeAttemptConfig(firstAttemptId, "Reply with exactly OK."));
	const first = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", firstConfigPath], {
		cwd: dir,
		timeout: 90_000,
		encoding: "utf8",
	});
	assert.equal(first.status, 0, first.stderr);
	const firstCompletion = parseCompletion(join(sessionDir, `${firstAttemptId}.complete.json`));
	assert.equal(firstCompletion.result.status, "success");
	const firstSessionId = firstCompletion.delegate_evidence?.session_id;
	assert.ok(firstSessionId, "live run should record session_id");
	const firstSessionMeta = JSON.parse(readFileSync(join(sessionDir, `${firstAttemptId}.delegate-session.json`), "utf8")) as {
		system_prompt?: string;
	};
	assert.ok(typeof firstSessionMeta.system_prompt === "string" && firstSessionMeta.system_prompt.length > 0);
	assert.equal(typeof firstCompletion.delegate_evidence?.usage.input_tokens, "number");
	assert.equal(typeof firstCompletion.delegate_evidence?.usage.output_tokens, "number");

	const secondAttemptId = "a1-smoke-2";
	const secondConfigPath = join(sessionDir, `${secondAttemptId}.config.json`);
	atomicJson(secondConfigPath, makeAttemptConfig(secondAttemptId, "Reply with exactly OK again."));
	const second = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", secondConfigPath], {
		cwd: dir,
		timeout: 90_000,
		encoding: "utf8",
	});
	assert.equal(second.status, 0, second.stderr);
	const secondCompletion = parseCompletion(join(sessionDir, `${secondAttemptId}.complete.json`));
	assert.equal(secondCompletion.result.status, "success");
	const secondSessionMeta = JSON.parse(readFileSync(join(sessionDir, `${secondAttemptId}.delegate-session.json`), "utf8")) as {
		system_prompt?: string;
		resumed_from_session_id?: string;
	};
	assert.equal(secondSessionMeta.resumed_from_session_id, firstSessionId, "second attempt must resume from first session_id");
	assert.equal(secondSessionMeta.system_prompt, firstSessionMeta.system_prompt, "pinned system prompt must remain stable across resume");
	const secondUsage = secondCompletion.delegate_evidence?.usage;
	assert.ok(secondUsage);
	assert.ok(secondUsage.input_tokens === null || secondUsage.input_tokens >= 0);
	assert.ok(secondUsage.output_tokens === null || secondUsage.output_tokens >= 0);
	assert.ok(secondUsage.cached_input_tokens === null || secondUsage.cached_input_tokens >= 0);
	assert.equal(claudeDelegateAdapter.capabilities.loop_revision_mode, "resumable_session");
});
