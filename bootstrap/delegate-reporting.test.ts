import assert from "node:assert/strict";
import test from "node:test";
import type { DelegateEvidence } from "./delegate-evidence.ts";
import type { AgentState } from "./observation.ts";
import { buildMarkdownReport, formatAgentStates, formatReportDigest } from "./reporting.ts";
import type { ReportEntry } from "./session-store.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

function makeDelegateEvidence(overrides: Partial<DelegateEvidence> = {}): DelegateEvidence {
	return {
		version: 1,
		harness: "claude",
		cli_version: "1.2.3",
		session_id: "sess-1",
		transcript_path: "worker.1.delegate.ndjson",
		transcript_sha256: SHA_A,
		usage: {
			input_tokens: 100,
			cached_input_tokens: 300,
			cache_write_tokens: 20,
			output_tokens: 50,
			model: "claude-sonnet-4",
			model_source: "reported",
		},
		error_class: null,
		permission_posture: "scoped",
		...overrides,
	};
}

function makeDelegateReportEntry(overrides: Partial<ReportEntry> = {}): ReportEntry {
	return {
		kind: "delegate",
		agent_name: "delegate",
		node_id: "worker",
		status: "success",
		summary: "Completed task",
		detail: "All checks passed.",
		execution_state: "succeeded",
		delegate_evidence: makeDelegateEvidence(),
		...overrides,
	};
}

function makeDelegateAgentState(overrides: Partial<AgentState> = {}): AgentState {
	return {
		kind: "delegate",
		node_id: "worker",
		persona_name: "delegate",
		instance_id: "worker",
		state: "done",
		resource: "closed",
		execution: "succeeded",
		execution_causes: [],
		result_status: "success",
		summary: "Completed task",
		delegate_evidence: makeDelegateEvidence(),
		...overrides,
	};
}

test("delegate report and status show harness, cli_version, posture, error_class, transcript ref+digest, and normalized usage", () => {
	const entry = makeDelegateReportEntry();
	const digest = formatReportDigest([entry]);
	const md = buildMarkdownReport([entry]);
	const status = formatAgentStates([makeDelegateAgentState()]);

	for (const output of [digest, md, status]) {
		assert.match(output, /claude/);
		assert.match(output, /1\.2\.3/);
		assert.match(output, /scoped/);
		assert.match(output, /error_class=none/);
		assert.match(output, /worker\.1\.delegate\.ndjson/);
		assert.match(output, new RegExp(SHA_A));
		assert.match(output, /input=100/);
		assert.match(output, /cached_input=300/);
		assert.match(output, /cache_write=20/);
		assert.match(output, /output=50/);
		assert.match(output, /claude-sonnet-4 \(reported\)/);
		assert.match(output, /cache_hit=75%/);
		assert.doesNotMatch(output, /unbounded external effects/i);
	}
});

test("delegate report and status render unknown usage fields as unavailable, never zero", () => {
	const evidence = makeDelegateEvidence({
		cli_version: null,
		session_id: null,
		transcript_sha256: SHA_B,
		usage: {
			input_tokens: null,
			cached_input_tokens: null,
			cache_write_tokens: null,
			output_tokens: 42,
			model: "codex-mini",
			model_source: "configured",
		},
		harness: "codex",
	});
	const entry = makeDelegateReportEntry({ delegate_evidence: evidence });
	const agent = makeDelegateAgentState({ delegate_evidence: evidence });

	for (const output of [formatReportDigest([entry]), buildMarkdownReport([entry]), formatAgentStates([agent])]) {
		assert.match(output, /codex/);
		assert.match(output, /cli_version=unavailable/);
		assert.match(output, /input=unavailable/);
		assert.match(output, /cached_input=unavailable/);
		assert.match(output, /cache_write=unavailable/);
		assert.match(output, /output=42/);
		assert.match(output, /codex-mini \(configured\)/);
		assert.doesNotMatch(output, /input=0\b/);
		assert.doesNotMatch(output, /cached_input=0\b/);
		assert.doesNotMatch(output, /cache_write=0\b/);
		assert.doesNotMatch(output, /cache_hit=0%/);
	}
});

test("failed delegate report entry shows error_class and transcript reference with digest", () => {
	const evidence = makeDelegateEvidence({
		error_class: "authentication",
		transcript_path: "worker.1.auth-fail.ndjson",
		transcript_sha256: SHA_B,
		usage: {
			input_tokens: null,
			cached_input_tokens: null,
			cache_write_tokens: null,
			output_tokens: null,
			model: null,
			model_source: null,
		},
	});
	const entry = makeDelegateReportEntry({
		status: "failure",
		execution_state: "failed",
		summary: "Authentication failed",
		delegate_evidence: evidence,
	});

	const digest = formatReportDigest([entry]);
	const md = buildMarkdownReport([entry]);
	for (const output of [digest, md]) {
		assert.match(output, /failure/);
		assert.match(output, /error_class=authentication/);
		assert.match(output, /worker\.1\.auth-fail\.ndjson/);
		assert.match(output, new RegExp(SHA_B));
		assert.match(output, /model=unavailable/);
	}
});

test("bypassed delegate is flagged as unbounded external effects even if optional flag is absent", () => {
	const explicitBypass = makeDelegateEvidence({
		permission_posture: "bypass",
		unbounded_external_effects: true,
		transcript_sha256: SHA_C,
	});
	const legacyBypass = makeDelegateEvidence({
		permission_posture: "bypass",
		transcript_sha256: SHA_C,
	});

	for (const ev of [explicitBypass, legacyBypass]) {
		const entry = makeDelegateReportEntry({ delegate_evidence: ev });
		const agent = makeDelegateAgentState({ delegate_evidence: ev });
		for (const output of [formatReportDigest([entry]), buildMarkdownReport([entry]), formatAgentStates([agent])]) {
			assert.match(output, /posture=bypass/);
			assert.match(output, /unbounded external effects/i);
		}
	}
});

test("blocked not-executed delegate entry retains delegate_evidence and bypass flag in markdown and digest", () => {
	const entry: ReportEntry = {
		kind: "delegate",
		agent_name: "delegate",
		node_id: "gate",
		status: "blocked",
		summary: "Blocked by closed risk lane",
		detail: "",
		execution_state: "blocked",
		causes: [],
		delegate_evidence: makeDelegateEvidence({
			permission_posture: "bypass",
			unbounded_external_effects: true,
			transcript_path: "gate.1.delegate.ndjson",
		}),
	};
	for (const output of [formatReportDigest([entry]), buildMarkdownReport([entry])]) {
		assert.match(output, /blocked/);
		assert.match(output, /gate\.1\.delegate\.ndjson/);
		assert.match(output, /unbounded external effects/i);
	}
});

test("non-delegate runs render identically with no delegate metadata", () => {
	const entry: ReportEntry = {
		agent_name: "builder",
		node_id: "build",
		status: "success",
		summary: "Built cleanly",
		detail: "No issues.",
		execution_state: "succeeded",
	};
	const agent: AgentState = {
		node_id: "build",
		persona_name: "builder",
		instance_id: "build",
		state: "done",
		resource: "closed",
		execution: "succeeded",
		execution_causes: [],
		result_status: "success",
		summary: "Built cleanly",
	};
	const digest = formatReportDigest([entry]);
	const md = buildMarkdownReport([entry]);
	const status = formatAgentStates([agent]);

	assert.equal(digest, "1 success, 0 partial, 0 failure.\nRun outcome: succeeded.\n- build (persona builder): success — Built cleanly");
	assert.equal(md, "# Bootstrap Results\n\n### ✅ build (persona builder)\nStatus: success\nSummary: Built cleanly\nDetail: No issues.\n\n---\nOverall: 1 success, 0 partial, 0 failure | 0 warnings | run outcome: succeeded\n");
	assert.equal(status, "- build (build, persona builder): done success: Built cleanly [execution succeeded]");
});

test("hostile harness strings are normalized to single line, bounded, and cannot forge markdown headings", () => {
	const evidence = makeDelegateEvidence({
		cli_version: "1.0\n### ✅ spoofed-node (persona x)\r\nStatus: success\u0007 " + "v".repeat(200),
		session_id: "sess\nfake-line\u001b[31m " + "s".repeat(200),
		transcript_path: "worker/nested/" + "t".repeat(200) + "\n### forged.ndjson",
		transcript_sha256: SHA_A,
		usage: {
			input_tokens: 10,
			cached_input_tokens: 5,
			cache_write_tokens: 0,
			output_tokens: 3,
			model: "claude\n### model-spoof\u0000 " + "m".repeat(250),
			model_source: "reported",
		},
	});
	const entry = makeDelegateReportEntry({ delegate_evidence: evidence });
	const agent = makeDelegateAgentState({ delegate_evidence: evidence });

	const digest = formatReportDigest([entry]);
	const md = buildMarkdownReport([entry]);
	const status = formatAgentStates([agent]);

	// No forged result headings in markdown (only the single real worker heading).
	const headings = md.split("\n").filter(line => line.startsWith("### "));
	assert.equal(headings.length, 1);
	assert.match(headings[0]!, /^### ✅ worker\b/);

	// Digest entry line and status line must remain single-line and bounded.
	const digestEntryLine = digest.split("\n").find(line => line.startsWith("- worker "));
	assert.ok(digestEntryLine);
	assert.equal(digestEntryLine.includes("\n"), false);
	assert.equal(status.includes("\n"), false);

	// Markdown delegate lines must be exactly 3 single lines without raw control characters.
	const mdLines = md.split("\n");
	const delegateLine = mdLines.find(line => line.startsWith("Delegate: "));
	const transcriptLine = mdLines.find(line => line.startsWith("Transcript: "));
	const usageLine = mdLines.find(line => line.startsWith("Usage: "));
	assert.ok(delegateLine && transcriptLine && usageLine);

	for (const text of [digestEntryLine, status, delegateLine, transcriptLine, usageLine]) {
		assert.doesNotMatch(text, /[\u0000-\u001f\u007f]/);
		assert.ok(text.includes("…"), `expected bounded ellipsis in: ${text}`);
		assert.ok(text.length < 760, `expected bounded length, got ${text.length}`);
	}

	// Each harness-controlled field must stay within its clip bound.
	const cliMatch = /cli_version=([^;\]]+)/.exec(delegateLine);
	const sessMatch = /session_id=([^;\]]+)/.exec(delegateLine);
	const modelMatch = /model=(.+?) \(reported\)/.exec(usageLine);
	const transcriptMatch = /^Transcript: (.+?) \(sha256=/.exec(transcriptLine);
	assert.ok(cliMatch && cliMatch[1]!.length <= 80, `cli_version exceeded 80: ${cliMatch?.[1]?.length}`);
	assert.ok(sessMatch && sessMatch[1]!.length <= 80, `session_id exceeded 80: ${sessMatch?.[1]?.length}`);
	assert.ok(modelMatch && modelMatch[1]!.length <= 120, `model exceeded 120: ${modelMatch?.[1]?.length}`);
	assert.ok(transcriptMatch && transcriptMatch[1]!.length <= 120, `transcript_path exceeded 120: ${transcriptMatch?.[1]?.length}`);

	// Hashes and numeric usage must remain intact.
	for (const output of [digest, md, status]) {
		assert.ok(output.includes(`sha256=${SHA_A}`));
		assert.match(output, /input=10, cached_input=5, cache_write=0, output=3/);
		assert.match(output, /cache_hit=33%/);
		assert.match(output, /\(reported\)/);
	}
	assert.doesNotMatch(md, /\n### ✅ spoofed-node/);
	assert.equal((md.match(/^Status: success$/gm) ?? []).length, 1);
});

test("antigravity delegate report renders posture, transcript digest, cache_write unavailable, and bypass flag", () => {
	const evidence = makeDelegateEvidence({
		harness: "antigravity",
		cli_version: null,
		session_id: "conv-agy-1",
		permission_posture: "bypass",
		unbounded_external_effects: true,
		transcript_path: "worker.1.delegate.ndjson",
		transcript_sha256: SHA_C,
		usage: {
			input_tokens: 21556,
			cached_input_tokens: 0,
			cache_write_tokens: null,
			output_tokens: 4,
			model: "Gemini Neon (Medium)",
			model_source: "configured",
		},
	});
	const entry = makeDelegateReportEntry({ delegate_evidence: evidence });
	const agent = makeDelegateAgentState({ delegate_evidence: evidence });

	for (const output of [formatReportDigest([entry]), buildMarkdownReport([entry]), formatAgentStates([agent])]) {
		assert.match(output, /antigravity/);
		assert.match(output, /bypass/);
		assert.match(output, /unbounded external effects/i);
		assert.match(output, /cache_write=unavailable/);
		assert.match(output, /input=21556/);
		assert.match(output, /output=4/);
		assert.match(output, /Gemini Neon \(Medium\) \(configured\)/);
		assert.match(output, new RegExp(SHA_C));
	}
});

test("run report shows the Auth mode next to the permission posture", () => {
	for (const auth of ["subscription", "api_key"] as const) {
		const ev = makeDelegateEvidence({ auth });
		const entry = makeDelegateReportEntry({ delegate_evidence: ev });
		const agent = makeDelegateAgentState({ delegate_evidence: ev });
		for (const output of [formatReportDigest([entry]), buildMarkdownReport([entry]), formatAgentStates([agent])]) {
			assert.match(output, new RegExp(`posture=scoped; auth=${auth}(?![\\w ])`));
		}
	}
});

test("run report shows the cloud provider instead of a bare api_key", () => {
	const ev = makeDelegateEvidence({ auth: "api_key", provider: "bedrock" });
	const entry = makeDelegateReportEntry({ delegate_evidence: ev });
	const agent = makeDelegateAgentState({ delegate_evidence: ev });
	for (const output of [formatReportDigest([entry]), buildMarkdownReport([entry]), formatAgentStates([agent])]) {
		assert.match(output, /auth=api_key via bedrock/);
	}
});

test("run report displays older Claude evidence without the field as api_key, and shows no auth for other harnesses", () => {
	const old = makeDelegateEvidence();
	assert.equal("auth" in old, false);
	const entry = makeDelegateReportEntry({ delegate_evidence: old });
	assert.match(buildMarkdownReport([entry]), /posture=scoped; auth=api_key/);
	assert.match(formatReportDigest([entry]), /posture=scoped; auth=api_key/);

	const codex = makeDelegateReportEntry({ delegate_evidence: makeDelegateEvidence({ harness: "codex" }) });
	for (const output of [formatReportDigest([codex]), buildMarkdownReport([codex])]) assert.doesNotMatch(output, /auth=/);
});
