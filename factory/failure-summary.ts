import type { CommandEvidence } from "../bootstrap/session-store.ts";
import type { DelegateEvidence } from "../bootstrap/delegate-evidence.ts";
import { projectFailureTrace, type FailureTrace } from "../bootstrap/failure-trace.ts";
import type { ResolvedNodeObservation } from "./viewer/attempt-resolution.ts";
import { collectArtifactPathTokens, sanitizeOperatorText, type ArtifactRedactionMatcher } from "./viewer/sanitize.ts";

export interface NodeFailureSummary extends FailureTrace {
	status: string;
	summary: string;
	detail?: string;
	error_class?: string;
}

export function projectRunnerFailure(command: CommandEvidence | undefined, delegate: DelegateEvidence | undefined,
	blockedPaths: readonly string[] = [], tokens: Parameters<typeof sanitizeOperatorText>[3] = [],
) {
	const commandDetail = [command?.spawn_error, command?.termination_error, command?.stderr_excerpt].filter(Boolean).join("; ");
	return {
		commandDetail: sanitizeOperatorText(commandDetail, 2048, blockedPaths, tokens),
		...projectFailureTrace(delegate, blockedPaths, tokens),
	};
}

/** Prefer verified attempt output, then runner diagnostics and recorded disposition/error evidence. */
export function nodeFailureSummary(obs: ResolvedNodeObservation, blockedPaths: readonly string[], runMatcher?: ArtifactRedactionMatcher): NodeFailureSummary | undefined {
	if (obs.corrupt_or_unverified || obs.handoff_error) return undefined;
	const status = obs.attempt_status;
	if (!["failed", "partial", "blocked", "needs_attention", "cancelled"].includes(status) && !obs.error_source) return undefined;
	const result = obs.result_record?.result;
	const disp = obs.disposition_record;
	const command = result?.command_evidence ?? disp?.command_evidence;
	const delegate = obs.result_record?.delegate_evidence ?? disp?.delegate_evidence;
	const tokens = runMatcher ?? collectArtifactPathTokens(result?.artifacts, blockedPaths[0]);
	const safe = (raw: string | undefined | null, limit: number) => raw ? sanitizeOperatorText(raw, limit, blockedPaths, tokens) : "";
	const { commandDetail, ...delegateTrace } = projectRunnerFailure(command, delegate, blockedPaths, tokens);
	const trace = { ...delegateTrace, ...projectFailureTrace(obs, blockedPaths, tokens) };
	const runnerError = commandDetail;
	const detail = safe(runnerError || result?.detail, 2048);
	const errorClass = safe(delegate?.error_class, 80);
	const summary = safe(runnerError || result?.summary || trace.provider_error || trace.last_response || obs.error_message || disp?.reason || obs.reason, 512);
	if (!summary && !detail && !errorClass) return undefined;
	return { status, summary: summary || detail || errorClass, ...(detail && detail !== summary ? { detail } : {}), ...(errorClass ? { error_class: errorClass } : {}), ...trace };
}
