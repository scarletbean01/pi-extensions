import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
	const configPath = join(sessionDir, "a1-smoke.config.json");
	const identity = { run_id: "live-smoke", node_id: "smoke", instance_id: "a1-smoke", attempt_id: "a1-smoke-1" };
	const config = parseWorkerConfig({
		version: 12,
		runner_kinds: ["delegate"],
		runner_extensions: { delegate_evidence: 1 },
		task_id: identity.run_id,
		node_id: identity.node_id,
		instance_id: identity.instance_id,
		attempt_id: identity.attempt_id,
		persona_name: "delegate",
		kind: "delegate",
		delegate: {
			harness: "claude",
			permission_posture: "scoped",
			revision: "resume",
			inactivity_s: 60,
		},
		token: "live-token",
		topology: "chain",
		session_dir: sessionDir,
		project_cwd: dir,
		coms_dir: join(dir, "coms"),
		coms_project: "live",
		ready_timeout_ms: 5000,
		task_timeout_ms: 60_000,
		sub_task: "Reply with exactly OK.",
	});
	atomicJson(configPath, config);
	atomicJson(join(sessionDir, "release.json"), { task_id: identity.run_id, token: "live-token" });

	const first = spawnSync(process.execPath, [join(import.meta.dirname, "node-runner.ts"), "--bootstrap-worker-config", configPath], {
		cwd: dir,
		timeout: 90_000,
		encoding: "utf8",
	});
	assert.equal(first.status, 0, first.stderr);
	const completion = parseCompletion(join(sessionDir, `${identity.attempt_id}.complete.json`));
	assert.equal(completion.result.status, "success");
	assert.ok(completion.delegate_evidence?.session_id, "live run should record session_id");
	assert.equal(typeof completion.delegate_evidence?.usage.input_tokens, "number");
	assert.equal(typeof completion.delegate_evidence?.usage.output_tokens, "number");
	assert.ok(claudeDelegateAdapter.capabilities.loop_revision_mode === "resumable_session");
});
