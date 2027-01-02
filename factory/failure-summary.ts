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
	const commandError = [command?.spawn_error, command?.termination_error].filter(Boolean).join("; ");
	return {
		commandError: sanitizeOperatorText(commandError, 1024, blockedPaths, tokens),
		stderr: sanitizeOperatorText(command?.stderr_excerpt ?? "", 1024, blockedPaths, tokens),
		...projectFailureTrace(delegate, blockedPaths, tokens),
	};
}

/** What the command diagnostics add to a result's own detail, which usually repeats the headline and carries stderr already. */
function failureDetail(headline: string, resultDetail: string, command: CommandEvidence | undefined): string {
	const missing = (value: string | undefined) => value && !resultDetail.includes(value) && !headline.includes(value) ? value : undefined;
	const own = resultDetail === headline ? "" : resultDetail.startsWith(`${headline}\n`) ? resultDetail.slice(headline.length + 1) : resultDetail;
	return [missing(command?.spawn_error), missing(command?.termination_error), own, missing(command?.stderr_excerpt)].filter(Boolean).join("; ");
}

/** A delegate's detail is often only its error class and the provider's message, which are reported on their own. */
function repeatsProviderError(detail: string, errorClass: string, providerError: string | undefined): boolean {
	const own = errorClass && detail.startsWith(`${errorClass}: `) ? detail.slice(errorClass.length + 2) : detail;
	return Boolean(own && providerError?.includes(own));
}

/**
 * The recorded cause of a failed attempt: the Attempt output summary, else the disposition, cancel, provider or execution error.
 * An Agent's last response is the cause only when nothing else was recorded. Callers bound and scrub the text.
 * Undefined when the attempt did not fail or its evidence cannot be trusted.
 */
export function recordedCause(obs: ResolvedNodeObservation, blockedPaths: readonly string[], tokens: Parameters<typeof sanitizeOperatorText>[3] = []): string | undefined {
	if (obs.corrupt_or_unverified || obs.handoff_error) return undefined;
	if (!["failed", "partial", "blocked", "needs_attention", "cancelled"].includes(obs.attempt_status) && !obs.error_source) return undefined;
	const result = obs.result_record?.result;
	const disp = obs.disposition_record;
	const { commandError, stderr: _stderr, ...delegateTrace } = projectRunnerFailure(result?.command_evidence ?? disp?.command_evidence,
		obs.result_record?.delegate_evidence ?? disp?.delegate_evidence, blockedPaths, tokens);
	const trace = { ...delegateTrace, ...projectFailureTrace(obs, blockedPaths, tokens) };
	return result?.summary || disp?.reason || obs.cancel_reason || trace.provider_error || obs.error_message
		|| commandError || trace.last_response || obs.reason;
}

/** The bounded, scrubbed failure summary of one node. Its headline is the recorded cause; command stderr is only detail. */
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
	const { commandError: _commandError, stderr: _stderr, ...delegateTrace } = projectRunnerFailure(command, delegate, blockedPaths, tokens);
	const trace = { ...delegateTrace, ...projectFailureTrace(obs, blockedPaths, tokens) };
	const headline = recordedCause(obs, blockedPaths, tokens);
	const detail = safe(failureDetail(result?.summary || disp?.reason || "", result?.detail ?? "", command), 2048);
	const errorClass = safe(delegate?.error_class, 80);
	const summary = safe(headline, 512);
	if (!summary && !detail && !errorClass) return undefined;
	return { status, summary: summary || detail || errorClass, ...(detail && detail !== summary && !repeatsProviderError(detail, errorClass, trace.provider_error) ? { detail } : {}), ...(errorClass ? { error_class: errorClass } : {}), ...trace };
}
