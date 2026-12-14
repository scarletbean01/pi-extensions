import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { probeDelegatePreflight } from "./delegate-adapters.ts";
import { codexDelegateAdapter } from "./delegate-codex.ts";
import { atomicJson, parseCompletion, parseWorkerConfig, resultPath } from "./session-store.ts";

const LIVE_FLAG = "PI_BOOTSTRAP_LIVE_CODEX_TEST";

function detectLiveCodex(): { ok: true } | { ok: false; reason: string } {
	if (process.env[LIVE_FLAG] !== "1") {
		return { ok: false, reason: `Opt-in live smoke test skipped; set ${LIVE_FLAG}=1 to run` };
	}
	const preflight = probeDelegatePreflight("codex", process.env);
	if (!preflight.ok) return { ok: false, reason: preflight.reason };
	return { ok: true };
}

const LIVE_REVIEW_PLAN = {
	max_total_attempts: 4,
	max_total_attempts_source: "built-in" as const,
	node_count: 2,
	loops: [{
		target: "a1-smoke",
		reviewer: "a2-review",
		field: "verdict",
		approve: "approve",
		reject: "reject",
		on_reject: "a1-smoke",
		max_revisions: 1,
		max_revisions_source: "built-in" as const,
		on_exhausted: "needs_attention" as const,
		members: ["a1-smoke", "a2-review"],
	}],
};

function makeLiveAttemptConfig(dir: string, sessionDir: string, attemptId: string, subTask: string) {
	return parseWorkerConfig({
		version: 12,
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
		task_id: "live-smoke",
		node_id: "smoke",
		instance_id: "a1-smoke",
		attempt_id: attemptId,
		persona_name: "delegate",
		kind: "delegate",
		review_plan: LIVE_REVIEW_PLAN,
		delegate: {
			harness: "codex",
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
}

test("live Codex smoke fixture config satisfies parseWorkerConfig and parseReviewPlan", () => {
	const dir = mkdtempSync(join(tmpdir(), "codex-live-cfg-"));
	try {
		const sessionDir = join(dir, "session");
		mkdirSync(sessionDir, { recursive: true });
		const cfg = makeLiveAttemptConfig(dir, sessionDir, "a1-smoke-1", "Reply with exactly OK.");
		assert.equal(cfg.kind, "delegate");
		assert.equal(cfg.review_plan?.node_count, 2);
		assert.equal(cfg.review_plan?.max_total_attempts, 4);
		assert.equal(cfg.review_plan?.loops[0]?.on_exhausted, "needs_attention");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("opt-in live Codex CLI smoke test: stdin-EOF, minimal success, resume stability, and observed usage", t => {
	const check = detectLiveCodex();
	if (!check.ok) {
		t.skip(check.reason);
		return;
	}

	const dir = mkdtempSync(join(tmpdir(), "codex-live-smoke-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const sessionDir = join(dir, "session");
	mkdirSync(sessionDir, { recursive: true });
	const makeAttemptConfig = (attemptId: string, subTask: string) =>
		makeLiveAttemptConfig(dir, sessionDir, attemptId, subTask);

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
	const firstCompletion = parseCompletion(JSON.parse(readFileSync(resultPath(sessionDir, firstAttemptId), "utf8")), {
		run_id: "live-smoke",
		node_id: "smoke",
		instance_id: "a1-smoke",
		attempt_id: firstAttemptId,
		persona_name: "delegate",
		kind: "delegate",
		version: 12,
	});
	assert.equal(firstCompletion.result.status, "success");
	const firstSessionId = firstCompletion.delegate_evidence?.session_id;
	assert.ok(firstSessionId, "live run should record thread_id as session_id");
	const firstSessionMeta = JSON.parse(readFileSync(join(sessionDir, `${firstAttemptId}.delegate-session.json`), "utf8")) as {
		system_prompt?: string;
	};
	assert.ok(typeof firstSessionMeta.system_prompt === "string" && firstSessionMeta.system_prompt.length > 0);
	const firstUsage = firstCompletion.delegate_evidence?.usage;
	assert.ok(firstUsage);
	assert.ok(firstUsage.input_tokens === null || firstUsage.input_tokens >= 0);
	assert.ok(firstUsage.output_tokens === null || firstUsage.output_tokens >= 0);

	const secondAttemptId = "a1-smoke-2";
	const secondConfigPath = join(sessionDir, `${secondAttemptId}.config.json`);
	atomicJson(secondConfigPath, makeAttemptConfig(secondAttemptId, "Reply with exactly OK again."));
	const second = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", secondConfigPath], {
		cwd: dir,
		timeout: 90_000,
		encoding: "utf8",
	});
	assert.equal(second.status, 0, second.stderr);
	const secondCompletion = parseCompletion(JSON.parse(readFileSync(resultPath(sessionDir, secondAttemptId), "utf8")), {
		run_id: "live-smoke",
		node_id: "smoke",
		instance_id: "a1-smoke",
		attempt_id: secondAttemptId,
		persona_name: "delegate",
		kind: "delegate",
		version: 12,
	});
	assert.equal(secondCompletion.result.status, "success");
	const secondSessionMeta = JSON.parse(readFileSync(join(sessionDir, `${secondAttemptId}.delegate-session.json`), "utf8")) as {
		system_prompt?: string;
		resumed_from_session_id?: string;
	};
	assert.equal(secondSessionMeta.resumed_from_session_id, firstSessionId, "second attempt must resume from first thread_id");
	assert.equal(secondSessionMeta.system_prompt, firstSessionMeta.system_prompt, "pinned system prompt must remain stable across resume");
	const secondUsage = secondCompletion.delegate_evidence?.usage;
	assert.ok(secondUsage);
	assert.ok(secondUsage.input_tokens === null || secondUsage.input_tokens >= 0);
	assert.ok(secondUsage.output_tokens === null || secondUsage.output_tokens >= 0);
	assert.ok(secondUsage.cached_input_tokens === null || secondUsage.cached_input_tokens >= 0);
	// Record both attempts' usage so a live run can confirm whether Codex reports per-turn or cumulative usage on resume.
	t.diagnostic(`firstUsage=${JSON.stringify(firstUsage)}`);
	t.diagnostic(`secondUsage=${JSON.stringify(secondUsage)}`);
	assert.equal(codexDelegateAdapter.capabilities.loop_revision_mode, "resumable_session");
});
